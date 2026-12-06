// @req FR-MSG-028 FR-MSG-029 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6
// The messenger file store (contract §12). A file lives at <filesDir>/<first 4 of id>/<id>, the id being the
// lowercase hex SHA-256 of its bytes, so equal bytes are kept once and a display name never becomes a path.
// Bytes stream into <filesDir>/.staging/<random>.part while they are hashed and are renamed into place.
// An in-memory index id -> {size, storedAt, readers} is changed only by per-key Map operations; renames and
// unlinks of one id run on that id's own promise chain. No lock: the store's state is one reference.
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { BlobFs, BlobStat, ByteRange } from './blobFs.js';

export const BLOB_ID = /^[0-9a-f]{64}$/u;
const BLOB_FOLDER = /^[0-9a-f]{4}$/u;
export const STAGING_DIR = '.staging';
/** @req FR-MSG-028 AC-7: the sweep runs at start and then every 10 minutes. */
export const BLOB_SWEEP_INTERVAL_MS = 600_000;
/** @req FR-MSG-028 AC-8 FR-MSG-029 AC-2: a file the reference port does not know is uploaded and not sent yet for 1 hour. */
export const UNSENT_GRACE_MS = 3_600_000;

/** @req FR-MSG-028 AC-8 AC-9: what the room index knows. Wave 3 answers false; wave 4 wires it to the room index. */
export interface BlobReferences {
  /** Every room log and outbox is indexed without a read error. */
  ready(): boolean;
  isReferenced(id: string): boolean;
}

export interface BlobEntry {
  size: number;
  storedAt: number;
  readers: number;
}

/** open: puts are taken; moving: closed for a directory move (retry later); unavailable: the directory is not there. */
export type BlobStoreState = 'open' | 'moving' | 'unavailable';

export type BlobPutResult =
  | { ok: true; id: string; size: number }
  | { ok: false; code: 'FILE_TOO_LARGE' | 'STORAGE_MOVING' | 'STORAGE_UNAVAILABLE' | 'FILE_HASH_MISMATCH' };

export type BlobOpenResult =
  | { ok: true; size: number; read(range?: ByteRange): Readable; release(): void }
  | { ok: false; code: 'FILE_REMOVED' };

export interface BlobStoreOptions {
  fs: BlobFs;
  root: string;
  storageLimitBytes: () => number;
  references: BlobReferences;
  onRemoved?: (ids: string[]) => void;
  now?: () => number;
  randomId?: () => string;
  /** Runs `fn` every `ms`; answers a function that stops it. */
  schedule?: (fn: () => void, ms: number) => () => void;
  state?: BlobStoreState;
  log?: (event: Record<string, unknown>) => void;
}

export interface BlobStore {
  /** Rebuilds the index from the directory, sweeps once and starts the 10-minute sweep. */
  start(): Promise<void>;
  stop(): void;
  /** `expectId`: bytes whose hash is another id are not stored (@req IR-MSG-001 AC-5). */
  put(source: AsyncIterable<Uint8Array>, options: { limitBytes: number; expectId?: string }): Promise<BlobPutResult>;
  open(id: string): BlobOpenResult;
  entry(id: string): Readonly<BlobEntry> | undefined;
  usedBytes(): number;
  sweep(): Promise<string[]>;
  /** Removes the oldest files until the total is within the storage limit; `keep` is the file just stored. */
  enforceLimit(keep?: string): Promise<string[]>;
  /** Resolves when no sweep or removal started by the scheduler is running. */
  idle(): Promise<void>;
  root(): string;
  state(): BlobStoreState;
  /** @req FR-MSG-030 AC-5: limit removal and sweeps stop for a move and start again after it. */
  pauseRemoval(): void;
  resumeRemoval(): void;
  /** @req FR-MSG-030 AC-4: open -> moving; a new put is answered STORAGE_MOVING at once. */
  close(): void;
  /** Resolves when every put that was running has settled. */
  settled(): Promise<void>;
  /** @req FR-MSG-030 AC-3: the store root and its .staging directory change together. */
  switchRoot(root: string): void;
  reopen(): void;
}

/** @req FR-MSG-028 AC-1: the only function that builds the path of a stored file. */
export function blobPath(root: string, id: string): string {
  if (!BLOB_ID.test(id)) throw new Error(`BLOB_ID_INVALID: ${id.slice(0, 80)}`);
  return path.join(root, id.slice(0, 4), id);
}

/**
 * @req FR-MSG-028 AC-6: the one walk of the store layout: regular files at <4 hex>/<64 hex>, the folder being the name's
 * first 4 characters; links are never followed. Yields each file after its lstat, in directory order.
 */
export async function* storedBlobFiles(fs: BlobFs, root: string): AsyncGenerator<{ id: string; stat: BlobStat }> {
  for (const folder of await fs.readdir(root)) {
    if (!BLOB_FOLDER.test(folder)) continue;
    const dir = path.join(root, folder);
    if ((await fs.lstat(dir))?.kind !== 'directory') continue;
    for (const name of await fs.readdir(dir)) {
      if (!BLOB_ID.test(name) || name.slice(0, 4) !== folder) continue;
      const stat = await fs.lstat(path.join(dir, name));
      if (stat?.kind === 'file') yield { id: name, stat };
    }
  }
}

export function createBlobStore(options: BlobStoreOptions): BlobStore {
  const { fs, references } = options;
  const now = options.now ?? (() => Date.now());
  const randomId = options.randomId ?? (() => randomBytes(12).toString('hex'));
  const log = options.log ?? (() => undefined);
  const index = new Map<string, BlobEntry>();
  /** Staging files of running puts; the sweep leaves them. */
  const owned = new Set<string>();
  const running = new Set<Promise<unknown>>();
  const background = new Set<Promise<unknown>>();
  /** Renames and unlinks of one id, in order. */
  const idChains = new Map<string, Promise<unknown>>();
  /** @req FR-MSG-028 AC-4: puts of an id still settling it; a removal never picks such an id. */
  const settling = new Map<string, number>();
  let root = path.resolve(options.root);
  let state: BlobStoreState = options.state ?? 'open';
  let paused = false;
  let stopSweep: (() => void) | null = null;

  const onIdChain = <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const next = (idChains.get(id) ?? Promise.resolve()).then(work, work);
    const tail = next.catch(() => undefined);
    idChains.set(id, tail);
    void tail.then(() => { if (idChains.get(id) === tail) idChains.delete(id); });
    return next;
  };
  const track = (work: Promise<unknown>) => {
    background.add(work);
    void work.finally(() => background.delete(work));
  };
  /** @req FR-MSG-028 AC-9 FR-MSG-029 AC-3: stored files go only when the room index is ready and no move runs. */
  const mayRemoveStored = () => !paused && state === 'open' && references.ready();

  /** @req FR-MSG-029 AC-4: the entries leave the index here, synchronously; the unlinks follow on each id's chain. */
  const removeEntries = async (ids: string[]): Promise<string[]> => {
    for (const id of ids) index.delete(id);
    if (ids.length === 0) return ids;
    const base = root;
    await Promise.allSettled(ids.map((id) => onIdChain(id, () => fs.unlink(blobPath(base, id)))));
    options.onRemoved?.(ids);
    return ids;
  };

  /** @req FR-MSG-028 AC-6: only regular files at <4 hex>/<64 hex>, the folder being the name's first 4 characters. */
  const rebuild = async () => {
    for await (const { id, stat } of storedBlobFiles(fs, root)) {
      const known = index.get(id);
      index.set(id, { size: stat.size, storedAt: known?.storedAt ?? stat.mtimeMs, readers: known?.readers ?? 0 });
    }
  };

  // @req FR-MSG-029 AC-1 AC-8: the one sum of the index, for the limit and the settings view.
  const usedBytes = (): number => {
    let total = 0;
    for (const entry of index.values()) total += entry.size;
    return total;
  };

  const sweepStaging = async () => {
    const dir = path.join(root, STAGING_DIR);
    for (const name of await fs.readdir(dir)) {
      const file = path.join(dir, name);
      if (owned.has(file)) continue;
      if ((await fs.lstat(file))?.kind === 'file') await fs.unlink(file);
    }
  };

  const sweep = async (): Promise<string[]> => {
    if (paused || state !== 'open') return [];
    await sweepStaging();
    if (!mayRemoveStored()) return [];
    const cutoff = now() - UNSENT_GRACE_MS;
    const picked = [...index].filter(([id, entry]) => entry.readers === 0 && !settling.has(id) && entry.storedAt < cutoff && !references.isReferenced(id)).map(([id]) => id);
    return removeEntries(picked);
  };

  const enforceLimit = (keep?: string): Promise<string[]> => {
    if (!mayRemoveStored()) return Promise.resolve([]);
    const limit = options.storageLimitBytes();
    let total = usedBytes();
    if (total <= limit) return Promise.resolve([]);
    const youngCutoff = now() - UNSENT_GRACE_MS;
    const candidates = [...index]
      .filter(([id, entry]) => id !== keep && entry.readers === 0 && !settling.has(id) && (entry.storedAt < youngCutoff || references.isReferenced(id)))
      .sort((a, b) => a[1].storedAt - b[1].storedAt);
    const picked: string[] = [];
    for (const [id, entry] of candidates) {
      if (total <= limit) break;
      picked.push(id);
      total -= entry.size;
    }
    return removeEntries(picked);
  };

  /** Streams the source into the staging file's stream while hashing; null when the limit was passed. */
  const stage = async (source: AsyncIterable<Uint8Array>, out: Writable, limitBytes: number) => {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of source) {
      size += chunk.length;
      if (size > limitBytes) return null;
      hash.update(chunk);
      if (!out.write(chunk)) await once(out, 'drain');
    }
    out.end();
    await once(out, 'finish');
    return { id: hash.digest('hex'), size };
  };

  const settle = async (staging: string, base: string, staged: { id: string; size: number }) => {
    settling.set(staged.id, (settling.get(staged.id) ?? 0) + 1);
    try {
      await settleOnChain(staging, base, staged);
    } finally {
      const left = (settling.get(staged.id) ?? 1) - 1;
      if (left > 0) settling.set(staged.id, left);
      else settling.delete(staged.id);
    }
  };

  const settleOnChain = (staging: string, base: string, staged: { id: string; size: number }) => onIdChain(staged.id, async () => {
    if (index.has(staged.id)) {
      await fs.unlink(staging);
    } else {
      const target = blobPath(base, staged.id);
      await fs.mkdir(path.dirname(target));
      await fs.rename(staging, target);
    }
    const known = index.get(staged.id);
    index.set(staged.id, { size: staged.size, storedAt: now(), readers: known?.readers ?? 0 });
  });

  const put = async (source: AsyncIterable<Uint8Array>, { limitBytes, expectId }: { limitBytes: number; expectId?: string }): Promise<BlobPutResult> => {
    if (state === 'moving') return { ok: false, code: 'STORAGE_MOVING' };
    if (state === 'unavailable') return { ok: false, code: 'STORAGE_UNAVAILABLE' };
    const base = root;
    const staging = path.join(base, STAGING_DIR, `${randomId()}.part`);
    owned.add(staging);
    const work = (async (): Promise<BlobPutResult> => {
      await fs.mkdir(path.dirname(staging));
      const out = fs.createWriteStream(staging);
      try {
        const staged = await stage(source, out, limitBytes);
        if (staged === null) {
          out.destroy();
          await fs.unlink(staging);
          return { ok: false, code: 'FILE_TOO_LARGE' };
        }
        // @req IR-MSG-001 AC-5: fetched bytes enter the store only under the id they were asked for.
        if (expectId !== undefined && staged.id !== expectId) {
          await fs.unlink(staging);
          return { ok: false, code: 'FILE_HASH_MISMATCH' };
        }
        await settle(staging, base, staged);
        await enforceLimit(staged.id);
        return { ok: true, id: staged.id, size: staged.size };
      } catch (error) {
        // @req FR-MSG-028 AC-3
        out.destroy();
        throw error;
      }
    })();
    running.add(work);
    try {
      return await work;
    } catch (error) {
      await fs.unlink(staging).catch(() => undefined);
      throw error;
    } finally {
      running.delete(work);
      owned.delete(staging);
    }
  };

  const open = (id: string): BlobOpenResult => {
    const entry = index.get(id);
    if (!entry) return { ok: false, code: 'FILE_REMOVED' };
    index.set(id, { ...entry, readers: entry.readers + 1 });
    const base = root;
    let released = false;
    return {
      ok: true,
      size: entry.size,
      read: (range) => fs.createReadStream(blobPath(base, id), range),
      release: () => {
        if (released) return;
        released = true;
        const current = index.get(id);
        if (current) index.set(id, { ...current, readers: Math.max(0, current.readers - 1) });
      },
    };
  };

  const scheduledSweep = () => {
    track(sweep().catch((error: unknown) => log({ event: 'messenger.files.sweep.failed', message: error instanceof Error ? error.message : String(error) })));
  };

  return {
    async start() {
      if (state === 'unavailable') return;
      await rebuild();
      await sweep();
      stopSweep?.();
      const schedule = options.schedule ?? ((fn, ms) => {
        const timer = setInterval(fn, ms);
        timer.unref?.();
        return () => clearInterval(timer);
      });
      stopSweep = schedule(scheduledSweep, BLOB_SWEEP_INTERVAL_MS);
    },
    stop() {
      stopSweep?.();
      stopSweep = null;
    },
    put,
    open,
    entry: (id) => index.get(id),
    usedBytes,
    sweep,
    enforceLimit,
    async idle() {
      while (background.size > 0) await Promise.allSettled([...background]);
    },
    root: () => root,
    state: () => state,
    pauseRemoval() { paused = true; },
    resumeRemoval() { paused = false; },
    close() { if (state === 'open') state = 'moving'; },
    async settled() {
      while (running.size > 0) await Promise.allSettled([...running]);
    },
    switchRoot(next) { root = path.resolve(next); },
    reopen() { state = 'open'; },
  };
}
