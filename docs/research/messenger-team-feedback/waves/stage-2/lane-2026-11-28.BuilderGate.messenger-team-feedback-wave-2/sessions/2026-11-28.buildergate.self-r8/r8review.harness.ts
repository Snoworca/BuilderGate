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

test('PROBE T1 (P3): after the sender withdraws its request, the receiver card stays and every accept answers INVALID_REQUEST', async () => {
  const { alice, bob } = await pairOverRoomLink();
  await alice.net.addParticipantContact('bob');
  assert.equal((await alice.net.removeContact('bob')).ok, true, 'alice withdraws (removes the waiting row)');
  const [card] = bob.net.requestsView();
  const first = await bob.net.acceptRequest(card!.id);
  const second = await bob.net.acceptRequest(card!.id);
  // Intended: the card ends (or the answer names a withdrawn request) instead of an un-acceptable card answering an input error.
  assert.deepEqual(bob.net.requestsView(), [], `card should not stay un-acceptable; accept answered ${JSON.stringify(first)} then ${JSON.stringify(second)}`);
});

test('PROBE T19 (P8/P2): accepting a request holds the shared link chain for the whole key call, so an unrelated removal waits', async () => {
  let release: (() => void) | undefined;
  const bob = await makeSide('bob', {
    links: [CONTACT_LINK('carol'), ROOM_LINK('alice')],
    callAnswer: (call) => (call.tool === MESSENGER_CONTACT_KEY_TOOL
      ? new Promise<Rec>((resolve) => { release = () => resolve({ ok: false, code: 'PEER_CALL_TIMEOUT' }); })
      : { ok: true }),
  });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  await bob.net.receiveContactRequest('alice', { ...peerRequest('alice') });
  const [card] = bob.net.requestsView();
  void bob.net.acceptRequest(card!.id);
  let removed = false;
  const removal = bob.net.removeContact('carol').then(() => { removed = true; });
  for (let i = 0; i < 20; i += 1) await settle();
  const removedWhileKeyCallOut = removed;
  release?.();
  await removal;
  assert.equal(removedWhileKeyCallOut, true, 'removing an unrelated contact waited for the peer call (up to PEER_CALL_TIMEOUT_MS = 30 s)');
});

test('PROBE T2 (P6): accepting a card whose link is gone and whose sender sent no address answers LAN_OFF (this PC switch wording)', async () => {
  const bob = await linkedTo(makeSide('bob', { links: [ROOM_LINK('alice')] }), 'alice');
  await bob.net.receiveContactRequest('alice', { name: 'alice', urls: [], fp: '' });
  await bob.settings(); // keep
  bob.lanState.receiving = true;
  // the room link goes (e.g. the room ended) before the user accepts
  const current = bob.settings();
  (current as { links: unknown[] }).links = [];
  const [card] = bob.net.requestsView();
  const answer = await bob.net.acceptRequest(card!.id);
  assert.notEqual(answer.code, 'LAN_OFF', `answered ${JSON.stringify(answer)} while bob's own receiving is on`);
});
