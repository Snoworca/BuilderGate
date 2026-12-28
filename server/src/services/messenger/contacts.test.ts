// FR-MSG-008, FR-MSG-009 (room links), FR-MSG-014 (contract §1, §7, §9): contacts, connection
// codes, the add-by-address request flow, room links and the LAN toggle, over in-memory fakes.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMessengerKeys, CONTACT_SCOPES } from './keys.js';
import {
  checkContactName,
  CONTACT_REQUEST_TTL_MS,
  createMessengerNet,
  decodeMessengerCode,
  MESSENGER_CONTACT_KEY_TOOL,
  MESSENGER_CONTACT_REQUEST_ANSWER_TOOL,
  MESSENGER_CONTACT_REQUEST_TOOL,
  type ContactHttp,
  type MessengerNet,
} from './contacts.js';
import { DEFAULT_PEER_LINK_SETTINGS, validatePeerLinkSettings, type PeerLinkSettings } from '../peer/peerLinkSettings.js';
import type { PeerStatus } from '../peer/peerLinkManager.js';
import { CONTACT_PROOF_HEADER } from './contactExchange.js';
import { createLanReceiver, type LanProtocol } from './lanListener.js';
import { createPeerUpgradeHandler, dialPeerWebSocket } from '../peer/peerWsTransport.js';
import { createPeerHelloAuthenticator } from './peerAuth.js';

type Rec = Record<string, unknown>;
const FP_A = 'aa'.repeat(32);
const FP_B = 'bb'.repeat(32);

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'messenger-net-'));
}

interface Side {
  net: MessengerNet;
  settings: () => PeerLinkSettings;
  peers: PeerStatus[];
  dropped: string[];
  notes: string[];
  lanState: { receiving: boolean; port: number; busy: boolean; protocol: LanProtocol; allowList: string[] };
  keys: ReturnType<typeof createMessengerKeys>;
  clock: { t: number };
  /** Peer tool calls this server made over its links. */
  calls: Array<{ peer: string; tool: string; arguments: Rec }>;
}

async function makeSide(name: string, opts: {
  http?: ContactHttp;
  fp?: string;
  redeemInvite?: (payload: Rec) => Promise<Rec>;
  clock?: { t: number };
  receiving?: boolean;
  protocol?: LanProtocol;
  dir?: string;
  /** Links saved before the test, e.g. one set up in the MCP panel. */
  links?: PeerLinkSettings['links'];
  /** What a peer tool call over a link answers (default ok). */
  callAnswer?: (call: { peer: string; tool: string; arguments: Rec }) => Rec | Promise<Rec>;
  /** While `on`, the settings store fails on write (a disk error). */
  failUpdate?: { on: boolean };
} = {}): Promise<Side> {
  const dir = opts.dir ?? await tempDir();
  const clock = opts.clock ?? { t: 0 };
  let current: PeerLinkSettings = { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: name, links: opts.links ?? [] };
  const peers: PeerStatus[] = [];
  const dropped: string[] = [];
  const notes: string[] = [];
  const calls: Side['calls'] = [];
  // The HTTPS path is the default here so the certificate tests keep their subject; http has its own tests.
  const lanState = { receiving: opts.receiving ?? true, port: 3334, busy: false, protocol: opts.protocol ?? 'https' as LanProtocol, allowList: ['10.0.0.0/8'] };
  let n = 0;
  const keys = createMessengerKeys({ path: path.join(dir, 'keys.json'), now: () => clock.t, random: () => `${name}-key-${++n}` });
  const net = createMessengerNet({
    keys,
    peers: {
      nodeName: () => current.nodeName,
      list: () => peers,
      dropPeer: (peer) => { dropped.push(peer); },
      call: async (input) => {
        const call = { peer: input.peer, tool: input.tool, arguments: input.arguments };
        calls.push(call);
        return opts.callAnswer ? opts.callAnswer(call) : { ok: true };
      },
    },
    peerSettings: {
      get: () => current,
      update: async (patch) => {
        if (opts.failUpdate?.on) throw new Error('EIO: settings write failed');
        const checked = validatePeerLinkSettings(patch, current);
        if (!checked.ok) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: checked.fieldErrors };
        current = checked.settings;
        return { ok: true };
      },
    },
    lan: {
      status: () => ({ receiving: lanState.receiving, port: lanState.port, protocol: lanState.protocol, allowList: lanState.allowList }),
      set: async (input) => {
        const port = input.port ?? lanState.port;
        if (input.receiving && lanState.busy) return { ok: false, code: 'LAN_PORT_IN_USE', port };
        lanState.receiving = input.receiving;
        lanState.port = port;
        lanState.protocol = input.protocol ?? lanState.protocol;
        lanState.allowList = input.allowList ?? lanState.allowList;
        return { ok: true, receiving: lanState.receiving, port, protocol: lanState.protocol, allowList: lanState.allowList };
      },
    },
    certificateFingerprint: () => opts.fp ?? FP_A,
    lanAddresses: () => ['192.168.0.5', '10.1.2.3'],
    http: opts.http ?? (async () => ({ status: 0, body: {}, fingerprint: '' })),
    redeemInvite: opts.redeemInvite,
    notify: (reason) => { notes.push(reason); },
    dataPath: path.join(dir, 'contacts.json'),
    now: () => clock.t,
    random: (() => { let i = 0; return () => `${name}-r${++i}`; })(),
  });
  return { net, settings: () => current, peers, dropped, notes, lanState, keys, clock, calls };
}

/**
 * Routes the requester's HTTP calls into the other side's contact-request handler, seen with `fp`
 * over https and with no certificate over http. `serves` limits the protocols the other side answers.
 */
function wireTo(target: () => Side, fp: { value: string }, serves: LanProtocol[] = ['http', 'https']): ContactHttp {
  return async (request) => {
    const url = new URL(request.url);
    const protocol = url.protocol === 'https:' ? 'https' : 'http';
    if (!serves.includes(protocol)) return { status: 0, body: {}, fingerprint: '' };
    const answer = await target().net.handleContactRequest({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: request.body,
      remoteAddress: '192.168.0.9',
      proof: request.headers?.[CONTACT_PROOF_HEADER],
    });
    return { ...answer, fingerprint: protocol === 'https' ? fp.value : '' };
  };
}

test('FR-MSG-008 AC-1: names with spaces, ::, @ or /, my own name and a taken name are refused with their own codes', () => {
  const context = { myName: 'alice', taken: ['Bob'] };
  assert.equal(checkContactName('김 철수', context), 'NAME_HAS_SPACE');
  assert.equal(checkContactName('a::b', context), 'NAME_INVALID_CHAR');
  assert.equal(checkContactName('a@b', context), 'NAME_INVALID_CHAR');
  assert.equal(checkContactName('a/b', context), 'NAME_INVALID_CHAR');
  assert.equal(checkContactName('a!b', context), 'NAME_INVALID_CHAR');
  assert.equal(checkContactName('', context), 'NAME_EMPTY');
  assert.equal(checkContactName('x'.repeat(33), context), 'NAME_TOO_LONG');
  assert.equal(checkContactName('ALICE', context), 'NAME_IS_SELF');
  assert.equal(checkContactName('bob', context), 'NAME_TAKEN');
  assert.equal(checkContactName('김철수_대리', context), null);
});

test('FR-MSG-008 AC-2: renaming me checks the name and changes the peer-link node name', async () => {
  const side = await makeSide('alice');
  assert.deepEqual(await side.net.renameMe('my name'), { ok: false, code: 'NAME_HAS_SPACE' });
  const renamed = await side.net.renameMe('홍길동_팀장');
  assert.equal(renamed.ok, true, JSON.stringify(renamed));
  assert.equal(side.settings().nodeName, '홍길동_팀장');
  assert.ok(side.notes.includes('me-renamed'));
});

test('FR-MSG-008 AC-4: a connection code carries my name, my LAN addresses, the certificate hash and a one-time token', async () => {
  const side = await makeSide('alice');
  const issued = side.net.connectionCode();
  assert.equal(issued.ok, true);
  assert.match(issued.code, /^bgc1\./u);
  const decoded = decodeMessengerCode(issued.code);
  assert.equal(decoded?.kind, 'contact');
  const payload = decoded!.payload;
  assert.equal(payload.name, 'alice');
  assert.deepEqual(payload.urls, ['wss://192.168.0.5:3334/mcp/peer', 'wss://10.1.2.3:3334/mcp/peer']);
  assert.equal(payload.fp, FP_A);
  assert.deepEqual(side.keys.authenticate(String(payload.token), 'bob'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.deepEqual(side.net.connectInfo(), { urls: payload.urls, fp: FP_A });
});

test('FR-MSG-008 AC-4: redeeming a connection code adds a contact link with the token and pinned certificate, no acceptance needed', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  const redeemed = await bob.net.redeemCode(alice.net.connectionCode().code);
  assert.equal(redeemed.ok, true, JSON.stringify(redeemed));
  assert.equal(redeemed.kind, 'contact');
  const link = bob.settings().links[0]!;
  assert.equal(link.name, 'alice');
  assert.equal(link.url, 'wss://192.168.0.5:3334/mcp/peer');
  assert.equal(link.tlsFingerprintSha256, FP_A);
  assert.equal(link.kind, 'contact', 'FR-MSG-008 AC-8 (M1): a messenger contact link is told apart from an MCP link');
  assert.deepEqual(alice.keys.authenticate(link.accessKey, 'bob'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.deepEqual(bob.net.contactsView(), [{ name: 'alice', state: 'disconnected', address: '192.168.0.5:3334' }]);
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  assert.equal(bob.net.contactsView()[0]!.state, 'connected');
  assert.ok(bob.notes.includes('contact-added'));
});

test('FR-MSG-008 AC-4: a code from myself, a broken code and an invite code without a handler are refused', async () => {
  const alice = await makeSide('alice');
  assert.deepEqual(await alice.net.redeemCode(alice.net.connectionCode().code), { ok: false, code: 'NAME_IS_SELF' });
  assert.deepEqual(await alice.net.redeemCode('bgc1.???'), { ok: false, code: 'CODE_INVALID' });
  assert.deepEqual(await alice.net.redeemCode('hello'), { ok: false, code: 'CODE_INVALID' });
  const invite = `bgi1.${Buffer.from(JSON.stringify({ v: 1, ticket: { roomId: 'rm_a' }, invitedBy: 'bob' })).toString('base64url')}`;
  assert.deepEqual(await alice.net.redeemCode(invite), { ok: false, code: 'INVITE_UNSUPPORTED' });
  const withHook = await makeSide('carol', { redeemInvite: async (payload) => ({ ok: true, kind: 'invite', invite: { id: 'inv1', from: payload.invitedBy } }) });
  assert.deepEqual(await withHook.net.redeemCode(invite), { ok: true, kind: 'invite', invite: { id: 'inv1', from: 'bob' } });
});

test('FR-MSG-008 AC-3/AC-5: adding by address asks the other side, waits for acceptance, then links with the pinned certificate', async () => {
  const seen = { value: FP_B };
  let bob: Side;
  const alice = await makeSide('alice', { http: wireTo(() => bob, seen) });
  bob = await makeSide('bob', { fp: FP_B });
  const added = await alice.net.addContactByAddress({ name: 'bob', address: 'https://192.168.0.9:3333' });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.deepEqual(alice.net.contactsView(), [{ name: 'bob', state: 'requested', address: '192.168.0.9:3333' }]);
  const requests = bob.net.requestsView();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.fromNode, 'alice');
  assert.deepEqual(bob.net.contactsView(), [{ name: 'alice', state: 'pending-in' }]);
  assert.ok(bob.notes.includes('request-received'));

  await alice.net.tick();
  assert.equal(alice.settings().links.length, 0, 'nothing is linked before acceptance');

  assert.equal((await bob.net.acceptRequest(requests[0]!.id)).ok, true);
  assert.deepEqual(bob.net.requestsView(), []);
  await alice.net.tick();
  const link = alice.settings().links[0]!;
  assert.equal(link.name, 'bob');
  assert.equal(link.url, 'wss://192.168.0.9:3333/mcp/peer');
  assert.equal(link.tlsFingerprintSha256, FP_B);
  assert.deepEqual(bob.keys.authenticate(link.accessKey, 'alice'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.deepEqual(alice.net.contactsView(), [{ name: 'bob', state: 'disconnected', address: '192.168.0.9:3333' }]);
  assert.deepEqual(bob.net.contactsView(), [{ name: 'alice', state: 'disconnected' }]);
});

test('FR-MSG-008 AC-3: a declined request goes away on the requester side', async () => {
  const seen = { value: FP_B };
  let bob: Side;
  const alice = await makeSide('alice', { http: wireTo(() => bob, seen) });
  bob = await makeSide('bob');
  await alice.net.addContactByAddress({ name: 'bob', address: '192.168.0.9' });
  await bob.net.declineRequest(bob.net.requestsView()[0]!.id);
  await alice.net.tick();
  assert.deepEqual(alice.net.contactsView(), []);
  assert.deepEqual(alice.settings().links, []);
});

test('FR-MSG-008 AC-5: a certificate that changes while waiting stops the request with TLS_FINGERPRINT_CHANGED', async () => {
  const seen = { value: FP_B };
  let bob: Side;
  const alice = await makeSide('alice', { http: wireTo(() => bob, seen) });
  bob = await makeSide('bob');
  await alice.net.addContactByAddress({ name: 'bob', address: 'https://192.168.0.9:3333' });
  await bob.net.acceptRequest(bob.net.requestsView()[0]!.id);
  seen.value = FP_A;
  await alice.net.tick();
  assert.deepEqual(alice.settings().links, []);
  assert.deepEqual(alice.net.contactsView(), [{ name: 'bob', state: 'requested', address: '192.168.0.9:3333', error: 'TLS_FINGERPRINT_CHANGED' }]);
});

test('FR-MSG-008 AC-5: a linked contact whose certificate changed shows TLS_FINGERPRINT_CHANGED', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  await bob.net.redeemCode(alice.net.connectionCode().code);
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'disconnected', queued: 0, lastError: 'PEER_TLS_FINGERPRINT_MISMATCH' });
  assert.equal(bob.net.contactsView()[0]!.error, 'TLS_FINGERPRINT_CHANGED');
});

test('FR-MSG-008 AC-3 (contract §7): an unreachable address answers ADDRESS_UNREACHABLE and a bad one ADDRESS_INVALID', async () => {
  const alice = await makeSide('alice');
  assert.deepEqual(await alice.net.addContactByAddress({ name: 'bob', address: '192.168.0.9:3333' }), { ok: false, code: 'ADDRESS_UNREACHABLE' });
  assert.deepEqual(await alice.net.addContactByAddress({ name: 'bob', address: 'not an address' }), { ok: false, code: 'ADDRESS_INVALID' });
  assert.deepEqual(await alice.net.addContactByAddress({ name: 'my bob', address: '192.168.0.9' }), { ok: false, code: 'NAME_HAS_SPACE' });
});

test('contract §7: at most 20 incoming requests wait; the oldest is dropped', async () => {
  const bob = await makeSide('bob');
  for (let i = 0; i < 21; i += 1) {
    bob.clock.t = i;
    const answer = await bob.net.handleContactRequest({ method: 'POST', path: '/mcp/contact-request', query: {}, body: { fromNode: `n${i}`, secret: `secret-value-${i}-xxxxxxxx` }, remoteAddress: `10.0.0.${i}` });
    assert.equal(answer.status, 200);
  }
  const nodes = bob.net.requestsView().map((request) => request.fromNode);
  assert.equal(nodes.length, 20);
  assert.equal(nodes.includes('n0'), false);
  assert.equal(nodes.includes('n20'), true);
});

test('contract §7: a request with a bad name or secret is refused, and polling needs the right secret', async () => {
  const bob = await makeSide('bob');
  const bad = await bob.net.handleContactRequest({ method: 'POST', path: '/mcp/contact-request', query: {}, body: { fromNode: 'a b', secret: 'x'.repeat(20) }, remoteAddress: '' });
  assert.equal(bad.status, 400);
  const made = await bob.net.handleContactRequest({ method: 'POST', path: '/mcp/contact-request', query: {}, body: { fromNode: 'alice', secret: 's'.repeat(20) }, remoteAddress: '' });
  const id = String((made.body as Rec).id);
  const wrong = await bob.net.handleContactRequest({ method: 'GET', path: `/mcp/contact-request/${id}`, query: { secret: 'z'.repeat(20) }, body: undefined, remoteAddress: '' });
  assert.equal(wrong.status, 404);
  const right = await bob.net.handleContactRequest({ method: 'GET', path: `/mcp/contact-request/${id}`, query: { secret: 's'.repeat(20) }, body: undefined, remoteAddress: '' });
  assert.deepEqual(right, { status: 200, body: { ok: true, state: 'pending', name: 'bob' } });
});

test('contract §1: a link that turns out to have another name is renamed to the remote\'s own name', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  await bob.net.redeemCode(alice.net.connectionCode().code);
  bob.net.onPeerConnected({ name: 'alice', direction: 'outbound', remoteNode: 'alice_kim' });
  await bob.net.whenIdle();
  assert.equal(bob.settings().links[0]!.name, 'alice_kim');
  assert.ok(bob.notes.includes('contact-renamed'));
  // Same name: nothing happens.
  bob.notes.length = 0;
  bob.net.onPeerConnected({ name: 'alice_kim', direction: 'outbound', remoteNode: 'alice_kim' });
  await bob.net.whenIdle();
  assert.deepEqual(bob.notes, []);
});

test('FR-MSG-008 AC-6: removing a contact removes its link, revokes the key I gave it and drops its connection', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  const code = alice.net.connectionCode().code;
  await bob.net.redeemCode(code);
  const key = bob.settings().links[0]!.accessKey;
  alice.keys.authenticate(key, 'bob');
  assert.deepEqual(alice.net.contactsView(), [{ name: 'bob', state: 'disconnected' }]);
  assert.deepEqual(await alice.net.removeContact('bob'), { ok: true });
  assert.equal(alice.keys.authenticate(key, 'bob'), null);
  assert.deepEqual(alice.dropped, ['bob']);
  assert.deepEqual(alice.net.contactsView(), []);
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  assert.deepEqual(bob.settings().links, []);
  assert.deepEqual(await bob.net.removeContact('nobody'), { ok: false, code: 'CONTACT_NOT_FOUND' });
});

test('FR-MSG-009: a room link is kept out of the contact list and is not a contact', async () => {
  const bob = await makeSide('bob');
  await bob.net.ensureRoomLink({ hostNode: 'host1', urls: ['wss://10.0.0.7:3333/mcp/peer'], fp: FP_A, token: 'ticket-1' });
  const link = bob.settings().links[0]!;
  assert.equal(link.kind, 'room');
  assert.equal(link.accessKey, 'ticket-1');
  assert.deepEqual(bob.net.contactsView(), []);
  assert.equal(bob.net.isContact('host1'), false);
  // A newer ticket replaces the key.
  await bob.net.ensureRoomLink({ hostNode: 'host1', urls: ['wss://10.0.0.7:3333/mcp/peer'], fp: FP_A, token: 'ticket-2' });
  assert.equal(bob.settings().links.length, 1);
  assert.equal(bob.settings().links[0]!.accessKey, 'ticket-2');
  await bob.net.dropRoomLink('host1');
  assert.deepEqual(bob.settings().links, []);
});

test('FR-MSG-009: a room link to someone who is already a contact changes nothing', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  await bob.net.redeemCode(alice.net.connectionCode().code);
  const before = JSON.stringify(bob.settings().links);
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['wss://10.0.0.7:3333/mcp/peer'], fp: FP_A, token: 'ticket-1' });
  assert.equal(JSON.stringify(bob.settings().links), before);
  assert.equal(bob.net.isContact('alice'), true);
  await bob.net.dropRoomLink('alice');
  assert.equal(bob.settings().links.length, 1, 'dropRoomLink leaves a contact link alone');
});

test('FR-MSG-008 AC-4 (contract §7): a link that does not come up moves to the next address of its code', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  await bob.net.redeemCode(alice.net.connectionCode().code);
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connecting', queued: 0 });
  bob.clock.t = 5_000;
  await bob.net.tick();
  assert.equal(bob.settings().links[0]!.url, 'wss://192.168.0.5:3334/mcp/peer');
  bob.clock.t = 20_000;
  await bob.net.tick();
  assert.equal(bob.settings().links[0]!.url, 'wss://10.1.2.3:3334/mcp/peer');
  bob.peers[0]!.state = 'connected';
  bob.clock.t = 60_000;
  await bob.net.tick();
  assert.equal(bob.settings().links[0]!.url, 'wss://10.1.2.3:3334/mcp/peer');
});

test('FR-MSG-014: the LAN toggle goes to the dedicated listener and reports its port; the MCP config is not touched', async () => {
  const side = await makeSide('alice', { receiving: false });
  const rest = { protocol: 'https', allowList: ['10.0.0.0/8'] };
  assert.deepEqual(await side.net.lan(), { ok: true, receiving: false, port: 3334, ...rest });
  assert.deepEqual(await side.net.setLan({ receiving: true, port: 4000 }), { ok: true, receiving: true, port: 4000, ...rest });
  assert.deepEqual(await side.net.lan(), { ok: true, receiving: true, port: 4000, ...rest });
  assert.ok(side.notes.includes('lan-changed'));
  assert.deepEqual(await side.net.setLan({ receiving: false }), { ok: true, receiving: false, port: 4000, ...rest });
});

test('FR-MSG-014: a busy port answers LAN_PORT_IN_USE with the port', async () => {
  const side = await makeSide('alice', { receiving: false });
  side.lanState.busy = true;
  assert.deepEqual(await side.net.setLan({ receiving: true }), { ok: false, code: 'LAN_PORT_IN_USE', port: 3334 });
});

test('FR-MSG-014: without a server certificate LAN receiving answers LAN_TLS_UNAVAILABLE and changes nothing', async () => {
  const side = await makeSide('alice', { fp: '', receiving: false });
  assert.deepEqual(await side.net.setLan({ receiving: true }), { ok: false, code: 'LAN_TLS_UNAVAILABLE', reason: 'NO_SERVER_CERTIFICATE' });
  assert.equal(side.lanState.receiving, false);
});

test('FR-MSG-014 AC-3: over http receiving turns on without a certificate; choosing https still needs one', async () => {
  const side = await makeSide('alice', { fp: '', receiving: false, protocol: 'http' });
  const on = await side.net.setLan({ receiving: true });
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.equal(side.lanState.receiving, true);
  assert.deepEqual(await side.net.setLan({ receiving: true, protocol: 'https' }), { ok: false, code: 'LAN_TLS_UNAVAILABLE', reason: 'NO_SERVER_CERTIFICATE' });
  assert.equal(side.lanState.protocol, 'http');
});

test('FR-MSG-014 AC-4: the allow list goes to the listener with the rest of the LAN settings', async () => {
  const side = await makeSide('alice', { protocol: 'http' });
  const saved = await side.net.setLan({ receiving: true, allowList: ['*'] });
  assert.equal(saved.ok, true);
  assert.deepEqual(side.lanState.allowList, ['*']);
  assert.deepEqual((await side.net.lan()).allowList, ['*']);
});

test('FR-MSG-008 AC-4, FR-MSG-009 AC-1: over http the addresses handed out are ws:// and carry no certificate hash', async () => {
  const alice = await makeSide('alice', { protocol: 'http' });
  assert.deepEqual(alice.net.connectInfo(), { urls: ['ws://192.168.0.5:3334/mcp/peer', 'ws://10.1.2.3:3334/mcp/peer'], fp: '' });
  const payload = decodeMessengerCode(alice.net.connectionCode().code)!.payload;
  assert.deepEqual(payload.urls, ['ws://192.168.0.5:3334/mcp/peer', 'ws://10.1.2.3:3334/mcp/peer']);
  assert.equal(payload.fp, '');
  const bob = await makeSide('bob', { protocol: 'http' });
  assert.equal((await bob.net.redeemCode(alice.net.connectionCode().code)).ok, true);
  const link = bob.settings().links[0]!;
  assert.equal(link.url, 'ws://192.168.0.5:3334/mcp/peer');
  assert.equal(link.tlsFingerprintSha256, undefined);
});

test('FR-MSG-008 AC-7: an address without a scheme tries http first and links over ws:// with no certificate pinned', async () => {
  const seen = { value: FP_B };
  const urls: string[] = [];
  let bob: Side;
  const wired = wireTo(() => bob, seen);
  const alice = await makeSide('alice', { http: async (request) => { urls.push(request.url); return wired(request); } });
  bob = await makeSide('bob', { protocol: 'http' });
  assert.equal((await alice.net.addContactByAddress({ name: 'bob', address: '192.168.0.9:3334' })).ok, true);
  await bob.net.acceptRequest(bob.net.requestsView()[0]!.id);
  await alice.net.tick();
  assert.match(urls[0]!, /^http:\/\/192\.168\.0\.9:3334\/mcp\/contact-request$/u);
  assert.ok(urls.every((url) => url.startsWith('http://')), urls.join(','));
  const link = alice.settings().links[0]!;
  assert.equal(link.url, 'ws://192.168.0.9:3334/mcp/peer');
  assert.equal(link.tlsFingerprintSha256, undefined);
});

test('FR-MSG-008 AC-7: an address without a scheme falls back to https when http does not answer, and pins the certificate', async () => {
  const seen = { value: FP_B };
  const urls: string[] = [];
  let bob: Side;
  const wired = wireTo(() => bob, seen, ['https']);
  const alice = await makeSide('alice', { http: async (request) => { urls.push(request.url); return wired(request); } });
  bob = await makeSide('bob', { fp: FP_B });
  assert.equal((await alice.net.addContactByAddress({ name: 'bob', address: '192.168.0.9:3334' })).ok, true);
  assert.deepEqual(urls, ['http://192.168.0.9:3334/mcp/contact-request', 'https://192.168.0.9:3334/mcp/contact-request']);
  await bob.net.acceptRequest(bob.net.requestsView()[0]!.id);
  await alice.net.tick();
  const link = alice.settings().links[0]!;
  assert.equal(link.url, 'wss://192.168.0.9:3334/mcp/peer');
  assert.equal(link.tlsFingerprintSha256, FP_B);
});

test('FR-MSG-008 AC-7: a scheme written in the address is the only one tried', async () => {
  const urls: string[] = [];
  const alice = await makeSide('alice', { http: async (request) => { urls.push(request.url); return { status: 0, body: {}, fingerprint: '' }; } });
  await alice.net.addContactByAddress({ name: 'bob', address: 'http://192.168.0.9:3334' });
  await alice.net.addContactByAddress({ name: 'bob', address: 'https://192.168.0.9:3334' });
  assert.deepEqual(urls, ['http://192.168.0.9:3334/mcp/contact-request', 'https://192.168.0.9:3334/mcp/contact-request']);
});

test('FR-MSG-014: with receiving off there are no addresses to hand out, and a connection code answers LAN_OFF', async () => {
  const side = await makeSide('alice', { receiving: false });
  assert.deepEqual(side.net.connectInfo(), { urls: [], fp: FP_A });
  assert.deepEqual(side.net.connectionCode(), { ok: false, code: 'LAN_OFF' });
});

test('contract §7: the rooms side can attach the invite redeemer after creation', async () => {
  const side = await makeSide('alice');
  const invite = `bgi1.${Buffer.from(JSON.stringify({ v: 1, ticket: { roomId: 'rm_a' }, invitedBy: 'bob' })).toString('base64url')}`;
  side.net.setInviteRedeemer(async () => ({ kind: 'invite', invite: { id: 'inv9' } }));
  assert.deepEqual(await side.net.redeemCode(invite), { ok: true, kind: 'invite', invite: { id: 'inv9' } });
});

async function postRequest(side: Side, fromNode: string, secret: string, remoteAddress = '10.0.0.1') {
  return side.net.handleContactRequest({ method: 'POST', path: '/mcp/contact-request', query: {}, body: { fromNode, secret }, remoteAddress });
}

async function poll(side: Side, id: string, secret: string) {
  return side.net.handleContactRequest({ method: 'GET', path: `/mcp/contact-request/${id}`, query: { secret }, body: undefined, remoteAddress: '' });
}

test('review M1: an accepted request hands out its key once, and removing the contact leaves nothing to poll', async () => {
  const bob = await makeSide('bob');
  const made = await postRequest(bob, 'alice', 'secret-1234');
  const id = String((made.body as Rec).id);
  await bob.net.acceptRequest(id);
  const first = await poll(bob, id, 'secret-1234');
  assert.equal((first.body as Rec).state, 'accepted');
  assert.equal((await poll(bob, id, 'secret-1234')).status, 404);
  await bob.net.removeContact('alice');
  assert.equal(bob.keys.authenticate(String((first.body as Rec).key), 'alice'), null);
});

test('review M1: removing a contact also drops its waiting requests', async () => {
  const bob = await makeSide('bob');
  await postRequest(bob, 'alice', 'secret-1234');
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  assert.deepEqual(bob.net.requestsView(), []);
});

test('review M2: a second request from the same name while one waits answers 409, and one address may hold 3 at most', async () => {
  const bob = await makeSide('bob');
  assert.equal((await postRequest(bob, 'alice', 'secret-1234')).status, 200);
  assert.equal((await postRequest(bob, 'alice', 'other-secret')).status, 409);
  assert.equal((await postRequest(bob, 'n1', 'secret-1234', '10.9.9.9')).status, 200);
  assert.equal((await postRequest(bob, 'n2', 'secret-1234', '10.9.9.9')).status, 200);
  assert.equal((await postRequest(bob, 'n3', 'secret-1234', '10.9.9.9')).status, 200);
  assert.equal((await postRequest(bob, 'n4', 'secret-1234', '10.9.9.9')).status, 429);
});

test('review H1: a request from a name that is already my contact is refused', async () => {
  const bob = await makeSide('bob');
  bob.keys.issueContactKey('alice');
  const answer = await postRequest(bob, 'alice', 'secret-1234');
  assert.equal(answer.status, 409);
  assert.equal((answer.body as Rec).code, 'NAME_TAKEN');
});

test('review L4: a malformed id answers 404, not an error', async () => {
  const bob = await makeSide('bob');
  assert.equal((await poll(bob, '%E0%A4%A', 'x')).status, 404);
});

test('review L2: a request that failed is still dropped after 24 hours', async () => {
  const seen = { value: FP_B };
  let bob: Side;
  const alice = await makeSide('alice', { http: wireTo(() => bob, seen) });
  bob = await makeSide('bob');
  await alice.net.addContactByAddress({ name: 'bob', address: 'https://192.168.0.9:3333' });
  seen.value = FP_A;
  await alice.net.tick();
  assert.equal(alice.net.contactsView()[0]!.error, 'TLS_FINGERPRINT_CHANGED');
  alice.clock.t = 24 * 3_600_000 + 1;
  await alice.net.tick();
  assert.deepEqual(alice.net.contactsView(), []);
});

test('FR-MSG-008 AC-8 (supersedes review L3): adding by address someone I hold a room link to turns that link into a contact link', async () => {
  let bob: Side;
  const alice = await makeSide('alice', { http: wireTo(() => bob, { value: FP_B }) });
  bob = await makeSide('bob', { protocol: 'http' });
  await alice.net.ensureRoomLink({ hostNode: 'bob', urls: ['ws://192.168.0.9:3334/mcp/peer'], fp: '', token: 'ticket-1' });
  const added = await alice.net.addContactByAddress({ name: 'BOB', address: '192.168.0.9:3334' });
  assert.equal(added.ok, true, JSON.stringify(added));
  await bob.net.acceptRequest(bob.net.requestsView()[0]!.id);
  await alice.net.tick();
  await alice.net.whenIdle();
  const links = alice.settings().links;
  assert.equal(links.length, 1, JSON.stringify(links));
  assert.notEqual(links[0]!.kind, 'room');
  assert.notEqual(links[0]!.accessKey, 'ticket-1');
  assert.equal(alice.net.isContact('bob'), true);
});

test('review H4 / FR-MSG-008 AC-2: my name cannot change while a contact link, contact key or room link exists', async () => {
  const alice = await makeSide('alice');
  alice.keys.issueContactKey('bob');
  assert.deepEqual(await alice.net.renameMe('alice2'), { ok: false, code: 'NAME_HAS_CONTACTS' });
  await alice.net.removeContact('bob');
  const bob = await makeSide('bob');
  await alice.net.redeemCode(bob.net.connectionCode().code);
  assert.deepEqual(await alice.net.renameMe('alice2'), { ok: false, code: 'NAME_HAS_CONTACTS' });
  await alice.net.removeContact('bob');
  // A room host binds my room key to my name too.
  await alice.net.ensureRoomLink({ hostNode: 'host1', urls: ['wss://10.0.0.7:3333/mcp/peer'], fp: FP_A, token: 't' });
  assert.deepEqual(await alice.net.renameMe('alice2'), { ok: false, code: 'NAME_HAS_CONTACTS' });
  await alice.net.dropRoomLink('host1');
  assert.equal((await alice.net.renameMe('alice2')).ok, true);
});

test('FR-MSG-014: an address without a port goes to the default LAN port (MCP port + 1)', async () => {
  const urls: string[] = [];
  const alice = await makeSide('alice', { http: async (request) => { urls.push(request.url); return { status: 0, body: {}, fingerprint: '' }; } });
  await alice.net.addContactByAddress({ name: 'bob', address: '192.168.0.9' });
  assert.deepEqual(urls, ['http://192.168.0.9:3334/mcp/contact-request', 'https://192.168.0.9:3334/mcp/contact-request']);
});

test('FR-MSG-008: a contact shows when its link was last up, and that survives a restart', async () => {
  const dir = await tempDir();
  const clock = { t: 1_000 };
  const bob = await makeSide('bob', { dir, clock });
  bob.keys.issueContactKey('alice');
  assert.equal(bob.net.contactsView()[0]!.lastSeen, undefined);
  bob.net.onPeerConnected({ name: 'alice', direction: 'inbound', remoteNode: 'alice' });
  await bob.net.whenIdle();
  assert.equal(bob.net.contactsView()[0]!.lastSeen, new Date(1_000).toISOString());

  // While it stays up, the time moves on (saved at most once a minute).
  bob.peers.push({ name: 'alice', direction: 'inbound', state: 'connected', queued: 0 });
  clock.t = 30_000;
  await bob.net.tick();
  assert.equal(bob.net.contactsView()[0]!.lastSeen, new Date(1_000).toISOString());
  clock.t = 61_000;
  await bob.net.tick();
  assert.equal(bob.net.contactsView()[0]!.lastSeen, new Date(61_000).toISOString());
  await bob.net.whenIdle();

  const restarted = await makeSide('bob', { dir, clock });
  assert.equal(restarted.net.contactsView()[0]!.lastSeen, new Date(61_000).toISOString());
});

test('FR-MSG-008: lastSeen follows a link renamed to the remote\'s name, and goes with a removed contact', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  bob.clock.t = 5_000;
  await bob.net.redeemCode(alice.net.connectionCode().code);
  bob.net.onPeerConnected({ name: 'alice', direction: 'outbound', remoteNode: 'alice_kim' });
  await bob.net.whenIdle();
  assert.deepEqual(bob.net.contactsView().map((contact) => [contact.name, contact.lastSeen]), [['alice_kim', new Date(5_000).toISOString()]]);
  await bob.net.removeContact('alice_kim');
  await bob.net.redeemCode(alice.net.connectionCode().code);
  assert.equal(bob.net.contactsView()[0]!.lastSeen, undefined);
});

// SEC-MSG-003 AC-1 replaced the secret of a request with a key exchange; before, the https retry had to make a fresh secret.
test('FR-MSG-008 AC-7, SEC-MSG-003 AC-1: neither the http try nor its https retry carries a secret', async () => {
  const bodies: Rec[] = [];
  const alice = await makeSide('alice', { http: async (request) => { bodies.push(request.body as Rec); return { status: 0, body: {}, fingerprint: '' }; } });
  await alice.net.addContactByAddress({ name: 'bob', address: '192.168.0.9:3334' });
  assert.deepEqual(bodies.map((body) => Object.keys(body)), [['fromNode', 'kx'], ['fromNode', 'kx']]);
});

test('SEC-MSG-003 AC-1: a server that knows the key exchange and refuses the request is not sent a secret afterwards', async () => {
  const bodies: Rec[] = [];
  let bob: Side;
  const alice = await makeSide('alice', { http: async (request) => { bodies.push(request.body as Rec); return wireTo(() => bob, { value: '' })(request); } });
  // The same name on both sides is refused as an invalid request.
  bob = await makeSide('ALICE');
  assert.deepEqual(await alice.net.addContactByAddress({ name: 'bob', address: 'http://192.168.0.9:3334' }), { ok: false, code: 'INVALID_REQUEST' });
  assert.deepEqual(bodies.map((body) => body.secret), [undefined]);
});

test('SEC-MSG-003 AC-2: a poll that was answered before is not answered again, and does not use the request up', async () => {
  let bob: Side;
  const polls: Array<Parameters<ContactHttp>[0]> = [];
  const wired = wireTo(() => bob, { value: '' });
  const alice = await makeSide('alice', { http: async (request) => { if (request.method === 'GET') polls.push(request); return wired(request); } });
  bob = await makeSide('bob');
  await alice.net.addContactByAddress({ name: 'bob', address: 'http://192.168.0.9:3334' });
  await alice.net.tick();
  await alice.net.tick();
  await bob.net.acceptRequest(bob.net.requestsView()[0]!.id);
  for (const seen of [...polls]) assert.equal((await wired(seen)).status, 409);
  assert.equal((await wired({ ...polls[0]!, headers: {} })).status, 404);
  await alice.net.tick();
  assert.equal(alice.settings().links[0]?.requiresKeyProof, true);
  assert.equal(polls.some((poll) => poll.url.includes('?')), false);
});

// ---- FR-MSG-008 AC-8 (#267): one link per remote server ----

test('FR-MSG-008 AC-8: redeeming the code of someone I hold a room link to turns that link into a contact link', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['wss://10.0.0.7:3333/mcp/peer'], fp: FP_A, token: 'ticket-1' });
  assert.equal((await bob.net.redeemCode(alice.net.connectionCode().code)).ok, true);
  const links = bob.settings().links;
  assert.equal(links.length, 1);
  assert.notEqual(links[0]!.kind, 'room');
  assert.notEqual(links[0]!.accessKey, 'ticket-1');
  assert.equal(bob.net.isContact('alice'), true);
  assert.deepEqual(bob.net.contactsView().map((contact) => contact.name), ['alice']);
});

test('FR-MSG-008 AC-8: accepting the request of someone I hold a room link to keeps one link, does not give the room key contact scope, and shows them as a connected contact', async () => {
  const alice = await makeSide('alice');
  await alice.net.ensureRoomLink({ hostNode: 'bob', urls: ['ws://10.0.0.7:3334/mcp/peer'], fp: '', token: 'ticket-1' });
  const answer = await postRequest(alice, 'bob', 'secret-1234', '10.0.0.7');
  assert.equal(answer.status, 200);
  assert.equal((await alice.net.acceptRequest((answer.body as Rec).id as string)).ok, true);
  assert.equal((await poll(alice, (answer.body as Rec).id as string, 'secret-1234')).status, 200, 'bob collects its contact key');
  await alice.net.whenIdle();
  const links = alice.settings().links;
  assert.equal(links.length, 1);
  assert.equal(links[0]!.kind, 'room', 'the link still holds a room ticket, so it keeps room scope until a contact key arrives');
  // My room link to bob is up: bob is shown connected.
  alice.peers.push({ name: 'bob', direction: 'outbound', state: 'connected', queued: 0 });
  assert.deepEqual(alice.net.contactsView().map((contact) => [contact.name, contact.state]), [['bob', 'connected']]);
});

test('FR-MSG-008 AC-8: a contact link renamed to the remote\'s own name merges with my room link of that name to the same server', async () => {
  const alice = await makeSide('alice');
  const bobOld = await makeSide('bob-pc', { protocol: 'http' });
  // The code's addresses are 192.168.0.5 and 10.1.2.3; the room ticket named the second one.
  await alice.net.redeemCode(bobOld.net.connectionCode().code);
  await alice.net.ensureRoomLink({ hostNode: 'bob', urls: ['ws://10.1.2.3:3334/mcp/peer'], fp: '', token: 'ticket-1' });
  assert.equal(alice.settings().links.length, 2);
  const contactLink = alice.settings().links.find((link) => link.name === 'bob-pc')!;
  alice.net.onPeerConnected({ name: 'bob-pc', direction: 'outbound', remoteNode: 'bob' });
  await alice.net.whenIdle();
  const links = alice.settings().links;
  assert.equal(links.length, 1, JSON.stringify(links));
  assert.equal(links[0]!.name, 'bob');
  assert.equal(links[0]!.url, contactLink.url);
  assert.equal(links[0]!.accessKey, contactLink.accessKey);
  assert.notEqual(links[0]!.kind, 'room');
  assert.equal(alice.net.isContact('bob'), true);
});

test('FR-MSG-008 AC-8: a contact link is not merged into another contact link that already has the remote\'s name', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  const carol = await makeSide('carol');
  await bob.net.redeemCode(alice.net.connectionCode().code);
  await bob.net.redeemCode(carol.net.connectionCode().code);
  bob.net.onPeerConnected({ name: 'carol', direction: 'outbound', remoteNode: 'alice' });
  await bob.net.whenIdle();
  assert.deepEqual(bob.settings().links.map((link) => link.name), ['alice', 'carol']);
});

test('FR-MSG-014 AC-6: while the listener failed to open there are no addresses to hand out, and a connection code answers LAN_OFF', async () => {
  const dir = await tempDir();
  const lanPath = path.join(dir, 'lan.json');
  await fs.writeFile(lanPath, JSON.stringify({ version: 1, receiving: true, port: 3334, protocol: 'http', allowList: ['10.0.0.0/8'] }));
  const lan = createLanReceiver({
    path: lanPath,
    defaultPort: 3334,
    open: async () => ({ ok: false, code: 'LAN_PORT_IN_USE' }),
    timer: { setTimeout: () => 0, clearTimeout: () => {} },
  });
  await lan.startFromSaved();
  const net = createMessengerNet({
    keys: createMessengerKeys({ path: path.join(dir, 'keys.json') }),
    peers: { nodeName: () => 'alice', list: () => [], dropPeer: () => {}, call: async () => ({ ok: true }) },
    peerSettings: { get: () => ({ ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'alice' }), update: async () => ({ ok: true }) },
    lan,
    certificateFingerprint: () => '',
    lanAddresses: () => ['192.168.0.5'],
    http: async () => ({ status: 0, body: {}, fingerprint: '' }),
    dataPath: path.join(dir, 'contacts.json'),
  });
  assert.deepEqual(net.connectInfo().urls, []);
  assert.deepEqual(net.connectionCode(), { ok: false, code: 'LAN_OFF' });
  assert.equal((await net.lan()).error, 'LAN_PORT_IN_USE');
});

// ---- second review round (#267): same server only, real names ----

test('FR-MSG-008 AC-8 (P4): a contact added by address is named by the remote\'s own name once it accepts', async () => {
  let bob: Side;
  const alice = await makeSide('alice', { http: wireTo(() => bob, { value: FP_B }) });
  bob = await makeSide('bob', { protocol: 'http' });
  await alice.net.addContactByAddress({ name: 'bobby', address: '192.168.0.9:3334' });
  await bob.net.acceptRequest(bob.net.requestsView()[0]!.id);
  await alice.net.tick();
  await alice.net.whenIdle();
  assert.deepEqual(alice.settings().links.map((link) => link.name), ['bob']);
  assert.deepEqual(alice.net.contactsView().map((contact) => contact.name), ['bob']);
});

test('FR-MSG-008 AC-8 (M1): the remote\'s name is not taken from a room link to another server; the typed name stays', async () => {
  let bob: Side;
  const alice = await makeSide('alice', { http: wireTo(() => bob, { value: FP_B }) });
  bob = await makeSide('bob', { protocol: 'http' });
  await alice.net.ensureRoomLink({ hostNode: 'bob', urls: ['ws://10.0.0.7:3334/mcp/peer'], fp: '', token: 'ticket-1' });
  await alice.net.addContactByAddress({ name: 'bobby', address: '192.168.0.9:3334' });
  await bob.net.acceptRequest(bob.net.requestsView()[0]!.id);
  await alice.net.tick();
  await alice.net.whenIdle();
  assert.deepEqual(alice.settings().links.map((link) => [link.name, link.kind]), [['bob', 'room'], ['bobby', 'contact']]);
});

test('FR-MSG-008 AC-8 (M1): a typed name equal to a room link to another server is NAME_TAKEN', async () => {
  const alice = await makeSide('alice');
  await alice.net.ensureRoomLink({ hostNode: 'host1', urls: ['wss://10.0.0.7:3333/mcp/peer'], fp: FP_A, token: 't' });
  assert.deepEqual(await alice.net.addContactByAddress({ name: 'HOST1', address: '10.0.0.8' }), { ok: false, code: 'NAME_TAKEN' });
});

test('FR-MSG-008 AC-8 (M1): a connection code does not replace a room link of the same name to another server', async () => {
  const alice = await makeSide('alice', { fp: FP_B });
  const bob = await makeSide('bob');
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['wss://10.0.0.7:3333/mcp/peer'], fp: FP_A, token: 'ticket-1' });
  assert.deepEqual(await bob.net.redeemCode(alice.net.connectionCode().code), { ok: false, code: 'NAME_TAKEN' });
  assert.deepEqual(bob.settings().links.map((link) => [link.name, link.accessKey]), [['alice', 'ticket-1']]);
});

test('FR-MSG-008 AC-8 (M1): no merge with a room link to another server, and an MCP link without a messenger kind is never merged', async () => {
  const alice = await makeSide('alice');
  const bobOld = await makeSide('bob-pc');
  await alice.net.redeemCode(bobOld.net.connectionCode().code);
  await alice.net.ensureRoomLink({ hostNode: 'bob', urls: ['wss://10.0.0.99:3334/mcp/peer'], fp: FP_B, token: 'ticket-1' });
  alice.net.onPeerConnected({ name: 'bob-pc', direction: 'outbound', remoteNode: 'bob' });
  await alice.net.whenIdle();
  assert.deepEqual(alice.settings().links.map((link) => link.name), ['bob-pc', 'bob']);

  // An MCP-configured link (no messenger kind) to the very server of a room link.
  const carol = await makeSide('carol', { links: [{ name: 'dave-mcp', url: 'wss://10.0.0.7:3334/mcp/peer', accessKey: 'fixed', enabled: true }] });
  await carol.net.ensureRoomLink({ hostNode: 'dave', urls: ['wss://10.0.0.7:3334/mcp/peer'], fp: FP_A, token: 'ticket-2' });
  carol.net.onPeerConnected({ name: 'dave-mcp', direction: 'outbound', remoteNode: 'dave' });
  await carol.net.whenIdle();
  assert.deepEqual(carol.settings().links.map((link) => [link.name, link.kind]), [['dave-mcp', undefined], ['dave', 'room']]);
});

// ---- third review round (#267): a remote never names a link after someone else ----

async function holdContactKey(side: Side, node: string) {
  const request = await postRequest(side, node, 'secret-1234', '10.0.0.5');
  const id = String((request.body as Rec).id);
  await side.net.acceptRequest(id);
  await poll(side, id, 'secret-1234');
}

test('FR-MSG-008 AC-8 (H1): a server added by address that calls itself after an existing contact keeps the typed name', async () => {
  let mallory: Side;
  const alice = await makeSide('alice', { http: wireTo(() => mallory, { value: FP_B }) });
  await holdContactKey(alice, 'carol');
  mallory = await makeSide('carol', { protocol: 'http' });
  assert.equal((await alice.net.addContactByAddress({ name: 'mallory', address: '192.168.0.66:3334' })).ok, true);
  await mallory.net.acceptRequest(mallory.net.requestsView()[0]!.id);
  await alice.net.tick();
  await alice.net.whenIdle();
  assert.deepEqual(alice.settings().links.map((link) => link.name), ['mallory']);
});

test('FR-MSG-008 AC-8 (H1): a link is not renamed on connection after an existing contact', async () => {
  const alice = await makeSide('alice');
  await holdContactKey(alice, 'carol');
  await alice.net.redeemCode((await makeSide('bob')).net.connectionCode().code);
  alice.net.onPeerConnected({ name: 'bob', direction: 'outbound', remoteNode: 'carol' });
  await alice.net.whenIdle();
  assert.deepEqual(alice.settings().links.map((link) => link.name), ['bob']);
});

test('FR-MSG-008 AC-8 (M2): a link set up in the MCP panel keeps having no messenger kind when renamed on connection', async () => {
  const carol = await makeSide('carol', { links: [{ name: 'dave-mcp', url: 'wss://10.0.0.7:3334/mcp/peer', accessKey: 'fixed', enabled: true }] });
  carol.net.onPeerConnected({ name: 'dave-mcp', direction: 'outbound', remoteNode: 'dave' });
  await carol.net.whenIdle();
  assert.deepEqual(carol.settings().links.map((link) => [link.name, link.kind]), [['dave', undefined]]);
});

// ---- FR-MSG-008 AC-10..AC-17 (#277, #272): one link per server pair, failure causes, MCP-port contacts ----

const refuse = (side: Side, name: string, refusingKind: string, code = 'PEER_NAME_IN_USE') => {
  side.peers.push({ name, direction: 'outbound', state: 'disconnected', queued: 0, lastError: code });
  side.net.onPeerRefused({ code, name, refusingKind: refusingKind as 'contact' });
  return side.net.whenIdle();
};
const linkNames = (side: Side) => side.settings().links.map((link) => link.name);
const ROOM_LINK = (name: string) => ({ name, url: 'ws://10.0.0.7:3334/mcp/peer', accessKey: 'ticket-1', enabled: true, kind: 'room' as const });
const CONTACT_LINK = (name: string) => ({ name, url: 'ws://10.0.0.7:3334/mcp/peer', accessKey: 'key-1', enabled: true, kind: 'contact' as const });
const MCP_LINK = (name: string) => ({ name, url: 'ws://10.0.0.7:3333/mcp/peer', accessKey: 'fixed-key', enabled: true });

test('FR-MSG-008 AC-12: between two contact links the side whose name sorts after the remote\'s (ignoring case) removes its own link', async () => {
  const zulu = await makeSide('Zulu', { links: [CONTACT_LINK('alpha')] });
  zulu.keys.issueContactKey('alpha');
  await refuse(zulu, 'alpha', 'contact');
  assert.deepEqual(linkNames(zulu), []);

  const alpha = await makeSide('alpha', { links: [CONTACT_LINK('Zulu')] });
  alpha.keys.issueContactKey('Zulu');
  await refuse(alpha, 'Zulu', 'contact');
  assert.deepEqual(linkNames(alpha), ['Zulu'], 'the side that sorts first keeps its link');
});

test('FR-MSG-008 AC-12: a room link yields to a contact link whatever the names, and a contact link never yields to a room link', async () => {
  const alpha = await makeSide('alpha', { links: [ROOM_LINK('zulu')] });
  alpha.keys.issueContactKey('zulu');
  await refuse(alpha, 'zulu', 'contact');
  assert.deepEqual(linkNames(alpha), []);

  const zulu = await makeSide('zulu', { links: [CONTACT_LINK('alpha')] });
  zulu.keys.issueContactKey('alpha');
  await refuse(zulu, 'alpha', 'room');
  assert.deepEqual(linkNames(zulu), ['alpha']);
});

test('FR-MSG-008 AC-12: without a contact key bound to the remote, for another refusal code, or for an unknown or none refusing kind the link stays', async () => {
  const noKey = await makeSide('zulu', { links: [CONTACT_LINK('alpha')] });
  await refuse(noKey, 'alpha', 'contact');
  assert.deepEqual(linkNames(noKey), ['alpha']);

  const roomKeyOnly = await makeSide('zulu', { links: [CONTACT_LINK('alpha')] });
  roomKeyOnly.keys.issueRoomTicket({ roomId: 'r1', invitee: 'alpha' });
  roomKeyOnly.keys.authenticate('zulu-key-1', 'alpha');
  await refuse(roomKeyOnly, 'alpha', 'contact');
  assert.deepEqual(linkNames(roomKeyOnly), ['alpha'], 'a room key is not a contact key');

  for (const [kind, code] of [['contact', 'PEER_AUTH_FAILED'], ['unknown', 'PEER_NAME_IN_USE'], ['none', 'PEER_NAME_IN_USE']] as const) {
    const side = await makeSide('zulu', { links: [CONTACT_LINK('alpha')] });
    side.keys.issueContactKey('alpha');
    await refuse(side, 'alpha', kind, code);
    assert.deepEqual(linkNames(side), ['alpha'], `${kind} ${code}`);
  }
});

test('FR-MSG-008 AC-13: a link without a messenger kind (an MCP remote link) is never removed by the yield rule', async () => {
  const zulu = await makeSide('zulu', { links: [MCP_LINK('alpha')] });
  zulu.keys.issueContactKey('alpha');
  await refuse(zulu, 'alpha', 'contact');
  await refuse(zulu, 'alpha', 'room');
  assert.deepEqual(linkNames(zulu), ['alpha']);
});

test('FR-MSG-008 AC-14: a messenger link refused PEER_NAME_IN_USE by an MCP remote link (kind none) tells on its contact row that the other side must remove that link first', async () => {
  const alpha = await makeSide('alpha', { links: [CONTACT_LINK('zulu')] });
  await refuse(alpha, 'zulu', 'none');
  assert.equal(alpha.net.contactsView()[0]!.error, 'PEER_HAS_MCP_LINK');

  const unknown = await makeSide('alpha', { links: [CONTACT_LINK('zulu')] });
  await refuse(unknown, 'zulu', 'unknown');
  assert.equal(unknown.net.contactsView()[0]!.error, undefined, 'an old server\'s bye gives no notice');

  // The notice goes once the link comes up.
  alpha.peers.splice(0, alpha.peers.length, { name: 'zulu', direction: 'outbound', state: 'connected', queued: 0 });
  alpha.net.onPeerConnected({ name: 'zulu', direction: 'outbound', remoteNode: 'zulu' });
  assert.equal(alpha.net.contactsView()[0]!.error, undefined);
});

test('FR-MSG-008 AC-11: a connection code dials its address even when a messenger link of that name is connected inbound', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  bob.keys.issueContactKey('alice');
  bob.peers.push({ name: 'alice', direction: 'inbound', state: 'connected', queued: 0 });
  assert.equal((await bob.net.redeemCode(alice.net.connectionCode().code)).ok, true);
  assert.deepEqual(linkNames(bob), ['alice']);
  assert.equal(bob.settings().links[0]!.url, 'wss://192.168.0.5:3334/mcp/peer');
});

test('FR-MSG-008 AC-11: a connection code is not dialed while an MCP remote link of that name is connected inbound, and says the other side must remove it first', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  bob.peers.push({ name: 'alice', direction: 'inbound', state: 'connected', queued: 0 });
  const result = await bob.net.redeemCode(alice.net.connectionCode().code);
  assert.deepEqual([result.ok, result.code], [false, 'PEER_HAS_MCP_LINK']);
  assert.deepEqual(linkNames(bob), []);
});

test('FR-MSG-008 AC-6, AC-17 (FND-401): removing a contact also voids the new connection code made for it', async () => {
  const bob = await makeSide('bob');
  bob.keys.issueContactKey('alice');
  const token = String(decodeMessengerCode(String(bob.net.reconnectCode('alice').code))!.payload.token);
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  assert.equal(bob.keys.authenticate(token, 'alice'), null, 'the removed contact cannot come back with the code handed out for it');
  assert.notEqual(bob.keys.allowedRooms('alice'), 'all');
});

test('FR-MSG-008 AC-16: adding by address names the cause: unreachable for a socket failure, the allow list for a 403 LAN_ADDRESS_DENIED', async () => {
  const offline = await makeSide('alice');
  assert.equal((await offline.net.addContactByAddress({ name: 'bob', address: '10.0.0.9' })).code, 'ADDRESS_UNREACHABLE');
  const denied = await makeSide('alice', { http: async () => ({ status: 403, body: { ok: false, code: 'LAN_ADDRESS_DENIED' }, fingerprint: '' }) });
  assert.equal((await denied.net.addContactByAddress({ name: 'bob', address: '10.0.0.9' })).code, 'LAN_ADDRESS_DENIED');
});

test('FR-MSG-008 AC-17: a contact whose messenger key came in on the MCP port is marked on its row until it connects through the company-network listener', async () => {
  const bob = await makeSide('bob');
  bob.keys.issueContactKey('alice');
  bob.net.notePeerHello('alice', { listener: 'mcp', messengerKey: true });
  assert.equal(bob.net.contactsView()[0]!.viaMcpPort, true);
  bob.net.notePeerHello('alice', { listener: 'lan', messengerKey: true });
  assert.equal(bob.net.contactsView()[0]!.viaMcpPort, undefined);
  bob.net.notePeerHello('alice', { listener: 'mcp', messengerKey: false });
  assert.equal(bob.net.contactsView()[0]!.viaMcpPort, undefined, 'the fixed MCP key is not a messenger key');
});

test('FR-MSG-008 AC-17: a new connection code for that contact carries a one-time 24 h re-pairing token bound to the node, which replaces its old key only when first used', async () => {
  const bob = await makeSide('bob');
  const oldKey = bob.keys.issueContactKey('alice');
  const made = bob.net.reconnectCode('alice');
  assert.equal(made.ok, true);
  const payload = decodeMessengerCode(String(made.code))!.payload;
  assert.deepEqual([payload.name, payload.urls], ['bob', ['wss://192.168.0.5:3334/mcp/peer', 'wss://10.1.2.3:3334/mcp/peer']]);
  const token = String(payload.token);
  assert.equal(bob.keys.authenticate(oldKey, 'alice')?.kind, 'contact', 'the old key works until the code is used');
  assert.equal(bob.keys.authenticate(token, 'mallory'), null, 'bound to alice');
  assert.equal(bob.keys.authenticate(token, 'alice')?.kind, 'contact');
  assert.equal(bob.keys.authenticate(oldKey, 'alice'), null, 'first use replaced the old key');
  assert.equal(bob.keys.authenticate(token, 'alice')?.kind, 'contact', 'the token is now alice\'s key');
  assert.equal(bob.net.reconnectCode('nobody').code, 'CONTACT_NOT_FOUND');
});

test('FR-MSG-008 AC-10 (review K2): a participant connected inbound with the fixed MCP key, or not yet seen with a messenger key, gets no contact key', async () => {
  const alice = await makeSide('alice');
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  assert.deepEqual([(await alice.net.addParticipantContact('bob')).via, alice.calls.length], ['none', 0]);
  alice.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  assert.equal(alice.calls.length, 0);
  assert.equal(alice.net.isContact('bob'), false);
});

test('FR-MSG-008 AC-10 (FND-302): adding a participant whose connection here came with the fixed MCP key answers PEER_HAS_MCP_LINK, so my side says the other side must remove its MCP remote link first', async () => {
  const alice = await makeSide('alice');
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.code, alice.calls.length], [false, 'PEER_HAS_MCP_LINK', 0]);
});

test('FR-MSG-008 AC-11 (review FND-001): a connection code is not dialed while the inbound connection of that name authenticated with the fixed MCP key, even with a contact key for that node left over', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  bob.keys.issueContactKey('alice');
  bob.peers.push({ name: 'alice', direction: 'inbound', state: 'connected', queued: 0 });
  bob.net.notePeerHello('alice', { listener: 'mcp', messengerKey: false });
  const result = await bob.net.redeemCode(alice.net.connectionCode().code);
  assert.deepEqual([result.ok, result.code], [false, 'PEER_HAS_MCP_LINK']);
  assert.deepEqual(linkNames(bob), []);
});

test('FR-MSG-008 AC-14 (review FND-002): a contact reached only over a room link, refused PEER_NAME_IN_USE by an MCP remote link (kind none), shows the notice on its row', async () => {
  const bob = await makeSide('bob', { links: [ROOM_LINK('alice')] });
  bob.keys.issueContactKey('alice');
  await refuse(bob, 'alice', 'none');
  assert.equal(bob.net.contactsView().find((contact) => contact.name === 'alice')?.error, 'PEER_HAS_MCP_LINK');
});

test('FR-MSG-008 AC-17 (review FND-003): the MCP-port note is never shown on the row of my own outbound contact link', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')] }), 'alice');
  bob.keys.issueContactKey('alice');
  bob.net.notePeerHello('alice', { listener: 'mcp', messengerKey: true });
  assert.equal(bob.net.contactsView().find((contact) => contact.name === 'alice')?.viaMcpPort, undefined);
});

test('FR-MSG-008 AC-17 (review FND-003): the MCP-port note goes when that inbound connection ends', async () => {
  const bob = await makeSide('bob');
  bob.keys.issueContactKey('alice');
  bob.peers.push({ name: 'alice', direction: 'inbound', state: 'connected', queued: 0 });
  bob.net.notePeerHello('alice', { listener: 'mcp', messengerKey: true });
  assert.equal(bob.net.contactsView()[0]!.viaMcpPort, true);
  bob.peers.splice(0, bob.peers.length);
  bob.net.onPeerDisconnected({ name: 'alice', direction: 'inbound' });
  assert.equal(bob.net.contactsView()[0]!.viaMcpPort, undefined);
});

// ---- FR-MSG-008 AC-10 (design D-008): a contact request over the existing connection; the key only after acceptance ----

const rowOf = (side: Side, name: string) => side.net.contactsView().find((contact) => contact.name === name);
/** A contact request as the adder sends it: no key, its name and company-network addresses. */
const peerRequest = (from: string) => ({ name: from, urls: ['ws://192.168.0.5:3334/mcp/peer'], fp: '' });
/** My key request over my link to the adder answers `answer` (default: the key it issues). */
const keyAnswer = (answer: Rec = { ok: true, key: 'contact-key-from-alice' }) =>
  (call: { tool: string }) => (call.tool === MESSENGER_CONTACT_KEY_TOOL ? answer : { ok: true });
/** The request arrives over my own link to `name`, which is up. */
const linkedTo = async (side: Promise<Side>, name: string) => {
  const ready = await side;
  ready.peers.push({ name, direction: 'outbound', state: 'connected', queued: 0 });
  return ready;
};
/** alice, with bob connected here inbound with a messenger key; each request call takes the next answer. */
const aliceWithBobInbound = async (answers: Rec[]) => {
  const alice = await makeSide('alice', { callAnswer: () => answers.shift() ?? { ok: true } });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  return alice;
};
/** alice (the adder) and bob (holding a room link to alice): each side's peer tools reach the other directly. */
async function pairOverRoomLink(opts: { keyAnswerHeld?: Promise<void> } = {}) {
  let alice: Side | undefined;
  let bob: Side | undefined;
  alice = await makeSide('alice', {
    protocol: 'http',
    callAnswer: async (call) => (call.tool === MESSENGER_CONTACT_REQUEST_TOOL ? { ...(await bob!.net.receiveContactRequest('alice', call.arguments)) } : { ok: true }),
  });
  bob = await makeSide('bob', {
    callAnswer: async (call) => {
      if (call.tool === MESSENGER_CONTACT_KEY_TOOL) {
        const answer = await alice!.net.receiveContactKeyRequest('bob', call.arguments);
        // The key is issued on alice's side; its answer reaches bob when `keyAnswerHeld` settles.
        await opts.keyAnswerHeld;
        return { ...answer };
      }
      if (call.tool === MESSENGER_CONTACT_REQUEST_ANSWER_TOOL) return { ...(await alice!.net.receiveContactRequestAnswer('bob', call.arguments)) };
      return { ok: true };
    },
  });
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['ws://192.168.0.5:3334/mcp/peer'], fp: '', token: 'ticket-1' });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  return { alice, bob };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('FR-MSG-008 AC-10: adding a participant connected here inbound sends a contact request without a key, with my name and company-network address, and issues no key yet', async () => {
  const { alice, bob } = await pairOverRoomLink();
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.via, result.state], [true, 'peer', 'pending']);
  assert.deepEqual(alice.calls.map((call) => [call.peer, call.tool]), [['bob', MESSENGER_CONTACT_REQUEST_TOOL]]);
  assert.deepEqual(alice.calls[0]!.arguments, { name: 'alice', urls: ['ws://192.168.0.5:3334/mcp/peer', 'ws://10.1.2.3:3334/mcp/peer'], fp: '', at: 0 });
  assert.deepEqual(alice.keys.contactNodes(), [], 'no key before bob accepts');
  assert.deepEqual(linkNames(alice), [], 'no second link');
  assert.deepEqual(rowOf(alice, 'bob'), { name: 'bob', state: 'requested', awaitingAcceptance: true });
  assert.deepEqual(bob.net.requestsView().map((request) => [request.fromNode, request.kind]), [['alice', 'offer']]);
});

test('FR-MSG-008 AC-10: when bob accepts, he asks me for the key over the same connection, I issue it then, and his room link becomes a contact link with it', async () => {
  const { alice, bob } = await pairOverRoomLink();
  await alice.net.addParticipantContact('bob');
  const [card] = bob.net.requestsView();
  assert.equal((await bob.net.acceptRequest(card!.id)).ok, true);
  assert.deepEqual(bob.calls.map((call) => [call.peer, call.tool]), [['alice', MESSENGER_CONTACT_KEY_TOOL]]);
  const links = bob.settings().links;
  assert.deepEqual(links.map((link) => [link.name, link.kind]), [['alice', 'contact']]);
  assert.equal(alice.keys.authenticate(links[0]!.accessKey, 'bob')?.kind, 'contact', 'the link carries the key I issued');
  assert.deepEqual(bob.net.requestsView(), []);
  // FR-MSG-008 AC-10 (FND-601): bob's converted link connects with that key (index.ts notes which key authenticated).
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: alice.keys.bound(links[0]!.accessKey)?.kind === 'contact' });
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, undefined, 'my side no longer waits');
});

test('FR-MSG-008 AC-10: a participant that already consented accepts at once; the key is fetched and the link converted after the answer leaves', async () => {
  const { alice, bob } = await pairOverRoomLink();
  assert.equal((await bob.net.addParticipantContact('alice')).via, 'none', 'bob\'s click records consent; nothing is connected inbound there');
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.via, result.state], [true, 'peer', 'accepted']);
  await bob.net.whenIdle();
  const links = bob.settings().links;
  assert.deepEqual(links.map((link) => [link.name, link.kind]), [['alice', 'contact']]);
  assert.equal(alice.keys.authenticate(links[0]!.accessKey, 'bob')?.kind, 'contact');
  assert.deepEqual(bob.net.requestsView(), []);
});

test('FR-MSG-008 AC-10: a declined request leaves no key on my side and ends my wait', async () => {
  const { alice, bob } = await pairOverRoomLink();
  await alice.net.addParticipantContact('bob');
  const [card] = bob.net.requestsView();
  assert.deepEqual(await bob.net.declineRequest(card!.id), { ok: true });
  await settle();
  assert.deepEqual(bob.calls.map((call) => [call.tool, call.arguments]), [[MESSENGER_CONTACT_REQUEST_ANSWER_TOOL, { state: 'declined' }]]);
  assert.deepEqual(alice.keys.contactNodes(), []);
  assert.equal(rowOf(alice, 'bob'), undefined);
  assert.deepEqual(bob.net.requestsView(), []);
});

test('FR-MSG-008 AC-10: a lost request leaves no key; adding again sends the request again', async () => {
  const alice = await aliceWithBobInbound([{ ok: false, code: 'PEER_CALL_TIMEOUT' }]);
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.code], [false, 'PEER_CALL_TIMEOUT']);
  assert.deepEqual(alice.keys.contactNodes(), []);
  assert.equal(rowOf(alice, 'bob'), undefined);
  assert.equal((await alice.net.addParticipantContact('bob')).ok, true);
  assert.equal(alice.calls.length, 2);
});

test('FR-MSG-008 AC-10: adding again while my request waits sends no second request', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await alice.net.addParticipantContact('bob');
  const second = await alice.net.addParticipantContact('bob');
  assert.deepEqual([second.ok, second.via, second.state], [true, 'peer', 'pending']);
  assert.equal(alice.calls.length, 1);
});

test('FR-MSG-008 AC-10: the key is issued idempotently: asking again returns the same key', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await alice.net.addParticipantContact('bob');
  const first = await alice.net.receiveContactKeyRequest('bob', {});
  const second = await alice.net.receiveContactKeyRequest('bob', {});
  assert.equal(first.ok, true);
  assert.equal(typeof first.key, 'string');
  assert.equal(second.key, first.key);
  assert.deepEqual(alice.keys.contactNodes(), ['bob']);
});

test('FR-MSG-008 AC-10: a key request is refused without my consent, over the fixed MCP key, or not over the node\'s own connection here', async () => {
  const stranger = await aliceWithBobInbound([]);
  // FND-801: over its own messenger-key connection, a node I sent no open request answers REQUEST_GONE (no key either way).
  assert.deepEqual(await stranger.net.receiveContactKeyRequest('bob', {}), { ok: false, code: 'REQUEST_GONE' });
  const fixedKey = await makeSide('alice');
  fixedKey.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  fixedKey.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  await fixedKey.net.addParticipantContact('bob');
  assert.equal((await fixedKey.net.receiveContactKeyRequest('bob', {})).ok, false);
  const outboundOnly = await linkedTo(makeSide('alice'), 'bob');
  await outboundOnly.net.addParticipantContact('bob');
  assert.equal((await outboundOnly.net.receiveContactKeyRequest('bob', {})).ok, false);
  assert.deepEqual([stranger, fixedKey, outboundOnly].map((side) => side.keys.contactNodes()), [[], [], []]);
});

test('FR-MSG-008 AC-10: a request from that node\'s own connection declines my waiting request; any other caller or state is refused', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  assert.equal((await alice.net.receiveContactRequestAnswer('bob', { state: 'declined' })).ok, false, 'nothing waits yet');
  await alice.net.addParticipantContact('bob');
  alice.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  assert.equal((await alice.net.receiveContactRequestAnswer('bob', { state: 'declined' })).ok, false, 'not over its messenger-key connection');
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  assert.equal((await alice.net.receiveContactRequestAnswer('bob', { state: 'accepted' })).ok, false);
  assert.deepEqual(await alice.net.receiveContactRequestAnswer('bob', { state: 'declined' }), { ok: true });
  assert.equal(rowOf(alice, 'bob'), undefined);
});

test('FR-MSG-008 AC-10: my waiting request ends when it expires with the receiver\'s card, or when I remove that contact', async () => {
  const expiring = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await expiring.net.addParticipantContact('bob');
  expiring.clock.t += CONTACT_REQUEST_TTL_MS + 1;
  await expiring.net.tick();
  assert.equal(rowOf(expiring, 'bob'), undefined);
  const removed = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await removed.net.addParticipantContact('bob');
  assert.deepEqual(await removed.net.removeContact('bob'), { ok: true });
  assert.equal(rowOf(removed, 'bob'), undefined);
});

test('FR-MSG-008 AC-10: with my own consent (my Add to contacts click) a request turns my room link into a contact link with the key I then fetch', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')], callAnswer: keyAnswer() }), 'alice');
  assert.equal((await bob.net.addParticipantContact('alice')).via, 'none');
  const answer = await bob.net.receiveContactRequest('alice', peerRequest('alice'));
  assert.deepEqual([answer.ok, answer.state], [true, 'accepted']);
  await bob.net.whenIdle();
  assert.deepEqual(bob.calls.map((call) => [call.peer, call.tool]), [['alice', MESSENGER_CONTACT_KEY_TOOL]]);
  assert.deepEqual(bob.settings().links.map((link) => [link.name, link.kind, link.accessKey, link.url]), [['alice', 'contact', 'contact-key-from-alice', 'ws://10.0.0.7:3334/mcp/peer']]);
  assert.deepEqual(bob.net.requestsView(), []);
});

test('FR-MSG-008 AC-10: an address request I approved from that node counts as consent', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')], callAnswer: keyAnswer() }), 'alice');
  const made = await postRequest(bob, 'alice', 'secret-1234');
  await bob.net.acceptRequest(String((made.body as Rec).id));
  assert.equal((await bob.net.receiveContactRequest('alice', peerRequest('alice'))).state, 'accepted');
  await bob.net.whenIdle();
  assert.equal(bob.settings().links[0]!.kind, 'contact');
});

test('FR-MSG-008 AC-10 (FND-501): with consent, a key fetch that fails after the accepted answer leaves the request waiting as a card', async () => {
  const bob = await linkedTo(makeSide('bob', { callAnswer: keyAnswer({ ok: false, code: 'PEER_CALL_TIMEOUT' }) }), 'alice');
  await bob.net.addParticipantContact('alice');
  assert.equal((await bob.net.receiveContactRequest('alice', peerRequest('alice'))).state, 'accepted');
  await bob.net.whenIdle();
  assert.deepEqual(bob.settings().links, []);
  assert.deepEqual(bob.net.requestsView().map((request) => [request.fromNode, request.kind]), [['alice', 'offer']]);
});

test('FR-MSG-008 AC-10: without consent the request waits as a card; nothing is fetched or changed until I accept', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')], callAnswer: keyAnswer() }), 'alice');
  const answer = await bob.net.receiveContactRequest('alice', peerRequest('alice'));
  assert.deepEqual([answer.ok, answer.state], [true, 'pending']);
  assert.deepEqual([bob.settings().links[0]!.accessKey, bob.calls.length], ['key-1', 0]);
  const [request] = bob.net.requestsView();
  assert.deepEqual([request?.fromNode, request?.kind, request?.mcpLink], ['alice', 'offer', undefined]);
  assert.equal((await bob.net.acceptRequest(request!.id)).ok, true);
  assert.deepEqual(bob.settings().links.map((link) => [link.kind, link.accessKey]), [['contact', 'contact-key-from-alice']]);
  assert.deepEqual(bob.net.requestsView(), []);
});

test('FR-MSG-008 AC-10: accepting fails with the key request\'s code and keeps the card when the key cannot be fetched', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')], callAnswer: keyAnswer({ ok: false, code: 'PEER_CALL_TIMEOUT' }) }), 'alice');
  await bob.net.receiveContactRequest('alice', peerRequest('alice'));
  const [request] = bob.net.requestsView();
  assert.deepEqual(await bob.net.acceptRequest(request!.id), { ok: false, code: 'PEER_CALL_TIMEOUT' });
  assert.deepEqual(bob.settings().links, [ROOM_LINK('alice')]);
  assert.equal(bob.net.requestsView().length, 1);
});

test('FR-MSG-008 AC-10 (FND-701): an MCP remote link is never converted or removed: the card only says it must be removed first, and accepting answers MCP_LINK_FIRST without asking for a key', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [MCP_LINK('alice')], callAnswer: keyAnswer() }), 'alice');
  await bob.net.addParticipantContact('alice');
  assert.equal((await bob.net.receiveContactRequest('alice', peerRequest('alice'))).state, 'pending');
  assert.deepEqual(bob.settings().links, [MCP_LINK('alice')]);
  const [request] = bob.net.requestsView();
  assert.equal(request?.mcpLink, true);
  const plain = await bob.net.acceptRequest(request!.id);
  assert.deepEqual([plain.ok, plain.code, bob.calls.length], [false, 'MCP_LINK_FIRST', 0], 'my own MCP remote link is in the way; no key is asked for');
  // The amended AC-10 (D-008) has no "remove MCP link and connect": an old client's option changes nothing.
  const withOldOption = await (bob.net.acceptRequest as (id: string, options?: unknown) => ReturnType<MessengerNet['acceptRequest']>)(request!.id, { removeMcpLink: true });
  assert.deepEqual([withOldOption.ok, withOldOption.code, bob.calls.length], [false, 'MCP_LINK_FIRST', 0]);
  assert.deepEqual(bob.settings().links, [MCP_LINK('alice')], 'the MCP remote link stays until the user removes it');
  assert.equal(bob.net.requestsView().length, 1, 'the card stays');
});

test('FR-MSG-008 AC-10: a request that does not arrive over my own connected link to its sender, or under another name, is refused', async () => {
  const bob = await makeSide('bob');
  await bob.net.addParticipantContact('alice');
  bob.peers.push({ name: 'alice', direction: 'inbound', state: 'connected', queued: 0 });
  assert.deepEqual(await bob.net.receiveContactRequest('alice', peerRequest('alice')), { ok: false, code: 'INVALID_REQUEST' });
  const linked = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')] }), 'alice');
  assert.equal((await linked.net.receiveContactRequest('alice', peerRequest('mallory'))).ok, false);
  assert.deepEqual([linkNames(bob), bob.net.requestsView(), linked.net.requestsView()], [[], [], []]);
});

test('FR-MSG-008 AC-10 (review K1): a request under a name that matches my link only without case is refused', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')], callAnswer: keyAnswer() }), 'alice');
  await bob.net.addParticipantContact('alice');
  bob.peers.push({ name: 'ALICE', direction: 'inbound', state: 'connected', queued: 0 });
  assert.deepEqual(await bob.net.receiveContactRequest('ALICE', peerRequest('ALICE')), { ok: false, code: 'INVALID_REQUEST' });
  await bob.net.whenIdle();
  assert.deepEqual([bob.settings().links[0]!.accessKey, bob.calls.length], ['key-1', 0]);
});

test('FR-MSG-008 AC-10 (review N1): a fixed-key peer whose name differs only in case never receives the request meant for the participant', async () => {
  const alice = await makeSide('alice', { callAnswer: () => ({ ok: true, state: 'pending' }) });
  alice.peers.push({ name: 'BOB', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('BOB', { listener: 'mcp', messengerKey: false });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  assert.equal((await alice.net.addParticipantContact('bob')).via, 'peer');
  assert.deepEqual(alice.calls.map((call) => [call.peer, call.tool]), [['bob', MESSENGER_CONTACT_REQUEST_TOOL]]);
  assert.deepEqual(await alice.net.receiveContactKeyRequest('BOB', {}), { ok: false, code: 'INVALID_REQUEST' });
  assert.deepEqual(alice.keys.contactNodes(), []);
});

test('FR-MSG-008 AC-10 (FND-205): declining a request answers at once while the adder has not answered the peer call, and the answer is still sent', async () => {
  const bob = await linkedTo(makeSide('bob', { callAnswer: () => new Promise<Rec>(() => {}) }), 'alice');
  await bob.net.receiveContactRequest('alice', peerRequest('alice'));
  const [request] = bob.net.requestsView();
  const answer = await Promise.race([bob.net.declineRequest(request!.id), new Promise((resolve) => setTimeout(() => resolve('still waiting after 200 ms'), 200))]);
  assert.deepEqual(answer, { ok: true });
  assert.deepEqual(bob.calls.map((call) => [call.peer, call.tool, call.arguments]), [['alice', MESSENGER_CONTACT_REQUEST_ANSWER_TOOL, { state: 'declined' }]]);
  assert.deepEqual(bob.net.requestsView(), []);
});

// FR-MSG-008 AC-10 (FND-602): a contact key is issued only for a request I sent that is still open, not for consent alone.
test('FR-MSG-008 AC-10 (FND-602): no contact key without a request I sent that is still open: not for consent alone, not after a decline', async () => {
  const consentOnly = await makeSide('alice');
  consentOnly.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  assert.equal((await consentOnly.net.addParticipantContact('bob')).via, 'none', 'consent recorded, nothing sent');
  consentOnly.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  assert.deepEqual(await consentOnly.net.receiveContactKeyRequest('bob', {}), { ok: false, code: 'REQUEST_GONE' });
  const declined = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await declined.net.addParticipantContact('bob');
  assert.deepEqual(await declined.net.receiveContactRequestAnswer('bob', { state: 'declined' }), { ok: true });
  assert.deepEqual(await declined.net.receiveContactKeyRequest('bob', {}), { ok: false, code: 'REQUEST_GONE' });
  assert.deepEqual([consentOnly, declined].map((side) => side.keys.contactNodes()), [[], []]);
});



test('FR-MSG-008 AC-10 (FND-611): issuing the key ends my request; from then on it is an ordinary contact key that neither a late decline nor the 24 h expiry takes back', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await alice.net.addParticipantContact('bob');
  const issued = await alice.net.receiveContactKeyRequest('bob', {});
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, undefined, 'the request ended with the key');
  // FR-MSG-008 AC-10 (FND-811, FND-812): only a decline while the issued key is still unused takes it back; bob has used it.
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: true });
  assert.equal((await alice.net.receiveContactRequestAnswer('bob', { state: 'declined' })).ok, false, 'nothing waits to be declined');
  alice.clock.t += CONTACT_REQUEST_TTL_MS + 1;
  await alice.net.tick();
  assert.deepEqual(alice.keys.contactNodes(), ['bob']);
  assert.equal(alice.keys.authenticate(String(issued.key), 'bob')?.kind, 'contact');
});

test('FR-MSG-008 AC-10 (FND-601): a receiver whose key answer was lost asks again and gets the same key; after my restart it gets a fresh key that replaces the unused one', async () => {
  const dir = await tempDir();
  const alice = await makeSide('alice', { dir, callAnswer: () => ({ ok: true, state: 'pending' }) });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  await alice.net.addParticipantContact('bob');
  const first = String((await alice.net.receiveContactKeyRequest('bob', {})).key);
  assert.equal((await alice.net.receiveContactKeyRequest('bob', {})).key, first, 'the same key within this run');
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, undefined, 'my request ended when the key was issued; asking again needs no open request');
  await alice.keys.whenSaved();
  await alice.net.whenIdle();
  const restarted = await makeSide('alice', { dir });
  restarted.keys.issuePairingToken(); // the fake key generator restarts its counter; move it past the key issued before
  restarted.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  restarted.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  const fresh = await restarted.net.receiveContactKeyRequest('bob', {});
  assert.equal(fresh.ok, true);
  assert.notEqual(fresh.key, first);
  assert.equal(restarted.keys.authenticate(first, 'bob'), null, 'the unused key is replaced');
  assert.equal(restarted.keys.authenticate(String(fresh.key), 'bob')?.kind, 'contact');
});

test('FR-MSG-008 AC-10 (FND-612): a node that pairs with my connection code while my request waits ends that request and shows as a connected contact', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await alice.net.addParticipantContact('bob');
  const made = alice.net.connectionCode();
  assert.ok(made.ok);
  const token = String(decodeMessengerCode(made.code)!.payload.token);
  assert.equal(alice.keys.authenticate(token, 'bob')?.kind, 'contact', 'no key was issued for the request, so the open code fits');
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: true });
  assert.deepEqual(rowOf(alice, 'bob'), { name: 'bob', state: 'connected' });
  assert.equal((await alice.net.receiveContactRequestAnswer('bob', { state: 'declined' })).ok, false, 'the request ended');
});

test('FR-MSG-008 AC-10 (FND-601): the receiver connecting with the issued contact key ends my request, and a later expiry keeps the key', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await alice.net.addParticipantContact('bob');
  const issued = await alice.net.receiveContactKeyRequest('bob', {});
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: true });
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, undefined);
  alice.clock.t += CONTACT_REQUEST_TTL_MS + 1;
  await alice.net.tick();
  assert.deepEqual(alice.keys.contactNodes(), ['bob']);
  assert.equal(alice.keys.authenticate(String(issued.key), 'bob')?.kind, 'contact');
});

test('FR-MSG-008 AC-10 (FND-702): a receiver that already consented may ask for the key before my request call returns; the key is issued and the request ends', async () => {
  let keyReply: Rec | undefined;
  let alice: Side | undefined;
  alice = await makeSide('alice', {
    callAnswer: async (call) => {
      if (call.tool !== MESSENGER_CONTACT_REQUEST_TOOL) return { ok: true };
      // The 'accepted' answer and the key request arrive in the same read: the key request is handled first.
      keyReply = { ...(await alice!.net.receiveContactKeyRequest('bob', {})) };
      return { ok: true, state: 'accepted' };
    },
  });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.state], [true, 'accepted']);
  assert.equal(keyReply?.ok, true, 'the key request is honoured');
  assert.deepEqual(alice.keys.contactNodes(), ['bob']);
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, undefined, 'the request ended with the key and is not opened again');
});

test('FR-MSG-008 AC-10 (FND-702): the request is open while its call is out; a call that fails ends it, so no row waits and no key request is honoured', async () => {
  let openDuringCall: boolean | undefined;
  let alice: Side | undefined;
  alice = await makeSide('alice', {
    callAnswer: () => {
      openDuringCall = rowOf(alice!, 'bob')?.awaitingAcceptance;
      return { ok: false, code: 'PEER_CALL_TIMEOUT' };
    },
  });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  assert.deepEqual(await alice.net.addParticipantContact('bob'), { ok: false, code: 'PEER_CALL_TIMEOUT' });
  assert.equal(openDuringCall, true);
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, undefined);
  assert.deepEqual(await alice.net.receiveContactKeyRequest('bob', {}), { ok: false, code: 'REQUEST_GONE' });
  assert.deepEqual(alice.keys.contactNodes(), []);
});

test('FR-MSG-008 AC-10 (FND-703): the request carries my request time, and the receiver\'s card expires with it, never later than its arrival', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  alice.clock.t = 7_000;
  await alice.net.addParticipantContact('bob');
  assert.equal(alice.calls[0]!.arguments.at, 7_000);

  const bob = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')] }), 'alice');
  bob.clock.t = 60_000;
  await bob.net.receiveContactRequest('alice', { ...peerRequest('alice'), at: 1_000 });
  assert.equal(bob.net.requestsView()[0]?.at, new Date(1_000).toISOString());
  bob.clock.t = 1_000 + CONTACT_REQUEST_TTL_MS + 1;
  await bob.net.tick();
  assert.deepEqual(bob.net.requestsView(), [], 'the card ends with the sender\'s request, not when its own arrival would expire');

  const ahead = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')] }), 'alice');
  ahead.clock.t = 60_000;
  await ahead.net.receiveContactRequest('alice', { ...peerRequest('alice'), at: 9_999_999 });
  assert.equal(ahead.net.requestsView()[0]?.at, new Date(60_000).toISOString(), 'a time ahead of my clock reads as the arrival');
  const without = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')] }), 'alice');
  without.clock.t = 60_000;
  await without.net.receiveContactRequest('alice', peerRequest('alice'));
  assert.equal(without.net.requestsView()[0]?.at, new Date(60_000).toISOString(), 'a request without a time reads as the arrival');
});

// FR-MSG-008 AC-10 (FND-801): one rule for a request that no longer exists on the sender. A correctly authenticated caller with
// neither an open request nor a contact key here is answered REQUEST_GONE; the receiver drops its card on that code.
test('FR-MSG-008 AC-10 (FND-801): the sender answers REQUEST_GONE once its request ended without a key (withdrawn, declined, expired); wrong callers still get INVALID_REQUEST', async () => {
  const withdrawn = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await withdrawn.net.addParticipantContact('bob');
  assert.deepEqual(await withdrawn.net.removeContact('bob'), { ok: true });
  assert.deepEqual(await withdrawn.net.receiveContactKeyRequest('bob', {}), { ok: false, code: 'REQUEST_GONE' });
  const declined = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await declined.net.addParticipantContact('bob');
  await declined.net.receiveContactRequestAnswer('bob', { state: 'declined' });
  assert.deepEqual(await declined.net.receiveContactKeyRequest('bob', {}), { ok: false, code: 'REQUEST_GONE' });
  const expired = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await expired.net.addParticipantContact('bob');
  expired.clock.t += CONTACT_REQUEST_TTL_MS + 1;
  await expired.net.tick();
  assert.deepEqual(await expired.net.receiveContactKeyRequest('bob', {}), { ok: false, code: 'REQUEST_GONE' });
  // Wrong callers: no connection here, the fixed MCP key, or a name that differs from the connection's.
  const noConnection = await makeSide('alice');
  assert.deepEqual(await noConnection.net.receiveContactKeyRequest('bob', {}), { ok: false, code: 'INVALID_REQUEST' });
  const fixedKey = await makeSide('alice');
  fixedKey.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  fixedKey.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  assert.deepEqual(await fixedKey.net.receiveContactKeyRequest('bob', {}), { ok: false, code: 'INVALID_REQUEST' });
  assert.deepEqual(await withdrawn.net.receiveContactKeyRequest('BOB', {}), { ok: false, code: 'INVALID_REQUEST' });
  assert.deepEqual([withdrawn, declined, expired, noConnection, fixedKey].map((side) => side.keys.contactNodes()), [[], [], [], [], []]);
});

test('FR-MSG-008 AC-10 (FND-801): accepting a card whose sender withdrew its request answers REQUEST_GONE and drops the card; the link is untouched', async () => {
  const { alice, bob } = await pairOverRoomLink();
  await alice.net.addParticipantContact('bob');
  assert.deepEqual(await alice.net.removeContact('bob'), { ok: true });
  const [card] = bob.net.requestsView();
  assert.deepEqual(await bob.net.acceptRequest(card!.id), { ok: false, code: 'REQUEST_GONE' });
  assert.deepEqual(bob.net.requestsView(), [], 'the card ends instead of refusing every accept');
  assert.deepEqual(bob.settings().links.map((link) => [link.name, link.kind]), [['alice', 'room']]);
  assert.ok(bob.notes.includes('request-gone'));
});

test('FR-MSG-008 AC-10 (FND-801): with consent, a key fetch answered REQUEST_GONE leaves no card behind', async () => {
  const bob = await linkedTo(makeSide('bob', { callAnswer: keyAnswer({ ok: false, code: 'REQUEST_GONE' }) }), 'alice');
  await bob.net.addParticipantContact('alice');
  assert.equal((await bob.net.receiveContactRequest('alice', peerRequest('alice'))).state, 'accepted');
  await bob.net.whenIdle();
  assert.deepEqual(bob.settings().links, []);
  assert.deepEqual(bob.net.requestsView(), []);
});

test('FR-MSG-008 AC-10 (FND-802): accepting a request does not hold the shared link chain during the key call; an unrelated removal completes meanwhile', async () => {
  let release: (() => void) | undefined;
  const bob = await makeSide('bob', {
    links: [CONTACT_LINK('carol'), ROOM_LINK('alice')],
    callAnswer: (call) => (call.tool === MESSENGER_CONTACT_KEY_TOOL
      ? new Promise<Rec>((resolve) => { release = () => resolve({ ok: true, key: 'contact-key-from-alice' }); })
      : { ok: true }),
  });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  await bob.net.receiveContactRequest('alice', peerRequest('alice'));
  const [card] = bob.net.requestsView();
  const accepting = bob.net.acceptRequest(card!.id);
  let removed = false;
  const removal = bob.net.removeContact('carol').then(() => { removed = true; });
  for (let i = 0; i < 20; i += 1) await settle();
  const removedWhileKeyCallOut = removed;
  release?.();
  await removal;
  assert.equal(removedWhileKeyCallOut, true, 'the removal did not wait for the key call (PEER_CALL_TIMEOUT_MS = 30 s)');
  assert.deepEqual(await accepting, { ok: true });
  assert.deepEqual(bob.settings().links.map((link) => [link.name, link.kind, link.accessKey]), [['alice', 'contact', 'contact-key-from-alice']]);
  assert.deepEqual(bob.net.requestsView(), []);
});

test('FR-MSG-008 AC-10 AC-16 (FND-803): accepting with no link to the sender and no sender address answers PEER_RECEIVING_OFF with its name, not my LAN_OFF', async () => {
  const bob = await linkedTo(makeSide('bob', { receiving: true, callAnswer: keyAnswer() }), 'alice');
  await bob.net.receiveContactRequest('alice', { name: 'alice', urls: [], fp: '' });
  const [card] = bob.net.requestsView();
  assert.deepEqual(await bob.net.acceptRequest(card!.id), { ok: false, code: 'PEER_RECEIVING_OFF', name: 'alice' });
  assert.equal(bob.calls.length, 0, 'no key is asked for a link that cannot be made');
  assert.equal(bob.net.requestsView().length, 1, 'the card stays: the sender may turn its receiving on');
});

/** bob holds alice's contact request card over his room link to her; his key call to alice waits until `release(answer)`. */
async function bobWithSlowKey(opts: { consented?: boolean; failUpdate?: { on: boolean } } = {}) {
  const pending: Array<(answer: Rec) => void> = [];
  let keyCalls = 0;
  const bob = await makeSide('bob', {
    links: [ROOM_LINK('alice')],
    failUpdate: opts.failUpdate,
    callAnswer: (call) => {
      if (call.tool !== MESSENGER_CONTACT_KEY_TOOL) return { ok: true };
      keyCalls += 1;
      return new Promise<Rec>((resolve) => { pending.push(resolve); });
    },
  });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  if (opts.consented) await bob.net.addParticipantContact('alice');
  const answer = await bob.net.receiveContactRequest('alice', peerRequest('alice'));
  const release = (key: Rec = { ok: true, key: 'contact-key-from-alice' }) => { for (const resolve of pending.splice(0)) resolve(key); };
  return { bob, answer, release, keyCalls: () => keyCalls };
}
const settleMany = async (turns = 10) => { for (let i = 0; i < turns; i += 1) await settle(); };
const contactLinkNames = (side: Side) => side.settings().links.filter((link) => link.kind === 'contact').map((link) => link.name);
const declinesTo = (side: Side, node: string) =>
  side.calls.filter((call) => call.peer === node && call.tool === MESSENGER_CONTACT_REQUEST_ANSWER_TOOL && call.arguments.state === 'declined').length;
/** Whether bob consented to alice: a fresh request from her is then accepted at once instead of waiting as a card. */
const consentedTo = async (bob: Side, node: string) => (await bob.net.receiveContactRequest(node, peerRequest(node))).state === 'accepted';

test('FR-MSG-008 AC-10 (FND-811): removing the sender while my accept key call is out cancels the accept: the key that arrives saves no link, gives no consent, and the sender is told the request was declined', async () => {
  const { bob, release } = await bobWithSlowKey();
  const [card] = bob.net.requestsView();
  const accepting = bob.net.acceptRequest(card!.id);
  await settleMany();
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  const declinesBeforeKey = declinesTo(bob, 'alice');
  release();
  assert.deepEqual(await accepting, { ok: false, code: 'REQUEST_NOT_FOUND' });
  await bob.net.whenIdle();
  await settle();
  assert.deepEqual(contactLinkNames(bob), [], 'no contact link from the discarded key');
  assert.deepEqual(bob.settings().links.map((link) => [link.name, link.kind, link.accessKey]), [['alice', 'room', 'ticket-1']], 'the room link is untouched');
  assert.deepEqual(bob.net.requestsView(), []);
  assert.equal(declinesTo(bob, 'alice'), declinesBeforeKey + 1, 'the discarded key is answered with a decline over the same connection');
  assert.equal(await consentedTo(bob, 'alice'), false, 'no consent was given');
});

test('FR-MSG-008 AC-10 (FND-811): removing a consented sender while the background accept key call is out cancels it: no link, no consent, no card, and the sender is told it was declined', async () => {
  const { bob, answer, release } = await bobWithSlowKey({ consented: true });
  assert.equal(answer.state, 'accepted');
  await settleMany();
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  release();
  await bob.net.whenIdle();
  await settle();
  assert.deepEqual(contactLinkNames(bob), []);
  assert.deepEqual(bob.net.requestsView(), [], 'a cancelled accept holds no card');
  assert.equal(declinesTo(bob, 'alice'), 1, 'the discarded key is answered with a decline');
  assert.equal(await consentedTo(bob, 'alice'), false, 'the removal took the consent and the late key did not give it back');
});

test('FR-MSG-008 AC-10 (FND-812): declining the card while my accept key call is out cancels the accept: the key that arrives saves no link and is answered with a decline', async () => {
  const { bob, release } = await bobWithSlowKey();
  const [card] = bob.net.requestsView();
  const accepting = bob.net.acceptRequest(card!.id);
  await settleMany();
  assert.deepEqual(await bob.net.declineRequest(card!.id), { ok: true });
  const declinesBeforeKey = declinesTo(bob, 'alice');
  release();
  assert.deepEqual(await accepting, { ok: false, code: 'REQUEST_NOT_FOUND' });
  await bob.net.whenIdle();
  await settle();
  assert.deepEqual(contactLinkNames(bob), []);
  assert.deepEqual(bob.net.requestsView(), []);
  assert.equal(declinesTo(bob, 'alice'), declinesBeforeKey + 1);
  assert.equal(await consentedTo(bob, 'alice'), false);
});

test('FR-MSG-008 AC-10 (FND-811, FND-812): end to end, the receiver removing the sender while the issued key travels back leaves neither a contact link there nor the issued key here', async () => {
  let deliver: () => void = () => {};
  const { alice, bob } = await pairOverRoomLink({ keyAnswerHeld: new Promise<void>((resolve) => { deliver = resolve; }) });
  await alice.net.addParticipantContact('bob');
  const [card] = bob.net.requestsView();
  const accepting = bob.net.acceptRequest(card!.id);
  await settleMany();
  assert.deepEqual(alice.keys.contactNodes(), ['bob'], 'alice issued the key; it is on its way');
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  deliver();
  await accepting;
  await bob.net.whenIdle();
  await settleMany();
  assert.deepEqual(contactLinkNames(bob), []);
  assert.deepEqual(alice.keys.contactNodes(), [], 'the unused key issued for the declined request is revoked');
  assert.equal(rowOf(alice, 'bob'), undefined, 'alice no longer lists bob');
});

test('FR-MSG-008 AC-10 (FND-811, FND-812): the sender accepts the decline of a request whose key it just issued and that is still unused: it ends the request and revokes that key', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await alice.net.addParticipantContact('bob');
  const issued = await alice.net.receiveContactKeyRequest('bob', {});
  assert.equal(issued.ok, true);
  assert.deepEqual(await alice.net.receiveContactRequestAnswer('bob', { state: 'declined' }), { ok: true });
  assert.deepEqual(alice.keys.contactNodes(), []);
  assert.equal(alice.keys.authenticate(String(issued.key), 'bob'), null, 'the issued key no longer authenticates');
  assert.equal(rowOf(alice, 'bob'), undefined);
  assert.equal(alice.notes.at(-1), 'request-declined');
  assert.deepEqual(alice.dropped, [], 'the connection it came over (its room key) stays');
});

test('FR-MSG-008 AC-10 (FND-811, FND-812): a decline revokes nothing once the key was used, after a re-pairing code replaced it, or from a wrong caller (FND-611 holds there)', async () => {
  // Used: bob connected with the issued key.
  const used = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await used.net.addParticipantContact('bob');
  const usedKey = String((await used.net.receiveContactKeyRequest('bob', {})).key);
  used.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: true });
  assert.deepEqual(await used.net.receiveContactRequestAnswer('bob', { state: 'declined' }), { ok: false, code: 'INVALID_REQUEST' });
  assert.equal(used.keys.authenticate(usedKey, 'bob')?.kind, 'contact', 'a used key stays');
  // Re-paired: a re-pairing code replaced the issued key before any decline.
  const repaired = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await repaired.net.addParticipantContact('bob');
  await repaired.net.receiveContactKeyRequest('bob', {});
  const code = repaired.net.reconnectCode('bob');
  assert.equal(code.ok, true);
  const token = String(decodeMessengerCode(code.ok ? code.code : '')!.payload.token);
  assert.equal(repaired.keys.authenticate(token, 'bob')?.kind, 'contact');
  assert.deepEqual(await repaired.net.receiveContactRequestAnswer('bob', { state: 'declined' }), { ok: false, code: 'INVALID_REQUEST' });
  assert.equal(repaired.keys.authenticate(token, 'bob')?.kind, 'contact', 'the key from the re-pairing code stays');
  // Wrong callers: another node, and bob over a fixed MCP key connection.
  const wrong = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await wrong.net.addParticipantContact('bob');
  const wrongKey = String((await wrong.net.receiveContactKeyRequest('bob', {})).key);
  assert.deepEqual(await wrong.net.receiveContactRequestAnswer('carol', { state: 'declined' }), { ok: false, code: 'INVALID_REQUEST' });
  wrong.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  assert.deepEqual(await wrong.net.receiveContactRequestAnswer('bob', { state: 'declined' }), { ok: false, code: 'INVALID_REQUEST' });
  assert.equal(wrong.keys.authenticate(wrongKey, 'bob')?.kind, 'contact', 'a wrong caller revokes nothing');
});

test('FR-MSG-008 AC-10 (FND-811, FND-812): a key that came from a connection code, not from a request, is never revoked by a decline', async () => {
  const alice = await aliceWithBobInbound([]);
  const code = alice.net.connectionCode();
  assert.equal(code.ok, true);
  const token = String(decodeMessengerCode(code.ok ? code.code : '')!.payload.token);
  assert.equal(alice.keys.authenticate(token, 'bob')?.kind, 'contact');
  assert.deepEqual(await alice.net.receiveContactRequestAnswer('bob', { state: 'declined' }), { ok: false, code: 'INVALID_REQUEST' });
  assert.deepEqual(alice.keys.contactNodes(), ['bob']);
});

test('FR-MSG-008 AC-10 (FND-813): a consented background accept whose save fails keeps the request as a card, logs once, leaks no unhandled rejection, and whenIdle resolves', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  const warnings: unknown[][] = [];
  const warn = console.warn;
  process.on('unhandledRejection', onUnhandled);
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    const failUpdate = { on: false };
    const { bob, answer, release } = await bobWithSlowKey({ consented: true, failUpdate });
    assert.equal(answer.state, 'accepted');
    failUpdate.on = true;
    await settleMany();
    release();
    const idle = await Promise.race([bob.net.whenIdle().then(() => 'idle', (error: unknown) => `rejected: ${String(error)}`), new Promise((resolve) => setTimeout(() => resolve('still busy after 500 ms'), 500))]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(idle, 'idle');
    assert.deepEqual(unhandled.map(String), [], 'no unhandled rejection');
    assert.deepEqual(bob.net.requestsView().map((request) => [request.fromNode, request.kind]), [['alice', 'offer']], 'the request waits as a card');
    assert.equal(warnings.filter((args) => String(args[0]).includes('[Messenger]')).length, 1, 'the failure is logged once');
  } finally {
    console.warn = warn;
    process.off('unhandledRejection', onUnhandled);
  }
});

test('FR-MSG-008 AC-10 (FND-805): removing a waiting contact request card tells its sender the request was declined, without waiting for the answer', async () => {
  const bob = await linkedTo(makeSide('bob', { callAnswer: () => new Promise<Rec>(() => {}) }), 'alice');
  await bob.net.receiveContactRequest('alice', peerRequest('alice'));
  const answer = await Promise.race([bob.net.removeContact('alice'), new Promise((resolve) => setTimeout(() => resolve('still waiting after 200 ms'), 200))]);
  assert.deepEqual(answer, { ok: true });
  assert.deepEqual(bob.calls.map((call) => [call.peer, call.tool, call.arguments]), [['alice', MESSENGER_CONTACT_REQUEST_ANSWER_TOOL, { state: 'declined' }]]);
  assert.deepEqual(bob.net.requestsView(), []);
});

test('FR-MSG-008 AC-10 (R-811): a second accept of the same card while the first is in flight sends no second key request and answers ok with state pending', async () => {
  const { bob, release, keyCalls } = await bobWithSlowKey();
  const [card] = bob.net.requestsView();
  const first = bob.net.acceptRequest(card!.id);
  const second = await Promise.race([bob.net.acceptRequest(card!.id), new Promise((resolve) => setTimeout(() => resolve('still waiting after 200 ms'), 200))]);
  await settleMany();
  assert.equal(keyCalls(), 1, 'one key request while one accept is out');
  assert.deepEqual(second, { ok: true, state: 'pending' });
  release();
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(contactLinkNames(bob), ['alice']);
});

test('FR-MSG-008 AC-16: a contact link refused by the other PC allow list names that cause, not plain offline', async () => {
  const server = http.createServer();
  const onUpgrade = createPeerUpgradeHandler({ manager: { accept: () => ({ onText() {}, onClose() {} }) }, isAllowed: () => false });
  server.on('upgrade', (req, socket, head) => { onUpgrade(req, socket, head); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const reason = await new Promise<string>((resolve) => {
    dialPeerWebSocket({ name: 'bob', url: `ws://127.0.0.1:${port}/mcp/peer`, accessKey: 'k', enabled: true, kind: 'contact' }, { onOpen() {}, onText() {}, onClose: (closeReason) => resolve(closeReason ?? '') });
  });
  server.close();
  const alice = await makeSide('alice');
  const code = alice.net.connectionCode();
  const bob = await makeSide('bob');
  assert.ok(code.ok);
  assert.equal((await bob.net.redeemCode(String(code.code))).ok, true);
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'disconnected', queued: 0, lastError: reason });
  const row = bob.net.contactsView().find((contact) => contact.name === 'alice');
  assert.equal(row?.state, 'disconnected');
  assert.notEqual(row?.error, undefined, `allow-list refusal (${reason}) shows as offline with no cause`);
  assert.equal(row?.error, 'LAN_ADDRESS_DENIED');
});

test('FR-MSG-020 AC-5: the directory contact scope is contact-key holders and my contact-kind links, never room-key or MCP remote links', async () => {
  const alice = await makeSide('alice', {
    links: [
      { name: 'carol', url: 'wss://10.0.0.3:3334/mcp/peer', accessKey: 'carol-key', enabled: true, kind: 'contact' },
      { name: 'host1', url: 'wss://10.0.0.4:3334/mcp/peer', accessKey: 'ticket', enabled: true, kind: 'room' },
      { name: 'mcpbox', url: 'wss://10.0.0.5:3334/mcp/peer', accessKey: 'fixed', enabled: true },
    ],
  });
  alice.keys.issueContactKey('bob');
  const ticket = alice.keys.issueRoomTicket({ roomId: 'rm_x', invitee: 'dave' });
  assert.ok(alice.keys.authenticate(ticket.token, 'dave'));
  assert.deepEqual(alice.net.contactScope().map((node) => node.toLowerCase()).sort(), ['bob', 'carol']);
});

test('FR-MSG-020 AC-5: a connection that came with the fixed MCP key under a contact\'s name is not in the directory contact scope while it lasts', async () => {
  const alice = await makeSide('alice');
  alice.keys.issueContactKey('bob');
  // The fixed MCP key may claim any node name, even the name of an offline contact.
  const authenticate = createPeerHelloAuthenticator({ keys: alice.keys, checkAddress: () => null, fixedKey: async () => ({ ok: true, scopes: ['mcp:read'] }) });
  assert.equal((await authenticate('the-fixed-mcp-key', {}, 'bob')).ok, true);
  alice.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  assert.deepEqual(alice.net.contactScope(), [], 'directory entries, announcements and directory joins are refused to it');
  // Its own messenger-key connection puts it back in the scope.
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  assert.deepEqual(alice.net.contactScope(), ['bob']);
  // Disconnected, the contact key alone keeps it in the scope (the room directory keeps its rooms, AC-10).
  alice.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  alice.peers[0]!.state = 'disconnected';
  assert.deepEqual(alice.net.contactScope(), ['bob']);
});

test('FR-MSG-020 AC-5: the directory contact scope names each node once without case, so a contact key and a contact link of the same PC are one entry', async () => {
  // The same PC holds my contact key as 'bob' and has a contact-kind link spelled 'Bob': node names are compared without case.
  const alice = await makeSide('alice', {
    links: [{ name: 'Bob', url: 'wss://10.0.0.2:3334/mcp/peer', accessKey: 'bob-key', enabled: true, kind: 'contact' }],
  });
  alice.keys.issueContactKey('bob');
  const scope = alice.net.contactScope();
  assert.equal(scope.length, 1, JSON.stringify(scope));
  assert.equal(scope[0]!.toLowerCase(), 'bob');
});

// FR-MSG-018: the join contacts flow's pieces on the contacts side.

// @req FR-MSG-018 AC-4 AC-5
test('FR-MSG-018 AC-4, AC-5: a relay code is made on demand with a single-use pairing token that lasts 20 seconds, and LAN_OFF without receiving', async () => {
  const clock = { t: 0 };
  const alice = await makeSide('alice', { clock });
  const bob = await makeSide('bob');
  const relay = alice.net.relayCode();
  assert.equal(relay.ok, true);
  if (!relay.ok) return;
  assert.equal(relay.expiresAt, new Date(20_000).toISOString(), 'the code lives as long as the 20-second connect timeout');
  const payload = decodeMessengerCode(relay.code)!.payload;
  assert.equal(payload.name, 'alice');
  assert.equal((await bob.net.redeemCode(relay.code)).ok, true);
  const token = String(payload.token);
  assert.deepEqual(alice.keys.authenticate(token, 'bob'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.equal(alice.keys.authenticate(token, 'carol'), null, 'single use');

  const late = alice.net.relayCode();
  clock.t += 20_001;
  assert.equal(late.ok && alice.keys.authenticate(String(decodeMessengerCode(late.code)!.payload.token), 'dave'), null, 'expired after 20 seconds');

  alice.lanState.receiving = false;
  assert.deepEqual(alice.net.relayCode(), { ok: false, code: 'LAN_OFF' });
});

// @req FR-MSG-018 AC-14
test('FR-MSG-018 AC-14: a contact I removed is remembered as removed until I consent to it again', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  await bob.net.redeemCode(alice.net.connectionCode().code as string);
  assert.deepEqual(bob.net.removedContacts(), []);
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  assert.deepEqual(bob.net.removedContacts(), ['alice']);
  await bob.net.addParticipantContact('alice');
  assert.deepEqual(bob.net.removedContacts(), [], 'adding the person again clears the mark');
  assert.equal(bob.net.consentsTo('ALICE'), true, 'the add is my consent to that person, compared without case');
  assert.equal(bob.net.consentsTo('carol'), false);
});

// @req FR-MSG-018 AC-7
test('FR-MSG-018 AC-7: a relayed contact link reports why it fails and can be withdrawn while it is not connected', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  await bob.net.redeemCode(alice.net.connectionCode().code as string);
  assert.equal(bob.net.linkFailure('alice'), undefined);
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'disconnected', queued: 0, lastError: 'LAN_ADDRESS_DENIED' });
  assert.equal(bob.net.linkFailure('alice'), 'LAN_ADDRESS_DENIED');
  bob.peers[0] = { ...bob.peers[0]!, lastError: 'PEER_TLS_FINGERPRINT_MISMATCH' };
  assert.equal(bob.net.linkFailure('alice'), 'TLS_FINGERPRINT_CHANGED');

  assert.deepEqual(await bob.net.withdrawContactLink('alice'), { ok: true });
  assert.equal(bob.settings().links.some((link) => link.name === 'alice'), false, 'the link that never connected is gone');
  assert.equal(bob.net.isContact('alice'), false);
  assert.deepEqual(bob.net.removedContacts(), [], 'a withdrawn link is not a contact the user removed');

  await bob.net.redeemCode(alice.net.connectionCode().code as string);
  bob.peers[0] = { name: 'alice', direction: 'outbound', state: 'connected', queued: 0 };
  assert.deepEqual(await bob.net.withdrawContactLink('alice'), { ok: false, code: 'CONTACT_CONNECTED' });
  assert.equal(bob.net.isContact('alice'), true, 'a link that connected stays');
});

// @req FR-MSG-018 AC-4
test('FR-MSG-018 AC-4: a relayed code is redeemed only when it is the code of the participant who sent it', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  const relay = alice.net.relayCode();
  assert.equal(relay.ok, true);
  if (!relay.ok) return;
  assert.deepEqual(await bob.net.redeemCode(relay.code, 'carol'), { ok: false, code: 'CODE_INVALID' }, 'a code naming someone else is refused');
  assert.equal(bob.settings().links.length, 0, 'and makes no link');
  assert.equal((await bob.net.redeemCode(relay.code, 'ALICE')).ok, true, 'its own sender, compared without case');
});

// @req FR-MSG-018 AC-7
test('FR-MSG-018 AC-7: withdrawing a relayed contact link that never connected gives back the room link it replaced', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['wss://10.0.0.7:3333/mcp/peer'], fp: FP_A, token: 'room-ticket' });
  const roomLink = bob.settings().links.find((link) => link.name === 'alice');
  assert.equal(roomLink?.kind, 'room');
  const relay = alice.net.relayCode();
  assert.equal(relay.ok, true);
  if (!relay.ok) return;
  assert.equal((await bob.net.redeemCode(relay.code, 'alice')).ok, true);
  assert.equal(bob.settings().links.find((link) => link.name === 'alice')?.kind, 'contact', 'the relayed code replaced the room link');
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'disconnected', queued: 0, lastError: 'LAN_ADDRESS_DENIED' });
  assert.deepEqual(await bob.net.withdrawContactLink('alice'), { ok: true });
  assert.deepEqual(bob.settings().links, [roomLink], 'bob stays in the room with its room key');
  assert.equal(bob.net.isContact('alice'), false);
});


// #281 FND-901: FR-MSG-008 AC-20 -- a consented sender removed before its background accept starts is not asked for a key,
// and is told the request was declined.
test('FR-MSG-008 AC-20 (#281 FND-901): removing a consented sender before its background accept starts sends no key request', async () => {
  const bob = await makeSide('bob', {
    links: [ROOM_LINK('alice')],
    callAnswer: (call) => (call.tool === MESSENGER_CONTACT_KEY_TOOL ? { ok: true, key: 'contact-key-from-alice' } : { ok: true }),
  });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  await bob.net.addParticipantContact('alice');
  const answer = await bob.net.receiveContactRequest('alice', peerRequest('alice'));
  assert.equal(answer.state, 'accepted');
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  await bob.net.whenIdle();
  await settleMany();
  assert.equal(bob.calls.filter((call) => call.tool === MESSENGER_CONTACT_KEY_TOOL).length, 0, 'a key was requested after the accept was cancelled');
  assert.ok(
    bob.calls.some((call) => call.tool === MESSENGER_CONTACT_REQUEST_ANSWER_TOOL && call.arguments.state === 'declined'),
    'the sender is told the cancelled accept was declined',
  );
});

// #281 FND-902: FR-MSG-008 AC-20 -- a consented accept that succeeds ends every card from that node.
test('FR-MSG-008 AC-20 (#281 FND-902): an older contact request card from the same sender goes when a consented accept succeeds', async () => {
  const bob = await makeSide('bob', {
    links: [ROOM_LINK('alice')],
    callAnswer: (call) => (call.tool === MESSENGER_CONTACT_KEY_TOOL ? { ok: true, key: 'contact-key-from-alice' } : { ok: true }),
  });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  assert.equal((await bob.net.receiveContactRequest('alice', peerRequest('alice'))).state, 'pending');
  const posted = await bob.net.handleContactRequest({ method: 'POST', path: '/mcp/contact-request', query: {}, body: { fromNode: 'alice', secret: 'x'.repeat(32) }, remoteAddress: '192.168.0.9' });
  assert.equal(posted.status, 200);
  assert.deepEqual(await bob.net.acceptRequest(String((posted.body as Rec).id)), { ok: true });
  assert.equal((await bob.net.receiveContactRequest('alice', peerRequest('alice'))).state, 'accepted');
  await bob.net.whenIdle();
  await settleMany();
  assert.deepEqual(bob.settings().links.map((l) => [l.name, l.kind]), [['alice', 'contact']], 'alice is now a contact');
  assert.deepEqual(bob.net.requestsView().filter((r) => r.kind === 'offer'), [], 'a stale card from alice is still shown');
});

// #281 FND-902: FR-MSG-008 AC-20 -- no card left behind can make the sender revoke the key the receiver has just saved.
test('FR-MSG-008 AC-20 (#281 FND-902): declining what is left after a consented accept does not revoke the key just saved', async () => {
  let alice: Side | undefined;
  let bob: Side | undefined;
  alice = await makeSide('alice', {
    protocol: 'http',
    callAnswer: async (call) => (call.tool === MESSENGER_CONTACT_REQUEST_TOOL ? { ...(await bob!.net.receiveContactRequest('alice', call.arguments)) } : { ok: true }),
  });
  bob = await makeSide('bob', {
    callAnswer: async (call) => {
      if (call.tool === MESSENGER_CONTACT_KEY_TOOL) return { ...(await alice!.net.receiveContactKeyRequest('bob', call.arguments)) };
      if (call.tool === MESSENGER_CONTACT_REQUEST_ANSWER_TOOL) return { ...(await alice!.net.receiveContactRequestAnswer('bob', call.arguments)) };
      return { ok: true };
    },
  });
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['ws://192.168.0.5:3334/mcp/peer'], fp: '', token: 'ticket-1' });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  await alice.net.addParticipantContact('bob');
  assert.equal(bob.net.requestsView().length, 1);
  await alice.net.removeContact('bob');
  const posted = await bob.net.handleContactRequest({ method: 'POST', path: '/mcp/contact-request', query: {}, body: { fromNode: 'alice', secret: 'x'.repeat(32) }, remoteAddress: '192.168.0.9' });
  assert.deepEqual(await bob.net.acceptRequest(String((posted.body as Rec).id)), { ok: true });
  await alice.net.addParticipantContact('bob');
  await bob.net.whenIdle();
  await settleMany();
  const saved = bob.settings().links.find((l) => l.name === 'alice');
  assert.equal(saved?.kind, 'contact');
  assert.equal(alice.keys.authenticate(String(saved?.accessKey), 'bob')?.kind, 'contact', 'the saved key works');
  for (const card of bob.net.requestsView().filter((r) => r.kind === 'offer')) await bob.net.declineRequest(card.id);
  await settleMany();
  assert.deepEqual(alice.keys.contactNodes(), ['bob'], 'alice revoked the contact key bob just saved on his contact link');
});

// #267: FR-MCP-020 AC-6 -- the remote links tab asks the messenger the same rename question as renameMe.
test('FR-MCP-020 AC-6, FR-MSG-008 AC-1, AC-2 (#267): nodeNameRefusal answers what renameMe would refuse', async () => {
  const side = await makeSide('bob', { links: [{ name: 'alice', url: 'ws://10.0.0.7:3334/mcp/peer', accessKey: 'k', enabled: true, kind: 'contact' }] });
  assert.equal(side.net.nodeNameRefusal('bob 2'), 'NAME_HAS_SPACE');
  assert.equal(side.net.nodeNameRefusal('Alice'), 'NAME_TAKEN');
  assert.equal(side.net.nodeNameRefusal('carol'), 'NAME_HAS_CONTACTS');
  const lonely = await makeSide('dave');
  assert.equal(lonely.net.nodeNameRefusal(''), 'NAME_EMPTY');
  assert.equal(lonely.net.nodeNameRefusal('erin'), null);
  assert.deepEqual(await lonely.net.renameMe('erin'), { ok: true, name: 'erin' });
});

// Review of #267: FR-MCP-020 AC-6 -- an MCP remote link (no messenger kind) binds no key to my name, so it does not block a rename.
test('FR-MCP-020 AC-6, FR-MSG-008 AC-2 (#267): an MCP remote link alone does not block a rename; a room link does', async () => {
  const mcpOnly = await makeSide('bob', { links: [{ name: 'azure', url: 'wss://10.0.0.8:3333/mcp/peer', accessKey: 'k', enabled: true }] });
  assert.equal(mcpOnly.net.nodeNameRefusal('carol'), null);
  assert.deepEqual(await mcpOnly.net.renameMe('carol'), { ok: true, name: 'carol' });
  const roomOnly = await makeSide('dave', { links: [ROOM_LINK('host1')] });
  assert.equal(roomOnly.net.nodeNameRefusal('erin'), 'NAME_HAS_CONTACTS');
});

// #266: FR-MSG-008 AC-21 -- auth failure, refusal and timeout each get their own cause; only other socket failures read as PC off.
test('FR-MSG-008 AC-21 (#266): a contact row tells an auth failure, a refused connection and a timeout apart', async () => {
  const alice = await makeSide('alice');
  const bob = await makeSide('bob');
  await bob.net.redeemCode(alice.net.connectionCode().code as string);
  const errorFor = (lastError: string) => {
    bob.peers[0] = { name: 'alice', direction: 'outbound', state: 'disconnected', queued: 0, lastError };
    return bob.net.contactsView().find((contact) => contact.name === 'alice')?.error;
  };
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'disconnected', queued: 0 });
  assert.equal(errorFor('PEER_AUTH_FAILED'), 'PEER_AUTH_FAILED');
  assert.equal(errorFor('ECONNREFUSED'), 'CONNECTION_REFUSED');
  // A PC that is off mostly ends in a timeout: it stays PC off with its last-seen time.
  assert.equal(errorFor('ETIMEDOUT'), undefined, 'a connect timeout stays PC off');
  assert.equal(errorFor('PEER_TIMEOUT'), undefined, 'a heartbeat timeout stays PC off');
  assert.equal(errorFor('Opening handshake has timed out'), undefined, 'a handshake timeout stays PC off');
  assert.equal(errorFor('EHOSTUNREACH'), undefined, 'any other socket failure stays PC off');
});

// Review of #266: FR-MSG-008 AC-21 -- the re-add hint is for a messenger contact link only.
test('FR-MSG-008 AC-21 (#266): an auth failure on a link that is not a messenger contact link carries no re-add code', async () => {
  const carl = await makeSide('carl', { links: [{ name: 'azure', url: 'wss://10.0.0.8:3333/mcp/peer', accessKey: 'k', enabled: true }] });
  carl.peers.push({ name: 'azure', direction: 'outbound', state: 'disconnected', queued: 0, lastError: 'PEER_AUTH_FAILED' });
  assert.equal(carl.net.contactsView().find((contact) => contact.name === 'azure')?.error, 'LINK_AUTH_FAILED');
});

// Review of #281: FR-MSG-008 AC-20 -- the cancel is checked before anything else, so a removal is declined even when the
// accept could not have gone on anyway (no address to reach the sender).
test('FR-MSG-008 AC-20 (#281): a consented sender with no address, removed before the accept starts, is still told it was declined', async () => {
  const bob = await makeSide('bob', {
    callAnswer: (call) => (call.tool === MESSENGER_CONTACT_KEY_TOOL ? { ok: true, key: 'contact-key-from-alice' } : { ok: true }),
  });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  await bob.net.addParticipantContact('alice');
  const answer = await bob.net.receiveContactRequest('alice', { name: 'alice', urls: [], fp: '' });
  assert.equal(answer.state, 'accepted');
  bob.calls.length = 0;
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  await bob.net.whenIdle();
  await settleMany();
  assert.equal(bob.calls.filter((call) => call.tool === MESSENGER_CONTACT_KEY_TOOL).length, 0);
  assert.ok(
    bob.calls.some((call) => call.tool === MESSENGER_CONTACT_REQUEST_ANSWER_TOOL && call.arguments.state === 'declined'),
    'the sender of the cancelled accept is told it was declined',
  );
});

test('SEC-MSG-003 AC-3: a contact I reach over my room link shows that the key of that link travels in the clear', async () => {
  const bob = await makeSide('bob', { links: [ROOM_LINK('alice')] });
  bob.keys.issueContactKey('alice');
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0, keyInClear: true });
  assert.equal(bob.net.contactsView().find((contact) => contact.name === 'alice')?.keyInClear, true);
});

test('SEC-MSG-003 AC-4: a new room ticket does not let a room link that proved its key go back to the old hello', async () => {
  const bob = await makeSide('bob', { links: [{ ...ROOM_LINK('host1'), requiresKeyProof: true }, { ...ROOM_LINK('host2'), accessKey: 'another-key' }] });
  for (const hostNode of ['host1', 'host2']) await bob.net.ensureRoomLink({ hostNode, urls: ['ws://10.0.0.7:3334/mcp/peer'], fp: '', token: `new-ticket-${hostNode}` });
  assert.deepEqual(bob.settings().links.map((link) => [link.name, link.accessKey, link.requiresKeyProof]), [['host1', 'new-ticket-host1', true], ['host2', 'new-ticket-host2', undefined]]);
});
