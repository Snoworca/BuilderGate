// FR-MSG-035 AC-1 AC-10: the one entry point for reading a room file: the index of file ids built from logs and outboxes,
// the reference port of the file store with its ready flag, and the four states of ensureLocal. No disk, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoomFiles, NULL_FETCHER } from './roomFiles.js';
import type { RoomMessage } from './types.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);

function message(clientMsgId: string, ids: string[], extra: Partial<RoomMessage> = {}): RoomMessage {
  return {
    seq: 1, clientMsgId, roomId: 'rm_1', at: '2026-12-06T00:00:00.000Z', from: { node: 'alice', kind: 'human' }, to: [], text: '',
    attachments: ids.map((id) => ({ id, name: `${id.slice(0, 3)}.bin`, size: 3, mime: 'application/octet-stream', kind: 'file' as const })),
    ...extra,
  };
}

function removal(ids: string[]): RoomMessage {
  return { ...message('cm_removed01', []), attachments: undefined, from: { node: 'alice', kind: 'system' }, system: { event: 'files-removed', files: ids } };
}

function store(present: string[], state: 'open' | 'moving' | 'unavailable' = 'open') {
  const here = new Set(present);
  return { entry: (id: string) => (here.has(id) ? { size: 3, storedAt: 0, readers: 0 } : undefined), state: () => state, here };
}

test('FR-MSG-035 AC-1: the index is built from logs and outboxes and grows on append; isReferenced answers from it', () => {
  const files = createRoomFiles({ blobStore: store([]) });
  files.indexRoom('rm_1', [message('cm_aaaaaaaa1', [A])], [message('cm_aaaaaaaa2', [B])]);
  assert.equal(files.isReferenced(A), true);
  assert.equal(files.isReferenced(B), true, 'an outbox message counts');
  assert.equal(files.isReferenced(C), false);
  files.append('rm_2', [message('cm_aaaaaaaa3', [C])]);
  assert.equal(files.isReferenced(C), true);
  assert.equal(files.attachment('rm_2', C)?.name, 'ccc.bin');
  assert.equal(files.attachment('rm_1', C), undefined, 'the index is per room');
  assert.deepEqual(files.roomsReferring(C), ['rm_2']);
});

test('FR-MSG-035 AC-1: ready only once every log and outbox is indexed', () => {
  const files = createRoomFiles({ blobStore: store([]) });
  assert.equal(files.ready(), false);
  files.indexRoom('rm_1', [], []);
  assert.equal(files.ready(), false, 'indexing one room does not make the index ready');
  files.markReady();
  assert.equal(files.ready(), true);
});

test('FR-MSG-035 AC-1 AC-10: ensureLocal answers here, not-here (null fetcher), removed and unavailable', async () => {
  const disk = store([A]);
  const files = createRoomFiles({ blobStore: disk, fetcher: NULL_FETCHER });
  files.indexRoom('rm_1', [message('cm_aaaaaaaa1', [A, B, C]), removal([C])], []);
  assert.equal(await files.ensureLocal('rm_1', A), 'here');
  assert.equal(await files.ensureLocal('rm_1', B), 'not-here', 'only this PC lost its copy, or it was never here');
  assert.equal(await files.ensureLocal('rm_1', C), 'removed');
  assert.equal(files.removedIn('rm_1', C), true);
  const closed = createRoomFiles({ blobStore: store([A], 'unavailable') });
  closed.indexRoom('rm_1', [message('cm_aaaaaaaa1', [A])], []);
  assert.equal(await closed.ensureLocal('rm_1', A), 'unavailable');
});

test('FR-MSG-035 AC-7: a files-removed message appended later marks the file removed in that room only', async () => {
  const files = createRoomFiles({ blobStore: store([]) });
  files.indexRoom('rm_1', [message('cm_aaaaaaaa1', [A])], []);
  files.indexRoom('rm_2', [message('cm_aaaaaaaa2', [A])], []);
  files.append('rm_1', [removal([A])]);
  assert.equal(await files.ensureLocal('rm_1', A), 'removed');
  assert.equal(await files.ensureLocal('rm_2', A), 'not-here');
});

test('FR-MSG-035 AC-1: the fetcher port is asked only when the file is not here', async () => {
  const asked: string[] = [];
  const files = createRoomFiles({ blobStore: store([A]), fetcher: { fetch: async (_room, id) => { asked.push(id); return 'here'; } } });
  files.indexRoom('rm_1', [message('cm_aaaaaaaa1', [A, B])], []);
  assert.equal(await files.ensureLocal('rm_1', A), 'here');
  assert.equal(await files.ensureLocal('rm_1', B), 'here');
  assert.deepEqual(asked, [B]);
});

test("IR-MSG-001 AC-6: a file above this PC's maxFileBytes that is not here is too-large, and the fetcher is not asked", async () => {
  const asked: string[] = [];
  const limit = { bytes: 2 };
  const files = createRoomFiles({ blobStore: store([A]), maxFileBytes: () => limit.bytes, fetcher: { fetch: async (_room, id) => { asked.push(id); return 'here'; } } });
  files.indexRoom('rm_1', [message('cm_aaaaaaaa1', [A, B])], []);
  assert.equal(files.localState('rm_1', B), 'too-large');
  assert.equal(await files.ensureLocal('rm_1', B), 'too-large');
  assert.equal(await files.ensureLocal('rm_1', A), 'here', 'a file that is here is served whatever its size');
  assert.deepEqual(asked, []);
  limit.bytes = 3;
  assert.equal(await files.ensureLocal('rm_1', B), 'here', 'the limit is read at each call');
});

test('FR-MSG-036 AC-5: in the view a file on another PC is remote until a fetch finds it on no PC, then not-here', async () => {
  const answer = { state: 'not-here' as 'here' | 'not-here' | 'unavailable' };
  const files = createRoomFiles({ blobStore: store([A]), fetcher: { fetch: async () => answer.state } });
  files.indexRoom('rm_1', [message('cm_aaaaaaaa1', [A, B, C]), removal([C])], []);
  assert.equal(files.viewState('rm_1', A), 'here');
  assert.equal(files.viewState('rm_1', B), 'remote');
  assert.equal(files.viewState('rm_1', C), 'removed');
  answer.state = 'unavailable';
  assert.equal(await files.ensureLocal('rm_1', B), 'unavailable');
  assert.equal(files.viewState('rm_1', B), 'remote', 'a PC that is off may have it');
  answer.state = 'not-here';
  assert.equal(await files.ensureLocal('rm_1', B), 'not-here');
  assert.equal(files.viewState('rm_1', B), 'not-here');
  assert.equal(await files.ensureLocal('rm_1', B), 'not-here', 'asked again on the next request');
});
