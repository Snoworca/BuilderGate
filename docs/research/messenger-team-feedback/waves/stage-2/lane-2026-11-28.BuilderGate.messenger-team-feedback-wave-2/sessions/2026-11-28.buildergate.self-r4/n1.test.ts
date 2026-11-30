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
  SENT_OFFER_TAKE_BACK_MS,
  createMessengerNet,
  decodeMessengerCode,
  MESSENGER_CONTACT_OFFER_ANSWER_TOOL,
  MESSENGER_CONTACT_OFFER_TOOL,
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
async function postRequest(side: Side, fromNode: string, secret: string, remoteAddress = '10.0.0.1') {
  return side.net.handleContactRequest({ method: 'POST', path: '/mcp/contact-request', query: {}, body: { fromNode, secret }, remoteAddress });
}

async function poll(side: Side, id: string, secret: string) {
  return side.net.handleContactRequest({ method: 'GET', path: `/mcp/contact-request/${id}`, query: { secret }, body: undefined, remoteAddress: '' });
}

const rowOf = (side: Side, name: string) => side.net.contactsView().find((c) => c.name === name);

// An offer that never left (the link manager answers PEER_DISCONNECTED when the peer has no connection, before sending).
async function lostOffer() {
  let delivered = 0;
  let bob: Side | undefined;
  let first = true;
  const alice = await makeSide('alice', { protocol: 'http',
    callAnswer: async (call) => {
      if (call.tool !== MESSENGER_CONTACT_OFFER_TOOL) return { ok: true };
      if (first) { first = false; return { ok: false, code: 'PEER_DISCONNECTED' }; }
      delivered++;
      return bob!.net.receiveContactOffer('alice', call.arguments);
    } });
  bob = await makeSide('bob');
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['ws://192.168.0.5:3334/mcp/peer'], fp: '', token: 'ticket-1' });
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  const firstResult = await alice.net.addParticipantContact('bob');
  return { alice, bob, firstResult, delivered: () => delivered };
}

test('N1-a: after an offer that never reached bob (PEER_DISCONNECTED), adding bob again sends the offer', async () => {
  const { alice, bob, firstResult, delivered } = await lostOffer();
  console.log('first', JSON.stringify(firstResult), 'row', JSON.stringify(alice.net.contactsView().find((c) => c.name === 'bob')));
  assert.equal(bob.net.requestsView().length, 0, 'bob never got the offer');
  const second = await alice.net.addParticipantContact('bob');
  console.log('second', JSON.stringify(second), 'calls', alice.calls.length);
  assert.equal(delivered(), 1, 'the retry reaches bob');
});

test('N1-b: after an offer that never reached bob, bob pasting alice\'s connection code connects', async () => {
  const { alice, bob } = await lostOffer();
  const redeemed = await bob.net.redeemCode(String(alice.net.connectionCode().code));
  console.log('redeem', JSON.stringify(redeemed));
  const link = bob.settings().links.find((l) => l.name === 'alice')!;
  assert.notEqual(alice.keys.authenticate(link.accessKey, 'bob'), null, 'alice accepts the key bob dials with');
});

test('N1-c: after an offer that never reached bob, bob\'s address request to alice is received', async () => {
  const { alice } = await lostOffer();
  const answer = await postRequest(alice, 'bob', 's'.repeat(32));
  console.log('request', JSON.stringify(answer));
  assert.equal(answer.status, 200);
});
