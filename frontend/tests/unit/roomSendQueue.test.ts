// FR-MSG-025: the web client's send queue — a pending row at once, one chain per room in the order typed, failed rows
// with retry and remove. Pure: the request is an injected function.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoomSendQueue, newClientMsgId } from '../../src/components/Messenger/roomSendQueue.ts';

type Answer = { ok: true; messageId: string };

/** A request that ends when the test says so. */
function deferred() {
  let resolve!: (value: Answer) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Answer>((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
}

function setup() {
  const calls: Array<{ roomId: string; text: string; clientMsgId: string; answer: ReturnType<typeof deferred> }> = [];
  const changes: string[] = [];
  let next = 0;
  const queue = createRoomSendQueue<Answer>({
    send: (roomId, text, clientMsgId) => {
      const answer = deferred();
      calls.push({ roomId, text, clientMsgId, answer });
      return answer.promise;
    },
    makeId: () => `cm_test${String(++next).padStart(5, '0')}`,
    onChange: (roomId) => { changes.push(roomId); },
    now: () => new Date('2026-12-06T09:00:00Z'),
  });
  return { queue, calls, changes };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

// @req FR-MSG-025 AC-1
test('FR-MSG-025 AC-1: submit adds a sending row synchronously, before the request starts', () => {
  const { queue, calls, changes } = setup();
  void queue.submit('r1', '안녕');
  assert.deepEqual(queue.rows('r1'), [{ clientMsgId: 'cm_test00001', text: '안녕', at: '2026-12-06T09:00:00.000Z', state: 'sending' }]);
  assert.equal(calls.length, 0, 'the request has not started yet');
  assert.deepEqual(changes, ['r1']);
});

// @req FR-MSG-025 AC-3
test('FR-MSG-025 AC-3: one room sends one at a time in the order typed; another room is not held', async () => {
  const { queue, calls } = setup();
  const first = queue.submit('r1', '하나');
  void queue.submit('r1', '둘');
  void queue.submit('r2', '다른 방');
  await turn();
  assert.deepEqual(calls.map((call) => [call.roomId, call.text]), [['r1', '하나'], ['r2', '다른 방']]);
  calls[0]!.answer.resolve({ ok: true, messageId: calls[0]!.clientMsgId });
  assert.deepEqual(await first, { ok: true, messageId: 'cm_test00001' });
  await turn();
  assert.deepEqual(calls.map((call) => call.text), ['하나', '다른 방', '둘']);
  assert.deepEqual(calls.map((call) => call.clientMsgId), ['cm_test00001', 'cm_test00003', 'cm_test00002']);
});

// @req FR-MSG-025 AC-7
test('FR-MSG-025 AC-7: a refused or failed request turns its row failed with the reason, and later rows still go out', async () => {
  const { queue, calls } = setup();
  const failed = queue.submit('r1', '실패');
  const refused = queue.submit('r1', '거절');
  void queue.submit('r1', '다음');
  await turn();
  calls[0]!.answer.reject(Object.assign(new Error('Room not found'), { code: 'ROOM_NOT_FOUND' }));
  assert.equal(await failed, null);
  await turn();
  calls[1]!.answer.resolve({ ok: false, code: 'VALIDATION_ERROR' } as unknown as Answer);
  assert.equal(await refused, null);
  await turn();
  assert.deepEqual(calls.map((call) => call.text), ['실패', '거절', '다음'], 'the queue went on');
  const rows = queue.rows('r1');
  assert.deepEqual(rows.map((row) => [row.text, row.state, row.failure]), [
    ['실패', 'failed', { code: 'ROOM_NOT_FOUND', message: 'Room not found' }],
    ['거절', 'failed', { code: 'VALIDATION_ERROR', message: '' }],
    ['다음', 'sending', undefined],
  ]);
});

// @req FR-MSG-025 AC-8
test('FR-MSG-025 AC-8: retry sends the same clientMsgId and text again and the row is sending again', async () => {
  const { queue, calls } = setup();
  const failed = queue.submit('r1', '다시');
  await turn();
  calls[0]!.answer.reject(new Error('offline'));
  await failed;
  const retried = queue.retry('r1', 'cm_test00001');
  assert.equal(queue.rows('r1')[0]!.state, 'sending');
  assert.equal(queue.rows('r1')[0]!.failure, undefined);
  await turn();
  assert.deepEqual(calls.map((call) => [call.text, call.clientMsgId]), [['다시', 'cm_test00001'], ['다시', 'cm_test00001']]);
  calls[1]!.answer.resolve({ ok: true, messageId: 'cm_test00001' });
  assert.deepEqual(await retried, { ok: true, messageId: 'cm_test00001' });
  assert.equal(await queue.retry('r1', 'cm_unknown0001'), null, 'an unknown row is not sent');
});

// @req FR-MSG-025 AC-9
test('FR-MSG-025 AC-9: remove drops the row; forget drops rows whose message the room now holds', async () => {
  const { queue, calls } = setup();
  const failed = queue.submit('r1', '지울 것');
  void queue.submit('r1', '저장될 것');
  await turn();
  calls[0]!.answer.reject(new Error('offline'));
  await failed;
  queue.remove('r1', 'cm_test00001');
  assert.deepEqual(queue.rows('r1').map((row) => row.text), ['저장될 것']);
  const before = queue.rows('r1');
  queue.forget('r1', new Set(['cm_other00001']));
  assert.equal(queue.rows('r1'), before, 'nothing to forget keeps the same rows');
  queue.forget('r1', new Set(['cm_test00002']));
  assert.deepEqual(queue.rows('r1'), []);
});

test('FR-MSG-025 AC-1: newClientMsgId makes ids the server accepts, a new one each time', () => {
  const ids = new Set(Array.from({ length: 50 }, () => newClientMsgId()));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^cm_[A-Za-z0-9]{8,40}$/);
});

// @req FR-MSG-040 AC-3
test('FR-MSG-040 AC-3: the cc of a message goes with it, and again with a retry', async () => {
  const sent: Array<readonly string[]> = [];
  let fail = true;
  const queue = createRoomSendQueue<Answer>({
    send: async (_roomId, _text, _id, _files, cc) => {
      sent.push(cc);
      if (fail) throw new Error('down');
      return { ok: true, messageId: 'm1' };
    },
    makeId: () => 'cm_test00001',
    onChange: () => undefined,
  });
  assert.equal(await queue.submit('r1', '참고 @api', [], ['@api']), null);
  fail = false;
  assert.deepEqual(await queue.retry('r1', 'cm_test00001'), { ok: true, messageId: 'm1' });
  assert.deepEqual(sent, [['@api'], ['@api']]);
  void queue.submit('r1', 'plain');
  await turn();
  assert.deepEqual(sent[sent.length - 1], []);
});
