/**
 * SEC-BGSTAB-012: the one place that writes a file holding a secret, and the one that narrows an
 * older file's mode. The mode is set when the temp file is created, so no reader ever finds the
 * secret in a wider file.
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { RENAME_RETRY_WAITS_MS, TRANSIENT_RENAME_CODES } from './atomicStoreWrite.js';

const OWNER_ONLY_MODE = 0o600;

/** A link stays a link: the file it names is the one replaced. */
function realDestination(file: string): string {
  return fs.existsSync(file) ? fs.realpathSync(file) : file;
}

export function waitSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetrySync(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!TRANSIENT_RENAME_CODES.has(code) || attempt >= RENAME_RETRY_WAITS_MS.length) throw error;
      waitSync(RENAME_RETRY_WAITS_MS[attempt]);
    }
  }
}

/**
 * For a file that is a mount point of its own (a config bind-mounted alone into a container), which
 * nothing can be renamed onto. Not atomic: a write cut short here can leave a damaged file. If the
 * process is killed in it, the whole new content is still in the temp file beside it.
 */
function writeInPlaceSync(file: string, data: string | Buffer): void {
  restrictToOwnerSync(file);
  const fd = fs.openSync(file, 'r+');
  try {
    fs.writeFileSync(fd, data);
    fs.ftruncateSync(fd, Buffer.byteLength(data));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replaces `path` with `data`, readable by the owner only. A failure leaves the previous file as it
 * was, except in writeInPlaceSync.
 * @req SEC-BGSTAB-012 AC-1 AC-4
 */
export function writeOwnerOnlyFileSync(path: string, data: string | Buffer, platform: NodeJS.Platform = process.platform): void {
  const destination = realDestination(path);
  const temp = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, 'wx', OWNER_ONLY_MODE);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      renameWithRetrySync(temp, destination);
    } catch (error) {
      // On Windows EBUSY means a program holds the file, and the previous file must stay.
      if (platform === 'win32' || (error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
      writeInPlaceSync(destination, data);
      fs.rmSync(temp, { force: true });
    }
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

export interface RestrictToOwnerIo {
  platform: NodeJS.Platform;
  statSync(path: string): { mode: number };
  chmodSync(path: string, mode: number): void;
}

/**
 * Narrows an existing file to 0600 on POSIX. A file that is not there is left alone, and a refusal
 * is a warning: the server still starts.
 * @req SEC-BGSTAB-012 AC-2 AC-3
 */
export function restrictToOwnerSync(
  path: string,
  io: RestrictToOwnerIo = { platform: process.platform, statSync: fs.statSync, chmodSync: fs.chmodSync },
): void {
  if (io.platform === 'win32') return;
  try {
    if ((io.statSync(path).mode & 0o077) === 0) return;
    io.chmodSync(path, OWNER_ONLY_MODE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    console.warn(`[OwnerOnlyFile] Could not limit ${path} to its owner (${code ?? 'no errno'}). Other accounts on this machine may be able to read it.`);
  }
}
