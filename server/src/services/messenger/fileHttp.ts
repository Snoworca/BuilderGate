// @req IR-MSG-001 AC-3 SEC-MSG-002 AC-1 AC-4 AC-5 AC-6 AC-7 AC-8
// The HTTP path of a room file between servers (contract §3). GET /mcp/room-file?room=…&id=… is served on an https LAN
// listener beside the contact request handler, under the same address allow-list: the grant in the Authorization header
// is verified against room, file and time and spent, the node it names must still be a joined member, one Range: bytes=n-
// is honoured, and the bytes stream from the file store. The client sends the grant only over https and only after the
// SHA-256 fingerprint of the server certificate equals the fp of the grant; a plain http address gets no request at all.
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { finished, pipeline, type Readable } from 'node:stream';
import tls, { type TLSSocket } from 'node:tls';
import { normalizeFingerprint } from '../peer/peerLinkSettings.js';
import type { ByteRange } from './blobFs.js';
import { FILE_GRANT_SCHEME, type FileGrants } from './fileGrant.js';

export const ROOM_FILE_PATH = '/mcp/room-file';
const RANGE_FROM = /^bytes=(\d+)-$/u;
const CONNECT_TIMEOUT_MS = 10_000;

/** @req SEC-MSG-002 AC-1 AC-5: what the room service answers for a node asking for a file of a room. */
export interface PeerFileSource {
  openFileForPeer(node: string, roomId: string, id: string): Promise<
    | { ok: true; size: number; read(range?: ByteRange): Readable; release(): void }
    | { ok: false; code: string }
  >;
}

export type RoomFileAnswer =
  | { ok: true; status: 200 | 206; size: number; start: number; body: Readable }
  | { ok: false; status: number; code: string };

/** The grant of an Authorization: BG-File <token> header; null for any other header or none. */
function grantToken(authorization: string | undefined): string | null {
  const prefix = `${FILE_GRANT_SCHEME} `;
  if (authorization === undefined || !authorization.startsWith(prefix)) return null;
  const token = authorization.slice(prefix.length).trim();
  return token === '' ? null : token;
}

/** @req IR-MSG-001 AC-3: no header is the whole file; bytes=n- with n inside the file is the rest; anything else is refused. */
function rangeStart(range: string | undefined, size: number): number | null {
  if (range === undefined) return 0;
  const match = RANGE_FROM.exec(range.trim());
  if (!match) return null;
  const start = Number(match[1]);
  return Number.isSafeInteger(start) && start < size ? start : null;
}

/** The checks and the bytes of one request, apart from HTTP so the fake network of the tests can use them as they are. */
export async function answerRoomFileRequest(
  deps: { grants: Pick<FileGrants, 'spend'>; files: PeerFileSource },
  input: { authorization: string | undefined; room: string; id: string; range: string | undefined },
): Promise<RoomFileAnswer> {
  const token = grantToken(input.authorization);
  if (token === null) return { ok: false, status: 401, code: 'GRANT_INVALID' };
  const spent = deps.grants.spend(token, { room: input.room, id: input.id });
  if (!spent.ok) return { ok: false, status: 403, code: spent.code };
  const opened = await deps.files.openFileForPeer(spent.node, input.room, input.id);
  if (!opened.ok) return { ok: false, status: 404, code: opened.code };
  const start = rangeStart(input.range, opened.size);
  if (start === null) {
    opened.release();
    return { ok: false, status: 416, code: 'RANGE_NOT_SATISFIABLE' };
  }
  const body = opened.read(start > 0 ? { start } : undefined);
  // Released once: at the end of the bytes, before the answer finishes, or when the stream fails or is closed early.
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    opened.release();
  };
  body.once('end', release);
  finished(body, release);
  return { ok: true, status: start > 0 ? 206 : 200, size: opened.size, start, body };
}

export function createRoomFileRawHandler(options: {
  grants: Pick<FileGrants, 'spend'>;
  files: PeerFileSource;
  /** The LAN listener's address guard: a denial code, or null when the address may come in. */
  checkAccess: (request: IncomingMessage) => string | null;
}): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const url = new URL(request.url ?? '/', 'http://room-file');
    if (url.pathname !== ROOM_FILE_PATH) return false;
    // @req SEC-MSG-002 AC-7: only an https listener serves files; a plain http listener has no such route.
    if ((request.socket as Partial<TLSSocket>).encrypted !== true) return refuse(request, response, 404, 'NOT_FOUND');
    const denied = options.checkAccess(request);
    if (denied) return refuse(request, response, 403, denied);
    if (request.method !== 'GET') return refuse(request, response, 405, 'METHOD_NOT_ALLOWED');
    const range = request.headers.range;
    void answerRoomFileRequest(options, {
      authorization: request.headers.authorization,
      room: url.searchParams.get('room') ?? '',
      id: url.searchParams.get('id') ?? '',
      range: typeof range === 'string' ? range : undefined,
    }).then((answer) => {
      if (!answer.ok) {
        writeJson(response, answer.status, { ok: false, code: answer.code });
        return;
      }
      response.statusCode = answer.status;
      response.setHeader('Content-Type', 'application/octet-stream');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Length', String(answer.size - answer.start));
      if (answer.status === 206) response.setHeader('Content-Range', `bytes ${answer.start}-${answer.size - 1}/${answer.size}`);
      pipeline(answer.body, response, () => undefined);
    }).catch((error: unknown) => {
      console.warn('[Messenger] room file request failed:', error instanceof Error ? error.message : String(error));
      if (!response.headersSent) writeJson(response, 500, { ok: false, code: 'INTERNAL_ERROR' });
      else response.destroy();
    });
    return true;
  };
}

function refuse(request: IncomingMessage, response: ServerResponse, status: number, code: string): true {
  request.resume();
  writeJson(response, status, { ok: false, code });
  return true;
}

function writeJson(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(body));
}

/** A TLS connection whose certificate was seen before anything was sent on it. */
export interface FileHttpConnection {
  fingerprint: string;
  get(path: string, headers: Record<string, string>): Promise<{ status: number; body: AsyncIterable<Uint8Array> }>;
  close(): void;
}

export type FileHttpConnect = (target: URL) => Promise<FileHttpConnection | null>;

export type FileHttpGetResult = { ok: true; status: number; body: AsyncIterable<Uint8Array> } | { ok: false; code: string };
export type FileHttpGet = (input: { url: string; token: string; fp: string; offset: number }) => Promise<FileHttpGetResult>;

/** @req SEC-MSG-002 AC-7 AC-8: https only, the certificate pinned to the grant's fp before the token leaves this PC. */
export function createFileHttpGet(connect: FileHttpConnect = connectPinnedTls): FileHttpGet {
  return async ({ url, token, fp, offset }) => {
    const target = URL.canParse(url) ? new URL(url) : null;
    if (target?.protocol !== 'https:') return { ok: false, code: 'FILE_HTTP_INSECURE' };
    const pinned = normalizeFingerprint(fp);
    if (pinned === undefined) return { ok: false, code: 'TLS_FINGERPRINT_CHANGED' };
    const connection = await connect(target);
    if (!connection) return { ok: false, code: 'FILE_HTTP_UNREACHABLE' };
    if (normalizeFingerprint(connection.fingerprint) !== pinned) {
      connection.close();
      return { ok: false, code: 'TLS_FINGERPRINT_CHANGED' };
    }
    const headers: Record<string, string> = { authorization: `${FILE_GRANT_SCHEME} ${token}` };
    if (offset > 0) headers.range = `bytes=${offset}-`;
    const answer = await connection.get(`${target.pathname}${target.search}`, headers);
    // @req IR-MSG-001 AC-4: a resume needs the rest of the file; a whole file sent back would repeat bytes.
    if (answer.status !== (offset > 0 ? 206 : 200)) {
      connection.close();
      return { ok: false, code: 'FILE_HTTP_REFUSED' };
    }
    return { ok: true, status: answer.status, body: answer.body };
  };
}

/** The LAN certificate is self-signed and trusted by fingerprint only, so the chain is not verified; the pin is. */
const connectPinnedTls: FileHttpConnect = (target) => new Promise((resolve) => {
  let settled = false;
  const settle = (value: FileHttpConnection | null) => {
    if (settled) return;
    settled = true;
    resolve(value);
  };
  const socket = tls.connect({
    host: target.hostname,
    port: Number(target.port || 443),
    rejectUnauthorized: false,
    ...(isIP(target.hostname) === 0 ? { servername: target.hostname } : {}),
    timeout: CONNECT_TIMEOUT_MS,
  });
  socket.once('secureConnect', () => settle({
    fingerprint: socket.getPeerCertificate()?.fingerprint256 ?? '',
    get: (path, headers) => new Promise((done) => {
      const request = http.request({ createConnection: () => socket, host: target.hostname, path, method: 'GET', headers }, (response) => {
        done({ status: response.statusCode ?? 0, body: response });
      });
      request.on('error', () => done({ status: 0, body: (async function* (): AsyncGenerator<Uint8Array> {})() }));
      request.end();
    }),
    close: () => socket.destroy(),
  }));
  socket.on('timeout', () => socket.destroy());
  socket.once('error', () => settle(null));
  socket.once('close', () => settle(null));
});
