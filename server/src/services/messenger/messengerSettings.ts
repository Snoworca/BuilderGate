// @req FR-MSG-026 AC-1 AC-2 AC-7 AC-8, FR-MSG-027 AC-2, FR-MSG-029 AC-7 AC-10 AC-11, FR-MSG-030 AC-1
// The one owner of the messenger settings (data/messenger/settings.json): the store reads through
// readMessengerSettings and the room service changes them only through applyMessengerSettingsPatch.
// Settings are immutable and replaced by reference. They are not part of the runtime config.

import path from 'node:path';

export interface MessengerSettings {
  /** FR-MSG-015 AC-1: the Google Chat webhook address; absent when none is set. */
  readonly webhookUrl?: string;
  /** FR-MSG-027: the move suggestion is hidden in every room of this PC. */
  readonly hideMoveSuggestion: boolean;
  /** @req FR-MSG-029 AC-10: the one per-file limit (uploads, agents, fetches from other servers). */
  readonly maxFileBytes: number;
  /** @req FR-MSG-029 AC-7: the oldest stored files go when the store is above this. */
  readonly storageLimitBytes: number;
  /** @req FR-MSG-034 AC-1: large photos are resized to 2,560 px in the uploading browser. */
  readonly photoResize: boolean;
  /** @req FR-MSG-038 AC-6: absolute; absent means the downloads folder of each calling session. */
  readonly agentDownloadDir?: string;
  /** @req FR-MSG-040 AC-6: the longest a kept cc waits for its bundle, in minutes (5 to 120). */
  readonly ccMaxDelayMinutes: number;
  /** @req FR-MSG-030 AC-1: absolute; absent means <data/messenger>/files. Changed only by a move. */
  readonly filesDir?: string;
  /** @req FR-MSG-030 AC-1: absolute; absent means <data/messenger>, the logs being under <logsDir>/rooms. Changed only by a move. */
  readonly logsDir?: string;
  /** @req FR-MSG-030 AC-14: the marker (.bg-store.json) a moved files directory must carry. */
  readonly filesStoreId?: string;
  /** @req FR-MSG-030 AC-14: the marker a moved conversation directory must carry. */
  readonly logsStoreId?: string;
}

/** What the browser sees: never the webhook address. */
export interface MessengerSettingsView {
  hasWebhook: boolean;
  hideMoveSuggestion: boolean;
  maxFileBytes: number;
  storageLimitBytes: number;
  photoResize: boolean;
  /** @req FR-MSG-038 AC-6: empty means the downloads folder of each calling session. */
  agentDownloadDir: string;
  /** @req FR-MSG-040 AC-6 */
  ccMaxDelayMinutes: number;
}

export type StorageKind = 'files' | 'logs';

export interface MessengerStorageDirs {
  filesDir: string;
  logsDir: string;
  /** Where the conversation logs, outboxes and receipts are: <logsDir>/rooms. */
  roomsDir: string;
}

export type MessengerSettingsPatchResult =
  | { ok: true; settings: MessengerSettings }
  | { ok: false; code: 'VALIDATION_ERROR'; fieldErrors: Record<string, string> };

const MiB = 1_048_576;
const GiB = 1_073_741_824;
const TiB = 1_099_511_627_776;

/** @req FR-MSG-029 AC-11: 25 MiB per file and a 1 GiB store. */
export const MESSENGER_SETTINGS_DEFAULTS: MessengerSettings = Object.freeze({
  hideMoveSuggestion: false,
  maxFileBytes: 25 * MiB,
  storageLimitBytes: GiB,
  photoResize: true,
  ccMaxDelayMinutes: 30,
});

const STORE_ID = /^st_[A-Za-z0-9]{4,64}$/u;

function byteCount(min: number, max: number) {
  return (value: unknown): Parsed<number> => (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? { valid: true, value } : { valid: false });
}

function absolutePath(value: unknown): Parsed<string | undefined> {
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? { valid: true, value: path.resolve(value) } : { valid: false };
}

function storeId(value: unknown): Parsed<string | undefined> {
  return typeof value === 'string' && STORE_ID.test(value) ? { valid: true, value } : { valid: false };
}

const WEBHOOK_URL = /^https?:\/\/\S+$/u;

type Parsed<T> = { valid: true; value: T } | { valid: false };

interface KeySpec<K extends keyof MessengerSettings> {
  /** What a valid value looks like, for the refusal. */
  expected: string;
  parse(value: unknown): Parsed<MessengerSettings[K]>;
  /** @req FR-MSG-030 AC-3: false for the keys only a directory move writes. */
  patchable: boolean;
}

type SettingKey = keyof MessengerSettings;

const KEYS: { [K in SettingKey]: KeySpec<K> } = {
  webhookUrl: {
    expected: 'an http(s) URL, or empty to clear',
    parse: (value) => {
      if (typeof value !== 'string') return { valid: false };
      const trimmed = value.trim();
      if (trimmed === '') return { valid: true, value: undefined };
      return WEBHOOK_URL.test(trimmed) ? { valid: true, value: trimmed } : { valid: false };
    },
    patchable: true,
  },
  hideMoveSuggestion: {
    expected: 'true or false',
    parse: (value) => (typeof value === 'boolean' ? { valid: true, value } : { valid: false }),
    patchable: true,
  },
  photoResize: {
    expected: 'true or false',
    parse: (value) => (typeof value === 'boolean' ? { valid: true, value } : { valid: false }),
    patchable: true,
  },
  maxFileBytes: { expected: 'a whole number of bytes from 1 MiB to 2 GiB, not above storageLimitBytes', parse: byteCount(MiB, 2 * GiB), patchable: true },
  storageLimitBytes: { expected: 'a whole number of bytes from 100 MiB to 1 TiB, not below maxFileBytes', parse: byteCount(100 * MiB, TiB), patchable: true },
  // @req FR-MSG-038 AC-6
  agentDownloadDir: {
    expected: 'an absolute folder, or empty for the downloads folder of each session',
    parse: (value) => (value === '' ? { valid: true, value: undefined } : absolutePath(value)),
    patchable: true,
  },
  // @req FR-MSG-040 AC-6
  ccMaxDelayMinutes: {
    expected: 'a whole number of minutes from 5 to 120',
    parse: (value) => (typeof value === 'number' && Number.isInteger(value) && value >= 5 && value <= 120 ? { valid: true, value } : { valid: false }),
    patchable: true,
  },
  filesDir: { expected: 'changed by a directory move', parse: absolutePath, patchable: false },
  logsDir: { expected: 'changed by a directory move', parse: absolutePath, patchable: false },
  filesStoreId: { expected: 'set by a directory move', parse: storeId, patchable: false },
  logsStoreId: { expected: 'set by a directory move', parse: storeId, patchable: false },
};

const KEY_NAMES = Object.keys(KEYS) as Array<keyof MessengerSettings>;

/** Settings being built: known keys only, each with its own type. */
type SettingsDraft = { -readonly [K in keyof MessengerSettings]: MessengerSettings[K] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKnownKey(key: string): key is keyof MessengerSettings {
  return Object.prototype.hasOwnProperty.call(KEYS, key);
}

/** Puts the parsed value of `key` into the draft; answers false, changing nothing, when the value is not valid. */
function setParsed<K extends keyof MessengerSettings>(draft: SettingsDraft, key: K, value: unknown): boolean {
  const parsed = KEYS[key].parse(value);
  if (parsed.valid) draft[key] = parsed.value;
  return parsed.valid;
}

function copyDefined<K extends keyof MessengerSettings>(to: SettingsDraft, from: SettingsDraft, key: K): void {
  const value = from[key];
  if (value !== undefined) to[key] = value;
}

/** Settings with only the known keys whose value is defined, frozen. */
function freezeDefinedKnownKeys(draft: SettingsDraft): MessengerSettings {
  const settings: SettingsDraft = { ...MESSENGER_SETTINGS_DEFAULTS };
  for (const key of KEY_NAMES) copyDefined(settings, draft, key);
  return Object.freeze(settings);
}

/** @req FR-MSG-029 AC-7 AC-10: the one rule between the two sizes. */
function sizesFit(settings: Pick<MessengerSettings, 'maxFileBytes' | 'storageLimitBytes'>): boolean {
  return settings.maxFileBytes <= settings.storageLimitBytes;
}

/** Keeps every known key with a valid value; an invalid or missing value takes the default, an unknown key is dropped. */
export function readMessengerSettings(raw: unknown): MessengerSettings {
  const stored = isRecord(raw) ? raw : {};
  const draft: SettingsDraft = { ...MESSENGER_SETTINGS_DEFAULTS };
  for (const key of KEY_NAMES) if (key in stored) setParsed(draft, key, stored[key]);
  if (!sizesFit(draft)) draft.maxFileBytes = Math.min(MESSENGER_SETTINGS_DEFAULTS.maxFileBytes, draft.storageLimitBytes);
  return freezeDefinedKnownKeys(draft);
}

/** A new settings object with the patch applied, or VALIDATION_ERROR naming every unknown key and bad value. */
export function applyMessengerSettingsPatch(current: MessengerSettings, patch: unknown): MessengerSettingsPatchResult {
  if (!isRecord(patch)) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { settings: 'an object of settings' } };
  const draft: SettingsDraft = { ...current };
  // @req FR-MSG-026 AC-2: errors are gathered as entries, so a key such as "__proto__" becomes an own key of fieldErrors.
  const errors: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!isKnownKey(key)) errors.push([key, 'not a messenger setting']);
    else if (!KEYS[key].patchable || !setParsed(draft, key, value)) errors.push([key, KEYS[key].expected]);
  }
  if (errors.length === 0 && !sizesFit(draft)) {
    const named = 'storageLimitBytes' in patch ? 'storageLimitBytes' : 'maxFileBytes';
    errors.push([named, KEYS[named].expected]);
  }
  if (errors.length > 0) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: Object.fromEntries(errors) };
  return { ok: true, settings: freezeDefinedKnownKeys(draft) };
}

export function messengerSettingsView(settings: MessengerSettings): MessengerSettingsView {
  return {
    hasWebhook: Boolean(settings.webhookUrl),
    hideMoveSuggestion: settings.hideMoveSuggestion,
    maxFileBytes: settings.maxFileBytes,
    storageLimitBytes: settings.storageLimitBytes,
    photoResize: settings.photoResize,
    agentDownloadDir: settings.agentDownloadDir ?? '',
    ccMaxDelayMinutes: settings.ccMaxDelayMinutes,
  };
}

/** @req FR-MSG-030 AC-1: the directories in use; unset ones are the defaults under data/messenger. */
export function messengerStorageDirs(settings: MessengerSettings, dataDir: string): MessengerStorageDirs {
  const data = path.resolve(dataDir);
  const logsDir = settings.logsDir ?? data;
  return { filesDir: settings.filesDir ?? path.join(data, 'files'), logsDir, roomsDir: path.join(logsDir, 'rooms') };
}

/** @req FR-MSG-030 AC-3 AC-14: the settings a move publishes as its commit point: the new directory and its marker id. */
export function withStorageDirectory(settings: MessengerSettings, kind: StorageKind, dir: string, id: string): MessengerSettings {
  const next: SettingsDraft = { ...settings };
  if (kind === 'files') {
    next.filesDir = path.resolve(dir);
    next.filesStoreId = id;
  } else {
    next.logsDir = path.resolve(dir);
    next.logsStoreId = id;
  }
  return Object.freeze(next);
}
