// FR-MCP-016 AC-1/AC-2/AC-5/AC-7 (#233): the WebSocket transport of the peer link, on real sockets
// over loopback.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import selfsigned from 'selfsigned';
import { createPeerLinkManager } from './peerLinkManager.js';
import { DEFAULT_PEER_LINK_SETTINGS } from './peerLinkSettings.js';
import {
  createPeerUpgradeHandler,
  dialPeerWebSocket,
  PEER_MAX_FRAME_BYTES,
  PEER_MAX_UNAUTHENTICATED,
  PEER_MAX_UNAUTHENTICATED_PER_ADDRESS,
  peerUpgradeAllowed,
} from './peerWsTransport.js';

type Rec = Record<string, unknown>;

async function listen(server: http.Server | https.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

function waitFor(check: () => boolean, ms = 5_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) resolve();
      else if (Date.now() - start > ms) reject(new Error('timed out'));
      else setTimeout(tick, 10);
    };
    tick();
  });
}

const noop = { onOpen: () => {}, onText: () => {}, onClose: () => {} };

const helloOf = (node: string) => JSON.stringify({ t: 'hello', v: 1, node, epoch: 'e', heartbeatMs: 15_000, key: 'k' });

/** A listener with a real manager; `addressOf` gives each connection, in order, the address it seems to come from. */
async function peerListener(addressOf?: (index: number) => string) {
  const server = http.createServer();
  const calls: Rec[] = [];
  const manager = createPeerLinkManager({
    dial: () => { throw new Error('unused'); },
    authenticate: async () => ({ ok: true, scopes: ['mcp:sessions.list'] }),
    callTool: async (_tool, args) => { calls.push(args); return { ok: true }; },
  }, DEFAULT_PEER_LINK_SETTINGS);
  const handle = createPeerUpgradeHandler({ manager, isAllowed: () => true });
  let index = 0;
  server.on('upgrade', (req, socket, head) => {
    if (addressOf) Object.defineProperty(req.socket, 'remoteAddress', { value: addressOf(index++) });
    if (!handle(req, socket, head)) socket.destroy();
  });
  const port = await listen(server);
  const clients: WebSocket[] = [];
  /** The open client, or the status its upgrade was refused with. */
  const connect = () => new Promise<WebSocket | number>((resolve) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/mcp/peer`);
    clients.push(client);
    client.on('open', () => resolve(client));
    client.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); client.terminate(); });
    client.on('error', () => {});
  });
  const stop = () => {
    for (const client of clients) client.terminate();
    manager.stop();
    server.closeAllConnections();
    server.close();
  };
  return { port, manager, calls, connect, stop };
}

test('FR-MCP-027 AC-2 (supersedes FR-MCP-016 AC-1): ws:// to a LAN host is dialled; other schemes are refused', () => {
  const socket = dialPeerWebSocket({ name: 'x', url: 'ws://10.255.255.1:3333/mcp/peer', accessKey: 'k', enabled: true }, noop);
  socket.close();
  assert.throws(
    () => dialPeerWebSocket({ name: 'x', url: 'ftp://10.0.0.5:3333/mcp/peer', accessKey: 'k', enabled: true }, noop),
    /PEER_URL_NOT_ALLOWED/,
  );
});

test('FR-MCP-027 AC-3 (supersedes FR-MCP-016 AC-5): a plain-HTTP listener takes links from the LAN too', () => {
  assert.equal(peerUpgradeAllowed('none', '10.1.1.1'), true);
  assert.equal(peerUpgradeAllowed('none', '127.0.0.1'), true);
  assert.equal(peerUpgradeAllowed('none', '::ffff:127.0.0.1'), true);
  assert.equal(peerUpgradeAllowed('none', '::1'), true);
  assert.equal(peerUpgradeAllowed('direct_tls', '10.1.1.1'), true);
  assert.equal(peerUpgradeAllowed('trusted_proxy', '10.1.1.1'), true);
});

test('FR-MCP-016: two managers talk over a real WebSocket; other paths are left alone', async () => {
  const server = http.createServer();
  const calls: Rec[] = [];
  const acceptor = createPeerLinkManager({
    dial: () => { throw new Error('unused'); },
    authenticate: async (key) => (key === 'k' ? { ok: true, scopes: ['mcp:sessions.list', 'mcp:message.paste'] } : { ok: false, code: 'PEER_AUTH_FAILED' }),
    callTool: async (tool, args) => { calls.push({ tool, args }); return { ok: true, status: 'delivered' }; },
  }, { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'azure' });
  const handle = createPeerUpgradeHandler({ manager: acceptor, isAllowed: () => true });
  let otherPath = false;
  server.on('upgrade', (req, socket, head) => {
    if (!handle(req, socket, head)) {
      otherPath = true;
      socket.destroy();
    }
  });
  const port = await listen(server);
  const dialer = createPeerLinkManager({
    dial: dialPeerWebSocket,
    authenticate: async () => ({ ok: false, code: 'PEER_AUTH_FAILED' }),
    callTool: async () => ({ ok: true }),
  }, { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'corp', links: [{ name: 'azure', url: `ws://127.0.0.1:${port}/mcp/peer`, accessKey: 'k', enabled: true }] });
  try {
    dialer.start();
    await waitFor(() => dialer.list()[0]?.state === 'connected');
    const result = await dialer.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'hello' }, scopes: ['mcp:message.paste'], hasKeys: false });
    assert.equal(result.status, 'delivered', JSON.stringify(result));
    assert.deepEqual(calls[0], { tool: 'buildergate.message.send', args: { target: 'w', prompt: 'hello' } });
    const other = new WebSocket(`ws://127.0.0.1:${port}/elsewhere`);
    await new Promise((resolve) => { other.on('error', resolve); other.on('close', resolve); });
    assert.equal(otherPath, true);
  } finally {
    dialer.stop();
    acceptor.stop();
    server.closeAllConnections();
    server.close();
  }
});

// SEC-MSG-004 AC-3 closes a connection that has not said hello long before 1 MiB, so this one says hello first.
test('FR-MCP-016 AC-7: a frame over 1 MiB closes the connection', async () => {
  const server = http.createServer();
  const acceptor = createPeerLinkManager({
    dial: () => { throw new Error('unused'); },
    authenticate: async () => ({ ok: true, scopes: [] }),
    callTool: async () => ({ ok: true }),
  }, DEFAULT_PEER_LINK_SETTINGS);
  const handle = createPeerUpgradeHandler({ manager: acceptor, isAllowed: () => true });
  server.on('upgrade', (req, socket, head) => { if (!handle(req, socket, head)) socket.destroy(); });
  const port = await listen(server);
  try {
    const client = new WebSocket(`ws://127.0.0.1:${port}/mcp/peer`);
    await new Promise((resolve) => client.on('open', resolve));
    client.send(helloOf('corp'));
    await waitFor(() => acceptor.hasPeer('corp'));
    const code = new Promise<number>((resolve) => client.on('close', (c) => resolve(c)));
    client.send('x'.repeat(PEER_MAX_FRAME_BYTES + 1));
    assert.equal(await code, 1009);
  } finally {
    acceptor.stop();
    server.closeAllConnections();
    server.close();
  }
});

test('SEC-MSG-004 AC-1: the installed ws and the locked one are 8.23.0 or newer', () => {
  const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as Rec;
  const lock = read('../../../package-lock.json').packages as Record<string, Rec>;
  for (const version of [read('../../../node_modules/ws/package.json').version, lock['node_modules/ws']!.version]) {
    const [major, minor] = String(version).split('.').map(Number);
    assert.ok(major! > 8 || (major === 8 && minor! >= 23), String(version));
  }
});

test('SEC-MSG-004 AC-2: one address may hold only so many connections that have not said hello', async () => {
  const { manager, connect, stop } = await peerListener();
  try {
    const open: WebSocket[] = [];
    for (let i = 0; i < PEER_MAX_UNAUTHENTICATED_PER_ADDRESS; i += 1) open.push(await connect() as WebSocket);
    assert.ok(open.every((client) => client instanceof WebSocket));
    assert.equal(await connect(), 503);
    // A hello that is accepted frees its place, and so does a connection that closes.
    open[0]!.send(helloOf('corp'));
    await waitFor(() => manager.hasPeer('corp'));
    assert.ok(await connect() instanceof WebSocket);
    assert.equal(await connect(), 503);
    open[1]!.close();
    await new Promise((resolve) => open[1]!.on('close', resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(await connect() instanceof WebSocket);
    assert.equal(manager.list()[0]?.state, 'connected');
  } finally {
    stop();
  }
});

test('SEC-MSG-004 AC-2: all addresses together may hold only so many connections that have not said hello', async () => {
  const { connect, stop } = await peerListener((index) => `10.0.0.${index + 1}`);
  try {
    for (let i = 0; i < PEER_MAX_UNAUTHENTICATED; i += 1) assert.ok(await connect() instanceof WebSocket, String(i));
    assert.equal(await connect(), 503);
  } finally {
    stop();
  }
});

test('SEC-MSG-004 AC-3: a connection that sends more than a hello needs before its hello is accepted is closed', async () => {
  const { port, connect, stop } = await peerListener();
  try {
    // Well inside the time a hello may take, after which such a connection is closed anyway.
    const soon = (closed: Promise<unknown>) => Promise.race([
      closed,
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error('still open after 2 s')), 2_000).unref()),
    ]);
    const one = await connect() as WebSocket;
    const answers: string[] = [];
    one.on('message', (data) => answers.push(String(data)));
    const closedOne = new Promise((resolve) => one.on('close', resolve));
    one.send('x'.repeat(16 * 1024));
    await soon(closedOne);
    assert.deepEqual(answers, [], 'the message was not read');

    // The same amount in many small pieces of one message that never ends.
    const pieces = await connect() as WebSocket;
    const closedPieces = new Promise((resolve) => pieces.on('close', resolve));
    for (let i = 0; i < 2_000; i += 1) pieces.send('x', { fin: false });
    await soon(closedPieces);

    // Bytes that arrive together with the upgrade request are counted too.
    const raw = net.connect(port, '127.0.0.1');
    const closedRaw = new Promise((resolve) => raw.on('close', resolve));
    raw.on('error', () => {});
    raw.resume();
    const head = 'GET /mcp/peer HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n';
    raw.write(Buffer.concat([Buffer.from(head), Buffer.from([0x01, 0xfe, 0x20, 0x00, 0, 0, 0, 0]), Buffer.alloc(8 * 1024)]));
    await soon(closedRaw);
  } finally {
    stop();
  }
});

test('SEC-MSG-004 AC-2: the MCP listener judges the address before a connection takes a place, so refused addresses cannot fill them', () => {
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  const upgrade = index.split('onUpgrade: createPeerUpgradeHandler({')[1]!.split('}),')[0]!;
  assert.match(upgrade, /&& mcpAddressDenial\(\{ remoteAddress: req\.socket\.remoteAddress, headers: req\.headers \}\) === null/);
});

test('SEC-MSG-004 AC-4: a connection whose hello was accepted carries messages up to 1 MiB', async () => {
  const { calls, connect, stop } = await peerListener();
  try {
    const client = await connect() as WebSocket;
    const frames: Rec[] = [];
    client.on('message', (data) => frames.push(JSON.parse(String(data)) as Rec));
    client.send(helloOf('corp'));
    await waitFor(() => frames.some((frame) => frame.t === 'welcome'));
    const text = 'x'.repeat(PEER_MAX_FRAME_BYTES - 200);
    for (const id of ['1', '2', '3']) client.send(JSON.stringify({ t: 'call', id, tool: 'x.y', arguments: { text }, scopes: [] }));
    await waitFor(() => calls.length === 3);
    assert.ok(calls.every((args) => args.text === text));
  } finally {
    stop();
  }
});

test('FR-MCP-016 AC-2/AC-3: with a pinned fingerprint the key goes out only to the matching certificate', async () => {
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'peer-test' }], { keySize: 2048, algorithm: 'sha256' });
  const fingerprint = new crypto.X509Certificate(pems.cert).fingerprint256.replace(/:/g, '').toLowerCase();
  const received: string[] = [];
  const server = https.createServer({ cert: pems.cert, key: pems.private });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('message', (data) => received.push(String(data)));
  }));
  const port = await listen(server);
  const url = `wss://127.0.0.1:${port}/mcp/peer`;
  try {
    let closedWith: string | undefined;
    const wrong = dialPeerWebSocket({ name: 'a', url, accessKey: 'k', enabled: true, tlsFingerprintSha256: '0'.repeat(64) }, {
      onOpen: () => wrong.send('{"t":"hello","key":"k"}'),
      onText: () => {},
      onClose: (reason) => { closedWith = reason; },
    });
    await waitFor(() => closedWith !== undefined);
    assert.equal(closedWith, 'PEER_TLS_FINGERPRINT_MISMATCH');
    assert.deepEqual(received, []);

    let opened = false;
    const right = dialPeerWebSocket({ name: 'a', url, accessKey: 'k', enabled: true, tlsFingerprintSha256: fingerprint }, {
      onOpen: () => { opened = true; right.send('{"t":"hello","key":"k"}'); },
      onText: () => {},
      onClose: () => {},
    });
    await waitFor(() => received.length === 1);
    assert.equal(opened, true);
    right.close();
    // Without a pin the certificate is remembered on first use (FR-MCP-024 AC-3, peerLinkSimpleConnect.test.ts);
    // the earlier "unpinned self-signed fails ordinary verification" no longer holds.
  } finally {
    wss.close();
    server.closeAllConnections();
    server.close();
  }
});

test('SEC-BGSTAB-002 AC-1 AC-2: an address outside the allow list is refused before its path is read, and a bad path never throws', () => {
  const order: string[] = [];
  const written: string[] = [];
  const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { written.push(String(chunk)); done(); } });
  const request = (url: string) => {
    const req = { headers: {}, socket: { remoteAddress: '203.0.113.9' } } as unknown as http.IncomingMessage;
    Object.defineProperty(req, 'url', { get: () => { order.push('url'); return url; } });
    return req;
  };
  const manager = { accept: () => assert.fail('nothing may be accepted') } as unknown as ReturnType<typeof createPeerLinkManager>;
  const denied = createPeerUpgradeHandler({ manager, isAllowed: () => { order.push('allow'); return false; } });
  assert.equal(denied(request('//['), socket, Buffer.alloc(0)), true);
  assert.deepEqual(order, ['allow']);
  assert.match(written[0]!, /^HTTP\/1\.1 403/);
  const open = createPeerUpgradeHandler({ manager, isAllowed: () => true });
  for (const url of ['//', '//[', 'http://[', '*', '//x/mcp/peer']) assert.equal(open(request(url), socket, Buffer.alloc(0)), false, url);
});

/** A client that opens a peer connection and says `hello`, but never answers a close. */
async function deafClient(port: number, hello: string) {
  const socket = net.connect(port, '127.0.0.1');
  const state = { socket, text: '', closed: false };
  socket.on('error', () => {});
  socket.on('data', (chunk) => { state.text += chunk.toString('latin1'); });
  socket.on('close', () => { state.closed = true; });
  socket.write('GET /mcp/peer HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n');
  await waitFor(() => state.text.includes('\r\n\r\n'));
  // A text frame with a 16-bit length and a mask of zeros.
  const head = Buffer.from([0x81, 0xfe, hello.length >> 8, hello.length & 0xff, 0, 0, 0, 0]);
  socket.write(Buffer.concat([head, Buffer.from(hello)]));
  return state;
}

test('SEC-MSG-004 AC-2: a connection refused before its hello is accepted gets its bye and gives its place back soon, also when it does not answer', async () => {
  const { port, connect, stop } = await peerListener();
  const deaf: Awaited<ReturnType<typeof deafClient>>[] = [];
  try {
    for (let i = 0; i < PEER_MAX_UNAUTHENTICATED_PER_ADDRESS; i += 1) deaf.push(await deafClient(port, '{"t":"hello","v":99}'.padEnd(200)));
    await waitFor(() => deaf.every((client) => client.closed), 4_000);
    for (const client of deaf) assert.match(client.text, /"t":"bye","code":"PEER_PROTOCOL_ERROR"/);
    assert.ok(await connect() instanceof WebSocket);
  } finally {
    for (const client of deaf) client.socket.destroy();
    stop();
  }
});

test('SEC-MSG-004 AC-4: an accepted connection still gets the usual time to answer a close', async () => {
  const { port, manager, stop } = await peerListener();
  const client = await deafClient(port, helloOf('corp').padEnd(200));
  try {
    await waitFor(() => manager.hasPeer('corp'));
    manager.dropPeer('corp');
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal(client.closed, false);
  } finally {
    client.socket.destroy();
    stop();
  }
});
