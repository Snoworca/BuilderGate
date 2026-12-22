// FR-MCP-036: the values behind the "External API" tab, without React or the network.
import { activeLanguage, type MessageKey } from '../../i18n/i18n.ts';

const DAY_MS = 86_400_000;
const EXPIRY_NOTICE_DAYS = 14;
/** The longest expiry the server takes. */
const MAX_EXPIRY_DAYS = 3650;

export const EXTERNAL_API_SCOPES = ['session:input', 'session:read', 'session:control'] as const;
export type ExternalApiScope = (typeof EXTERNAL_API_SCOPES)[number];

export interface ExternalApiToken {
  id: string;
  name: string;
  last4: string;
  scopes: ExternalApiScope[];
  /** null allows every session. */
  workspaceIds: string[] | null;
  expiresAt: string | null;
  ratePerMinute: number;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface ExternalApiTokenList {
  tokens: ExternalApiToken[];
  workspaces: Array<{ id: string; name: string }>;
}

/** The one answer that carries a whole token. */
export interface ExternalApiIssued {
  token: string;
  details: ExternalApiToken;
}

export interface ExternalApiCall {
  at: string;
  tokenId: string;
  tokenName: string;
  kind: 'input' | 'list' | 'status' | 'output' | 'control';
  status: number;
  code: string;
  sourceIp: string;
  session?: { sessionKey: string; name: string };
  byLead?: boolean;
  assignmentId?: string;
  promptHash?: string;
  promptPreview?: string;
  lineCount?: number;
  action?: string;
}

export interface ExternalApiIssueInput {
  name: string;
  scopes: ExternalApiScope[];
  expiresInDays: number | null;
  workspaceIds: string[] | null;
  ratePerMinute: number;
}

export interface ExternalApiClient {
  list(): Promise<ExternalApiTokenList>;
  issue(input: ExternalApiIssueInput): Promise<ExternalApiIssued>;
  rotate(id: string): Promise<ExternalApiIssued>;
  revoke(id: string): Promise<void>;
  calls(): Promise<ExternalApiCall[]>;
}

export const EXPIRY_CHOICES = ['7', '30', '90', '365', 'custom', 'none'] as const;
export type ExpiryChoice = (typeof EXPIRY_CHOICES)[number];
export const RATE_CHOICES = [10, 30, 60, 120, 300, 600] as const;

export interface TokenForm {
  name: string;
  scopes: ExternalApiScope[];
  expiry: ExpiryChoice;
  /** yyyy-mm-dd, for the custom expiry. */
  expiryDate: string;
  range: 'all' | 'chosen';
  workspaceIds: string[];
  ratePerMinute: number;
}

export function createTokenForm(): TokenForm {
  return { name: '', scopes: ['session:input', 'session:read'], expiry: '90', expiryDate: '', range: 'all', workspaceIds: [], ratePerMinute: 60 };
}

/** What keeps the form from being sent, or null. @req FR-MCP-036 AC-4 */
export function formBlocker(form: TokenForm, now: number): 'name' | 'scope' | 'date' | 'workspace' | null {
  if (form.scopes.length === 0) return 'scope';
  if (form.expiry === 'custom' && !isUsableExpiry(expiryDaysOf(form, now))) return 'date';
  if (form.range === 'chosen' && form.workspaceIds.length === 0) return 'workspace';
  return form.name.trim() === '' ? 'name' : null;
}

export function issueInputOf(form: TokenForm, now: number): ExternalApiIssueInput {
  return {
    name: form.name.trim(),
    scopes: form.scopes,
    expiresInDays: expiryDaysOf(form, now),
    workspaceIds: form.range === 'all' ? null : form.workspaceIds,
    ratePerMinute: form.ratePerMinute,
  };
}

/** null never expires; NaN when no date is chosen. It ends on the chosen day, at this time of day. */
function expiryDaysOf(form: TokenForm, now: number): number | null {
  if (form.expiry === 'none') return null;
  if (form.expiry !== 'custom') return Number(form.expiry);
  const endOfDay = new Date(`${form.expiryDate}T23:59:59`).getTime();
  return Math.floor((endOfDay - now) / DAY_MS);
}

function isUsableExpiry(days: number | null): boolean {
  return days !== null && days >= 1 && days <= MAX_EXPIRY_DAYS;
}

export type TokenState = { state: 'active' | 'expired' | 'revoked' } | { state: 'expiring'; daysLeft: number };

// @req FR-MCP-036 AC-3
export function tokenStateOf(token: ExternalApiToken, now: number): TokenState {
  if (token.revokedAt) return { state: 'revoked' };
  if (!token.expiresAt) return { state: 'active' };
  const left = Date.parse(token.expiresAt) - now;
  if (left <= 0) return { state: 'expired' };
  return left <= EXPIRY_NOTICE_DAYS * DAY_MS ? { state: 'expiring', daysLeft: Math.ceil(left / DAY_MS) } : { state: 'active' };
}

export function formatExternalApiTime(at: string): string {
  return new Intl.DateTimeFormat(activeLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at));
}

export function apiBaseOf(origin: string): string {
  return `${origin}/api/external/v1`;
}

const AUTH_HEADER = '-H "Authorization: Bearer $BGX_TOKEN"';
const JSON_HEADER = '-H "Content-Type: application/json"';

/** Sets the variable and calls the server with it, for one paste into a terminal. @req FR-MCP-036 AC-1 */
export function connectionCheckBlock(origin: string, token: string): string {
  return `export BGX_TOKEN='${token}'\ncurl ${apiBaseOf(origin)}/sessions ${AUTH_HEADER}`;
}

/** @req FR-MCP-036 AC-5 */
export function guideCommands(origin: string) {
  const sessions = `${apiBaseOf(origin)}/sessions`;
  const post = (path: string, body: string) => `curl -X POST ${sessions}${path} \\\n  ${AUTH_HEADER} \\\n  ${JSON_HEADER} \\\n  -d '${body}'`;
  const get = (path: string) => `curl ${sessions}${path} ${AUTH_HEADER}`;
  return {
    check: get(''),
    named: post('/input', '{"session": "api-server", "prompt": "Run the tests"}'),
    lead: post('/input', '{"prompt": "Summarize the failed build"}'),
    paste: post('/input', '{"session": "api-server", "prompt": "Run the tests", "submit": false}'),
    status: get('/api-server'),
    output: `curl "${sessions}/api-server/output?lines=100" ${AUTH_HEADER}`,
    control: post('/api-server/control', '{"action": "interrupt"}'),
  };
}

export interface ErrorRow { status: number; code: string; meaning: MessageKey }

/** The error codes of the external API, for the guide. @req FR-MCP-036 AC-5 */
export const EXTERNAL_API_ERROR_ROWS: readonly ErrorRow[] = [
  { status: 400, code: 'VALIDATION_ERROR', meaning: 'externalApi.error.validation' },
  { status: 401, code: 'TOKEN_INVALID', meaning: 'externalApi.error.tokenInvalid' },
  { status: 401, code: 'TOKEN_EXPIRED', meaning: 'externalApi.error.tokenExpired' },
  { status: 401, code: 'TOKEN_REVOKED', meaning: 'externalApi.error.tokenRevoked' },
  { status: 403, code: 'SCOPE_DENIED', meaning: 'externalApi.error.scopeDenied' },
  { status: 403, code: 'SESSION_OUT_OF_SCOPE', meaning: 'externalApi.error.outOfScope' },
  { status: 404, code: 'TARGET_NOT_FOUND', meaning: 'externalApi.error.targetNotFound' },
  { status: 409, code: 'AMBIGUOUS_TARGET', meaning: 'externalApi.error.ambiguousTarget' },
  { status: 409, code: 'NO_LEAD_SESSION', meaning: 'externalApi.error.noLead' },
  { status: 409, code: 'TARGET_NOT_LIVE', meaning: 'externalApi.error.targetNotLive' },
  { status: 409, code: 'REPLAY_PENDING', meaning: 'externalApi.error.replayPending' },
  { status: 413, code: 'PROMPT_TOO_LARGE', meaning: 'externalApi.error.promptTooLarge' },
  { status: 429, code: 'RATE_LIMITED', meaning: 'externalApi.error.rateLimited' },
  { status: 502, code: 'DELIVERY_FAILED', meaning: 'externalApi.error.deliveryFailed' },
  { status: 503, code: 'MEMORY_STORE_UNAVAILABLE', meaning: 'externalApi.error.roleStore' },
  { status: 503, code: 'EXTERNAL_API_UNAVAILABLE', meaning: 'externalApi.error.unavailable' },
];

export interface CallFilter {
  /** '' for every token. */
  tokenId: string;
  result: 'all' | 'ok' | 'failed';
}

// @req FR-MCP-036 AC-6
export function filterCalls(calls: readonly ExternalApiCall[], filter: CallFilter): ExternalApiCall[] {
  return calls.filter((call) => (filter.tokenId === '' || call.tokenId === filter.tokenId)
    && (filter.result === 'all' || (filter.result === 'ok') === (call.code === 'OK')));
}
