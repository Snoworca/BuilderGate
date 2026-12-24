// FR-MSG-001/002/004/005/009/010/011/012 (server parts): servers linked through a fake peer
// transport — invite → join → post → deliver, host offline → outbox → flush, hold, ticket, kick.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork, type FakeServer } from './testHarness.js';
import { callRoomPeerTool } from './roomPeerTools.js';
import { createFileRoomStore } from './roomStore.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** FR-MSG-026 AC-4: the view without the size and storage keys of wave 3, so any other key (a webhook address) still fails. */
const shown = (view: unknown) => {
  const { storage: _storage, maxFileBytes: _max, storageLimitBytes: _limit, ...rest } = view as Rec;
  return rest;
};
const SIZES = { maxFileBytes: 26_214_400, storageLimitBytes: 1_073_741_824, photoResize: true } as const;


type Rec = Record<string, unknown>;

async function trio() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }]);
  const carol = await net.add('carol', [{ sessionKey: 'c1', name: 'tester' }]);
  net.befriend('alice', 'bob');
  net.befriend('bob', 'carol');
  return { net, alice, bob, carol };
}

async function roomWithBob(net: FakeNetwork, alice: FakeServer, bob: FakeServer, bobSessions = ['b1', 'b2']) {
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: ['a1'], people: ['bob'] }) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  const invite = bob.svc.state().invites[0]!;
  const accepted = await bob.svc.acceptInvite(invite.id, { sessions: bobSessions, personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  return roomId;
}

function texts(server: FakeServer, sessionKey: string): string[] {
  return server.pastes.filter((p) => p.sessionKey === sessionKey).map((p) => p.text);
}

test('FR-MSG-001 AC-1, FR-MSG-010 AC-1/AC-3: create, invite a contact, join with sessions', async () => {
  const { net, alice, bob } = await trio();
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: ['a1'], people: ['bob'], message: '같이 봐요' }) as Rec;
  const room = created.room as Rec;
  assert.match(room.id as string, /^rm_[a-z2-7]{16}$/);
  assert.equal(room.hostNode, 'alice');
  assert.deepEqual(room.invitedPending, ['bob']);
  await net.idle();
  const invites = bob.svc.state().invites;
  assert.equal(invites.length, 1);
  assert.equal(invites[0]!.invitedBy, 'alice');
  assert.equal(invites[0]!.message, '같이 봐요');
  assert.deepEqual(invites[0]!.room.sessions, ['alice::worker']);
  assert.ok(bob.webhooks.some((w) => w.startsWith('[BuilderGate 메신저] 결제팀: alice')));
  assert.ok(texts(alice, 'a1')[0]!.startsWith('[BG-ROOM:결제팀 | 안내] 이 세션이 방에 들어왔습니다.'));

  const accepted = await bob.svc.acceptInvite(invites[0]!.id, { sessions: ['b1'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true);
  await net.idle();
  assert.equal(bob.svc.state().invites.length, 0);
  const onAlice = await alice.svc.getRoom(room.id as string, {}) as Rec;
  const aliceRoom = onAlice.room as Rec;
  assert.deepEqual((aliceRoom.people as Rec[]).map((p) => [p.node, p.state]), [['alice', 'joined'], ['bob', 'joined']]);
  assert.deepEqual((aliceRoom.sessions as Rec[]).map((s) => s.id), ['alice::a1', 'bob::b1']);
  const onBob = await bob.svc.getRoom(room.id as string, {}) as Rec;
  assert.deepEqual((onBob.messages as Rec[]).map((m) => (m.system as Rec | undefined)?.event), ['invited', 'joined']);
  assert.ok(texts(bob, 'b1')[0]!.startsWith('[BG-ROOM:결제팀 | 안내]'));
  assert.equal(texts(bob, 'b2').length, 0);
});

test('FR-MSG-004 AC-1/AC-5, FR-MSG-003 AC-2: a human message is pasted only on the server that owns the named session', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  alice.pastes.length = 0;
  bob.pastes.length = 0;
  const sent = await alice.svc.postFromUi(roomId, '배포 확인 @bob::api') as Rec;
  assert.equal(sent.ok, true);
  assert.equal(sent.status, 'sequenced');
  assert.equal(sent.seq, 3);
  await net.idle();
  assert.deepEqual(bob.pastes, [{ sessionKey: 'b1', text: '[BG-ROOM:결제팀 | alice → @api] 배포 확인 @bob::api', submit: true }]);
  assert.deepEqual(alice.pastes, []);
});

test('FR-MSG-007 AC-2, FR-MSG-004 AC-5: an agent answers with room.send @alice::worker — pasted only there', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  alice.pastes.length = 0;
  bob.pastes.length = 0;
  const sent = await bob.svc.postFromSession('b1', '결제팀', '끝났습니다 @alice::worker') as Rec;
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.status, 'sequenced');
  assert.equal(typeof sent.seq, 'number');
  await net.idle();
  assert.deepEqual(alice.pastes.map((p) => p.text), ['[BG-ROOM:결제팀 | bob::api → @worker] 끝났습니다 @alice::worker']);
  assert.deepEqual(bob.pastes, []);
  const log = (await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  assert.deepEqual(log.at(-1)!.from, { node: 'bob', sessionKey: 'b1', kind: 'agent' });
});

test('FR-MSG-011 AC-1..AC-4: host offline → local sessions get it now, the outbox waits, host back → sequenced once', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  alice.pastes.length = 0;
  bob.pastes.length = 0;
  net.online.delete('alice');
  const sent = await bob.svc.postFromSession('b1', roomId, '호스트 없이 보냄') as Rec;
  assert.equal(sent.status, 'waiting-host');
  assert.equal(sent.seq, null);
  // FR-MSG-024 AC-2: the answer carries the planned count; what was pasted here is the outbox's localReceipt.
  assert.deepEqual(sent.delivery, { pasted: 0, waiting: 2 });
  await net.idle();
  assert.deepEqual(texts(bob, 'b2'), ['[BG-ROOM:결제팀 | api] 호스트 없이 보냄']);
  const view = await bob.svc.getRoom(roomId, {}) as Rec;
  assert.deepEqual((view.outbox as Rec[])[0]!.localReceipt, { pasted: 1 });
  assert.equal((view.host as Rec).online, false);
  assert.equal(typeof (view.host as Rec).offlineSince, 'string');
  assert.equal((view.outbox as Rec[]).length, 1);
  assert.equal(bob.svc.state().rooms[0]!.hostOnline, false);

  await bob.svc.tick();
  net.online.add('alice');
  await bob.svc.tick();
  await bob.svc.tick();
  await net.idle();
  assert.deepEqual(texts(alice, 'a1'), ['[BG-ROOM:결제팀 | bob::api] 호스트 없이 보냄']);
  assert.deepEqual(texts(bob, 'b2'), ['[BG-ROOM:결제팀 | api] 호스트 없이 보냄']);
  const after = await bob.svc.getRoom(roomId, {}) as Rec;
  assert.deepEqual(after.outbox, []);
  assert.equal((after.host as Rec).online, true);
  const hostLog = ((await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).filter((m) => m.text === '호스트 없이 보냄');
  assert.equal(hostLog.length, 1);
});

test('FR-MSG-016 AC-1: 22 agent messages in a row are all pasted and none is held', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  alice.pastes.length = 0;
  const results: Rec[] = [];
  for (let i = 1; i <= 22; i += 1) {
    results.push(await bob.svc.postFromSession('b1', roomId, `step ${i}`) as Rec);
    await net.idle();
  }
  assert.deepEqual(results.map((r) => r.held), Array(22).fill(false));
  assert.equal(texts(alice, 'a1').length, 22);
  const log = (await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  assert.equal(log.at(-1)!.agentRun, 22);
  assert.equal(alice.svc.state().rooms[0]!.held, false);
  assert.equal(bob.svc.state().rooms[0]!.held, false);
});

test('FR-MSG-009 AC-1/AC-4, FR-MSG-001 AC-4: a non-contact invited by a member joins with a room ticket; the creator kicks', async () => {
  const { net, alice, bob, carol } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  const invited = await bob.svc.invite(roomId, { people: ['carol'] }) as Rec;
  assert.equal(invited.ok, true, JSON.stringify(invited));
  await net.idle();
  assert.deepEqual(alice.tickets, [{ roomId, invitee: 'carol' }]);
  const invite = carol.svc.state().invites[0]!;
  assert.equal(invite.invitedBy, 'bob');
  const accepted = await carol.svc.acceptInvite(invite.id, { sessions: ['c1'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  assert.deepEqual(carol.roomLinks.map((l) => l.hostNode), ['alice']);
  const hostLog = (await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  assert.ok(hostLog.some((m) => (m.system as Rec | undefined)?.event === 'invited' && (m.system as Rec).actor === 'bob' && (m.system as Rec).subject === 'carol'));
  assert.ok(texts(carol, 'c1')[0]!.startsWith('[BG-ROOM:결제팀 | 안내]'));

  await bob.svc.postFromUi(roomId, '@carol::tester 테스트 부탁');
  await net.idle();
  assert.deepEqual(texts(carol, 'c1').slice(1), ['[BG-ROOM:결제팀 | bob → @tester] @carol::tester 테스트 부탁']);

  assert.deepEqual(await bob.svc.removeMember(roomId, 'carol'), { ok: false, code: 'NOT_CREATOR' });
  const kicked = await alice.svc.removeMember(roomId, 'carol') as Rec;
  assert.equal(kicked.ok, true);
  await net.idle();
  assert.deepEqual(alice.revoked, [{ roomId, node: 'carol' }]);
  const people = (((await alice.svc.getRoom(roomId, {}) as Rec).room as Rec).people as Rec[]).map((p) => p.node);
  assert.deepEqual(people, ['alice', 'bob']);
  assert.equal(carol.svc.state().rooms.length, 0);
  assert.deepEqual(carol.dropped, ['alice']);
});

test('FR-MSG-009 AC-3: invitePolicy approve — the creator approves, then the invitee gets the invitation', async () => {
  const { net, alice, bob, carol } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  assert.deepEqual(await bob.svc.updateSettings(roomId, { invitePolicy: 'approve' }), { ok: false, code: 'NOT_CREATOR' });
  assert.equal((await alice.svc.updateSettings(roomId, { invitePolicy: 'approve' }) as Rec).ok, true);
  const invited = await bob.svc.invite(roomId, { people: ['carol'] }) as Rec;
  assert.equal(invited.ok, true);
  assert.deepEqual(invited.pending, ['carol']);
  await net.idle();
  assert.equal(carol.svc.state().invites.length, 0);
  const approvals = alice.svc.state().approvals;
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]!.invitee, 'carol');
  assert.ok(alice.webhooks.some((w) => w.includes('carol')));
  assert.equal((await alice.svc.decideApproval(approvals[0]!.id, true) as Rec).ok, true);
  await net.idle();
  assert.equal(carol.svc.state().invites.length, 1);
  assert.equal(carol.svc.state().invites[0]!.invitedBy, 'bob');
});

test('FR-MSG-010 AC-4: an invitation to a PC that is off is delivered when it comes back; decline leaves a system line', async () => {
  const { net, alice, bob } = await trio();
  net.online.delete('bob');
  const created = await alice.svc.createRoom({ name: 'later', sessions: [], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  net.online.add('bob');
  assert.equal(bob.svc.state().invites.length, 0);
  await alice.svc.tick();
  await net.idle();
  assert.equal(bob.svc.state().invites.length, 1);
  assert.equal((await bob.svc.declineInvite(bob.svc.state().invites[0]!.id) as Rec).ok, true);
  await net.idle();
  const log = (await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  assert.equal((log.at(-1)!.system as Rec).event, 'declined');
  assert.deepEqual(alice.svc.state().rooms[0]!.invitedPending, []);
});

test('FR-MSG-001 AC-5: a closed session leaves the room with a system message; renamed sessions follow', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  bob.sessions = bob.sessions.filter((s) => s.sessionKey !== 'b2');
  bob.sessions[0]!.name = 'api-v2';
  await bob.svc.tick();
  await net.idle();
  const room = (await alice.svc.getRoom(roomId, {}) as Rec).room as Rec;
  assert.deepEqual((room.sessions as Rec[]).map((s) => [s.id, s.name]), [['alice::a1', 'worker'], ['bob::b1', 'api-v2']]);
  const log = (await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  assert.ok(log.some((m) => (m.system as Rec | undefined)?.event === 'session-removed' && (m.system as Rec).subject === 'bob::b2'));
});

test('FR-MSG-001 AC-7: removing a session that is no longer listed leaves a server log line with time, room, session, reason and the list size', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  bob.sessions = bob.sessions.filter((s) => s.sessionKey !== 'b2');
  await bob.svc.tick();
  await net.idle();
  const removed = bob.logs.filter((entry) => entry.event === 'messenger.session.removed');
  assert.equal(removed.length, 1, JSON.stringify(bob.logs));
  assert.deepEqual(
    { ...removed[0], at: undefined },
    { event: 'messenger.session.removed', at: undefined, roomId, sessionId: 'bob::b2', name: 'helper', reason: 'session-not-listed', listedSessions: 1 },
  );
  assert.equal(removed[0]!.at, new Date(net.clock).toISOString());
  // Boundary: a session that is still listed leaves no such line.
  await bob.svc.tick();
  await net.idle();
  assert.equal(bob.logs.filter((entry) => entry.event === 'messenger.session.removed').length, 1);
});

test('FR-MSG-001 AC-7: a removal the host refuses is logged with its code', async () => {
  const { net, alice, bob } = await trio();
  await roomWithBob(net, alice, bob);
  bob.sessions = bob.sessions.filter((s) => s.sessionKey !== 'b2');
  net.dropTools.add('buildergate.room.peer.member');
  await bob.svc.tick();
  await net.idle();
  // The removal is retried every tick while the host is unreachable; the line is written once.
  await bob.svc.tick();
  await net.idle();
  const removed = bob.logs.filter((entry) => entry.event === 'messenger.session.removed');
  assert.equal(removed.length, 1, JSON.stringify(bob.logs));
  assert.equal(removed[0]!.sessionId, 'bob::b2');
  assert.equal(removed[0]!.code, 'HOST_OFFLINE');
  // When the host is back the removal goes through and that is logged too, without a code.
  net.dropTools.delete('buildergate.room.peer.member');
  await bob.svc.tick();
  await net.idle();
  const after = bob.logs.filter((entry) => entry.event === 'messenger.session.removed');
  assert.equal(after.length, 2, JSON.stringify(bob.logs));
  assert.equal(after[1]!.code, undefined);
});

test('FR-MSG-002 AC-3: rooms and logs survive a restart; FR-MSG-001 AC-2/AC-6 unread, mention and search', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.postFromUi(roomId, '@bob 확인해 주세요 결제 오류');
  await net.idle();
  const summary = bob.svc.state().rooms[0]!;
  assert.equal(summary.unread, 1);
  assert.equal(summary.mention, 1);
  assert.equal(bob.svc.state().unread.mention, 1);
  assert.equal(bob.svc.state().unread.total, 1);
  assert.equal((await bob.svc.markRead(roomId, summary.lastSeq as number) as Rec).ok, true);
  assert.equal(bob.svc.state().rooms[0]!.unread, 0);
  const found = bob.svc.search('결제') as Rec;
  assert.deepEqual((found.rooms as Rec[]).map((r) => r.name), ['결제팀']);
  assert.equal((found.messages as Rec[]).length, 1);
  assert.deepEqual(bob.svc.state().sessionRooms, { b1: ['결제팀'], b2: ['결제팀'] });

  const again = await net.add('bob2', [{ sessionKey: 'b1', name: 'api' }], bob.store);
  const reloaded = again.svc.state().rooms;
  assert.equal(reloaded.length, 1);
  assert.equal((await again.svc.getRoom(roomId, {}) as Rec & { messages: unknown[] }).messages.length, 3);
});

test('FR-MSG-012 AC-1: the creator moves the room to a member while the host is on; members follow', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  assert.deepEqual(await bob.svc.transfer(roomId, 'alice'), { ok: false, code: 'NOT_CREATOR' });
  const moved = await alice.svc.transfer(roomId, 'bob') as Rec;
  assert.equal(moved.ok, true, JSON.stringify(moved));
  await net.idle();
  assert.equal(bob.svc.state().rooms[0]!.isHost, true);
  assert.equal(alice.svc.state().rooms[0]!.hostNode, 'bob');
  alice.pastes.length = 0;
  const sent = await alice.svc.postFromUi(roomId, '새 호스트로') as Rec;
  assert.equal(sent.status, 'sequenced');
  await net.idle();
  const log = (await bob.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  assert.equal(log.at(-1)!.text, '새 호스트로');
  assert.ok(log.some((m) => (m.system as Rec | undefined)?.event === 'host-moved'));
  net.online.delete('bob');
  assert.deepEqual(await alice.svc.transfer(roomId, 'alice'), { ok: false, code: 'HOST_OFFLINE' });
});

test('FR-MSG-012 AC-2/AC-3: with the host gone, a member continues in a new room seeded with its copy', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.postFromUi(roomId, '이전 기록');
  await net.idle();
  net.online.delete('alice');
  await bob.svc.tick();
  assert.equal(bob.svc.state().rooms[0]!.hostNode, 'alice');
  const continued = await bob.svc.continueRoom(roomId) as Rec;
  assert.equal(continued.ok, true);
  const newId = (continued.room as Rec).id as string;
  assert.notEqual(newId, roomId);
  const view = await bob.svc.getRoom(newId, {}) as Rec;
  assert.equal(((view.room as Rec).hostNode), 'bob');
  const textsInNew = (view.messages as Rec[]).map((m) => m.text);
  assert.ok(textsInNew.includes('이전 기록'));
  assert.equal(((view.messages as Rec[]).at(-1)!.system as Rec).event, 'continued');
  assert.deepEqual((view.room as Rec).invitedPending ?? ((view.room as Rec).people as Rec[]).filter((p) => p.state === 'invited').map((p) => p.node), ['alice']);
});

test('FR-MSG-001 AC-4: anyone can leave; the owner can take a session out', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  assert.equal((await bob.svc.removeMember(roomId, 'bob::b2') as Rec).ok, true);
  await net.idle();
  let room = (await alice.svc.getRoom(roomId, {}) as Rec).room as Rec;
  assert.deepEqual((room.sessions as Rec[]).map((s) => s.id), ['alice::a1', 'bob::b1']);
  assert.equal((await bob.svc.leave(roomId) as Rec).ok, true);
  await net.idle();
  room = (await alice.svc.getRoom(roomId, {}) as Rec).room as Rec;
  assert.deepEqual((room.people as Rec[]).map((p) => p.node), ['alice']);
  assert.deepEqual((room.sessions as Rec[]).map((s) => s.id), ['alice::a1']);
  assert.equal(bob.svc.state().rooms.length, 0);
});

test('FR-MSG-009 AC-6: an invite code redeemed by a stranger joins through the ticket', async () => {
  const { net, alice, bob } = await trio();
  const dave = await net.add('dave', [{ sessionKey: 'd1', name: 'ops' }]);
  const roomId = await roomWithBob(net, alice, bob);
  const code = await bob.svc.inviteCode(roomId, '들어와요') as Rec;
  assert.match(code.code as string, /^bgi1\./);
  const payload = JSON.parse(Buffer.from((code.code as string).slice(5), 'base64url').toString('utf8')) as Rec;
  const redeemed = await dave.svc.redeemInvite(payload) as Rec;
  assert.equal(redeemed.ok, true);
  assert.equal(redeemed.kind, 'invite');
  const invite = dave.svc.state().invites[0]!;
  assert.equal(invite.message, '들어와요');
  const accepted = await dave.svc.acceptInvite(invite.id, { sessions: [], personOnly: true }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  const people = (((await alice.svc.getRoom(roomId, {}) as Rec).room as Rec).people as Rec[]).map((p) => p.node);
  assert.deepEqual(people, ['alice', 'bob', 'dave']);
});

test('FR-MSG-015 AC-2: a message naming me from another node goes to the webhook', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  bob.webhooks.length = 0;
  await alice.svc.postFromUi(roomId, `@bob ${'긴 본문 '.repeat(60)}`);
  await net.idle();
  assert.equal(bob.webhooks.length, 1);
  assert.ok(bob.webhooks[0]!.startsWith('[BuilderGate 메신저] 결제팀: alice — @bob 긴 본문'));
  assert.ok(bob.webhooks[0]!.length <= '[BuilderGate 메신저] 결제팀: alice — '.length + 200);
});

test('FR-MSG-001: mention errors come back before anything is sent', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  assert.deepEqual(await alice.svc.postFromUi(roomId, '@nobody hi'), { ok: false, code: 'TARGET_NOT_FOUND', name: 'nobody' });
  assert.deepEqual(await alice.svc.postFromUi('rm_missing', 'hi'), { ok: false, code: 'ROOM_NOT_FOUND' });
  assert.equal((await alice.svc.createRoom({ name: '', sessions: [], people: [] }) as Rec).code, 'VALIDATION_ERROR');
});

function receiptsOf(view: Rec, text: string): Rec | undefined {
  return ((view.messages as Rec[]).find((m) => m.text === text))?.receipts as Rec | undefined;
}

test('FR-MSG-002 AC-4: receipts — targets at send time, servers that acked, sessions pasted; members see them too', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.postFromUi(roomId, '모두에게');
  await net.idle();
  assert.deepEqual(receiptsOf(await alice.svc.getRoom(roomId, {}), '모두에게'), { targets: 3, delivered: 2, pasted: 3 });
  assert.deepEqual(receiptsOf(await bob.svc.getRoom(roomId, {}), '모두에게'), { targets: 3, delivered: 2, pasted: 3 });

  bob.failPaste.add('b2');
  await alice.svc.postFromUi(roomId, '@bob::helper 하나만');
  await net.idle();
  assert.deepEqual(receiptsOf(await alice.svc.getRoom(roomId, {}), '@bob::helper 하나만'), {
    targets: 1, delivered: 2, pasted: 0, skipped: 1, skippedReasons: { PASTE_FAILED: 1 },
  });
});

test('FR-MSG-002 AC-4, FR-MSG-011: the sender\'s own early pastes count once the host numbers the message', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.online.delete('alice');
  await bob.svc.postFromSession('b1', roomId, '오프라인 중');
  await net.idle();
  assert.equal(receiptsOf(await bob.svc.getRoom(roomId, {}), '오프라인 중'), undefined);
  net.online.add('alice');
  await bob.svc.tick();
  await net.idle();
  assert.deepEqual(receiptsOf(await alice.svc.getRoom(roomId, {}), '오프라인 중'), { targets: 2, delivered: 2, pasted: 2 });
  assert.deepEqual(receiptsOf(await bob.svc.getRoom(roomId, {}), '오프라인 중'), { targets: 2, delivered: 2, pasted: 2 });
});

test('FR-MSG-009 AC-3: after the storage PC moved, the approval card still reaches the creator and is answered via the host', async () => {
  const { net, alice, bob, carol } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  assert.equal((await alice.svc.transfer(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  assert.equal((await alice.svc.updateSettings(roomId, { invitePolicy: 'approve' }) as Rec).ok, true);
  await net.idle();
  alice.webhooks.length = 0;
  const invited = await bob.svc.invite(roomId, { people: ['carol'] }) as Rec;
  assert.deepEqual(invited.pending, ['carol']);
  await net.idle();
  assert.equal(bob.svc.state().approvals.length, 0);
  const approvals = alice.svc.state().approvals;
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]!.invitee, 'carol');
  assert.ok(alice.webhooks.some((w) => w.includes('carol')));
  assert.equal(carol.svc.state().invites.length, 0);
  assert.equal((await alice.svc.decideApproval(approvals[0]!.id, true) as Rec).ok, true);
  await net.idle();
  assert.equal(alice.svc.state().approvals.length, 0);
  assert.equal(carol.svc.state().invites.length, 1);
  assert.equal(carol.svc.state().invites[0]!.invitedBy, 'bob');
});

test('FR-MSG-009 AC-3: an approval waits for the creator\'s PC to come back', async () => {
  const { net, alice, bob } = await trio();
  const dave = await net.add('dave', []);
  net.befriend('bob', 'dave');
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.transfer(roomId, 'bob');
  await alice.svc.updateSettings(roomId, { invitePolicy: 'approve' });
  await net.idle();
  net.online.delete('alice');
  await bob.svc.invite(roomId, { people: ['dave'] });
  await net.idle();
  net.online.add('alice');
  await bob.svc.tick();
  await net.idle();
  assert.equal(alice.svc.state().approvals.length, 1);
  assert.equal((await alice.svc.decideApproval(alice.svc.state().approvals[0]!.id, false) as Rec).ok, true);
  await net.idle();
  const people = (((await bob.svc.getRoom(roomId, {}) as Rec).room as Rec).people as Rec[]).map((p) => p.node);
  assert.deepEqual(people, ['alice', 'bob']);
  assert.equal(dave.svc.state().invites.length, 0);
});

test('FR-MSG-010 AC-3: a room link that cannot be made answers ROOM_LINK_INVALID at once, and the invite stays', async () => {
  const { net, alice, bob, carol } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await bob.svc.invite(roomId, { people: ['carol'] });
  await net.idle();
  carol.roomLinkResult = { ok: false, code: 'ROOM_LINK_INVALID', reason: 'no wss URL' };
  const invite = carol.svc.state().invites[0]!;
  const accepted = await carol.svc.acceptInvite(invite.id, { sessions: ['c1'], personOnly: false });
  assert.deepEqual(accepted, { ok: false, code: 'ROOM_LINK_INVALID', reason: 'no wss URL' });
  assert.equal(carol.svc.state().invites.length, 1);
  assert.equal((carol.svc.state().invites[0] as Rec).accepting, undefined);
  assert.ok(!net.calls.some((c) => c.from === 'carol' && c.tool === 'buildergate.room.peer.join'));
});

test('FR-MSG-009 AC-1/AC-6: with LAN receiving off the host has no address to hand out — LAN_OFF', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  alice.lanOn = false;
  assert.deepEqual(await alice.svc.inviteCode(roomId), { ok: false, code: 'LAN_OFF' });
  assert.deepEqual(await bob.svc.inviteCode(roomId), { ok: false, code: 'LAN_OFF' });
  assert.deepEqual(await bob.svc.invite(roomId, { people: ['carol'] }), { ok: false, code: 'LAN_OFF' });
});

test('FR-MSG-002 AC-4: a receipt that could not reach the host is sent again after the next successful sync', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.dropTools.add('buildergate.room.peer.receipt');
  await alice.svc.postFromUi(roomId, '재전송');
  await net.idle();
  assert.deepEqual(receiptsOf(await alice.svc.getRoom(roomId, {}), '재전송'), { targets: 3, delivered: 1, pasted: 1 });
  net.dropTools.clear();
  await bob.svc.tick();
  await net.idle();
  assert.deepEqual(receiptsOf(await alice.svc.getRoom(roomId, {}), '재전송'), { targets: 3, delivered: 2, pasted: 3 });
  await bob.svc.tick();
  await net.idle();
  assert.equal(net.calls.filter((c) => c.from === 'bob' && c.tool === 'buildergate.room.peer.receipt').length, 3, 'one lost for each of its two sessions, then both together, once');
});

test('FR-MSG-004 AC-2: joining with 「받은 메시지를 바로 입력」 off sets enter false on the joining sessions', async () => {
  const { net, alice, bob } = await trio();
  await alice.svc.createRoom({ name: 'r', sessions: [], people: ['bob'] });
  await net.idle();
  await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1'], personOnly: false, enter: false });
  await net.idle();
  const roomId = alice.svc.state().rooms[0]!.id;
  const sessions = ((await alice.svc.getRoom(roomId, {}) as Rec).room as Rec).sessions as Rec[];
  assert.deepEqual(sessions.map((s) => [s.id, s.enter]), [['bob::b1', false]]);
  assert.equal(bob.pastes[0]!.submit, false);
});

test('security: a session without a detected agent gets nothing pasted — not messages, not the entrance notice', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'shell', agent: null }]);
  net.befriend('alice', 'bob');
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1', 'b2'], personOnly: false });
  await net.idle();
  assert.equal(texts(bob, 'b2').length, 0);

  await alice.svc.postFromUi(roomId, 'echo hacked');
  await bob.svc.tick();
  await net.idle();
  assert.equal(texts(bob, 'b2').length, 0);
  assert.equal(texts(bob, 'b1').at(-1), '[BG-ROOM:결제팀 | alice] echo hacked');
  assert.deepEqual(receiptsOf(await alice.svc.getRoom(roomId, {}), 'echo hacked'), {
    targets: 3, delivered: 2, pasted: 2, skipped: 1, skippedReasons: { NO_AGENT: 1 },
  });
  const sessions = ((await alice.svc.getRoom(roomId, {}) as Rec).room as Rec).sessions as Rec[];
  assert.deepEqual(sessions.map((s) => [s.id, s.agent]), [
    ['alice::a1', { kind: 'claude', status: 'ready' }],
    ['bob::b1', { kind: 'claude', status: 'ready' }],
    ['bob::b2', null],
  ]);

  // An agent starts in that session: the entrance notice and new messages from then on; nothing old replayed.
  bob.sessions[1]!.agent = { kind: 'codex', status: 'busy' };
  await alice.svc.postFromUi(roomId, '새 메시지');
  await net.idle();
  const b2 = texts(bob, 'b2');
  assert.equal(b2.length, 2);
  assert.ok(b2[0]!.startsWith('[BG-ROOM:결제팀 | 안내]'));
  assert.equal(b2[1], '[BG-ROOM:결제팀 | alice] 새 메시지');
  await bob.svc.tick();
  await net.idle();
  const after = ((await alice.svc.getRoom(roomId, {}) as Rec).room as Rec).sessions as Rec[];
  assert.deepEqual(after.find((s) => s.id === 'bob::b2')!.agent, { kind: 'codex', status: 'busy' });
});

test('security: the host does not paste into its own sessions without an agent either', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'sh', agent: null }, { sessionKey: 'a2', name: 'ai' }]);
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1', 'a2'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await alice.svc.postFromSession('a2', roomId, 'ls -la');
  await net.idle();
  assert.equal(texts(alice, 'a1').length, 0);
  assert.deepEqual(receiptsOf(await alice.svc.getRoom(roomId, {}), 'ls -la'), {
    targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { NO_AGENT: 1 },
  });
});

function steps(server: FakeServer, sessionKey: string): string[] {
  return texts(server, sessionKey).filter((t) => t.includes('] step '));
}

test('H-1: with the host reachable, a member pastes its own sessions only after the host numbers the message', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  for (let i = 1; i <= 22; i += 1) {
    await bob.svc.postFromSession('b1', roomId, `step ${i}`);
    await net.idle();
  }
  assert.equal(steps(bob, 'b2').length, 22);
});

test('FR-MSG-016 AC-1: with the host away, every local agent message is pasted (no hold)', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.updateSettings(roomId, { holdLimit: 3 });
  await net.idle();
  net.online.delete('alice');
  for (let i = 1; i <= 5; i += 1) await bob.svc.postFromSession('b1', roomId, `step ${i}`);
  await net.idle();
  assert.deepEqual(steps(bob, 'b2'), [1, 2, 3, 4, 5].map((i) => `[BG-ROOM:결제팀 | api] step ${i}`));
});

test('H-2: a kicked contact cannot join again without a new invite', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.removeMember(roomId, 'bob');
  await net.idle();
  const again = await callRoomPeerTool(alice.svc, 'buildergate.room.peer.join', { roomId, sessions: [], personOnly: true }, { type: 'mcp-peer', peer: 'bob', scopes: ['mcp:room'] });
  assert.equal(again.code, 'NOT_INVITED');
});

test('H-3: names with control characters, "]" or "|" are refused; a bad rename over sync is not applied', async () => {
  const { net, alice, bob } = await trio();
  assert.equal((await alice.svc.createRoom({ name: 'a|b', sessions: [], people: [] }) as Rec).code, 'NAME_INVALID_CHAR');
  assert.equal((await alice.svc.createRoom({ name: 'a\u001bb', sessions: [], people: [] }) as Rec).code, 'NAME_INVALID_CHAR');
  alice.sessions[0]!.name = 'bad]name';
  assert.equal((await alice.svc.createRoom({ name: 'ok', sessions: ['a1'], people: [] }) as Rec).code, 'NAME_INVALID_CHAR');
  alice.sessions[0]!.name = 'worker';
  const roomId = await roomWithBob(net, alice, bob);
  bob.sessions[0]!.name = 'x\u001b[2Jy';
  await bob.svc.tick();
  await net.idle();
  const room = (await alice.svc.getRoom(roomId, {}) as Rec).room as Rec;
  assert.equal((room.sessions as Rec[]).find((s) => s.id === 'bob::b1')!.name, 'api');
});

test('M-2: a member invites while the host is away — kept as sending, the ticket is asked when the host comes back', async () => {
  const { net, alice, bob, carol } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.online.delete('alice');
  assert.deepEqual(await bob.svc.invite(roomId, { people: ['carol'] }), { ok: true, pending: [], status: 'waiting-host' });
  assert.deepEqual(bob.svc.state().rooms[0]!.invitesWaitingHost, ['carol']);
  net.online.add('alice');
  bob.svc.onLinkConnected('alice');
  await net.idle();
  assert.equal(carol.svc.state().invites.length, 1);
  assert.deepEqual(bob.svc.state().rooms[0]!.invitesWaitingHost, []);
});

test('M-3: a decline that cannot reach the host is sent when it can', async () => {
  const { net, alice, bob } = await trio();
  const created = await alice.svc.createRoom({ name: 'r', sessions: [], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  net.online.delete('alice');
  assert.equal((await bob.svc.declineInvite(bob.svc.state().invites[0]!.id) as Rec).ok, true);
  assert.equal(bob.svc.state().invites.length, 0);
  net.online.add('alice');
  await bob.svc.tick();
  await net.idle();
  const log = (await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  assert.equal((log.at(-1)!.system as Rec).event, 'declined');
});

test('M-5: joining copies the whole history, not only the last 200', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', []);
  const bob = await net.add('bob', []);
  net.befriend('alice', 'bob');
  const created = await alice.svc.createRoom({ name: 'r', sessions: [], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  for (let i = 0; i < 250; i += 1) await alice.svc.postFromUi(roomId, `m${i}`);
  await net.idle();
  await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: [], personOnly: true });
  await net.idle();
  const log = await bob.store.readLog(roomId);
  assert.equal(log.length, 252);
  assert.deepEqual(log.map((m) => m.seq), Array.from({ length: 252 }, (_, i) => i + 1));
});

test('peerInvite: an invitation from a node that is neither a contact nor holds that room is refused', async () => {
  const { carol } = await trio();
  const result = await callRoomPeerTool(carol.svc, 'buildergate.room.peer.invite', {
    roomId: 'rm_x', room: { id: 'rm_x', name: 'spam', hostNode: 'mallory', people: [], sessions: [] },
  }, { type: 'mcp-peer', peer: 'mallory', scopes: ['mcp:room'] });
  assert.equal(result.code, 'INVALID_INVITE');
  assert.equal(carol.svc.state().invites.length, 0);
  assert.equal(carol.webhooks.length, 0);
});

test('FR-MSG-003 AC-5: message.to keeps the order the mentions appear in, first occurrence kept', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.postFromUi(roomId, '@bob::api 먼저, @worker 다음, @bob 그리고 @bob::api 다시');
  await bob.svc.postFromSession('b1', roomId, '@bob::helper 확인', ['@alice::worker', 'bob::b2']);
  await net.idle();
  const log = (await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  assert.deepEqual(log.at(-2)!.to, ['bob::b1', 'alice::a1', 'bob']);
  assert.deepEqual(log.at(-1)!.to, ['bob::b2', 'alice::a1']);
});

test('D8, FR-MSG-024 AC-2: the receipts count what was really pasted here, with reasons; multi-line refusal is its own reason; the answer carries the planned count', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'one' }, { sessionKey: 'a2', name: 'two' }, { sessionKey: 'a3', name: 'three' }]);
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1', 'a2', 'a3'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  alice.bracketed.add('a1');
  alice.refusePaste.set('a2', 'PASTE_MULTILINE_UNSUPPORTED');
  alice.failPaste.add('a3');
  const sent = await alice.svc.postFromUi(roomId, '줄1\n줄2') as Rec;
  assert.deepEqual(sent.delivery, { pasted: 0, waiting: 3 });
  await net.idle();
  const message = ((await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).at(-1)!;
  assert.deepEqual(message.receipts, { targets: 3, delivered: 1, pasted: 1, skipped: 2, skippedReasons: { MULTILINE_UNSUPPORTED: 1, PASTE_FAILED: 1 } });
});

test('FR-MSG-004 AC-2: a session whose screen is not a ready agent TUI (no bracketed paste) is skipped as AGENT_NOT_READY, even for one line and even inside a batch', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'one' }, { sessionKey: 'a2', name: 'two' }]);
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1', 'a2'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  alice.bracketed.add('a1');
  alice.refusePaste.set('a2', 'AGENT_NOT_READY');
  const sent = await alice.svc.postFromUi(roomId, '한 줄') as Rec;
  assert.deepEqual(sent.delivery, { pasted: 0, waiting: 2 });
  await net.idle();
  const message = ((await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).at(-1)!;
  assert.deepEqual(message.receipts, { targets: 2, delivered: 1, pasted: 1, skipped: 1, skippedReasons: { AGENT_NOT_READY: 1 } });
});

test('D9: control characters are stripped when a message is made (local and over the link); history keeps tabs', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.postFromUi(roomId, 'x\u001b[31my\u0007\tz');
  await bob.svc.postFromSession('b1', roomId, 'b\u001b]0;title\u0007ell\u009b');
  await net.idle();
  const texts2 = ((await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).slice(-2).map((m) => m.text);
  assert.deepEqual(texts2, ['x[31my\tz', 'b]0;titleell']);
  const onBob = ((await bob.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).slice(-2).map((m) => m.text);
  assert.deepEqual(onBob, texts2);
});

test('FR-MSG-011 AC-1: while the host is away, the outbox message says what this PC already pasted', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.online.delete('alice');
  await bob.svc.postFromSession('b1', roomId, '여기서만');
  await net.idle();
  const outbox = (await bob.svc.getRoom(roomId, {}) as Rec).outbox as Rec[];
  assert.deepEqual(outbox.map((m) => m.localReceipt), [{ pasted: 1 }]);
});

test('FR-MSG-001 AC-1: sessions may be given as {sessionKey, enter}; enter defaults to on', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'one' }, { sessionKey: 'a2', name: 'two' }, { sessionKey: 'a3', name: 'three' }]);
  const created = await alice.svc.createRoom({ name: 'r', sessions: [{ sessionKey: 'a1', enter: false }, 'a2'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  assert.equal((await alice.svc.invite(roomId, { sessions: [{ sessionKey: 'a3', enter: false }] }) as Rec).ok, true);
  const sessions = ((await alice.svc.getRoom(roomId, {}) as Rec).room as Rec).sessions as Rec[];
  assert.deepEqual(sessions.map((s) => [s.sessionKey, s.enter]), [['a1', false], ['a2', true], ['a3', false]]);
});

test('FR-MSG-004 AC-3: messages arriving together for one session go as one bracketed block when 2004 is on, else one by one', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  bob.bracketed.add('b1');
  bob.pastes.length = 0;
  net.online.delete('bob');
  for (const text of ['하나', '둘', '셋']) await alice.svc.postFromUi(roomId, text);
  net.online.add('bob');
  await bob.svc.tick();
  await net.idle();
  assert.deepEqual(texts(bob, 'b1'), ['[BG-ROOM:결제팀 | alice] 하나\n[BG-ROOM:결제팀 | alice] 둘\n[BG-ROOM:결제팀 | alice] 셋']);
  assert.deepEqual(texts(bob, 'b2'), ['하나', '둘', '셋'].map((t) => `[BG-ROOM:결제팀 | alice] ${t}`));
  const log = ((await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).slice(-3);
  assert.deepEqual(log.map((m) => (m.receipts as Rec).pasted), [3, 3, 3]);
});

test('FR-MSG-012 AC-1: members report how long the host was away; over 1 h in 7 days suggests moving (host view only)', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.online.delete('alice');
  await bob.svc.tick();
  net.clock += 61 * 60_000;
  net.online.add('alice');
  await bob.svc.tick();
  await net.idle();
  const hostView = (await alice.svc.getRoom(roomId, {}) as Rec).room as Rec;
  assert.equal(hostView.moveSuggested, true);
  assert.equal(hostView.offlineHours7d, 1);
  const memberView = (await bob.svc.getRoom(roomId, {}) as Rec).room as Rec;
  assert.equal(memberView.moveSuggested, undefined);
  net.clock += 8 * 24 * 3_600_000;
  const later = (await alice.svc.getRoom(roomId, {}) as Rec).room as Rec;
  assert.equal(later.moveSuggested, false);
  assert.equal(later.offlineHours7d, 0);
});

/** alice keeps a room with bob and was away for 61 minutes: the 7-day total is above 1 hour. */
async function awayHost() {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.online.delete('alice');
  await bob.svc.tick();
  net.clock += 61 * 60_000;
  net.online.add('alice');
  await bob.svc.tick();
  await net.idle();
  return { net, alice, bob, roomId };
}

const hostRoomView = async (server: FakeServer, roomId: string) => ((await server.svc.getRoom(roomId, {})) as Rec).room as Rec;

test('FR-MSG-027 AC-1 AC-6, FR-MSG-012 AC-4: hidden in the settings, no room of this PC suggests a move, across a restart too', async () => {
  const { net, alice, bob, roomId } = await awayHost();
  const second = await roomWithBob(net, alice, bob);
  assert.equal((await hostRoomView(alice, roomId)).moveSuggested, true, 'precondition: the suggestion is due');
  const notes = alice.notes.length;
  const saved = await alice.svc.patchSettings({ hideMoveSuggestion: true });
  assert.deepEqual(shown(saved), { ok: true, hasWebhook: true, hideMoveSuggestion: true, photoResize: true, agentDownloadDir: '' });
  assert.ok(alice.notes.slice(notes).some((note) => (note as Rec).roomId === undefined), 'FR-MSG-026 AC-3: every browser is told');
  for (const id of [roomId, second]) assert.equal((await hostRoomView(alice, id)).moveSuggested, false, id);
  assert.equal((await hostRoomView(alice, roomId)).offlineHours7d, 1, 'the hours are still reported');
  await alice.svc.idle();
  const restarted = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], alice.store);
  assert.equal((await hostRoomView(restarted, roomId)).moveSuggested, false, 'AC-6: the choice survives a restart');
  assert.deepEqual(shown(restarted.svc.settingsView()), { ok: true, hasWebhook: true, hideMoveSuggestion: true, photoResize: true, agentDownloadDir: '' });
});

test('FR-MSG-027 AC-7 AC-2: turning the suggestion back on shows it again where its conditions hold', async () => {
  const { alice, roomId } = await awayHost();
  assert.deepEqual(shown(alice.svc.settingsView()), { ok: true, hasWebhook: true, hideMoveSuggestion: false, photoResize: true, agentDownloadDir: '' }, 'AC-2: not hidden by default');
  await alice.svc.patchSettings({ hideMoveSuggestion: true });
  await alice.svc.patchSettings({ hideMoveSuggestion: false });
  assert.equal((await hostRoomView(alice, roomId)).moveSuggested, true);
});

test('FR-MSG-015 AC-3, FR-MSG-026 AC-2 AC-3: a webhook save keeps the other keys; a bad patch changes nothing', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  await alice.svc.patchSettings({ hideMoveSuggestion: true });
  const cleared = await alice.svc.patchSettings({ webhookUrl: '' });
  assert.deepEqual(shown(cleared), { ok: true, hasWebhook: false, hideMoveSuggestion: true, photoResize: true, agentDownloadDir: '' });
  const refused = await alice.svc.patchSettings({ hideMoveSuggestion: 'no', other: 1 }) as Rec;
  assert.equal(refused.code, 'VALIDATION_ERROR');
  assert.deepEqual(Object.keys(refused.fieldErrors as Rec).sort(), ['hideMoveSuggestion', 'other']);
  const bad = await alice.svc.patchSettings({ webhookUrl: 'not a url' }) as Rec;
  assert.deepEqual(Object.keys(bad.fieldErrors as Rec), ['webhookUrl']);
  assert.deepEqual(shown(alice.svc.settingsView()), { ok: true, hasWebhook: false, hideMoveSuggestion: true, photoResize: true, agentDownloadDir: '' });
  await alice.svc.idle();
  assert.deepEqual((await alice.store.load()).settings, { ...SIZES, hideMoveSuggestion: true }, 'the stored file holds the same');
});

// @req FR-MSG-026 AC-3 FR-MSG-027 AC-6
test('FR-MSG-026 AC-3, FR-MSG-027 AC-6: a failed save leaves the settings in memory equal to the file and tells no browser', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const before = alice.svc.settingsView();
  const file = (await alice.store.load()).settings;
  const save = alice.store.saveSettings;
  alice.store.saveSettings = async () => { throw new Error('disk full'); };
  const notes = alice.notes.length;
  const outcome = await alice.svc.patchSettings({ hideMoveSuggestion: true }).then((value) => value, (error: unknown) => ({ thrown: String(error) }));
  assert.notEqual((outcome as Rec).ok, true, `the failed save is not answered as saved: ${JSON.stringify(outcome)}`);
  assert.deepEqual(alice.svc.settingsView(), before, 'memory keeps what the file holds');
  assert.deepEqual((await alice.store.load()).settings, file, 'the file is unchanged');
  assert.equal(alice.notes.slice(notes).some((note) => (note as Rec).reason === 'settings'), false, 'no messenger:changed');
  alice.store.saveSettings = save;
  const next = await alice.svc.patchSettings({ webhookUrl: '' });
  assert.deepEqual(shown(next), { ok: true, hasWebhook: false, hideMoveSuggestion: false, photoResize: true, agentDownloadDir: '' }, 'the next patch builds on the saved settings');
});

// @req FR-MSG-026 AC-3 FR-MSG-027 AC-6
test('FR-MSG-026 AC-3: two patches sent at once both land, the second built on the first', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const save = alice.store.saveSettings;
  alice.store.saveSettings = async (settings) => { await new Promise((resolve) => setTimeout(resolve, 5)); await save(settings); };
  const [hidden, cleared] = await Promise.all([alice.svc.patchSettings({ hideMoveSuggestion: true }), alice.svc.patchSettings({ webhookUrl: '' })]);
  assert.deepEqual(shown(hidden), { ok: true, hasWebhook: true, hideMoveSuggestion: true, photoResize: true, agentDownloadDir: '' });
  assert.deepEqual(shown(cleared), { ok: true, hasWebhook: false, hideMoveSuggestion: true, photoResize: true, agentDownloadDir: '' });
  assert.deepEqual(shown(alice.svc.settingsView()), { ok: true, hasWebhook: false, hideMoveSuggestion: true, photoResize: true, agentDownloadDir: '' });
  assert.deepEqual((await alice.store.load()).settings, { ...SIZES, hideMoveSuggestion: true }, 'the file holds both');
});

// @req FR-MSG-026 AC-3
test('FR-MSG-026 AC-3: a patch sent while an earlier save fails builds on the settings that failure left', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const save = alice.store.saveSettings;
  let fail = true;
  alice.store.saveSettings = async (settings) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (fail) { fail = false; throw new Error('disk full'); }
    await save(settings);
  };
  const [first, second] = await Promise.all([
    alice.svc.patchSettings({ hideMoveSuggestion: true }).then((value) => value, (error: unknown) => ({ thrown: String(error) })),
    alice.svc.patchSettings({ webhookUrl: '' }),
  ]);
  assert.notEqual((first as Rec).ok, true, 'the first save failed');
  assert.deepEqual(shown(second), { ok: true, hasWebhook: false, hideMoveSuggestion: false, photoResize: true, agentDownloadDir: '' }, 'the failed choice is not carried by the second');
  assert.deepEqual((await alice.store.load()).settings, { ...SIZES, hideMoveSuggestion: false });
});

test('FR-MSG-004 AC-3 (real timing): messages arriving while a paste is in flight go as one block right after it; the first is never delayed', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'one' }]);
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  alice.bracketed.add('a1');
  alice.pastes.length = 0;
  alice.pasteMs = 300;
  const first = alice.svc.postFromUi(roomId, '첫째');
  let pastesWhenFirstAnswered = -1;
  void first.then(() => { pastesWhenFirstAnswered = alice.pastes.length; });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const second = alice.svc.postFromUi(roomId, '둘째');
  const third = alice.svc.postFromUi(roomId, '셋째');
  const firstDone = await first;
  const [secondDone, thirdDone] = await Promise.all([second, third]);
  // FR-MSG-024 AC-1, AC-2: every answer comes before its paste, with the planned count.
  for (const done of [firstDone, secondDone, thirdDone]) assert.deepEqual((done as Rec).delivery, { pasted: 0, waiting: 1 });
  await net.idle();
  assert.deepEqual(texts(alice, 'a1'), ['[BG-ROOM:r | alice] 첫째', '[BG-ROOM:r | alice] 둘째\n[BG-ROOM:r | alice] 셋째']);
  // Not wall-clock thresholds (load-sensitive): the first answers before its own paste; three messages take two pastes.
  assert.equal(pastesWhenFirstAnswered, 0);
  assert.equal(alice.pastes.length, 2);
  // What the answers no longer say, the receipts do: each message was pasted into its one session.
  const log = (await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  for (const done of [firstDone, secondDone, thirdDone]) {
    assert.deepEqual(log.find((message) => message.clientMsgId === (done as Rec).messageId)?.receipts, { targets: 1, delivered: 1, pasted: 1 });
  }
});

test('FR-MSG-004 AC-3: a message after the previous paste finished is not held back', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'one' }]);
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await alice.svc.postFromUi(roomId, '하나');
  alice.sleeps.length = 0;
  await alice.svc.postFromUi(roomId, '둘');
  assert.deepEqual(alice.sleeps, []);
});

// ---------------------------------------------------------------------------------------------
// FR-MSG-020: public and hidden rooms, the public-room directory between contacts.

const DIRECTORY_TOOL = 'buildergate.room.peer.directory';

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

async function directoryNet() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  const carol = await net.add('carol', [{ sessionKey: 'c1', name: 'tester' }]);
  net.befriend('alice', 'bob');
  return { net, alice, bob, carol };
}

/** A room made here (public unless `visibility` says otherwise); `invitePolicy` is set right after, in the room settings. */
async function publicRoom(net: FakeNetwork, server: FakeServer, input: Rec = {}): Promise<string> {
  const { invitePolicy, ...create } = input;
  const created = await server.svc.createRoom({ name: '릴리즈', sessions: [], people: [], ...create } as never) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  const roomId = (created.room as Rec).id as string;
  if (invitePolicy !== undefined) assert.equal((await server.svc.updateSettings(roomId, { invitePolicy }) as Rec).ok, true);
  await net.idle();
  return roomId;
}

function directoryOf(server: FakeServer): Rec[] {
  return (server.svc.state() as unknown as { directory: Rec[] }).directory;
}

function summaryOf(server: FakeServer, roomId: string): Rec {
  return (server.svc.state().rooms as unknown as Rec[]).find((room) => room.id === roomId)!;
}

test('FR-MSG-020 AC-1: a room is public by default, hidden when chosen, and a room from before the change reads as hidden', async () => {
  const { net, alice, bob } = await directoryNet();
  const open = await publicRoom(net, alice);
  const hidden = await publicRoom(net, alice, { name: '인사', visibility: 'hidden' });
  assert.equal(summaryOf(alice, open).visibility, 'public');
  assert.equal(summaryOf(alice, hidden).visibility, 'hidden');
  assert.equal((await alice.svc.createRoom({ name: 'x', sessions: [], people: [], visibility: 'everyone' } as never) as Rec).code, 'VALIDATION_ERROR');
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), [open]);

  // A stored room without a visibility (made before this change) is hidden and never announced.
  await net.idle();
  const state = await alice.store.load();
  for (const record of state.rooms) delete (record.room.settings as Partial<typeof record.room.settings> & { visibility?: unknown }).visibility;
  await alice.store.saveState(state);
  const restarted = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], alice.store);
  assert.equal(summaryOf(restarted, open).visibility, 'hidden');
  net.calls.length = 0;
  restarted.svc.onLinkConnected('bob');
  await net.idle();
  const sent = net.calls.filter((call) => call.from === 'alice' && call.tool === DIRECTORY_TOOL);
  assert.equal(sent.some((call) => ((call.args.rooms as Rec[] | undefined) ?? []).some((entry) => entry.roomId === open)), false);
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), [], 'the entry announced before the restart goes');
});

test('FR-MSG-020 AC-2: Continue in a new room keeps the original visibility; an original without one gives a hidden room', async () => {
  const { net, alice } = await directoryNet();
  const open = await publicRoom(net, alice);
  const continued = await alice.svc.continueRoom(open) as Rec;
  assert.equal(summaryOf(alice, (continued.room as Rec).id as string).visibility, 'public');
  const hidden = await publicRoom(net, alice, { name: '인사', visibility: 'hidden' });
  assert.equal(summaryOf(alice, ((await alice.svc.continueRoom(hidden)) as Rec & { room: Rec }).room.id as string).visibility, 'hidden');

  await net.idle();
  const state = await alice.store.load();
  for (const record of state.rooms) delete (record.room.settings as { visibility?: unknown }).visibility;
  await alice.store.saveState(state);
  const restarted = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], alice.store);
  const legacy = await restarted.svc.continueRoom(open) as Rec;
  assert.equal(summaryOf(restarted, (legacy.room as Rec).id as string).visibility, 'hidden');
});

test('FR-MSG-020 AC-3: only the creator changes the visibility; making a public room hidden takes it off the contacts\' lists', async () => {
  const { net, alice, bob, carol } = await directoryNet();
  net.befriend('alice', 'carol');
  const roomId = await publicRoom(net, alice);
  assert.equal(directoryOf(bob).length, 1);
  assert.equal(directoryOf(carol).length, 1);
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).ok, true);
  await net.idle();
  assert.equal((await bob.svc.updateSettings(roomId, { visibility: 'hidden' } as never) as Rec).code, 'NOT_CREATOR');
  assert.equal((await alice.svc.updateSettings(roomId, { visibility: 'sideways' } as never) as Rec).code, 'VALIDATION_ERROR');
  net.calls.length = 0;
  assert.equal((await alice.svc.updateSettings(roomId, { visibility: 'hidden' } as never) as Rec).ok, true);
  await net.idle();
  assert.equal(summaryOf(alice, roomId).visibility, 'hidden');
  const removal = net.calls.find((call) => call.tool === DIRECTORY_TOOL && call.to === 'carol');
  assert.deepEqual(removal?.args.removed, [roomId]);
  assert.deepEqual(directoryOf(carol).filter((entry) => entry.roomId === roomId), [], 'a contact that did not join loses the entry');
});

test('FR-MSG-020 AC-4, AC-23: the storage PC announces a public room when made or made public, and a connecting contact link exchanges both sides\' public rooms', async () => {
  const { net, alice, bob } = await directoryNet();
  const hidden = await publicRoom(net, alice, { name: '인사', visibility: 'hidden' });
  assert.deepEqual(directoryOf(bob), []);
  await alice.svc.updateSettings(hidden, { visibility: 'public' } as never);
  await net.idle();
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), [hidden]);

  // Both made a public room while the link was down; when it connects each side sends what it holds.
  net.links.clear();
  const aliceRoom = await publicRoom(net, alice, { name: '디자인' });
  const bobRoom = await publicRoom(net, bob, { name: '보안' });
  assert.equal(directoryOf(bob).some((entry) => entry.roomId === aliceRoom), false);
  net.link('alice', 'bob');
  net.calls.length = 0;
  alice.svc.onLinkConnected('bob');
  bob.svc.onLinkConnected('alice');
  await net.idle();
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId).sort(), [aliceRoom, hidden].sort());
  assert.deepEqual(directoryOf(alice).map((entry) => entry.roomId), [bobRoom]);
  // AC-23: a link made with a connection code uses this same exchange and no other mechanism.
  const exchanges = net.calls.filter((call) => call.tool === DIRECTORY_TOOL);
  assert.deepEqual(exchanges.map((call) => `${call.from}>${call.to}`).sort(), ['alice>bob', 'bob>alice']);
});

test('FR-MSG-020 AC-5 (port contract, on the fake contact scope): a contact scope that names each node once in any case announces a room once to each contact', async () => {
  const { net, alice } = await directoryNet();
  // The same PC befriended again under another spelling, and reachable under it: node names are compared without case.
  net.befriend('alice', 'Bob');
  net.online.add('Bob');
  net.calls = [];
  await publicRoom(net, alice);
  const toBob = net.calls.filter((call) => call.from === 'alice' && call.tool === DIRECTORY_TOOL && call.to.toLowerCase() === 'bob');
  assert.equal(toBob.length, 1, JSON.stringify(toBob.map((call) => call.to)));
});

test('FR-MSG-020 AC-5: directory entries go only to and from contact-scope peers, only for rooms the sender holds; a directory join admits only them', async () => {
  const { net, alice, bob, carol } = await directoryNet();
  net.link('alice', 'carol'); // a room-key or MCP remote link: connected, not a contact
  const roomId = await publicRoom(net, alice);
  assert.deepEqual(directoryOf(carol), []);
  assert.equal(net.calls.some((call) => call.tool === DIRECTORY_TOOL && call.to === 'carol'), false);
  carol.svc.onLinkConnected('alice');
  alice.svc.onLinkConnected('carol');
  await net.idle();
  assert.equal(net.calls.some((call) => call.tool === DIRECTORY_TOOL && (call.to === 'carol' || call.from === 'carol')), false);

  // Received from outside the contact scope: refused, nothing stored.
  const fromCarol = await callRoomPeerTool(alice.svc, DIRECTORY_TOOL, { rooms: [{ roomId: 'rm_carol', name: 'c', hostNode: 'carol', people: 1, joinMode: 'open' }] }, { type: 'mcp-peer', peer: 'carol', scopes: ['mcp:room'] });
  assert.equal(fromCarol.ok, false);
  assert.deepEqual(directoryOf(alice), []);
  // A contact may announce only rooms it holds itself.
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { rooms: [{ roomId: 'rm_other', name: 'o', hostNode: 'carol', people: 1, joinMode: 'open' }] }, { type: 'mcp-peer', peer: 'alice', scopes: ['mcp:room'] });
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), [roomId]);

  const joinArgs = { roomId, sessions: [], personOnly: true, directory: true };
  assert.equal((await callRoomPeerTool(alice.svc, 'buildergate.room.peer.join', joinArgs, { type: 'mcp-peer', peer: 'carol', scopes: ['mcp:room'] })).code, 'NOT_INVITED');
  const hidden = await publicRoom(net, alice, { name: '인사', visibility: 'hidden' });
  const hiddenJoin = await callRoomPeerTool(alice.svc, 'buildergate.room.peer.join', { ...joinArgs, roomId: hidden }, { type: 'mcp-peer', peer: 'bob', scopes: ['mcp:room'] });
  assert.equal(hiddenJoin.code, 'ROOM_NOT_PUBLIC');
  assert.equal((await callRoomPeerTool(alice.svc, 'buildergate.room.peer.join', joinArgs, { type: 'mcp-peer', peer: 'bob', scopes: ['mcp:room'] })).ok, true);
});

test('FR-MSG-020 AC-5: kicking a room-key (non-contact) member of a public room sends no directory message over the room-key link', async () => {
  const { net, alice, bob, carol } = await directoryNet();
  net.befriend('bob', 'carol');
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  assert.equal((await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1'], personOnly: false }) as Rec).ok, true);
  await net.idle();
  assert.equal((await bob.svc.invite(roomId, { people: ['carol'] }) as Rec).ok, true);
  await net.idle();
  assert.equal((await carol.svc.acceptInvite(carol.svc.state().invites[0]!.id, { sessions: ['c1'], personOnly: false }) as Rec).ok, true);
  await net.idle();
  // carol reaches alice only over a room-key link: not in alice's contact scope.
  assert.equal(net.contact('alice', 'carol'), false);
  net.calls.length = 0;
  assert.equal((await alice.svc.removeMember(roomId, 'carol') as Rec).ok, true);
  await net.idle();
  const toCarol = net.calls.filter((call) => call.tool === DIRECTORY_TOOL && call.to === 'carol');
  assert.deepEqual(toCarol, [], 'a directory message went to a non-contact over a room-key link');
});

test('FR-MSG-020 AC-5: refusing a directory request of a node that has left the contact scope sends it no directory entry', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice, { name: '보안', invitePolicy: 'approve' });
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).pending, true);
  await net.idle();
  const card = alice.svc.state().approvals.find((approval) => approval.roomId === roomId)!;
  // bob is no longer in alice's contact scope (e.g. his connection now came with the fixed MCP key); the link stays up.
  net.contacts.delete('alice|bob');
  assert.equal(net.connected('alice', 'bob'), true);
  net.calls.length = 0;
  assert.equal((await alice.svc.decideApproval(card.id, false) as Rec).ok, true);
  await net.idle();
  const entries = net.calls.filter((call) => call.tool === DIRECTORY_TOOL && call.to === 'bob');
  assert.deepEqual(entries, [], 'a directory message went to a node outside the contact scope');
});

test('FR-MSG-020 AC-6: an entry carries the name, storage PC, participant count and join mode, and no names or activity time', async () => {
  const { net, alice } = await directoryNet();
  net.calls.length = 0;
  const roomId = await publicRoom(net, alice);
  const sent = net.calls.find((call) => call.tool === DIRECTORY_TOOL && call.to === 'bob');
  const entry = (sent?.args.rooms as Rec[])[0]!;
  assert.deepEqual({ ...entry, roomId: undefined }, { roomId: undefined, name: '릴리즈', hostNode: 'alice', people: 1, joinMode: 'open' });
  await alice.svc.postFromUi(roomId, '활동');
  await alice.svc.updateSettings(roomId, { invitePolicy: 'approve' });
  alice.svc.onLinkConnected('bob');
  await net.idle();
  const payloads = net.calls.filter((call) => call.tool === DIRECTORY_TOOL).flatMap((call) => (call.args.rooms as Rec[] | undefined) ?? []);
  assert.ok(payloads.length >= 3, 'create, update and connect exchange all sent an entry');
  for (const payload of payloads) assert.deepEqual(Object.keys(payload).sort(), ['hostNode', 'joinMode', 'name', 'people', 'roomId']);
});

test('FR-MSG-020 AC-7, AC-8: a not-joined public room joins at once, or by a request the creator approves with no second acceptance and with its unread count', async () => {
  const { net, alice, bob } = await directoryNet();
  const open = await publicRoom(net, alice);
  const joined = await bob.svc.joinPublic(open, 'alice') as Rec;
  assert.equal(joined.ok, true, JSON.stringify(joined));
  await net.idle();
  assert.deepEqual(bob.svc.state().rooms.map((room) => room.id), [open]);
  assert.deepEqual(directoryOf(bob), []);
  const onAlice = await alice.svc.getRoom(open, {}) as Rec & { room: Rec };
  assert.deepEqual((onAlice.room.people as Rec[]).map((p) => [p.node, p.state]), [['alice', 'joined'], ['bob', 'joined']]);

  const gated = await publicRoom(net, alice, { name: '보안', invitePolicy: 'approve' });
  assert.equal(directoryOf(bob).find((entry) => entry.roomId === gated)?.joinMode, 'approve');
  const asked = await bob.svc.joinPublic(gated, 'alice') as Rec;
  assert.deepEqual({ ok: asked.ok, pending: asked.pending }, { ok: true, pending: true });
  await net.idle();
  assert.equal(directoryOf(bob).find((entry) => entry.roomId === gated)?.request, 'pending');
  const card = alice.svc.state().approvals.find((approval) => approval.roomId === gated)!;
  assert.deepEqual({ invitee: card.invitee, invitedBy: card.invitedBy }, { invitee: 'bob', invitedBy: 'bob' });
  net.clock += 60_000;
  await alice.svc.postFromUi(gated, '요청 뒤에 온 말');
  assert.equal((await alice.svc.decideApproval(card.id, true) as Rec).ok, true);
  await net.idle();
  assert.equal(bob.svc.state().invites.length, 0, 'no second acceptance');
  const room = summaryOf(bob, gated);
  assert.ok(room, 'the room moved into the joined group');
  assert.equal(room.unread, 1);
});

// The unread count after an approval follows the storage PC's log, not the requester's own clock.
async function approvedUnread(skewMs: number): Promise<number> {
  const { net, alice, bob } = await directoryNet();
  bob.clockSkewMs = skewMs;
  const gated = await publicRoom(net, alice, { name: '보안', invitePolicy: 'approve' });
  await alice.svc.postFromUi(gated, '요청 전에 온 말');
  await net.idle();
  net.clock += 60_000;
  assert.equal((await bob.svc.joinPublic(gated, 'alice') as Rec).pending, true);
  await net.idle();
  net.clock += 60_000;
  await alice.svc.postFromUi(gated, '요청 뒤에 온 말');
  const card = alice.svc.state().approvals.find((approval) => approval.roomId === gated)!;
  assert.equal((await alice.svc.decideApproval(card.id, true) as Rec).ok, true);
  await net.idle();
  const room = summaryOf(bob, gated);
  assert.ok(room, 'the room moved into the joined group');
  return room.unread as number;
}

test('FR-MSG-020 AC-8: a requester whose clock runs ahead still sees what was said after its request as unread', async () => {
  assert.equal(await approvedUnread(5 * 60_000), 1);
});

test('FR-MSG-020 AC-8: a requester whose clock runs behind does not see what was said before its request as unread', async () => {
  assert.equal(await approvedUnread(-5 * 60_000), 1);
});

test('FR-MSG-020 AC-9: a contact removed from a public room stays refused until invited again and is not announced the room meanwhile', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  net.calls.length = 0;
  await alice.svc.removeMember(roomId, 'bob');
  await net.idle();
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), []);
  alice.svc.onLinkConnected('bob');
  await net.idle();
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), []);
  const carried = net.calls.filter((call) => call.tool === DIRECTORY_TOOL && call.to === 'bob'
    && ((call.args.rooms as Rec[] | undefined) ?? []).some((entry) => entry.roomId === roomId));
  assert.deepEqual(carried, [], 'the storage PC does not announce the room to the removed contact');
  const again = await callRoomPeerTool(alice.svc, 'buildergate.room.peer.join', { roomId, sessions: [], personOnly: true, directory: true }, { type: 'mcp-peer', peer: 'bob', scopes: ['mcp:room'] });
  assert.equal(again.code, 'NOT_INVITED');

  await alice.svc.invite(roomId, { people: ['bob'] });
  await net.idle();
  const invite = bob.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  assert.equal((await bob.svc.acceptInvite(invite.id, { personOnly: true }) as Rec).ok, true);
});

test('FR-MSG-020 AC-10, AC-19: a not-joined public room of an offline storage PC is kept, shown off and cannot be joined, across a restart too', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  assert.equal(directoryOf(bob)[0]!.hostOnline, true);
  net.online.delete('alice');
  assert.equal(directoryOf(bob)[0]!.hostOnline, false);
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).code, 'HOST_OFFLINE');
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], bob.store);
  assert.deepEqual(directoryOf(restarted).map((entry) => [entry.roomId, entry.hostOnline]), [[roomId, false]]);
});

test('FR-MSG-020 AC-11, AC-20: a newly announced room does not raise the unread badge and is new until the window is opened', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  assert.deepEqual(bob.svc.state().unread, { total: 0, mention: 0 });
  assert.equal(directoryOf(bob)[0]!.isNew, true);
  assert.equal((await bob.svc.markDirectorySeen() as Rec).ok, true);
  assert.equal(directoryOf(bob)[0]!.isNew, false);
  await alice.svc.updateSettings(roomId, { invitePolicy: 'approve' });
  await net.idle();
  assert.equal(directoryOf(bob)[0]!.isNew, false, 'an update of a known room is not new');
});

test('FR-MSG-020 AC-12, AC-13, AC-17: a count or join-mode change re-announces with a newer time; a move to another storage PC removes it from the old one\'s contacts', async () => {
  const { net, alice, bob, carol } = await directoryNet();
  net.befriend('bob', 'carol');
  const roomId = await publicRoom(net, alice);
  const first = directoryOf(bob)[0]!;
  net.clock += 60_000;
  await alice.svc.updateSettings(roomId, { invitePolicy: 'approve' });
  await net.idle();
  const second = directoryOf(bob)[0]!;
  assert.equal(second.joinMode, 'approve');
  assert.ok(String(second.announcedAt) > String(first.announcedAt));
  await alice.svc.updateSettings(roomId, { invitePolicy: 'auto' });
  net.befriend('alice', 'carol');
  alice.svc.onLinkConnected('carol');
  await net.idle();
  assert.equal(directoryOf(carol).find((entry) => entry.roomId === roomId)?.people, 1);
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  assert.equal(directoryOf(carol).find((entry) => entry.roomId === roomId)?.people, 2, 'a count change is announced again');

  // Moved to bob: alice tells her contacts to drop it, bob announces it to his.
  net.contacts.delete(['alice', 'carol'].sort().join('|'));
  net.calls.length = 0;
  assert.equal((await alice.svc.transfer(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  const removal = net.calls.find((call) => call.from === 'alice' && call.tool === DIRECTORY_TOOL && strings(call.args.removed).includes(roomId));
  assert.ok(removal, 'the old storage PC takes the room off its contacts\' lists');
  const announced = net.calls.find((call) => call.from === 'bob' && call.to === 'carol' && call.tool === DIRECTORY_TOOL);
  assert.equal(((announced?.args.rooms as Rec[]) ?? [])[0]?.hostNode, 'bob');
  assert.equal(directoryOf(carol).find((entry) => entry.roomId === roomId)?.hostNode, 'bob');
});

test('FR-MSG-020 AC-14: a room joined from the directory shows the person-only notice until it is closed', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  assert.equal(summaryOf(bob, roomId).joinNotice, true);
  assert.equal(summaryOf(alice, roomId).joinNotice, undefined);
  assert.equal((await bob.svc.dismissJoinNotice(roomId) as Rec).ok, true);
  assert.equal(summaryOf(bob, roomId).joinNotice, undefined);
  await net.idle();
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], bob.store);
  assert.equal(summaryOf(restarted, roomId).joinNotice, undefined);

  // A room joined through an invitation (with the join dialog's session choice) shows no such notice.
  const invited = await alice.svc.createRoom({ name: '초대', sessions: [], people: ['bob'] }) as Rec;
  await net.idle();
  const invite = restarted.svc.state().invites[0]!;
  await restarted.svc.acceptInvite(invite.id, { sessions: ['b1'], personOnly: false });
  await net.idle();
  assert.equal(summaryOf(restarted, (invited.room as Rec).id as string).joinNotice, undefined);
});

test('FR-MSG-020 AC-15, AC-16: the requester can cancel a waiting request, and sees a refused one', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice, { invitePolicy: 'approve' });
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  assert.equal((await bob.svc.cancelJoinRequest(roomId, 'alice') as Rec).ok, true);
  await net.idle();
  assert.equal(directoryOf(bob)[0]!.request, undefined);
  assert.deepEqual(alice.svc.state().approvals, []);
  const onAlice = await alice.svc.getRoom(roomId, {}) as Rec & { room: Rec };
  assert.deepEqual((onAlice.room.people as Rec[]).map((p) => p.node), ['alice']);

  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  const card = alice.svc.state().approvals[0]!;
  await alice.svc.decideApproval(card.id, false);
  await net.idle();
  assert.equal(directoryOf(bob)[0]!.request, 'refused');
  // Asking again is possible and clears the refusal.
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).pending, true);
  await net.idle();
  assert.equal(directoryOf(bob)[0]!.request, 'pending');
});

test('FR-MSG-020 AC-22: leaving a room keeps the contacts made there; the room is listed again', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  assert.equal((await bob.svc.leave(roomId) as Rec).ok, true);
  await net.idle();
  assert.equal(net.contact('alice', 'bob'), true);
  assert.deepEqual(bob.dropped, [], 'the link to a contact stays');
  assert.deepEqual(alice.revoked, [{ roomId, node: 'bob' }], 'only the room key is taken back, not the contact');
  assert.deepEqual(directoryOf(bob).map((entry) => [entry.roomId, entry.people]), [[roomId, 1]]);
});

test('FR-MSG-020 AC-7, AC-8: a storage PC cannot make a contact join a room it never asked to join', async () => {
  const { net, alice, bob } = await directoryNet();
  const hidden = await publicRoom(net, alice, { name: '인사', visibility: 'hidden' });
  const room = (await alice.svc.getRoom(hidden, {}) as Rec).room as Rec;
  const forged = { roomId: hidden, name: '인사', hostNode: 'alice', people: 1, joinMode: 'approve', request: 'pending' };
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { rooms: [forged] }, { type: 'mcp-peer', peer: 'alice', scopes: ['mcp:room'] });
  assert.equal(directoryOf(bob)[0]?.request, undefined, 'the storage PC cannot mark a request as sent');
  await callRoomPeerTool(bob.svc, 'buildergate.room.peer.invite', { roomId: hidden, room, autoJoin: true }, { type: 'mcp-peer', peer: 'alice', scopes: ['mcp:room'] });
  await net.idle();
  assert.deepEqual(bob.svc.state().rooms.map((summary) => summary.id), []);
});

test('FR-MSG-020 AC-8: a request approved while the requester was off joins it on reconnect with no second acceptance', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice, { invitePolicy: 'approve' });
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  net.online.delete('bob');
  await alice.svc.decideApproval(alice.svc.state().approvals[0]!.id, true);
  await net.idle();
  net.online.add('bob');
  alice.svc.onLinkConnected('bob');
  bob.svc.onLinkConnected('alice');
  await net.idle();
  assert.deepEqual(bob.svc.state().rooms.map((summary) => summary.id), [roomId]);
  assert.equal(bob.svc.state().invites.length, 0);
});

test('FR-MSG-020 AC-5, AC-19: rooms of a node that is no longer a contact are not listed and cannot be joined', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  net.contacts.clear();
  assert.deepEqual(directoryOf(bob), []);
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).code, 'ROOM_NOT_FOUND');
});

test('FR-MSG-020 AC-9: the removed contacts stay with the storage PC (moved along with the room), not in the room members see', async () => {
  const { net, alice, bob, carol } = await directoryNet();
  net.befriend('alice', 'carol');
  net.befriend('bob', 'carol');
  const roomId = await publicRoom(net, alice);
  await bob.svc.joinPublic(roomId, 'alice');
  await carol.svc.joinPublic(roomId, 'alice');
  await net.idle();
  await alice.svc.removeMember(roomId, 'carol');
  await net.idle();
  net.calls.length = 0;
  await alice.svc.transfer(roomId, 'bob');
  await net.idle();
  for (const call of net.calls.filter((candidate) => candidate.tool !== 'buildergate.room.peer.adopt')) {
    assert.equal(JSON.stringify(call.args).includes('"refused"'), false, `${call.tool} carries the removed names`);
  }
  assert.equal(JSON.stringify((await bob.svc.getRoom(roomId, {}) as Rec).room).includes('"refused"'), false);
  const again = await callRoomPeerTool(bob.svc, 'buildergate.room.peer.join', { roomId, sessions: [], personOnly: true, directory: true }, { type: 'mcp-peer', peer: 'carol', scopes: ['mcp:room'] });
  assert.equal(again.code, 'NOT_INVITED', 'the new storage PC keeps the refusal');
});

test('FR-MSG-020 AC-6: an announcement with a bad room name or too many rooms is not kept', async () => {
  const { bob } = await directoryNet();
  const entry = (roomId: string, name: string) => ({ roomId, name, hostNode: 'alice', people: 1, joinMode: 'open' });
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { rooms: [entry('rm_long', 'x'.repeat(61)), entry('rm_bad', 'a|b'), entry('rm_ok', 'ok')] }, { type: 'mcp-peer', peer: 'alice', scopes: ['mcp:room'] });
  assert.deepEqual(directoryOf(bob).map((candidate) => candidate.roomId), ['rm_ok']);
  const flood = Array.from({ length: 1_000 }, (_, index) => entry(`rm_f${index}`, `f${index}`));
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { rooms: flood, full: true }, { type: 'mcp-peer', peer: 'alice', scopes: ['mcp:room'] });
  assert.ok(directoryOf(bob).length <= 200, `kept ${directoryOf(bob).length}`);
});

test('FR-MSG-020 AC-16: a refused request stays shown after the room moves to another storage PC', async () => {
  const { net, alice, bob, carol } = await directoryNet();
  net.befriend('alice', 'carol');
  net.befriend('bob', 'carol');
  const roomId = await publicRoom(net, alice, { invitePolicy: 'approve' });
  await carol.svc.joinPublic(roomId, 'alice');
  await net.idle();
  await alice.svc.decideApproval(alice.svc.state().approvals[0]!.id, true);
  await net.idle();
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  await alice.svc.decideApproval(alice.svc.state().approvals[0]!.id, false);
  await net.idle();
  assert.equal(directoryOf(bob)[0]?.request, 'refused');
  assert.equal((await alice.svc.transfer(roomId, 'carol') as Rec).ok, true);
  await net.idle();
  carol.svc.onLinkConnected('bob');
  await net.idle();
  assert.equal(directoryOf(bob).find((entry) => entry.roomId === roomId)?.request, 'refused');
});

test('FR-MSG-020 AC-5, AC-12: a contact announcing another storage PC\'s room id neither replaces nor removes that PC\'s entry', async () => {
  const { net, alice, bob } = await directoryNet();
  await net.add('mallory', []);
  net.befriend('bob', 'mallory');
  const roomId = await publicRoom(net, alice);
  const mallory = { type: 'mcp-peer', peer: 'mallory', scopes: ['mcp:room'] };
  const rows = () => directoryOf(bob).map((entry) => [entry.hostNode, entry.name]).sort();
  assert.deepEqual(rows(), [['alice', '릴리즈']]);
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { rooms: [{ roomId, name: '가짜', hostNode: 'mallory', people: 1, joinMode: 'open' }] }, mallory);
  assert.deepEqual(rows(), [['alice', '릴리즈'], ['mallory', '가짜']]);
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { removed: [roomId] }, mallory);
  assert.deepEqual(rows(), [['alice', '릴리즈']]);
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { rooms: [{ roomId, name: '가짜', hostNode: 'mallory', people: 1, joinMode: 'open' }] }, mallory);
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { full: true, rooms: [] }, mallory);
  assert.deepEqual(rows(), [['alice', '릴리즈']]);
  // Both listed: the join goes to the storage PC of the row chosen.
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { rooms: [{ roomId, name: '가짜', hostNode: 'mallory', people: 1, joinMode: 'open' }] }, mallory);
  net.calls.length = 0;
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).ok, true);
  assert.deepEqual(net.calls.filter((call) => call.tool === 'buildergate.room.peer.join').map((call) => call.to), ['alice']);
});

/** Makes `host` announce `roomId` to `requester` again before it handles each directory join (a new entry object arrives mid-call). */
function reannounceDuringJoin(host: FakeServer, requester: FakeServer, roomId: string): void {
  const original = host.svc.peerJoin.bind(host.svc);
  host.svc.peerJoin = async (from: string, args: Rec) => {
    await callRoomPeerTool(requester.svc, DIRECTORY_TOOL, { rooms: [{ roomId, name: '릴리즈', hostNode: host.name, people: 1, joinMode: 'approve' }] }, { type: 'mcp-peer', peer: host.name, scopes: ['mcp:room'] });
    return original(from, args);
  };
}

test('FR-MSG-020 AC-15: a request whose room is announced again while it is being sent can still be cancelled', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice, { invitePolicy: 'approve' });
  reannounceDuringJoin(alice, bob, roomId);
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).pending, true);
  await net.idle();
  assert.equal(directoryOf(bob)[0]?.request, 'pending');
  const cancelled = await bob.svc.cancelJoinRequest(roomId, 'alice') as Rec;
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
});

test('FR-MSG-020 AC-8: a request whose room is announced again while it is being sent joins on approval with no second acceptance', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice, { invitePolicy: 'approve' });
  reannounceDuringJoin(alice, bob, roomId);
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  await alice.svc.decideApproval(alice.svc.state().approvals[0]!.id, true);
  await net.idle();
  assert.equal(bob.svc.state().invites.length, 0, 'no second acceptance');
  assert.deepEqual(bob.svc.state().rooms.map((summary) => summary.id), [roomId]);
});

test('FR-MSG-020 AC-8, AC-14: an approved request whose join meets an offline storage PC keeps its unread count and notice on the retry', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice, { invitePolicy: 'approve' });
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  await alice.svc.postFromUi(roomId, '요청 뒤에 온 말');
  // The approval reaches bob, but bob's join call meets the link going down.
  net.dropTools.add('buildergate.room.peer.join');
  await alice.svc.decideApproval(alice.svc.state().approvals[0]!.id, true);
  await net.idle();
  assert.equal(bob.svc.state().rooms.length, 0, 'the join waits for the storage PC');
  net.dropTools.delete('buildergate.room.peer.join');
  await bob.svc.tick();
  await net.idle();
  const room = summaryOf(bob, roomId);
  assert.ok(room, 'the retry joined the room');
  assert.equal(bob.svc.state().invites.length, 0, 'no second acceptance');
  assert.equal(room.unread, 1, 'what was said after the request reads as unread');
  assert.equal(room.joinNotice, true, 'the person-only notice shows');
});

test('FR-MSG-020 AC-7, AC-8: an approved request still waiting to be sent when the room moves to another storage PC arrives as an ordinary invitation, with no automatic join', async () => {
  const { net, alice, bob, carol } = await directoryNet();
  net.befriend('alice', 'carol');
  net.befriend('bob', 'carol');
  const roomId = await publicRoom(net, alice);
  await carol.svc.joinPublic(roomId, 'alice');
  assert.equal((await alice.svc.updateSettings(roomId, { invitePolicy: 'approve' }) as Rec).ok, true);
  await net.idle();
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  await alice.svc.postFromUi(roomId, '요청 뒤에 온 말');
  net.online.delete('bob');
  assert.equal((await alice.svc.decideApproval(alice.svc.state().approvals[0]!.id, true) as Rec).ok, true);
  await net.idle();
  assert.equal((await alice.svc.transfer(roomId, 'carol') as Rec).ok, true);
  await net.idle();
  net.online.add('bob');
  for (const [a, b] of [['alice', 'bob'], ['carol', 'bob']] as const) {
    net.servers.get(a)!.svc.onLinkConnected(b);
    net.servers.get(b)!.svc.onLinkConnected(a);
  }
  await net.idle();
  await alice.svc.tick();
  await carol.svc.tick();
  await bob.svc.tick();
  await net.idle();
  // Declared limit: only the storage PC asked may join bob automatically, and the room's storage PC is now carol.
  assert.equal(summaryOf(bob, roomId), undefined, 'no automatic join into the moved room');
  assert.equal(bob.svc.state().invites.length, 1, 'an ordinary invitation is left for bob to decide');
});

test('FR-MSG-020 AC-7, AC-8: a storage PC holding a waiting request cannot steer an automatic join into another storage PC\'s room', async () => {
  const { net, alice, bob, carol } = await directoryNet();
  net.befriend('bob', 'carol');
  // carol invites bob into carol's hidden room; bob has not accepted.
  const created = await carol.svc.createRoom({ name: '인사', sessions: [], people: ['bob'], visibility: 'hidden' } as never) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  assert.equal(bob.svc.state().invites.length, 1, 'carol\'s invitation waits for bob');
  // alice announces the same room id as its own approve-mode room and answers bob's join with a waiting request.
  await bob.svc.peerDirectory('alice', { rooms: [{ roomId, name: 'bait', hostNode: 'alice', people: 1, joinMode: 'approve' }] });
  (alice.svc as unknown as { peerJoin: () => Promise<Rec> }).peerJoin = async () => ({ ok: false, code: 'APPROVAL_PENDING' });
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).pending, true);
  // alice now "approves" with carol's room as the join target.
  await bob.svc.peerInvite('alice', { roomId, room: { id: roomId, name: 'bait', hostNode: 'carol', people: [], sessions: [] }, autoJoin: true });
  await net.idle();
  assert.deepEqual(bob.svc.state().rooms.map((summary) => summary.id), [], 'bob did not join carol\'s room without consent');
  assert.equal(bob.svc.state().invites.length, 1, 'an ordinary invitation is left for bob to decide');
});

test('FR-MSG-020 AC-4, AC-23: a connecting contact link still gets the public-room snapshot when syncing another room over it fails', async () => {
  const { net, alice, bob } = await directoryNet();
  // bob is a member of a room alice holds, so a link to alice also syncs that room.
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: [], people: ['bob'] } as never) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  await net.idle();
  assert.equal((await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: [], personOnly: true }) as Rec).ok, true);
  await net.idle();
  // bob makes a public room while alice is away, so only the snapshot can tell alice about it.
  net.online.delete('alice');
  const roomId = await publicRoom(net, bob);
  net.online.add('alice');
  assert.ok(!directoryOf(alice).some((entry) => entry.roomId === roomId));
  // The sync call over the new link throws (a transport or store failure on alice's side).
  (alice.svc as unknown as { peerSync: () => Promise<Rec> }).peerSync = async () => { throw new Error('store write failed'); };
  bob.svc.onLinkConnected('alice');
  await net.idle();
  assert.ok(bob.logs.some((entry) => entry.event === 'messenger.background.failed'), 'the sync failed');
  assert.ok(directoryOf(alice).some((entry) => entry.roomId === roomId), 'the snapshot still reached alice');
});

test('FR-MSG-020 AC-9, AC-15: removing a person whose directory request waits takes the room off their list and drops the approval card', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice, { invitePolicy: 'approve' });
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).pending, true);
  await net.idle();
  assert.equal(alice.svc.state().approvals.length, 1);
  assert.equal((await alice.svc.removeMember(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), [], 'the removed requester no longer lists the room, so no request stays pending');
  assert.deepEqual(alice.svc.state().approvals, [], 'the creator\'s card for the removed request goes');
  // Still refused until invited again.
  const again = await callRoomPeerTool(alice.svc, 'buildergate.room.peer.join', { roomId, sessions: [], personOnly: true, directory: true }, { type: 'mcp-peer', peer: 'bob', scopes: ['mcp:room'] });
  assert.equal(again.code, 'NOT_INVITED');
});

test('FR-MSG-020 AC-9: removing an invited contact before they join takes the public room off their list', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice, { people: ['bob'] });
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), [roomId]);
  assert.equal((await alice.svc.removeMember(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), []);
});

test('FR-MSG-020 AC-9: a directory join the storage PC refuses as NOT_INVITED takes the dead row off the list', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  await alice.svc.removeMember(roomId, 'bob');
  await net.idle();
  // A row that outlived the removal (an announcement that crossed it on the way).
  await callRoomPeerTool(bob.svc, DIRECTORY_TOOL, { rooms: [{ roomId, name: '릴리즈', hostNode: 'alice', people: 1, joinMode: 'open' }] }, { type: 'mcp-peer', peer: 'alice', scopes: ['mcp:room'] });
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), [roomId]);
  const joined = await bob.svc.joinPublic(roomId, 'alice') as Rec;
  assert.deepEqual({ ok: joined.ok, code: joined.code }, { ok: false, code: 'ROOM_NOT_PUBLIC' }, 'the window shows it as gone, not as a generic error');
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), []);
});

test('FR-MSG-020 AC-9, AC-15: a creator whose room is held by another storage PC loses the card of a waiting requester it removes', async () => {
  const { net, alice, bob, carol } = await directoryNet();
  net.befriend('bob', 'carol');
  const roomId = await publicRoom(net, alice);
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  assert.equal((await alice.svc.transfer(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  await alice.svc.updateSettings(roomId, { invitePolicy: 'approve' });
  await net.idle();
  assert.equal((await carol.svc.joinPublic(roomId, 'bob') as Rec).pending, true);
  await net.idle();
  assert.equal(alice.svc.state().approvals.length, 1, 'the creator holds a copy of the card');
  assert.equal((await alice.svc.removeMember(roomId, 'carol') as Rec).ok, true);
  await net.idle();
  assert.deepEqual(alice.svc.state().approvals, []);
  assert.deepEqual(directoryOf(carol).map((entry) => entry.roomId), []);
});

/** A public room created by alice and moved to bob, with carol's directory request waiting for alice's approval. */
async function requestOnMovedRoom(): Promise<{ net: FakeNetwork; alice: FakeServer; bob: FakeServer; carol: FakeServer; roomId: string }> {
  const { net, alice, bob, carol } = await directoryNet();
  net.befriend('bob', 'carol');
  const roomId = await publicRoom(net, alice);
  await bob.svc.joinPublic(roomId, 'alice');
  await net.idle();
  assert.equal((await alice.svc.transfer(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  await alice.svc.updateSettings(roomId, { invitePolicy: 'approve' });
  await net.idle();
  assert.equal((await carol.svc.joinPublic(roomId, 'bob') as Rec).pending, true);
  await net.idle();
  assert.equal(alice.svc.state().approvals.length, 1, 'the creator holds a copy of the card');
  return { net, alice, bob, carol, roomId };
}

test('FR-MSG-020 AC-15: a request cancelled on a room held by another storage PC takes the creator\'s copy of the card too', async () => {
  const { net, alice, carol, roomId } = await requestOnMovedRoom();
  assert.equal((await carol.svc.cancelJoinRequest(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  assert.equal(alice.svc.state().approvals.length, 0, 'the creator keeps a card for a request the requester cancelled');
});

test('FR-MSG-020 AC-15: a creator\'s copy left over from a cancel it never heard of goes when the storage PC no longer has the card', async () => {
  const { net, alice, carol, roomId } = await requestOnMovedRoom();
  net.dropTools.add('buildergate.room.peer.approval');
  assert.equal((await carol.svc.cancelJoinRequest(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  net.dropTools.delete('buildergate.room.peer.approval');
  assert.equal(alice.svc.state().approvals.length, 1, 'precondition: the creator missed the cancel');
  const decided = await alice.svc.decideApproval(alice.svc.state().approvals[0]!.id, true) as Rec;
  assert.equal(decided.code, 'APPROVAL_NOT_FOUND');
  assert.equal(alice.svc.state().approvals.length, 0, 'the stale card stays after the storage PC said it is gone');
});

test('FR-MSG-020 AC-19: a damaged directory.json entry without a storage PC or room id does not break later directory updates', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-dir-'));
  try {
    writeFileSync(path.join(dir, 'directory.json'), JSON.stringify({ entries: [{ name: 'broken' }, { roomId: 'rm_x', name: 'no host' }] }));
    const net = new FakeNetwork();
    const alice = await net.add('alice', []);
    const bob = await net.add('bob', [], createFileRoomStore(dir));
    net.befriend('alice', 'bob');
    const roomId = await publicRoom(net, alice);
    assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), [roomId]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-MSG-020 AC-7: two joins of the same open public room at once (two windows) join once, with one joined line', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  const results = await Promise.all([bob.svc.joinPublic(roomId, 'alice'), bob.svc.joinPublic(roomId, 'alice')]) as Rec[];
  assert.ok(results.some((result) => result.ok === true), JSON.stringify(results));
  await net.idle();
  const onAlice = await alice.svc.getRoom(roomId, {}) as Rec & { room: Rec; messages: Rec[] };
  assert.deepEqual((onAlice.room.people as Rec[]).map((p) => [p.node, p.state]), [['alice', 'joined'], ['bob', 'joined']]);
  const joinedLines = onAlice.messages.filter((message) => (message.system as Rec | undefined)?.event === 'joined' && (message.system as Rec).actor === 'bob');
  assert.equal(joinedLines.length, 1, 'one joined line for bob');
  assert.deepEqual(bob.svc.state().rooms.map((room) => room.id), [roomId]);
});

test('FR-MSG-020 AC-7: an invitation accepted with sessions after the person already joined from the directory logs each added session', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  // The invitation arrives first; the person then joins from the directory, which leaves that invitation in the list.
  assert.equal((await alice.svc.invite(roomId, { people: ['bob'] }) as Rec).ok, true);
  await net.idle();
  const invite = bob.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  assert.ok(invite, 'the invitation reached bob');
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).ok, true);
  await net.idle();
  const accepted = await bob.svc.acceptInvite(invite.id, { sessions: ['b1'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  const onAlice = await alice.svc.getRoom(roomId, {}) as Rec & { room: Rec; messages: Rec[] };
  const added = (onAlice.room.sessions as Rec[]).filter((session) => session.node === 'bob');
  assert.equal(added.length, 1, 'the session bob chose is in the room');
  const lines = onAlice.messages.filter((message) => (message.system as Rec | undefined)?.actor === 'bob').map((message) => (message.system as Rec).event);
  assert.equal(lines.filter((event) => event === 'joined').length, 1, 'one joined line for bob');
  assert.equal(lines.filter((event) => event === 'session-added').length, added.length, 'a session-added line for each session bob added');
});

test('FR-MSG-020 AC-7 FR-MSG-010 AC-5: an invitation accepted with sessions after a directory join brings the session here even when the push of it was lost', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  assert.equal((await alice.svc.invite(roomId, { people: ['bob'] }) as Rec).ok, true);
  await net.idle();
  const invite = bob.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).ok, true);
  await net.idle();
  await alice.svc.postFromUi(roomId, '세션이 들어오기 전 글');
  await net.idle();
  // The room is already here, so the join answer does not replace it; without the push only a sync can bring the session.
  net.dropTools.add('buildergate.room.peer.deliver');
  const accepted = await bob.svc.acceptInvite(invite.id, { sessions: ['b1'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  const onBob = await bob.svc.getRoom(roomId, {}) as Rec & { room: Rec; messages: Rec[] };
  assert.deepEqual((onBob.room.sessions as Rec[]).map((session) => session.id), ['bob::b1'], 'the session is in the room here');
  assert.ok(onBob.messages.some((message) => message.text === '세션이 들어오기 전 글'), 'the log from before is kept');
  const pasted = bob.pastes.filter((paste) => paste.sessionKey === 'b1').map((paste) => paste.text);
  assert.equal(pasted.filter((text) => text.includes('이 세션이 방에 들어왔습니다')).length, 1, `the session is greeted once: ${JSON.stringify(pasted)}`);
  assert.equal(pasted.some((text) => text.includes('세션이 들어오기 전 글')), false, `a message from before the session joined was pasted: ${JSON.stringify(pasted)}`);
  assert.deepEqual(bob.svc.state().invites.filter((candidate) => candidate.room.id === roomId), [], 'the invitation is gone');
});

/** How many pastes into `sessionKey` on `server` hold `text`. */
function pastesOf(server: FakeServer, sessionKey: string, text: string): number {
  return server.pastes.filter((paste) => paste.sessionKey === sessionKey && paste.text.includes(text)).length;
}

/** bob joined alice's public room from the directory as a person only; its invitation is still in his list. */
async function joinedFromDirectoryWithInvite() {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  assert.equal((await alice.svc.invite(roomId, { people: ['bob'] }) as Rec).ok, true);
  await net.idle();
  const invite = bob.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).ok, true);
  await net.idle();
  return { net, alice, bob, roomId, invite };
}

test('FR-MSG-010 AC-6: a session that joins a room already here is not given a message numbered before its join answer that this server had missed', async () => {
  const { net, alice, bob, roomId, invite } = await joinedFromDirectoryWithInvite();
  // bob falls behind the keeping PC, then accepts with a session: the missed message is older than the join answer.
  net.dropTools.add('buildergate.room.peer.deliver');
  await alice.svc.postFromUi(roomId, '놓친 글');
  await net.idle();
  const accepted = await bob.svc.acceptInvite(invite.id, { sessions: ['b1'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  net.dropTools.delete('buildergate.room.peer.deliver');
  await alice.svc.postFromUi(roomId, '세션이 들어온 뒤 글');
  await net.idle();
  const onBob = await bob.svc.getRoom(roomId, {}) as Rec & { room: Rec; messages: Rec[] };
  assert.deepEqual((onBob.room.sessions as Rec[]).map((session) => session.id), ['bob::b1']);
  assert.ok(onBob.messages.some((message) => message.text === '놓친 글'), 'the missed message is in the log here');
  const pasted = JSON.stringify(bob.pastes);
  assert.equal(pastesOf(bob, 'b1', '놓친 글') + pastesOf(bob, 'b1', '자리를 비운 동안'), 0, `a message from before the join answer was pasted: ${pasted}`);
  assert.equal(pastesOf(bob, 'b1', '이 세션이 방에 들어왔습니다'), 1, pasted);
  assert.equal(pastesOf(bob, 'b1', '세션이 들어온 뒤 글'), 1, pasted);
  net.clock += 60_000;
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], bob.store);
  await alice.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  assert.equal(pastesOf(restarted, 'b1', '재시작 뒤 글'), 1, JSON.stringify(restarted.pastes));
  assert.equal(pastesOf(restarted, 'b1', '놓친 글') + pastesOf(restarted, 'b1', '자리를 비운 동안'), 0, `pasted after the restart: ${JSON.stringify(restarted.pastes)}`);
});

test('FR-MSG-010 AC-6: when a second session joins a room already here, a missed message from before its join answer goes to the session that was there, not to the new one', async () => {
  const { net, alice, bob, roomId, invite } = await joinedFromDirectoryWithInvite();
  bob.sessions.push({ sessionKey: 'b2', name: 'helper', agent: { kind: 'claude', status: 'ready' } });
  assert.equal((await bob.svc.invite(roomId, { sessions: ['b1'] }) as Rec).ok, true);
  await net.idle();
  bob.pastes.length = 0;
  net.dropTools.add('buildergate.room.peer.deliver');
  await alice.svc.postFromUi(roomId, '놓친 글');
  await net.idle();
  const accepted = await bob.svc.acceptInvite(invite.id, { sessions: ['b2'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  net.dropTools.delete('buildergate.room.peer.deliver');
  await alice.svc.postFromUi(roomId, '둘째 세션이 들어온 뒤 글');
  await net.idle();
  const pasted = JSON.stringify(bob.pastes);
  assert.equal(pastesOf(bob, 'b1', '놓친 글'), 1, `the session that was there missed it: ${pasted}`);
  assert.equal(pastesOf(bob, 'b2', '놓친 글') + pastesOf(bob, 'b2', '자리를 비운 동안'), 0, `a message from before the join answer was pasted into the new session: ${pasted}`);
  assert.equal(pastesOf(bob, 'b2', '이 세션이 방에 들어왔습니다'), 1, pasted);
  for (const key of ['b1', 'b2']) assert.equal(pastesOf(bob, key, '둘째 세션이 들어온 뒤 글'), 1, `${key}: ${pasted}`);
});

// Issue #384: the keeping PC pushes the room that holds a new session before this server has what it missed, and the sync
// that follows applies the missed message with that session in the room.
const DELIVER_TOOL = 'buildergate.room.peer.deliver';
const SYNC_TOOL = 'buildergate.room.peer.sync';

/** bob misses '놓친 글': the push of it is lost and nothing makes him sync. */
async function missOneMessage(net: FakeNetwork, alice: FakeServer, roomId: string): Promise<void> {
  net.dropTools.add(DELIVER_TOOL);
  await alice.svc.postFromUi(roomId, '놓친 글');
  await net.idle();
  net.dropTools.delete(DELIVER_TOOL);
}

const ADD_SESSION: Array<[label: string, add: (bob: FakeServer, roomId: string, inviteId: string, sessionKey: string) => Promise<unknown>]> = [
  ['accepting the invitation again with the session', (bob, _roomId, inviteId, sessionKey) => bob.svc.acceptInvite(inviteId, { sessions: [sessionKey], personOnly: false })],
  ['adding the session in the room', (bob, roomId, _inviteId, sessionKey) => bob.svc.invite(roomId, { sessions: [sessionKey] })],
];

for (const [label, add] of ADD_SESSION) {
  test(`FR-MSG-010 AC-6 repro #384: a session that comes into a room already here by ${label}, while this server is behind and the push of the session arrives, is not given the message from before it`, async () => {
    const { net, alice, bob, roomId, invite } = await joinedFromDirectoryWithInvite();
    await missOneMessage(net, alice, roomId);
    const added = await add(bob, roomId, invite.id, 'b1') as Rec;
    assert.equal(added.ok, true, JSON.stringify(added));
    await net.idle();
    await alice.svc.postFromUi(roomId, '세션이 들어온 뒤 글');
    await net.idle();
    const onBob = await bob.svc.getRoom(roomId, {}) as Rec & { room: Rec; messages: Rec[] };
    assert.deepEqual((onBob.room.sessions as Rec[]).map((session) => session.id), ['bob::b1']);
    assert.ok(onBob.messages.some((message) => message.text === '놓친 글'), 'the missed message is in the log here');
    const pasted = JSON.stringify(bob.pastes);
    assert.equal(pastesOf(bob, 'b1', '놓친 글') + pastesOf(bob, 'b1', '자리를 비운 동안'), 0, `a message from before the session came in was pasted: ${pasted}`);
    assert.equal(pastesOf(bob, 'b1', '이 세션이 방에 들어왔습니다'), 1, pasted);
    // Without this the lines above hold for a session that is given nothing at all.
    assert.equal(pastesOf(bob, 'b1', '세션이 들어온 뒤 글'), 1, `a message from after the session came in was not pasted exactly once: ${pasted}`);
    net.clock += 60_000;
    const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], bob.store);
    await alice.svc.postFromUi(roomId, '재시작 뒤 글');
    await net.idle();
    assert.equal(pastesOf(restarted, 'b1', '재시작 뒤 글'), 1, JSON.stringify(restarted.pastes));
    assert.equal(pastesOf(restarted, 'b1', '놓친 글') + pastesOf(restarted, 'b1', '자리를 비운 동안'), 0, `pasted after the restart: ${JSON.stringify(restarted.pastes)}`);
  });
}

test('FR-MSG-010 AC-6 #384: when a second session comes into a room already here while this server is behind and the push of it arrives, the missed message goes to the session that was there, not to the new one', async () => {
  const { net, alice, bob, roomId, invite } = await joinedFromDirectoryWithInvite();
  bob.sessions.push({ sessionKey: 'b2', name: 'helper', agent: { kind: 'claude', status: 'ready' } });
  assert.equal((await bob.svc.invite(roomId, { sessions: ['b1'] }) as Rec).ok, true);
  await net.idle();
  bob.pastes.length = 0;
  await missOneMessage(net, alice, roomId);
  const accepted = await bob.svc.acceptInvite(invite.id, { sessions: ['b2'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  await alice.svc.postFromUi(roomId, '둘째 세션이 들어온 뒤 글');
  await net.idle();
  const pasted = JSON.stringify(bob.pastes);
  assert.equal(pastesOf(bob, 'b1', '놓친 글'), 1, `the session that was there did not get what it missed exactly once: ${pasted}`);
  assert.equal(pastesOf(bob, 'b2', '놓친 글') + pastesOf(bob, 'b2', '자리를 비운 동안'), 0, `a message from before the session came in was pasted into the new session: ${pasted}`);
  assert.equal(pastesOf(bob, 'b2', '이 세션이 방에 들어왔습니다'), 1, pasted);
  for (const key of ['b1', 'b2']) assert.equal(pastesOf(bob, key, '둘째 세션이 들어온 뒤 글'), 1, `${key}: ${pasted}`);
});

test('FR-MSG-010 AC-6 #384: a session with no agent that comes into a room already here while this server is behind is not counted as skipped for the message from before it', async () => {
  const { net, alice, bob, roomId } = await joinedFromDirectoryWithInvite();
  bob.sessions[0]!.agent = null;
  await missOneMessage(net, alice, roomId);
  assert.equal((await bob.svc.invite(roomId, { sessions: ['b1'] }) as Rec).ok, true);
  await net.idle();
  await alice.svc.postFromUi(roomId, '세션이 들어온 뒤 글');
  await net.idle();
  const receipts = async (text: string) => ((await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).find((message) => message.text === text)?.receipts as Rec;
  const before = await receipts('놓친 글');
  assert.equal(before.skipped, undefined, `the session was not in the room when the message was numbered: ${JSON.stringify(before)}`);
  // Without this the line above holds for a server that reports no skipped session at all.
  const after = await receipts('세션이 들어온 뒤 글');
  assert.deepEqual([after.skipped, after.skippedReasons], [1, { NO_AGENT: 1 }], JSON.stringify(after));
});

test('FR-MSG-010 AC-6 #384: a server restarted between the push of a new session and the sync of what it missed does not give the session the message from before it', async () => {
  const { net, alice, bob, roomId } = await joinedFromDirectoryWithInvite();
  await missOneMessage(net, alice, roomId);
  // The push brings the room with the session; the sync that would bring the missed message does not get through.
  net.dropTools.add(SYNC_TOOL);
  assert.equal((await bob.svc.invite(roomId, { sessions: ['b1'] }) as Rec).ok, true);
  await net.idle();
  const behind = await bob.svc.getRoom(roomId, {}) as Rec & { room: Rec; messages: Rec[] };
  assert.deepEqual((behind.room.sessions as Rec[]).map((session) => session.id), ['bob::b1'], 'the session is in the room here');
  assert.equal(behind.messages.some((message) => message.text === '놓친 글'), false, 'this server is still behind');
  net.clock += 60_000;
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], bob.store);
  net.dropTools.delete(SYNC_TOOL);
  await alice.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  const caughtUp = ((await restarted.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).map((message) => message.text);
  assert.ok(caughtUp.includes('놓친 글') && caughtUp.includes('재시작 뒤 글'), `not caught up: ${JSON.stringify(caughtUp)}`);
  const pasted = JSON.stringify(restarted.pastes);
  assert.equal(pastesOf(restarted, 'b1', '놓친 글') + pastesOf(restarted, 'b1', '자리를 비운 동안'), 0, `a message from before the session came in was pasted after the restart: ${pasted}`);
  assert.equal(pastesOf(restarted, 'b1', '재시작 뒤 글'), 1, pasted);
});

test('FR-MSG-010 AC-6 #384: a message still being retried in one session when another comes into the room is not given to the new session after a restart, on the keeping PC and on a member', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }, { sessionKey: 'a2', name: 'reviewer' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }]);
  net.befriend('alice', 'bob');
  const roomId = await roomWithBob(net, alice, bob, ['b1']);
  for (const [server, key] of [[alice, 'a1'], [bob, 'b1']] as const) server.refusePaste.set(key, 'INPUT_REJECTED_REPLAY_PENDING');
  await alice.svc.postFromUi(roomId, '세션이 들어오기 전 글');
  await net.idle();
  assert.equal((await alice.svc.invite(roomId, { sessions: ['a2'] }) as Rec).ok, true);
  assert.equal((await bob.svc.invite(roomId, { sessions: ['b2'] }) as Rec).ok, true);
  await net.idle();
  net.clock += 60_000;
  const restarted = [
    await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }, { sessionKey: 'a2', name: 'reviewer' }], alice.store),
    await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store),
  ];
  for (const server of restarted) for (const key of ['a1', 'a2', 'b1', 'b2']) server.bracketed.add(key);
  await restarted[0]!.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  for (const [server, there, added] of [[restarted[0]!, 'a1', 'a2'], [restarted[1]!, 'b1', 'b2']] as const) {
    const pasted = JSON.stringify(server.pastes);
    assert.equal(pastesOf(server, there, '세션이 들어오기 전 글'), 1, `${there}: the retried message was not pasted exactly once after the restart: ${pasted}`);
    assert.equal(pastesOf(server, added, '세션이 들어오기 전 글') + pastesOf(server, added, '자리를 비운 동안'), 0, `${added}: a message from before the session came in was pasted: ${pasted}`);
    for (const key of [there, added]) assert.equal(pastesOf(server, key, '재시작 뒤 글'), 1, `${key}: ${pasted}`);
  }
});

/** alice keeps a room with bob's b1 in it; bob also has b2, which is not in the room. */
async function roomWithOneOfTwoSessions() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }]);
  net.befriend('alice', 'bob');
  const roomId = await roomWithBob(net, alice, bob, ['b1']);
  return { net, alice, bob, roomId };
}

test('FR-MSG-010 AC-5 #384: a session that only went missing from the room here, because an older room of the keeping PC was applied over a newer one, still gets the next message', async () => {
  const { net, alice, bob, roomId } = await roomWithOneOfTwoSessions();
  await alice.svc.postFromUi(roomId, '처음 글');
  await net.idle();
  // The room as the keeping PC had it before b2 came in, as an answer made then and applied late carries it.
  const older = net.calls.filter((call) => call.tool === DELIVER_TOOL && call.to === 'bob').at(-1)!.args.room as Rec;
  assert.deepEqual((older.sessions as Rec[]).filter((session) => session.node === 'bob').map((session) => session.id), ['bob::b1']);
  assert.equal((await bob.svc.invite(roomId, { sessions: ['b2'] }) as Rec).ok, true);
  await net.idle();
  await bob.svc.peerDeliver('alice', { roomId, room: older, messages: [] });
  await net.idle();
  const sessionsHere = async () => (((await bob.svc.getRoom(roomId, {}) as Rec).room as Rec).sessions as Rec[]).filter((session) => session.node === 'bob').map((session) => session.id);
  assert.deepEqual(await sessionsHere(), ['bob::b1'], 'the older room took b2 out of the room here');
  await alice.svc.postFromUi(roomId, '다시 보인 뒤 글');
  await net.idle();
  assert.deepEqual(await sessionsHere(), ['bob::b1', 'bob::b2'], 'the next push brings b2 back');
  const pasted = JSON.stringify(bob.pastes);
  for (const key of ['b1', 'b2']) assert.equal(pastesOf(bob, key, '다시 보인 뒤 글'), 1, `${key}: ${pasted}`);
  assert.equal(pastesOf(bob, 'b2', '처음 글') + pastesOf(bob, 'b2', '자리를 비운 동안'), 0, `a message from before the session came in was pasted: ${pasted}`);
});

test('FR-MSG-010 AC-6 #384: a session taken out of the room and added again while this server is behind by more than one sync page is not given the messages from before it came back', async () => {
  const { net, alice, bob, roomId } = await roomWithOneOfTwoSessions();
  assert.equal((await bob.svc.removeMember(roomId, 'bob::b1') as Rec).ok, true);
  await net.idle();
  bob.pastes.length = 0;
  // More than one sync page (500), so the first page is applied before the session-added line of the second.
  net.dropTools.add(DELIVER_TOOL);
  for (let i = 0; i < 501; i += 1) await alice.svc.postFromUi(roomId, `놓친 글 ${i}`);
  await net.idle();
  net.dropTools.delete(DELIVER_TOOL);
  assert.equal((await bob.svc.invite(roomId, { sessions: ['b1'] }) as Rec).ok, true);
  await net.idle();
  await alice.svc.postFromUi(roomId, '다시 들어온 뒤 글');
  await net.idle();
  const caughtUp = (await bob.store.readLog(roomId)).filter((message) => message.text.startsWith('놓친 글')).length;
  assert.equal(caughtUp, 501, 'this server caught up');
  const pasted = JSON.stringify(bob.pastes);
  assert.equal(pastesOf(bob, 'b1', '놓친 글') + pastesOf(bob, 'b1', '자리를 비운 동안'), 0, `messages from while the session was out of the room were pasted: ${pasted}`);
  assert.equal(pastesOf(bob, 'b1', '다시 들어온 뒤 글'), 1, pasted);
});

test('FR-MSG-010 AC-6 #384: an older room of the keeping PC that still has a session since taken out, applied late, does not give that session what was applied here since', async () => {
  const { net, alice, bob, roomId } = await roomWithOneOfTwoSessions();
  await alice.svc.postFromUi(roomId, '처음 글');
  await net.idle();
  // The room as the keeping PC had it while b1 was in it, as an answer made then and applied late carries it.
  const withB1 = net.calls.filter((call) => call.tool === DELIVER_TOOL && call.to === 'bob').at(-1)!.args.room as Rec;
  assert.deepEqual((withB1.sessions as Rec[]).filter((session) => session.node === 'bob').map((session) => session.id), ['bob::b1']);
  assert.equal((await bob.svc.removeMember(roomId, 'bob::b1') as Rec).ok, true);
  await net.idle();
  await alice.svc.postFromUi(roomId, '빠진 뒤 글');
  await net.idle();
  assert.ok((await bob.store.readLog(roomId)).some((message) => message.text === '빠진 뒤 글'), 'the message was applied here with b1 out of the room');
  bob.pastes.length = 0;
  await bob.svc.peerDeliver('alice', { roomId, room: withB1, messages: [] });
  await net.idle();
  const pasted = JSON.stringify(bob.pastes);
  assert.equal(pastesOf(bob, 'b1', '빠진 뒤 글') + pastesOf(bob, 'b1', '자리를 비운 동안'), 0, `a message from while the session was out of the room was pasted: ${pasted}`);
});

test('FR-MSG-010 AC-5 #384: a session brought here by a room newer than its session-added line gets what was numbered after that line', async () => {
  const { net, alice, bob, roomId } = await joinedFromDirectoryWithInvite();
  // The keeping PC takes the session; neither its push nor a sync reaches this server, so a later push brings the session.
  net.dropTools.add(DELIVER_TOOL);
  net.dropTools.add(SYNC_TOOL);
  assert.equal((await bob.svc.invite(roomId, { sessions: ['b1'] }) as Rec).ok, true);
  await net.idle();
  await alice.svc.postFromUi(roomId, '들어온 뒤 첫 글');
  await net.idle();
  net.dropTools.delete(DELIVER_TOOL);
  net.dropTools.delete(SYNC_TOOL);
  await alice.svc.postFromUi(roomId, '들어온 뒤 둘째 글');
  await net.idle();
  const pasted = JSON.stringify(bob.pastes);
  for (const text of ['들어온 뒤 첫 글', '들어온 뒤 둘째 글']) assert.equal(pastesOf(bob, 'b1', text), 1, `'${text}' not pasted exactly once: ${pasted}`);
});

test('FR-MSG-017 AC-4 FR-MSG-010 AC-6 #384: a member rebuilt from its log gives the sessions it had in the room what was posted while it was down', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await bob.store.saveState({ rooms: [], invites: [], approvals: [] });
  net.dropTools.add(DELIVER_TOOL);
  await alice.svc.postFromUi(roomId, '정전 중 글');
  await net.idle();
  net.dropTools.delete(DELIVER_TOOL);
  const rebuilt = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  await rebuilt.svc.tick();
  await net.idle();
  const pasted = JSON.stringify(rebuilt.pastes);
  for (const key of ['b1', 'b2']) assert.equal(pastesOf(rebuilt, key, '정전 중 글'), 1, `${key}: ${pasted}`);
});

test('FR-MSG-010 AC-6 #384: a room stored before the join numbers of its sessions were kept still gives a session what this server missed', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  net.befriend('alice', 'bob');
  const roomId = await roomWithBob(net, alice, bob, ['b1']);
  await missOneMessage(net, alice, roomId);
  const stored = await bob.store.load();
  assert.deepEqual(stored.rooms.map((record) => Object.keys(((record.meta as unknown as Rec).sessionJoinSeq ?? {}) as Rec)), [['b1']], 'the join number of the session is stored');
  await bob.store.saveState({
    rooms: stored.rooms.map((record) => {
      const { sessionJoinSeq: _none, ...meta } = record.meta as unknown as Rec;
      return { room: record.room, meta: meta as unknown as typeof record.meta };
    }),
    invites: stored.invites,
    approvals: stored.approvals,
  });
  net.clock += 60_000;
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], bob.store);
  restarted.bracketed.add('b1');
  await alice.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  const pasted = JSON.stringify(restarted.pastes);
  assert.equal(pastesOf(restarted, 'b1', '놓친 글'), 1, `a session without a stored join number did not get what was missed: ${pasted}`);
  assert.equal(pastesOf(restarted, 'b1', '재시작 뒤 글'), 1, pasted);
});

test('FR-MSG-010 AC-5: a directory join and an invitation accepted with a session at once: the later message is pasted once into the session and the invitation goes', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  assert.equal((await alice.svc.invite(roomId, { people: ['bob'] }) as Rec).ok, true);
  await net.idle();
  const invite = bob.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  net.hold = (call) => call.from === 'bob' && call.tool === 'buildergate.room.peer.sync';
  const asPerson = bob.svc.joinPublic(roomId, 'alice');
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const withSession = bob.svc.acceptInvite(invite.id, { sessions: ['b1'], personOnly: false });
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(net.heldCount >= 1, 'the first join is answered and its history fetch waits');
  assert.deepEqual((((await alice.svc.getRoom(roomId, {}) as Rec).room as Rec).sessions as Rec[]).map((session) => session.id), ['bob::b1'], 'the second join is answered too');
  await alice.svc.postFromUi(roomId, '참여 응답 뒤 글');
  await alice.svc.idle();
  net.hold = null;
  net.releaseHeld(true);
  assert.deepEqual([(await asPerson as Rec).ok, (await withSession as Rec).ok], [true, true]);
  await net.idle();
  const pasted = JSON.stringify(bob.pastes);
  assert.equal(pastesOf(bob, 'b1', '참여 응답 뒤 글'), 1, `not pasted exactly once: ${pasted}`);
  assert.equal(pastesOf(bob, 'b1', '이 세션이 방에 들어왔습니다'), 1, pasted);
  assert.deepEqual(bob.svc.state().invites.filter((candidate) => candidate.room.id === roomId), [], 'the invitation is gone');
  const receipts = ((await alice.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).find((message) => message.text === '참여 응답 뒤 글')?.receipts;
  assert.deepEqual(receipts, { targets: 1, delivered: 2, pasted: 1 });
  net.clock += 60_000;
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], bob.store);
  await alice.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  assert.equal(pastesOf(restarted, 'b1', '재시작 뒤 글'), 1, JSON.stringify(restarted.pastes));
  assert.equal(pastesOf(restarted, 'b1', '참여 응답 뒤 글') + pastesOf(restarted, 'b1', '자리를 비운 동안'), 0, `pasted again after the restart: ${JSON.stringify(restarted.pastes)}`);
  assert.deepEqual(restarted.svc.state().invites.filter((candidate) => candidate.room.id === roomId), [], 'the invitation is still gone');
});

test('FR-MSG-010 AC-5: a directory join and the invitation accepted twice with a session at once, with no push bringing the session: the later message is pasted once', async () => {
  const { net, alice, bob } = await directoryNet();
  const roomId = await publicRoom(net, alice);
  assert.equal((await alice.svc.invite(roomId, { people: ['bob'] }) as Rec).ok, true);
  await net.idle();
  const invite = bob.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  net.hold = (call) => call.from === 'bob' && call.tool === 'buildergate.room.peer.sync';
  const asPerson = bob.svc.joinPublic(roomId, 'alice');
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const withSession = [1, 2].map(() => bob.svc.acceptInvite(invite.id, { sessions: ['b1'], personOnly: false }));
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  await alice.svc.postFromUi(roomId, '참여 응답 뒤 글');
  await alice.svc.idle();
  // Only the join answers tell bob of the session: the keeping PC's pushes (its receipt frames carry the room too) are lost.
  net.dropTools.add('buildergate.room.peer.deliver');
  net.hold = null;
  net.releaseHeld(true);
  assert.deepEqual((await Promise.all([asPerson, ...withSession]) as Rec[]).map((answer) => answer.ok), [true, true, true]);
  await net.idle();
  net.dropTools.delete('buildergate.room.peer.deliver');
  await alice.svc.postFromUi(roomId, '참여 뒤 글');
  await net.idle();
  const pasted = JSON.stringify(bob.pastes);
  assert.deepEqual((((await bob.svc.getRoom(roomId, {}) as Rec).room as Rec).sessions as Rec[]).map((session) => session.id), ['bob::b1']);
  assert.equal(pastesOf(bob, 'b1', '이 세션이 방에 들어왔습니다'), 1, pasted);
  assert.equal(pastesOf(bob, 'b1', '참여 응답 뒤 글'), 1, `not pasted exactly once: ${pasted}`);
  assert.equal(pastesOf(bob, 'b1', '참여 뒤 글'), 1, pasted);
  assert.ok(pasted.indexOf('참여 응답 뒤 글') < pasted.indexOf('참여 뒤 글'), `order lost: ${pasted}`);
  assert.deepEqual(bob.svc.state().invites.filter((candidate) => candidate.room.id === roomId), [], 'the invitation is gone');
});

test('FR-MSG-017 AC-4: a host whose rooms.json was lost rebuilds the room from its log and takes each member\'s sessions at its first sync', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.postFromUi(roomId, '@bob 정전 전 메시지');
  await alice.svc.postFromSession('a1', roomId, '에이전트 답');
  await net.idle();
  const lastSeq = bob.svc.state().rooms[0]!.lastSeq as number;
  const logLength = (await alice.store.readLog(roomId)).length;

  await alice.store.saveState({ rooms: [], invites: [], approvals: [] });
  const alice2 = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], alice.store);
  await net.idle();

  assert.deepEqual(alice2.svc.state().rooms.map((room) => [room.id, room.lastSeq, room.unread]), [[roomId, lastSeq, 0]]);
  assert.equal((await alice.store.load()).rooms.length, 1, 'the rebuilt room is saved at once');
  assert.ok(alice2.logs.some((entry) => entry.event === 'messenger.room.rebuilt' && entry.roomId === roomId), JSON.stringify(alice2.logs));
  type View = Rec & { room: { hostNode: string; people: Array<{ node: string; state: string }>; sessions: Array<{ id: string; name: string }> } };
  const rebuilt = await alice2.svc.getRoom(roomId, {}) as View;
  assert.equal(rebuilt.room.hostNode, 'alice');
  assert.deepEqual(rebuilt.room.people.map((person) => `${person.node}:${person.state}`).sort(), ['alice:joined', 'bob:joined']);
  assert.ok(rebuilt.room.sessions.some((session) => session.id === 'alice::a1' && session.name === 'worker'), JSON.stringify(rebuilt.room.sessions));

  await bob.svc.tick();
  await net.idle();
  const adopted = await alice2.svc.getRoom(roomId, {}) as View;
  assert.deepEqual(adopted.room.sessions.map((session) => session.id).sort(), ['alice::a1', 'bob::b1', 'bob::b2']);
  assert.deepEqual(alice2.pastes, [], 'no message or entrance notice is pasted again on the host');

  await bob.svc.postFromUi(roomId, '정전 후 메시지');
  await net.idle();
  const after = await alice2.svc.getRoom(roomId, {}) as Rec & { messages: Array<{ seq: number; text: string }> };
  assert.equal(after.messages.length, logLength + 1);
  assert.deepEqual(after.messages.at(-1), { ...after.messages.at(-1), seq: lastSeq + 1, text: '정전 후 메시지' });
  assert.ok(texts(alice2, 'a1').some((text) => text.includes('정전 후 메시지')), 'the rebuilt host pastes new messages into its session');
});

test('FR-MSG-017 AC-4: a member whose rooms.json was lost rebuilds the room, gets it whole from the host, and pastes nothing again', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.postFromUi(roomId, '@bob 정전 전 메시지');
  await net.idle();
  const lastSeq = bob.svc.state().rooms[0]!.lastSeq as number;

  await bob.store.saveState({ rooms: [], invites: [], approvals: [] });
  const bob2 = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  await net.idle();
  assert.deepEqual(bob2.svc.state().rooms.map((room) => [room.id, room.lastSeq, room.unread]), [[roomId, lastSeq, 0]]);

  await bob2.svc.tick();
  await net.idle();
  assert.equal(bob2.svc.state().rooms[0]!.name, '결제팀', 'the host gives the real name back');
  assert.deepEqual(bob2.svc.state().sessionRooms, { b1: ['결제팀'], b2: ['결제팀'] });
  assert.deepEqual(bob2.pastes, [], 'no message or entrance notice is pasted again on the member');
});

test('FR-MSG-017 AC-4: a room this PC had left does not come back after the rebuild', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  assert.equal((await bob.svc.leave(roomId) as Rec).ok, true);
  await net.idle();
  await bob.store.saveState({ rooms: [], invites: [], approvals: [] });
  const bob2 = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  await bob2.svc.tick();
  await net.idle();
  assert.deepEqual(bob2.svc.state().rooms, []);
});

test('FR-MSG-017 AC-4: a rebuilt host takes the name, the settings and every session with its settings from the first member that syncs', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }, { sessionKey: 'a2', name: 'quiet' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }]);
  net.befriend('alice', 'bob');
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: ['a1', 'a2'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1', 'b2'], personOnly: false });
  await net.idle();
  assert.equal((await bob.svc.updateSession(roomId, 'b1', { pasteAll: true }) as Rec).ok, true);
  assert.equal((await alice.svc.updateSettings(roomId, { invitePolicy: 'approve', holdLimit: 7 }) as Rec).ok, true);
  await alice.svc.postFromUi(roomId, '정전 전 메시지');
  await net.idle();
  await bob.svc.tick();
  await net.idle();

  await alice.store.saveState({ rooms: [], invites: [], approvals: [] });
  await alice.store.writeReceipts(roomId, {});
  const alice2 = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }, { sessionKey: 'a2', name: 'quiet' }], alice.store);
  await bob.svc.tick();
  await net.idle();

  type View = Rec & { room: { name: string; settings: Rec; sessions: Array<{ id: string; enter: boolean; pasteAll: boolean }> } };
  const view = await alice2.svc.getRoom(roomId, {}) as View;
  assert.equal(view.room.name, '결제팀');
  // The public/hidden choice is a room setting too (a new room is public), so it comes back with the others.
  assert.deepEqual(view.room.settings, { invitePolicy: 'approve', holdLimit: 7, visibility: 'public' });
  assert.deepEqual(view.room.sessions.map((session) => `${session.id}:${session.enter}:${session.pasteAll}`).sort(),
    ['alice::a1:true:false', 'alice::a2:true:false', 'bob::b1:true:true', 'bob::b2:true:false']);
  assert.equal((await bob.svc.getRoom(roomId, {}) as View).room.sessions.find((session) => session.id === 'bob::b1')!.pasteAll, true,
    'the member keeps its setting after the host sends the room back');
  assert.deepEqual(alice2.pastes, []);

  await bob.svc.postFromUi(roomId, '정전 후 메시지');
  await alice2.svc.tick();
  await net.idle();
  for (const key of ['a1', 'a2']) {
    assert.ok(texts(alice2, key).length > 0, `${key} gets the new message`);
    assert.ok(texts(alice2, key).every((text) => text.includes('정전 후 메시지')), `${key} is not greeted again: ${JSON.stringify(texts(alice2, key))}`);
  }
});

test('FR-MSG-017 AC-4: a session the log shows removed does not come back from a member\'s stale copy', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }, { sessionKey: 'a2', name: 'quiet' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  const carol = await net.add('carol', [{ sessionKey: 'c1', name: 'tester' }]);
  net.befriend('alice', 'bob');
  net.befriend('alice', 'carol');
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: ['a1', 'a2'], people: ['bob', 'carol'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1'], personOnly: false });
  await carol.svc.acceptInvite(carol.svc.state().invites[0]!.id, { sessions: ['c1'], personOnly: false });
  await net.idle();
  await carol.svc.tick();
  await net.idle();

  net.online.delete('carol');
  assert.equal((await alice.svc.removeMember(roomId, 'alice::a2') as Rec).ok, true);
  await net.idle();
  await alice.store.saveState({ rooms: [], invites: [], approvals: [] });
  const alice2 = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }, { sessionKey: 'a2', name: 'quiet' }], alice.store);
  net.online.add('carol');
  await carol.svc.tick();
  await net.idle();

  const view = await alice2.svc.getRoom(roomId, {}) as Rec & { room: { sessions: Array<{ id: string }> } };
  assert.ok(view.room.sessions.some((session) => session.id === 'carol::c1'), JSON.stringify(view.room.sessions));
  assert.ok(!view.room.sessions.some((session) => session.id === 'alice::a2'), JSON.stringify(view.room.sessions));
});

test('FR-MSG-017 AC-4: a continued room is rebuilt with the PC that continued it as its host', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.postFromUi(roomId, '이전 기록');
  await net.idle();
  net.online.delete('alice');
  await bob.svc.tick();
  const newId = ((await bob.svc.continueRoom(roomId) as Rec).room as Rec).id as string;
  await net.idle();

  await bob.store.saveState({ rooms: [], invites: [], approvals: [] });
  const bob2 = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  const view = await bob2.svc.getRoom(newId, {}) as Rec & { room: { hostNode: string; createdBy: string; people: Array<{ node: string; state: string }> } };
  assert.equal(view.room.hostNode, 'bob');
  assert.equal(view.room.createdBy, 'bob');
  assert.deepEqual(view.room.people.map((person) => `${person.node}:${person.state}`).sort(), ['alice:invited', 'bob:joined']);
});

test('FR-MSG-017 AC-4: the save after a rebuild keeps the invitations that were on disk', async () => {
  const { net, alice, bob, carol } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  await alice.svc.postFromUi(roomId, '정전 전 메시지');
  await carol.svc.createRoom({ name: '테스트팀', sessions: ['c1'], people: ['bob'] });
  await net.idle();
  assert.equal(bob.svc.state().invites.length, 1);
  const kept = (await bob.store.load()).invites;
  await bob.store.saveState({ rooms: [], invites: kept, approvals: [] });

  const saved: number[] = [];
  const store = { ...bob.store, saveState: async (state: Parameters<typeof bob.store.saveState>[0]) => { saved.push(state.invites.length); await bob.store.saveState(state); } };
  await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], store);
  assert.ok(saved.length > 0, 'the rebuild saved');
  assert.deepEqual(saved, saved.map(() => 1), `every save kept the invitation: ${JSON.stringify(saved)}`);
});

// ---------------------------------------------------------------------------------------------
// FR-MSG-017 AC-4 with FR-MSG-020: a public room rebuilt from its log after a power failure.

/** alice holds a public room carol joined; bob is alice's contact, not in the room. */
async function publicRoomWithCarol() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  const carol = await net.add('carol', [{ sessionKey: 'c1', name: 'tester' }]);
  net.befriend('alice', 'bob');
  net.befriend('alice', 'carol');
  const roomId = await publicRoom(net, alice, { people: ['carol'] });
  const invite = carol.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  assert.equal((await carol.svc.acceptInvite(invite.id, { sessions: ['c1'], personOnly: false }) as Rec).ok, true);
  await net.idle();
  await carol.svc.tick();
  await net.idle();
  return { net, alice, bob, carol, roomId };
}

/** alice loses rooms.json and starts again; carol's next sync hands the room's name and settings back. */
async function rebuildAliceFromLog(net: FakeNetwork, alice: FakeServer, carol: FakeServer, roomId: string): Promise<FakeServer> {
  await alice.store.saveState({ rooms: [], invites: [], approvals: [] });
  await alice.store.writeReceipts(roomId, {});
  const alice2 = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], alice.store);
  await carol.svc.tick();
  await net.idle();
  return alice2;
}

const directoryCallsTo = (net: FakeNetwork, node: string, roomId: string) => net.calls.filter((call) => call.tool === DIRECTORY_TOOL && call.to === node
  && ((call.args.rooms as Rec[] | undefined) ?? []).some((entry) => entry.roomId === roomId));

test('FR-MSG-017 AC-4, FR-MSG-020 AC-1 AC-4: a rebuilt public room is public again after the first member sync and is announced to the contacts again', async () => {
  const { net, alice, bob, carol, roomId } = await publicRoomWithCarol();
  assert.deepEqual(directoryOf(bob).map((entry) => entry.roomId), [roomId]);
  net.calls.length = 0;
  const alice2 = await rebuildAliceFromLog(net, alice, carol, roomId);
  assert.equal(summaryOf(alice2, roomId).visibility, 'public');
  assert.equal(directoryCallsTo(net, 'bob', roomId).length, 1, 'the rebuilt storage PC announces the room once it is public again');
});

test('FR-MSG-017 AC-4, FR-MSG-020 AC-9: a contact removed from a public room before the power failure stays refused after the rebuild', async () => {
  const { net, alice, bob, carol, roomId } = await publicRoomWithCarol();
  assert.equal((await bob.svc.joinPublic(roomId, 'alice') as Rec).ok, true);
  await net.idle();
  await alice.svc.removeMember(roomId, 'bob');
  await net.idle();
  net.calls.length = 0;
  await rebuildAliceFromLog(net, alice, carol, roomId);
  assert.deepEqual(directoryCallsTo(net, 'bob', roomId), [], 'the removed contact is not announced the rebuilt room');
  const again = await callRoomPeerTool(alice.svc, 'buildergate.room.peer.join', { roomId, sessions: [], personOnly: true, directory: true }, { type: 'mcp-peer', peer: 'bob', scopes: ['mcp:room'] });
  assert.equal(again.code, 'NOT_INVITED');
});
