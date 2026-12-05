// What a file card and a photo grid show, as plain data.
// @req FR-MSG-033 AC-10
// @req FR-MSG-033 AC-11
// @req FR-MSG-035 AC-9
// @req FR-MSG-035 AC-10
// @req FR-MSG-031 AC-8
import type { MessageKey } from '../../i18n/i18n.ts';
import { messengerErrorKey } from './messengerErrors.ts';
import type { RoomAttachment, RoomMessageFailure } from './messengerTypes.ts';

export type CardState = 'uploading' | 'available' | 'not-here' | 'removed' | 'unavailable';

const CARD_STATES = { here: 'available', 'not-here': 'not-here', removed: 'removed', unavailable: 'unavailable' } as const;

/** What a file card and a photo say for each state but available. */
export const STATE_KEYS = {
  uploading: 'messenger.attachment.uploading',
  'not-here': 'messenger.attachment.notHere',
  removed: 'messenger.attachment.removed',
  unavailable: 'messenger.attachment.unavailable',
} as const satisfies Record<Exclude<CardState, 'available'>, MessageKey>;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const TYPE_MARK = /\.([A-Za-z0-9]{1,4})$/;
const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;

export function cardState(file: RoomAttachment): CardState {
  return file.state === undefined ? 'uploading' : CARD_STATES[file.state];
}

export function photoSource(thumb: string | undefined): string | null {
  return thumb !== undefined && BASE64.test(thumb) ? `data:image/jpeg;base64,${thumb}` : null;
}

export function splitAttachments(files: readonly RoomAttachment[]): { photos: RoomAttachment[]; files: RoomAttachment[] } {
  const isPhoto = (file: RoomAttachment) => file.kind === 'image' && photoSource(file.thumb) !== null;
  return { photos: files.filter(isPhoto), files: files.filter((file) => !isPhoto(file)) };
}

export function formatFileSize(bytes: number): string {
  if (bytes < KB) return `${bytes} B`;
  if (bytes < MB) return `${Math.round(bytes / KB)} KB`;
  if (bytes < GB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / GB).toFixed(1)} GB`;
}

export function typeMark(name: string): string {
  return TYPE_MARK.exec(name)?.[1]?.toUpperCase() ?? 'FILE';
}

export function failureLine(failed: RoomMessageFailure): { key: MessageKey; params: Record<string, string> } {
  if (failed.code === 'FILE_TOO_LARGE_FOR_ROOM') {
    return { key: 'messenger.attachment.tooLargeForRoom', params: { size: `${Math.round((failed.limitBytes ?? 0) / MB)} MB` } };
  }
  return { key: messengerErrorKey(failed.code) ?? 'messenger.delivery.failed', params: {} };
}
