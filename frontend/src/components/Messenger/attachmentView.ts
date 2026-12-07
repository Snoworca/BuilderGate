// What a file card and a photo grid show, as plain data.
// @req FR-MSG-033 AC-10
// @req FR-MSG-033 AC-11
// @req FR-MSG-035 AC-9
// @req FR-MSG-035 AC-10
// @req FR-MSG-031 AC-8
// @req FR-MSG-036 AC-5 AC-6 AC-7 AC-8
import type { MessageKey } from '../../i18n/i18n.ts';
import { messengerErrorKey } from './messengerErrors.ts';
import type { RoomAttachment, RoomMessageFailure } from './messengerTypes.ts';

/** remote: on another PC, fetched when opened. fetching and off exist only on this screen, after a click. */
export type CardState = 'uploading' | 'available' | 'remote' | 'fetching' | 'off' | 'too-large' | 'not-here' | 'removed' | 'unavailable';

const CARD_STATES = {
  here: 'available', remote: 'remote', 'too-large': 'too-large', 'not-here': 'not-here', removed: 'removed', unavailable: 'unavailable',
} as const satisfies Record<NonNullable<RoomAttachment['state']>, CardState>;

/** What a file card and a photo say for each state that opens nothing on a click. */
export const STATE_KEYS = {
  uploading: 'messenger.attachment.uploading',
  fetching: 'messenger.attachment.fetching',
  off: 'messenger.attachment.holderOff',
  'too-large': 'messenger.attachment.tooLargeHere',
  'not-here': 'messenger.attachment.notHere',
  removed: 'messenger.attachment.removed',
  unavailable: 'messenger.attachment.unavailable',
} as const satisfies Record<Exclude<CardState, OpenableState>, MessageKey>;

type OpenableState = 'available' | 'remote';

/** What the card shows after the link route refused a file; any other refusal keeps the card and shows the error line. */
const FETCHED_STATES = {
  FILE_UNAVAILABLE: 'off',
  FILE_TOO_LARGE: 'too-large',
  FILE_NOT_ON_THIS_PC: 'not-here',
  FILE_REMOVED: 'removed',
  STORAGE_UNAVAILABLE: 'unavailable',
} as const satisfies Record<string, CardState>;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const TYPE_MARK = /\.([A-Za-z0-9]{1,4})$/;
const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;

export function cardState(file: RoomAttachment): CardState {
  return file.state === undefined ? 'uploading' : CARD_STATES[file.state];
}

/** A click opens the file: it is here, or it is fetched from another PC first. */
export function canOpen(state: CardState): state is OpenableState {
  return state === 'available' || state === 'remote';
}

export function fetchedState(code: string | undefined): CardState | null {
  return code !== undefined && Object.hasOwn(FETCHED_STATES, code) ? FETCHED_STATES[code as keyof typeof FETCHED_STATES] : null;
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
