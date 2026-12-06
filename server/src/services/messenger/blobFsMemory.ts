// @req FR-MSG-028 AC-10
// An in-memory BlobFs for tests: directories, files and links in a Map, times from an injected clock, and
// switches to fail an operation or report little free space. Paths are resolved like the server's paths.
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { BlobFs, BlobStat } from './blobFs.js';

type MemoryNode =
  | { kind: 'directory' }
  | { kind: 'file'; data: Buffer; mtimeMs: number }
  | { kind: 'link'; target: string };

export type BlobFsOperation = 'mkdir' | 'write' | 'rename' | 'unlink' | 'copyFile' | 'writeFile' | 'readdir';

export interface MemoryBlobFs extends BlobFs {
  /** Makes a link at `at` that points to `target`. */
  symlink(at: string, target: string): void;
  setFreeBytes(bytes: number): void;
  /** Every later `operation` on a path that `matches` throws EIO, until the returned function is called. */
  failOn(operation: BlobFsOperation, matches: (target: string) => boolean): () => void;
  setMtime(file: string, mtimeMs: number): void;
}

function ioError(operation: string, target: string, code = 'EIO'): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`${code}: ${operation} ${target}`);
  error.code = code;
  return error;
}

export function createMemoryBlobFs(options: { now?: () => number } = {}): MemoryBlobFs {
  const now = options.now ?? (() => Date.now());
  const nodes = new Map<string, MemoryNode>([[path.resolve('/'), { kind: 'directory' }]]);
  const failures = new Set<{ operation: BlobFsOperation; matches: (target: string) => boolean }>();
  let free = Number.MAX_SAFE_INTEGER;
  const norm = (target: string) => path.resolve(target);
  const check = (operation: BlobFsOperation, target: string) => {
    for (const failure of failures) if (failure.operation === operation && failure.matches(target)) throw ioError(operation, target);
  };
  const requireParent = (operation: string, target: string) => {
    if (nodes.get(path.dirname(target))?.kind !== 'directory') throw ioError(operation, target, 'ENOENT');
  };
  /** Follows links in every part of the path; undefined when a part is missing. */
  const resolveLinks = (target: string, depth = 0): string | undefined => {
    if (depth > 20) return undefined;
    const parts = norm(target).split(path.sep).filter(Boolean);
    let current = path.resolve('/');
    for (const part of parts) {
      const next = path.join(current, part);
      const node = nodes.get(next);
      if (node === undefined) return undefined;
      current = node.kind === 'link' ? resolveLinks(node.target, depth + 1) ?? '' : next;
      if (current === '') return undefined;
    }
    return current;
  };
  const fileAt = (target: string) => {
    const resolved = resolveLinks(target);
    const node = resolved === undefined ? undefined : nodes.get(resolved);
    return node?.kind === 'file' ? node : undefined;
  };
  const children = (dir: string) => [...nodes.keys()].filter((key) => key !== dir && path.dirname(key) === dir);

  const memory: MemoryBlobFs = {
    async mkdir(dir) {
      const target = norm(dir);
      check('mkdir', target);
      const missing: string[] = [];
      for (let current = target; !nodes.has(current); current = path.dirname(current)) missing.unshift(current);
      const existing = nodes.get(missing.length > 0 ? path.dirname(missing[0]!) : target);
      if (existing?.kind !== 'directory') throw ioError('mkdir', target, 'ENOTDIR');
      for (const entry of missing) nodes.set(entry, { kind: 'directory' });
    },
    createWriteStream(file) {
      const target = norm(file);
      const node: MemoryNode = { kind: 'file', data: Buffer.alloc(0), mtimeMs: now() };
      let opened: NodeJS.ErrnoException | null = null;
      try {
        check('write', target);
        requireParent('write', target);
        nodes.set(target, node);
      } catch (error) {
        opened = error as NodeJS.ErrnoException;
      }
      return new Writable({
        write(chunk: Buffer, _encoding, done) {
          if (opened) return done(opened);
          node.data = Buffer.concat([node.data, chunk]);
          node.mtimeMs = now();
          done();
        },
        final(done) { done(opened); },
      });
    },
    async createExclusive(file) {
      return nodes.has(norm(file)) ? null : memory.createWriteStream(file);
    },
    createReadStream(file, range) {
      const node = fileAt(file);
      if (!node) return new Readable({ read() { this.destroy(ioError('read', file, 'ENOENT')); } });
      const end = range?.end === undefined ? node.data.length : range.end + 1;
      return Readable.from([node.data.subarray(range?.start ?? 0, end)]);
    },
    async rename(from, to) {
      const source = norm(from);
      const target = norm(to);
      check('rename', source);
      const node = nodes.get(source);
      if (!node) throw ioError('rename', source, 'ENOENT');
      requireParent('rename', target);
      const moved = [source, ...[...nodes.keys()].filter((key) => key.startsWith(source + path.sep))];
      for (const key of moved) {
        const value = nodes.get(key)!;
        nodes.delete(key);
        nodes.set(target + key.slice(source.length), value);
      }
    },
    async lstat(target): Promise<BlobStat | null> {
      const node = nodes.get(norm(target));
      if (!node) return null;
      if (node.kind === 'file') return { kind: 'file', size: node.data.length, mtimeMs: node.mtimeMs };
      return { kind: node.kind, size: 0, mtimeMs: 0 };
    },
    async readdir(dir) {
      const target = norm(dir);
      check('readdir', target);
      if (nodes.get(target)?.kind !== 'directory') return [];
      return children(target).map((key) => path.basename(key)).sort();
    },
    async unlink(file) {
      const target = norm(file);
      check('unlink', target);
      const node = nodes.get(target);
      if (node?.kind === 'directory') throw ioError('unlink', target, 'EISDIR');
      nodes.delete(target);
    },
    async copyFile(from, to) {
      const target = norm(to);
      check('copyFile', norm(from));
      check('copyFile', target);
      const node = fileAt(from);
      if (!node) throw ioError('copyFile', from, 'ENOENT');
      requireParent('copyFile', target);
      nodes.set(target, { kind: 'file', data: Buffer.from(node.data), mtimeMs: now() });
    },
    freeBytes: async () => free,
    realpath: async (target) => resolveLinks(target) ?? null,
    readFile: async (file) => fileAt(file)?.data.toString('utf8') ?? null,
    async writeFile(file, text) {
      const target = norm(file);
      check('writeFile', target);
      requireParent('writeFile', target);
      nodes.set(target, { kind: 'file', data: Buffer.from(text, 'utf8'), mtimeMs: now() });
    },
    symlink(at, target) {
      const where = norm(at);
      requireParent('symlink', where);
      nodes.set(where, { kind: 'link', target: norm(target) });
    },
    setFreeBytes(bytes) { free = bytes; },
    failOn(operation, matches) {
      const failure = { operation, matches };
      failures.add(failure);
      return () => { failures.delete(failure); };
    },
    setMtime(file, mtimeMs) {
      const node = nodes.get(norm(file));
      if (node?.kind === 'file') node.mtimeMs = mtimeMs;
    },
  };
  return memory;
}
