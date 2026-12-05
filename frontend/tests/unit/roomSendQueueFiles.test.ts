// FR-MSG-033 AC-12 AC-13: a message with files goes through the send queue with the ids of its uploaded files; a retry
// keeps them, except that FILE_NOT_FOUND uploads the named file again first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoomSendQueue, type QueuedFile } from '../../src/components/Messenger/roomSendQueue.ts';
import type { PostAttachment } from '../../src/components/Messenger/attachmentModel.ts';
import type { UploadOutcome } from '../../src/components/Messenger/attachmentUpload.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);

function setup(answers: Array<unknown>, reuploads: UploadOutcome[] = []) {
  const sent: Array<{ text: string; clientMsgId: string; attachments: readonly PostAttachment[] }> = [];
  const uploaded: Blob[] = [];
  const queue = createRoomSendQueue<{ ok: true }>({
    send: async (_roomId, text, clientMsgId, attachments) => {
      sent.push({ text, clientMsgId, attachments });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer as { ok: true };
    },
    reupload: async (_roomId, body) => { uploaded.push(body); return reuploads.shift() ?? { ok: false, code: 'INTERNAL_ERROR' }; },
    makeId: () => 'cm_files000000000000001',
    onChange: () => undefined,
    now: () => new Date('2026-12-06T09:00:00Z'),
  });
  return { queue, sent, uploaded };
}

const bodyA = new Blob(['a']);
const bodyB = new Blob(['b']);
const files = (): QueuedFile[] => [
  { id: A, name: 'a.jpg', width: 4, height: 3, thumb: '/9j/AA==', body: bodyA },
  { id: B, name: 'b.txt', body: bodyB },
];
const refusal = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, body: { ok: false, code, ...extra } });

test('FR-MSG-033 AC-12: the row shows at once and the POST carries {id, name, width?, height?, thumb?} of each file', async () => {
  const { queue, sent } = setup([{ ok: true }]);
  const done = queue.submit('r1', 'look', files());
  assert.deepEqual(queue.rows('r1')[0]?.files?.map((file) => file.name), ['a.jpg', 'b.txt']);
  assert.equal(queue.rows('r1')[0]?.state, 'sending');
  await done;
  assert.deepEqual(sent, [{ text: 'look', clientMsgId: 'cm_files000000000000001', attachments: [
    { id: A, name: 'a.jpg', width: 4, height: 3, thumb: '/9j/AA==' },
    { id: B, name: 'b.txt' },
  ] }]);
});

test('FR-MSG-033 AC-13: a retry keeps the uploaded ids', async () => {
  const { queue, sent, uploaded } = setup([refusal('HOST_ERROR'), { ok: true }]);
  await queue.submit('r1', '', files());
  assert.equal(queue.rows('r1')[0]?.state, 'failed');
  await queue.retry('r1', 'cm_files000000000000001');
  assert.deepEqual(sent.map((call) => call.attachments.map((file) => file.id)), [[A, B], [A, B]]);
  assert.equal(uploaded.length, 0);
});

test('FR-MSG-033 AC-13: FILE_NOT_FOUND puts the named file into "upload again" and uploads it before the retry', async () => {
  const { queue, sent, uploaded } = setup([refusal('FILE_NOT_FOUND', { fileId: B }), { ok: true }], [{ ok: true, id: C }]);
  await queue.submit('r1', 'x', files());
  const failed = queue.rows('r1')[0];
  assert.equal(failed?.failure?.code, 'FILE_NOT_FOUND');
  assert.equal(failed?.failure?.fileId, B);
  await queue.retry('r1', 'cm_files000000000000001');
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0] === bodyB, true);
  assert.deepEqual(sent[1]?.attachments.map((file) => file.id), [A, C]);
});

test('FR-MSG-033 AC-13: a failed upload again leaves the row failed with the upload code and sends nothing', async () => {
  const { queue, sent } = setup([refusal('FILE_NOT_FOUND', { fileId: A })], [{ ok: false, code: 'STORAGE_UNAVAILABLE' }]);
  await queue.submit('r1', 'x', files());
  assert.equal(await queue.retry('r1', 'cm_files000000000000001'), null);
  assert.equal(sent.length, 1);
  assert.equal(queue.rows('r1')[0]?.state, 'failed');
  assert.equal(queue.rows('r1')[0]?.failure?.code, 'STORAGE_UNAVAILABLE');
});
