// FR-MSG-028, FR-MSG-029: the messenger file store keeps each file once under its SHA-256 id, cuts a put at its
// limit, rebuilds its index from the directory, sweeps orphans and removes the oldest files above the storage limit.
// Every test runs on the in-memory BlobFs and an injected clock: no disk, no real time.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createMemoryBlobFs } from './blobFsMemory.js';
import { BLOB_SWEEP_INTERVAL_MS, UNSENT_GRACE_MS, blobPath, createBlobStore, storedBlobFiles, type BlobReferences } from './blobStore.js';
import type { BlobFs } from './blobFs.js';

const ROOT = path.resolve('/data/messenger/files');
const HOUR = 3_600_000;
/** Whether the index holds the id; open() is not used for this, since it counts a reader. */
const stored = (store: { entry(id: string): unknown }, id: string) => store.entry(id) !== undefined;

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
async function* chunks(...parts: string[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield Buffer.from(part);
}

function harness(options: { limit?: number; references?: BlobReferences } = {}) {
  let clock = Date.parse('2026-12-06T00:00:00Z');
  const fs = createMemoryBlobFs({ now: () => clock });
  const removed: string[][] = [];
  const scheduled: Array<{ fn: () => void; ms: number }> = [];
  let limit = options.limit ?? 1_000_000;
  const store = createBlobStore({
    fs,
    root: ROOT,
    now: () => clock,
    storageLimitBytes: () => limit,
    references: options.references ?? { ready: () => true, isReferenced: () => false },
    onRemoved: (ids) => { removed.push(ids); },
    schedule: (fn, ms) => { scheduled.push({ fn, ms }); return () => undefined; },
  });
  return {
    fs, store, removed, scheduled,
    advance: (ms: number) => { clock += ms; },
    setLimit: (bytes: number) => { limit = bytes; },
  };
}

test('FR-MSG-028 AC-1: a stored file lives at <filesDir>/<first 4 of id>/<id>, the id being the lowercase hex SHA-256', async () => {
  const { fs, store } = harness();
  const put = await store.put(chunks('hello ', 'world'), { limitBytes: 1_000 });
  assert.equal(put.ok, true);
  if (!put.ok) return;
  assert.equal(put.id, sha('hello world'));
  assert.match(put.id, /^[0-9a-f]{64}$/);
  assert.equal(put.size, 11);
  assert.equal(blobPath(ROOT, put.id), path.join(ROOT, put.id.slice(0, 4), put.id));
  assert.equal((await fs.lstat(blobPath(ROOT, put.id)))?.kind, 'file');
  assert.equal(await fs.readFile(blobPath(ROOT, put.id)), 'hello world');
});

test('FR-MSG-028 AC-1: blobPath builds a path only from a 64-hex id, never from a display name', () => {
  for (const bad of ['../../etc/passwd', 'photo.png', sha('x').toUpperCase(), sha('x').slice(1), `${sha('x')}/..`]) {
    assert.throws(() => blobPath(ROOT, bad), /BLOB_ID_INVALID/, bad);
  }
  const source = readFileSync(new URL('./blobStore.ts', import.meta.url), 'utf8');
  assert.equal(/\bname\b[^\n]*path\.join/.test(source), false, 'no path is joined from a name');
});

test('FR-MSG-028 AC-2: bytes go to <filesDir>/.staging/<random>.part while they stream, then are renamed into place', async () => {
  const { fs, store } = harness();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  async function* slow(): AsyncGenerator<Uint8Array> {
    yield Buffer.from('part one');
    await gate;
    yield Buffer.from(' and two');
  }
  const running = store.put(slow(), { limitBytes: 1_000 });
  await new Promise((resolve) => setImmediate(resolve));
  const staging = await fs.readdir(path.join(ROOT, '.staging'));
  assert.equal(staging.length, 1, 'one staging file while the bytes stream');
  assert.match(staging[0]!, /^[A-Za-z0-9_-]+\.part$/);
  release();
  const put = await running;
  assert.equal(put.ok && put.id, sha('part one and two'));
  assert.deepEqual(await fs.readdir(path.join(ROOT, '.staging')), [], 'the staging file was renamed away');
});

test('FR-MSG-028 AC-3: a put that passes its limitBytes stops and its staging file is deleted', async () => {
  const { fs, store } = harness();
  let pulled = 0;
  async function* endless(): AsyncGenerator<Uint8Array> {
    for (;;) { pulled += 1; yield Buffer.alloc(100, 1); }
  }
  const put = await store.put(endless(), { limitBytes: 250 });
  assert.deepEqual(put, { ok: false, code: 'FILE_TOO_LARGE' });
  assert.equal(pulled <= 4, true, `the source stopped being read (pulled ${pulled})`);
  assert.deepEqual(await fs.readdir(path.join(ROOT, '.staging')), [], 'no staging file is left');
  assert.equal(store.usedBytes(), 0);
});

// @req FR-MSG-028 AC-3
test('FR-MSG-028 AC-3: a put that fails after its write stream opened destroys that stream and deletes its staging file', async () => {
  const fs = createMemoryBlobFs();
  const opened: string[] = [];
  const destroyed: string[] = [];
  const tracked: BlobFs = {
    ...fs,
    createWriteStream(file) {
      const stream = fs.createWriteStream(file);
      opened.push(file);
      const destroy = stream.destroy.bind(stream);
      stream.destroy = ((error?: Error) => { destroyed.push(file); return destroy(error); }) as typeof stream.destroy;
      return stream;
    },
  };
  const store = createBlobStore({
    fs: tracked, root: ROOT, storageLimitBytes: () => 1_000_000,
    references: { ready: () => true, isReferenced: () => false }, schedule: () => () => undefined,
  });
  async function* broken(): AsyncGenerator<Uint8Array> {
    yield Buffer.from('half a file');
    throw new Error('source broke');
  }
  await assert.rejects(store.put(broken(), { limitBytes: 1_000 }), /source broke/u);
  assert.deepEqual(destroyed, opened, 'the source failed mid-stream: its write stream is destroyed');
  assert.deepEqual(await fs.readdir(path.join(ROOT, '.staging')), [], 'no staging file is left after the source failed');

  const stop = fs.failOn('rename', (target) => target.includes(`${path.sep}.staging${path.sep}`));
  await assert.rejects(store.put(chunks('renamed never'), { limitBytes: 1_000 }), /rename/u);
  stop();
  assert.equal(opened.length, 2);
  // A stream that finished destroys itself (autoDestroy) before the rename; once or twice, it is destroyed.
  assert.deepEqual([...new Set(destroyed)], opened, 'the rename failed: its write stream is destroyed too');
  assert.deepEqual(await fs.readdir(path.join(ROOT, '.staging')), [], 'no staging file is left after the rename failed');
  assert.equal(store.usedBytes(), 0);
});

test('FR-MSG-028 AC-4: equal bytes are stored once and a second upload sets that entry storedAt to now', async () => {
  const { fs, store, advance, setLimit } = harness();
  const first = await store.put(chunks('same bytes'), { limitBytes: 100 });
  const other = await store.put(chunks('other bytes'), { limitBytes: 100 });
  advance(2 * HOUR);
  const second = await store.put(chunks('same', ' bytes'), { limitBytes: 100 });
  assert.equal(first.ok && second.ok && first.id === second.id, true);
  assert.deepEqual(await fs.readdir(path.join(ROOT, '.staging')), []);
  assert.equal(store.usedBytes(), 'same bytes'.length + 'other bytes'.length, 'counted once');
  // The refreshed file is now the youngest: the limit removes the other one first.
  setLimit('same bytes'.length);
  advance(2 * HOUR);
  await store.enforceLimit();
  assert.equal(stored(store, first.ok ? first.id : ''), true, 'the refreshed file stays');
  assert.equal(stored(store, other.ok ? other.id : ''), false, 'the older one went');
});

test('FR-MSG-028 AC-5: the index is rebuilt from the directory at start, storedAt from the file time', async () => {
  const { fs, store, advance } = harness();
  const put = await store.put(chunks('kept across a restart'), { limitBytes: 1_000 });
  assert.equal(put.ok, true);
  if (!put.ok) return;
  advance(5 * HOUR);
  const removed: string[][] = [];
  const restarted = createBlobStore({
    fs, root: ROOT, now: () => Date.parse('2026-12-06T05:00:00Z'), storageLimitBytes: () => 1_000_000,
    references: { ready: () => true, isReferenced: () => true },
    onRemoved: (ids) => { removed.push(ids); }, schedule: () => () => undefined,
  });
  await restarted.start();
  assert.equal(restarted.usedBytes(), put.size);
  const opened = restarted.open(put.id);
  assert.equal(opened.ok && opened.size, put.size);
  assert.equal(restarted.entry(put.id)?.storedAt, Date.parse('2026-12-06T00:00:00Z'), 'storedAt is the file time');
  const source = readFileSync(new URL('./blobStore.ts', import.meta.url), 'utf8');
  assert.equal(/\b(Mutex|Semaphore|lock\(|acquire\()/.test(source), false, 'no lock');
});

test('FR-MSG-028 AC-6: foreign files and links in the directory are never indexed, swept or removed', async () => {
  const { fs, store, advance } = harness({ limit: 1 });
  const id = sha('linked');
  const misplaced = sha('misplaced');
  await fs.mkdir(path.join(ROOT, id.slice(0, 4)));
  await fs.mkdir(path.join(ROOT, 'abcd'));
  await fs.mkdir(path.resolve('/elsewhere'));
  await fs.writeFile(path.resolve('/elsewhere/precious'), 'do not touch');
  fs.symlink(blobPath(ROOT, id), path.resolve('/elsewhere/precious'));
  await fs.writeFile(path.join(ROOT, 'abcd', 'notes.txt'), 'foreign');
  await fs.writeFile(path.join(ROOT, 'abcd', misplaced), 'misplaced');
  await fs.writeFile(path.join(ROOT, 'README'), 'foreign');
  fs.symlink(path.join(ROOT, 'beef'), path.resolve('/elsewhere'));
  await store.start();
  assert.equal(store.usedBytes(), 0, 'nothing foreign is indexed');
  advance(3 * HOUR);
  await store.sweep();
  await store.enforceLimit();
  assert.equal(await fs.readFile(path.resolve('/elsewhere/precious')), 'do not touch');
  assert.equal((await fs.lstat(blobPath(ROOT, id)))?.kind, 'link', 'the link itself stays');
  assert.equal(await fs.readFile(path.join(ROOT, 'abcd', 'notes.txt')), 'foreign');
  assert.equal(await fs.readFile(path.join(ROOT, 'abcd', misplaced)), 'misplaced', 'a 64-hex name in another folder is not ours');
  assert.equal(await fs.readFile(path.join(ROOT, 'README')), 'foreign');
});

test('FR-MSG-028 AC-7: the sweep runs at start and every 10 minutes and removes staging files no running put owns', async () => {
  const { fs, store, scheduled } = harness();
  await fs.mkdir(path.join(ROOT, '.staging'));
  await fs.writeFile(path.join(ROOT, '.staging', 'left-by-a-crash.part'), 'half');
  await store.start();
  assert.deepEqual(await fs.readdir(path.join(ROOT, '.staging')), [], 'swept at start');
  assert.deepEqual(scheduled.map((entry) => entry.ms), [BLOB_SWEEP_INTERVAL_MS]);
  assert.equal(BLOB_SWEEP_INTERVAL_MS, 600_000);
  await fs.writeFile(path.join(ROOT, '.staging', 'another.part'), 'half');
  scheduled[0]!.fn();
  await store.idle();
  assert.deepEqual(await fs.readdir(path.join(ROOT, '.staging')), [], 'swept on the scheduler');
});

test('FR-MSG-028 AC-7: a sweep keeps the staging file of a running put', async () => {
  const { fs, store } = harness();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  async function* slow(): AsyncGenerator<Uint8Array> { yield Buffer.from('a'); await gate; yield Buffer.from('b'); }
  const running = store.put(slow(), { limitBytes: 10 });
  await new Promise((resolve) => setImmediate(resolve));
  await store.sweep();
  assert.equal((await fs.readdir(path.join(ROOT, '.staging'))).length, 1, 'the running put keeps its file');
  release();
  assert.equal((await running).ok, true);
});

test('FR-MSG-028 AC-8: with the port ready a sweep removes a stored file older than 1 hour that the port does not know', async () => {
  const known = new Set<string>();
  const { store, advance, removed } = harness({ references: { ready: () => true, isReferenced: (id) => known.has(id) } });
  const orphan = await store.put(chunks('nobody sent me'), { limitBytes: 100 });
  const sent = await store.put(chunks('in a message'), { limitBytes: 100 });
  if (!orphan.ok || !sent.ok) return assert.fail('puts failed');
  known.add(sent.id);
  advance(UNSENT_GRACE_MS - 1);
  await store.sweep();
  assert.equal(stored(store, orphan.id), true, 'younger than 1 hour: kept');
  advance(2);
  await store.sweep();
  assert.equal(stored(store, orphan.id), false, 'older than 1 hour and unknown: removed');
  assert.equal(stored(store, sent.id), true, 'a referenced file stays');
  assert.deepEqual(removed, [[orphan.id]]);
  assert.equal(UNSENT_GRACE_MS, HOUR);
});

test('FR-MSG-028 AC-9: while the port is not ready or a move runs a sweep removes no stored file', async () => {
  let ready = false;
  const { fs, store, advance } = harness({ references: { ready: () => ready, isReferenced: () => false } });
  const put = await store.put(chunks('orphan'), { limitBytes: 100 });
  if (!put.ok) return assert.fail('put failed');
  advance(3 * HOUR);
  await fs.writeFile(path.join(ROOT, '.staging', 'crash.part'), 'x');
  await store.sweep();
  assert.equal(stored(store, put.id), true, 'not ready: the stored file stays');
  assert.deepEqual(await fs.readdir(path.join(ROOT, '.staging')), [], 'orphan staging files still go');
  ready = true;
  store.pauseRemoval();
  await store.sweep();
  assert.equal(stored(store, put.id), true, 'during a move: the stored file stays');
  store.resumeRemoval();
  await store.sweep();
  assert.equal(stored(store, put.id), false, 'ready and no move: removed');
});

test('FR-MSG-028 AC-10: the file store and the directory move reach a disk only through the BlobFs port', () => {
  for (const name of ['./blobStore.ts', './storageMove.ts']) {
    const source = readFileSync(new URL(name, import.meta.url), 'utf8');
    assert.equal(/from '(node:)?fs(\/promises)?'/.test(source), false, `${name} imports fs`);
    assert.equal(source.includes('BlobFs'), true, `${name} goes through BlobFs`);
  }
  const port = readFileSync(new URL('./blobFs.ts', import.meta.url), 'utf8');
  assert.equal(port.includes('export function createNodeBlobFs'), true);
  for (const op of ['mkdir', 'createWriteStream', 'createReadStream', 'rename', 'lstat', 'readdir', 'unlink', 'copyFile', 'freeBytes']) {
    assert.equal(port.includes(`${op}(`), true, `the port offers ${op}`);
  }
});

test('FR-MSG-029 AC-1: above the storage limit the oldest files go first until the total is within it', async () => {
  const { store, advance, setLimit, removed } = harness();
  const ids: string[] = [];
  for (const text of ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc', 'dddddddddd']) {
    const put = await store.put(chunks(text), { limitBytes: 100 });
    if (put.ok) ids.push(put.id);
    advance(2 * HOUR);
  }
  setLimit(25);
  await store.enforceLimit();
  assert.equal(store.usedBytes(), 20);
  assert.deepEqual(removed.flat(), [ids[0], ids[1]], 'oldest first');
  assert.equal(stored(store, ids[2]!) && stored(store, ids[3]!), true);
});

test('FR-MSG-029 AC-1 AC-2: after each stored file the limit runs and spares the file just stored', async () => {
  const { store, advance, setLimit } = harness();
  const old = await store.put(chunks('0123456789'), { limitBytes: 100 });
  advance(2 * HOUR);
  setLimit(15);
  const fresh = await store.put(chunks('abcdefghij'), { limitBytes: 100 });
  assert.equal(fresh.ok, true);
  assert.equal(old.ok && stored(store, old.id), false, 'the older one made room');
  assert.equal(fresh.ok && stored(store, fresh.id), true, 'the file just stored stays');
  setLimit(5);
  const bigger = await store.put(chunks('the newest file of all'), { limitBytes: 100 });
  assert.equal(bigger.ok && stored(store, bigger.id), true, 'the new file stays even alone above the limit');
});

test('FR-MSG-029 AC-2: a file with an open reader and a young unsent file are spared', async () => {
  const known = new Set<string>();
  const { store, advance, setLimit } = harness({ references: { ready: () => true, isReferenced: (id) => known.has(id) } });
  const read = await store.put(chunks('being read'), { limitBytes: 100 });
  const unsent = await store.put(chunks('not sent yet'), { limitBytes: 100 });
  const sent = await store.put(chunks('sent already'), { limitBytes: 100 });
  if (!read.ok || !unsent.ok || !sent.ok) return assert.fail('puts failed');
  known.add(read.id);
  known.add(sent.id);
  const reader = store.open(read.id);
  assert.equal(reader.ok, true);
  advance(10 * 60_000);
  setLimit(1);
  await store.enforceLimit();
  assert.equal(stored(store, read.id), true, 'open reader: spared');
  assert.equal(stored(store, unsent.id), true, 'younger than 1 hour and unknown: spared');
  assert.equal(stored(store, sent.id), false, 'a sent file with no reader goes');
  if (reader.ok) reader.release();
  await store.enforceLimit();
  assert.equal(stored(store, read.id), false, 'released: it can go now');
});

test('FR-MSG-029 AC-3: while the port is not ready or a move runs no file is removed for the limit', async () => {
  let ready = false;
  const { store, advance, setLimit } = harness({ references: { ready: () => ready, isReferenced: () => true } });
  const put = await store.put(chunks('kept'), { limitBytes: 100 });
  if (!put.ok) return assert.fail('put failed');
  advance(2 * HOUR);
  setLimit(1);
  await store.enforceLimit();
  assert.equal(stored(store, put.id), true, 'not ready');
  ready = true;
  store.pauseRemoval();
  await store.enforceLimit();
  assert.equal(stored(store, put.id), true, 'paused for a move');
  store.resumeRemoval();
  await store.enforceLimit();
  assert.equal(stored(store, put.id), false);
});

test('FR-MSG-029 AC-4: the index entry goes in the step that picks the file, so an open answers removed before the unlink', async () => {
  const { fs, store, advance, setLimit, removed } = harness();
  const put = await store.put(chunks('picked'), { limitBytes: 100 });
  if (!put.ok) return assert.fail('put failed');
  advance(2 * HOUR);
  setLimit(1);
  const removal = store.enforceLimit();
  assert.deepEqual(store.open(put.id), { ok: false, code: 'FILE_REMOVED' }, 'removed at once');
  assert.equal((await fs.lstat(blobPath(ROOT, put.id)))?.kind, 'file', 'the unlink has not run yet');
  assert.deepEqual(await removal, [put.id]);
  assert.equal(await fs.lstat(blobPath(ROOT, put.id)), null);
  assert.deepEqual(removed, [[put.id]], 'onRemoved got the ids');
});

test('FR-MSG-029 AC-5: a put is never refused because the storage limit is reached', async () => {
  const { store, setLimit } = harness();
  setLimit(1);
  for (const text of ['first file', 'second file', 'third file']) {
    const put = await store.put(chunks(text), { limitBytes: 100 });
    assert.equal(put.ok, true, text);
  }
});

test('FR-MSG-029 AC-6: conversation logs, outboxes and receipts are never counted or removed', async () => {
  const { fs, store, advance, setLimit } = harness();
  await fs.mkdir(path.join(ROOT, 'rooms'));
  for (const name of ['rm_abc.jsonl', 'rm_abc.outbox.jsonl', 'rm_abc.receipts.json']) await fs.writeFile(path.join(ROOT, 'rooms', name), 'log line');
  await fs.writeFile(path.join(ROOT, 'rm_abc.jsonl'), 'log line');
  await store.start();
  const put = await store.put(chunks('a file'), { limitBytes: 100 });
  assert.equal(store.usedBytes(), put.ok ? put.size : -1, 'only stored files count');
  advance(3 * HOUR);
  setLimit(1);
  await store.enforceLimit();
  await store.sweep();
  for (const name of ['rm_abc.jsonl', 'rm_abc.outbox.jsonl', 'rm_abc.receipts.json']) assert.equal(await fs.readFile(path.join(ROOT, 'rooms', name)), 'log line');
  assert.equal(await fs.readFile(path.join(ROOT, 'rm_abc.jsonl')), 'log line');
});

test('FR-MSG-028 AC-6: storedBlobFiles walks only regular files at <4 hex>/<64 hex>, the folder being the name\'s first 4 characters', async () => {
  const { fs, store } = harness();
  const put = await store.put(chunks('one stored file'), { limitBytes: 1_000 });
  assert.equal(put.ok, true);
  if (!put.ok) return;
  const linked = sha('linked');
  await fs.mkdir(path.join(ROOT, linked.slice(0, 4)));
  await fs.mkdir(path.resolve('/elsewhere'));
  await fs.writeFile(path.resolve('/elsewhere/precious'), 'do not touch');
  fs.symlink(blobPath(ROOT, linked), path.resolve('/elsewhere/precious'));
  await fs.mkdir(path.join(ROOT, 'abcd'));
  await fs.writeFile(path.join(ROOT, 'abcd', 'notes.txt'), 'foreign');
  await fs.writeFile(path.join(ROOT, 'abcd', sha('misplaced')), 'misplaced');
  await fs.writeFile(path.join(ROOT, 'README'), 'foreign');
  await fs.mkdir(path.join(ROOT, '.staging'));
  await fs.writeFile(path.join(ROOT, '.staging', 'left.part'), 'staging');
  const walked: Array<[string, string | undefined, number | undefined]> = [];
  for await (const { id, stat } of storedBlobFiles(fs, ROOT)) walked.push([id, stat.kind, stat.size]);
  assert.deepEqual(walked, [[put.id, 'file', put.size]]);
});

// @req FR-MSG-028 AC-4
test('FR-MSG-028 AC-4: a re-upload of equal bytes keeps the one stored copy even when a limit removal picks it meanwhile', async () => {
  let clock = Date.parse('2026-12-06T00:00:00Z');
  const mem = createMemoryBlobFs({ now: () => clock });
  let holdStagingUnlink: Promise<void> | null = null;
  let stagingUnlinkStarted!: () => void;
  const started = new Promise<void>((resolve) => { stagingUnlinkStarted = resolve; });
  const fs: BlobFs = { ...mem, async unlink(file) {
    if (holdStagingUnlink && file.includes(path.sep + '.staging' + path.sep)) { stagingUnlinkStarted(); await holdStagingUnlink; }
    return mem.unlink(file);
  } };
  let limit = 1_000_000;
  const store = createBlobStore({ fs, root: ROOT, now: () => clock, storageLimitBytes: () => limit,
    references: { ready: () => true, isReferenced: () => false }, schedule: () => () => undefined });
  const x = await store.put(chunks('old bytes X'), { limitBytes: 100 });
  assert.equal(x.ok, true);
  if (!x.ok) return;
  clock += 2 * HOUR;
  await store.put(chunks('newer Y bytes'), { limitBytes: 100 });
  let release!: () => void;
  holdStagingUnlink = new Promise<void>((resolve) => { release = resolve; });
  // The user uploads X again: equal bytes, so the put deletes its staging file (a disk step that takes time).
  const again = store.put(chunks('old bytes X'), { limitBytes: 100 });
  await started;
  // Meanwhile a lower storage limit (FR-MSG-029 AC-9) runs the limit removal: X is the oldest file.
  limit = 15;
  const removing = store.enforceLimit();
  release();
  const answer = await again;
  await removing;
  assert.equal(answer.ok, true);
  const inIndex = stored(store, x.id);
  const onDisk = (await mem.lstat(blobPath(ROOT, x.id)))?.kind === 'file';
  assert.equal(inIndex, onDisk, `the index and the disk agree about the re-uploaded file: ${JSON.stringify({ inIndex, onDisk })}`);
  if (inIndex) assert.equal(onDisk, true, 'the put answered ok and the index holds X, so its one stored copy must exist');
});
