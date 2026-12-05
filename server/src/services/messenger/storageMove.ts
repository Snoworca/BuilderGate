// @req FR-MSG-030 AC-2 AC-3 AC-5 AC-6 AC-7 AC-8 AC-9 AC-10 AC-11 AC-14 AC-15
// Moving the file store or the conversation logs (rooms/) to another directory on the running server (contract §12).
// Order: pause limit removal and sweeps; write the marker; copy every file under a temporary name then rename it;
// close the store; wait for running writes; copy what changed and drop what went; publish settings.json (the commit
// point); switch the root; open the store; resume. Nothing in the old directory is changed. The disk is reached only
// through BlobFs. Only rooms/ and the file store move: rooms.json, invites.json, settings.json, keys.json, contacts,
// lan.json, labels and directory.json stay in data/messenger.
import path from 'node:path';
import type { BlobFs } from './blobFs.js';
import { BLOB_ID, STAGING_DIR } from './blobStore.js';
import { messengerStorageDirs, type MessengerSettings, type MessengerStorageDirs, type StorageKind } from './messengerSettings.js';

/** @req FR-MSG-030 AC-14: names the store a moved directory belongs to. */
export const STORE_MARKER = '.bg-store.json';
const TEMPORARY_SUFFIX = '.moving';
const PROBE_NAME = '.bg-write-check';
const BLOB_FOLDER = /^[0-9a-f]{4}$/u;

export type MoveStep = 'prepare' | 'copy' | 'close' | 'settle' | 'delta' | 'commit';

export type TargetRefusal =
  | 'NOT_ABSOLUTE' | 'SAME_DIRECTORY' | 'INSIDE_PRESENT' | 'AROUND_PRESENT' | 'INSIDE_OTHER' | 'NO_SPACE' | 'NOT_WRITABLE';

export type TargetCheck = { ok: true; target: string } | { ok: false; code: 'VALIDATION_ERROR'; reason: TargetRefusal };

export type MoveResult = { ok: true } | { ok: false; code: 'MOVE_FAILED'; step: MoveStep; message: string };

export type StorageResolution =
  | { state: 'ready'; dirs: MessengerStorageDirs }
  | { state: 'storage-unavailable'; reason: 'SETTINGS_UNREADABLE' | 'MISSING' | 'MARKER_MISMATCH'; path: string };

/** What a move copies: every file of `from` into `to`; `dir` is the new directory as it is configured. */
export interface MovePlan {
  kind: StorageKind;
  from: string;
  to: string;
  dir: string;
  storeId: string;
}

/** The store being moved: the blob store for files, the room store's logs gate for logs. */
export interface MoveTarget {
  close(): void;
  settled(): Promise<void>;
  switchRoot(dir: string): void;
  reopen(): void;
}

export interface MoveDeps {
  fs: BlobFs;
  removal: { pauseRemoval(): void; resumeRemoval(): void };
  target: MoveTarget;
  /** Publishes settings.json with the new directory and its marker id: the commit point. */
  commit(storeId: string, dir: string): Promise<void>;
  progress?(copiedBytes: number, totalBytes: number): void;
}

type FileStamp = { size: number; mtimeMs: number };

function inside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** @req FR-MSG-030 AC-3 AC-6: logs keep their rooms/ folder; the file store is its whole directory. */
export function planMove(kind: StorageKind, dirs: MessengerStorageDirs, target: string, storeId: string): MovePlan {
  const dir = path.resolve(target);
  return kind === 'files'
    ? { kind, from: dirs.filesDir, to: dir, dir, storeId }
    : { kind, from: dirs.roomsDir, to: path.join(dir, 'rooms'), dir, storeId };
}

/** @req FR-MSG-030 AC-11: the one current move, checked and set in one synchronous step. */
export function createMoveSlot<T>() {
  let current: T | null = null;
  return {
    begin(move: T): boolean {
      if (current !== null) return false;
      current = move;
      return true;
    },
    current: (): T | null => current,
    update(move: T) { if (current !== null) current = move; },
    end() { current = null; },
  };
}

/** The files a move copies, by path relative to the root, with their size and time; regular files only, links never followed. */
async function listMoveFiles(fs: BlobFs, kind: StorageKind, root: string): Promise<Map<string, FileStamp>> {
  const found = new Map<string, FileStamp>();
  const add = async (relative: string) => {
    const stat = await fs.lstat(path.join(root, relative));
    if (stat?.kind === 'file') found.set(relative, { size: stat.size, mtimeMs: stat.mtimeMs });
  };
  for (const name of await fs.readdir(root)) {
    if (kind === 'logs') {
      if (!name.endsWith(TEMPORARY_SUFFIX)) await add(name);
      continue;
    }
    if (name === STAGING_DIR || !BLOB_FOLDER.test(name)) continue;
    if ((await fs.lstat(path.join(root, name)))?.kind !== 'directory') continue;
    for (const id of await fs.readdir(path.join(root, name))) if (BLOB_ID.test(id) && id.slice(0, 4) === name) await add(path.join(name, id));
  }
  return found;
}

async function copyInto(fs: BlobFs, from: string, to: string, relative: string): Promise<void> {
  const target = path.join(to, relative);
  await fs.mkdir(path.dirname(target));
  await fs.copyFile(path.join(from, relative), `${target}${TEMPORARY_SUFFIX}`);
  await fs.rename(`${target}${TEMPORARY_SUFFIX}`, target);
}

function sameStamp(a: FileStamp | undefined, b: FileStamp): boolean {
  return a !== undefined && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** @req FR-MSG-030 AC-3 AC-5 AC-8 AC-9 AC-14: the move; MOVE_FAILED with the step leaves the old directory in use. */
export async function moveStorage(deps: MoveDeps, plan: MovePlan): Promise<MoveResult> {
  const { fs, removal, target } = deps;
  let step: MoveStep = 'prepare';
  let closed = false;
  removal.pauseRemoval();
  try {
    await fs.mkdir(plan.to);
    await writeStoreMarker(fs, plan.dir, plan.storeId);

    step = 'copy';
    const copied = await listMoveFiles(fs, plan.kind, plan.from);
    const total = [...copied.values()].reduce((sum, stamp) => sum + stamp.size, 0);
    let done = 0;
    deps.progress?.(0, total);
    for (const [relative, stamp] of copied) {
      await copyInto(fs, plan.from, plan.to, relative);
      done += stamp.size;
      deps.progress?.(done, total);
    }

    step = 'close';
    target.close();
    closed = true;
    step = 'settle';
    await target.settled();

    step = 'delta';
    const now = await listMoveFiles(fs, plan.kind, plan.from);
    for (const [relative, stamp] of now) if (!sameStamp(copied.get(relative), stamp)) await copyInto(fs, plan.from, plan.to, relative);
    for (const relative of copied.keys()) if (!now.has(relative)) await fs.unlink(path.join(plan.to, relative));

    step = 'commit';
    await deps.commit(plan.storeId, plan.dir);
  } catch (error) {
    if (closed) target.reopen();
    removal.resumeRemoval();
    return { ok: false, code: 'MOVE_FAILED', step, message: error instanceof Error ? error.message : String(error) };
  }
  target.switchRoot(plan.dir);
  target.reopen();
  removal.resumeRemoval();
  return { ok: true };
}

/** The path with every existing part resolved through links; the missing tail is kept as written. */
async function resolveThroughLinks(fs: BlobFs, target: string): Promise<{ resolved: string; existing: string }> {
  const missing: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    const real = await fs.realpath(current);
    if (real !== null) return { resolved: path.join(real, ...missing), existing: real };
    const parent = path.dirname(current);
    if (parent === current) return { resolved: path.resolve(target), existing: current };
    missing.unshift(path.basename(current));
    current = parent;
  }
}

/** Creates the directory and writes and removes a probe; false when the disk refuses either. */
async function writable(fs: BlobFs, dir: string): Promise<boolean> {
  const probe = path.join(dir, PROBE_NAME);
  return fs.mkdir(dir)
    .then(() => fs.writeFile(probe, 'ok'))
    .then(() => fs.unlink(probe))
    .then(() => true, () => false);
}

/** @req FR-MSG-030 AC-2: the other store's folder a target may not be in; files never take the logs root, which holds its marker. */
async function otherStoreRefusal(fs: BlobFs, kind: StorageKind, resolved: string, dirs: MessengerStorageDirs): Promise<TargetRefusal | null> {
  const real = async (dir: string) => (await fs.realpath(dir)) ?? path.resolve(dir);
  const other = await real(kind === 'files' ? dirs.roomsDir : dirs.filesDir);
  if (resolved === other || inside(resolved, other)) return 'INSIDE_OTHER';
  // @req FR-MSG-030 AC-2 AC-14: both stores keep .bg-store.json at their root, so files never share the logs directory.
  if (kind === 'files' && resolved === await real(dirs.logsDir)) return 'INSIDE_OTHER';
  return null;
}

/** @req FR-MSG-030 AC-2: a new directory, judged after realpath of its nearest existing parent. */
export async function checkMoveTarget(
  fs: BlobFs,
  input: { kind: StorageKind; target: string; dirs: MessengerStorageDirs; bytesToCopy: number },
): Promise<TargetCheck> {
  const refuse = (reason: TargetRefusal): TargetCheck => ({ ok: false, code: 'VALIDATION_ERROR', reason });
  if (!path.isAbsolute(input.target)) return refuse('NOT_ABSOLUTE');
  const { resolved, existing } = await resolveThroughLinks(fs, input.target);
  const real = async (dir: string) => (await fs.realpath(dir)) ?? path.resolve(dir);
  const present = await real(input.kind === 'files' ? input.dirs.filesDir : input.dirs.logsDir);
  if (resolved === present) return refuse('SAME_DIRECTORY');
  const overlap = await otherStoreRefusal(fs, input.kind, resolved, input.dirs);
  if (overlap !== null) return refuse(overlap);
  if (inside(resolved, present)) return refuse('INSIDE_PRESENT');
  if (inside(present, resolved)) return refuse('AROUND_PRESENT');
  if ((await fs.freeBytes(existing)) < input.bytesToCopy) return refuse('NO_SPACE');
  if (!(await writable(fs, resolved))) return refuse('NOT_WRITABLE');
  return { ok: true, target: resolved };
}

/**
 * @req FR-MSG-030 AC-2 AC-16: an existing directory chosen again while the store is missing. The checks that need the
 * present store (same, inside or around it, free space for a copy) are skipped; the other store and writing are not.
 */
export async function checkChosenDirectory(
  fs: BlobFs,
  input: { kind: StorageKind; target: string; dirs: MessengerStorageDirs },
): Promise<TargetCheck> {
  const refuse = (reason: TargetRefusal): TargetCheck => ({ ok: false, code: 'VALIDATION_ERROR', reason });
  if (!path.isAbsolute(input.target)) return refuse('NOT_ABSOLUTE');
  const { resolved } = await resolveThroughLinks(fs, input.target);
  const overlap = await otherStoreRefusal(fs, input.kind, resolved, input.dirs);
  if (overlap !== null) return refuse(overlap);
  if (!(await writable(fs, resolved))) return refuse('NOT_WRITABLE');
  return { ok: true, target: resolved };
}

/** @req FR-MSG-030 AC-3: what a move of `kind` copies now, for the free-space check and the progress bar. */
export async function bytesToMove(fs: BlobFs, kind: StorageKind, dirs: MessengerStorageDirs): Promise<number> {
  const files = await listMoveFiles(fs, kind, kind === 'files' ? dirs.filesDir : dirs.roomsDir);
  return [...files.values()].reduce((sum, stamp) => sum + stamp.size, 0);
}

/** The id in a marker file; null when there is none or it cannot be read (a damaged marker is not this store's). */
function markerId(text: string | null): string | null {
  if (text === null) return null;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const id = typeof parsed === 'object' && parsed !== null ? (parsed as { storeId?: unknown }).storeId : undefined;
  return typeof id === 'string' ? id : null;
}

/** @req FR-MSG-030 AC-14: the store id a directory's marker names; null when it has none. */
export async function readStoreMarker(fs: BlobFs, dir: string): Promise<string | null> {
  return markerId(await fs.readFile(path.join(dir, STORE_MARKER)));
}

/** @req FR-MSG-030 AC-14: creates the directory and names its store. */
export async function writeStoreMarker(fs: BlobFs, dir: string, storeId: string): Promise<void> {
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, STORE_MARKER), JSON.stringify({ storeId }));
}

/**
 * @req FR-MSG-030 AC-10 AC-15: the directories to use at start. A configured directory must exist and carry its marker;
 * otherwise, or when settings.json could not be read, the messenger is storage-unavailable and nothing is created.
 */
export async function resolveStorage(
  fs: BlobFs,
  input: { settings: MessengerSettings; dataDir: string; settingsUnreadable: boolean },
): Promise<StorageResolution> {
  if (input.settingsUnreadable) return { state: 'storage-unavailable', reason: 'SETTINGS_UNREADABLE', path: path.join(path.resolve(input.dataDir), 'settings.json') };
  const configured: Array<[string | undefined, string | undefined]> = [
    [input.settings.filesDir, input.settings.filesStoreId],
    [input.settings.logsDir, input.settings.logsStoreId],
  ];
  for (const [dir, id] of configured) {
    if (dir === undefined) continue;
    const real = await fs.realpath(dir);
    if (real === null || (await fs.lstat(real))?.kind !== 'directory') return { state: 'storage-unavailable', reason: 'MISSING', path: dir };
    const marker = await readStoreMarker(fs, real);
    if (marker === null || marker !== id) return { state: 'storage-unavailable', reason: 'MARKER_MISMATCH', path: dir };
  }
  return { state: 'ready', dirs: messengerStorageDirs(input.settings, input.dataDir) };
}
