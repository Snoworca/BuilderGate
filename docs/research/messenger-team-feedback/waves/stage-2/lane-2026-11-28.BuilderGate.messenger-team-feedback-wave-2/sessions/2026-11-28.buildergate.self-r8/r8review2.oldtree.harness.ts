// FR-MSG-008, FR-MSG-009 (room links), FR-MSG-014 (contract §1, §7, §9): contacts, connection
// codes, the add-by-address request flow, room links and the LAN toggle, over in-memory fakes.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMessengerKeys, CONTACT_SCOPES } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/.kiwi/sessions/2026-11-28.buildergate.self-r8/oldtree/server/src/services/messenger/keys.js';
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
} from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/.kiwi/sessions/2026-11-28.buildergate.self-r8/oldtree/server/src/services/messenger/contacts.js';
import { DEFAULT_PEER_LINK_SETTINGS, validatePeerLinkSettings, type PeerLinkSettings } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/.kiwi/sessions/2026-11-28.buildergate.self-r8/oldtree/server/src/services/peer/peerLinkSettings.js';
import type { PeerStatus } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/.kiwi/sessions/2026-11-28.buildergate.self-r8/oldtree/server/src/services/peer/peerLinkManager.js';
import { createLanReceiver, type LanProtocol } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/.kiwi/sessions/2026-11-28.buildergate.self-r8/oldtree/server/src/services/messenger/lanListener.js';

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
        if ((globalThis as Record<string, unknown>).__failUpdate) throw new Error('EIO: settings write failed');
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
async function pairOverRoomLink() {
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
  return { alice, bob };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const linkNames = (side: Side) => side.settings().links.map((link) => link.name);
const ROOM_LINK = (name: string) => ({ name, url: 'ws://10.0.0.7:3334/mcp/peer', accessKey: 'ticket-1', enabled: true, kind: 'room' as const });
const CONTACT_LINK = (name: string) => ({ name, url: 'ws://10.0.0.7:3334/mcp/peer', accessKey: 'key-1', enabled: true, kind: 'contact' as const });
const MCP_LINK = (name: string) => ({ name, url: 'ws://10.0.0.7:3333/mcp/peer', accessKey: 'fixed-key', enabled: true });

// ---------------- review r8 probes ----------------

// ---------------- review r8 round-2 probes ----------------

/** bob holds alice's card; the key call to alice waits until `release(answer)`. */
async function bobWithSlowKey() {
  const pending: Array<(answer: Rec) => void> = [];
  let keyCalls = 0;
  const bob = await makeSide('bob', {
    links: [ROOM_LINK('alice')],
    callAnswer: (call) => (call.tool === MESSENGER_CONTACT_KEY_TOOL
      ? (keyCalls += 1, new Promise<Rec>((resolve) => { pending.push(resolve); }))
      : { ok: true }),
  });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  await bob.net.receiveContactRequest('alice', { ...peerRequest('alice') });
  return { bob, release: (answer: Rec) => { for (const resolve of pending.splice(0)) resolve(answer); }, keyCalls: () => keyCalls };
}

test('PROBE R2-A: removing alice while the accept key call is out is undone when the key arrives (contact link + consent come back)', async () => {
  const { bob, release } = await bobWithSlowKey();
  const [card] = bob.net.requestsView();
  const accepting = bob.net.acceptRequest(card!.id);
  for (let i = 0; i < 5; i += 1) await settle();
  // The user gives up and removes alice (the row / card) while the key call is still out.
  assert.deepEqual(await bob.net.removeContact('alice'), { ok: true });
  assert.deepEqual(bob.net.requestsView(), [], 'the card is gone after the removal');
  release({ ok: true, key: 'contact-key-from-alice' });
  const result = await accepting;
  await bob.net.whenIdle();
  // Intended: the later removal wins (as when accept held the chain: the removal ran after the save and removed it).
  assert.deepEqual(bob.settings().links.filter((link) => link.kind === 'contact').map((link) => link.name), [],
    `the removed contact came back: accept answered ${JSON.stringify(result)}, links ${JSON.stringify(bob.settings().links.map((l) => [l.name, l.kind]))}`);
});

test('PROBE R2-B: declining the card while the accept key call is out still makes alice a contact', async () => {
  const { bob, release } = await bobWithSlowKey();
  const [card] = bob.net.requestsView();
  const accepting = bob.net.acceptRequest(card!.id);
  for (let i = 0; i < 5; i += 1) await settle();
  assert.deepEqual(await bob.net.declineRequest(card!.id), { ok: true });
  release({ ok: true, key: 'contact-key-from-alice' });
  const result = await accepting;
  await bob.net.whenIdle();
  assert.deepEqual(bob.settings().links.filter((link) => link.kind === 'contact').map((link) => link.name), [],
    `declined card became a contact: accept answered ${JSON.stringify(result)}`);
});

test('PROBE R2-C: a consented auto-accept whose save throws leaves an unhandled rejection (was handled by serially before)', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const bob = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')], callAnswer: keyAnswer() }), 'alice');
    await bob.net.addParticipantContact('alice');
    // The settings store fails on write (disk error).
    const settings = (bob.net as unknown as Record<string, unknown>);
    void settings;
    const original = bob.settings;
    void original;
    (globalThis as Record<string, unknown>).__failUpdate = true;
    assert.equal((await bob.net.receiveContactRequest('alice', peerRequest('alice'))).state, 'accepted');
    for (let i = 0; i < 30; i += 1) await settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled.map(String), [], 'an unhandled rejection escaped the background accept');
  } finally {
    delete (globalThis as Record<string, unknown>).__failUpdate;
    process.off('unhandledRejection', onUnhandled);
  }
});

test('PROBE R2-D: two accepts of the same card both ask the sender for a key', async () => {
  const { bob, release, keyCalls } = await bobWithSlowKey();
  const [card] = bob.net.requestsView();
  const first = bob.net.acceptRequest(card!.id);
  const second = bob.net.acceptRequest(card!.id);
  for (let i = 0; i < 5; i += 1) await settle();
  const calls = keyCalls();
  release({ ok: true, key: 'k' });
  await Promise.all([first, second]);
  assert.equal(calls, 1, `key calls while one accept was out: ${calls}`);
});
