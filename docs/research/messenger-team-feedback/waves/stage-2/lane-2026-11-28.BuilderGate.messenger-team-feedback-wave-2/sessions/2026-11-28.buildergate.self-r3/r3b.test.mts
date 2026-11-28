import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMessengerKeys } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/keys.ts';
import { createMessengerKeys as baseKeys } from './keys.base.mts';
import { createMessengerNet, decodeMessengerCode, SENT_OFFER_TAKE_BACK_MS } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/contacts.ts';
import { DEFAULT_PEER_LINK_SETTINGS, validatePeerLinkSettings } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/peer/peerLinkSettings.ts';

async function side(name: string, clock = { t: 0 }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'r3b-'));
  let current: any = { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: name, links: [] };
  const peers: any[] = []; const calls: any[] = []; let n = 0;
  const keys = createMessengerKeys({ path: path.join(dir, 'keys.json'), now: () => clock.t, random: () => `${name}-key-${++n}` });
  const net = createMessengerNet({
    keys,
    peers: { nodeName: () => current.nodeName, list: () => peers, dropPeer: () => {}, call: async (i: any) => { calls.push(i); return { ok: true, state: 'pending' }; } },
    peerSettings: { get: () => current, update: async (p: any) => { const c = validatePeerLinkSettings(p, current); if (!c.ok) return { ok: false }; current = c.settings; return { ok: true }; } },
    lan: { status: () => ({ receiving: true, port: 3334, protocol: 'http', allowList: ['10.0.0.0/8'] }), set: async () => ({ ok: true }) },
    certificateFingerprint: () => '', lanAddresses: () => ['10.0.0.5'],
    http: async () => ({ status: 0, body: {}, fingerprint: '' }),
    dataPath: path.join(dir, 'contacts.json'), now: () => clock.t,
  } as any);
  return { net, keys, peers, calls, clock, settings: () => current };
}
async function offered(clock = { t: 0 }) {
  const alice = await side('alice', clock);
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: false });
  const r = await alice.net.addParticipantContact('bob');
  assert.equal(r.state, 'pending');
  return { alice, offeredKey: String(alice.calls[0].arguments.key) };
}

test('S1 baseline 609cf98a: an open code used under a name holding a pending offered key is refused (H1)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'r3b-'));
  const k = baseKeys({ path: path.join(dir, 'k.json'), now: () => 0 });
  k.issueContactKey('bob', { pending: true });
  assert.equal(k.authenticate(k.issuePairingToken().token, 'bob'), null);
});

test('S2 current: whoever holds ANY open code of alice (e.g. one handed to carol) can claim the name bob while alice\'s offer to bob waits; bob\'s offered key dies and alice sees bob as an accepted, connected contact', async () => {
  const { alice, offeredKey } = await offered();
  const carolsCode = alice.net.connectionCode().code; // alice handed this to carol
  const token = String(decodeMessengerCode(carolsCode).payload.token);
  const auth = alice.keys.authenticate(token, 'bob'); // carol's server says hello as "bob"
  assert.equal(auth?.kind, 'contact');
  assert.equal(alice.keys.allowedRooms('bob'), 'all');
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: true });
  assert.deepEqual(alice.net.contactsView().find((c: any) => c.name === 'bob'), { name: 'bob', state: 'connected' });
  assert.equal(alice.keys.authenticate(offeredKey, 'bob'), null, 'real bob accepting the offer now fails');
});

test('S3 current: bob pastes the code but its hello is not admitted (e.g. PEER_NAME_IN_USE after authenticate), so the wait does not end; when the take-back timer fires, alice revokes the ACTIVE key bob got from the pasted code', async () => {
  const clock = { t: 0 };
  const { alice } = await offered(clock);
  const token = String(decodeMessengerCode(alice.net.connectionCode().code).payload.token);
  assert.equal(alice.keys.authenticate(token, 'bob')?.kind, 'contact');
  clock.t += SENT_OFFER_TAKE_BACK_MS + 1;
  await alice.net.tick();
  assert.equal(alice.keys.authenticate(token, 'bob')?.kind, 'contact', 'the pasted-code key (AC-4, no acceptance needed) should survive the offer take-back');
});

test('S4 current: bob pastes alice\'s code while alice\'s offer card still waits on his side; the card stays, and accepting it (or adding alice from the room) swaps his working pasted-code link for the offered key alice already replaced', async () => {
  const { alice } = await offered();
  const offerArgs = alice.calls[0].arguments;
  const bob = await side('bob');
  bob.peers.push({ name: 'alice', direction: 'outbound', state: 'connected', queued: 0 });
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['ws://10.0.0.5:3334/mcp/peer'], fp: '', token: 'ticket' });
  assert.equal((await bob.net.receiveContactOffer('alice', offerArgs)).state, 'pending');
  assert.equal((await bob.net.redeemCode(alice.net.connectionCode().code)).ok, true);
  const pasted = bob.settings().links[0];
  assert.equal(alice.keys.authenticate(pasted.accessKey, 'bob')?.kind, 'contact', 'pasted link works');
  const cards = bob.net.requestsView();
  console.log('cards after paste:', JSON.stringify(cards));
  if (cards.length > 0) await bob.net.acceptRequest(cards[0].id);
  const after = bob.settings().links[0];
  assert.notEqual(alice.keys.authenticate(after.accessKey, 'bob'), null, 'after accepting the leftover card bob\'s only link to alice must still authenticate');
});
