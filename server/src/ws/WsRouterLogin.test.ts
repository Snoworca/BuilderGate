// SEC-BGSTAB-008, SEC-BGSTAB-010: how a /ws connection proves its login, and what ends it.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { WebSocket } from 'ws';
import { AuthService, type IssuedToken } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';
import { SessionManager } from '../services/SessionManager.js';
import { LOGIN_ENDED_CLOSE_CODE, WS_PROTOCOL, wsLoginProtocols } from './wsLogin.js';
import { WsRouter } from './WsRouter.js';

interface Client {
  socket: WebSocket;
  clientId: string;
  closed: Promise<number>;
}

async function withRouter(run: (h: {
  auth: AuthService;
  open: (issued: IssuedToken) => Promise<Client>;
  refusal: (path: string, protocols: string[]) => Promise<number>;
}) => Promise<void>, wsTransportMode: 'unified' | 'split' = 'unified'): Promise<void> {
  const auth = new AuthService(
    { password: 'local-test-only', durationMs: 60_000, jwtSecret: 'ws-login-test-secret' },
    new CryptoService('ws-login-test'),
  );
  const manager = new SessionManager();
  const router = new WsRouter(auth, manager, { realtime: { wsTransportMode } });
  const server = createServer();
  server.on('upgrade', (req, socket, head) => router.handleUpgrade(req, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sockets: WebSocket[] = [];

  const open = async (issued: IssuedToken): Promise<Client> => {
    const socket = new WebSocket(`${base}/ws`, wsLoginProtocols(issued.token));
    sockets.push(socket);
    const closed = once(socket, 'close').then(([code]) => code as number);
    const [raw] = await once(socket, 'message');
    const connected = JSON.parse(String(raw)) as { type: string; clientId: string };
    assert.equal(connected.type, 'connected');
    return { socket, clientId: connected.clientId, closed };
  };
  const refusal = async (path: string, protocols: string[]): Promise<number> => {
    const socket = new WebSocket(`${base}${path}`, protocols);
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.once('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); socket.terminate(); });
      socket.once('open', () => reject(new Error(`${path} was accepted`)));
      socket.on('error', () => undefined);
    });
  };

  try {
    await run({ auth, open, refusal });
  } finally {
    for (const socket of sockets) socket.terminate();
    router.destroy();
    auth.destroy();
    manager.stopAllCwdWatching();
    server.closeAllConnections();
    server.close();
  }
}

/** A round trip on the socket: whatever the server did before it has arrived. */
async function isAnswering(client: Client): Promise<boolean> {
  if (client.socket.readyState !== WebSocket.OPEN) return false;
  client.socket.send(JSON.stringify({ type: 'ping' }));
  for (;;) {
    const answer = await Promise.race([once(client.socket, 'message'), client.closed]);
    if (typeof answer === 'number') return false;
    if ((JSON.parse(String(answer[0])) as { type: string }).type === 'pong') return true;
  }
}

test('SEC-BGSTAB-010 AC-2: the token comes in Sec-WebSocket-Protocol and the answer names only the protocol', async () => {
  await withRouter(async ({ auth, open }) => {
    const client = await open(auth.issueToken());
    assert.equal(client.socket.protocol, WS_PROTOCOL);
    assert.equal(client.socket.url.includes('token'), false);
  });
});

test('SEC-BGSTAB-010 AC-3: a token in the address is refused, also next to a valid one in the protocol', async () => {
  await withRouter(async ({ auth, refusal }) => {
    const { token } = auth.issueToken();
    const inQuery = `/ws?token=${encodeURIComponent(token)}`;
    assert.equal(await refusal(inQuery, []), 401);
    assert.equal(await refusal(inQuery, wsLoginProtocols(token)), 401);
  });
});

test('SEC-BGSTAB-010 AC-2: without a token, or with an invalid one, the connection is refused', async () => {
  await withRouter(async ({ refusal }) => {
    assert.equal(await refusal('/ws', []), 401);
    assert.equal(await refusal('/ws', [WS_PROTOCOL]), 401);
    assert.equal(await refusal('/ws', wsLoginProtocols('not-a-token')), 401);
  });
});

test('SEC-BGSTAB-008 AC-2: a logout closes the connections of that login and leaves the others', async () => {
  await withRouter(async ({ auth, open }) => {
    const login = auth.issueToken();
    const openedBeforeRefresh = await open(login);
    const refreshed = auth.refreshToken(login.token);
    assert.ok(refreshed);
    const openedAfterRefresh = await open(refreshed);
    const otherDevice = await open(auth.issueToken());

    auth.endLogin(refreshed.payload);

    assert.equal(await openedBeforeRefresh.closed, LOGIN_ENDED_CLOSE_CODE);
    assert.equal(await openedAfterRefresh.closed, LOGIN_ENDED_CLOSE_CODE);
    assert.equal(await isAnswering(otherDevice), true);
  });
});

test('SEC-BGSTAB-008 AC-1: a password change closes every connection except the screen that changed it', async () => {
  await withRouter(async ({ auth, open }) => {
    const mine = auth.issueToken();
    const screen = await open(mine);
    const sameTokenElsewhere = await open(mine);
    const otherDevice = await open(auth.issueToken());

    const next = auth.replaceAllLogins({ clientId: screen.clientId, login: mine.payload });

    assert.equal(await sameTokenElsewhere.closed, LOGIN_ENDED_CLOSE_CODE, 'a copy of the token gets no exception');
    assert.equal(await otherDevice.closed, LOGIN_ENDED_CLOSE_CODE);
    assert.equal(await isAnswering(screen), true);

    auth.endLogin(next.payload);
    assert.equal(await screen.closed, LOGIN_ENDED_CLOSE_CODE, 'the kept connection now follows the new login');
  });
});

test('SEC-BGSTAB-008 AC-1: naming the connection of another login does not keep it', async () => {
  await withRouter(async ({ auth, open }) => {
    const mine = auth.issueToken();
    const otherDevice = await open(auth.issueToken());
    auth.replaceAllLogins({ clientId: otherDevice.clientId, login: mine.payload });
    assert.equal(await otherDevice.closed, LOGIN_ENDED_CLOSE_CODE);
  });
});

test('SEC-BGSTAB-008 AC-2: nothing sent after the login ended is handled, even while the peer delays the close', async () => {
  await withRouter(async ({ auth, open }) => {
    const login = auth.issueToken();
    const client = await open(login);
    client.socket.pause();
    auth.endLogin(login.payload);
    const received: string[] = [];
    client.socket.on('message', (raw) => received.push(String(raw)));
    client.socket.send(JSON.stringify({ type: 'ping' }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    client.socket.resume();
    await client.closed;
    assert.deepEqual(received, []);
  });
});

test('SEC-BGSTAB-008 AC-4: a refresh leaves the connection opened with the old token alone', async () => {
  await withRouter(async ({ auth, open }) => {
    auth.updateRuntimeConfig({ refreshGraceSeconds: 0 });
    const login = auth.issueToken();
    const client = await open(login);
    assert.ok(auth.refreshToken(login.token));
    assert.equal(auth.verifyToken(login.token).valid, false);
    assert.equal(await isAnswering(client), true);
  });
});

test('SEC-BGSTAB-008 AC-8: a connection whose login ran out is closed, one that kept refreshing stays', async (t) => {
  // The router has intervals of its own, so only the one of the login service runs early.
  const realSetInterval = setInterval;
  let sweep = () => {};
  t.mock.method(globalThis, 'setInterval', (run: () => void, ms: number) => {
    if (ms === 5 * 60_000) sweep = run;
    return realSetInterval(run, ms);
  });
  const real = Date.now;
  await withRouter(async ({ auth, open }) => {
    const left = await open(auth.issueToken());
    const issued = auth.issueToken();
    const kept = await open(issued);
    try {
      Date.now = () => real() + 40_000; // tokens last 60 s here
      const refreshed = auth.refreshToken(issued.token);
      assert.ok(refreshed);
      Date.now = () => real() + 70_000;
      sweep();
    } finally {
      Date.now = real;
    }
    assert.equal(await isAnswering(left), false);
    assert.equal(await left.closed, LOGIN_ENDED_CLOSE_CODE);
    assert.equal(await isAnswering(kept), true);
  });
});
