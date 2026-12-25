// FR-TGS-006: the files the user sends to a session. What Telegram names is kept with the text; the bytes are fetched only
// when the text may be typed, into the downloads folder of that session, by the rules of room files.
import type { BlobFs } from '../messenger/blobFs.js';
import { sniffImageType } from '../messenger/attachments.js';
import { downloadDirectory, downloadName, saveAgentFile, type AgentFileHost } from '../messenger/agentFiles.js';
import type { TelegramHeard, TelegramHeardFile } from '../decision/telegram/telegramSideChat.js';

export const MB = 1024 * 1024;
/** Telegram gives a bot no larger file. */
export const RECEIVED_FILE_MAX = 20 * MB;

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

export interface TelegramSessionFiles {
  /** Saves under a free name in the downloads folder of the session; null when it could not, and then no part of it stays. */
  save(sessionKey: string, name: string, read: () => AsyncIterable<Uint8Array>): Promise<{ path: string; size: number } | null>;
  remove(path: string): Promise<void>;
}

// @req FR-TGS-006 AC-2 AC-4
export function createTelegramSessionFiles(deps: { fs: BlobFs; host: AgentFileHost }): TelegramSessionFiles {
  return {
    async save(sessionKey, name, read) {
      const folder = await deps.host.folderOf(sessionKey);
      if (folder === null) return null;
      const target = await downloadDirectory(deps, { folder });
      if (!target.ok) return null;
      const saved = await saveAgentFile(deps, { dir: target.dir, name: downloadName(name), read });
      return saved.ok ? { path: saved.path, size: saved.size } : null;
    },
    remove: (path) => deps.fs.unlink(path),
  };
}
