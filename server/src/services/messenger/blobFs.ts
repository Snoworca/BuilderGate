// @req FR-MSG-028 AC-10
// The one way the messenger file store and the directory move reach a disk. The server uses
// createNodeBlobFs(); tests use createMemoryBlobFs() (blobFsMemory.ts), so no test needs a writable disk.
// A missing path is an answer (null, [] or nothing to do), not an exception; any other disk error is thrown.
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import type { Readable, Writable } from 'node:stream';

export type BlobEntryKind = 'file' | 'directory' | 'link' | 'other';

export interface BlobStat {
  kind: BlobEntryKind;
  size: number;
  mtimeMs: number;
}

export interface ByteRange {
  start: number;
  /** Inclusive, as in fs.createReadStream. */
  end?: number;
}

export interface BlobFs {
  /** Creates the directory and its missing parents. */
  mkdir(dir: string): Promise<void>;
  /** A new file (an existing one is replaced); its parent must exist. */
  createWriteStream(file: string): Writable;
  /** @req FR-MSG-038 AC-7: a new file only where nothing is (not even a link); null when something is there. */
  createExclusive(file: string): Promise<Writable | null>;
  createReadStream(file: string, range?: ByteRange): Readable;
  rename(from: string, to: string): Promise<void>;
  /** The entry itself, never what a link points to; null when nothing is there. */
  lstat(target: string): Promise<BlobStat | null>;
  /** Names in the directory, sorted; [] when it does not exist. */
  readdir(dir: string): Promise<string[]>;
  /** Removes a file or a link; nothing to do when it does not exist. */
  unlink(file: string): Promise<void>;
  copyFile(from: string, to: string): Promise<void>;
  /** Bytes free for this user on the volume that holds the directory. */
  freeBytes(dir: string): Promise<number>;
  /** The path with every link resolved; null when it does not exist. */
  realpath(target: string): Promise<string | null>;
  /** A small text file (the store marker); null when it does not exist. */
  readFile(file: string): Promise<string | null>;
  writeFile(file: string, text: string): Promise<void>;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** The fs API reports a missing path only by throwing; the port turns that one case into an answer. */
function orWhenMissing<T>(work: Promise<T>, fallback: T): Promise<T> {
  return work.catch((error: unknown) => {
    if (isMissing(error)) return fallback;
    throw error;
  });
}

function kindOf(stat: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): BlobEntryKind {
  if (stat.isSymbolicLink()) return 'link';
  if (stat.isFile()) return 'file';
  return stat.isDirectory() ? 'directory' : 'other';
}

export function createNodeBlobFs(): BlobFs {
  return {
    mkdir: async (dir) => { await fs.mkdir(dir, { recursive: true }); },
    createWriteStream: (file) => createWriteStream(file),
    createExclusive: async (file) => {
      const handle = await fs.open(file, 'wx').catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') return null;
        throw error;
      });
      return handle === null ? null : handle.createWriteStream();
    },
    createReadStream: (file, range) => createReadStream(file, range ? { start: range.start, ...(range.end === undefined ? {} : { end: range.end }) } : {}),
    rename: (from, to) => fs.rename(from, to),
    lstat: (target) => orWhenMissing(fs.lstat(target).then((stat) => ({ kind: kindOf(stat), size: stat.size, mtimeMs: stat.mtimeMs })), null),
    readdir: (dir) => orWhenMissing(fs.readdir(dir).then((names) => names.sort()), [] as string[]),
    unlink: (file) => fs.rm(file, { force: true }),
    copyFile: (from, to) => fs.copyFile(from, to),
    freeBytes: async (dir) => {
      const stat = await fs.statfs(dir);
      return Number(stat.bavail) * Number(stat.bsize);
    },
    realpath: (target) => orWhenMissing(fs.realpath(target), null),
    readFile: (file) => orWhenMissing(fs.readFile(file, 'utf8'), null),
    writeFile: (file, text) => fs.writeFile(file, text, 'utf8'),
  };
}
