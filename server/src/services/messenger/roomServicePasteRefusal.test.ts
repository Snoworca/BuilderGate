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
  // FR-MSG-024 AC-2: the answer is the planned count; the paste and the refusal are the receipts below.
  assert.deepEqual(sent.delivery, { pasted: 0, waiting: 2 });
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

test('FR-MSG-004 AC-7: a local paste that failed for good (text written, only Enter refused) is not pasted again when the host numbered copy arrives', async () => {
  const { net, bob, roomId } = await hostAndMember();
  bob.failPaste.add('b2');
  net.online.delete('alice');
  await bob.svc.postFromSession('b1', roomId, '한 번만');
  await net.idle();
  bob.failPaste.delete('b2');
  net.online.add('alice');
  for (let i = 0; i < 3; i += 1) {
    await bob.svc.tick();
    await net.idle();
  }
  assert.equal(bob.pastes.filter((paste) => paste.sessionKey === 'b2' && paste.text.includes('한 번만')).length, 0, `pasted again: ${JSON.stringify(bob.pastes)}`);
});

test('FR-MSG-004 AC-7: a local paste that ended with MULTILINE_UNSUPPORTED is not pasted again when the host numbered copy arrives', async () => {
  const { net, bob, roomId } = await hostAndMember();
  bob.refusePaste.set('b2', 'PASTE_MULTILINE_UNSUPPORTED');
  net.online.delete('alice');
  await bob.svc.postFromSession('b1', roomId, '여러 줄\n지시');
  await net.idle();
  bob.refusePaste.delete('b2');
  net.online.add('alice');
  for (let i = 0; i < 3; i += 1) {
    await bob.svc.tick();
    await net.idle();
  }
  assert.equal(bob.pastes.filter((paste) => paste.sessionKey === 'b2' && paste.text.includes('여러 줄')).length, 0, `pasted after it ended: ${JSON.stringify(bob.pastes)}`);
});

test('FR-MSG-004 AC-1: a retried paste is not written into a session whose agent has exited, and ends with NO_AGENT', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.refusePaste.set('a1', 'AGENT_NOT_READY');
  await alice.svc.postFromUi(roomId, 'rm -rf ~/work');
  await net.idle();
  alice.sessions[0]!.agent = null;
  alice.refusePaste.delete('a1');
  net.clock += MINUTE;
  await alice.svc.tick();
  await net.idle();
  assert.equal(alice.pastes.filter((paste) => paste.sessionKey === 'a1').length, 0, `pasted into a shell: ${JSON.stringify(alice.pastes)}`);
  assert.deepEqual(await lastReceipts(alice, roomId), { targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { NO_AGENT: 1 } });
});

test('FR-MSG-004 AC-1: a session removed from the room does not get a retried room paste', async () => {
  const { net, alice, roomId } = await soloRoom(['a1', 'a2']);
  alice.refusePaste.set('a1', BUSY);
  await alice.svc.postFromUi(roomId, '비밀 지시');
  await net.idle();
  const removed = await alice.svc.removeMember(roomId, 'alice::a1') as Rec;
  assert.equal(removed.ok, true, JSON.stringify(removed));
  await net.idle();
  alice.refusePaste.delete('a1');
  net.clock += MINUTE;
  await alice.svc.tick();
  await net.idle();
  assert.equal(pastedText(alice, 'a1').includes('비밀 지시'), false, `pasted into a removed session: ${JSON.stringify(alice.pastes)}`);
});

test('FR-MSG-004 AC-1: after leaving the room a retried room paste is not written', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  bob.refusePaste.set('b2', BUSY);
  await alice.svc.postFromUi(roomId, '나간 방 지시');
  await net.idle();
  const left = await bob.svc.leave(roomId) as Rec;
  assert.equal(left.ok, true, JSON.stringify(left));
  await net.idle();
  bob.refusePaste.delete('b2');
  net.clock += MINUTE;
  await bob.svc.tick();
  await net.idle();
  assert.equal(pastedText(bob, 'b2').includes('나간 방 지시'), false, `pasted after leaving: ${JSON.stringify(bob.pastes)}`);
});

async function receiptsOfText(server: FakeServer, roomId: string, text: string): Promise<Rec | undefined> {
  const messages = (await server.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
  return messages.find((message) => message.text === text)?.receipts as Rec | undefined;
}

/** Event-loop turns only (no clock): lets queued work reach the paste queue. */
async function turns(count = 20): Promise<void> {
  for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Holds the first paste whose text contains `text` in flight until `release()` — no real time involved. */
function holdPaste(server: FakeServer, text: string): { started: () => boolean; release: () => void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  server.beforePaste = async (_sessionKey, pasted) => {
    if (started || !pasted.includes(text)) return;
    started = true;
    await gate;
  };
  return { started: () => started, release: () => release() };
}

test('FR-MSG-004 AC-7: a local paste that failed for good is not pasted again after a server restart when the host numbered copy arrives', async () => {
  const { net, bob, roomId } = await hostAndMember();
  bob.failPaste.add('b2');
  net.online.delete('alice');
  await bob.svc.postFromSession('b1', roomId, '재시작 후에도 한 번만');
  await net.idle();
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  for (const key of ['b1', 'b2']) restarted.bracketed.add(key);
  net.online.add('alice');
  for (let i = 0; i < 3; i += 1) {
    await restarted.svc.tick();
    await net.idle();
  }
  assert.equal(restarted.pastes.filter((paste) => paste.sessionKey === 'b2' && paste.text.includes('재시작 후에도 한 번만')).length, 0,
    `pasted again after the restart: ${JSON.stringify(restarted.pastes)}`);
});

test('FR-MSG-004 AC-1: a first-attempt paste queued behind one in flight is not written once the agent has exited, and ends with NO_AGENT', async () => {
  const { alice, roomId } = await soloRoom();
  const held = holdPaste(alice, '앞선 지시');
  const first = alice.svc.postFromUi(roomId, '앞선 지시');
  await turns();
  assert.equal(held.started(), true, 'the first paste is in flight');
  const second = alice.svc.postFromUi(roomId, 'rm -rf ~/queued');
  await turns();
  alice.sessions[0]!.agent = null;
  held.release();
  await Promise.all([first, second]);
  await alice.svc.idle();
  assert.equal(pastedText(alice, 'a1').includes('rm -rf ~/queued'), false, `pasted into a shell: ${JSON.stringify(alice.pastes)}`);
  assert.deepEqual(await receiptsOfText(alice, roomId, 'rm -rf ~/queued'), { targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { NO_AGENT: 1 } });
});

test('FR-MSG-004 AC-1: a first-attempt paste queued behind one in flight is not written into a session removed from the room, and ends with NOT_IN_ROOM (AC-8)', async () => {
  const { alice, roomId } = await soloRoom(['a1', 'a2']);
  const held = holdPaste(alice, '앞선 지시');
  const first = alice.svc.postFromUi(roomId, '앞선 지시');
  await turns();
  assert.equal(held.started(), true, 'the first paste is in flight');
  const second = alice.svc.postFromUi(roomId, '내보낸 뒤 지시');
  await turns();
  const removed = await alice.svc.removeMember(roomId, 'alice::a1') as Rec;
  assert.equal(removed.ok, true, JSON.stringify(removed));
  held.release();
  await Promise.all([first, second]);
  await alice.svc.idle();
  assert.equal(pastedText(alice, 'a1').includes('내보낸 뒤 지시'), false, `pasted into a removed session: ${JSON.stringify(alice.pastes)}`);
  assert.deepEqual(await receiptsOfText(alice, roomId, '내보낸 뒤 지시'), { targets: 2, delivered: 1, pasted: 1, skipped: 1, skippedReasons: { NOT_IN_ROOM: 1 } });
});

test('FR-MSG-004 AC-4: an entrance notice that ended unpasted (agent gone) is sent again once an agent runs in the session', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'a1' }]);
  alice.bracketed.add('a1');
  alice.refusePaste.set('a1', 'AGENT_NOT_READY');
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  alice.sessions[0]!.agent = null;
  alice.refusePaste.delete('a1');
  net.clock += MINUTE;
  await alice.svc.tick();
  await net.idle();
  assert.equal(alice.pastes.length, 0, `written into a shell: ${JSON.stringify(alice.pastes)}`);

  alice.sessions[0]!.agent = { kind: 'claude', status: 'ready' };
  await alice.svc.postFromUi(roomId, '에이전트 복귀 후');
  await net.idle();
  const pasted = pastedText(alice, 'a1');
  assert.ok(pasted.includes('이 세션이 방에 들어왔습니다'), `no entrance notice: ${pasted}`);
  assert.ok(pasted.indexOf('이 세션이 방에 들어왔습니다') < pasted.indexOf('에이전트 복귀 후'), `notice after the message: ${pasted}`);
});

test('FR-MSG-004 AC-4: an entrance notice that ended with PASTE_FAILED (its text may be on the screen) is not pasted again by later deliveries', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'a1' }]);
  alice.bracketed.add('a1');
  alice.failPaste.add('a1');
  let noticeTries = 0;
  alice.beforePaste = (_sessionKey, text) => { if (text.includes('이 세션이 방에 들어왔습니다')) noticeTries += 1; };
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  alice.failPaste.delete('a1');
  for (const text of ['첫 메시지', '둘째 메시지']) {
    await alice.svc.postFromUi(roomId, text);
    await net.idle();
  }
  const pasted = pastedText(alice, 'a1');
  assert.equal(pasted.includes('이 세션이 방에 들어왔습니다'), false, `entrance notice written again: ${pasted}`);
  assert.equal(noticeTries, 1, 'the notice was tried once and not again');
  assert.ok(pasted.includes('첫 메시지') && pasted.includes('둘째 메시지'), pasted);
});

test('FR-MSG-004 AC-6: a retried paste logs its first refusal and its final outcome only, not every 5-second retry', async () => {
  const { net, alice, roomId } = await soloRoom();
  let tries = 0;
  alice.beforePaste = (_sessionKey, text) => { if (text.includes('로그')) tries += 1; };
  alice.refusePaste.set('a1', BUSY);
  await alice.svc.postFromUi(roomId, '로그');
  await net.idle();
  for (let i = 0; i < 6; i += 1) {
    net.clock += 5_000;
    await alice.svc.tick();
    await net.idle();
  }
  const pasteLogs = () => alice.logs.filter((entry) => String(entry.event).startsWith('messenger.paste.'));
  assert.equal(tries, 7, 'tried at once, then again on every 5-second tick');
  assert.equal(pasteLogs().length, 1, `logged on every retry: ${JSON.stringify(pasteLogs())}`);
  assert.equal(pasteLogs()[0]!.reason, 'INPUT_BUSY');

  alice.refusePaste.delete('a1');
  net.clock += 5_000;
  await alice.svc.tick();
  await net.idle();
  assert.ok(pastedText(alice, 'a1').includes('로그'));
  assert.equal(pasteLogs().length, 2, `final outcome not logged once: ${JSON.stringify(pasteLogs())}`);
  assert.equal(pasteLogs()[1]!.reason ?? null, null);
});

test('FR-MSG-004 AC-6: the 30-minute retry limit counts from the message time, not from when the paste was queued', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  net.online.delete('bob');
  await alice.svc.postFromUi(roomId, '늦게 도착한 지시');
  net.clock += 20 * MINUTE;
  net.online.add('bob');
  bob.refusePaste.set('b2', BUSY);
  await bob.svc.tick();
  await net.idle();
  assert.equal(pastedText(bob, 'b2').includes('늦게 도착한 지시'), false, 'refused for now');
  assert.deepEqual((await receiptsOfText(alice, roomId, '늦게 도착한 지시'))?.skippedReasons, { INPUT_BUSY: 1 }, 'delivered to bob and refused there');

  net.clock += 11 * MINUTE;
  bob.refusePaste.delete('b2');
  await bob.svc.tick();
  await net.idle();
  assert.equal(pastedText(bob, 'b2').includes('늦게 도착한 지시'), false, `retried 31 minutes after the message: ${pastedText(bob, 'b2')}`);
});

test('FR-MSG-004 AC-7: the settled record keeps every message younger than 30 minutes past its size limit, so none is pasted twice', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  net.online.delete('alice');
  await bob.svc.postFromSession('b1', roomId, '맨 처음 지시');
  await net.idle();
  // 2,000 settled messages from the last minutes, the first one oldest — as many pastes would leave them.
  const [first] = await bob.store.readOutbox(roomId);
  const fillers = Array.from({ length: 1_999 }, (_, i) => ({ ...first!, clientMsgId: `fill-${i}`, seq: null, text: `채우기 ${i}`, localReceipt: undefined }));
  await bob.store.appendLog(roomId, fillers);
  const state = await bob.store.load();
  const meta = state.rooms.find((room) => room.room.id === roomId)!.meta;
  meta.settled = [first!.clientMsgId, ...fillers.map((filler) => filler.clientMsgId)];
  await bob.store.saveState(state);
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  for (const key of ['b1', 'b2']) restarted.bracketed.add(key);

  net.online.add('alice');
  await alice.svc.postFromUi(roomId, '한 건 더');
  await net.idle();
  for (let i = 0; i < 3; i += 1) {
    await restarted.svc.tick();
    await net.idle();
  }
  assert.ok(pastedText(restarted, 'b2').includes('한 건 더'), 'the record grew past its size limit');
  const again = restarted.pastes.filter((paste) => paste.sessionKey === 'b2' && paste.text.includes('맨 처음 지시'));
  assert.equal(again.length, 0, `pasted again after the record filled up: ${JSON.stringify(restarted.pastes)}`);

  net.clock += 31 * MINUTE;
  await alice.svc.postFromUi(roomId, '나중 지시');
  await net.idle();
  const later = await restarted.store.load();
  const settled = later.rooms.find((room) => room.room.id === roomId)!.meta.settled ?? [];
  assert.ok(settled.length <= 2_000, `the record stays bounded once its messages are past 30 minutes: ${settled.length}`);
});

test('FR-MSG-004 AC-1: on the line-by-line path (no bracketed paste) every queued paste is checked again before it is written', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  bob.bracketed.delete('b2');
  net.online.delete('bob');
  for (const text of ['한 줄 하나', 'rm -rf ~/line']) await alice.svc.postFromUi(roomId, text);
  let triedTogether = false;
  bob.beforePaste = (sessionKey, text) => {
    if (sessionKey === 'b2' && text.includes('\n')) triedTogether = true;
    if (sessionKey === 'b2' && !text.includes('\n') && text.includes('한 줄 하나')) bob.sessions.find((s) => s.sessionKey === 'b2')!.agent = null;
  };
  net.online.add('bob');
  await bob.svc.tick();
  await net.idle();
  const pasted = pastedText(bob, 'b2');
  assert.ok(pasted.includes('한 줄 하나'), pasted);
  assert.equal(triedTogether, true, 'the block was refused first, so the lines went one by one');
  assert.equal(pasted.includes('rm -rf ~/line'), false, `written after the agent exited: ${pasted}`);
  assert.deepEqual(await receiptsOfText(alice, roomId, 'rm -rf ~/line'), { targets: 3, delivered: 2, pasted: 2, skipped: 1, skippedReasons: { NO_AGENT: 1 } });
});

test('FR-MSG-004 AC-1: on the line-by-line path (no bracketed paste) a session removed from the room mid-batch gets no further line (NOT_IN_ROOM)', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  bob.bracketed.delete('b2');
  net.online.delete('bob');
  for (const text of ['한 줄 둘', '내보낸 뒤 한 줄']) await alice.svc.postFromUi(roomId, text);
  let triedTogether = false;
  bob.beforePaste = async (sessionKey, text) => {
    if (sessionKey === 'b2' && text.includes('\n')) triedTogether = true;
    if (sessionKey !== 'b2' || text.includes('\n') || !text.includes('한 줄 둘')) return;
    const removed = await bob.svc.removeMember(roomId, 'bob::b2') as Rec;
    assert.equal(removed.ok, true, JSON.stringify(removed));
  };
  net.online.add('bob');
  await bob.svc.tick();
  await net.idle();
  const pasted = pastedText(bob, 'b2');
  assert.equal(triedTogether, true, 'the block was refused first, so the lines went one by one');
  assert.ok(pasted.includes('한 줄 둘'), pasted);
  assert.equal(pasted.includes('내보낸 뒤 한 줄'), false, `written into a removed session: ${pasted}`);
});

test('FR-MSG-004 AC-6: after a restart a message whose paste never settled is planned again by the next delivery, within 30 minutes of the message', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  bob.refusePaste.set('b1', BUSY);
  bob.refusePaste.set('b2', BUSY);
  await alice.svc.postFromUi(roomId, '재시작 전 지시');
  await net.idle();
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  for (const key of ['b1', 'b2']) restarted.bracketed.add(key);
  await alice.svc.postFromUi(roomId, '재시작 후 지시');
  await net.idle();
  for (const key of ['b1', 'b2']) {
    const pasted = pastedText(restarted, key);
    assert.equal(pasted.split('재시작 전 지시').length - 1, 1, `${key}: not planned again once: ${pasted}`);
    assert.ok(pasted.indexOf('재시작 전 지시') < pasted.indexOf('재시작 후 지시'), `${key}: order lost: ${pasted}`);
  }
  assert.deepEqual(await receiptsOfText(alice, roomId, '재시작 전 지시'), { targets: 3, delivered: 2, pasted: 3 }, 'the late paste clears the refusal mark');
});

test('FR-MSG-004 AC-6: after a restart a message older than 30 minutes is not planned again', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  bob.refusePaste.set('b2', BUSY);
  bob.refusePaste.set('b1', BUSY);
  await alice.svc.postFromUi(roomId, '오래된 미정산 지시');
  await net.idle();
  net.clock += 31 * MINUTE;
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  for (const key of ['b1', 'b2']) restarted.bracketed.add(key);
  await alice.svc.postFromUi(roomId, '새 지시');
  await net.idle();
  const pasted = pastedText(restarted, 'b2');
  assert.equal(pasted.includes('오래된 미정산 지시') || pasted.includes('자리를 비운 동안'), false, `planned after 30 minutes: ${pasted}`);
  assert.ok(pasted.includes('새 지시'), pasted);
});

test('FR-MSG-004 AC-1: a message skipped as NO_AGENT in every local session is final, so a restart does not paste it later', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  for (const session of bob.sessions) session.agent = null;
  await alice.svc.postFromUi(roomId, '셸에는 안 감');
  await net.idle();
  assert.deepEqual((await receiptsOfText(alice, roomId, '셸에는 안 감'))?.skippedReasons, { NO_AGENT: 2 });
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  for (const key of ['b1', 'b2']) restarted.bracketed.add(key);
  await alice.svc.postFromUi(roomId, '재시작 뒤 새 글');
  await net.idle();
  const pasted = pastedText(restarted, 'b2');
  assert.ok(pasted.includes('재시작 뒤 새 글'), pasted);
  assert.equal(pasted.includes('셸에는 안 감'), false, `a final NO_AGENT skip was pasted after the restart: ${pasted}`);
  assert.deepEqual((await receiptsOfText(alice, roomId, '셸에는 안 감'))?.skippedReasons, { NO_AGENT: 2 });
});

test('FR-MSG-004 AC-6: a message stamped ahead of this server clock is retried no longer than 30 minutes after it arrived', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const base = net.clock;
  net.clock = base + 120 * MINUTE;
  net.online.delete('bob');
  await alice.svc.postFromUi(roomId, '미래 시각 글');
  net.clock = base;
  net.online.add('bob');
  bob.refusePaste.set('b2', BUSY);
  await bob.svc.tick();
  await net.idle();
  net.clock += 31 * MINUTE;
  bob.refusePaste.delete('b2');
  await bob.svc.tick();
  await net.idle();
  assert.equal(pastedText(bob, 'b2').includes('미래 시각 글'), false, `retried 31 minutes after it arrived: ${pastedText(bob, 'b2')}`);
});

test('FR-MSG-004 AC-4: an entrance notice refused until the 30-minute limit is sent again by the next delivery', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'a1' }]);
  alice.bracketed.add('a1');
  alice.refusePaste.set('a1', BUSY);
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  net.clock += 31 * MINUTE;
  await alice.svc.tick();
  await net.idle();
  alice.refusePaste.delete('a1');
  await alice.svc.postFromUi(roomId, '만료 뒤 글');
  await net.idle();
  const pasted = pastedText(alice, 'a1');
  assert.equal(pasted.split('이 세션이 방에 들어왔습니다').length - 1, 1, `notice not sent again once: ${pasted}`);
  assert.ok(pasted.indexOf('이 세션이 방에 들어왔습니다') < pasted.indexOf('만료 뒤 글'), pasted);
});

test('FR-MSG-004 AC-6: after a restart a session that joined later is not given a message from before it joined', async () => {
  const net = new FakeNetwork();
  const sessions = [{ sessionKey: 'a1', name: 'a1' }, { sessionKey: 'a2', name: 'a2' }];
  const a2 = await net.add('alice', sessions);
  for (const key of ['a1', 'a2']) a2.bracketed.add(key);
  const created = await a2.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await a2.svc.postFromSession('a1', roomId, 'a2 가 들어오기 전 글');
  await net.idle();
  const invited = await a2.svc.invite(roomId, { sessions: ['a2'] }) as Rec;
  assert.equal(invited.ok, true, JSON.stringify(invited));
  await net.idle();
  await a2.svc.postFromUi(roomId, '들어온 뒤 글');
  await net.idle();
  assert.equal(pastedText(a2, 'a2').includes('a2 가 들어오기 전 글'), false, 'not pasted before the restart');
  const restarted = await net.add('alice', sessions, a2.store);
  for (const key of ['a1', 'a2']) restarted.bracketed.add(key);
  await restarted.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  const pasted = pastedText(restarted, 'a2');
  assert.ok(pasted.includes('재시작 뒤 글'), pasted);
  assert.equal(pasted.includes('a2 가 들어오기 전 글'), false, `a message from before a2 joined was pasted after the restart: ${pasted}`);
  assert.equal(pastedText(restarted, 'a1').includes('a2 가 들어오기 전 글'), false, 'the sender got its own message after the restart');
});

test('FR-MSG-004 AC-1: on the first restart from a store without the settled record, a message skipped as NO_AGENT is not pasted', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  for (const session of bob.sessions) session.agent = null;
  await alice.svc.postFromUi(roomId, '셸에는 안 감');
  await net.idle();
  const state = await bob.store.load();
  for (const room of state.rooms) delete room.meta.settled; // a store file from before `settled`
  await bob.store.saveState(state);
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], bob.store);
  for (const key of ['b1', 'b2']) restarted.bracketed.add(key);
  await alice.svc.postFromUi(roomId, '재시작 뒤 새 글');
  await net.idle();
  const pasted = pastedText(restarted, 'b2');
  assert.ok(pasted.includes('재시작 뒤 새 글'), pasted);
  assert.equal(pasted.includes('셸에는 안 감'), false, `a NO_AGENT skip was pasted after the upgrade restart: ${pasted}`);
  const again = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }], restarted.store);
  for (const key of ['b1', 'b2']) again.bracketed.add(key);
  await alice.svc.postFromUi(roomId, '두 번째 재시작 뒤 글');
  await net.idle();
  assert.equal(pastedText(again, 'b2').includes('셸에는 안 감'), false, `pasted after the second restart: ${pastedText(again, 'b2')}`);
});

test('FR-MSG-004 AC-6: after continueRoom and a restart, a message copied from the old room is not pasted again into a session that already got it', async () => {
  const net = new FakeNetwork();
  const sessions = [{ sessionKey: 'a1', name: 'a1' }, { sessionKey: 'a2', name: 'a2' }];
  const alice = await net.add('alice', sessions);
  for (const key of ['a1', 'a2']) alice.bracketed.add(key);
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1', 'a2'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await alice.svc.postFromUi(roomId, '이어가기 전 글');
  await net.idle();
  assert.equal(alice.pastes.filter((paste) => paste.sessionKey === 'a1' && paste.text.includes('이어가기 전 글')).length, 1, 'pasted once in the old room');
  const continued = await alice.svc.continueRoom(roomId) as Rec;
  assert.equal(continued.ok, true, JSON.stringify(continued));
  const newId = (continued.room as Rec).id as string;
  await net.idle();
  net.clock += MINUTE;
  const restarted = await net.add('alice', sessions, alice.store);
  for (const key of ['a1', 'a2']) restarted.bracketed.add(key);
  await restarted.svc.postFromUi(newId, '재시작 뒤 새 방 글');
  await net.idle();
  for (const key of ['a1', 'a2']) {
    const pasted = pastedText(restarted, key);
    assert.ok(pasted.includes('재시작 뒤 새 방 글'), pasted);
    assert.equal(pasted.includes('이어가기 전 글'), false, `a copied message was pasted again into ${key} after the restart: ${pasted}`);
  }
});

test('FR-MSG-004 AC-6: after joining a room and a restart, the history fetched at the join is not pasted into the member sessions', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bobSessions = [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }];
  const bob = await net.add('bob', bobSessions);
  net.befriend('alice', 'bob');
  for (const [server, key] of [[alice, 'a1'], [bob, 'b1'], [bob, 'b2']] as const) server.bracketed.add(key);
  const created = await alice.svc.createRoom({ name: '팀', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await alice.svc.postFromUi(roomId, '들어오기 전 기록');
  await net.idle();
  const accepted = await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1', 'b2'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  net.clock += MINUTE;
  const restarted = await net.add('bob', bobSessions, bob.store);
  for (const key of ['b1', 'b2']) restarted.bracketed.add(key);
  await alice.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  for (const key of ['b1', 'b2']) {
    const pasted = pastedText(restarted, key);
    assert.ok(pasted.includes('재시작 뒤 글'), pasted);
    assert.equal(pasted.includes('들어오기 전 기록'), false, `history from the join was pasted into ${key} after the restart: ${pasted}`);
  }
});

// FR-MSG-004 AC-8: every input gateway refusal code (SessionInputGateway.ts INPUT_GATEWAY_DENIAL_CODES) ends with its own
// receipt reason; only a code nobody knows stays a bare PASTE_FAILED.
const GATEWAY_REFUSAL_REASONS: Array<[code: string, reason: string]> = [
  ['TARGET_SESSION_GONE', 'SESSION_GONE'],
  ['STALE_SESSION_ID', 'SESSION_GONE'],
  ['TARGET_NOT_LIVE', 'SESSION_GONE'],
  ['TARGET_NOT_FOUND', 'SESSION_GONE'],
  ['TARGET_MUTATION_IDENTITY_STALE', 'TARGET_UNCERTAIN'],
  ['AMBIGUOUS_TARGET', 'TARGET_UNCERTAIN'],
  ['INPUT_REJECTED_ENTER_POLICY', 'INPUT_REFUSED'],
  ['INVALID_AGENT_STATUS', 'INPUT_REFUSED'],
  ['INVALID_BINDING_LIFECYCLE', 'INPUT_REFUSED'],
  ['CLOSE_CONFIRMATION_REQUIRED', 'INPUT_REFUSED'],
  ['MCP_WHITELIST_EMPTY', 'INPUT_REFUSED'],
  ['MCP_WHITELIST_DENIED', 'INPUT_REFUSED'],
  ['WEBHOOK_RATE_LIMITED', 'INPUT_REFUSED'],
  ['WEBHOOK_PROMPT_TOO_LARGE', 'INPUT_REFUSED'],
  ['WEBHOOK_KEY_REVOKED', 'INPUT_REFUSED'],
  ['WEBHOOK_HEADER_FORBIDDEN', 'INPUT_REFUSED'],
  ['WEBHOOK_KEY_INVALID', 'INPUT_REFUSED'],
  ['SOMETHING_NOBODY_KNOWS', 'PASTE_FAILED'],
];

for (const [code, reason] of GATEWAY_REFUSAL_REASONS) {
  test(`FR-MSG-004 AC-8: a paste the input gateway refuses with ${code} ends with the receipt reason ${reason}`, async () => {
    const { net, alice, roomId } = await soloRoom();
    alice.refusePaste.set('a1', code);
    await alice.svc.postFromUi(roomId, 'x');
    await net.idle();
    const receipts = await lastReceipts(alice, roomId);
    assert.deepEqual(receipts?.skippedReasons, { [reason]: 1 });
    assert.equal(pastedText(alice, 'a1').includes('x'), false);
  });
}

// FR-MSG-004 AC-4: an input gateway refusal certainly wrote nothing, so the entrance notice it ended goes again with the next
// delivery — and once it is written, never again.
for (const code of ['TARGET_SESSION_GONE', 'AMBIGUOUS_TARGET', 'INPUT_REJECTED_ENTER_POLICY']) {
  test(`FR-MSG-004 AC-4: an entrance notice the input gateway refused with ${code} is sent again by the next delivery, and pasted only once`, async () => {
    const net = new FakeNetwork();
    const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'a1' }]);
    alice.bracketed.add('a1');
    alice.refusePaste.set('a1', code);
    const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
    const roomId = (created.room as Rec).id as string;
    await net.idle();
    alice.refusePaste.delete('a1');
    for (const text of ['거부 뒤 첫 글', '거부 뒤 둘째 글']) {
      await alice.svc.postFromUi(roomId, text);
      await net.idle();
    }
    const pasted = pastedText(alice, 'a1');
    assert.equal(pasted.split('이 세션이 방에 들어왔습니다').length - 1, 1, `notice not sent again exactly once: ${pasted}`);
    assert.ok(pasted.indexOf('이 세션이 방에 들어왔습니다') < pasted.indexOf('거부 뒤 첫 글'), pasted);
  });
}

// Issue #380 (R3-004 of #281): the keeping PC answers the join, then numbers a message for the joining sessions before the
// joining PC has fetched the history. That message arrives as history only: the push of it finds no room record there yet.
const JOINING = [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }];

function pasteCount(server: FakeServer, sessionKey: string, text: string): number {
  return server.pastes.filter((paste) => paste.sessionKey === sessionKey && paste.text.includes(text)).length;
}

const WITH_SESSIONS = { sessions: ['b1', 'b2'], personOnly: false };

/** alice keeps a room that already holds '참여 전 글'; bob has its invitation and has not answered it. */
async function invitedToRoom() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', JOINING);
  net.befriend('alice', 'bob');
  for (const [server, key] of [[alice, 'a1'], [bob, 'b1'], [bob, 'b2']] as const) server.bracketed.add(key);
  const created = await alice.svc.createRoom({ name: '팀', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await alice.svc.postFromUi(roomId, '참여 전 글');
  await net.idle();
  return { net, alice, bob, roomId, inviteId: bob.svc.state().invites[0]!.id };
}

/** Picks the calls that fetch history or sync from `node`, for FakeNetwork.hold. */
function historyFetchOf(node: string): (call: { from: string; tool: string }) => boolean {
  return (call) => call.from === node && call.tool === 'buildergate.room.peer.sync';
}

/**
 * alice keeps a room that already holds '참여 전 글'. bob accepts with b1 and b2; his first history fetch is held, so `between`
 * runs on alice after her join answer and before bob has the history. `answer` rewrites the join answer bob gets.
 */
async function joinWithHistoryHeld(between: (alice: FakeServer, roomId: string) => Promise<void>, answer: (joined: Rec) => Rec = (joined) => joined) {
  const { net, alice, bob, roomId, inviteId } = await invitedToRoom();
  const peerJoin = alice.svc.peerJoin.bind(alice.svc);
  alice.svc.peerJoin = async (from: string, args: Rec) => answer(await peerJoin(from, args));
  net.hold = historyFetchOf('bob');
  const accepting = bob.svc.acceptInvite(inviteId, WITH_SESSIONS);
  await turns();
  assert.equal(net.heldCount, 1, 'the join is answered and the first history fetch waits');
  await between(alice, roomId);
  await alice.svc.idle();
  net.hold = null;
  net.releaseHeld(true);
  const accepted = await accepting as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  return { net, alice, bob, roomId };
}

async function restartJoining(net: FakeNetwork, bob: FakeServer): Promise<FakeServer> {
  net.clock += MINUTE;
  const restarted = await net.add('bob', JOINING, bob.store);
  for (const key of ['b1', 'b2']) restarted.bracketed.add(key);
  return restarted;
}

test('FR-MSG-010 AC-5 repro #380: a message numbered after the join answer is pasted once into each joining session it is for, and the room gets the receipt', async () => {
  const { alice, bob, roomId } = await joinWithHistoryHeld(async (host, id) => {
    await host.svc.postFromUi(id, '참여 응답 뒤 글');
    await host.svc.postFromSession('a1', id, 'b1 에게만', ['bob::b1']);
  });
  for (const key of ['b1', 'b2']) {
    assert.equal(pasteCount(bob, key, '참여 응답 뒤 글'), 1, `${key}: not pasted exactly once: ${JSON.stringify(bob.pastes)}`);
    const pasted = pastedText(bob, key);
    assert.ok(pasted.indexOf('이 세션이 방에 들어왔습니다') < pasted.indexOf('참여 응답 뒤 글'), `${key}: pasted before the entrance notice: ${pasted}`);
  }
  assert.equal(pasteCount(bob, 'b1', 'b1 에게만'), 1, `b1 is its target: ${JSON.stringify(bob.pastes)}`);
  assert.equal(pasteCount(bob, 'b2', 'b1 에게만'), 0, `b2 is not its target: ${JSON.stringify(bob.pastes)}`);
  assert.deepEqual(await receiptsOfText(alice, roomId, '참여 응답 뒤 글'), { targets: 3, delivered: 2, pasted: 3 });
  const one = await receiptsOfText(alice, roomId, 'b1 에게만');
  assert.deepEqual({ targets: one?.targets, pasted: one?.pasted, skipped: one?.skipped }, { targets: 1, pasted: 1, skipped: undefined });
});

test('FR-MSG-010 AC-5 AC-6: what was numbered up to the join answer is not pasted into the joining sessions, and after a restart neither it nor the message already pasted is pasted', async () => {
  const { net, alice, bob, roomId } = await joinWithHistoryHeld(async (host, id) => {
    await host.svc.postFromUi(id, '참여 응답 뒤 글');
  });
  for (const key of ['b1', 'b2']) {
    const pasted = pastedText(bob, key);
    assert.equal(pasted.includes('참여 전 글') || pasted.includes('자리를 비운 동안'), false, `${key}: history up to the join answer was pasted: ${pasted}`);
    // Without this the lines above hold for a session that is given nothing at all.
    assert.equal(pasteCount(bob, key, '참여 응답 뒤 글'), 1, `${key}: the later message was not pasted exactly once: ${pasted}`);
  }
  const restarted = await restartJoining(net, bob);
  await alice.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  for (const key of ['b1', 'b2']) {
    const pasted = pastedText(restarted, key);
    assert.equal(pasteCount(restarted, key, '재시작 뒤 글'), 1, `${key}: ${pasted}`);
    assert.equal(pasted.includes('참여 전 글') || pasted.includes('자리를 비운 동안'), false, `${key}: history up to the join answer was pasted after the restart: ${pasted}`);
    assert.equal(pasted.includes('참여 응답 뒤 글'), false, `${key}: pasted a second time after the restart: ${pasted}`);
  }
  assert.deepEqual(await receiptsOfText(alice, roomId, '참여 응답 뒤 글'), { targets: 3, delivered: 2, pasted: 3 }, 'the restart changed the receipt');
});

// FR-MSG-010 AC-7: a keeping PC whose join answer carries no number that can split the history.
const NO_USABLE_SEQ: Array<[label: string, lastSeq: unknown]> = [['no lastSeq', undefined], ['a lastSeq that is not a number', null]];

for (const [label, lastSeq] of NO_USABLE_SEQ) {
  test(`FR-MSG-010 AC-7: with ${label} in the join answer, nothing of the fetched history is pasted, also after a restart, and later messages are`, async () => {
    const { net, alice, bob, roomId } = await joinWithHistoryHeld(async (host, id) => {
      await host.svc.postFromUi(id, '참여 응답 뒤 글');
    }, (joined) => {
      const { lastSeq: _removed, ...room } = joined.room as Rec;
      return { ...joined, room: lastSeq === undefined ? room : { ...room, lastSeq } };
    });
    await alice.svc.postFromUi(roomId, '참여 뒤 글');
    await net.idle();
    for (const key of ['b1', 'b2']) {
      const pasted = pastedText(bob, key);
      assert.equal(pasted.includes('참여 전 글') || pasted.includes('참여 응답 뒤 글') || pasted.includes('자리를 비운 동안'), false,
        `${key}: fetched history was pasted: ${pasted}`);
      // Without this the line above holds for a room that never delivers anything here.
      assert.equal(pasteCount(bob, key, '참여 뒤 글'), 1, `${key}: a message after the join was not pasted exactly once: ${pasted}`);
    }
    const restarted = await restartJoining(net, bob);
    await alice.svc.postFromUi(roomId, '재시작 뒤 글');
    await net.idle();
    for (const key of ['b1', 'b2']) {
      const pasted = pastedText(restarted, key);
      assert.equal(pasteCount(restarted, key, '재시작 뒤 글'), 1, `${key}: ${pasted}`);
      assert.equal(pasted.includes('참여 전 글') || pasted.includes('참여 응답 뒤 글') || pasted.includes('자리를 비운 동안'), false,
        `${key}: fetched history was pasted after the restart: ${pasted}`);
    }
  });
}

// Review of #380 (M-1): a second join of the same room — the same invitation accepted twice, or its retry started by the link
// coming up and by the tick — must not write the later message, or the entrance notice, a second time.
const NOTICE = '이 세션이 방에 들어왔습니다';

function assertPastedOnce(server: FakeServer, text: string, why: string): void {
  for (const key of ['b1', 'b2']) {
    assert.equal(pasteCount(server, key, text), 1, `${key}: '${text}' not pasted exactly once (${why}): ${JSON.stringify(server.pastes)}`);
    assert.equal(pasteCount(server, key, NOTICE), 1, `${key}: the entrance notice not pasted exactly once (${why}): ${JSON.stringify(server.pastes)}`);
  }
}

/** After a restart of bob and one new message: the new message is pasted once and `text` not again. */
async function assertNotPastedAfterRestart(net: FakeNetwork, alice: FakeServer, bob: FakeServer, roomId: string, text: string): Promise<void> {
  const restarted = await restartJoining(net, bob);
  await alice.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  for (const key of ['b1', 'b2']) {
    assert.equal(pasteCount(restarted, key, '재시작 뒤 글'), 1, `${key}: ${JSON.stringify(restarted.pastes)}`);
    assert.equal(pasteCount(restarted, key, text) + pasteCount(restarted, key, '자리를 비운 동안'), 0,
      `${key}: '${text}' pasted again after the restart: ${JSON.stringify(restarted.pastes)}`);
  }
}

/** bob accepted while alice was off, so the invitation waits to be joined again; alice is back on. */
async function acceptedWhileHostOff() {
  const made = await invitedToRoom();
  const { net, bob, inviteId } = made;
  net.online.delete('alice');
  const waiting = await bob.svc.acceptInvite(inviteId, WITH_SESSIONS) as Rec;
  assert.equal(waiting.pending, true, JSON.stringify(waiting));
  net.online.add('alice');
  return made;
}

test('FR-MSG-010 AC-5 AC-6: an accepted invitation joined again by the link coming up and by the tick at once pastes the later message once, also after a restart', async () => {
  const { net, alice, bob, roomId } = await acceptedWhileHostOff();
  net.hold = historyFetchOf('bob');
  bob.svc.onLinkConnected('alice');
  const ticking = bob.svc.tick();
  await turns(40);
  assert.ok(net.heldCount >= 1, 'the join is answered and a history fetch waits');
  await alice.svc.postFromUi(roomId, '참여 응답 뒤 글');
  await alice.svc.idle();
  net.hold = null;
  net.releaseHeld(true);
  await ticking;
  await net.idle();
  assertPastedOnce(bob, '참여 응답 뒤 글', 'two joins inside the window');
  assert.deepEqual(await receiptsOfText(alice, roomId, '참여 응답 뒤 글'), { targets: 3, delivered: 2, pasted: 3 });
  await assertNotPastedAfterRestart(net, alice, bob, roomId, '참여 응답 뒤 글');
});

test('FR-MSG-010 AC-5: a second join whose history fetch ends after the first join does not paste again a message the first one already got', async () => {
  const { net, alice, bob, roomId } = await acceptedWhileHostOff();
  let fetches = 0;
  net.hold = (call) => historyFetchOf('bob')(call) && (fetches += 1) === 2;
  bob.svc.onLinkConnected('alice');
  const ticking = bob.svc.tick();
  await turns(40);
  assert.equal(bob.svc.state().rooms.length, 1, 'the first join is done');
  await alice.svc.postFromUi(roomId, '첫 참여 뒤 글');
  await alice.svc.idle();
  await turns(50);
  assert.equal(pasteCount(bob, 'b1', '첫 참여 뒤 글'), 1, `the push was not pasted: ${JSON.stringify(bob.pastes)}`);
  net.hold = null;
  net.releaseHeld(true);
  await ticking;
  await net.idle();
  assertPastedOnce(bob, '첫 참여 뒤 글', 'the second join ended later');
  await assertNotPastedAfterRestart(net, alice, bob, roomId, '첫 참여 뒤 글');
});

test('FR-MSG-010 AC-5: a join answer that arrives for a room already entered keeps the room record, so nothing it pasted is pasted again', async () => {
  const { net, alice, bob, roomId, inviteId } = await invitedToRoom();
  const peerJoin = alice.svc.peerJoin.bind(alice.svc);
  let answers = 0;
  let deliverSecond: () => void = () => undefined;
  const secondHeld = new Promise<void>((resolve) => { deliverSecond = resolve; });
  // The second answer is made before the message below is numbered and reaches bob after the first join is done.
  alice.svc.peerJoin = async (from: string, args: Rec) => {
    const answer = await peerJoin(from, args);
    if ((answers += 1) === 2) await secondHeld;
    return answer;
  };
  const first = bob.svc.acceptInvite(inviteId, WITH_SESSIONS);
  const second = bob.svc.acceptInvite(inviteId, WITH_SESSIONS);
  assert.equal((await first as Rec).ok, true);
  await turns();
  assert.equal(answers, 2, 'the second join is answered and its answer waits');
  await alice.svc.postFromUi(roomId, '첫 참여 뒤 글');
  await alice.svc.idle();
  await turns(50);
  assert.equal(pasteCount(bob, 'b1', '첫 참여 뒤 글'), 1, `the push was not pasted: ${JSON.stringify(bob.pastes)}`);
  deliverSecond();
  assert.equal((await second as Rec).ok, true);
  await net.idle();
  assertPastedOnce(bob, '첫 참여 뒤 글', 'the second answer came after the first join');
  assert.deepEqual(bob.svc.state().invites, [], 'the invitation is gone');
  await assertNotPastedAfterRestart(net, alice, bob, roomId, '첫 참여 뒤 글');
});

test('FR-MSG-010 AC-5 AC-6: the same invitation accepted twice at once pastes the later message once, also after a restart', async () => {
  const { net, alice, bob, roomId, inviteId } = await invitedToRoom();
  net.hold = historyFetchOf('bob');
  const first = bob.svc.acceptInvite(inviteId, WITH_SESSIONS);
  const second = bob.svc.acceptInvite(inviteId, WITH_SESSIONS);
  await turns();
  assert.ok(net.heldCount >= 1, 'the join is answered and a history fetch waits');
  await alice.svc.postFromUi(roomId, '참여 응답 뒤 글');
  await alice.svc.idle();
  net.hold = null;
  net.releaseHeld(true);
  assert.deepEqual([(await first as Rec).ok, (await second as Rec).ok], [true, true]);
  await net.idle();
  assertPastedOnce(bob, '참여 응답 뒤 글', 'two accepts at once');
  assert.deepEqual(await receiptsOfText(alice, roomId, '참여 응답 뒤 글'), { targets: 3, delivered: 2, pasted: 3 });
  await assertNotPastedAfterRestart(net, alice, bob, roomId, '참여 응답 뒤 글');
});

// Review of #380 (L-1): a push that arrives while the join is still keeping the room must not get ahead of the later message.
test('FR-MSG-010 AC-5: a message pushed while the joined room is being kept is pasted after the message numbered before it, and both stay in the log', async () => {
  const { net, alice, bob, roomId, inviteId } = await invitedToRoom();
  net.hold = historyFetchOf('bob');
  const accepting = bob.svc.acceptInvite(inviteId, WITH_SESSIONS);
  await turns();
  await alice.svc.postFromUi(roomId, '참여 응답 뒤 글');
  await alice.svc.idle();
  const writeLog = bob.store.writeLog.bind(bob.store);
  let pushed = false;
  bob.store.writeLog = async (id, log) => {
    await writeLog(id, log);
    if (pushed) return;
    pushed = true;
    await alice.svc.postFromUi(roomId, '보관 중에 온 글');
    await turns(30);
  };
  net.hold = null;
  net.releaseHeld(true);
  assert.equal((await accepting as Rec).ok, true);
  await net.idle();
  assert.equal(pushed, true, 'the push happened while the room was being kept');
  for (const key of ['b1', 'b2']) {
    const pasted = pastedText(bob, key);
    assert.equal(pasteCount(bob, key, '참여 응답 뒤 글'), 1, pasted);
    assert.equal(pasteCount(bob, key, '보관 중에 온 글'), 1, pasted);
    assert.ok(pasted.indexOf(NOTICE) < pasted.indexOf('참여 응답 뒤 글') && pasted.indexOf('참여 응답 뒤 글') < pasted.indexOf('보관 중에 온 글'), `${key}: order lost: ${pasted}`);
  }
  const texts = (log: Rec[]) => log.map((message) => message.text).filter((text) => text === '참여 응답 뒤 글' || text === '보관 중에 온 글');
  assert.deepEqual(texts((await bob.svc.getRoom(roomId, {}) as Rec).messages as Rec[]), ['참여 응답 뒤 글', '보관 중에 온 글'], 'the room log shown');
  assert.deepEqual(texts(await bob.store.readLog(roomId) as unknown as Rec[]), ['참여 응답 뒤 글', '보관 중에 온 글'], 'the room log stored');
});

// Review of #380 (L-5): joining as a person only pastes nothing, and the keeping PC counts the later message as delivered
// here exactly like a message it pushes after the join.
test('FR-MSG-010 AC-5: after a person-only join the later message is pasted nowhere here and its receipt equals that of a pushed message', async () => {
  const { net, alice, bob, roomId, inviteId } = await invitedToRoom();
  net.hold = historyFetchOf('bob');
  const accepting = bob.svc.acceptInvite(inviteId, { sessions: [], personOnly: true });
  await turns();
  assert.equal(net.heldCount, 1, 'the join is answered and the first history fetch waits');
  await alice.svc.postFromUi(roomId, '참여 응답 뒤 글');
  await alice.svc.idle();
  net.hold = null;
  net.releaseHeld(true);
  assert.equal((await accepting as Rec).ok, true);
  await net.idle();
  await alice.svc.postFromUi(roomId, '참여 뒤 글');
  await net.idle();
  assert.deepEqual(bob.pastes, []);
  assert.deepEqual(await receiptsOfText(alice, roomId, '참여 뒤 글'), { targets: 1, delivered: 2, pasted: 1 }, 'a pushed message');
  assert.deepEqual(await receiptsOfText(alice, roomId, '참여 응답 뒤 글'), { targets: 1, delivered: 2, pasted: 1 }, 'the later message');
});

// Review of #380 (M-1): a join that failed while the room was being kept leaves no room here and does not stand in the way
// of the next try.
test('FR-MSG-010 AC-3 AC-5: after a join that failed while the room was being kept, accepting again enters the room with its history and pastes once', async () => {
  const { net, alice, bob, roomId, inviteId } = await invitedToRoom();
  const writeLog = bob.store.writeLog.bind(bob.store);
  let failed = false;
  bob.store.writeLog = async (id, log) => {
    if (failed) return writeLog(id, log);
    failed = true;
    throw new Error('disk full');
  };
  await assert.rejects(bob.svc.acceptInvite(inviteId, WITH_SESSIONS), /disk full/u);
  await net.idle();
  assert.deepEqual(bob.svc.state().rooms.map((room) => room.id), [], 'a room that was not kept is not listed');
  const again = await bob.svc.acceptInvite(inviteId, WITH_SESSIONS) as Rec;
  assert.equal(again.ok, true, JSON.stringify(again));
  await net.idle();
  await alice.svc.postFromUi(roomId, '다시 참여 뒤 글');
  await net.idle();
  const kept = ((await bob.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).map((message) => message.text);
  assert.ok(kept.includes('참여 전 글') && kept.includes('다시 참여 뒤 글'), `history missing: ${JSON.stringify(kept)}`);
  assertPastedOnce(bob, '다시 참여 뒤 글', 'the join was tried again');
  assert.equal(pasteCount(bob, 'b1', '참여 전 글'), 0, JSON.stringify(bob.pastes));
});
