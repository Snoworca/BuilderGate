// Issue #268: a received room message was sometimes not pasted into the member session.
// The real paster (index.ts createMessengerPaster) passes the input gateway's refusal code on, e.g.
// INPUT_REJECTED_REPLAY_PENDING while a browser client of that session has a replay or screen repair
// pending (SessionInputGateway.ts, replayPolicy 'reject'). The harness `refusePaste` answers that code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork, type FakeServer } from './testHarness.js';
import { pasterAnswer } from './roomService.js';

type Rec = Record<string, unknown>;

const BUSY = 'INPUT_REJECTED_REPLAY_PENDING';
const MINUTE = 60_000;

async function soloRoom(sessions = ['a1']) {
  const net = new FakeNetwork();
  const alice = await net.add('alice', sessions.map((sessionKey) => ({ sessionKey, name: sessionKey })));
  for (const key of sessions) alice.bracketed.add(key);
  const created = await alice.svc.createRoom({ name: 'r', sessions, people: [] }) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  alice.pastes.length = 0;
  return { net, alice, roomId };
}

function pastedText(server: FakeServer, sessionKey: string): string {
  return server.pastes.filter((paste) => paste.sessionKey === sessionKey).map((paste) => paste.text).join('\n');
}

async function lastReceipts(server: FakeServer, roomId: string): Promise<Rec | undefined> {
  return (((await server.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).at(-1)!).receipts as Rec | undefined;
}

async function pastedIds(server: FakeServer): Promise<string[]> {
  const state = await server.store.load();
  return state.rooms.flatMap((room) => room.meta.pasted);
}

test('FR-MSG-004 AC-12 repro #268: a message refused for a moment by the input gateway is still pasted once the session takes input again', async () => {
  const { net, alice, roomId } = await soloRoom();

  alice.refusePaste.set('a1', BUSY);
  await alice.svc.postFromUi(roomId, '첫 번째 지시');
  await net.idle();
  alice.refusePaste.delete('a1');
  await alice.svc.postFromUi(roomId, '두 번째 지시');
  await net.idle();

  const pasted = pastedText(alice, 'a1');
  assert.ok(pasted.includes('첫 번째 지시'), `the first message never reached session a1; pastes: ${JSON.stringify(alice.pastes)}`);
  assert.ok(pasted.indexOf('첫 번째 지시') < pasted.indexOf('두 번째 지시'), `order lost: ${pasted}`);
});

test('FR-MSG-004 AC-6: refused messages are retried in order on the same session queue (input gateway busy, then bracketed paste off)', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.refusePaste.set('a1', BUSY);
  await alice.svc.postFromUi(roomId, '하나');
  await alice.svc.postFromUi(roomId, '둘');
  await net.idle();
  alice.refusePaste.set('a1', 'AGENT_NOT_READY');
  net.clock += MINUTE;
  await alice.svc.tick();
  await net.idle();
  assert.equal(alice.pastes.length, 0);

  alice.refusePaste.delete('a1');
  net.clock += MINUTE;
  await alice.svc.tick();
  await net.idle();
  const pasted = pastedText(alice, 'a1');
  assert.ok(pasted.includes('하나') && pasted.includes('둘'), `not retried: ${JSON.stringify(alice.pastes)}`);
  assert.ok(pasted.indexOf('하나') < pasted.indexOf('둘'), `order lost: ${pasted}`);
  assert.equal(pasted.split('하나').length - 1, 1, 'pasted once');
});

test('FR-MSG-004 AC-6: retrying stops once the 30-minute backlog limit has passed', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.refusePaste.set('a1', BUSY);
  await alice.svc.postFromUi(roomId, '오래된 지시');
  await net.idle();
  net.clock += 31 * MINUTE;
  alice.refusePaste.delete('a1');
  await alice.svc.tick();
  await net.idle();
  await alice.svc.postFromUi(roomId, '새 지시');
  await net.idle();
  const pasted = pastedText(alice, 'a1');
  assert.ok(!pasted.includes('오래된 지시'), `pasted after the limit: ${pasted}`);
  assert.ok(pasted.includes('새 지시'));
});

test('FR-MSG-004 AC-7: a message is recorded as pasted only after its paste succeeded', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.refusePaste.set('a1', BUSY);
  const sent = await alice.svc.postFromUi(roomId, '대기') as Rec;
  await net.idle();
  assert.ok(!(await pastedIds(alice)).includes(sent.messageId as string), 'recorded as pasted while refused');

  alice.refusePaste.delete('a1');
  net.clock += MINUTE;
  await alice.svc.tick();
  await net.idle();
  assert.ok((await pastedIds(alice)).includes(sent.messageId as string), 'not recorded after the paste succeeded');
});

test('FR-MSG-004 AC-8: a message finally not pasted shows the concrete reason, not PASTE_FAILED', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.refusePaste.set('a1', 'AGENT_NOT_READY');
  await alice.svc.postFromUi(roomId, '끝내 실패');
  await net.idle();
  assert.deepEqual(await lastReceipts(alice, roomId), { targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { AGENT_NOT_READY: 1 } });
  alice.refusePaste.set('a1', BUSY);
  net.clock += MINUTE;
  await alice.svc.tick();
  await net.idle();
  net.clock += 30 * MINUTE;
  alice.refusePaste.delete('a1');
  await alice.svc.tick();
  await net.idle();
  assert.ok(!pastedText(alice, 'a1').includes('끝내 실패'), 'pasted after the limit');
  assert.deepEqual(await lastReceipts(alice, roomId), { targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { INPUT_BUSY: 1 } });
});

test('FR-MSG-004 AC-9: the first refusal is reported at once with its reason, other sessions are not held, and a later success clears it', async () => {
  const { net, alice, roomId } = await soloRoom(['a1', 'a2']);
  alice.refusePaste.set('a1', BUSY);
  const sent = await alice.svc.postFromUi(roomId, '두 세션에') as Rec;
  assert.deepEqual(sent.delivery, { pasted: 1, waiting: 0, skipped: 1, skippedReasons: { INPUT_BUSY: 1 } });
  await net.idle();
  assert.deepEqual(await lastReceipts(alice, roomId), { targets: 2, delivered: 1, pasted: 1, skipped: 1, skippedReasons: { INPUT_BUSY: 1 } });
  assert.ok(pastedText(alice, 'a2').includes('두 세션에'));

  alice.refusePaste.delete('a1');
  net.clock += MINUTE;
  await alice.svc.tick();
  await net.idle();
  assert.deepEqual(await lastReceipts(alice, roomId), { targets: 2, delivered: 1, pasted: 2 });
});

async function hostAndMember() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }]);
  net.befriend('alice', 'bob');
  for (const [server, key] of [[alice, 'a1'], [bob, 'b1'], [bob, 'b2']] as const) server.bracketed.add(key);
  const created = await alice.svc.createRoom({ name: '팀', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  const accepted = await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1', 'b2'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  alice.pastes.length = 0;
  bob.pastes.length = 0;
  return { net, alice, bob, roomId };
}

test('FR-MSG-004 AC-9: on a member server the refusal reason reaches the room through ROOM_PEER.receipt and a later success clears it', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  bob.refusePaste.set('b2', BUSY);
  await alice.svc.postFromUi(roomId, '멤버에게');
  await net.idle();
  assert.deepEqual(await lastReceipts(alice, roomId), { targets: 3, delivered: 2, pasted: 2, skipped: 1, skippedReasons: { INPUT_BUSY: 1 } });

  bob.refusePaste.delete('b2');
  net.clock += MINUTE;
  await bob.svc.tick();
  await net.idle();
  assert.ok(pastedText(bob, 'b2').includes('멤버에게'));
  assert.deepEqual(await lastReceipts(alice, roomId), { targets: 3, delivered: 2, pasted: 3 });
});

test('FR-MSG-004 AC-10: messages waiting for a retry are neither planned again nor put in the backlog summary by a later delivery', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  bob.refusePaste.set('b2', BUSY);
  net.online.delete('alice');
  for (let i = 1; i <= 6; i += 1) await bob.svc.postFromSession('b1', roomId, `오프라인 ${i}`);
  await net.idle();

  net.online.add('alice');
  await bob.svc.tick();
  await bob.svc.tick();
  await net.idle();
  bob.refusePaste.delete('b2');
  net.clock += MINUTE;
  await bob.svc.tick();
  await net.idle();

  const pasted = pastedText(bob, 'b2');
  assert.ok(!pasted.includes('자리를 비운 동안'), `pending messages went into a backlog summary: ${pasted}`);
  for (let i = 1; i <= 6; i += 1) assert.equal(pasted.split(`오프라인 ${i}`).length - 1, 1, `message ${i} pasted once: ${pasted}`);
});

test('FR-MSG-004 AC-11: retries follow the injected clock and never wait inside a delivery', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.refusePaste.set('a1', BUSY);
  const sleepsBefore = alice.sleeps.length;
  await alice.svc.postFromUi(roomId, '시계');
  await net.idle();
  net.clock += 29 * MINUTE;
  await alice.svc.tick();
  await net.idle();
  alice.refusePaste.delete('a1');
  net.clock += MINUTE / 2;
  await alice.svc.tick();
  await net.idle();
  assert.ok(pastedText(alice, 'a1').includes('시계'), 'still within 30 minutes of the injected clock, so it is retried');

  alice.refusePaste.set('a1', BUSY);
  await alice.svc.postFromUi(roomId, '시계 너머');
  await net.idle();
  net.clock += 31 * MINUTE;
  alice.refusePaste.delete('a1');
  await alice.svc.tick();
  await net.idle();
  assert.ok(!pastedText(alice, 'a1').includes('시계 너머'), 'past 30 minutes of the injected clock, so it is not retried');
  assert.equal(alice.sleeps.length, sleepsBefore, 'no wait was asked for');
});

test('FR-MSG-004 AC-6: a refusal after the text was already written (only the Enter refused) is final, so the text is not pasted twice', () => {
  assert.deepEqual(pasterAnswer({ accepted: false, code: BUSY, textWritten: false }), { ok: false, code: BUSY });
  assert.equal(pasterAnswer({ accepted: false, code: BUSY, textWritten: true }), false);
  assert.equal(pasterAnswer({ accepted: true, code: undefined, textWritten: true }), true);
  assert.deepEqual(pasterAnswer({ accepted: false, code: undefined, textWritten: false }), { ok: false, code: 'PASTE_FAILED' });
});

test('FR-MSG-004 AC-9: receipts kept while the host is unreachable are merged per message, so a later retry does not erase an earlier paste', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  bob.refusePaste.set('b2', BUSY);
  net.dropTools.add('buildergate.room.peer.receipt');
  await alice.svc.postFromUi(roomId, '보관된 영수증');
  await net.idle();
  bob.refusePaste.delete('b2');
  net.clock += MINUTE;
  await bob.svc.tick();
  await net.idle();
  net.dropTools.delete('buildergate.room.peer.receipt');
  await bob.svc.tick();
  await net.idle();
  assert.deepEqual(await lastReceipts(alice, roomId), { targets: 3, delivered: 2, pasted: 3 });
});

test('FR-MSG-004 AC-9: a message sent while the host is away clears its refusal mark in the outbox once the retry succeeds', async () => {
  const { net, bob, roomId } = await hostAndMember();
  bob.refusePaste.set('b2', BUSY);
  net.online.delete('alice');
  await bob.svc.postFromSession('b1', roomId, '호스트 없음');
  await net.idle();
  const outboxOf = async () => ((await bob.svc.getRoom(roomId, {}) as Rec).outbox as Rec[]).map((m) => m.localReceipt);
  assert.deepEqual(await outboxOf(), [{ pasted: 0, skipped: 1, skippedReasons: { INPUT_BUSY: 1 } }]);
  bob.refusePaste.delete('b2');
  net.clock += MINUTE;
  await bob.svc.tick();
  await net.idle();
  assert.deepEqual(await outboxOf(), [{ pasted: 1 }]);
});
