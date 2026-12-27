// SEC-MSG-003 (#509): contacts made and connected over plain HTTP, on real loopback sockets. Every byte that reaches a
// server goes through a recording proxy, so the tests read what somebody on the network would read.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket from 'ws';
import { createPeerChallenge } from '../peer/peerKeyExchange.js';
import { createPeerLinkManager, type PeerLinkManager, type PeerSocket } from '../peer/peerLinkManager.js';
import { DEFAULT_PEER_LINK_SETTINGS, type PeerLinkEntry, type PeerLinkSettings } from '../peer/peerLinkSettings.js';
import { createPeerLinkControl, type PeerLinkControl } from '../peer/peerLinkStore.js';
import { createPeerUpgradeHandler, dialPeerWebSocket } from '../peer/peerWsTransport.js';
import { CryptoService } from '../CryptoService.js';
import { createMcpFixedAccessKeyVault } from '../McpFixedAccessKeyVault.js';
import { createMcpFixedAccessKey } from '../McpSecurityContract.js';
import { contactHttpClient, createContactRequestRawHandler } from './contactHttp.js';
import { createMessengerNet, type ContactHttp, type MessengerNet, type PeerHello } from './contacts.js';
import { createMessengerKeys, type MessengerKeyStore } from './keys.js';
import { LAN_WHITELIST, openLanPeerListener } from './lanListener.js';
import { createPeerHelloAuthenticator } from './peerAuth.js';

type Rec = Record<string, unknown>;

/** What went through the proxy, one entry per TCP connection. */
interface Recorded { toServer: Buffer[]; toClient: Buffer[] }

interface Server {
  name: string;
  net: MessengerNet;
  keys: MessengerKeyStore;
  manager: PeerLinkManager;
  links: PeerLinkControl;
  /** The address others reach this server at: the recording proxy. */
  port: number;
  recorded: Recorded[];
  /** What a peer tool called on this server answers. */
  answer: { value: Rec };
  toolCalls: Array<{ tool: string; args: Rec }>;
  stop(): Promise<void>;
}

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out: ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function recordingProxy(target: number, recorded: Recorded[]) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const entry: Recorded = { toServer: [], toClient: [] };
    recorded.push(entry);
    const upstream = net.connect(target, '127.0.0.1');
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => { client.destroy(); upstream.destroy(); });
      socket.on('close', () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    client.on('data', (chunk) => { entry.toServer.push(chunk); upstream.write(chunk); });
    upstream.on('data', (chunk) => { entry.toClient.push(chunk); client.write(chunk); });
  });
  const port = await listen(server);
  return { port, close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }) };
}

/** The payloads of the WebSocket frames in one direction; a client masks its frames, so raw bytes alone would hide them. */
function frameTexts(chunks: Buffer[]): string[] {
  const bytes = Buffer.concat(chunks);
  const headEnd = bytes.indexOf('\r\n\r\n');
  if (headEnd < 0 || !/upgrade: websocket/iu.test(bytes.subarray(0, headEnd).toString('latin1'))) return [];
  const texts: string[] = [];
  let at = headEnd + 4;
  while (at + 2 <= bytes.length) {
    const masked = (bytes[at + 1]! & 0x80) !== 0;
    let length = bytes[at + 1]! & 0x7f;
    at += 2;
    if (length === 126) { length = bytes.readUInt16BE(at); at += 2; } else if (length === 127) { length = Number(bytes.readBigUInt64BE(at)); at += 8; }
    const mask = masked ? bytes.subarray(at, at + 4) : undefined;
    if (masked) at += 4;
    const payload = Buffer.from(bytes.subarray(at, at + length));
    if (mask) payload.forEach((byte, index) => { payload[index] = byte ^ mask[index % 4]!; });
    texts.push(payload.toString('utf8'));
    at += length;
  }
  return texts;
}

/** Everything the network saw of this server: request lines, headers, bodies and WebSocket messages. */
function seen(server: Pick<Server, 'recorded'>): string {
  return server.recorded.flatMap((entry) => [
    Buffer.concat(entry.toServer).toString('latin1'),
    Buffer.concat(entry.toClient).toString('latin1'),
    ...frameTexts(entry.toServer),
    ...frameTexts(entry.toClient),
  ]).join('\n');
}

const hellos = (server: Server): Rec[] => server.recorded
  .flatMap((entry) => frameTexts(entry.toServer))
  .filter((text) => text.startsWith('{'))
  .map((text) => JSON.parse(text) as Rec)
  .filter((frame) => frame.t === 'hello');

/** The key itself, and the hash this server checks it by, are both enough to pass for the contact. */
function assertNotSeen(server: Pick<Server, 'recorded'>, secret: string) {
  const text = seen(server);
  assert.ok(text.length > 0, 'the proxy recorded nothing');
  const hash = createHash('sha256').update(secret, 'utf8').digest();
  for (const form of [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64url'), hash.toString('hex'), hash.toString('base64'), hash.toString('base64url')]) {
    assert.equal(text.includes(form), false, 'a secret went out in the clear');
  }
}

/**
 * One server: messenger keys, peer links, contacts and the company-network listener over http. `old` is a server from
 * before SEC-MSG-003: it offers no challenge, ignores one, and knows only the request secret.
 */
async function startServer(t: TestContext, name: string, options: { old?: () => boolean; dir?: string; links?: PeerLinkEntry[]; port?: number } = {}): Promise<Server> {
  const old = options.old ?? (() => false);
  const dir = options.dir ?? await fs.mkdtemp(path.join(os.tmpdir(), 'messenger-secrecy-'));
  const recorded: Recorded[] = [];
  const port = options.port ?? await freePort();
  const proxy = await recordingProxy(port, recorded);
  const keys = createMessengerKeys({ path: path.join(dir, 'keys.json') });
  const answer = { value: { ok: true } as Rec };
  const toolCalls: Server['toolCalls'] = [];
  let messenger: MessengerNet;
  let links: PeerLinkControl;
  const checkHello = createPeerHelloAuthenticator({
    keys,
    checkAddress: () => 'MCP_LOOPBACK_ONLY',
    lanAddressAllowed: () => true,
    fixedKey: async () => ({ ok: false, code: 'PEER_AUTH_FAILED' }),
  });
  const admitted = new Map<string, PeerHello>();
  const authenticate = async (credential: Parameters<typeof checkHello>[0], request: unknown, node: string) => {
    const result = await checkHello(credential, request, node);
    if (result.ok) admitted.set(node, { listener: 'lan', messengerKey: true, contactKey: keys.bound(credential)?.kind === 'contact' });
    return result;
  };
  const initial: PeerLinkSettings = { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: name, links: options.links ?? [] };
  const manager = createPeerLinkManager({
    dial: (link, handlers) => dialPeerWebSocket(link, old() ? { ...handlers, onOpen: () => handlers.onOpen() } : handlers),
    authenticate,
    authenticateProof: authenticate,
    callTool: async (tool, args) => { toolCalls.push({ tool, args }); return answer.value; },
    onKeyProven: (accessKey) => { void links.learnKeyProof(accessKey); },
    onConnected: (info) => {
      const hello = admitted.get(info.name);
      if (info.direction === 'inbound' && hello) messenger.notePeerHello(info.name, hello);
      messenger.onPeerConnected(info);
    },
    onRefused: (info) => messenger.onPeerRefused(info),
    onDisconnected: (info) => messenger.onPeerDisconnected(info),
  }, initial);
  links = createPeerLinkControl({
    store: { load: async () => initial, save: async () => {} },
    initial,
    apply: (settings) => manager.applySettings(settings),
    status: () => manager.list(),
  });
  const http: ContactHttp = async (request) => {
    // An older server knows nothing of the key exchange: its first try is the one with the secret.
    if (old() && request.method === 'POST' && !(request.body as Rec).secret) return { status: 400, body: { ok: false, code: 'INVALID_REQUEST' }, fingerprint: '' };
    return contactHttpClient(request);
  };
  messenger = createMessengerNet({
    keys,
    peers: manager,
    peerSettings: { get: () => links.settings(), update: (patch) => links.update(patch) },
    lan: {
      status: () => ({ receiving: true, port: proxy.port, protocol: 'http', allowList: [...LAN_WHITELIST] }),
      set: async () => ({ ok: false, code: 'UNUSED' }),
    },
    certificateFingerprint: () => '',
    lanAddresses: () => ['127.0.0.1'],
    http,
    dataPath: path.join(dir, 'contacts.json'),
  });
  const contactRequest = createContactRequestRawHandler({
    checkAccess: () => null,
    handle: async (call) => {
      if (!old()) return messenger.handleContactRequest(call);
      const { kx: _unknown, ...body } = (call.body ?? {}) as Rec;
      const { kx: _marker, ...told } = (await messenger.handleContactRequest({ ...call, body })).body;
      return { status: told.ok === false ? 400 : 200, body: told };
    },
  });
  const opened = await openLanPeerListener({
    port,
    protocol: 'http',
    sslConfig: { certPath: '', keyPath: '', caPath: '' },
    isAllowed: () => true,
    accept: (socket, request, challenge) => manager.accept(socket, request, challenge),
    createChallenge: () => (old() ? undefined : manager.createChallenge()),
    contactRequest,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  manager.start();
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    manager.stop();
    await proxy.close();
    if (opened.ok) await opened.handle.close();
    await messenger.whenIdle();
    await keys.whenSaved();
  };
  t.after(async () => {
    await stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { name, net: messenger, keys, manager, links, port: proxy.port, recorded, answer, toolCalls, stop };
}

const linkState = (server: Server, name: string) => server.manager.list().find((peer) => peer.name === name);
const connected = (server: Server, name: string) => until(() => linkState(server, name)?.state === 'connected', `${server.name} connects to ${name}`);
const contactOf = (server: Server, name: string) => server.net.contactsView().find((contact) => contact.name === name);
const linkTo = (server: Server, name: string) => server.links.settings().links.find((link) => link.name === name)!;

async function addByAddress(from: Server, to: Server) {
  const added = await from.net.addContactByAddress({ name: to.name, address: `127.0.0.1:${to.port}` });
  assert.equal(added.ok, true, JSON.stringify(added));
  await from.net.tick();
  assert.equal((await to.net.acceptRequest(to.net.requestsView()[0]!.id)).ok, true);
  await from.net.tick();
  await connected(from, to.name);
  await connected(to, from.name);
}

test('SEC-MSG-003 AC-1: a contact made by address and connected over http never puts its key or a request secret on the network', async (t) => {
  const alice = await startServer(t, 'alice');
  const bob = await startServer(t, 'bob');
  await addByAddress(alice, bob);
  const link = linkTo(alice, 'bob');
  assert.equal(bob.keys.bound(link.accessKey)?.node, 'alice', 'the key alice got is the one bob issued');
  assertNotSeen(bob, link.accessKey);
  assert.doesNotMatch(seen(bob), /secret/u, 'no request secret in an address, a header or a body');
  assert.equal(contactOf(alice, 'bob')?.keyInClear, undefined);
  assert.equal(contactOf(bob, 'alice')?.keyInClear, undefined);
});

test('SEC-MSG-003 AC-1: a contact made with a connection code proves its key without sending it', async (t) => {
  const alice = await startServer(t, 'alice');
  const bob = await startServer(t, 'bob');
  const code = bob.net.connectionCode();
  assert.ok(code.ok);
  assert.equal((await alice.net.redeemCode(code.code)).ok, true);
  await connected(alice, 'bob');
  assertNotSeen(bob, linkTo(alice, 'bob').accessKey);
  assert.equal(bob.keys.allowedRooms('alice'), 'all');
});

test('SEC-MSG-003 AC-1: keys and codes handed over inside a connection are sealed, and the other side reads them unchanged', async (t) => {
  const alice = await startServer(t, 'alice');
  const bob = await startServer(t, 'bob');
  await addByAddress(alice, bob);
  const secrets = ['contact-key-0123456789', 'ticket-token-0123456789', 'bgc1.cGFpcmluZy10b2tlbg'];
  const payload = { ok: true, key: secrets[0], list: [{ ticket: { token: secrets[1], roomId: 'rm_a' } }, { code: secrets[2], answer: 'accepted' }], code: 'PLAIN_CODE', text: 'hello' };
  bob.answer.value = payload;
  alice.answer.value = payload;
  assert.deepEqual(await alice.manager.call({ peer: 'bob', tool: 'x.y', arguments: payload, scopes: [] }), payload);
  assert.deepEqual(await bob.manager.call({ peer: 'alice', tool: 'x.y', arguments: payload, scopes: [] }), payload);
  assert.deepEqual(bob.toolCalls, [{ tool: 'x.y', args: payload }]);
  assert.deepEqual(alice.toolCalls, [{ tool: 'x.y', args: payload }]);
  for (const secret of secrets) assertNotSeen(bob, secret);
  assert.match(seen(bob), /PLAIN_CODE/u, 'only keys, tokens and connection codes are sealed');
});

test('SEC-MSG-003 AC-2: a hello read off the network does not connect again', async (t) => {
  const alice = await startServer(t, 'alice');
  const bob = await startServer(t, 'bob');
  await addByAddress(alice, bob);
  const hello = hellos(bob)[0]!;
  assert.equal(hello.key, undefined);
  await alice.stop();
  await until(() => linkState(bob, 'alice') === undefined, 'bob forgets alice');
  const replies: Rec[] = [];
  const socket = new WebSocket(`ws://127.0.0.1:${bob.port}/mcp/peer`);
  socket.on('message', (data) => replies.push(JSON.parse(String(data)) as Rec));
  await new Promise((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
  const closed = new Promise((resolve) => socket.on('close', resolve));
  socket.send(JSON.stringify(hello));
  await closed;
  assert.deepEqual(replies, [{ t: 'bye', code: 'PEER_AUTH_FAILED' }]);
  assert.equal(linkState(bob, 'alice'), undefined);
});

test('SEC-MSG-003 AC-2: a poll read off the network neither gets the key nor uses the request up', async (t) => {
  const alice = await startServer(t, 'alice');
  const bob = await startServer(t, 'bob');
  assert.equal((await alice.net.addContactByAddress({ name: 'bob', address: `127.0.0.1:${bob.port}` })).ok, true);
  await alice.net.tick();
  await bob.net.acceptRequest(bob.net.requestsView()[0]!.id);
  const sent = seen(bob);
  const poll = sent.slice(sent.indexOf('GET /mcp/contact-request/'));
  const pathName = poll.split(' ')[1]!;
  const proof = /^x-buildergate-contact-proof: (.+)$/imu.exec(poll)![1]!.trim();
  const replayed = await contactHttpClient({ method: 'GET', url: `http://127.0.0.1:${bob.port}${pathName}`, headers: { 'X-BuilderGate-Contact-Proof': proof } });
  assert.equal(replayed.status, 409, JSON.stringify(replayed.body));
  await alice.net.tick();
  await connected(alice, 'bob');
});

test('SEC-MSG-003 AC-3: a new server connects to an older one as before and shows that the key travels in the clear', async (t) => {
  const alice = await startServer(t, 'alice');
  const bob = await startServer(t, 'bob', { old: () => true });
  await addByAddress(alice, bob);
  assert.equal(contactOf(alice, 'bob')?.state, 'connected');
  assert.equal(contactOf(alice, 'bob')?.keyInClear, true);
  // The recorder does see a key that is sent: the silent checks above are not blind.
  assert.ok(seen(bob).includes(linkTo(alice, 'bob').accessKey));
});

test('SEC-MSG-003 AC-3: an older server connects to a new one as before and is shown as sending its key in the clear', async (t) => {
  const alice = await startServer(t, 'alice', { old: () => true });
  const bob = await startServer(t, 'bob');
  await addByAddress(alice, bob);
  assert.equal(contactOf(bob, 'alice')?.state, 'connected');
  assert.equal(contactOf(bob, 'alice')?.keyInClear, true);
  assert.ok(seen(bob).includes(linkTo(alice, 'bob').accessKey));
});

test('SEC-MSG-003 AC-3: a contact made before the upgrade stays connected and proves its key from the first new connection', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'messenger-secrecy-'));
  const before = createMessengerKeys({ path: path.join(dir, 'keys.json') });
  const key = before.issueContactKey('alice');
  await before.whenSaved();
  const bob = await startServer(t, 'bob', { dir });
  const alice = await startServer(t, 'alice', { links: [{ name: 'bob', url: `ws://127.0.0.1:${bob.port}/mcp/peer`, accessKey: key, enabled: true, kind: 'contact' }] });
  await connected(alice, 'bob');
  assertNotSeen(bob, key);
  await until(() => linkTo(alice, 'bob').requiresKeyProof === true, 'the link remembers it');
});

test('SEC-MSG-003 AC-4: once a contact proved its key, a server that asks for the old hello gets no key', async (t) => {
  let rolledBack = false;
  const bob = await startServer(t, 'bob', { old: () => rolledBack });
  const alice = await startServer(t, 'alice');
  await addByAddress(alice, bob);
  const link = linkTo(alice, 'bob');
  assert.equal(link.requiresKeyProof, true);
  await alice.stop();
  rolledBack = true;
  // The saved link alone carries it: this is alice after a restart.
  const again = await startServer(t, 'alice', { links: [link] });
  await until(() => linkState(again, 'bob')?.lastError === 'PEER_KEY_PROOF_REQUIRED', 'alice refuses the old hello');
  assertNotSeen(bob, link.accessKey);
  assert.equal(contactOf(again, 'bob')?.error, 'KEY_PROOF_REQUIRED');
});

test('SEC-MSG-003 AC-4: a contact that proved its key is not let in with the key in the clear', async (t) => {
  let rolledBack = false;
  const bob = await startServer(t, 'bob');
  const alice = await startServer(t, 'alice', { old: () => rolledBack });
  await addByAddress(alice, bob);
  const { requiresKeyProof: _forgotten, ...link } = linkTo(alice, 'bob');
  await alice.stop();
  rolledBack = true;
  const again = await startServer(t, 'alice', { old: () => true, links: [link] });
  await until(() => linkState(again, 'bob')?.lastError === 'PEER_AUTH_FAILED', 'bob refuses the old hello');
  // A new connection code is the way back for a PC that has to stay on the older version.
  const code = bob.net.reconnectCode('alice');
  assert.ok(code.ok);
  assert.equal((await again.net.redeemCode(code.code)).ok, true);
});

test('SEC-MSG-003 AC-1: a server that cannot prove it knows the key is refused', async (t) => {
  const bob = await startServer(t, 'bob');
  const impostor = (socket: PeerSocket) => ({
    onText: () => socket.send(JSON.stringify({ t: 'welcome', v: 1, node: 'bob', epoch: 'e', heartbeatMs: 15_000, proof: 'A'.repeat(43) })),
    onClose: () => {},
  });
  const port = await freePort();
  const opened = await openLanPeerListener({
    port, protocol: 'http', sslConfig: { certPath: '', keyPath: '', caPath: '' }, isAllowed: () => true, contactRequest: () => false,
    accept: impostor,
    createChallenge: createPeerChallenge,
  });
  assert.ok(opened.ok);
  t.after(async () => { if (opened.ok) await opened.handle.close(); });
  const alice = await startServer(t, 'alice', { links: [{ name: 'bob', url: `ws://127.0.0.1:${port}/mcp/peer`, accessKey: bob.keys.issueContactKey('alice'), enabled: true, kind: 'contact' }] });
  await until(() => linkState(alice, 'bob')?.lastError === 'PEER_AUTH_FAILED', 'alice refuses');
  assert.notEqual(linkState(alice, 'bob')?.state, 'connected');
});

// ---- The same hello with the fixed MCP key, on /mcp/peer of the MCP listener ----

for (const { oldDialer, oldAcceptor } of [
  { oldDialer: false, oldAcceptor: false },
  { oldDialer: false, oldAcceptor: true },
  { oldDialer: true, oldAcceptor: false },
]) {
  const versions = `${oldDialer ? 'an older' : 'a new'} dialer and ${oldAcceptor ? 'an older' : 'a new'} server`;
  const keyIsSent = oldDialer || oldAcceptor;
  test(`SEC-MSG-003 AC-1 AC-3: an MCP remote link between ${versions} connects, the key ${keyIsSent ? 'sent as before' : 'never sent'}`, async (t) => {
    const generated = createMcpFixedAccessKey() as Rec;
    const accessKey = String(generated.accessKey);
    const vault = createMcpFixedAccessKeyVault({
      cipher: new CryptoService('machine-a'),
      initial: { fixedAccessKeyHash: String(generated.keyHash) },
      persist: async () => ({ ok: true }),
    });
    const check = async (token: string) => (vault.verify(token) ? { ok: true as const, scopes: ['mcp:sessions.list'] } : { ok: false as const, code: 'PEER_AUTH_FAILED' });
    const authenticate = createPeerHelloAuthenticator({
      keys: { authenticate: () => null },
      checkAddress: () => null,
      fixedKey: async (credential) => (typeof credential === 'string' ? check(credential) : await vault.withProvenKey(credential, check) ?? { ok: false, code: 'PEER_AUTH_FAILED' }),
    });
    const acceptor = createPeerLinkManager({
      dial: () => assert.fail('unused'),
      authenticate,
      ...(oldAcceptor ? {} : { authenticateProof: authenticate }),
      callTool: async (tool) => ({ ok: true, tool }),
    }, { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'azure' });
    const listener = http.createServer();
    const onUpgrade = createPeerUpgradeHandler({ manager: acceptor, isAllowed: () => true });
    listener.on('upgrade', (request, socket, head) => { if (!onUpgrade(request, socket, head)) socket.destroy(); });
    const recorded: Recorded[] = [];
    const proxy = await recordingProxy(await listen(listener), recorded);
    const proven: string[] = [];
    const dialer = createPeerLinkManager({
      dial: (link, handlers) => dialPeerWebSocket(link, oldDialer ? { ...handlers, onOpen: () => handlers.onOpen() } : handlers),
      authenticate: async () => ({ ok: false, code: 'PEER_AUTH_FAILED' }),
      callTool: async () => ({ ok: true }),
      onKeyProven: (key) => { proven.push(key); },
    }, { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'corp', links: [{ name: 'azure', url: `ws://127.0.0.1:${proxy.port}/mcp/peer`, accessKey, enabled: true }] });
    t.after(async () => {
      dialer.stop();
      acceptor.stop();
      await proxy.close();
      listener.closeAllConnections();
      listener.close();
    });
    dialer.start();
    await until(() => dialer.list()[0]?.state === 'connected', 'the link comes up');
    assert.deepEqual(await dialer.call({ peer: 'azure', tool: 'x.y', arguments: {}, scopes: [] }), { ok: true, tool: 'x.y' });
    assert.equal(dialer.list()[0]?.keyInClear, keyIsSent ? true : undefined);
    assert.deepEqual(proven, keyIsSent ? [] : [accessKey]);
    if (keyIsSent) assert.ok(seen({ recorded }).includes(accessKey));
    else assertNotSeen({ recorded }, accessKey);
  });
}
