// @req FR-MSG-037 AC-2 AC-3 FR-MSG-038 AC-4 AC-5 AC-6 AC-7
// Files for agents (contract §8): the files an agent sends from its session folder, and the folder and name a room file is
// saved under. The session folder comes from a host port that index.ts binds to FileService; bytes go through the BlobFs port,
// so tests run on the memory disk. A refusal is an answer ({ok: false, code}), never an exception.
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BlobFs } from './blobFs.js';
import { cleanDisplayName } from './attachments.js';
import { validateUploadRelativePath } from '../upload/uploadTemp.js';

export type AgentFileFail = { ok: false; code: string; [key: string]: unknown };

/** @req FR-MSG-037 AC-2 FR-MSG-038 AC-4: what the room service needs of a session's folder. */
export interface AgentFileHost {
  /** The session's working folder as a real path; null when no live session has this key. */
  folderOf(sessionKey: string): Promise<string | null>;
  /** A path by the FileService rules resolveDownload uses: its real path, or why not. */
  resolveFile(sessionKey: string, filePath: string): Promise<{ ok: true; path: string } | AgentFileFail>;
}

/** The default folder under the session folder. */
export const DOWNLOADS_DIR = 'downloads';
/** How many numbered names a save tries before it gives up. */
const NAME_TRIES = 1_000;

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
 * @req FR-MSG-038 AC-7: a received name made safe to create: cleaned like a display name, no ':' and no trailing dot or space,
 * and a name the reserved-name rule of uploadTemp.ts refuses (a Windows device, an upload temp name) gets a leading '_'.
 */
export function downloadName(raw: string): string {
  const cleaned = cleanDisplayName(raw).replace(/:/gu, '_').replace(/[. ]+$/u, '');
  if (cleaned === '') return 'file';
  return validateUploadRelativePath(cleaned) === null ? `_${cleaned}` : cleaned;
}

function escapes(dir: string): boolean {
  return path.isAbsolute(dir) || /^[a-zA-Z]:/u.test(dir) || dir.startsWith('\\') || dir.split(/[\\/]/u).includes('..');
}

/**
 * @req FR-MSG-038 AC-4 AC-5 AC-6: the folder a save writes into, made when missing. The root is agentDownloadDir when set, else the
 * session folder; with no dir the folder is agentDownloadDir or <session folder>/downloads. A dir is relative and stays inside the
 * root: every part that exists is followed and checked before anything is made, so nothing is made through a link that leaves it.
 */
export async function downloadDirectory(
  deps: { fs: Pick<BlobFs, 'mkdir' | 'lstat' | 'realpath'> },
  input: { folder: string; agentDownloadDir?: string; dir?: unknown },
): Promise<{ ok: true; dir: string } | AgentFileFail> {
  const { fs } = deps;
  const root = input.agentDownloadDir ?? input.folder;
  let segments: string[];
  if (input.dir === undefined || input.dir === '') {
    segments = input.agentDownloadDir === undefined ? [DOWNLOADS_DIR] : [];
  } else {
    if (typeof input.dir !== 'string') return refuse('VALIDATION_ERROR', { fieldErrors: { dir: 'a relative folder' } });
    if (escapes(input.dir)) return refuse('OUTSIDE_SESSION_FOLDER', { dir: input.dir });
    const parsed = validateUploadRelativePath(input.dir);
    if (parsed === null) return refuse('VALIDATION_ERROR', { fieldErrors: { dir: 'a relative folder of valid names' } });
    segments = parsed;
  }
  if (await fs.realpath(root) === null) await fs.mkdir(root);
  const realRoot = (await fs.realpath(root)) ?? root;
  let current = realRoot;
  for (const [index, segment] of segments.entries()) {
    const next = path.join(current, segment);
    const stat = await fs.lstat(next);
    if (stat === null) {
      current = path.join(current, ...segments.slice(index));
      await fs.mkdir(current);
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
  return { ok: true, dir: current };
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
    const out = await deps.fs.createExclusive(target);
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
