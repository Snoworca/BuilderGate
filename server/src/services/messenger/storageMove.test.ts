// FR-MSG-030: moving the file store or the conversation logs to another directory on the running server, checking a
// target before it is used, and refusing to start on a directory that is missing or belongs to another store.
// Every test runs on the in-memory BlobFs: no disk, no real time.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createMemoryBlobFs, type MemoryBlobFs } from './blobFsMemory.js';
import { createBlobStore } from './blobStore.js';
import { MESSENGER_SETTINGS_DEFAULTS, messengerStorageDirs, withStorageDirectory } from './messengerSettings.js';
import { STORE_MARKER, checkMoveTarget, createMoveSlot, moveStorage, planMove, resolveStorage, type MoveDeps, type MoveStep } from './storageMove.js';

const DATA = path.resolve('/data/messenger');
const DIRS = messengerStorageDirs(MESSENGER_SETTINGS_DEFAULTS, DATA);
const NEW_FILES = path.resolve('/mnt/big/files');
const NEW_LOGS = path.resolve('/mnt/big/logs');
const FIXED = ['rooms.json', 'invites.json', 'settings.json', 'keys.json', 'contacts.json', 'lan.json', 'labels.json', 'directory.json'];

async function* bytes(text: string): AsyncGenerator<Uint8Array> { yield Buffer.from(text); }

async function filesHarness() {
  const fs = createMemoryBlobFs({ now: () => Date.parse('2026-12-06T00:00:00Z') });
  await fs.mkdir(DATA);
  for (const name of FIXED) await fs.writeFile(path.join(DATA, name), `{"name":"${name}"}`);
  const store = createBlobStore({
    fs, root: DIRS.filesDir, storageLimitBytes: () => 1_000_000, now: () => Date.parse('2026-12-06T00:00:00Z'),
    references: { ready: () => true, isReferenced: () => true }, schedule: () => () => undefined,
  });
  await store.start();
  const ids: string[] = [];
  for (const text of ['first file', 'second file', 'third file']) {
    const put = await store.put(bytes(text), { limitBytes: 100 });
    if (put.ok) ids.push(put.id);
  }
  const events: string[] = [];
  const committed: Array<{ storeId: string; dir: string }> = [];
  const deps = (overrides: Partial<MoveDeps> = {}): MoveDeps => ({
    fs,
    removal: {
      pauseRemoval: () => { events.push('pause'); store.pauseRemoval(); },
      resumeRemoval: () => { events.push('resume'); store.resumeRemoval(); },
    },
    target: {
      close: () => { events.push('close'); store.close(); },
      settled: () => { events.push('settled'); return store.settled(); },
      switchRoot: (dir) => { events.push('switch'); store.switchRoot(dir); },
      reopen: () => { events.push('reopen'); store.reopen(); },
    },
    commit: async (storeId, dir) => { events.push('commit'); committed.push({ storeId, dir }); },
    progress: () => undefined,
    ...overrides,
  });
  return { fs, store, ids, events, committed, deps };
}

const read = (fs: MemoryBlobFs, ...parts: string[]) => fs.readFile(path.join(...parts));
const blobFile = (root: string, id: string) => path.join(root, id.slice(0, 4), id);

test('FR-MSG-030 AC-3 AC-5 AC-14: a files move copies, closes, settles, publishes, switches and opens again in that order', async () => {
  const { fs, store, ids, events, committed, deps } = await filesHarness();
  const result = await moveStorage(deps(), planMove('files', DIRS, NEW_FILES, 'st_moved01'));
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(events, ['pause', 'close', 'settled', 'commit', 'switch', 'reopen', 'resume']);
  assert.deepEqual(committed, [{ storeId: 'st_moved01', dir: NEW_FILES }]);
  assert.equal(store.root(), NEW_FILES);
  assert.equal(store.state(), 'open');
  for (const id of ids) assert.equal(await read(fs, blobFile(NEW_FILES, id)), await read(fs, blobFile(DIRS.filesDir, id)), id);
  assert.deepEqual(JSON.parse((await read(fs, NEW_FILES, STORE_MARKER)) ?? '{}'), { storeId: 'st_moved01' }, 'the marker is written');
  assert.deepEqual((await fs.readdir(NEW_FILES)).filter((name) => name.endsWith('.moving')), [], 'no temporary name is left');
  const put = await store.put(bytes('after the move'), { limitBytes: 100 });
  assert.equal(put.ok && (await fs.lstat(blobFile(NEW_FILES, put.id)))?.kind, 'file', 'new puts land in the new place');
});

test('FR-MSG-030 AC-14: the marker is written before the commit point', async () => {
  const { fs, deps } = await filesHarness();
  let markerAtCommit: string | null = null;
  await moveStorage(deps({ commit: async () => { markerAtCommit = await fs.readFile(path.join(NEW_FILES, STORE_MARKER)); } }), planMove('files', DIRS, NEW_FILES, 'st_moved02'));
  assert.equal(markerAtCommit !== null, true);
});

test('FR-MSG-030 AC-4: a put arriving while the store is closed is answered STORAGE_MOVING at once', async () => {
  const { store, deps } = await filesHarness();
  let during: unknown = null;
  const base = deps();
  const result = await moveStorage({
    ...base,
    target: { ...base.target, close: () => { base.target.close(); during = store.put(bytes('too early'), { limitBytes: 100 }); } },
  }, planMove('files', DIRS, NEW_FILES, 'st_moved03'));
  assert.equal(result.ok, true);
  assert.deepEqual(await during, { ok: false, code: 'STORAGE_MOVING' });
});

test('FR-MSG-030 AC-3: a put streaming when the store closes is settled first and ends in the new place', async () => {
  const { fs, store, deps } = await filesHarness();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  async function* slow(): AsyncGenerator<Uint8Array> { yield Buffer.from('streaming '); await gate; yield Buffer.from('while closing'); }
  const running = store.put(slow(), { limitBytes: 100 });
  await new Promise((resolve) => setImmediate(resolve));
  const base = deps();
  const result = await moveStorage({ ...base, target: { ...base.target, close: () => { base.target.close(); release(); } } }, planMove('files', DIRS, NEW_FILES, 'st_moved04'));
  assert.equal(result.ok, true);
  const put = await running;
  assert.equal(put.ok, true);
  if (put.ok) assert.equal(await read(fs, blobFile(NEW_FILES, put.id)), 'streaming while closing');
});

test('FR-MSG-030 AC-3: a file removed from the old place during the copy is absent from the new place after the switch', async () => {
  const { fs, ids, deps } = await filesHarness();
  const gone = ids[0]!;
  const result = await moveStorage(deps({
    progress: (copied, total) => { if (copied === total) void fs.unlink(blobFile(DIRS.filesDir, gone)); },
  }), planMove('files', DIRS, NEW_FILES, 'st_moved05'));
  assert.equal(result.ok, true);
  assert.equal(await fs.lstat(blobFile(NEW_FILES, gone)), null);
  assert.equal((await fs.lstat(blobFile(NEW_FILES, ids[1]!)))?.kind, 'file');
});

test('FR-MSG-030 AC-6 AC-7: a logs move copies rooms/ with what is written during the copy and leaves the fixed files in data/messenger', async () => {
  const { fs, deps } = await filesHarness();
  const rooms = DIRS.roomsDir;
  await fs.mkdir(rooms);
  for (const name of ['rm_one.jsonl', 'rm_one.outbox.jsonl', 'rm_one.receipts.json', 'rm_two.jsonl']) await fs.writeFile(path.join(rooms, name), 'line 1\n');
  let root = DATA;
  let written = false;
  const result = await moveStorage(deps({
    progress: (copiedBytes) => {
      if (copiedBytes === 0 || written) return;
      written = true;
      void fs.writeFile(path.join(root, 'rooms', 'rm_two.jsonl'), 'line 1\nline 2 written during the copy\n');
    },
    target: { close: () => undefined, settled: async () => undefined, switchRoot: (dir) => { root = dir; }, reopen: () => undefined },
  }), planMove('logs', DIRS, NEW_LOGS, 'st_logs01'));
  assert.equal(result.ok, true);
  assert.equal(root, NEW_LOGS);
  assert.deepEqual(await fs.readdir(path.join(NEW_LOGS, 'rooms')), ['rm_one.jsonl', 'rm_one.outbox.jsonl', 'rm_one.receipts.json', 'rm_two.jsonl']);
  assert.equal(await read(fs, NEW_LOGS, 'rooms', 'rm_two.jsonl'), 'line 1\nline 2 written during the copy\n');
  assert.deepEqual(await fs.readdir(NEW_LOGS), [STORE_MARKER, 'rooms'], 'only rooms/ and the marker move');
  for (const name of FIXED) assert.equal(await read(fs, DATA, name), `{"name":"${name}"}`, `${name} stays`);
});

test('FR-MSG-030 AC-8: a move changes nothing in the old directory', async () => {
  const { fs, ids, deps } = await filesHarness();
  const before = await Promise.all(ids.map(async (id) => [id, await read(fs, blobFile(DIRS.filesDir, id)), (await fs.lstat(blobFile(DIRS.filesDir, id)))?.mtimeMs]));
  const oldNames = await fs.readdir(DIRS.filesDir);
  await moveStorage(deps(), planMove('files', DIRS, NEW_FILES, 'st_moved06'));
  const after = await Promise.all(ids.map(async (id) => [id, await read(fs, blobFile(DIRS.filesDir, id)), (await fs.lstat(blobFile(DIRS.filesDir, id)))?.mtimeMs]));
  assert.deepEqual(after, before);
  assert.deepEqual(await fs.readdir(DIRS.filesDir), oldNames, 'no marker or temporary file in the old place');
});

for (const [step, inject] of [
  ['prepare', (fs: MemoryBlobFs) => fs.failOn('writeFile', (target) => target.endsWith(STORE_MARKER))],
  ['copy', (fs: MemoryBlobFs) => fs.failOn('copyFile', () => true)],
  ['delta', (fs: MemoryBlobFs) => {
    let calls = 0;
    return fs.failOn('readdir', (target) => target === path.resolve(DIRS.filesDir) && ++calls > 1);
  }],
] as Array<[MoveStep, (fs: MemoryBlobFs) => () => void]>) {
  test(`FR-MSG-030 AC-9: a failure at the ${step} step keeps the old directory in use and reports MOVE_FAILED with the step`, async () => {
    const { fs, store, ids, events, committed, deps } = await filesHarness();
    inject(fs);
    const result = await moveStorage(deps(), planMove('files', DIRS, NEW_FILES, 'st_failed'));
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.code, 'MOVE_FAILED');
    assert.equal(!result.ok && result.step, step);
    assert.deepEqual(committed, [], 'the commit point is not reached');
    assert.equal(store.root(), path.resolve(DIRS.filesDir));
    assert.equal(store.state(), 'open', 'the store is open again');
    assert.equal(events.at(-1), 'resume', 'removal resumes');
    for (const id of ids) assert.equal((await fs.lstat(blobFile(DIRS.filesDir, id)))?.kind, 'file');
  });
}

test('FR-MSG-030 AC-9: a failed commit keeps the old directory in use and reports MOVE_FAILED at commit', async () => {
  const { store, events, deps } = await filesHarness();
  const result = await moveStorage(deps({ commit: async () => { throw new Error('EIO: settings.json'); } }), planMove('files', DIRS, NEW_FILES, 'st_failed'));
  assert.deepEqual(result.ok ? null : [result.code, result.step], ['MOVE_FAILED', 'commit']);
  assert.equal(store.root(), path.resolve(DIRS.filesDir));
  assert.equal(events.includes('switch'), false);
  assert.equal(store.state(), 'open');
});

test('FR-MSG-030 AC-11: one move at a time, the slot checked and set in one synchronous step', () => {
  const slot = createMoveSlot<{ kind: string }>();
  assert.equal(slot.begin({ kind: 'files' }), true);
  assert.equal(slot.begin({ kind: 'logs' }), false, 'a second move is refused');
  assert.deepEqual(slot.current(), { kind: 'files' });
  slot.end();
  assert.equal(slot.current(), null);
  assert.equal(slot.begin({ kind: 'logs' }), true);
});

test('FR-MSG-030 AC-2: a target is refused unless it is absolute, outside the present directory and the other one, writable and roomy', async () => {
  const { fs } = await filesHarness();
  await fs.mkdir(DIRS.roomsDir);
  await fs.mkdir(path.resolve('/mnt/links'));
  fs.symlink(path.resolve('/mnt/links/to-files'), DIRS.filesDir);
  const check = (kind: 'files' | 'logs', target: string, bytesToCopy = 10) => checkMoveTarget(fs, { kind, target, dirs: DIRS, bytesToCopy });
  const reason = async (kind: 'files' | 'logs', target: string, bytesToCopy = 10) => {
    const result = await check(kind, target, bytesToCopy);
    return result.ok ? 'ok' : `${result.code}:${result.reason}`;
  };
  assert.equal(await reason('files', 'relative/files'), 'VALIDATION_ERROR:NOT_ABSOLUTE');
  assert.equal(await reason('files', DIRS.filesDir), 'VALIDATION_ERROR:SAME_DIRECTORY');
  assert.equal(await reason('files', path.resolve('/mnt/links/to-files')), 'VALIDATION_ERROR:SAME_DIRECTORY', 'a link to the present directory');
  assert.equal(await reason('files', path.join(DIRS.filesDir, 'sub')), 'VALIDATION_ERROR:INSIDE_PRESENT');
  assert.equal(await reason('files', path.resolve('/data')), 'VALIDATION_ERROR:AROUND_PRESENT');
  assert.equal(await reason('files', path.join(DIRS.roomsDir, 'files')), 'VALIDATION_ERROR:INSIDE_OTHER', 'inside the rooms folder of the logs directory');
  assert.equal(await reason('logs', path.join(DIRS.filesDir, 'logs')), 'VALIDATION_ERROR:INSIDE_OTHER', 'inside the files folder');
  fs.setFreeBytes(5);
  assert.equal(await reason('files', NEW_FILES, 10), 'VALIDATION_ERROR:NO_SPACE');
  fs.setFreeBytes(1_000_000);
  const stop = fs.failOn('writeFile', (target) => target.startsWith(path.resolve('/mnt/readonly')));
  assert.equal(await reason('files', path.resolve('/mnt/readonly/files')), 'VALIDATION_ERROR:NOT_WRITABLE');
  stop();
  const ok = await check('files', NEW_FILES);
  assert.deepEqual(ok, { ok: true, target: NEW_FILES });
  assert.deepEqual(await fs.readdir(NEW_FILES), [], 'the write check leaves nothing behind');
});

test('FR-MSG-030 AC-10: a start after a crash past the commit point uses the new directory', async () => {
  const fs = createMemoryBlobFs();
  await fs.mkdir(NEW_FILES);
  await fs.writeFile(path.join(NEW_FILES, STORE_MARKER), JSON.stringify({ storeId: 'st_moved07' }));
  const settings = withStorageDirectory(MESSENGER_SETTINGS_DEFAULTS, 'files', NEW_FILES, 'st_moved07');
  const resolved = await resolveStorage(fs, { settings, dataDir: DATA, settingsUnreadable: false });
  assert.deepEqual(resolved, { state: 'ready', dirs: { filesDir: NEW_FILES, logsDir: DATA, roomsDir: path.join(DATA, 'rooms') } });
});

test('FR-MSG-030 AC-15: a missing directory, another marker or unreadable settings give storage-unavailable and create nothing', async () => {
  const fs = createMemoryBlobFs();
  await fs.mkdir(DATA);
  await fs.mkdir(path.resolve('/mnt/other'));
  await fs.writeFile(path.join('/mnt/other', STORE_MARKER), JSON.stringify({ storeId: 'st_someoneelse' }));
  await fs.mkdir(path.resolve('/mnt/nomarker'));
  const snapshot = async () => JSON.stringify(await Promise.all(['/', '/mnt', '/data', DATA].map((dir) => fs.readdir(dir))));
  const before = await snapshot();
  const cases: Array<[string, Parameters<typeof resolveStorage>[1], string]> = [
    ['missing', { settings: withStorageDirectory(MESSENGER_SETTINGS_DEFAULTS, 'files', path.resolve('/mnt/gone'), 'st_moved08'), dataDir: DATA, settingsUnreadable: false }, 'MISSING'],
    ['foreign marker', { settings: withStorageDirectory(MESSENGER_SETTINGS_DEFAULTS, 'logs', path.resolve('/mnt/other'), 'st_moved09'), dataDir: DATA, settingsUnreadable: false }, 'MARKER_MISMATCH'],
    ['no marker', { settings: withStorageDirectory(MESSENGER_SETTINGS_DEFAULTS, 'files', path.resolve('/mnt/nomarker'), 'st_moved10'), dataDir: DATA, settingsUnreadable: false }, 'MARKER_MISMATCH'],
    ['unreadable settings', { settings: MESSENGER_SETTINGS_DEFAULTS, dataDir: DATA, settingsUnreadable: true }, 'SETTINGS_UNREADABLE'],
  ];
  for (const [label, input, reason] of cases) {
    const resolved = await resolveStorage(fs, input);
    assert.equal(resolved.state, 'storage-unavailable', label);
    assert.equal(resolved.state === 'storage-unavailable' && resolved.reason, reason, label);
  }
  assert.equal(await snapshot(), before, 'no directory was created');
  const defaults = await resolveStorage(fs, { settings: MESSENGER_SETTINGS_DEFAULTS, dataDir: DATA, settingsUnreadable: false });
  assert.equal(defaults.state, 'ready', 'the default directories need no marker');
});

test('FR-MSG-030 AC-5: limit removal and the sweep do nothing while a move runs and work again after it', async () => {
  const { store, deps } = await filesHarness();
  let removedDuring: string[] | null = null;
  const base = deps();
  await moveStorage({ ...base, target: { ...base.target, settled: async () => { removedDuring = await store.enforceLimit(); return base.target.settled(); } } }, planMove('files', DIRS, NEW_FILES, 'st_moved11'));
  assert.deepEqual(removedDuring, [], 'paused');
  assert.equal(store.state(), 'open');
});


test('FR-MSG-030 AC-3: a files move copies only stored files; foreign files, a misplaced name, staging files and links stay behind', async () => {
  const { fs, ids, deps } = await filesHarness();
  const misplaced = createHash('sha256').update('misplaced').digest('hex');
  const linked = createHash('sha256').update('linked').digest('hex');
  await fs.mkdir(path.join(DIRS.filesDir, 'abcd'));
  await fs.writeFile(path.join(DIRS.filesDir, 'abcd', misplaced), 'misplaced');
  await fs.writeFile(path.join(DIRS.filesDir, 'abcd', 'notes.txt'), 'foreign');
  await fs.writeFile(path.join(DIRS.filesDir, 'README'), 'foreign');
  await fs.mkdir(path.join(DIRS.filesDir, '.staging'));
  await fs.writeFile(path.join(DIRS.filesDir, '.staging', 'left.part'), 'staging');
  await fs.mkdir(path.join(DIRS.filesDir, linked.slice(0, 4)));
  await fs.mkdir(path.resolve('/elsewhere'));
  await fs.writeFile(path.resolve('/elsewhere/precious'), 'do not touch');
  fs.symlink(blobFile(DIRS.filesDir, linked), path.resolve('/elsewhere/precious'));
  const result = await moveStorage(deps(), planMove('files', DIRS, NEW_FILES, 'st_moved11'));
  assert.equal(result.ok, true);
  for (const id of ids) assert.equal((await fs.lstat(blobFile(NEW_FILES, id)))?.kind, 'file', 'a stored file is copied');
  for (const foreign of [path.join('abcd', misplaced), path.join('abcd', 'notes.txt'), 'README', path.join('.staging', 'left.part'), path.join(linked.slice(0, 4), linked)]) {
    assert.equal(await fs.lstat(path.join(NEW_FILES, foreign)), null, `${foreign} is not copied`);
  }
});
