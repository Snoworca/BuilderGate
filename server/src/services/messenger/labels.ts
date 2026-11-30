// FR-MSG-021: the names this server shows for rooms and people. They live in this server's
// data/messenger/labels.json only: rooms keep their own name on the storage PC and people keep
// their node name, which routing (@name::session) and keys depend on (FR-MSG-008 AC-2).
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { publishStoreAtomically } from '../../utils/atomicStoreWrite.js';
import { DEFAULT_MESSENGER_DIR } from './roomStore.js';

export const LABEL_MAX_LENGTH = 60;
const ROOM_ID = /^rm_[A-Za-z0-9]{1,64}$/;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

export interface MessengerLabels {
  /** Room id → the name this server shows. */
  rooms: Record<string, string>;
  /** Lower-cased node name → the name this server shows for that person. */
  people: Record<string, string>;
}

export type LabelResult =
  | { ok: true; labels: MessengerLabels }
  | { ok: false; code: 'LABEL_TOO_LONG' | 'LABEL_INVALID_CHAR' | 'VALIDATION_ERROR' };

export interface LabelStore {
  load(): Promise<void>;
  view(): MessengerLabels;
  /** @req FR-MSG-021 AC-1 AC-4: an empty, blank or null name clears the room's label. */
  setRoom(roomId: string, name: unknown): Promise<LabelResult>;
  /** @req FR-MSG-021 AC-2 AC-4: keyed by the node name without case. */
  setPerson(node: string, name: unknown): Promise<LabelResult>;
}

function stringEntries(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function parse(text: string): MessengerLabels | null {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (raw === null || typeof raw !== 'object') return null;
    return { rooms: stringEntries(raw.rooms), people: stringEntries(raw.people) };
  } catch {
    return null;
  }
}

/** The trimmed name, null to clear, or the refusal code. */
function checkName(name: unknown): string | null | { code: 'LABEL_TOO_LONG' | 'LABEL_INVALID_CHAR' | 'VALIDATION_ERROR' } {
  if (name === null || name === undefined) return null;
  if (typeof name !== 'string') return { code: 'VALIDATION_ERROR' };
  const trimmed = name.trim();
  if (trimmed === '') return null;
  if (CONTROL_CHAR.test(trimmed)) return { code: 'LABEL_INVALID_CHAR' };
  if (Array.from(trimmed).length > LABEL_MAX_LENGTH) return { code: 'LABEL_TOO_LONG' };
  return trimmed;
}

export function createLabelStore(options: { dir?: string; notify?: () => void } = {}): LabelStore {
  const file = path.join(path.resolve(options.dir ?? DEFAULT_MESSENGER_DIR), 'labels.json');
  let labels: MessengerLabels = { rooms: {}, people: {} };
  let chain: Promise<unknown> = Promise.resolve();

  const save = () => {
    const contents = `${JSON.stringify(labels, null, 2)}\n`;
    const next = chain.then(() => publishStoreAtomically(file, contents, { ensureDirectory: true }));
    chain = next.catch(() => undefined);
    return next;
  };

  const set = async (table: 'rooms' | 'people', key: string, name: unknown): Promise<LabelResult> => {
    const checked = checkName(name);
    if (checked !== null && typeof checked === 'object') return { ok: false, code: checked.code };
    const rest = Object.fromEntries(Object.entries(labels[table]).filter(([existing]) => existing !== key));
    labels = { ...labels, [table]: checked === null ? rest : { ...rest, [key]: checked } };
    await save();
    options.notify?.();
    return { ok: true, labels };
  };

  return {
    async load() {
      const text = await fs.readFile(file, 'utf8').catch(() => null);
      const primary = text === null ? null : parse(text.replace(/\0+/g, ''));
      if (primary !== null) { labels = primary; return; }
      const backup = await fs.readFile(`${file}.bak`, 'utf8').catch(() => null);
      const restored = backup === null ? null : parse(backup);
      if (text !== null) console.warn(`[Messenger] labels.json was unreadable; ${restored ? 'restored it from labels.json.bak' : 'starting with no names'}`);
      labels = restored ?? { rooms: {}, people: {} };
    },
    view: () => labels,
    setRoom: (roomId, name) => (ROOM_ID.test(roomId) ? set('rooms', roomId, name) : Promise.resolve({ ok: false, code: 'VALIDATION_ERROR' })),
    setPerson: (node, name) => {
      const key = node.trim().toLowerCase();
      if (key === '' || key.length > 128 || CONTROL_CHAR.test(key)) return Promise.resolve({ ok: false, code: 'VALIDATION_ERROR' });
      return set('people', key, name);
    },
  };
}
