import http, { type IncomingMessage, type ServerResponse } from 'http';
import https from 'https';
import type { Duplex } from 'stream';
import type { SSLConfig } from '../types/config.types.js';
import { SSLService } from './SSLService.js';
import { parseRequestUrl } from '../utils/requestUrl.js';
import { guardUpgradeSocket } from '../ws/upgradeDispatch.js';
import { armRequestIdleTimeout, DEFAULT_UPLOAD_IDLE_TIMEOUT_MS } from '../middleware/requestBodyDeadline.js';
import {
  buildMcpNodeRequestErrorResponse,
  readMcpIncomingRequestBody,
} from './McpNodeHttpBoundary.js';

type StringRecord = Record<string, unknown>;

export type McpNodeListenerHandle = {
  server: http.Server | https.Server;
  bindHost: string;
  port: number;
  listenerStatus: 'listening';
  activeConnectionCount: number;
  transportSecurity?: string;
  /** Sockets handed to onUpgrade (peer links); server.close() does not end them, so close does. */
  upgradedSockets?: Set<Duplex>;
  /** Every open connection, so that close can end the ones that never finish a request. */
  connections?: Set<Duplex>;
};

// @req SEC-BGSTAB-002 AC-5
/** How long a request that is being answered may still take once the listener closes. */
const CLOSE_GRACE_MS = 2_000;

export async function createMcpNodeHttpListener(
  configRecord: StringRecord,
  dispatch: (request: unknown) => unknown | Promise<unknown>,
  options: {
    sslConfig?: SSLConfig;
    /** FR-MCP-021: requests answered before their body is read (/mcp/fu uploads). True when taken. */
    onRawRequest?: (request: IncomingMessage, response: ServerResponse) => boolean;
    /** FR-MCP-016: WebSocket upgrades (the peer link). Answers true when it took the request. */
    onUpgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
  } = {},
): Promise<McpNodeListenerHandle> {
  const bindHost = typeof configRecord.bindHost === 'string' ? configRecord.bindHost : '127.0.0.1';
  const port = Number(configRecord.port ?? 3333);
  const scheme = configRecord.transportSecurity === 'none' || configRecord.transportSecurity === undefined ? 'http' : 'https';
  const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
    if (takenRaw(req, res, options.onRawRequest)) return;
    // The server has no overall request deadline (an upload may take longer than any fixed one);
    // a request whose body stops arriving is dropped instead.
    armRequestIdleTimeout(req, DEFAULT_UPLOAD_IDLE_TIMEOUT_MS);
    void handleMcpNodeRequest(req, res, dispatch, scheme);
  };
  const sslService = new SSLService(options.sslConfig ?? { certPath: '', keyPath: '', caPath: '' });
  const server = configRecord.transportSecurity === 'direct_tls'
    ? https.createServer(sslService.getTLSOptions(await sslService.loadCertificates()), requestHandler)
    : http.createServer(requestHandler);
  // FR-MCP-021: a /mcp/fu upload may run longer than Node's default 5-minute request timeout.
  server.requestTimeout = 0;
  const upgradedSockets = new Set<Duplex>();
  const connections = new Set<Duplex>();
  const handle: McpNodeListenerHandle = {
    server,
    bindHost,
    port,
    listenerStatus: 'listening',
    activeConnectionCount: 0,
    transportSecurity: typeof configRecord.transportSecurity === 'string' ? configRecord.transportSecurity : 'none',
    upgradedSockets,
    connections,
  };
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    guardUpgradeSocket(socket);
    // The rest of a request that had begun before close() still arrives here, and close() would wait for its socket.
    if (!server.listening || !takenUpgrade(request, socket, head, options.onUpgrade)) {
      socket.destroy();
      return;
    }
    upgradedSockets.add(socket);
    socket.once('close', () => upgradedSockets.delete(socket));
  });
  server.on('connection', (socket) => {
    handle.activeConnectionCount += 1;
    connections.add(socket);
    socket.on('close', () => {
      connections.delete(socket);
      handle.activeConnectionCount = Math.max(0, handle.activeConnectionCount - 1);
    });
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, bindHost);
  });
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  handle.port = boundPort;
  return handle;
}

/** A raw handler that throws answers 500 here, so one bad request cannot end the process. */
function takenRaw(
  req: IncomingMessage,
  res: ServerResponse,
  onRawRequest: ((request: IncomingMessage, response: ServerResponse) => boolean) | undefined,
): boolean {
  if (!onRawRequest) return false;
  try {
    return onRawRequest(req, res);
  } catch (error) {
    console.warn('[MCP] Raw request handler failed:', error instanceof Error ? error.message : String(error));
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Connection', 'close');
      res.end();
    }
    return true;
  }
}

/** SEC-BGSTAB-002 AC-1: nothing catches an exception of an 'upgrade' listener; it would end the server. */
function takenUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  onUpgrade: ((request: IncomingMessage, socket: Duplex, head: Buffer) => boolean) | undefined,
): boolean {
  if (!onUpgrade) return false;
  try {
    return onUpgrade(request, socket, head);
  } catch (error) {
    console.warn('[MCP] Upgrade handler failed:', error instanceof Error ? error.message : String(error));
    return false;
  }
}

export async function closeMcpNodeHttpListener(handle: unknown): Promise<void> {
  const record = handle as Partial<McpNodeListenerHandle> | null;
  const server = record?.server;
  if (!server) {
    return;
  }
  const closed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  // FR-MCP-016: a peer link keeps its socket alive with heartbeats, so close() would wait forever.
  // Turning MCP off or rebinding ends the links too; a remote must reconnect and authenticate again.
  for (const socket of record.upgradedSockets ?? []) socket.destroy();
  // A client that sends nothing, or half of a request, would keep close() waiting without end.
  const grace = setTimeout(() => {
    for (const socket of record.connections ?? []) socket.destroy();
  }, CLOSE_GRACE_MS);
  await closed;
  clearTimeout(grace);
}

const connectionIds = new WeakMap<object, string>();
let nextConnectionId = 0;
function connectionIdOf(socket: object): string {
  let id = connectionIds.get(socket);
  if (id === undefined) {
    nextConnectionId += 1;
    id = `c${nextConnectionId}`;
    connectionIds.set(socket, id);
  }
  return id;
}

async function handleMcpNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  dispatch: (request: unknown) => unknown | Promise<unknown>,
  scheme: string,
): Promise<void> {
  try {
    const body = await readMcpIncomingRequestBody(req);
    const bearer = typeof req.headers.authorization === 'string'
      ? req.headers.authorization.match(/^Bearer\s+(.+)$/iu)?.[1]
      : undefined;
    const response = asRecord(await dispatch({
      method: req.method ?? 'GET',
      path: parseRequestUrl(req.url)?.pathname ?? '',
      headers: req.headers,
      credential: bearer ? classifyMcpBearerCredential(bearer) : undefined,
      body,
      remoteAddress: req.socket.remoteAddress ?? '',
      // FR-MCP-026: the two ports name the client process; the connection id keeps one lookup per socket.
      localPort: req.socket.localPort,
      remotePort: req.socket.remotePort,
      connectionId: connectionIdOf(req.socket),
      // FR-MCP-021 AC-2: how this client reached the listener, for URLs handed back to it.
      origin: req.headers.host ? `${scheme}://${req.headers.host}` : undefined,
    }));
    writeMcpNodeResponse(res, response);
  } catch (error) {
    console.warn('[MCP] Request handling failed:', error instanceof Error ? error.message : String(error));
    writeMcpNodeResponse(res, buildMcpNodeRequestErrorResponse(error));
  }
}

export function classifyMcpBearerCredential(token: string): StringRecord {
  return looksLikeBrowserJwt(token)
    ? { type: 'browser-jwt', token }
    : { type: 'mcp-capability', token };
}

function looksLikeBrowserJwt(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return false;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as StringRecord;
    return payload.sub === 'admin'
      && typeof payload.jti === 'string'
      && typeof payload.exp === 'number';
  } catch {
    return false;
  }
}

function writeMcpNodeResponse(res: ServerResponse, response: StringRecord): void {
  const body = response.body ?? {};
  res.statusCode = typeof response.status === 'number' ? response.status : 500;
  for (const [name, value] of Object.entries(asRecord(response.headers))) {
    if (typeof value === 'string' || typeof value === 'number') {
      res.setHeader(name, value);
    }
  }
  res.setHeader('Content-Type', typeof response.contentType === 'string' ? response.contentType : 'application/json; charset=utf-8');
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function asRecord(value: unknown): StringRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as StringRecord : {};
}
