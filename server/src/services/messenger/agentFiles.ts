// @req FR-MSG-037 AC-2 AC-3 FR-MSG-038 AC-4 AC-5 AC-6 AC-7
// Files for agents (contract §8): the files an agent sends from its session folder, and the folder and name a room file is
// saved under. The session folder comes from a host port that index.ts binds to FileService; bytes go through the BlobFs port,
// so tests run on the memory disk. A refusal is an answer ({ok: false, code}), never an exception.
import path from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BlobFs } from './blobFs.js';
import { cleanDisplayName } from './attachments.js';
import { validateUploadRelativePath } from '../upload/uploadTemp.js';
import { isPathBlocked } from '../../utils/pathValidator.js';
import { AppError, ErrorCode } from '../../utils/errors.js';
import { pathInWsl } from '../../utils/wslPaths.js';

export type AgentFileFail = { ok: false; code: string; [key: string]: unknown };

/** @req FR-MSG-037 AC-2 FR-MSG-038 AC-4: what the room service needs of a session's folder. */
export interface AgentFileHost {
  /** The session's working folder as a real path; null when no live session has this key. */
  folderOf(sessionKey: string): Promise<string | null>;
  /** A path by the FileService rules resolveDownload uses: its real path, or why not. */
  resolveFile(sessionKey: string, filePath: string): Promise<{ ok: true; path: string } | AgentFileFail>;
  /** @req FR-MSG-038 AC-5: true when a save folder (an absolute path) is on the FileService block list (blockedPaths). */
  isBlockedFolder(folder: string): boolean;
  /** @req FR-MSG-038 AC-1: the session runs in WSL while this server runs on Windows. */
  inWsl(sessionKey: string): boolean;
}

/**
 * @req FR-MSG-037 AC-2 FR-MSG-038 AC-4: the host port over FileService, as index.ts binds it. A FileService refusal (AppError) is
 * the answer's code, except that a path leaving the folder (PATH_TRAVERSAL) is OUTSIDE_SESSION_FOLDER as contract §8 names it;
 * any other error is unexpected and propagates.
 */
export function fileServiceAgentHost(deps: {
  sessionIdOf: (sessionKey: string) => string | undefined;
  realCwd: (sessionId: string) => Promise<string>;
  resolveDownload: (sessionId: string, filePath: string) => Promise<{ path: string }>;
  blockedPaths: () => readonly string[];
  inWsl: (sessionId: string) => boolean;
}): AgentFileHost {
  return {
    folderOf: async (sessionKey) => {
      const sessionId = deps.sessionIdOf(sessionKey);
      if (!sessionId) return null;
      const folder = await answered(() => deps.realCwd(sessionId));
      return folder.ok ? folder.value : null;
    },
    resolveFile: async (sessionKey, filePath) => {
      const sessionId = deps.sessionIdOf(sessionKey);
      if (!sessionId) return refuse('SESSION_NOT_FOUND');
      const found = await answered(() => deps.resolveDownload(sessionId, filePath));
      if (found.ok) return { ok: true, path: found.value.path };
      return found.code === ErrorCode.PATH_TRAVERSAL ? refuse('OUTSIDE_SESSION_FOLDER') : found;
    },
    isBlockedFolder: (folder) => isPathBlocked(folder, deps.blockedPaths()),
    inWsl: (sessionKey) => {
      const sessionId = deps.sessionIdOf(sessionKey);
      return sessionId !== undefined && deps.inWsl(sessionId);
    },
  };
}

/** @req FR-MSG-038 AC-1 FR-TGS-006 AC-2: where a file was saved, as the shell of the session names it. */
export function pathForSession(host: Pick<AgentFileHost, 'inWsl'>, sessionKey: string, folder: string, savedPath: string): string {
  return host.inWsl(sessionKey) ? pathInWsl(savedPath, folder) : savedPath;
}

/** FileService answers a refusal by throwing an AppError; here it becomes {ok: false, code}. */
async function answered<T>(work: () => Promise<T>): Promise<{ ok: true; value: T } | AgentFileFail> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return refuse(String(error.code));
  }
}

/** The default folder under the session folder. */
export const DOWNLOADS_DIR = 'downloads';
/** How many numbered names a save tries before it gives up. */
const NAME_TRIES = 1_000;
/** File systems allow 255 bytes in a name; a saved name keeps room for a leading '_' and " (1000)". */
const NAME_BYTES_MAX = 240;
const EXTENSION_BYTES_MAX = 32;

function refuse(code: string, extra: Record<string, unknown> = {}): AgentFileFail {
  return { ok: false, code, ...extra };
}

/** True when child is root or lies under it. */
function within(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * @req FR-MSG-037 AC-2 AC-3: a regular file inside the calling session's folder, by its real path, with its base name for the
 * message. A path outside the folder, by .. or through a link, is OUTSIDE_SESSION_FOLDER.
 */
export async function agentReadableFile(
  deps: { fs: Pick<BlobFs, 'lstat' | 'realpath'>; host: AgentFileHost },
  sessionKey: string,
  filePath: unknown,
): Promise<{ ok: true; path: string; name: string; size: number } | AgentFileFail> {
  if (typeof filePath !== 'string' || filePath.trim() === '') return refuse('VALIDATION_ERROR', { fieldErrors: { files: 'paths in your session folder' } });
  const folder = await deps.host.folderOf(sessionKey);
  if (folder === null) return refuse('SESSION_NOT_FOUND');
  const resolved = await deps.host.resolveFile(sessionKey, filePath);
  if (!resolved.ok) return { ...resolved, path: filePath };
  const real = await deps.fs.realpath(resolved.path);
  if (real === null) return refuse('PATH_NOT_FOUND', { path: filePath });
  if (!within(folder, real)) return refuse('OUTSIDE_SESSION_FOLDER', { path: filePath });
  const stat = await deps.fs.lstat(real);
  if (stat?.kind !== 'file') return refuse('NOT_A_FILE', { path: filePath });
  return { ok: true, path: real, name: cleanDisplayName(path.basename(resolved.path)), size: stat.size };
}

/**
 * @req FR-MSG-038 AC-1 AC-7: a received name made safe to create: cleaned like a display name, none of the characters Windows refuses
 * (< > : " | ? *) and no trailing dot or space,
 * and a name the reserved-name rule of uploadTemp.ts refuses (a Windows device, an upload temp name) gets a leading '_'.
 */
export function downloadName(raw: string): string {
  const cleaned = withinNameBytes(cleanDisplayName(raw).replace(/[<>:"|?*]/gu, '_')).replace(/[. ]+$/u, '');
  if (cleaned === '') return 'file';
  return validateUploadRelativePath(cleaned) === null ? `_${cleaned}` : cleaned;
}

/** @req FR-MSG-038 AC-7: a name over NAME_BYTES_MAX keeps its extension (itself cut to EXTENSION_BYTES_MAX) and cuts its stem. */
function withinNameBytes(name: string): string {
  if (Buffer.byteLength(name) <= NAME_BYTES_MAX) return name;
  const extension = path.extname(name);
  const kept = leadingBytes(extension, EXTENSION_BYTES_MAX);
  return leadingBytes(name.slice(0, name.length - extension.length), NAME_BYTES_MAX - Buffer.byteLength(kept)) + kept;
}

/** The longest start of text within budget UTF-8 bytes, cut between characters. */
function leadingBytes(text: string, budget: number): string {
  let kept = '';
  let used = 0;
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > budget) break;
    kept += char;
  }
  return kept;
}

function escapes(dir: string): boolean {
  return path.isAbsolute(dir) || /^[a-zA-Z]:/u.test(dir) || dir.startsWith('\\') || dir.split(/[\\/]/u).includes('..');
}

/**
 * @req FR-MSG-038 AC-4 AC-5 AC-6: the folder a save writes into, made when missing. The root is agentDownloadDir when set, else the
 * session folder; with no dir the folder is agentDownloadDir or <session folder>/downloads. A dir is relative and stays inside the
 * root: every part that exists is followed and checked before anything is made, so nothing is made through a link that leaves it.
 * A folder on the FileService block list, by its name or its real path, is PATH_BLOCKED and is not made.
 */
export async function downloadDirectory(
  deps: { fs: Pick<BlobFs, 'mkdir' | 'lstat' | 'realpath'>; host: Pick<AgentFileHost, 'isBlockedFolder'> },
  input: { folder: string; agentDownloadDir?: string; dir?: unknown },
): Promise<{ ok: true; dir: string } | AgentFileFail> {
  const { fs, host } = deps;
  const blocked = () => refuse('PATH_BLOCKED', { dir: input.dir ?? DOWNLOADS_DIR });
  const root = input.agentDownloadDir ?? input.folder;
  let segments: string[];
  if (input.dir === undefined || input.dir === '') {
    segments = input.agentDownloadDir === undefined ? [DOWNLOADS_DIR] : [];
  } else {
    if (typeof input.dir !== 'string') return refuse('VALIDATION_ERROR', { fieldErrors: { dir: 'a relative folder' } });
    if (escapes(input.dir)) return refuse('OUTSIDE_SESSION_FOLDER', { dir: input.dir });
    const named = input.dir.split(/[\\/]/u).filter((segment) => segment !== '' && segment !== '.');
    const parsed = named.length === 0 ? [] : validateUploadRelativePath(named.join('/'));
    if (parsed === null) return refuse('VALIDATION_ERROR', { fieldErrors: { dir: 'a relative folder of valid names' } });
    segments = parsed;
  }
  if (host.isBlockedFolder(path.join(root, ...segments))) return blocked();
  if (await fs.realpath(root) === null) {
    const refused = await madeFolder(fs, root);
    if (refused) return refused;
  }
  const realRoot = (await fs.realpath(root)) ?? root;
  let current = realRoot;
  for (const [index, segment] of segments.entries()) {
    const next = path.join(current, segment);
    const stat = await fs.lstat(next);
    if (stat === null) {
      current = path.join(current, ...segments.slice(index));
      if (host.isBlockedFolder(current)) return blocked();
      const refused = await madeFolder(fs, current);
      if (refused) return refused;
      break;
    }
    if (stat.kind === 'link') {
      const target = await fs.realpath(next);
      if (target === null || !within(realRoot, target)) return refuse('OUTSIDE_SESSION_FOLDER', { dir: input.dir ?? DOWNLOADS_DIR });
      current = target;
    } else if (stat.kind === 'directory') {
      current = next;
    } else {
      return refuse('NOT_A_DIRECTORY', { dir: input.dir ?? DOWNLOADS_DIR });
    }
  }
  if ((await fs.lstat(current))?.kind !== 'directory') return refuse('NOT_A_DIRECTORY', { dir: input.dir ?? DOWNLOADS_DIR });
  if (host.isBlockedFolder(current)) return blocked();
  return { ok: true, dir: current };
}

/** @req FR-MSG-038 AC-4 AC-6: mkdir as an answer: null when made, NOT_A_DIRECTORY when a file is in the way, else SAVE_FAILED. */
async function madeFolder(fs: Pick<BlobFs, 'mkdir'>, dir: string): Promise<AgentFileFail | null> {
  return fs.mkdir(dir).then(() => null, (error: unknown) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return refuse(code === 'ENOTDIR' || code === 'EEXIST' ? 'NOT_A_DIRECTORY' : 'SAVE_FAILED', { dir });
  });
}

/** A refusal of the disk (an errno code such as EACCES); anything else is a bug and is not answered as one. */
function hasErrnoCode(error: unknown): error is NodeJS.ErrnoException {
  return typeof (error as NodeJS.ErrnoException | null)?.code === 'string';
}

/** "plan.txt" → "plan (n).txt"; a name without an extension gets " (n)" at the end. */
function numbered(name: string, n: number): string {
  if (n === 1) return name;
  const ext = path.extname(name);
  return `${name.slice(0, name.length - ext.length)} (${n})${ext}`;
}

/**
 * @req FR-MSG-038 AC-7: streams the bytes into a new file of dir. An existing file is never replaced: the name, then name (2).ext,
 * name (3).ext and so on, each taken by exclusive create. A copy that breaks removes its half file.
 */
export async function saveAgentFile(
  deps: { fs: Pick<BlobFs, 'createExclusive' | 'unlink'> },
  input: { dir: string; name: string; read: () => AsyncIterable<Uint8Array> },
): Promise<{ ok: true; path: string; size: number } | AgentFileFail> {
  for (let n = 1; n <= NAME_TRIES; n += 1) {
    const target = path.join(input.dir, numbered(input.name, n));
    let out: Writable | null;
    try {
      out = await deps.fs.createExclusive(target);
    } catch (error) {
      if (!hasErrnoCode(error)) throw error;
      return refuse('SAVE_FAILED');
    }
    if (out === null) continue;
    let size = 0;
    const counted = async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of input.read()) {
        size += chunk.length;
        yield chunk;
      }
    };
    const copied = await pipeline(Readable.from(counted()), out).then(() => true, () => false);
    if (copied) return { ok: true, path: target, size };
    await deps.fs.unlink(target);
    return refuse('SAVE_FAILED');
  }
  return refuse('NAME_TAKEN');
}
