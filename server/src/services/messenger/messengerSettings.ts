// @req FR-MSG-026 AC-1 AC-2 AC-7 AC-8, FR-MSG-027 AC-2
// The one owner of the messenger settings (data/messenger/settings.json): the store reads through
// readMessengerSettings and the room service changes them only through applyMessengerSettingsPatch.
// Settings are immutable and replaced by reference. They are not part of the runtime config.

export interface MessengerSettings {
  /** FR-MSG-015 AC-1: the Google Chat webhook address; absent when none is set. */
  readonly webhookUrl?: string;
  /** FR-MSG-027: the move suggestion is hidden in every room of this PC. */
  readonly hideMoveSuggestion: boolean;
}

/** What the browser sees: never the webhook address. */
export interface MessengerSettingsView {
  hasWebhook: boolean;
  hideMoveSuggestion: boolean;
}

export type MessengerSettingsPatchResult =
  | { ok: true; settings: MessengerSettings }
  | { ok: false; code: 'VALIDATION_ERROR'; fieldErrors: Record<string, string> };

export const MESSENGER_SETTINGS_DEFAULTS: MessengerSettings = Object.freeze({ hideMoveSuggestion: false });

const WEBHOOK_URL = /^https?:\/\/\S+$/u;

type Parsed<T> = { valid: true; value: T } | { valid: false };

interface KeySpec<K extends keyof MessengerSettings> {
  /** What a valid value looks like, for the refusal. */
  expected: string;
  parse(value: unknown): Parsed<MessengerSettings[K]>;
}

const KEYS: { [K in keyof MessengerSettings]-?: KeySpec<K> } = {
  webhookUrl: {
    expected: 'an http(s) URL, or empty to clear',
    parse: (value) => {
      if (typeof value !== 'string') return { valid: false };
      const trimmed = value.trim();
      if (trimmed === '') return { valid: true, value: undefined };
      return WEBHOOK_URL.test(trimmed) ? { valid: true, value: trimmed } : { valid: false };
    },
  },
  hideMoveSuggestion: {
    expected: 'true or false',
    parse: (value) => (typeof value === 'boolean' ? { valid: true, value } : { valid: false }),
  },
};

const KEY_NAMES = Object.keys(KEYS) as Array<keyof MessengerSettings>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKnownKey(key: string): key is keyof MessengerSettings {
  return Object.prototype.hasOwnProperty.call(KEYS, key);
}

function freeze(fields: Record<string, unknown>): MessengerSettings {
  const settings: Record<string, unknown> = {};
  for (const key of KEY_NAMES) if (fields[key] !== undefined) settings[key] = fields[key];
  return Object.freeze(settings) as unknown as MessengerSettings;
}

/** Keeps every known key with a valid value; an invalid or missing value takes the default, an unknown key is dropped. */
export function readMessengerSettings(raw: unknown): MessengerSettings {
  const stored = isRecord(raw) ? raw : {};
  const fields: Record<string, unknown> = { ...MESSENGER_SETTINGS_DEFAULTS };
  for (const key of KEY_NAMES) {
    if (!(key in stored)) continue;
    const parsed = KEYS[key].parse(stored[key]);
    if (parsed.valid) fields[key] = parsed.value;
  }
  return freeze(fields);
}

/** A new settings object with the patch applied, or VALIDATION_ERROR naming every unknown key and bad value. */
export function applyMessengerSettingsPatch(current: MessengerSettings, patch: unknown): MessengerSettingsPatchResult {
  if (!isRecord(patch)) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { settings: 'an object of settings' } };
  const fields: Record<string, unknown> = { ...current };
  const fieldErrors: Record<string, string> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!isKnownKey(key)) {
      fieldErrors[key] = 'not a messenger setting';
      continue;
    }
    const parsed = KEYS[key].parse(value);
    if (parsed.valid) fields[key] = parsed.value;
    else fieldErrors[key] = KEYS[key].expected;
  }
  if (Object.keys(fieldErrors).length > 0) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors };
  return { ok: true, settings: freeze(fields) };
}

export function messengerSettingsView(settings: MessengerSettings): MessengerSettingsView {
  return { hasWebhook: Boolean(settings.webhookUrl), hideMoveSuggestion: settings.hideMoveSuggestion };
}
