// FR-MSG-008, FR-MSG-009 (room links), FR-MSG-014 (contract §1, §7, §9): contacts, connection
// codes, the add-by-address request flow, room links and the LAN toggle, over in-memory fakes.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMessengerKeys, CONTACT_SCOPES } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/keys.js';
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
} from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/contacts.js';
import { DEFAULT_PEER_LINK_SETTINGS, validatePeerLinkSettings, type PeerLinkSettings } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/peer/peerLinkSettings.js';
import type { PeerStatus } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/peer/peerLinkManager.js';
import { createLanReceiver, type LanProtocol } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/lanListener.js';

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
    });
    return { ...answer, fingerprint: protocol === 'https' ? fp.value : '' };
  };
}

const ROOM_LINK = (name: string) => ({ name, url: 'ws://10.0.0.7:3334/mcp/peer', accessKey: 'ticket-1', enabled: true, kind: 'room' as const });
const peerRequest = (from: string) => ({ name: from, urls: ['ws://192.168.0.5:3334/mcp/peer'], fp: '' });
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const settleMany = async (turns = 10) => { for (let i = 0; i < turns; i += 1) await settle(); };

// FND-901: AC-10 amended -- the key is requested only after the receiver accepts. A consented sender removed before the
// background accept starts (the removal is queued on the chain right after the request step) must not be asked for a key.
test('FND-901: removing a consented sender before its background accept starts sends no key request', async () => {
  const bob = await makeSide('bob', {
    links: [ROOM_LINK('alice')],
    callAnswer: (call) => (call.tool === MESSENGER_CONTACT_KEY_TOOL ? { ok: true, key: 'contact-key-from-alice' } : { ok: true }),
  });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  await bob.net.addParticipantContact('alice'); // consent
  const answer = await bob.net.receiveContactRequest('alice', peerRequest('alice'));
  assert.equal(answer.state, 'accepted');
  // The user removes alice at once: this runs on the chain before the background accept's setImmediate turn.
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  await bob.net.whenIdle();
  await settleMany();
  const keyCalls = bob.calls.filter((call) => call.tool === MESSENGER_CONTACT_KEY_TOOL).length;
  assert.equal(keyCalls, 0, 'a key was requested from alice after bob had removed her (the accept was already cancelled)');
});

// FND-902: a consented background accept ends only its own request; an older card from the same sender stays after the
// node became my contact.
test('FND-902: an older contact request card from the same sender is left behind after a consented background accept succeeds', async () => {
  const bob = await makeSide('bob', {
    links: [ROOM_LINK('alice')],
    callAnswer: (call) => (call.tool === MESSENGER_CONTACT_KEY_TOOL ? { ok: true, key: 'contact-key-from-alice' } : { ok: true }),
  });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  // 1) alice's first contact request waits as a card (no consent yet).
  assert.equal((await bob.net.receiveContactRequest('alice', peerRequest('alice'))).state, 'pending');
  // 2) bob approves an address request from alice: that is consent to alice (decide -> giveConsent).
  const posted = await bob.net.handleContactRequest({ method: 'POST', path: '/mcp/contact-request', query: {}, body: { fromNode: 'alice', secret: 'x'.repeat(32) }, remoteAddress: '192.168.0.9' });
  if (posted.status !== 200) {
    // path differs: find it
    throw new Error('address request path: ' + JSON.stringify(posted));
  }
  const id = String((posted.body as Rec).id);
  assert.deepEqual(await bob.net.acceptRequest(id), { ok: true });
  // 3) alice (whose own request ended on her side, e.g. she removed and re-added bob) sends a new contact request.
  assert.equal((await bob.net.receiveContactRequest('alice', peerRequest('alice'))).state, 'accepted');
  await bob.net.whenIdle();
  await settleMany();
  assert.deepEqual(bob.settings().links.map((l) => [l.name, l.kind]), [['alice', 'contact']], 'alice is now a contact');
  const offers = bob.net.requestsView().filter((r) => r.kind === 'offer');
  assert.deepEqual(offers, [], 'a stale contact request card from alice is still shown after she became a contact');
});

// FND-902 consequence (P4): declining that stale card sends a decline, and the sender revokes the key the receiver has
// just saved on its contact link, while the receiver's new connection with that key is not up yet.
test('FND-902b: declining the stale card makes the sender revoke the key the receiver just saved', async () => {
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
  // alice asks; bob has no consent, so a card waits.
  await alice.net.addParticipantContact('bob');
  assert.equal(bob.net.requestsView().length, 1);
  // alice removes bob (her request ends; bob is not told), bob consents via an address request from alice.
  await alice.net.removeContact('bob');
  const posted = await bob.net.handleContactRequest({ method: 'POST', path: '/mcp/contact-request', query: {}, body: { fromNode: 'alice', secret: 'x'.repeat(32) }, remoteAddress: '192.168.0.9' });
  assert.deepEqual(await bob.net.acceptRequest(String((posted.body as Rec).id)), { ok: true });
  // alice adds bob again; bob accepts in the background with the issued key.
  await alice.net.addParticipantContact('bob');
  await bob.net.whenIdle();
  await settleMany();
  const saved = bob.settings().links.find((l) => l.name === 'alice');
  assert.equal(saved?.kind, 'contact');
  assert.equal(alice.keys.authenticate(String(saved?.accessKey), 'bob')?.kind, 'contact', 'the saved key works before the decline');
  // bob declines the stale card that is still shown.
  const [stale] = bob.net.requestsView().filter((r) => r.kind === 'offer');
  assert.ok(stale, 'stale card present');
  assert.deepEqual(await bob.net.declineRequest(stale!.id), { ok: true });
  await settleMany();
  assert.deepEqual(alice.keys.contactNodes(), ['bob'], 'alice revoked the contact key bob just saved on his contact link');
});
