import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installCatalog } from '../../src/i18n/i18n.ts';
import {
  apiBaseOf,
  connectionCheckBlock,
  createTokenForm,
  EXPIRY_CHOICES,
  EXTERNAL_API_ERROR_ROWS,
  EXTERNAL_API_SCOPES,
  filterCalls,
  formatExternalApiTime,
  formBlocker,
  guideCommands,
  issueInputOf,
  RATE_CHOICES,
  tokenStateOf,
  type ExternalApiCall,
  type ExternalApiToken,
} from '../../src/components/McpControlManager/externalApiModel.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-22T09:00:00.000Z');
const token = (over: Partial<ExternalApiToken> = {}): ExternalApiToken => ({
  id: 't1', name: 'ci', last4: 'abcd', scopes: ['session:input'], workspaceIds: null, expiresAt: null, ratePerMinute: 60,
  createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: null, revokedAt: null, ...over,
});
const call = (over: Partial<ExternalApiCall> = {}): ExternalApiCall => ({
  at: '2026-12-22T09:00:00.000Z', tokenId: 't1', tokenName: 'ci', kind: 'input', status: 202, code: 'OK', sourceIp: '::1', ...over,
});

test('FR-MCP-036 AC-1: a name alone is enough; the rest starts at input, read, 90 days, every session and 60 a minute', () => {
  const form = createTokenForm();
  assert.equal(formBlocker(form, NOW), 'name');
  const named = { ...form, name: ' CI ' };
  assert.equal(formBlocker(named, NOW), null);
  assert.deepEqual(issueInputOf(named, NOW), {
    name: 'CI', scopes: ['session:input', 'session:read'], expiresInDays: 90, workspaceIds: null, ratePerMinute: 60,
  });
});

test('FR-MCP-036 AC-4: no scope, no chosen Workspace or a past date each block the issue with their own reason', () => {
  const form = { ...createTokenForm(), name: 'ci' };
  assert.equal(formBlocker({ ...form, scopes: [] }, NOW), 'scope');
  assert.equal(formBlocker({ ...createTokenForm(), scopes: [] }, NOW), 'scope', 'the scope is said even before a name is typed');
  assert.equal(formBlocker({ ...form, range: 'chosen' }, NOW), 'workspace');
  assert.equal(formBlocker({ ...form, range: 'chosen', workspaceIds: ['w1'] }, NOW), null);
  assert.equal(formBlocker({ ...form, expiry: 'custom' }, NOW), 'date');
  assert.equal(formBlocker({ ...form, expiry: 'custom', expiryDate: '2026-12-21' }, NOW), 'date');
  assert.equal(formBlocker({ ...form, expiry: 'custom', expiryDate: '2126-12-21' }, NOW), 'date');
  const noon = new Date(2026, 11, 22, 12).getTime();
  assert.equal(formBlocker({ ...form, expiry: 'custom', expiryDate: '2026-12-22' }, noon), 'date');
  assert.equal(formBlocker({ ...form, expiry: 'custom', expiryDate: '2026-12-23' }, noon), null);
});

test('FR-MCP-036 AC-4: scopes, expiry and call limit are fixed choices the server takes', () => {
  assert.equal(EXTERNAL_API_SCOPES.join(), 'session:input,session:read,session:control');
  assert.equal(EXPIRY_CHOICES.join(), '7,30,90,365,custom,none');
  const form = { ...createTokenForm(), name: 'ci' };
  assert.equal((['7', '30', '365'] as const).map((expiry) => issueInputOf({ ...form, expiry }, NOW).expiresInDays).join(), '7,30,365');
  assert.equal(RATE_CHOICES.includes(60), true);
  assert.equal(RATE_CHOICES.every((rate) => rate >= 1 && rate <= 600), true);
});

test('FR-MCP-036 AC-4: the choices become the request: no expiry, a date as days, and only the picked Workspaces', () => {
  const form = { ...createTokenForm(), name: 'ci', workspaceIds: ['w1'] };
  assert.equal(issueInputOf({ ...form, expiry: 'none' }, NOW).expiresInDays, null);
  assert.equal(issueInputOf(form, NOW).workspaceIds, null);
  assert.deepEqual(issueInputOf({ ...form, range: 'chosen' }, NOW).workspaceIds, ['w1']);
  const days = issueInputOf({ ...form, expiry: 'custom', expiryDate: '2027-01-01' }, NOW).expiresInDays!;
  const expiresAt = new Date(NOW + days * DAY);
  assert.equal(expiresAt >= new Date(2027, 0, 1), true);
  assert.equal(expiresAt < new Date(2027, 0, 2), true);
});

test('FR-MCP-036 AC-3, FR-I18N-008: a time is written in the language of the UI', () => {
  const at = '2026-12-20T03:04:00.000Z';
  installCatalog('ko', {});
  const korean = formatExternalApiTime(at);
  installCatalog('en', {});
  assert.equal(korean.startsWith('2026'), true, korean);
  assert.equal(formatExternalApiTime(at).startsWith('Dec'), true);
});

test('FR-MCP-036 AC-3: a token is expiring in its last 14 days, then expired, and revoked above all', () => {
  const inDays = (days: number) => new Date(NOW + days * DAY).toISOString();
  assert.deepEqual(tokenStateOf(token(), NOW), { state: 'active' });
  assert.deepEqual(tokenStateOf(token({ expiresAt: inDays(14.5) }), NOW), { state: 'active' });
  assert.deepEqual(tokenStateOf(token({ expiresAt: inDays(14) }), NOW), { state: 'expiring', daysLeft: 14 });
  assert.deepEqual(tokenStateOf(token({ expiresAt: inDays(0.2) }), NOW), { state: 'expiring', daysLeft: 1 });
  assert.deepEqual(tokenStateOf(token({ expiresAt: inDays(0) }), NOW), { state: 'expired' });
  assert.deepEqual(tokenStateOf(token({ expiresAt: inDays(-1), revokedAt: inDays(-2) }), NOW), { state: 'revoked' });
});

test('FR-MCP-036 AC-1 AC-5: the check block sets the variable and calls this server; the guide uses only the variable', () => {
  assert.equal(
    connectionCheckBlock('https://bg.example:2222', 'bgx_x'),
    "export BGX_TOKEN='bgx_x'\ncurl https://bg.example:2222/api/external/v1/sessions -H \"Authorization: Bearer $BGX_TOKEN\"",
  );
  assert.equal(apiBaseOf('https://bg.example:2222'), 'https://bg.example:2222/api/external/v1');
});

test('FR-MCP-036 AC-5: every guide command calls this server with the variable and a request the API takes', () => {
  const requestOf = (command: string) => {
    const url = command.match(/https:\/\/[^\s"]+/)?.[0] ?? '';
    const [address, path] = url.split('/api/external/v1');
    const body = command.match(/-d '([^']*)'/)?.[1];
    assert.equal(address, 'https://bg.example:2222');
    assert.equal(command.includes('-H "Authorization: Bearer $BGX_TOKEN"'), true, command);
    assert.equal(command.includes('bgx_'), false, command);
    assert.equal(command.includes('-X POST'), body !== undefined, command);
    assert.equal(command.includes('Content-Type: application/json'), body !== undefined, command);
    // curl reads the lines as one command only when each but the last ends in a backslash.
    assert.equal(command.split('\n').slice(0, -1).every((line) => line.endsWith(' \\')), true, command);
    return { path, body: body === undefined ? null : JSON.parse(body) as Record<string, unknown> };
  };
  const { check, named, lead, paste, status, output, control, ...rest } = guideCommands('https://bg.example:2222');
  assert.equal(Object.keys(rest).length, 0);
  assert.deepEqual(requestOf(check), { path: '/sessions', body: null });
  assert.deepEqual(requestOf(status), { path: '/sessions/api-server', body: null });
  assert.deepEqual(requestOf(output), { path: '/sessions/api-server/output?lines=100', body: null });
  assert.deepEqual(requestOf(control), { path: '/sessions/api-server/control', body: { action: 'interrupt' } });
  const inputs = [named, lead, paste].map(requestOf);
  assert.equal(inputs.every(({ path, body }) => path === '/sessions/input' && typeof body?.prompt === 'string'), true);
  assert.deepEqual(inputs.map(({ body }) => [body?.session, body?.submit]), [['api-server', undefined], [undefined, undefined], ['api-server', false]]);
});

test('FR-MCP-036 AC-5: the error table has every code the requirements name', () => {
  const rows = EXTERNAL_API_ERROR_ROWS.map((row) => row.status + ' ' + row.code);
  for (const named of [
    '401 TOKEN_INVALID', '401 TOKEN_EXPIRED', '401 TOKEN_REVOKED', '429 RATE_LIMITED', '404 TARGET_NOT_FOUND', '409 AMBIGUOUS_TARGET',
    '409 NO_LEAD_SESSION', '503 MEMORY_STORE_UNAVAILABLE', '403 SESSION_OUT_OF_SCOPE', '409 TARGET_NOT_LIVE', '400 VALIDATION_ERROR',
    '413 PROMPT_TOO_LARGE', '409 REPLAY_PENDING', '403 SCOPE_DENIED',
  ]) assert.equal(rows.includes(named), true, named);
  assert.equal(new Set(EXTERNAL_API_ERROR_ROWS.map((row) => row.meaning)).size, rows.length);
});

test('FR-MCP-036 AC-5: the error table has every code the server answers, and no other', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (path: string) => readFileSync(new URL('../../../server/src/' + path, import.meta.url), 'utf8');
  const api = read('services/externalApi/externalSessionApi.ts');
  const table = api.slice(api.indexOf('const STATUS_OF = {'), api.indexOf('} as const;'));
  const expected = [
    ...[...table.matchAll(/^ {2}([A-Z_]+): (\d+),/gm)].map((m) => m[2] + ' ' + m[1]),
    ...[...read('routes/externalApiRoutes.ts').matchAll(/refusal\((\d+), '([A-Z_]+)'/g)].map((m) => m[1] + ' ' + m[2]),
    '401 TOKEN_INVALID', '401 TOKEN_EXPIRED', '401 TOKEN_REVOKED',
  ];
  // Not for the reader of the guide: a wrong path and a server fault explain themselves.
  const left = new Set(['404 NOT_FOUND', '500 INTERNAL_ERROR']);
  assert.deepEqual(EXTERNAL_API_ERROR_ROWS.map((row) => row.status + ' ' + row.code).sort(), [...new Set(expected)].filter((row) => !left.has(row)).sort());
});

test('FR-MCP-036 AC-6: the record is filtered by token and by result, both at once', () => {
  const calls = [call(), call({ tokenId: 't2' }), call({ status: 404, code: 'TARGET_NOT_FOUND' }), call({ tokenId: 't2', status: 429, code: 'RATE_LIMITED' })];
  const codes = (tokenId: string, result: 'all' | 'ok' | 'failed') => filterCalls(calls, { tokenId, result }).map((one) => one.tokenId + one.code).join();
  assert.equal(filterCalls(calls, { tokenId: '', result: 'all' }).length, 4);
  assert.equal(codes('t2', 'all'), 't2OK,t2RATE_LIMITED');
  assert.equal(codes('', 'failed'), 't1TARGET_NOT_FOUND,t2RATE_LIMITED');
  assert.equal(codes('t1', 'ok'), 't1OK');
});
