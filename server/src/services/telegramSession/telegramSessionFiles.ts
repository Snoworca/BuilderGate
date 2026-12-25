// FR-TGS-006, FR-TGS-007: the files the user sends to a session, and those a session sends to the user. What Telegram names
// is kept with the text; the bytes are fetched only when the text may be typed, into the downloads folder of that session, by
// the rules of room files. A file goes out only when its type is on the list, and what goes out is what was checked.
import fs, { constants, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { BlobFs } from '../messenger/blobFs.js';
import { sniffImageType } from '../messenger/attachments.js';
import { agentReadableFile, downloadDirectory, downloadName, pathForSession, saveAgentFile, type AgentFileHost } from '../messenger/agentFiles.js';
import type { TelegramHeard, TelegramHeardFile } from '../decision/telegram/telegramSideChat.js';

export const MB = 1024 * 1024;
/** Telegram gives a bot no larger file. */
export const RECEIVED_FILE_MAX = 20 * MB;

/** Telegram takes no larger file from a bot, and no larger photo. */
const SENT_FILE_MAX = 50 * MB;
const PHOTO_MAX = 10 * MB;

export type FileRefusal = 'TOO_LARGE' | 'NOT_DOWNLOADED' | 'NOT_SAVED';

export interface SessionFile {
  fileId: string;
  kind: 'photo' | 'file';
  /** Without its ending for a photo, which has no name of its own; the bytes tell the ending. */
  name: string;
  /** Null when Telegram did not say it. */
  size: number | null;
  /** Where it was saved for the session of its text. */
  path: string | null;
  /** The same as its session names it. */
  shown?: string;
  refused: FileRefusal | null;
}

/** So a photo or a recording without a name gets one that says when it was sent. */
function nameOfTime(at: number): string {
  const time = new Date(at);
  const two = (value: number) => String(value).padStart(2, '0');
  return `telegram-${time.getFullYear()}${two(time.getMonth() + 1)}${two(time.getDate())}-${two(time.getHours())}${two(time.getMinutes())}${two(time.getSeconds())}`;
}

const areaOf = ({ width = 0, height = 0 }: TelegramHeardFile): number => width * height;

// @req FR-TGS-006 AC-1 AC-5
/** The file of a message; undefined for one that holds none, as a voice message or a sticker. */
export function heardFile({ photo, document, video, audio }: TelegramHeard, sentAt: number): SessionFile | undefined {
  const largest = photo?.reduce((best, size) => (areaOf(size) > areaOf(best) ? size : best), photo[0]);
  const file = largest ?? document ?? video ?? audio;
  if (typeof file?.file_id !== 'string') return undefined;
  const ending = largest || document ? '' : video ? '.mp4' : '.mp3';
  return { fileId: file.file_id, kind: largest ? 'photo' : 'file', name: file.file_name || nameOfTime(sentAt) + ending, size: file.file_size ?? null, path: null, refused: null };
}

const PHOTO_ENDINGS: Readonly<Record<string, string>> = { 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };
/** Telegram makes a JPEG of a photo, so that is what it is when the bytes do not say. */
export const photoEnding = (first: Uint8Array): string => PHOTO_ENDINGS[sniffImageType(first).mime] ?? '.jpg';

/** The types that go out. A photo is shown in the chat; text is searched for a private key. */
const SENT_TYPES: Readonly<Record<string, { type: string; is?: 'photo' | 'text' }>> = {
  '.html': { type: 'text/html', is: 'text' },
  '.htm': { type: 'text/html', is: 'text' },
  '.pdf': { type: 'application/pdf' },
  '.png': { type: 'image/png', is: 'photo' },
  '.jpg': { type: 'image/jpeg', is: 'photo' },
  '.jpeg': { type: 'image/jpeg', is: 'photo' },
  '.webp': { type: 'image/webp', is: 'photo' },
  '.gif': { type: 'image/gif' },
  '.svg': { type: 'image/svg+xml', is: 'text' },
  '.md': { type: 'text/markdown', is: 'text' },
  '.txt': { type: 'text/plain', is: 'text' },
  '.csv': { type: 'text/csv', is: 'text' },
  '.docx': { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  '.xlsx': { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  '.pptx': { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
};
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|PuTTY-User-Key-File-/;
/** Without the zeros of UTF-16, so a key is found in that too. */
const holdsPrivateKey = (bytes: Buffer): boolean => PRIVATE_KEY.test(bytes.toString('latin1').replaceAll('\0', ''));

export type SentFileRefusal = 'TYPE' | 'OUTSIDE' | 'TOO_LARGE' | 'PRIVATE_KEY' | 'NOT_FOUND' | 'EMPTY' | 'UNREADABLE';

export interface SentFile {
  name: string;
  type: string;
  size: number;
  /** Telegram may show it as a photo. */
  photo: boolean;
  /** The bytes of the file that was checked, also when another one has its name by now. */
  read(): Promise<Uint8Array>;
  close(): Promise<void>;
}

const WHY_NOT_READABLE: Readonly<Record<string, SentFileRefusal>> = {
  OUTSIDE_SESSION_FOLDER: 'OUTSIDE', PATH_BLOCKED: 'OUTSIDE', PATH_NOT_FOUND: 'NOT_FOUND', NOT_A_FILE: 'NOT_FOUND',
};

/** The start of the file up to size; less when it was cut short meanwhile. */
async function readUpTo(handle: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let at = 0;
  for (let read = -1; read !== 0 && at < size; at += read) read = (await handle.read(bytes, at, size - at, at)).bytesRead;
  return bytes.subarray(0, at);
}

/** shown: the path as the shell of its session names it. */
export interface SavedFile { path: string; shown: string; size: number }

export interface TelegramSessionFiles {
  /** A file of the session folder that may be sent, by a path the agent gave; the caller closes it. */
  open(sessionKey: string, given: string): Promise<{ ok: true; file: SentFile } | { ok: false; reason: SentFileRefusal }>;
  /** Saves under a free name in the downloads folder of the session; null when it could not, and then no part of it stays. */
  save(sessionKey: string, name: string, read: () => AsyncIterable<Uint8Array>): Promise<SavedFile | null>;
  remove(path: string): Promise<void>;
}

type Opened = Awaited<ReturnType<TelegramSessionFiles['open']>>;
const refuse = (reason: SentFileRefusal): Opened => ({ ok: false, reason });

// @req FR-TGS-007 AC-3
async function openSentFile(deps: { fs: BlobFs; host: AgentFileHost }, sessionKey: string, given: string): Promise<Opened> {
  const found = await agentReadableFile(deps, sessionKey, given);
  if (!found.ok) return refuse(WHY_NOT_READABLE[found.code] ?? 'UNREADABLE');
  // The real path, so a link cannot give a file another type.
  const kind = SENT_TYPES[path.extname(found.path).toLowerCase()];
  if (!kind) return refuse('TYPE');
  const handle = await fs.open(found.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const checked = await checkOpened().catch(async (error: unknown) => {
    await handle.close();
    throw error;
  });
  if (!checked.ok) await handle.close();
  return checked;

  async function checkOpened(): Promise<Opened> {
    const opened = await handle.stat({ bigint: true });
    // The path may have been turned elsewhere between the check and the opening, so it is checked once more.
    const again = await agentReadableFile(deps, sessionKey, given);
    const there = await fs.lstat(found.path as string, { bigint: true });
    if (!again.ok || again.path !== found.path || there.ino !== opened.ino || there.dev !== opened.dev || !opened.isFile()) return refuse('UNREADABLE');
    const size = Number(opened.size);
    if (size > SENT_FILE_MAX) return refuse('TOO_LARGE');
    if (size === 0) return refuse('EMPTY');
    // Text is kept, so what is sent is what was searched.
    const text = kind.is === 'text' ? await readUpTo(handle, size) : null;
    if (text && holdsPrivateKey(text)) return refuse('PRIVATE_KEY');
    return {
      ok: true,
      file: { name: path.basename(found.path as string), type: kind.type, size, photo: kind.is === 'photo' && size <= PHOTO_MAX, read: async () => text ?? readUpTo(handle, size), close: () => handle.close() },
    };
  }
}

// @req FR-TGS-006 AC-2 AC-4
export function createTelegramSessionFiles(deps: { fs: BlobFs; host: AgentFileHost }): TelegramSessionFiles {
  return {
    open: (sessionKey, given) => openSentFile(deps, sessionKey, given).catch(() => refuse('UNREADABLE')),
    async save(sessionKey, name, read) {
      const folder = await deps.host.folderOf(sessionKey);
      if (folder === null) return null;
      const target = await downloadDirectory(deps, { folder });
      if (!target.ok) return null;
      const saved = await saveAgentFile(deps, { dir: target.dir, name: downloadName(name), read });
      return saved.ok ? { path: saved.path, shown: pathForSession(deps.host, sessionKey, folder, saved.path), size: saved.size } : null;
    },
    remove: (path) => deps.fs.unlink(path),
  };
}
