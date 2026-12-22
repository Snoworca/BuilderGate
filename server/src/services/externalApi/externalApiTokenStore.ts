import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { publishStoreAtomically } from '../../utils/atomicStoreWrite.js';
import { cleanSenderField } from '../senderTag.js';

export const EXTERNAL_API_SCOPES = ['session:input', 'session:read', 'session:control'] as const;
export type ExternalApiScope = typeof EXTERNAL_API_SCOPES[number];

const TOKEN_PREFIX = 'bgx_';
const DEFAULT_SCOPES: ExternalApiScope[] = ['session:input', 'session:read'];
const DEFAULT_EXPIRY_DAYS = 90;
const MAX_EXPIRY_DAYS = 3650;
const DEFAULT_RATE_PER_MINUTE = 60;
const MAX_RATE_PER_MINUTE = 600;
const MAX_NAME_LENGTH = 64;
const DAY_MS = 86_400_000;
/** The last use is written to the file at most this often, so a busy token does not rewrite it on every call. */
const LAST_USE_SAVE_INTERVAL_MS = 60_000;

/** One token as the signed-in user sees it. */
export interface ExternalApiTokenView {
  id: string;
  name: string;
  last4: string;
  scopes: ExternalApiScope[];
  /** null allows every session. */
  workspaceIds: string[] | null;
  expiresInDays: number | null;
  expiresAt: string | null;
  ratePerMinute: number;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface StoredToken extends ExternalApiTokenView {
  tokenHash: string;
}

export interface IssuedToken { ok: true; token: string; view: ExternalApiTokenView }
export type TokenStoreRefusal = {
  ok: false;
  code: 'VALIDATION_ERROR' | 'EXTERNAL_TOKEN_NOT_FOUND' | 'EXTERNAL_TOKEN_REVOKED' | 'EXTERNAL_API_UNAVAILABLE';
  message: string;
};
export type TokenAuthentication =
  | { status: 'ok'; token: ExternalApiTokenView }
  | { status: 'expired' | 'revoked'; token: ExternalApiTokenView }
  | { status: 'invalid' };

export interface ExternalApiTokenStore {
  /** False when the file could not be read: nothing is served and the file is left alone. */
  readonly available: boolean;
  list(): ExternalApiTokenView[];
  issue(input: Record<string, unknown>): Promise<IssuedToken | TokenStoreRefusal>;
  rotate(id: string): Promise<IssuedToken | TokenStoreRefusal>;
  revoke(id: string): Promise<{ ok: true; view: ExternalApiTokenView } | TokenStoreRefusal>;
  authenticate(rawToken: string): TokenAuthentication;
  /** Remembers a use. Never rejects. */
  touch(id: string): Promise<void>;
}

export interface ExternalApiTokenStoreOptions {
  file: string;
  now?: () => number;
  publish?: (file: string, contents: string) => Promise<void>;
}

const UNAVAILABLE: TokenStoreRefusal = { ok: false, code: 'EXTERNAL_API_UNAVAILABLE', message: 'The external API token store is unavailable' };
const NOT_FOUND: TokenStoreRefusal = { ok: false, code: 'EXTERNAL_TOKEN_NOT_FOUND', message: 'External API token not found' };
const REVOKED: TokenStoreRefusal = { ok: false, code: 'EXTERNAL_TOKEN_REVOKED', message: 'The external API token is revoked' };

/** @req SEC-MCP-005 */
export async function openExternalApiTokenStore(options: ExternalApiTokenStoreOptions): Promise<ExternalApiTokenStore> {
  const now = options.now ?? Date.now;
  const publish = options.publish
    ?? ((file: string, contents: string) => publishStoreAtomically(file, contents, { writeBackup: false, ensureDirectory: true, mode: 0o600 }));
  const loaded = await loadTokens(options.file);
  let tokens = loaded ?? [];
  const lastUse = new Map(tokens.map((token) => [token.id, token.lastUsedAt] as const));
  const lastUseSavedAt = new Map<string, number>();
  let writing: Promise<unknown> = Promise.resolve();

  const withLastUse = (token: StoredToken): StoredToken => ({ ...token, lastUsedAt: lastUse.get(token.id) ?? null });
  const viewOf = (token: StoredToken): ExternalApiTokenView => {
    const { tokenHash: _tokenHash, ...view } = withLastUse(token);
    return view;
  };

  /** One write at a time; memory changes only after the file did. */
  function save(change: (current: StoredToken[]) => StoredToken[]): Promise<boolean> {
    const result = writing.then(async () => {
      const next = change(tokens).map(withLastUse);
      await publish(options.file, JSON.stringify({ version: 1, tokens: next }, null, 2));
      tokens = next;
      return true;
    }).catch((error: NodeJS.ErrnoException) => {
      console.error('[ExternalApi] Token store write failed:', error.code ?? 'UNKNOWN');
      return false;
    });
    writing = result;
    return result;
  }

  async function replace(id: string, change: (token: StoredToken) => StoredToken): Promise<ExternalApiTokenView | null> {
    if (!await save((current) => current.map((token) => (token.id === id ? change(token) : token)))) return null;
    return viewOf(tokens.find((token) => token.id === id)!);
  }

  return {
    available: loaded !== null,
    list: () => tokens.map(viewOf),
    // @req SEC-MCP-005 AC-1 AC-8
    async issue(input) {
      if (!loaded) return UNAVAILABLE;
      const settings = readSettings(input);
      if (typeof settings === 'string') return { ok: false, code: 'VALIDATION_ERROR', message: settings };
      const secret = newSecret();
      const token: StoredToken = {
        id: randomUUID(),
        ...settings,
        ...secret.stored,
        expiresAt: expiryFrom(now(), settings.expiresInDays),
        createdAt: new Date(now()).toISOString(),
        lastUsedAt: null,
        revokedAt: null,
      };
      if (!await save((current) => [...current, token])) return UNAVAILABLE;
      return { ok: true, token: secret.raw, view: viewOf(token) };
    },
    // @req SEC-MCP-005 AC-3
    async rotate(id) {
      if (!loaded) return UNAVAILABLE;
      const current = tokens.find((token) => token.id === id);
      if (!current) return NOT_FOUND;
      if (current.revokedAt) return REVOKED;
      const secret = newSecret();
      const view = await replace(id, (token) => ({ ...token, ...secret.stored, expiresAt: expiryFrom(now(), token.expiresInDays) }));
      return view ? { ok: true, token: secret.raw, view } : UNAVAILABLE;
    },
    async revoke(id) {
      if (!loaded) return UNAVAILABLE;
      if (!tokens.some((token) => token.id === id)) return NOT_FOUND;
      const view = await replace(id, (token) => ({ ...token, revokedAt: token.revokedAt ?? new Date(now()).toISOString() }));
      return view ? { ok: true, view } : UNAVAILABLE;
    },
    // @req SEC-MCP-005 AC-4
    authenticate(rawToken) {
      const presented = Buffer.from(hashOf(rawToken), 'hex');
      const found = tokens.find((token) => timingSafeEqual(Buffer.from(token.tokenHash, 'hex'), presented));
      if (!found) return { status: 'invalid' };
      const token = viewOf(found);
      if (found.revokedAt) return { status: 'revoked', token };
      return { status: found.expiresAt !== null && now() >= Date.parse(found.expiresAt) ? 'expired' : 'ok', token };
    },
    async touch(id) {
      const at = now();
      lastUse.set(id, new Date(at).toISOString());
      const savedAt = lastUseSavedAt.get(id);
      if (savedAt !== undefined && at - savedAt < LAST_USE_SAVE_INTERVAL_MS) return;
      lastUseSavedAt.set(id, at);
      await save((current) => current);
    },
  };
}

function hashOf(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

function newSecret(): { raw: string; stored: Pick<StoredToken, 'tokenHash' | 'last4'> } {
  const raw = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { raw, stored: { tokenHash: hashOf(raw), last4: raw.slice(-4) } };
}

function expiryFrom(at: number, days: number | null): string | null {
  return days === null ? null : new Date(at + days * DAY_MS).toISOString();
}

/** A name safe inside the `[from: external:<name>]` tag: no brackets, one line. */
function cleanTokenName(value: string): string {
  return cleanSenderField(value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '));
}

type TokenSettings = Pick<StoredToken, 'name' | 'scopes' | 'workspaceIds' | 'expiresInDays' | 'ratePerMinute'>;

/** The settings of a new token, or why they are refused. */
function readSettings(input: Record<string, unknown>): TokenSettings | string {
  const name = typeof input.name === 'string' ? cleanTokenName(input.name) : '';
  if (name === '' || name.length > MAX_NAME_LENGTH) return `name must be 1 to ${MAX_NAME_LENGTH} characters`;
  const settings: TokenSettings = {
    name,
    scopes: (input.scopes ?? DEFAULT_SCOPES) as ExternalApiScope[],
    workspaceIds: (input.workspaceIds ?? null) as string[] | null,
    expiresInDays: (input.expiresInDays === undefined ? DEFAULT_EXPIRY_DAYS : input.expiresInDays) as number | null,
    ratePerMinute: (input.ratePerMinute ?? DEFAULT_RATE_PER_MINUTE) as number,
  };
  const problem = settingsProblem(settings);
  return problem ?? { ...settings, scopes: EXTERNAL_API_SCOPES.filter((scope) => settings.scopes.includes(scope)) };
}

function settingsProblem(settings: TokenSettings): string | null {
  const { scopes, workspaceIds, expiresInDays, ratePerMinute } = settings;
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((scope) => EXTERNAL_API_SCOPES.includes(scope))) {
    return `scopes must hold at least one of ${EXTERNAL_API_SCOPES.join(', ')}`;
  }
  if (workspaceIds !== null && !(Array.isArray(workspaceIds) && workspaceIds.length > 0 && workspaceIds.every((id) => typeof id === 'string' && id !== ''))) {
    return 'workspaceIds must be null or a list of at least one Workspace id';
  }
  if (expiresInDays !== null && !isWithin(expiresInDays, MAX_EXPIRY_DAYS)) return `expiresInDays must be null or 1 to ${MAX_EXPIRY_DAYS}`;
  if (!isWithin(ratePerMinute, MAX_RATE_PER_MINUTE)) return `ratePerMinute must be 1 to ${MAX_RATE_PER_MINUTE}`;
  return null;
}

function isWithin(value: unknown, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

/** The saved tokens, [] when there is no file yet, null when the file is not a valid store. @req SEC-MCP-005 AC-8 */
async function loadTokens(file: string): Promise<StoredToken[] | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    const { version, tokens } = (parsed ?? {}) as { version?: unknown; tokens?: unknown };
    if (version === 1 && Array.isArray(tokens) && tokens.every(isStoredToken)) return tokens;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
  }
  console.error('[ExternalApi] Token store is unreadable or malformed; the external API stays off and the file is left as it is.');
  return null;
}

function isStoredToken(value: unknown): value is StoredToken {
  if (typeof value !== 'object' || value === null) return false;
  const token = value as StoredToken;
  const isDate = (date: unknown): boolean => typeof date === 'string' && !Number.isNaN(Date.parse(date));
  const isDateOrNull = (date: unknown): boolean => date === null || isDate(date);
  return typeof token.id === 'string' && typeof token.name === 'string' && typeof token.last4 === 'string'
    && typeof token.tokenHash === 'string' && /^[0-9a-f]{64}$/.test(token.tokenHash)
    && isDate(token.createdAt) && isDateOrNull(token.expiresAt) && isDateOrNull(token.lastUsedAt) && isDateOrNull(token.revokedAt)
    && settingsProblem(token) === null;
}
