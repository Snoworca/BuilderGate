// FR-MSG-008, FR-MSG-009 (room links), FR-MSG-014 (contract §1, §7, §9): contacts, connection
// codes, the add-by-address request flow, room links and the LAN toggle, over in-memory fakes.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMessengerKeys, CONTACT_SCOPES } from './keys.js';
import {
  checkContactName,
  CONTACT_REQUEST_TTL_MS,
  SENT_OFFER_TAKE_BACK_MS,
  createMessengerNet,
  decodeMessengerCode,
  MESSENGER_CONTACT_OFFER_ANSWER_TOOL,
  MESSENGER_CONTACT_OFFER_TOOL,
  type ContactHttp,
  type MessengerNet,
} from './contacts.js';
import { DEFAULT_PEER_LINK_SETTINGS, validatePeerLinkSettings, type PeerLinkSettings } from '../peer/peerLinkSettings.js';
import type { PeerStatus } from '../peer/peerLinkManager.js';
import { createLanReceiver, type LanProtocol } from './lanListener.js';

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

test('FR-MSG-008 AC-7: the https retry sends a fresh secret, not the one that went out in the clear over http', async () => {
  const secrets: unknown[] = [];
  const alice = await makeSide('alice', { http: async (request) => { secrets.push((request.body as { secret?: unknown } | undefined)?.secret); return { status: 0, body: {}, fingerprint: '' }; } });
  await alice.net.addContactByAddress({ name: 'bob', address: '192.168.0.9:3334' });
  assert.equal(secrets.length, 2);
  assert.notEqual(secrets[0], secrets[1]);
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

test('FR-MSG-008 AC-10: adding a participant connected here inbound sends a contact key and my company-network address over that connection, with no second link', async () => {
  const alice = await makeSide('alice', { protocol: 'http' });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.via], [true, 'peer']);
  assert.deepEqual(linkNames(alice), []);
  assert.equal(alice.calls.length, 1);
  const call = alice.calls[0]!;
  assert.deepEqual([call.peer, call.tool], ['bob', MESSENGER_CONTACT_OFFER_TOOL]);
  assert.deepEqual([call.arguments.name, call.arguments.urls, call.arguments.fp], ['alice', ['ws://192.168.0.5:3334/mcp/peer', 'ws://10.1.2.3:3334/mcp/peer'], '']);
  assert.equal(alice.keys.authenticate(String(call.arguments.key), 'bob')?.kind, 'contact', 'the key is a contact key bound to bob');
  assert.equal(alice.net.isContact('bob'), true);
});

test('FR-MSG-008 AC-10: a participant not connected here sends nothing; a refused offer takes the key back', async () => {
  const alice = await makeSide('alice');
  assert.deepEqual([(await alice.net.addParticipantContact('bob')).via, alice.calls.length], ['none', 0]);

  const refused = await makeSide('alice', { callAnswer: () => ({ ok: false, code: 'PEER_DISCONNECTED' }) });
  refused.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  refused.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  const result = await refused.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.code], [false, 'PEER_DISCONNECTED']);
  assert.equal(refused.net.isContact('bob'), false);
});

test('FR-MSG-008 AC-6, AC-17 (FND-401): removing a contact also voids the new connection code made for it', async () => {
  const bob = await makeSide('bob');
  bob.keys.issueContactKey('alice');
  const token = String(decodeMessengerCode(String(bob.net.reconnectCode('alice').code))!.payload.token);
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  assert.equal(bob.keys.authenticate(token, 'alice'), null, 'the removed contact cannot come back with the code handed out for it');
  assert.notEqual(bob.keys.allowedRooms('alice'), 'all');
});

/** alice, with bob connected here inbound with a messenger key; each offer call takes the next answer. */
const aliceWithBobInbound = async (answers: Rec[]) => {
  const alice = await makeSide('alice', { callAnswer: () => answers.shift() ?? { ok: true } });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  return alice;
};

for (const answerState of ['converted', 'pending']) {
  test(`FR-MSG-008 AC-10: adding the same participant again after the offer was answered ${answerState} sends no second offer and keeps the key the receiver holds`, async () => {
    const alice = await aliceWithBobInbound([{ ok: true, state: answerState }, { ok: true, state: answerState }]);
    await alice.net.addParticipantContact('bob');
    const second = await alice.net.addParticipantContact('bob');
    assert.deepEqual([second.ok, second.via], [true, 'peer'], 'the second click still reports the offer, so the window refreshes');
    assert.equal(alice.calls.length, 1, 'no second offer');
    assert.notEqual(alice.keys.authenticate(String(alice.calls[0]!.arguments.key), 'bob'), null, 'the key bob stored still works');
  });
}

test('FR-MSG-008 AC-10: a repeated add whose offer call would fail never deletes the key the receiver already holds', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'converted' }, { ok: false, code: 'PEER_CALL_TIMEOUT' }]);
  await alice.net.addParticipantContact('bob');
  await alice.net.addParticipantContact('bob');
  assert.deepEqual(alice.keys.contactNodes(), ['bob']);
  assert.notEqual(alice.keys.authenticate(String(alice.calls[0]!.arguments.key), 'bob'), null);
});

for (const code of ['PEER_CALL_TIMEOUT', 'PEER_DISCONNECTED']) {
  test(`FR-MSG-008 AC-10 (FND-403): an offer call that ends in ${code} after the receiver stored it keeps the offered key, so accepting the card connects`, async () => {
    let bob: Side | undefined;
    const alice = await makeSide('alice', { protocol: 'http',
      callAnswer: async (call) => {
        if (call.tool === MESSENGER_CONTACT_OFFER_TOOL) await bob!.net.receiveContactOffer('alice', call.arguments);
        return { ok: false, code };
      } });
    bob = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')] }), 'alice');
    alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
    alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
    await alice.net.addParticipantContact('bob');
    assert.deepEqual(alice.keys.contactNodes(), ['bob'], 'the offered key is kept while the outcome is unknown');
    const [request] = bob.net.requestsView();
    assert.equal((await bob.net.acceptRequest(request!.id)).ok, true);
    const link = bob.settings().links.find((entry) => entry.name === 'alice')!;
    assert.equal(alice.keys.authenticate(link.accessKey, 'bob')?.kind, 'contact', 'bob\'s accepted link authenticates at alice');
  });
}

test('FR-MSG-008 AC-10 (FND-403): an offer whose call failed in transit is taken back once unanswered past the take-back time', async () => {
  const alice = await aliceWithBobInbound([{ ok: false, code: 'PEER_CALL_TIMEOUT' }]);
  await alice.net.addParticipantContact('bob');
  assert.deepEqual(alice.keys.contactNodes(), ['bob']);
  alice.clock.t += SENT_OFFER_TAKE_BACK_MS + 1;
  await alice.net.tick();
  assert.deepEqual(alice.keys.contactNodes(), [], 'the unanswered key goes');
});

/** alice adds bob; the first offer call answers `first`, later ones reach bob's receiveContactOffer. */
async function offerAfterFirstCall(first: Rec) {
  let bob: Side | undefined;
  let answered = false;
  const alice = await makeSide('alice', {
    protocol: 'http',
    callAnswer: async (call) => {
      if (call.tool !== MESSENGER_CONTACT_OFFER_TOOL) return { ok: true };
      if (!answered) { answered = true; return first; }
      return { ...(await bob!.net.receiveContactOffer('alice', call.arguments)) };
    },
  });
  bob = await makeSide('bob');
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['ws://192.168.0.5:3334/mcp/peer'], fp: '', token: 'ticket-1' });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  const result = await alice.net.addParticipantContact('bob');
  return { alice, bob, result };
}

test('FR-MSG-008 AC-10 (FND-410): an offer whose frame was never sent takes the key back, so a retry, bob\'s address request and bob\'s code paste all work', async () => {
  const { alice, bob, result } = await offerAfterFirstCall({ ok: false, code: 'PEER_DISCONNECTED', sent: false });
  assert.deepEqual([result.ok, result.code], [false, 'PEER_DISCONNECTED']);
  assert.deepEqual(alice.keys.contactNodes(), [], 'nothing reached bob, so no key stays');
  assert.equal((await postRequest(alice, 'bob', 's'.repeat(32))).status, 200, 'bob may ask by address');
  const redeemed = await bob.net.redeemCode(alice.net.connectionCode().code);
  assert.equal(redeemed.ok, true);
  assert.notEqual(alice.keys.authenticate(bob.settings().links[0]!.accessKey, 'bob'), null, 'bob\'s pasted code connects');
});

test('FR-MSG-008 AC-10 (FND-410): after an offer whose frame was never sent, adding bob again sends a new offer', async () => {
  const { alice, bob } = await offerAfterFirstCall({ ok: false, code: 'PEER_DISCONNECTED', sent: false });
  const second = await alice.net.addParticipantContact('bob');
  assert.deepEqual([second.ok, alice.calls.length], [true, 2]);
  assert.equal(bob.net.requestsView().length, 1, 'the retry reached bob');
});

test('FR-MSG-008 AC-10 (FND-410): after an offer whose outcome is unknown, adding bob again resends the same key, which then reaches him', async () => {
  const { alice, bob } = await offerAfterFirstCall({ ok: false, code: 'PEER_CALL_TIMEOUT' });
  const second = await alice.net.addParticipantContact('bob');
  assert.deepEqual([second.ok, alice.calls.length], [true, 2], 'the retry sends the offer again');
  assert.equal(alice.calls[1]!.arguments.key, alice.calls[0]!.arguments.key, 'the same key, so a copy bob may hold stays valid');
  assert.equal(bob.net.requestsView().length, 1);
  assert.notEqual(alice.keys.authenticate(String(alice.calls[0]!.arguments.key), 'bob'), null);
});

test('FR-MSG-008 AC-10 (FND-410): while an offer\'s outcome is unknown, bob\'s address request is received, not refused REQUEST_PENDING', async () => {
  const { alice } = await offerAfterFirstCall({ ok: false, code: 'PEER_CALL_TIMEOUT' });
  assert.equal((await postRequest(alice, 'bob', 's'.repeat(32))).status, 200);
});

test('FR-MSG-008 AC-10 (FND-410): accepting bob\'s address request while my offer\'s outcome is unknown gives him a key the offer take-back leaves alone', async () => {
  const { alice } = await offerAfterFirstCall({ ok: false, code: 'PEER_CALL_TIMEOUT' });
  const made = await postRequest(alice, 'bob', 's'.repeat(32));
  const id = String((made.body as Rec).id);
  await alice.net.acceptRequest(id);
  const key = String(((await poll(alice, id, 's'.repeat(32))).body as Rec).key);
  alice.clock.t += SENT_OFFER_TAKE_BACK_MS + 1;
  await alice.net.tick();
  assert.equal(alice.keys.authenticate(key, 'bob')?.kind, 'contact', 'the key from the accepted request stays');
});

test('FR-MSG-008 AC-10 (FND-403): an offer the receiver refuses itself takes the key back at once', async () => {
  const alice = await aliceWithBobInbound([{ ok: false, code: 'INVALID_REQUEST' }]);
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.code], [false, 'INVALID_REQUEST']);
  assert.deepEqual(alice.keys.contactNodes(), []);
});

test('FR-MSG-008 AC-10: an address request from a node whose offered contact key is still pending is refused, so accepting it cannot replace that key', async () => {
  const alice = await aliceWithBobInbound([{ ok: true, state: 'pending' }]);
  await alice.net.addParticipantContact('bob');
  const offered = String(alice.calls[0]!.arguments.key);
  const answer = await postRequest(alice, 'bob', 'secret-1234');
  assert.deepEqual([answer.status, (answer.body as Rec).code], [409, 'REQUEST_PENDING']);
  assert.notEqual(alice.keys.authenticate(offered, 'bob'), null, 'the offered key bob holds still works');
});

const offer = (from: string, key = 'contact-key-from-alice') => ({ name: from, key, urls: ['ws://192.168.0.5:3334/mcp/peer'], fp: '' });
/** The offer arrives over my own link to `name`, which is up. */
const linkedTo = async (side: Promise<Side>, name: string) => {
  const ready = await side;
  ready.peers.push({ name, direction: 'outbound', state: 'connected', queued: 0 });
  return ready;
};

test('FR-MSG-008 AC-10: with my own consent for that node (my Add to contacts click) an offer turns my room link to it into a contact link with the received key', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')] }), 'alice');
  assert.equal((await bob.net.addParticipantContact('alice')).via, 'none', 'my click records consent; nothing is connected inbound');
  const answer = await bob.net.receiveContactOffer('alice', offer('alice'));
  assert.deepEqual([answer.ok, answer.state], [true, 'converted']);
  await bob.net.whenIdle(); // FR-MSG-008 AC-10 (FND-501): the link converts after the answer leaves.
  assert.deepEqual(bob.settings().links.map((link) => [link.name, link.kind, link.accessKey, link.url]), [['alice', 'contact', 'contact-key-from-alice', 'ws://10.0.0.7:3334/mcp/peer']]);
  assert.deepEqual(bob.net.requestsView(), []);
});

test('FR-MSG-008 AC-10: a request I approved from that node counts as consent', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')] }), 'alice');
  const made = await postRequest(bob, 'alice', 'secret-1234');
  await bob.net.acceptRequest(String((made.body as Rec).id));
  assert.equal((await bob.net.receiveContactOffer('alice', offer('alice'))).state, 'converted');
  await bob.net.whenIdle(); // FR-MSG-008 AC-10 (FND-501): the link converts after the answer leaves.
  assert.equal(bob.settings().links[0]!.kind, 'contact');
});

test('FR-MSG-008 AC-10 (FND-501): with consent, a conversion that fails after the converted answer leaves the offer waiting as a request', async () => {
  const bob = await linkedTo(makeSide('bob'), 'alice');
  assert.equal((await bob.net.addParticipantContact('alice')).via, 'none');
  // A blank key passes the offer check but not the link settings check, so the conversion that runs after the answer fails.
  const answer = await bob.net.receiveContactOffer('alice', offer('alice', '   '));
  assert.deepEqual([answer.ok, answer.state], [true, 'converted']);
  await bob.net.whenIdle();
  assert.deepEqual(bob.settings().links, []);
  assert.deepEqual(bob.net.requestsView().map((request) => [request.fromNode, request.kind]), [['alice', 'offer']]);
});

test('FR-MSG-008 AC-10: without consent the offer waits as a contact request and converts the link when approved', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')] }), 'alice');
  const answer = await bob.net.receiveContactOffer('alice', offer('alice'));
  assert.deepEqual([answer.ok, answer.state], [true, 'pending']);
  assert.equal(bob.settings().links[0]!.accessKey, 'key-1', 'nothing changes before I approve');
  const [request] = bob.net.requestsView();
  assert.deepEqual([request?.fromNode, request?.kind, request?.mcpLink], ['alice', 'offer', undefined]);
  assert.equal((await bob.net.acceptRequest(request!.id)).ok, true);
  assert.deepEqual(bob.settings().links.map((link) => [link.kind, link.accessKey]), [['contact', 'contact-key-from-alice']]);
  assert.deepEqual(bob.net.requestsView(), []);
});

test('FR-MSG-008 AC-10: an MCP remote link is never converted; the request says it must be removed first and its button removes it and dials the sender\'s company-network address with the key', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [MCP_LINK('alice')] }), 'alice');
  await bob.net.addParticipantContact('alice');
  assert.equal((await bob.net.receiveContactOffer('alice', offer('alice'))).state, 'pending');
  assert.deepEqual(bob.settings().links, [MCP_LINK('alice')]);
  const [request] = bob.net.requestsView();
  assert.equal(request?.mcpLink, true);
  const plain = await bob.net.acceptRequest(request!.id);
  assert.deepEqual([plain.ok, plain.code], [false, 'MCP_LINK_FIRST'], 'my own MCP remote link is in the way, not theirs');
  assert.deepEqual(bob.settings().links, [MCP_LINK('alice')]);
  assert.equal((await bob.net.acceptRequest(request!.id, { removeMcpLink: true })).ok, true);
  assert.deepEqual(bob.settings().links.map((link) => [link.name, link.kind, link.accessKey, link.url]), [['alice', 'contact', 'contact-key-from-alice', 'ws://192.168.0.5:3334/mcp/peer']]);
});

test('FR-MSG-008 AC-10: an offer that does not arrive over my own connected link to its sender is refused, so a caller cannot pick a name and an address', async () => {
  const bob = await makeSide('bob');
  await bob.net.addParticipantContact('alice');
  bob.peers.push({ name: 'alice', direction: 'inbound', state: 'connected', queued: 0 });
  const answer = await bob.net.receiveContactOffer('alice', offer('alice'));
  assert.deepEqual([answer.ok, answer.code], [false, 'INVALID_REQUEST']);
  assert.deepEqual([linkNames(bob), bob.net.requestsView()], [[], []]);
});

test('FR-MSG-008 AC-10: an offer whose name is not the caller\'s, or without a key, is refused', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')] }), 'alice');
  assert.equal((await bob.net.receiveContactOffer('alice', offer('mallory'))).ok, false);
  assert.equal((await bob.net.receiveContactOffer('alice', { ...offer('alice'), key: '' })).ok, false);
  assert.deepEqual(bob.net.requestsView(), []);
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

test('FR-MSG-008 AC-10 (review K1): an offer under a name that matches my link only without case is refused', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')] }), 'alice');
  await bob.net.addParticipantContact('alice');
  bob.peers.push({ name: 'ALICE', direction: 'inbound', state: 'connected', queued: 0 });
  const answer = await bob.net.receiveContactOffer('ALICE', offer('ALICE', 'evil-key'));
  assert.deepEqual([answer.ok, answer.code], [false, 'INVALID_REQUEST']);
  assert.equal(bob.settings().links[0]!.accessKey, 'key-1');
});

test('FR-MSG-008 AC-10 (review N1): a fixed-key peer whose name differs only in case never receives the key meant for the participant', async () => {
  const alice = await makeSide('alice');
  alice.peers.push({ name: 'BOB', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('BOB', { listener: 'mcp', messengerKey: false });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  assert.equal((await alice.net.addParticipantContact('bob')).via, 'peer');
  assert.deepEqual(alice.calls.map((call) => call.peer), ['bob']);
  assert.equal(alice.keys.authenticate(String(alice.calls[0]!.arguments.key), 'bob')?.kind, 'contact');
  assert.deepEqual(alice.keys.contactNodes(), ['bob']);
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

// ---- FR-MSG-008 AC-10 (review FND-004, decision D-008): the sender's side of a contact offer ----

/** alice offers bob, connected here inbound with a messenger key, a contact key; bob answers `state`. */
async function offeredTo(state: 'pending' | 'converted') {
  const alice = await makeSide('alice', { protocol: 'http', callAnswer: () => ({ ok: true, state }) });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.state], [true, state]);
  return { alice, key: String(alice.calls[0]!.arguments.key) };
}
const rowOf = (side: Side, name: string) => side.net.contactsView().find((contact) => contact.name === name);

test('FR-MSG-008 AC-10 (FND-004): while the receiver has not approved the offer, the sender\'s contact row waits for the other side to accept', async () => {
  const { alice } = await offeredTo('pending');
  assert.deepEqual(rowOf(alice, 'bob'), { name: 'bob', state: 'requested', awaitingAcceptance: true });
  const converted = await offeredTo('converted');
  assert.equal(rowOf(converted.alice, 'bob')?.awaitingAcceptance, undefined, 'a receiver that consented already converted its link');
  assert.equal(rowOf(converted.alice, 'bob')?.state, 'connected');
});

test('FR-MSG-008 AC-10 (FND-004): the wait ends when the receiver connects with the offered contact key; a hello with its room key does not end it', async () => {
  const { alice } = await offeredTo('pending');
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: false });
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, true);
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: true });
  assert.deepEqual(rowOf(alice, 'bob'), { name: 'bob', state: 'connected' });
});

test('FR-MSG-008 AC-10 (FND-004): when the receiver declines, the sender revokes the contact key it issued for that node', async () => {
  const { alice, key } = await offeredTo('pending');
  const answer = await alice.net.receiveContactOfferAnswer('bob', { state: 'declined' });
  assert.equal(answer.ok, true);
  assert.equal(alice.keys.authenticate(key, 'bob'), null, 'no dangling key');
  assert.deepEqual(alice.keys.contactNodes(), []);
  assert.equal(rowOf(alice, 'bob'), undefined);
  assert.equal(alice.net.isContact('bob'), false);
});

test('FR-MSG-008 AC-10 (FND-004): a decline is taken only from the receiver\'s messenger-key connection and only while its offer waits', async () => {
  const fixedKey = await offeredTo('pending');
  fixedKey.alice.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  assert.deepEqual([(await fixedKey.alice.net.receiveContactOfferAnswer('bob', { state: 'declined' })).code], ['INVALID_REQUEST']);
  assert.equal(fixedKey.alice.keys.authenticate(fixedKey.key, 'bob')?.kind, 'contact', 'a fixed MCP key may claim any name');

  const accepted = await offeredTo('pending');
  accepted.alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: true });
  assert.equal((await accepted.alice.net.receiveContactOfferAnswer('bob', { state: 'declined' })).code, 'INVALID_REQUEST');
  assert.equal(accepted.alice.keys.authenticate(accepted.key, 'bob')?.kind, 'contact', 'an accepted contact is removed only by removing it');

  const other = await offeredTo('pending');
  assert.equal((await other.alice.net.receiveContactOfferAnswer('bob', { state: 'accepted' })).code, 'INVALID_REQUEST');
  assert.equal((await other.alice.net.receiveContactOfferAnswer('carol', { state: 'declined' })).code, 'INVALID_REQUEST');
  assert.equal(rowOf(other.alice, 'bob')?.awaitingAcceptance, true);
});

test('FR-MSG-008 AC-10 (FND-004): removing a contact whose offer waits ends the wait', async () => {
  const { alice } = await offeredTo('pending');
  assert.equal((await alice.net.removeContact('bob')).ok, true);
  alice.keys.issueContactKey('bob');
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, undefined);
});

test('FR-MSG-008 AC-10 (FND-004): declining a waiting offer tells its sender over my link to it', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')] }), 'alice');
  assert.equal((await bob.net.receiveContactOffer('alice', offer('alice'))).state, 'pending');
  const [request] = bob.net.requestsView();
  assert.equal((await bob.net.declineRequest(request!.id)).ok, true);
  assert.deepEqual(bob.calls, [{ peer: 'alice', tool: MESSENGER_CONTACT_OFFER_ANSWER_TOOL, arguments: { state: 'declined' } }]);
  assert.deepEqual(bob.net.requestsView(), []);
  assert.equal(bob.settings().links[0]!.accessKey, 'key-1');

  const plain = await makeSide('bob');
  const made = await postRequest(plain, 'alice', 'secret-1234');
  await plain.net.declineRequest(String((made.body as Rec).id));
  assert.deepEqual(plain.calls, [], 'an address request is answered by its poll, not a peer call');
});

test('FR-MSG-008 AC-10 (FND-004, FND-402): an offer the receiver never answers (it expired there, or the decline was lost) is taken back when the receiver\'s card expires, with its key', async () => {
  assert.equal(SENT_OFFER_TAKE_BACK_MS, CONTACT_REQUEST_TTL_MS, 'one lifetime on both sides');
  const { alice, key } = await offeredTo('pending');
  alice.clock.t += SENT_OFFER_TAKE_BACK_MS - 1;
  await alice.net.tick();
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, true, 'the receiver may still connect with the key');
  alice.clock.t += 2;
  await alice.net.tick();
  assert.equal(alice.keys.authenticate(key, 'bob'), null, 'no dangling key');
  assert.equal(rowOf(alice, 'bob'), undefined);
});

test('FR-MSG-008 AC-10 (FND-402): once the receiver\'s card has expired, my pending offered key is gone too, so bob\'s code paste and address request work', async () => {
  const { alice, key } = await offeredTo('pending');
  alice.clock.t += CONTACT_REQUEST_TTL_MS + 1;
  await alice.net.tick();
  assert.equal(alice.keys.authenticate(key, 'bob'), null, 'the offered key is taken back at the card lifetime');
  assert.equal((await postRequest(alice, 'bob', 's'.repeat(32))).status, 200);
});

// ---- FR-MSG-008 AC-10 (review FND-202, decision D-008): the offered key stays provisional until the receiver consents ----

test('FR-MSG-008 AC-10 (FND-202): while the offer waits the receiver is not a contact yet; its room key keeps reaching only its rooms', async () => {
  const alice = await makeSide('alice', { protocol: 'http', callAnswer: () => ({ ok: true, state: 'pending' }) });
  const ticket = alice.keys.issueRoomTicket({ roomId: 'r1', invitee: 'bob' });
  alice.keys.authenticate(ticket.token, 'bob');
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: false });
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.ok, result.state], [true, 'pending']);
  assert.equal(rowOf(alice, 'bob')?.awaitingAcceptance, true);
  assert.equal(alice.net.isContact('bob'), false, 'room tickets, the members list and room links still treat bob as a room guest');
  assert.deepEqual(alice.keys.allowedRooms('bob'), ['r1']);
});

test('FR-MSG-008 AC-10 (FND-202): the receiver becomes a contact when it connects with the offered key', async () => {
  const { alice, key } = await offeredTo('pending');
  assert.equal(alice.net.isContact('bob'), false);
  assert.equal(alice.keys.authenticate(key, 'bob')?.kind, 'contact');
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: true });
  assert.equal(alice.net.isContact('bob'), true);
  assert.equal(alice.keys.allowedRooms('bob'), 'all');
});

test('FR-MSG-008 AC-10 (FND-202): a room bob was invited to during the wait keeps its ticket and stays reachable after a decline', async () => {
  const { alice, key } = await offeredTo('pending');
  const invited = alice.keys.issueRoomTicket({ roomId: 'r2', invitee: 'bob' });
  assert.equal(alice.keys.authenticate(invited.token, 'bob')?.kind, 'room', 'the ticket of a room invited during the wait works');
  assert.equal((await alice.net.receiveContactOfferAnswer('bob', { state: 'declined' })).ok, true);
  assert.equal(alice.keys.authenticate(key, 'bob'), null, 'no contact key remains');
  assert.deepEqual(alice.keys.contactNodes(), []);
  assert.deepEqual(alice.keys.allowedRooms('bob'), ['r2']);
});

test('FR-MSG-008 AC-10 (FND-205): declining an offer answers at once while the sender has not answered the peer call, and the answer is still sent', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [CONTACT_LINK('alice')], callAnswer: () => new Promise<Rec>(() => {}) }), 'alice');
  assert.equal((await bob.net.receiveContactOffer('alice', offer('alice'))).state, 'pending');
  const [request] = bob.net.requestsView();
  const outcome = await Promise.race([
    bob.net.declineRequest(request!.id),
    new Promise<string>((resolve) => { setTimeout(() => resolve('still waiting after 200 ms'), 200); }),
  ]);
  assert.deepEqual(outcome, { ok: true });
  assert.deepEqual(bob.calls, [{ peer: 'alice', tool: MESSENGER_CONTACT_OFFER_ANSWER_TOOL, arguments: { state: 'declined' } }]);
  assert.deepEqual(bob.net.requestsView(), []);
});

// ---- FR-MSG-008 AC-4, AC-10 (review FND-301, FND-311): a pasted connection code while my offer to that node waits ----

/** alice offers bob a contact key over bob's room link to her; bob has not consented, so the offer waits as a card. */
async function offerWaitingAtBob() {
  let bob: Side | undefined;
  const alice = await makeSide('alice', {
    protocol: 'http',
    callAnswer: async (call) => (call.tool === MESSENGER_CONTACT_OFFER_TOOL ? { ...(await bob!.net.receiveContactOffer('alice', call.arguments)) } : { ok: true }),
  });
  bob = await makeSide('bob');
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['ws://192.168.0.5:3334/mcp/peer'], fp: '', token: 'ticket-1' });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  assert.equal((await alice.net.addParticipantContact('bob')).state, 'pending');
  assert.equal(bob.net.requestsView().length, 1, 'the offer waits as a card');
  return { alice, bob, offered: String(alice.calls[0]!.arguments.key) };
}

test('FR-MSG-008 AC-4, AC-10 (FND-301, FND-311): with my offer waiting at bob, bob pasting my connection code accepts that offer, so his link carries the offered key and ends connected', async () => {
  const { alice, bob, offered } = await offerWaitingAtBob();
  assert.equal((await bob.net.redeemCode(alice.net.connectionCode().code)).ok, true);
  const [link, ...rest] = bob.settings().links;
  assert.deepEqual([link!.name, link!.kind, rest.length], ['alice', 'contact', 0], 'the room link was converted');
  assert.equal(link!.accessKey, offered, 'the offer was accepted instead of opening a new pairing');
  assert.deepEqual(bob.net.requestsView(), [], 'no offer card is left');
  assert.equal(alice.keys.authenticate(link!.accessKey, 'bob')?.kind, 'contact', 'my server accepts the link');
  // The hello alice's server notes for that connection (index.ts derives contactKey from the key bound to bob).
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: alice.keys.bound(link!.accessKey)?.kind === 'contact' });
  assert.deepEqual(rowOf(alice, 'bob'), { name: 'bob', state: 'connected' }, 'bob no longer awaits acceptance');
});

test('FR-MSG-008 AC-10 (FND-311): after bob pastes my code, adding me from the room participant list keeps his working link', async () => {
  const { alice, bob } = await offerWaitingAtBob();
  await bob.net.redeemCode(alice.net.connectionCode().code);
  const before = bob.settings().links[0]!.accessKey;
  await bob.net.addParticipantContact('alice');
  assert.equal(bob.settings().links[0]!.accessKey, before);
  assert.notEqual(alice.keys.authenticate(bob.settings().links[0]!.accessKey, 'bob'), null, 'the link still authenticates');
});
