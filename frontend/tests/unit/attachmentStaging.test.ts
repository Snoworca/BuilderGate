// FR-MSG-033 AC-6..AC-9, AC-12, AC-13: the staging row of the composer as pure data, and the uploader that runs
// 3 uploads at a time with progress, cancel, retry and the STORAGE_MOVING wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ATTACHMENTS_MAX, applyUpload, canSendStaged, markUploadAgain, postAttachments, stageFiles, unstage, uploadedFiles, type StagedFile } from '../../src/components/Messenger/attachmentModel.ts';
import { STORAGE_MOVING_RETRIES, UPLOADS_AT_ONCE, createAttachmentUploader, type UploadEvent, type UploadOutcome } from '../../src/components/Messenger/attachmentUpload.ts';

let counter = 0;
const newKey = () => `k${++counter}`;
const fileOf = (name: string, size: number, type = 'application/octet-stream') => new File([new Uint8Array(size)], name, { type });
const ID = 'a'.repeat(64);

test('FR-MSG-033 AC-6: the eleventh file and a file above maxFileBytes are refused with a reason before any upload', () => {
  assert.equal(ATTACHMENTS_MAX, 10);
  const first = stageFiles([], Array.from({ length: 9 }, (_, index) => fileOf(`f${index}.txt`, 4)), { maxFileBytes: 10, newKey });
  assert.equal(first.staged.length, 9);
  assert.deepEqual(first.refused, []);
  const second = stageFiles(first.staged, [fileOf('big.bin', 11), fileOf('ten.txt', 10), fileOf('eleven.txt', 1)], { maxFileBytes: 10, newKey });
  assert.deepEqual(second.refused, [
    { name: 'big.bin', code: 'FILE_TOO_LARGE', limitBytes: 10 },
    { name: 'eleven.txt', code: 'TOO_MANY_FILES', limitBytes: undefined },
  ]);
  assert.equal(second.staged.length, 10);
  assert.deepEqual(second.added.map((file) => file.name), ['ten.txt']);
  assert.equal(second.added[0]?.status, 'uploading');
  assert.equal(second.added[0]?.sentBytes, 0);
});

test('FR-MSG-033 AC-7: sending is allowed only with text or a file and every staged file uploaded', () => {
  assert.equal(canSendStaged('', []), false);
  assert.equal(canSendStaged('  hi ', []), true);
  const { staged } = stageFiles([], [fileOf('a.txt', 3)], { maxFileBytes: 10, newKey });
  assert.equal(canSendStaged('', staged), false, 'still uploading');
  const key = staged[0]!.key;
  const done = applyUpload(staged, { key, kind: 'uploaded', id: ID });
  assert.equal(canSendStaged('', done), true, 'a file alone is enough');
  assert.equal(canSendStaged('hi', applyUpload(done, { key, kind: 'failed', code: 'INTERNAL_ERROR' })), false);
});

test('FR-MSG-033 AC-8 AC-9: a failed file keeps its code for retry and remove; removing drops it from the row', () => {
  const { staged } = stageFiles([], [fileOf('a.txt', 3), fileOf('b.txt', 3)], { maxFileBytes: 10, newKey });
  const [a, b] = staged as [StagedFile, StagedFile];
  const progressed = applyUpload(staged, { key: a.key, kind: 'progress', sentBytes: 2 });
  assert.equal(progressed[0]?.sentBytes, 2);
  const failed = applyUpload(progressed, { key: b.key, kind: 'failed', code: 'TOO_MANY_UPLOADS' });
  assert.equal(failed[1]?.status, 'failed');
  assert.equal(failed[1]?.code, 'TOO_MANY_UPLOADS');
  const retried = applyUpload(failed, { key: b.key, kind: 'progress', sentBytes: 0 });
  assert.equal(retried[1]?.status, 'uploading');
  assert.equal(retried[1]?.code, undefined);
  assert.deepEqual(unstage(retried, a.key).map((file) => file.key), [b.key]);
  assert.equal(applyUpload(retried, { key: 'gone', kind: 'uploaded', id: ID }), retried, 'an event for a removed file changes nothing');
});

test('FR-MSG-033 AC-12: the post carries id, name and the photo fields of each uploaded file in order', () => {
  const { staged } = stageFiles([], [fileOf('p.jpg', 3, 'image/jpeg'), fileOf('n.txt', 3)], { maxFileBytes: 10, newKey });
  let row = applyUpload(staged, { key: staged[0]!.key, kind: 'uploaded', id: ID, width: 640, height: 480, thumb: '/9j/AA==' });
  row = applyUpload(row, { key: staged[1]!.key, kind: 'uploaded', id: 'b'.repeat(64) });
  assert.deepEqual(postAttachments(row), [
    { id: ID, name: 'p.jpg', width: 640, height: 480, thumb: '/9j/AA==' },
    { id: 'b'.repeat(64), name: 'n.txt' },
  ]);
});

test('FR-MSG-033 AC-13: FILE_NOT_FOUND puts the named file back into "upload again"; the others keep their ids', () => {
  const { staged } = stageFiles([], [fileOf('a.txt', 3), fileOf('b.txt', 3)], { maxFileBytes: 10, newKey });
  let row = applyUpload(staged, { key: staged[0]!.key, kind: 'uploaded', id: ID });
  row = applyUpload(row, { key: staged[1]!.key, kind: 'uploaded', id: 'b'.repeat(64) });
  const again = markUploadAgain(row, ID);
  assert.equal(again[0]?.status, 'upload-again');
  assert.equal(again[0]?.id, undefined);
  assert.equal(again[1]?.status, 'uploaded');
  assert.equal(canSendStaged('x', again), false);
});

interface Pending { roomId: string; body: Blob; signal: AbortSignal; progress: (sent: number) => void; settle: (outcome: UploadOutcome) => void }

function fakePort(answer?: (attempt: number) => UploadOutcome | null) {
  const pending: Pending[] = [];
  const waits: number[] = [];
  let attempts = 0;
  return {
    pending,
    waits,
    get attempts() { return attempts; },
    port: {
      put(roomId: string, body: Blob, signal: AbortSignal, progress: (sent: number) => void) {
        attempts += 1;
        const immediate = answer?.(attempts) ?? null;
        if (immediate !== null) return Promise.resolve(immediate);
        return new Promise<UploadOutcome>((settle) => { pending.push({ roomId, body, signal, progress, settle }); });
      },
      wait(ms: number) { waits.push(ms); return Promise.resolve(); },
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('FR-MSG-033 AC-4: uploads run 3 at a time with progress, and the next starts when one ends', async () => {
  assert.equal(UPLOADS_AT_ONCE, 3);
  const fake = fakePort();
  const events: UploadEvent[] = [];
  const uploader = createAttachmentUploader(fake.port, (event) => events.push(event));
  for (const key of ['a', 'b', 'c', 'd', 'e']) uploader.start(key, 'room-1', new Blob(['x']));
  await flush();
  assert.equal(fake.pending.length, 3);
  fake.pending[0]!.progress(1);
  assert.deepEqual(events, [{ key: 'a', kind: 'progress', sentBytes: 1 }]);
  fake.pending[0]!.settle({ ok: true, id: ID });
  await flush();
  assert.deepEqual(events.at(-1), { key: 'a', kind: 'uploaded', id: ID });
  assert.equal(fake.pending.length, 4, 'the fourth started');
  assert.equal(fake.pending[3]!.roomId, 'room-1');
});

test('FR-MSG-033 AC-9: cancelling aborts a running upload, drops a queued one and reports nothing for it', async () => {
  const fake = fakePort();
  const events: UploadEvent[] = [];
  const uploader = createAttachmentUploader(fake.port, (event) => events.push(event));
  for (const key of ['a', 'b', 'c', 'd']) uploader.start(key, 'room-1', new Blob(['x']));
  await flush();
  uploader.cancel('d');
  uploader.cancel('a');
  assert.equal(fake.pending[0]!.signal.aborted, true);
  fake.pending[0]!.settle({ ok: false, code: 'ABORTED' });
  await flush();
  assert.equal(fake.pending.length, 3, 'the cancelled queued upload never started');
  assert.deepEqual(events, []);
});

test('FR-MSG-033 AC-8: a retry starts the same key again after a failure', async () => {
  const fake = fakePort((attempt) => (attempt === 1 ? { ok: false, code: 'INTERNAL_ERROR' } : { ok: true, id: ID }));
  const events: UploadEvent[] = [];
  const uploader = createAttachmentUploader(fake.port, (event) => events.push(event));
  uploader.start('a', 'room-1', new Blob(['x']));
  await flush();
  assert.deepEqual(events, [{ key: 'a', kind: 'failed', code: 'INTERNAL_ERROR' }]);
  uploader.start('a', 'room-1', new Blob(['x']));
  await flush();
  assert.deepEqual(events.slice(1), [{ key: 'a', kind: 'uploaded', id: ID }]);
});

test('FR-MSG-033 AC-5: STORAGE_MOVING is sent again after a short wait, at most 5 times', async () => {
  assert.equal(STORAGE_MOVING_RETRIES, 5);
  const fake = fakePort(() => ({ ok: false, code: 'STORAGE_MOVING' }));
  const events: UploadEvent[] = [];
  createAttachmentUploader(fake.port, (event) => events.push(event)).start('a', 'room-1', new Blob(['x']));
  for (let turn = 0; turn < 10; turn += 1) await flush();
  assert.equal(fake.attempts, 6);
  assert.equal(fake.waits.length, 5);
  assert.ok(fake.waits.every((ms) => ms > 0));
  assert.deepEqual(events, [{ key: 'a', kind: 'failed', code: 'STORAGE_MOVING' }]);
  const recovering = fakePort((attempt) => (attempt < 3 ? { ok: false, code: 'STORAGE_MOVING' } : { ok: true, id: ID }));
  const later: UploadEvent[] = [];
  createAttachmentUploader(recovering.port, (event) => later.push(event)).start('a', 'room-1', new Blob(['x']));
  for (let turn = 0; turn < 10; turn += 1) await flush();
  assert.deepEqual(later, [{ key: 'a', kind: 'uploaded', id: ID }]);
});

test('FR-MSG-033 AC-7 AC-12: the same file staged twice uploads to one id and a send carries it once, the first kept', () => {
  const { staged } = stageFiles([], [fileOf('first.txt', 3), fileOf('second.txt', 3), fileOf('other.txt', 3)], { maxFileBytes: 10, newKey });
  const [first, second, other] = staged as [StagedFile, StagedFile, StagedFile];
  const OTHER = 'b'.repeat(64);
  let uploaded: readonly StagedFile[] = staged;
  uploaded = applyUpload(uploaded, { key: first.key, kind: 'uploaded', id: ID });
  uploaded = applyUpload(uploaded, { key: second.key, kind: 'uploaded', id: ID });
  uploaded = applyUpload(uploaded, { key: other.key, kind: 'uploaded', id: OTHER });
  assert.deepEqual(uploadedFiles(uploaded).map((file) => file.key), [first.key, other.key]);
  assert.deepEqual(postAttachments(uploaded), [{ id: ID, name: 'first.txt' }, { id: OTHER, name: 'other.txt' }]);
});
