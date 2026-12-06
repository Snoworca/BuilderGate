// @req IR-MSG-001 AC-4 AC-5 AC-6 AC-7 AC-9 FR-MSG-036 AC-4
// fetchFile gets the bytes of a room file from another PC (contract §3, §12): a grant over the peer link, then each https
// address of the grant (a resume asks from the staged size with Range under a new grant), then 512 KiB pieces over the peer
// link when no address is offered or none answers. The bytes go through the file store, which keeps them only when their
// hash is the id. One running fetch per id, kept in a Map of promises: two readers of one file share one download.
import type { BlobStore } from './blobStore.js';
import type { FileHttpGet } from './fileHttp.js';
import { sameNode } from './types.js';

type Rec = Record<string, unknown>;

/** @req IR-MSG-001 AC-2: a piece is at most 512 KiB, so its base64 stays well under the 1 MiB peer frame. */
export const FILE_CHUNK_BYTES = 512 * 1024;

/** @req IR-MSG-001 AC-1 AC-2: the two peer calls of a file transfer, part of ROOM_PEER. */
export const FILE_PEER_TOOLS = {
  grant: 'buildergate.room.peer.fileGrant',
  chunk: 'buildergate.room.peer.fileChunk',
} as const;

export type FileFetchCode = 'FILE_TOO_LARGE' | 'FILE_UNAVAILABLE' | 'FILE_NOT_HERE' | 'FILE_REMOVED' | 'FILE_HASH_MISMATCH';
export type FileFetchResult = { ok: true } | { ok: false; code: FileFetchCode };

export interface FileFetchRequest {
  roomId: string;
  id: string;
  /** The PC asked for the bytes. */
  from: string;
  /** The size the message states; a file above this PC's limit is not fetched. */
  size: number;
}

export interface FileFetchDeps {
  files: Pick<BlobStore, 'put' | 'entry'>;
  call(node: string, tool: string, args: Rec): Promise<Rec>;
  isConnected(node: string): boolean;
  httpGet: FileHttpGet;
  maxFileBytes(): number;
}

export interface FileFetcher {
  fetchFile(request: FileFetchRequest): Promise<FileFetchResult>;
  /** Fetches running now. */
  running(): number;
}

interface Grant {
  urls: string[];
  fp: string;
  token: string;
  size: number;
}

const OK: FileFetchResult = Object.freeze({ ok: true });
const failure = (code: FileFetchCode): FileFetchResult => ({ ok: false, code });

function readGrant(answer: Rec): Grant | null {
  const { urls, fp, token, size } = answer;
  if (answer.ok !== true || !Array.isArray(urls) || !urls.every((url) => typeof url === 'string')) return null;
  if (typeof fp !== 'string' || typeof token !== 'string' || token === '') return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1) return null;
  return { urls: urls as string[], fp, token, size };
}

export function createFileFetcher(deps: FileFetchDeps): FileFetcher {
  /** By id: the running download and the holder it asks. */
  const running = new Map<string, { from: string; result: Promise<FileFetchResult> }>();

  /** A grant, or why there is none: the holder's FILE_NOT_HERE and FILE_REMOVED are passed on, an offline holder is unavailable. */
  const askGrant = async (request: FileFetchRequest): Promise<Grant | FileFetchResult> => {
    const answer = await deps.call(request.from, FILE_PEER_TOOLS.grant, { roomId: request.roomId, id: request.id });
    if (answer.ok !== true) {
      if (answer.code === 'FILE_NOT_HERE' || answer.code === 'FILE_REMOVED') return failure(answer.code);
      // A holder on a build without file transfer (I-014) has no file to give, like one that lacks it.
      return answer.code === 'UNKNOWN_TOOL' ? failure('FILE_NOT_HERE') : failure('FILE_UNAVAILABLE');
    }
    return readGrant(answer) ?? failure('FILE_UNAVAILABLE');
  };
  const isGrant = (value: Grant | FileFetchResult): value is Grant => !('ok' in value);

  /** The bytes in order: the https addresses first, then pieces from where they stopped. `progress.broken` marks a cut. */
  async function* transfer(request: FileFetchRequest, first: Grant, progress: { offset: number; broken: boolean }): AsyncGenerator<Uint8Array> {
    let grant: Grant | null = first;
    for (const url of first.urls) {
      if (grant === null) {
        const next = await askGrant(request);
        if (!isGrant(next)) break;
        grant = next;
      }
      // @req SEC-MSG-002 AC-4: a grant goes out once; the next try asks for a new one.
      const { token, fp } = grant;
      grant = null;
      const got = await deps.httpGet({ url, token, fp, offset: progress.offset });
      if (!got.ok) continue;
      try {
        for await (const chunk of got.body) {
          progress.offset += chunk.length;
          yield chunk;
        }
      } catch {
        // The connection broke: the next address, or the pieces, go on from progress.offset.
      }
      if (progress.offset >= first.size) return;
    }
    while (progress.offset < first.size) {
      const piece = await deps.call(request.from, FILE_PEER_TOOLS.chunk, { roomId: request.roomId, id: request.id, offset: progress.offset });
      const data = piece.ok === true && typeof piece.data === 'string' ? Buffer.from(piece.data, 'base64') : null;
      if (data === null || (data.length === 0 && piece.eof !== true)) {
        progress.broken = true;
        return;
      }
      progress.offset += data.length;
      if (data.length > 0) yield data;
      if (piece.eof === true) return;
    }
  }

  const download = async (request: FileFetchRequest): Promise<FileFetchResult> => {
    if (deps.files.entry(request.id)) return OK;
    const limitBytes = deps.maxFileBytes();
    if (request.size > limitBytes) return failure('FILE_TOO_LARGE');
    // @req IR-MSG-001 AC-9: a holder that is not connected is answered at once, with no wait and no retry timer.
    if (!deps.isConnected(request.from)) return failure('FILE_UNAVAILABLE');
    const first = await askGrant(request);
    if (!isGrant(first)) return first;
    if (first.size > limitBytes) return failure('FILE_TOO_LARGE');
    const progress = { offset: 0, broken: false };
    const put = await deps.files.put(transfer(request, first, progress), { limitBytes, expectId: request.id });
    if (put.ok) return OK;
    // @req IR-MSG-001 AC-5 AC-7: bytes that are not the file are not stored; a closed store or a cut transfer is tried again later.
    if (progress.broken || put.code === 'STORAGE_MOVING' || put.code === 'STORAGE_UNAVAILABLE') return failure('FILE_UNAVAILABLE');
    return failure('FILE_HASH_MISMATCH');
  };

  // @req FR-MSG-036 AC-4 IR-MSG-001 AC-8: a reader of another holder shares the download, not that holder's failure; when the
  // shared one fails it asks its own holder once the entry is gone.
  const fetchFile = (request: FileFetchRequest): Promise<FileFetchResult> => {
    const known = running.get(request.id);
    if (known) return sameNode(known.from, request.from) ? known.result : known.result.then((got) => (got.ok ? got : fetchFile(request)));
    const result = download(request).finally(() => running.delete(request.id));
    running.set(request.id, { from: request.from, result });
    return result;
  };

  return {
    fetchFile,
    running: () => running.size,
  };
}
