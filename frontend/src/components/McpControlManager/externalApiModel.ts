// FR-MCP-036: the values behind the "External API" tab, without React or the network.
import type { MessageKey } from '../../i18n/i18n.ts';

export type ExternalApiScope = 'session:input' | 'session:read' | 'session:control';
export const EXTERNAL_API_SCOPES: readonly ExternalApiScope[] = [];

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

export type ExpiryChoice = '7' | '30' | '90' | '365' | 'custom' | 'none';
export const EXPIRY_CHOICES: readonly ExpiryChoice[] = [];
export const RATE_CHOICES: readonly number[] = [];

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
  return { name: '', scopes: [], expiry: '7', expiryDate: '', range: 'chosen', workspaceIds: [], ratePerMinute: 0 };
}

export function formBlocker(_form: TokenForm, _now: number): 'name' | 'scope' | 'date' | 'workspace' | null {
  return null;
}

export function issueInputOf(_form: TokenForm, _now: number): ExternalApiIssueInput {
  return { name: '', scopes: [], expiresInDays: 0, workspaceIds: [], ratePerMinute: 0 };
}

export type TokenState = { state: 'active' | 'expired' | 'revoked' } | { state: 'expiring'; daysLeft: number };

export function tokenStateOf(_token: ExternalApiToken, _now: number): TokenState {
  return { state: 'active' };
}

export function formatExternalApiTime(_at: string): string {
  return '';
}

export function apiBaseOf(_origin: string): string {
  return '';
}

export function connectionCheckBlock(_origin: string, _token: string): string {
  return '';
}

export function guideCommands(_origin: string) {
  return { check: '', named: '', lead: '', paste: '', status: '', output: '', control: '' };
}

export interface ErrorRow { status: number; code: string; meaning: MessageKey }

export const EXTERNAL_API_ERROR_ROWS: readonly ErrorRow[] = [];

export interface CallFilter {
  /** '' for every token. */
  tokenId: string;
  result: 'all' | 'ok' | 'failed';
}

export function filterCalls(_calls: readonly ExternalApiCall[], _filter: CallFilter): ExternalApiCall[] {
  return [];
}
