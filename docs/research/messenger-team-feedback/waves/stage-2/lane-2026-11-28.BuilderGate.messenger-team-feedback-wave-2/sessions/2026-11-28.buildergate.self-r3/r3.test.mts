import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createMessengerKeys } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/keys.ts';
import { createMessengerNet, decodeMessengerCode } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/contacts.ts';
import { DEFAULT_PEER_LINK_SETTINGS, validatePeerLinkSettings } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/peer/peerLinkSettings.ts';

async function side(name: string, answer: (c: any) => any = () => ({ ok: true, state: 'pending' })) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'r3-'));
  let current: any = { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: name, links: [] };
  const peers: any[] = [];
  const calls: any[] = [];
  let n = 0;
  const keys = createMessengerKeys({ path: path.join(dir, 'keys.json'), now: () => 0, random: () => `${name}-key-${++n}` });
  const net = createMessengerNet({
    keys,
    peers: { nodeName: () => current.nodeName, list: () => peers, dropPeer: () => {}, call: async (input: any) => { calls.push(input); return answer(input); } },
    peerSettings: { get: () => current, update: async (patch: any) => { const c = validatePeerLinkSettings(patch, current); if (!c.ok) return { ok: false }; current = c.settings; return { ok: true }; } },
    lan: { status: () => ({ receiving: true, port: 3334, protocol: 'http', allowList: ['10.0.0.0/8'] }), set: async () => ({ ok: true }) },
    certificateFingerprint: () => '',
    lanAddresses: () => ['10.0.0.5'],
    http: async () => ({ status: 0, body: {}, fingerprint: '' }),
    dataPath: path.join(dir, 'contacts.json'),
    now: () => 0,
  } as any);
  return { net, keys, peers, calls, settings: () => current };
}

test('R3-A (FR-MSG-008 AC-4 vs AC-10): a receiver whose offer from me still waits can pair with my connection code', async () => {
  const alice = await side('alice');
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: false });
  const offered = await alice.net.addParticipantContact('bob');
  assert.equal(offered.state, 'pending');
  const code = alice.net.connectionCode();
  const token = String(decodeMessengerCode(code.code).payload.token);
  // bob pasted alice's code (AC-4: connects without the other side accepting) and dials alice with the token
  assert.equal(alice.keys.authenticate(token, 'bob')?.kind, 'contact', 'the pasted code should connect bob');
});

test('R3-B (FR-MSG-008 AC-10): a participant connected inbound over an authenticated MCP remote link gets the offer, so the receiver can show the MCP guidance', async () => {
  const alice = await side('alice');
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'mcp', messengerKey: false });
  const result = await alice.net.addParticipantContact('bob');
  assert.deepEqual([result.via, alice.calls.length], ['peer', 1]);
});

test('R3-C (FR-MSG-008 AC-4, AC-10): with my offer waiting, bob pasting my code swaps his working room link for a link my server refuses', async () => {
  const alice = await side('alice');
  alice.peers.push({ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 });
  alice.net.notePeerHello('bob', { listener: 'lan', messengerKey: true, contactKey: false });
  await alice.net.addParticipantContact('bob');
  const code = alice.net.connectionCode().code;
  const bob = await side('bob');
  // bob joined alice's room: his room link to alice, same server as the code
  await bob.net.ensureRoomLink({ hostNode: 'alice', urls: ['ws://10.0.0.5:3334/mcp/peer'], fp: '', token: 'ticket' });
  const before = bob.settings().links.map((l: any) => [l.name, l.kind]);
  const redeemed = await bob.net.redeemCode(code);
  assert.equal(redeemed.ok, true);
  assert.deepEqual([before, bob.settings().links.map((l: any) => [l.name, l.kind])], [[['alice', 'room']], [['alice', 'contact']]], 'the room link was replaced');
  const token = String(decodeMessengerCode(code).payload.token);
  const auth = alice.keys.authenticate(token, 'bob');
  assert.notEqual(auth, null, `bob's only link to alice now carries a token alice refuses `);
});
