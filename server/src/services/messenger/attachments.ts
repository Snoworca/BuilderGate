// @req FR-MSG-032 AC-1 AC-2 AC-3 AC-4 AC-5 SEC-MSG-001 AC-1 AC-2 AC-3
// @req FR-MSG-039 AC-1 AC-2
// The attachment list of a room message (contract §2): the one validator for every place a list enters (the REST send, a
// peer message, a log line, an outbox line), the display-name cleaner and the type sniffer. Pure: no disk, no network.
import { BLOB_ID } from './blobStore.js';

export const ATTACHMENTS_MAX = 10;
/** @req FR-MSG-032 AC-3: the ceiling of maxFileBytes, the bound where a peer message, a log line or an outbox line enters. */
export const PEER_FILE_BYTES_MAX = 2 * 1_073_741_824;
export const THUMB_BYTES_MAX = 30 * 1024;
export const IMAGE_SIDE_MAX = 20_000;
const NAME_MAX = 255;

export type AttachmentKind = 'image' | 'file';
export type AttachmentMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'application/octet-stream';

export interface Attachment {
  id: string;
  name: string;
  size: number;
  mime: AttachmentMime;
  kind: AttachmentKind;
  width?: number;
  height?: number;
  /** Base64 of a JPEG preview of at most 30 KB, made by the uploading browser. */
  thumb?: string;
}

export type ParsedAttachments =
  | { ok: true; attachments: Attachment[]; dropped: number }
  | { ok: false; code: 'TOO_MANY_FILES' };

const IMAGE_MIMES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** C0 and C1 controls, DEL, the bidi controls and both path separators. */
const NAME_REMOVED = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]/gu;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;
/** Base64 of the JPEG start of image (FF D8 FF). */
const JPEG_BASE64_START = '/9j/';

/** @req SEC-MSG-001 AC-2: a name is shown, never used as a path. */
export function cleanDisplayName(raw: string): string {
  return raw.replace(NAME_REMOVED, '').trim();
}

/** @req SEC-MSG-001 AC-3: the only source of mime and kind: the signature in the first bytes. */
export function sniffImageType(first: Uint8Array): { mime: AttachmentMime; kind: AttachmentKind } {
  const starts = (bytes: number[], at = 0) => bytes.every((byte, index) => first[at + index] === byte);
  const ascii = (text: string, at = 0) => starts([...text].map((char) => char.charCodeAt(0)), at);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: 'image/png', kind: 'image' };
  if (starts([0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', kind: 'image' };
  if (ascii('GIF87a') || ascii('GIF89a')) return { mime: 'image/gif', kind: 'image' };
  if (ascii('RIFF') && ascii('WEBP', 8)) return { mime: 'image/webp', kind: 'image' };
  return { mime: 'application/octet-stream', kind: 'file' };
}

/** How many leading bytes sniffImageType reads. */
export const SNIFF_BYTES = 16;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function wholeIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** @req FR-MSG-032 AC-4 */
function validThumb(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(JPEG_BASE64_START) || !BASE64.test(value)) return false;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding <= THUMB_BYTES_MAX && value.length % 4 === 0;
}

function parseEntry(value: unknown, maxFileBytes: number): Attachment | null {
  if (!isRecord(value)) return null;
  const { id, size } = value;
  if (typeof id !== 'string' || !BLOB_ID.test(id) || !wholeIn(size, 1, maxFileBytes)) return null;
  const name = typeof value.name === 'string' ? cleanDisplayName(value.name) : '';
  const length = [...name].length;
  if (length < 1 || length > NAME_MAX) return null;
  const image = typeof value.mime === 'string' && IMAGE_MIMES.has(value.mime);
  const attachment: Attachment = {
    id, name, size, mime: image ? value.mime as AttachmentMime : 'application/octet-stream', kind: image ? 'image' : 'file',
  };
  if (wholeIn(value.width, 1, IMAGE_SIDE_MAX) && wholeIn(value.height, 1, IMAGE_SIDE_MAX)) {
    attachment.width = value.width;
    attachment.height = value.height;
  }
  if (validThumb(value.thumb)) attachment.thumb = value.thumb;
  return attachment;
}

/**
 * @req FR-MSG-032 AC-2 AC-3 AC-5: a list that is not an array reads as none; more than 10 entries is TOO_MANY_FILES; an entry
 * with a bad id, size or name is dropped and counted. Only the known fields are kept, so no address or token is carried.
 */
export function parseAttachments(value: unknown, { maxFileBytes }: { maxFileBytes: number }): ParsedAttachments {
  if (!Array.isArray(value)) return { ok: true, attachments: [], dropped: 0 };
  if (value.length > ATTACHMENTS_MAX) return { ok: false, code: 'TOO_MANY_FILES' };
  const attachments: Attachment[] = [];
  for (const entry of value) {
    const parsed = parseEntry(entry, maxFileBytes);
    if (parsed && !attachments.some((kept) => kept.id === parsed.id)) attachments.push(parsed);
  }
  return { ok: true, attachments, dropped: value.length - attachments.length };
}

/** @req FR-MSG-039 AC-1: the name of a decision export; every other HTML file is a plain file. */
const DECISION_FILE_NAME = /^DR-\d+-.+\.html?$/u;
/** @req FR-MSG-039 AC-2: the request block every BuilderGate decision export carries. */
const DECISION_EXPORT_MARKER = Buffer.from('id="bgdr-request"', 'utf8');
/** @req FR-MSG-039 AC-2: the largest decision export opened in the isolated window. */
export const DECISION_VIEW_MAX_BYTES = 5 * 1024 * 1024;

/** @req FR-MSG-039 AC-1 */
export function isDecisionFileName(name: string): boolean {
  return DECISION_FILE_NAME.test(name);
}

/** @req FR-MSG-039 AC-2: a decision export by its name and the marker in its bytes. */
export function isDecisionExport(name: string, bytes: Uint8Array): boolean {
  return isDecisionFileName(name) && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(DECISION_EXPORT_MARKER);
}
