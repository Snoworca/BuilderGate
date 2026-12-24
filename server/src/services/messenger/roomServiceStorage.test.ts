// FR-MSG-029, FR-MSG-030 (room service): the settings view shows the store, a smaller storage limit removes files at
// once, a directory PATCH starts a move that reports its progress, and a messenger whose store is missing at start
// numbers nothing. Memory BlobFs, memory room store, no network, no real clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { BlobFs } from './blobFs.js';
import { createMemoryBlobFs, type MemoryBlobFs } from './blobFsMemory.js';
import { createBlobStore } from './blobStore.js';
import { MESSENGER_SETTINGS_DEFAULTS, withStorageDirectory } from './messengerSettings.js';
import { createRoomService } from './roomService.js';
import { createMemoryRoomStore, type RoomStore } from './roomStore.js';
import { standaloneFileTransfer } from './testHarness.js';
import { STORE_MARKER, resolveStorage, type StorageResolution } from './storageMove.js';

type Rec = Record<string, unknown>;
const DATA = path.resolve('/data/messenger');
const MiB = 1_048_576;

async function* bytes(text: string): AsyncGenerator<Uint8Array> { yield Buffer.from(text); }

async function service(options: { store?: RoomStore; status?: StorageResolution; wrapFs?: (fs: MemoryBlobFs) => BlobFs } = {}) {
  let clock = Date.parse('2026-12-06T00:00:00Z');
  const fs = createMemoryBlobFs({ now: () => clock });
  await fs.mkdir(DATA);
  const disk = options.wrapFs?.(fs) ?? fs;
  const store = options.store ?? createMemoryRoomStore();
  const status = options.status ?? { state: 'ready' as const, dirs: { filesDir: path.join(DATA, 'files'), logsDir: DATA, roomsDir: path.join(DATA, 'rooms') } };
  const files = createBlobStore({
    fs: disk, root: status.state === 'ready' ? status.dirs.filesDir : path.join(DATA, 'files'),
    storageLimitBytes: () => (svc.settingsView() as Rec).storageLimitBytes as number, now: () => clock,
    references: { ready: () => true, isReferenced: () => true }, schedule: () => () => undefined,
    state: status.state === 'ready' ? 'open' : 'unavailable',
  });
  const notes: Array<{ reason: string; view: Rec; change: Rec }> = [];
  const svc = createRoomService({
    store,
    transport: { nodeName: () => 'alice', isConnected: () => false, call: async () => ({ ok: false, code: 'PEER_NOT_FOUND' }) },
    sessions: { list: () => [], agentForTyping: () => 'none' },
    paster: { paste: async () => true },
    notify: (change) => { notes.push({ reason: change.reason, view: svc.settingsView(), change: change as Rec }); },
    now: () => new Date(clock),
    storage: { fs: disk, dataDir: DATA, files, status },
    ...standaloneFileTransfer(() => clock),
  });
  await svc.start();
  await files.start();
  return { fs, store, files, svc, notes, advance: (ms: number) => { clock += ms; } };
}

const storageOf = (view: unknown) => (view as { storage: Rec }).storage;

test('FR-MSG-029 AC-8: the settings view shows the storage limit with the space the store uses now', async () => {
  const { svc, files } = await service();
  const put = await files.put(bytes('twelve bytes'), { limitBytes: 100 });
  assert.equal(put.ok, true);
  const view = svc.settingsView() as Rec;
  assert.equal(view.storageLimitBytes, 1_073_741_824);
  assert.equal(view.maxFileBytes, 26_214_400);
  assert.equal(storageOf(view).usedBytes, 12);
  assert.equal(storageOf(view).state, 'ready');
  assert.equal(storageOf(view).filesDir, path.join(DATA, 'files'));
  assert.equal(storageOf(view).logsDir, DATA);
});

test('FR-MSG-029 AC-9: a change of storageLimitBytes runs the limit removal right after it, another key does not', async () => {
  const { svc, files } = await service();
  let calls = 0;
  const original = files.enforceLimit.bind(files);
  (files as { enforceLimit: typeof files.enforceLimit }).enforceLimit = async (keep) => { calls += 1; return original(keep); };
  const saved = await svc.patchSettings({ storageLimitBytes: 100 * MiB }) as Rec;
  assert.equal(saved.storageLimitBytes, 100 * MiB);
  await svc.idle();
  assert.equal(calls, 1, 'the removal ran after the change');
  await svc.patchSettings({ hideMoveSuggestion: true });
  await svc.patchSettings({ storageLimitBytes: 100 * MiB });
  await svc.idle();
  assert.equal(calls, 1, 'neither another key nor the same value runs it');
});

test('FR-MSG-030 AC-12: a directory PATCH answers at once with the move copying and the view reports progress until the end', async () => {
  const { fs, store, files, svc, notes } = await service();
  for (const text of ['one', 'two', 'three']) await files.put(bytes(text), { limitBytes: 100 });
  const target = path.resolve('/mnt/big/files');
  const answer = await svc.patchSettings({ filesDir: target }) as Rec;
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.move, { kind: 'files', state: 'copying' });
  assert.equal((storageOf(answer).move as Rec).state, 'copying');
  await svc.idle();
  const moving = notes.map((note) => storageOf(note.view).move as Rec | undefined).filter((move): move is Rec => move !== undefined);
  assert.equal(moving.length > 0, true, 'messenger:changed carried the move');
  for (const move of moving) assert.deepEqual(Object.keys(move).sort(), ['copiedBytes', 'kind', 'state', 'totalBytes'].sort());
  assert.equal(moving.at(-1)?.copiedBytes, moving.at(-1)?.totalBytes);
  const after = svc.settingsView() as Rec;
  assert.equal(storageOf(after).move, undefined, 'no move any more');
  assert.deepEqual(storageOf(after).lastMove, { kind: 'files', state: 'done', from: path.join(DATA, 'files'), to: target });
  assert.equal(storageOf(after).filesDir, target);
  assert.equal(files.root(), target);
  const saved = (await store.load()).settings;
  assert.equal(saved.filesDir, target);
  assert.deepEqual(JSON.parse((await fs.readFile(path.join(target, STORE_MARKER))) ?? '{}'), { storeId: saved.filesStoreId });
  assert.equal(notes.at(-1)?.reason, 'settings');
  // @req FR-MSG-030 AC-12: the messenger:changed payload itself carries the move, not only a later read of the view.
  const carried = notes.map((note) => note.change.move as Rec | undefined).filter((move): move is Rec => move !== undefined);
  const copying = carried.filter((move) => move.state === 'copying');
  assert.equal(copying.length > 0, true, 'the event carried the progress');
  for (const move of copying) assert.deepEqual(Object.keys(move).sort(), ['copiedBytes', 'kind', 'state', 'totalBytes'].sort());
  assert.deepEqual(copying.at(-1), { kind: 'files', state: 'copying', copiedBytes: 11, totalBytes: 11 });
  assert.deepEqual(notes.at(-1)?.change.move, { kind: 'files', state: 'done', copiedBytes: 11, totalBytes: 11 }, 'the end goes out with the event');
});

// @req FR-MSG-030 AC-12
test('FR-MSG-030 AC-12: a directory PATCH answers without walking the store; the move walks it in the background', async () => {
  let walk: Promise<void> | null = null;
  let release = () => {};
  // The hold is on the file store's readdirs (at its place before and after the files move): a logs PATCH lists rooms/
  // to size its free-space check (FR-MSG-030 AC-2), which grows with the rooms, not with the file store.
  const fileStores = [path.join(DATA, 'files'), path.resolve('/mnt/fast/files')];
  const inFileStore = (dir: string) => fileStores.some((root) => dir === root || dir.startsWith(`${root}${path.sep}`));
  const { files, svc } = await service({
    wrapFs: (fs) => ({ ...fs, readdir: async (dir) => { if (walk && inFileStore(dir)) await walk; return fs.readdir(dir); } }),
  });
  for (const text of ['one', 'two', 'three']) await files.put(bytes(text), { limitBytes: 100 });
  /** The PATCH answer while every readdir (the walk) waits; 'still walking' when it did not answer within a second. */
  const answerWhileWalkWaits = async (patch: Rec): Promise<unknown> => {
    walk = new Promise<void>((resolve) => { release = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((resolve) => { timer = setTimeout(() => resolve('still walking'), 1_000); });
    const answer = await Promise.race([svc.patchSettings(patch), late]);
    clearTimeout(timer);
    return answer;
  };
  const endWalk = async () => { walk = null; release(); await svc.idle(); };

  const filesAnswer = await answerWhileWalkWaits({ filesDir: path.resolve('/mnt/fast/files') });
  assert.notEqual(filesAnswer, 'still walking', 'the files PATCH did not wait for a walk of the store');
  assert.deepEqual((filesAnswer as Rec).move, { kind: 'files', state: 'copying' });
  assert.deepEqual(storageOf(filesAnswer).move, { kind: 'files', state: 'copying', copiedBytes: 0, totalBytes: 11 }, 'the total comes from the index');
  await endWalk();
  assert.equal((storageOf(svc.settingsView()).lastMove as Rec | undefined)?.state, 'done', 'the move walked the store after the answer');

  const logsAnswer = await answerWhileWalkWaits({ logsDir: path.resolve('/mnt/fast/logs') });
  assert.notEqual(logsAnswer, 'still walking', 'the logs PATCH answered while the file-store walk is held: it never walks the file store');
  assert.deepEqual((logsAnswer as Rec).move, { kind: 'logs', state: 'copying' });
  await endWalk();
  assert.equal((storageOf(svc.settingsView()).lastMove as Rec | undefined)?.state, 'done');
});

test('FR-MSG-030 AC-11: a directory change asked for while a move runs is refused with MOVE_IN_PROGRESS', async () => {
  const { files, svc } = await service();
  await files.put(bytes('a file'), { limitBytes: 100 });
  const [first, second] = await Promise.all([
    svc.patchSettings({ filesDir: path.resolve('/mnt/a') }),
    svc.patchSettings({ logsDir: path.resolve('/mnt/b') }),
  ]) as Rec[];
  assert.deepEqual([first?.ok, second?.code], [true, 'MOVE_IN_PROGRESS']);
  const third = await svc.patchSettings({ filesDir: path.resolve('/mnt/c') }) as Rec;
  assert.equal(third.code, 'MOVE_IN_PROGRESS', 'still running');
  await svc.idle();
  const after = await svc.patchSettings({ logsDir: path.resolve('/mnt/b') }) as Rec;
  assert.equal(after.ok, true, 'free again after the end');
  await svc.idle();
});

// @req FR-MSG-030 AC-11
test('FR-MSG-030 AC-11: a disk error while the target is checked leaves no move slot taken', async () => {
  // The walk of the store runs in the move now (AC-12), so the disk error goes to a check that still runs before the answer.
  let failing = true;
  const { files, svc } = await service({
    wrapFs: (fs) => ({ ...fs, freeBytes: async (dir) => { if (failing) throw new Error(`EIO: freeBytes ${dir}`); return fs.freeBytes(dir); } }),
  });
  await files.put(bytes('a file'), { limitBytes: 100 });
  await assert.rejects(svc.patchSettings({ filesDir: path.resolve('/mnt/a') }), /freeBytes/u);
  failing = false;
  const second = await svc.patchSettings({ filesDir: path.resolve('/mnt/b') }) as Rec;
  assert.notEqual(second.code, 'MOVE_IN_PROGRESS', 'no move runs, so the next change is judged on its own');
  assert.equal(second.ok, true);
  await svc.idle();
});

// @req FR-MSG-030 AC-2 AC-10 AC-14
test('FR-MSG-030 AC-2 AC-10 AC-14: the file store never moves into the conversation directory, so each keeps its own marker', async () => {
  const { fs, store, files, svc } = await service();
  await files.put(bytes('a file'), { limitBytes: 100 });
  const shared = path.resolve('/mnt/L');
  const logs = await svc.patchSettings({ logsDir: shared }) as Rec;
  assert.equal(logs.ok, true);
  await svc.idle();
  const into = await svc.patchSettings({ filesDir: shared }) as Rec;
  await svc.idle();
  assert.equal(into.code, 'VALIDATION_ERROR', 'the conversation directory is not a files directory');
  assert.equal(into.reason, 'INSIDE_OTHER');
  const settings = (await store.load()).settings;
  assert.deepEqual(JSON.parse((await fs.readFile(path.join(shared, STORE_MARKER))) ?? '{}'), { storeId: settings.logsStoreId });
  const restart = await resolveStorage(fs, { settings, dataDir: DATA, settingsUnreadable: false });
  assert.equal(restart.state, 'ready', 'both stores are found at the next start');
});

test('FR-MSG-030 AC-2: a refused target answers VALIDATION_ERROR with the reason code and starts nothing', async () => {
  const { svc } = await service();
  const relative = await svc.patchSettings({ filesDir: 'relative/files' }) as Rec;
  assert.equal(relative.code, 'VALIDATION_ERROR');
  assert.equal(relative.reason, 'NOT_ABSOLUTE');
  assert.deepEqual(relative.fieldErrors, { filesDir: 'NOT_ABSOLUTE' });
  const inside = await svc.patchSettings({ logsDir: path.join(DATA, 'files', 'logs') }) as Rec;
  assert.equal(inside.reason, 'INSIDE_OTHER');
  const mixed = await svc.patchSettings({ filesDir: path.resolve('/mnt/x'), hideMoveSuggestion: true }) as Rec;
  assert.equal(mixed.code, 'VALIDATION_ERROR', 'a directory is changed alone');
  assert.equal(storageOf(svc.settingsView()).move, undefined);
});

// @req FR-MSG-030 AC-2
test('FR-MSG-030 AC-2: a logs PATCH into a place without free space for rooms/ is refused with NO_SPACE and starts nothing', async () => {
  const { fs, svc } = await service();
  await fs.mkdir(path.join(DATA, 'rooms'));
  await fs.writeFile(path.join(DATA, 'rooms', 'rm_a.jsonl'), 'x'.repeat(1_000));
  fs.setFreeBytes(10);
  const answer = await svc.patchSettings({ logsDir: path.resolve('/mnt/small/logs') }) as Rec;
  assert.equal(answer.code, 'VALIDATION_ERROR');
  assert.equal(answer.reason, 'NO_SPACE');
  assert.deepEqual(answer.fieldErrors, { logsDir: 'NO_SPACE' });
  await svc.idle();
  assert.equal(storageOf(svc.settingsView()).move, undefined, 'no move started');
  assert.equal(storageOf(svc.settingsView()).lastMove, undefined, 'no move ran');
  fs.setFreeBytes(1_000);
  const fits = await svc.patchSettings({ logsDir: path.resolve('/mnt/small/logs') }) as Rec;
  assert.equal(fits.ok, true, 'exactly the bytes of rooms/ is enough');
  await svc.idle();
});

test('FR-MSG-030 AC-9: a failed move reports MOVE_FAILED with the step and keeps the old directory', async () => {
  const { fs, files, svc, notes } = await service();
  await files.put(bytes('a file'), { limitBytes: 100 });
  fs.failOn('copyFile', () => true);
  const answer = await svc.patchSettings({ filesDir: path.resolve('/mnt/big/files') }) as Rec;
  assert.equal(answer.ok, true);
  await svc.idle();
  const storage = storageOf(svc.settingsView());
  assert.deepEqual(storage.lastMove, { kind: 'files', state: 'failed', from: path.join(DATA, 'files'), to: path.resolve('/mnt/big/files'), error: 'MOVE_FAILED', step: 'copy' });
  assert.equal(storage.filesDir, path.join(DATA, 'files'));
  assert.equal(files.root(), path.join(DATA, 'files'));
  // @req FR-MSG-030 AC-12: the end of a failed move goes out with its error.
  assert.deepEqual(notes.at(-1)?.change.move, { kind: 'files', state: 'failed', copiedBytes: 0, totalBytes: 6, error: 'MOVE_FAILED' });
});

test('FR-MSG-030 AC-16: storage-unavailable numbers nothing, refuses sends and peer posts and reports path and reason', async () => {
  const store = createMemoryRoomStore();
  let saves = 0;
  const watched: RoomStore = { ...store, saveState: async (state) => { saves += 1; return store.saveState(state); } };
  const status: StorageResolution = { state: 'storage-unavailable', reason: 'MISSING', path: path.resolve('/mnt/gone') };
  const { svc, files } = await service({ store: watched, status });
  assert.deepEqual(await svc.postFromUi('rm_abc', 'hello'), { ok: false, code: 'STORAGE_UNAVAILABLE' });
  assert.deepEqual(await svc.postFromSession('s1', 'rm_abc', 'hello'), { ok: false, code: 'STORAGE_UNAVAILABLE' });
  assert.deepEqual(await svc.peerPost('bob', { roomId: 'rm_abc', message: { text: 'hi' } }), { ok: false, code: 'STORAGE_UNAVAILABLE' });
  assert.deepEqual(await files.put(bytes('x'), { limitBytes: 10 }), { ok: false, code: 'STORAGE_UNAVAILABLE' });
  const storage = storageOf(svc.settingsView());
  assert.equal(storage.state, 'storage-unavailable');
  assert.equal(storage.reason, 'MISSING');
  assert.equal(storage.path, path.resolve('/mnt/gone'));
  const plain = await svc.patchSettings({ hideMoveSuggestion: true }) as Rec;
  assert.equal(plain.code, 'STORAGE_UNAVAILABLE', 'no settings.json is written over the unknown directories');
  await svc.tick();
  await svc.idle();
  assert.equal(saves, 0, 'rooms.json is never written');
});

// @req FR-MSG-030 AC-15 AC-16
test('FR-MSG-030 AC-15 AC-16: storage-unavailable creates, accepts and joins no room, so nothing is numbered or logged', async () => {
  const store = createMemoryRoomStore();
  let appended = 0;
  const watched: RoomStore = {
    ...store,
    appendLog: async (roomId, messages) => { appended += messages.length; return store.appendLog(roomId, messages); },
    writeLog: async (roomId, messages) => { appended += messages.length; return store.writeLog(roomId, messages); },
  };
  const status: StorageResolution = { state: 'storage-unavailable', reason: 'MISSING', path: path.resolve('/mnt/gone') };
  const { svc } = await service({ store: watched, status });
  assert.deepEqual(await svc.createRoom({ name: 'room', sessions: [], people: ['bob'] }), { ok: false, code: 'STORAGE_UNAVAILABLE' });
  assert.deepEqual(await svc.acceptInvite('inv_none', { personOnly: true }), { ok: false, code: 'STORAGE_UNAVAILABLE' });
  assert.deepEqual(await svc.joinPublic('rm_abc', 'bob'), { ok: false, code: 'STORAGE_UNAVAILABLE' });
  await svc.idle();
  assert.equal(appended, 0, 'no message was numbered or written');
  assert.deepEqual((svc.state() as { rooms: unknown[] }).rooms, [], 'no room was made');
});

// @req FR-MSG-030 AC-2 AC-16
test('FR-MSG-030 AC-2 AC-16: choosing a directory again still refuses a folder of the other store or one that cannot be written', async () => {
  const store = createMemoryRoomStore();
  await store.saveSettings(withStorageDirectory(MESSENGER_SETTINGS_DEFAULTS, 'files', path.resolve('/mnt/old'), 'st_old00001'));
  const { fs, svc, files } = await service({ store, status: { state: 'storage-unavailable', reason: 'MISSING', path: path.resolve('/mnt/old') } });
  const inRooms = path.join(DATA, 'rooms');
  await fs.mkdir(inRooms);
  const inside = await svc.patchSettings({ filesDir: inRooms }) as Rec;
  assert.equal(inside.code, 'VALIDATION_ERROR');
  assert.equal(inside.reason, 'INSIDE_OTHER');
  assert.deepEqual(inside.fieldErrors, { filesDir: 'INSIDE_OTHER' });
  assert.equal(await fs.readFile(path.join(inRooms, STORE_MARKER)), null, 'no marker is written there');
  const readonly = path.resolve('/mnt/readonly');
  await fs.mkdir(readonly);
  const stop = fs.failOn('writeFile', (target) => target.startsWith(readonly));
  const unwritable = await svc.patchSettings({ filesDir: readonly }) as Rec;
  stop();
  assert.equal(unwritable.reason, 'NOT_WRITABLE');
  assert.equal(storageOf(svc.settingsView()).state, 'storage-unavailable', 'still missing');
  assert.notEqual(files.root(), inRooms);
  assert.equal((await store.load()).settings.filesDir, path.resolve('/mnt/old'), 'settings.json is not changed');
});

// @req FR-MSG-030 AC-15
test('FR-MSG-030 AC-15: with settings.json unreadable the view leaves both directories unknown, not the default paths', async () => {
  const status: StorageResolution = { state: 'storage-unavailable', reason: 'SETTINGS_UNREADABLE', path: path.join(DATA, 'settings.json') };
  const { svc } = await service({ status });
  const storage = storageOf(svc.settingsView());
  assert.equal(storage.state, 'storage-unavailable');
  assert.equal(storage.reason, 'SETTINGS_UNREADABLE');
  assert.equal(storage.path, path.join(DATA, 'settings.json'));
  assert.equal('filesDir' in storage, false, 'filesDir is unknown');
  assert.equal('logsDir' in storage, false, 'logsDir is unknown');
});

// @req FR-MSG-030 AC-15 AC-16
test('FR-MSG-030 AC-15 AC-16: with settings.json unreadable, choosing one directory again keeps the other unknown and the messenger unavailable', async () => {
  const status: StorageResolution = { state: 'storage-unavailable', reason: 'SETTINGS_UNREADABLE', path: path.join(DATA, 'settings.json') };
  const { fs, store, files, svc } = await service({ status });
  // The real stores before settings.json broke: files in /mnt/F, the conversation logs in /mnt/L.
  const filesDir = path.resolve('/mnt/F');
  const logsDir = path.resolve('/mnt/L');
  await fs.mkdir(filesDir);
  await fs.writeFile(path.join(filesDir, STORE_MARKER), JSON.stringify({ storeId: 'st_files0001' }));
  await fs.mkdir(path.join(logsDir, 'rooms'));
  await fs.writeFile(path.join(logsDir, STORE_MARKER), JSON.stringify({ storeId: 'st_logs00001' }));

  const first = storageOf(await svc.patchSettings({ filesDir }));
  assert.equal(first.state, 'storage-unavailable', 'the conversation store is still unknown');
  assert.equal(first.reason, 'SETTINGS_UNREADABLE');
  assert.equal(first.filesDir, filesDir, 'the chosen directory is kept');
  assert.equal('logsDir' in first, false, 'logsDir stays unknown, never the default path');
  assert.equal(storageOf(svc.settingsView()).state, 'storage-unavailable');
  assert.notEqual(files.root(), filesDir, 'the file store is not opened yet');
  const unsaved = (await store.load()).settings;
  assert.deepEqual([unsaved.filesDir, unsaved.logsDir], [undefined, undefined], 'settings.json is not written while a directory is unknown');

  const second = storageOf(await svc.patchSettings({ logsDir }));
  assert.equal(second.state, 'ready');
  assert.deepEqual([second.filesDir, second.logsDir], [filesDir, logsDir]);
  assert.equal(files.root(), filesDir);
  const saved = (await store.load()).settings;
  assert.deepEqual(
    [saved.filesDir, saved.filesStoreId, saved.logsDir, saved.logsStoreId],
    [filesDir, 'st_files0001', logsDir, 'st_logs00001'],
    'both directories and their stores are saved together',
  );
});

test('FR-MSG-030 AC-16: trying again uses the directory once it is back, and choosing a directory again adopts its store', async () => {
  const store = createMemoryRoomStore();
  const back = path.resolve('/mnt/back');
  await store.saveSettings(withStorageDirectory(MESSENGER_SETTINGS_DEFAULTS, 'files', back, 'st_back0001'));
  const { fs } = { fs: createMemoryBlobFs() };
  const missing = await resolveStorage(fs, { settings: (await store.load()).settings, dataDir: DATA, settingsUnreadable: false });
  assert.equal(missing.state, 'storage-unavailable');
  const { svc, fs: memory, files } = await service({ store, status: missing });
  const notYet = await svc.retryStorage() as Rec;
  assert.equal(storageOf(notYet).state, 'storage-unavailable', 'still missing');
  await memory.mkdir(back);
  await memory.writeFile(path.join(back, STORE_MARKER), JSON.stringify({ storeId: 'st_back0001' }));
  const retried = await svc.retryStorage() as Rec;
  assert.equal(storageOf(retried).state, 'ready');
  assert.equal(files.root(), back);
  assert.equal((await files.put(bytes('works again'), { limitBytes: 100 })).ok, true);

  const lostStore = createMemoryRoomStore();
  await lostStore.saveSettings(withStorageDirectory(MESSENGER_SETTINGS_DEFAULTS, 'files', path.resolve('/mnt/old'), 'st_old00001'));
  const other = await service({ store: lostStore, status: { state: 'storage-unavailable', reason: 'MISSING', path: path.resolve('/mnt/old') } });
  const chosen = path.resolve('/mnt/found');
  await other.fs.mkdir(chosen);
  await other.fs.writeFile(path.join(chosen, STORE_MARKER), JSON.stringify({ storeId: 'st_found0001' }));
  const answer = await other.svc.patchSettings({ filesDir: chosen }) as Rec;
  assert.equal(storageOf(answer).state, 'ready');
  assert.equal(other.files.root(), chosen);
  const saved = (await lostStore.load()).settings;
  assert.deepEqual([saved.filesDir, saved.filesStoreId], [chosen, 'st_found0001'], 'the chosen directory and its store id');
});

test('FR-MSG-030 AC-14 AC-16: a move and a directory chosen again without a marker each name their store with a new st_<16 hex> id', async () => {
  const STORE_ID = /^st_[0-9a-f]{16}$/u;
  const { svc, fs, store } = await service();
  const target = path.resolve('/mnt/moved');
  await svc.patchSettings({ filesDir: target });
  for (let i = 0; i < 50 && (await store.load()).settings.filesDir !== target; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const moved = (await store.load()).settings;
  assert.equal(moved.filesDir, target, 'the move is published');
  assert.match(moved.filesStoreId ?? '', STORE_ID, 'the moved store id');
  assert.deepEqual(JSON.parse((await fs.readFile(path.join(target, STORE_MARKER))) ?? '{}'), { storeId: moved.filesStoreId });

  const lostStore = createMemoryRoomStore();
  await lostStore.saveSettings(withStorageDirectory(MESSENGER_SETTINGS_DEFAULTS, 'files', path.resolve('/mnt/old'), 'st_old00001'));
  const other = await service({ store: lostStore, status: { state: 'storage-unavailable', reason: 'MISSING', path: path.resolve('/mnt/old') } });
  const chosen = path.resolve('/mnt/unmarked');
  await other.fs.mkdir(chosen);
  const answer = await other.svc.patchSettings({ filesDir: chosen }) as Rec;
  assert.equal(storageOf(answer).state, 'ready');
  const saved = (await lostStore.load()).settings;
  assert.equal(saved.filesDir, chosen);
  assert.match(saved.filesStoreId ?? '', STORE_ID, 'the chosen store id');
  assert.notEqual(saved.filesStoreId, 'st_old00001');
  assert.deepEqual(JSON.parse((await other.fs.readFile(path.join(chosen, STORE_MARKER))) ?? '{}'), { storeId: saved.filesStoreId });
});
