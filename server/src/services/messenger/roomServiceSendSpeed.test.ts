// FR-MSG-024 (#363): a send answers once the message is numbered and stored; every paste arrives later as a
// receipt. Measured before this change: 1052 ms per send with one agent target, 1.0 ms of it numbering and log append
// (docs/research/messenger-attachments/investigation/send-latency-measured.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { FakeNetwork, type FakeServer } from './testHarness.js';
import { createMemoryRoomStore, type RoomStore } from './roomStore.js';
import { ROOM_PEER } from './roomService.js';
import { DEFAULT_SUBMIT_ENTER_DELAY, submitEnterDelayMs } from '../submitDelivery.js';
import { buildRoomPaste } from './pasteFrame.js';

type Rec = Record<string, unknown>;

const BUSY = 'INPUT_REJECTED_REPLAY_PENDING';

/** Lets queued promise callbacks and I/O callbacks run until `done` holds; fails after a bounded number of turns. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 500; turn += 1) {
    if (done()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`never happened: ${what}`);
}

async function soloRoom(sessions: string[], store?: RoomStore) {
  const net = new FakeNetwork();
  const alice = await net.add('alice', sessions.map((sessionKey) => ({ sessionKey, name: sessionKey })), store);
  for (const key of sessions) alice.bracketed.add(key);
  const created = await alice.svc.createRoom({ name: 'r', sessions, people: [] }) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  alice.pastes.length = 0;
  return { net, alice, roomId };
}

async function join(net: FakeNetwork, host: FakeServer, member: FakeServer, name: string, hostSessions: string[], memberSessions: string[]) {
  const created = await host.svc.createRoom({ name, sessions: hostSessions, people: [member.name] }) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  const invite = member.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  const accepted = await member.svc.acceptInvite(invite.id, { sessions: memberSessions, personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  return roomId;
}

async function hostAndMember() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }, { sessionKey: 'a2', name: 'second' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }]);
  net.befriend('alice', 'bob');
  const roomId = await join(net, alice, bob, '팀', ['a1', 'a2'], ['b1', 'b2']);
  alice.pastes.length = 0;
  bob.pastes.length = 0;
  return { net, alice, bob, roomId };
}

async function view(server: FakeServer, roomId: string): Promise<Rec> {
  return await server.svc.getRoom(roomId, {}) as Rec;
}

async function messageById(server: FakeServer, roomId: string, messageId: string): Promise<Rec | undefined> {
  return ((await view(server, roomId)).messages as Rec[]).find((message) => message.clientMsgId === messageId);
}

function texts(server: FakeServer, sessionKey: string): string[] {
  return server.pastes.filter((paste) => paste.sessionKey === sessionKey).map((paste) => paste.text);
}

// @req FR-MSG-024 AC-1
test('FR-MSG-024 AC-1, FR-MSG-004 AC-14: measured with the real Enter delay, the keeping PC answers in well under 100 ms; the paste ends later and is counted in the receipts', async () => {
  const { net, alice, roomId } = await soloRoom(['a1']);
  const text = '배포 확인 부탁';
  alice.pasteMs = submitEnterDelayMs(`[BG-ROOM:r | alice] ${text}`);
  assert.ok(alice.pasteMs >= DEFAULT_SUBMIT_ENTER_DELAY.baseMs, `the paste takes the real delay (${alice.pasteMs} ms)`);
  const started = performance.now();
  const sent = await alice.svc.postFromUi(roomId, text) as Rec;
  const answeredMs = performance.now() - started;
  const pastesAtAnswer = alice.pastes.length;
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.ok(answeredMs < 100, `the send answered after ${answeredMs.toFixed(1)} ms`);
  assert.equal(pastesAtAnswer, 0, 'the answer came before the paste ended');
  await net.idle();
  const pastedMs = performance.now() - started;
  assert.ok(pastedMs >= alice.pasteMs - 5, `the paste still took its time (${pastedMs.toFixed(0)} ms)`);
  assert.deepEqual(texts(alice, 'a1'), [`[BG-ROOM:r | alice] ${text}`]);
  assert.deepEqual((await messageById(alice, roomId, sent.messageId as string))?.receipts, { targets: 1, delivered: 1, pasted: 1 });
});

// @req FR-MSG-024 AC-1
test('FR-MSG-024 AC-1, FR-MSG-004 AC-14: an agent send answers before a 5 s paste into another local session ends', async () => {
  const { net, alice, roomId } = await soloRoom(['a1', 'a2']);
  alice.pasteMs = 5_000;
  const started = performance.now();
  const sent = await alice.svc.postFromSession('a1', roomId, '끝났습니다') as Rec;
  const answeredMs = performance.now() - started;
  assert.equal(sent.status, 'sequenced');
  assert.equal(alice.pastes.length, 0, 'answered while the paste is still running');
  assert.ok(answeredMs < 1_000, `answered after ${answeredMs.toFixed(0)} ms`);
  await net.idle();
  assert.deepEqual(texts(alice, 'a2'), ['[BG-ROOM:r | a1] 끝났습니다']);
  assert.deepEqual((await messageById(alice, roomId, sent.messageId as string))?.receipts, { targets: 1, delivered: 1, pasted: 1 });
});

// @req FR-MSG-024 AC-2
test('FR-MSG-024 AC-2: the answer is {ok, messageId, seq, held, status, delivery} with the planned count of every target session here and elsewhere', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const fromHost = await alice.svc.postFromUi(roomId, '전체에게') as Rec;
  assert.deepEqual(Object.keys(fromHost).sort(), ['delivery', 'held', 'messageId', 'ok', 'seq', 'status']);
  assert.deepEqual(fromHost.delivery, { pasted: 0, waiting: 4 });
  const toOne = await alice.svc.postFromUi(roomId, '@bob::api 확인') as Rec;
  assert.deepEqual(toOne.delivery, { pasted: 0, waiting: 1 });
  const fromMember = await bob.svc.postFromSession('b1', roomId, '멤버가 보냄') as Rec;
  assert.equal(fromMember.status, 'sequenced');
  assert.deepEqual(Object.keys(fromMember).sort(), ['delivery', 'held', 'messageId', 'ok', 'seq', 'status']);
  assert.deepEqual(fromMember.delivery, { pasted: 0, waiting: 3 }, 'a1, a2 and b2; never the sending session');
  await net.idle();
});

// @req FR-MSG-024 AC-3
test('FR-MSG-024 AC-3, FR-MSG-004 AC-15: a paste and a refusal at once both reach the receipts after the answer, announced with the reason receipt', async () => {
  const { net, alice, roomId } = await soloRoom(['a1', 'a2']);
  alice.refusePaste.set('a1', BUSY);
  alice.notes.length = 0;
  const sent = await alice.svc.postFromUi(roomId, '두 세션에') as Rec;
  assert.deepEqual(sent.delivery, { pasted: 0, waiting: 2 });
  const notesAtAnswer = alice.notes.length;
  await net.idle();
  assert.deepEqual((await messageById(alice, roomId, sent.messageId as string))?.receipts,
    { targets: 2, delivered: 1, pasted: 1, skipped: 1, skippedReasons: { INPUT_BUSY: 1 } });
  assert.ok(alice.notes.slice(notesAtAnswer).some((note) => note.roomId === roomId && note.reason === 'receipt'), JSON.stringify(alice.notes));
});

// @req FR-MSG-024 AC-4
test('FR-MSG-024 AC-4: a member PC whose post is numbered within the wait answers sequenced with that seq', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const sent = await bob.svc.postFromSession('b1', roomId, '바로 받음') as Rec;
  assert.equal(sent.status, 'sequenced');
  assert.equal(typeof sent.seq, 'number');
  assert.ok(bob.sleeps.includes(1_000), 'the member asked for the 1 s wait');
  await net.idle();
  assert.equal((await messageById(alice, roomId, sent.messageId as string))?.seq, sent.seq);
});

// @req FR-MSG-024 AC-5 AC-6 FR-MSG-011 AC-5 AC-6
test('FR-MSG-024 AC-5, FR-MSG-011 AC-5/AC-6: after the 1 s wait a member answers waiting-host while the post is open; a late failure pastes here and marks localReceipt afterwards', async () => {
  const { net, bob, roomId } = await hostAndMember();
  net.hold = (call) => call.tool === ROOM_PEER.post;
  const sending = bob.svc.postFromSession('b1', roomId, '반쯤 끊긴 링크');
  await until(() => net.heldCount === 1 && bob.hostWaits.length === 1, 'the post is open and the member waits');
  assert.equal(net.endHostWaits('bob'), 1);
  const sent = await sending as Rec;
  assert.equal(sent.status, 'waiting-host');
  assert.equal(sent.seq, null);
  assert.deepEqual(sent.delivery, { pasted: 0, waiting: 3 });
  assert.equal(net.heldCount, 1, 'the post is still open after the answer');
  assert.deepEqual(bob.pastes, [], 'nothing pasted before the post settles');
  net.releaseHeld(false);
  await net.idle();
  assert.deepEqual(texts(bob, 'b2'), ['[BG-ROOM:팀 | api] 반쯤 끊긴 링크']);
  const after = await view(bob, roomId);
  assert.deepEqual((after.outbox as Rec[]).map((message) => [message.clientMsgId, message.localReceipt]), [[sent.messageId, { pasted: 1 }]]);
  assert.equal(typeof (after.host as Rec).offlineSince, 'string', 'the host-missed handling ran');
});

// @req FR-MSG-024 AC-5
test('FR-MSG-024 AC-5: a post that succeeds after the member answered waiting-host runs the host-reached handling and the message is numbered once', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  net.hold = (call) => call.tool === ROOM_PEER.post;
  const sending = bob.svc.postFromSession('b1', roomId, '늦게 도착');
  await until(() => net.heldCount === 1 && bob.hostWaits.length === 1, 'the post is open and the member waits');
  net.endHostWaits('bob');
  const sent = await sending as Rec;
  assert.equal(sent.status, 'waiting-host');
  net.hold = null;
  net.releaseHeld(true);
  await net.idle();
  const stored = ((await view(alice, roomId)).messages as Rec[]).filter((message) => message.clientMsgId === sent.messageId);
  assert.equal(stored.length, 1);
  assert.equal(typeof stored[0]!.seq, 'number');
  const onBob = await view(bob, roomId);
  assert.deepEqual(onBob.outbox, []);
  assert.equal((onBob.host as Rec).online, true);
  assert.deepEqual(texts(bob, 'b2'), ['[BG-ROOM:팀 | api] 늦게 도착'], 'pasted here once, from the numbered copy');
});

// @req FR-MSG-024 AC-6
test('FR-MSG-024 AC-6: with the keeping PC away, the member answers before its own slow local paste ends', async () => {
  const { net, bob, roomId } = await hostAndMember();
  net.online.delete('alice');
  bob.pasteMs = 2_000;
  const started = performance.now();
  const sent = await bob.svc.postFromSession('b1', roomId, '호스트 없음') as Rec;
  const answeredMs = performance.now() - started;
  assert.equal(sent.status, 'waiting-host');
  assert.ok(answeredMs < 1_000, `answered after ${answeredMs.toFixed(0)} ms`);
  assert.equal(bob.pastes.length, 0, 'the local paste had not ended');
  await net.idle();
  assert.deepEqual(texts(bob, 'b2'), ['[BG-ROOM:팀 | api] 호스트 없음']);
  assert.deepEqual(((await view(bob, roomId)).outbox as Rec[])[0]!.localReceipt, { pasted: 1 });
});

// @req FR-MSG-024 AC-8
test('FR-MSG-024 AC-8: a repeated clientMsgId from this PC with the same text answers the stored message and stores nothing new', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const id = 'cm_retrySafe01';
  const first = await alice.svc.postFromUi(roomId, '한 번만', { clientMsgId: id }) as Rec;
  assert.equal(first.messageId, id);
  const again = await alice.svc.postFromUi(roomId, '한 번만', { clientMsgId: id }) as Rec;
  assert.deepEqual([again.ok, again.messageId, again.seq, again.status], [true, id, first.seq, 'sequenced']);
  await net.idle();
  assert.equal(((await view(alice, roomId)).messages as Rec[]).filter((message) => message.clientMsgId === id).length, 1);
  assert.equal(texts(bob, 'b1').length, 1, 'pasted once');

  net.online.delete('alice');
  const kept = 'cm_retryOutbox1';
  const queued = await bob.svc.postFromUi(roomId, '보관됨', { clientMsgId: kept }) as Rec;
  assert.equal(queued.status, 'waiting-host');
  const repeated = await bob.svc.postFromUi(roomId, '보관됨', { clientMsgId: kept }) as Rec;
  assert.deepEqual([repeated.ok, repeated.messageId, repeated.seq, repeated.status], [true, kept, null, 'waiting-host']);
  await net.idle();
  assert.equal(((await view(bob, roomId)).outbox as Rec[]).length, 1);
});

// @req FR-MSG-024 AC-9
test('FR-MSG-024 AC-9: a repeated clientMsgId with another text, or one that belongs to another sender, is refused with VALIDATION_ERROR', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const id = 'cm_takenText01';
  await alice.svc.postFromUi(roomId, '원래 글', { clientMsgId: id });
  const otherText = await alice.svc.postFromUi(roomId, '다른 글', { clientMsgId: id }) as Rec;
  assert.deepEqual([otherText.ok, otherText.code], [false, 'VALIDATION_ERROR']);
  const fromAgent = await bob.svc.postFromSession('b1', roomId, '에이전트 글') as Rec;
  await net.idle();
  const otherSender = await alice.svc.postFromUi(roomId, '에이전트 글', { clientMsgId: fromAgent.messageId }) as Rec;
  assert.deepEqual([otherSender.ok, otherSender.code], [false, 'VALIDATION_ERROR']);
  const bad = await alice.svc.postFromUi(roomId, '형식', { clientMsgId: 'nope' }) as Rec;
  assert.deepEqual([bad.ok, bad.code], [false, 'VALIDATION_ERROR']);
  await net.idle();
  assert.equal(((await view(alice, roomId)).messages as Rec[]).filter((message) => message.clientMsgId === id).length, 1);
});

// @req FR-MSG-024 AC-10
test('FR-MSG-024 AC-10: a burst of changes during a full-state save queues one more save carrying the latest state', async () => {
  const base = createMemoryRoomStore();
  const saved: Array<Rec> = [];
  let holdFirst: (() => void) | null = null;
  let holding = false;
  const store: RoomStore = {
    ...base,
    saveState: async (state) => {
      saved.push(JSON.parse(JSON.stringify(state)) as Rec);
      if (holding) {
        holding = false;
        await new Promise<void>((resume) => { holdFirst = resume; });
      }
      await base.saveState(state);
    },
  };
  const { net, alice, roomId } = await soloRoom(['a1'], store);
  for (let seq = 0; seq < 6; seq += 1) await alice.svc.postFromUi(roomId, `글 ${seq}`);
  await net.idle();
  saved.length = 0;
  holding = true;
  await alice.svc.markRead(roomId, 1);
  await until(() => holdFirst !== null, 'the first save runs');
  for (const seq of [2, 3, 4, 5, 6]) await alice.svc.markRead(roomId, seq);
  assert.equal(saved.length, 1, 'only the running save started');
  holdFirst!();
  await net.idle();
  assert.equal(saved.length, 2, 'one more save for the whole burst');
  const rooms = saved[1]!.rooms as Array<{ meta: { readSeq: number } }>;
  assert.equal(rooms[0]!.meta.readSeq, 6, 'the queued save carries the latest state');
});

// @req FR-MSG-024 AC-11
test('FR-MSG-024 AC-11: a receipts save that does not end never holds the next append of the room', async () => {
  const base = createMemoryRoomStore();
  let hold = false;
  const store: RoomStore = {
    ...base,
    writeReceipts: async (roomId, value) => {
      if (hold) await new Promise<void>(() => undefined);
      await base.writeReceipts(roomId, value);
    },
  };
  const { alice, roomId } = await soloRoom(['a1'], store);
  hold = true;
  await alice.svc.postFromUi(roomId, '첫째');
  await until(() => alice.pastes.length === 1, 'the first message is pasted and its receipt saved');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await Promise.race([
    alice.svc.postFromUi(roomId, '둘째'),
    new Promise<string>((resolve) => setTimeout(() => resolve('held'), 500)),
  ]);
  assert.notEqual(second, 'held', 'the second send waited behind the receipts save');
  assert.equal((second as Rec).ok, true);
});

// @req FR-MSG-024 AC-12
test('FR-MSG-024 AC-12: one unreachable keeping PC delays no other room in a sync, and a room whose sync still runs is skipped', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  const carol = await net.add('carol', [{ sessionKey: 'c1', name: 'tester' }]);
  net.befriend('alice', 'bob');
  net.befriend('bob', 'carol');
  await join(net, alice, bob, '느린 방', ['a1'], ['b1']);
  await join(net, carol, bob, '빠른 방', ['c1'], ['b1']);
  const syncsTo = (node: string) => net.calls.filter((call) => call.from === 'bob' && call.to === node && call.tool === ROOM_PEER.sync).length;
  const before = { alice: syncsTo('alice'), carol: syncsTo('carol') };
  net.hold = (call) => call.to === 'alice' && call.tool === ROOM_PEER.sync;
  const first = bob.svc.tick();
  await until(() => net.heldCount === 1 && syncsTo('carol') === before.carol + 1, 'the other room synced while the first hangs');
  const second = bob.svc.tick();
  await until(() => syncsTo('carol') === before.carol + 2, 'the second run syncs the other room');
  await second;
  assert.equal(syncsTo('alice'), before.alice + 1, 'the room whose sync still runs was skipped');
  net.hold = null;
  net.releaseHeld(false);
  await first;
  await net.idle();
});

// @req FR-MSG-024 AC-12
test('FR-MSG-024 AC-12: kept receipts are sent at once, not one after another', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  net.dropTools.add(ROOM_PEER.receipt);
  await alice.svc.postFromUi(roomId, '하나');
  await alice.svc.postFromUi(roomId, '둘');
  await net.idle();
  net.dropTools.delete(ROOM_PEER.receipt);
  net.hold = (call) => call.tool === ROOM_PEER.receipt;
  const ticking = bob.svc.tick();
  await until(() => net.heldCount === 2, 'both kept receipts are on their way together');
  net.hold = null;
  net.releaseHeld(true);
  await ticking;
  await net.idle();
  const messages = (await view(alice, roomId)).messages as Rec[];
  for (const message of messages.slice(-2)) assert.deepEqual(message.receipts, { targets: 4, delivered: 2, pasted: 4 });
});

// @req FR-MSG-024 AC-13
test('FR-MSG-024 AC-13: early answers keep the order — numbers only from the keeping PC, the member log follows seq + 1', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const sends = await Promise.all([
    bob.svc.postFromSession('b1', roomId, '하나'),
    bob.svc.postFromSession('b1', roomId, '둘'),
    alice.svc.postFromUi(roomId, '셋'),
    bob.svc.postFromSession('b1', roomId, '넷'),
  ]) as Rec[];
  await net.idle();
  const hostLog = ((await view(alice, roomId)).messages as Rec[]).filter((message) => message.from && (message.from as Rec).kind !== 'system');
  const memberLog = ((await view(bob, roomId)).messages as Rec[]).filter((message) => message.from && (message.from as Rec).kind !== 'system');
  const seqs = hostLog.map((message) => message.seq as number);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.deepEqual(memberLog.map((message) => [message.seq, message.clientMsgId]), hostLog.map((message) => [message.seq, message.clientMsgId]));
  assert.deepEqual(new Set(hostLog.map((message) => message.clientMsgId)), new Set(sends.map((sent) => sent.messageId)));
  for (const sent of sends) assert.equal(typeof sent.seq, 'number');
});

// @req FR-MSG-024 AC-14
test('FR-MSG-024 AC-14: the paste framing and the Enter delay are the ones from before this change', async () => {
  assert.deepEqual(DEFAULT_SUBMIT_ENTER_DELAY, { baseMs: 1000, perKbMs: 50 });
  assert.deepEqual(buildRoomPaste('[BG-ROOM:r | alice] 안녕', { bracketed: true, submit: true }), { ok: true, body: '\u001b[200~[BG-ROOM:r | alice] 안녕\u001b[201~', enter: true });
  const { net, alice, roomId } = await soloRoom(['a1']);
  await alice.svc.postFromUi(roomId, '안녕');
  await net.idle();
  assert.deepEqual(alice.pastes, [{ sessionKey: 'a1', text: '[BG-ROOM:r | alice] 안녕', submit: true }]);
});

/** The typed text of each paste, without the [BG-ROOM:… | sender] frame. */
function bodies(server: FakeServer, sessionKey: string): string[] {
  return texts(server, sessionKey).map((text) => text.replace(/^\[BG-ROOM:[^\]]*\] /u, ''));
}

// @req FR-MSG-024 AC-13
test('FR-MSG-024 AC-13, FR-MSG-025 AC-3: on a member PC a message sent after an earlier one answered waiting-host is numbered and pasted after it', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  let firstPost = true;
  net.hold = (call) => {
    if (call.tool !== ROOM_PEER.post || !firstPost) return false;
    firstPost = false;
    return true;
  };
  const sendingFirst = bob.svc.postFromUi(roomId, 'first typed', { clientMsgId: 'cm_firstTyped1' });
  await until(() => net.heldCount === 1 && bob.hostWaits.length === 1, 'the first post is open and the member waits');
  net.endHostWaits('bob');
  const first = await sendingFirst as Rec;
  assert.equal(first.status, 'waiting-host');
  // The browser queue (roomSendQueue) sends the next row as soon as the previous one answered.
  const sendingSecond = bob.svc.postFromUi(roomId, 'second typed', { clientMsgId: 'cm_secondTyped' });
  await until(() => bob.hostWaits.length === 1, 'the second send waits for the keeping PC');
  net.endHostWaits('bob');
  const second = await sendingSecond as Rec;
  assert.equal(second.ok, true, JSON.stringify(second));
  net.hold = null;
  net.releaseHeld(true);
  await net.idle();
  const hostLog = ((await view(alice, roomId)).messages as Rec[]).filter((message) => (message.from as Rec).kind !== 'system');
  const firstSeq = hostLog[0]?.seq as number;
  assert.deepEqual(hostLog.map((message) => [message.seq, message.text]), [[firstSeq, 'first typed'], [firstSeq + 1, 'second typed']]);
  for (const sessionKey of ['a1', 'a2']) assert.deepEqual(bodies(alice, sessionKey), ['first typed', 'second typed'], `pastes into ${sessionKey}`);
  for (const sessionKey of ['b1', 'b2']) assert.deepEqual(bodies(bob, sessionKey), ['first typed', 'second typed'], `pastes into ${sessionKey}`);
});

// @req FR-MSG-024 AC-8
test('FR-MSG-024 AC-8: a repeated clientMsgId answers the stored message even after a session it mentions has left the room', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const id = 'cm_mentionLeft';
  const first = await alice.svc.postFromUi(roomId, '@bob::api 확인', { clientMsgId: id }) as Rec;
  assert.equal(first.ok, true, JSON.stringify(first));
  await net.idle();
  bob.sessions.splice(bob.sessions.findIndex((session) => session.sessionKey === 'b1'), 1);
  await bob.svc.tick();
  await net.idle();
  const fresh = await alice.svc.postFromUi(roomId, '@bob::api 다시') as Rec;
  assert.deepEqual([fresh.ok, fresh.code], [false, 'TARGET_NOT_FOUND'], 'the mentioned session has left the room');
  const before = ((await view(alice, roomId)).messages as Rec[]).length;
  const again = await alice.svc.postFromUi(roomId, '@bob::api 확인', { clientMsgId: id }) as Rec;
  assert.deepEqual([again.ok, again.messageId, again.seq, again.status], [true, id, first.seq, 'sequenced'], JSON.stringify(again));
  await net.idle();
  const after = (await view(alice, roomId)).messages as Rec[];
  assert.equal(after.length, before, 'nothing new is stored');
  assert.equal(after.filter((message) => message.clientMsgId === id).length, 1);
});

/** Posts of bob: the first one waits until released, the later ones go through. */
function holdFirstPost(net: FakeNetwork): void {
  let first = true;
  net.hold = (call) => {
    if (call.tool !== ROOM_PEER.post || !first) return false;
    first = false;
    return true;
  };
}

async function hostOrder(alice: FakeServer, bob: FakeServer, net: FakeNetwork, roomId: string): Promise<void> {
  await net.idle();
  await bob.svc.tick();
  await net.idle();
  const hostLog = ((await view(alice, roomId)).messages as Rec[]).filter((message) => (message.from as Rec).kind !== 'system');
  const firstSeq = hostLog[0]?.seq as number;
  assert.deepEqual(hostLog.map((message) => [message.seq, message.text]), [[firstSeq, 'first typed'], [firstSeq + 1, 'second typed']]);
  for (const sessionKey of ['a1', 'a2']) assert.deepEqual(bodies(alice, sessionKey), ['first typed', 'second typed'], `pastes into ${sessionKey}`);
  for (const sessionKey of ['b1', 'b2']) assert.deepEqual(bodies(bob, sessionKey), ['first typed', 'second typed'], `pastes into ${sessionKey}`);
}

// @req FR-MSG-024 AC-13
test('FR-MSG-024 AC-13, FR-MSG-025 AC-3: a later post never overtakes an earlier one that timed out; after the flush the keeping PC numbers them in typed order', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  holdFirstPost(net);
  const sendingFirst = bob.svc.postFromUi(roomId, 'first typed', { clientMsgId: 'cm_firstTyped1' });
  await until(() => net.heldCount === 1 && bob.hostWaits.length === 1, 'the first post is open and the member waits');
  net.endHostWaits('bob');
  assert.equal((await sendingFirst as Rec).status, 'waiting-host');
  const sendingSecond = bob.svc.postFromUi(roomId, 'second typed', { clientMsgId: 'cm_secondTyped' });
  await until(() => bob.hostWaits.length === 1, 'the second send waits for the keeping PC');
  net.releaseHeld(false);
  net.endHostWaits('bob');
  assert.equal((await sendingSecond as Rec).ok, true);
  net.hold = null;
  await hostOrder(alice, bob, net, roomId);
});

// @req FR-MSG-024 AC-13
test('FR-MSG-024 AC-13, FR-MSG-025 AC-3: a later post never overtakes an earlier one that found the link down; after the flush the keeping PC numbers them in typed order', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  net.dropTools.add(ROOM_PEER.post);
  const sendingFirst = bob.svc.postFromUi(roomId, 'first typed', { clientMsgId: 'cm_firstTyped1' });
  await until(() => bob.hostWaits.length === 1, 'the first send waits for the keeping PC');
  net.endHostWaits('bob');
  assert.equal((await sendingFirst as Rec).status, 'waiting-host');
  await net.idle();
  net.dropTools.delete(ROOM_PEER.post);
  const sendingSecond = bob.svc.postFromUi(roomId, 'second typed', { clientMsgId: 'cm_secondTyped' });
  await until(() => bob.hostWaits.length === 1, 'the second send waits for the keeping PC');
  net.endHostWaits('bob');
  assert.equal((await sendingSecond as Rec).ok, true);
  await hostOrder(alice, bob, net, roomId);
});

// @req FR-MSG-024 AC-5 AC-6
test('FR-MSG-024 AC-5, AC-6: on a hung link one call timeout pastes every waiting message here; no later post waits for a timeout of its own', async () => {
  const { net, bob, roomId } = await hostAndMember();
  net.hold = (call) => call.tool === ROOM_PEER.post;
  const sendingFirst = bob.svc.postFromUi(roomId, 'first typed', { clientMsgId: 'cm_firstTyped1' });
  await until(() => net.heldCount === 1 && bob.hostWaits.length === 1, 'the first post is open and the member waits');
  net.endHostWaits('bob');
  assert.equal((await sendingFirst as Rec).status, 'waiting-host');
  const sendingSecond = bob.svc.postFromUi(roomId, 'second typed', { clientMsgId: 'cm_secondTyped' });
  await until(() => bob.hostWaits.length === 1, 'the second send waits for the keeping PC');
  net.endHostWaits('bob');
  assert.equal((await sendingSecond as Rec).status, 'waiting-host');
  assert.equal(net.heldCount, 1, 'one post is open');
  net.releaseHeld(false);
  await until(() => bodies(bob, 'b2').length === 2, 'both messages are pasted here').catch(() => undefined);
  const pending = net.heldCount;
  const pasted = { b1: bodies(bob, 'b1'), b2: bodies(bob, 'b2') };
  net.hold = null;
  net.releaseHeld(false);
  await net.idle();
  assert.deepEqual(pasted, { b1: ['first typed', 'second typed'], b2: ['first typed', 'second typed'] });
  assert.equal(pending, 0, 'no later post is waiting for its own timeout');
});
