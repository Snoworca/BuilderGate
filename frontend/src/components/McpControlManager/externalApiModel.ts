// FR-MCP-036: the values behind the "External API" tab, without React or the network.
import { activeLanguage, type MessageKey } from '../../i18n/i18n.ts';

const DAY_MS = 86_400_000;
/** The longest expiry the server takes. */
const MAX_EXPIRY_DAYS = 3650;
const EXPIRING_SOON_DAYS = 14;

export type ExternalApiScope = 'session:input' | 'session:read' | 'session:control';
export const EXTERNAL_API_SCOPES: readonly ExternalApiScope[] = ['session:input', 'session:read', 'session:control'];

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
  /** How many refusals the row stands for, when more than one. */
  count?: number;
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

export type ExpiryChoice = '7' | '30' | '90' | '365' | 'custom' | 'none';
export const EXPIRY_CHOICES: readonly ExpiryChoice[] = ['7', '30', '90', '365', 'custom', 'none'];
export const RATE_CHOICES: readonly number[] = [10, 30, 60, 120, 300, 600];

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

/** What still keeps the token from being issued. The name comes last: until it is typed it would hide every other reason. @req FR-MCP-036 AC-4 */
export function formBlocker(form: TokenForm, now: number): 'name' | 'scope' | 'date' | 'workspace' | null {
  if (form.scopes.length === 0) return 'scope';
  if (form.expiry === 'custom' && !isIssuable(daysUntilEndOf(form.expiryDate, now))) return 'date';
  if (form.range === 'chosen' && form.workspaceIds.length === 0) return 'workspace';
  if (form.name.trim() === '') return 'name';
  return null;
}

/** @req FR-MCP-036 AC-1 AC-4 */
export function issueInputOf(form: TokenForm, now: number): ExternalApiIssueInput {
  const { name, scopes, range, workspaceIds, ratePerMinute } = form;
  return { name: name.trim(), scopes, expiresInDays: expiryDaysOf(form, now), workspaceIds: range === 'chosen' ? workspaceIds : null, ratePerMinute };
}

function expiryDaysOf({ expiry, expiryDate }: TokenForm, now: number): number | null {
  switch (expiry) {
    case 'none': return null;
    case 'custom': return daysUntilEndOf(expiryDate, now);
    default: return Number(expiry);
  }
}

/** The server counts whole days from now, so the token ends within the chosen day. NaN without a date. */
function daysUntilEndOf(date: string, now: number): number {
  return Math.floor((new Date(`${date}T23:59:59`).getTime() - now) / DAY_MS);
}

function isIssuable(days: number): boolean {
  return days >= 1 && days <= MAX_EXPIRY_DAYS;
}

export type TokenState = { state: 'active' | 'expired' | 'revoked' } | { state: 'expiring'; daysLeft: number };

/** @req FR-MCP-036 AC-3 */
export function tokenStateOf({ revokedAt, expiresAt }: ExternalApiToken, now: number): TokenState {
  if (revokedAt !== null) return { state: 'revoked' };
  if (expiresAt === null) return { state: 'active' };
  const daysLeft = Math.ceil((Date.parse(expiresAt) - now) / DAY_MS);
  if (daysLeft <= 0) return { state: 'expired' };
  return daysLeft <= EXPIRING_SOON_DAYS ? { state: 'expiring', daysLeft } : { state: 'active' };
}

/** @req FR-I18N-008 */
export function formatExternalApiTime(at: string): string {
  return new Date(at).toLocaleString(activeLanguage(), { dateStyle: 'medium', timeStyle: 'short' });
}

export function apiBaseOf(origin: string): string {
  return `${origin}/api/external/v1`;
}

/** Only the variable, so a command can be shared. */
const WITH_TOKEN = '-H "Authorization: Bearer $BGX_TOKEN"';

function getCommand(origin: string, path: string): string {
  // Quoted: a shell reads the ? of a query as a file pattern.
  const url = `${apiBaseOf(origin)}${path}`;
  return `curl ${path.includes('?') ? `"${url}"` : url} ${WITH_TOKEN}`;
}

function postCommand(origin: string, path: string, body: Record<string, unknown>): string {
  return [
    `curl -X POST ${apiBaseOf(origin)}${path}`,
    `  ${WITH_TOKEN}`,
    '  -H "Content-Type: application/json"',
    `  -d '${JSON.stringify(body)}'`,
  ].join(' \\\n');
}

/** Sets the variable and lists the sessions with it, in one paste. @req FR-MCP-036 AC-1 */
export function connectionCheckBlock(origin: string, token: string): string {
  return `export BGX_TOKEN='${token}'\n${getCommand(origin, '/sessions')}`;
}

/** @req FR-MCP-036 AC-5 */
export function guideCommands(origin: string) {
  const session = 'api-server';
  const prompt = 'Run the tests';
  return {
    check: getCommand(origin, '/sessions'),
    named: postCommand(origin, '/sessions/input', { session, prompt }),
    lead: postCommand(origin, '/sessions/input', { prompt }),
    paste: postCommand(origin, '/sessions/input', { session, prompt, submit: false }),
    status: getCommand(origin, `/sessions/${session}`),
    output: getCommand(origin, `/sessions/${session}/output?lines=100`),
    control: postCommand(origin, `/sessions/${session}/control`, { action: 'interrupt' }),
  };
}

export interface ErrorRow { status: number; code: string; meaning: MessageKey }

/** What each refusal means, in the order of its status. @req FR-MCP-036 AC-5 */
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

/** @req FR-MCP-036 AC-6 */
export function filterCalls(calls: readonly ExternalApiCall[], { tokenId, result }: CallFilter): ExternalApiCall[] {
  const ofToken = tokenId === '' ? [...calls] : calls.filter((call) => call.tokenId === tokenId);
  if (result === 'all') return ofToken;
  return ofToken.filter((call) => (call.code === 'OK') === (result === 'ok'));
}
