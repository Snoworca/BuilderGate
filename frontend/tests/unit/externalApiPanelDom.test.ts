// FR-MCP-036: the "External API" tab of the MCP control dialog under jsdom, over a fake server.
// Runs through test:unit:external-api (tsx + module mocks).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';
import type { ExternalApiCall, ExternalApiClient, ExternalApiIssueInput, ExternalApiToken } from '../../src/components/McpControlManager/externalApiModel.ts';

installJsdomEnvironment();

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const SECRET = 'bgx_' + 'S'.repeat(39) + 'wxyz';
const token = (id: string, over: Partial<ExternalApiToken> = {}): ExternalApiToken => ({
  id, name: 'token-' + id, last4: 'wxyz', scopes: ['session:input', 'session:read'], workspaceIds: null, expiresAt: inDays(60), ratePerMinute: 60,
  createdAt: inDays(-1), lastUsedAt: null, revokedAt: null, ...over,
});

let tokens: ExternalApiToken[] = [];
let calls: ExternalApiCall[] = [];
let issued: ExternalApiIssueInput[] = [];
let requests: string[] = [];
let answerIssue: Promise<void> = Promise.resolve();
let listError: Error | null = null;
const fakeClient: ExternalApiClient = {
  list: async () => {
    if (listError) throw listError;
    return { tokens, workspaces: [{ id: 'w1', name: 'Main' }, { id: 'w2', name: 'Front' }] };
  },
  issue: async (input) => {
    issued.push(input);
    await answerIssue;
    const details = token('new' + issued.length, { name: input.name, scopes: input.scopes });
    tokens = [...tokens, details];
    return { token: SECRET, details };
  },
  rotate: async (id) => { requests.push('rotate ' + id); return { token: SECRET, details: tokens.find((one) => one.id === id)! }; },
  revoke: async (id) => { requests.push('revoke ' + id); tokens = tokens.map((one) => (one.id === id ? { ...one, revokedAt: inDays(0) } : one)); },
  calls: async () => calls,
};
mock.module('../../src/services/api.ts', {
  namedExports: {
    externalApiClient: fakeClient,
    mcpControlApi: {
      getConfig: async () => ({ enabled: true, bindMode: 'loopback', host: '127.0.0.1', port: 3333, transportSecurity: 'none', trustedProxies: [], externalWhitelist: [], allowedOrigins: [], status: 'listening' }),
      listAgents: async () => [], listWebhooks: async () => [], listSessions: async () => ({ sessions: [] }),
      getPeers: async () => { throw new Error('not under test'); },
    },
  },
});
const copied: string[] = [];
let copyWorks = true;
mock.module('../../src/utils/clipboardCopy.ts', {
  namedExports: {
    copyTextToClipboard: async (value: string) => { if (!copyWorks) throw new Error('refused'); copied.push(value); },
    copyPendingTextToClipboard: async () => undefined,
  },
});

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog, t } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { McpControlDialog } = await import('../../src/components/McpControlManager/McpControlDialog.tsx');

let root: ReturnType<typeof createRoot> | null = null;
let closes = 0;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
let setOpen: (open: boolean) => void = () => undefined;
function Host() {
  const [open, change] = React.useState(true);
  setOpen = change;
  return React.createElement(McpControlDialog, { open, onClose: () => { closes += 1; change(false); } });
}
async function openTab(tab = 'external') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(React.createElement(Host)); });
  await settle();
  await goTo(tab);
}
test.afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  tokens = []; calls = []; issued = []; requests = [];
  answerIssue = Promise.resolve();
  listError = null;
  copied.length = 0;
  copyWorks = true;
  closes = 0;
  document.body.replaceChildren();
});

const visible = (element: Element) => !element.closest('[hidden]');
const $$ = <T extends HTMLElement = HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)].filter(visible);
const screen = () => $$('#mcp-control-panel-external').map((one) => one.textContent).join('');
const button = (label: string) => $$<HTMLButtonElement>('button').find((one) => one.textContent === label);
async function press(label: string) {
  const found = button(label);
  assert.equal(found !== undefined, true, 'no button "' + label + '"');
  await act(async () => { found!.click(); });
  await settle();
}
async function clickOn(selector: string) {
  await act(async () => { $$(selector)[0]!.click(); });
  await settle();
}
const goTo = (tab: string) => clickOn('#mcp-control-tab-' + tab);
async function fill(selector: string, value: string) {
  const field = $$<HTMLInputElement>(selector)[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new window.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
  await settle();
}
const inDocument = (text: string) => document.documentElement.outerHTML.includes(text)
  || $$<HTMLInputElement>('input').some((one) => one.value.includes(text));
async function issue() {
  await press(t('externalApi.tokens.new'));
  await fill('#external-api-name', 'CI');
  await press(t('externalApi.form.issue'));
}

test('FR-MCP-036 AC-1: a name and one press show the token, a copy button and one block to paste', async () => {
  await openTab();
  await issue();
  assert.equal(issued.length, 1);
  assert.equal(issued[0].name, 'CI');
  assert.equal($$('[data-testid="external-api-secret"]')[0].textContent, SECRET);
  await press(t('externalApi.reveal.copy'));
  assert.equal(copied[0], SECRET);
  await press(t('externalApi.reveal.copyBlock'));
  assert.equal(copied[1], "export BGX_TOKEN='" + SECRET + "'\ncurl " + window.location.origin + '/api/external/v1/sessions -H "Authorization: Bearer $BGX_TOKEN"');
});

test('FR-MCP-036 AC-1: leaving without a copy asks once, by the button, a tab or the window; staying keeps the token', async () => {
  await openTab();
  await issue();
  const leave = [
    () => press(t('externalApi.reveal.done')),
    () => press(t('externalApi.view.guide')),
    () => goTo('webhooks'),
    () => clickOn('.window-dialog-close'),
  ];
  for (const tryLeaving of leave) {
    await tryLeaving();
    assert.equal(document.body.textContent!.includes(t('externalApi.leave.message')), true);
    await press(t('externalApi.leave.stay'));
    assert.equal(inDocument(SECRET), true);
    assert.equal(closes, 0);
  }
  await goTo('webhooks');
  await press(t('externalApi.leave.go'));
  assert.equal($$('#mcp-control-panel-webhooks').length, 1);
  assert.equal(inDocument(SECRET), false);
});

test('FR-MCP-036 AC-1: a copy that failed does not count as copied', async () => {
  await openTab();
  await issue();
  copyWorks = false;
  await press(t('externalApi.reveal.copy'));
  assert.equal(screen().includes(t('mcp.common.copyFailed')), true);
  await press(t('externalApi.reveal.done'));
  assert.equal(document.body.textContent!.includes(t('externalApi.leave.message')), true);
});

test('FR-MCP-036 AC-2: another tab or closing the window removes a copied token from the page, and it does not come back', async () => {
  await openTab();
  await issue();
  await press(t('externalApi.reveal.copy'));
  await goTo('status');
  assert.equal(inDocument(SECRET), false);
  await goTo('external');
  assert.equal(inDocument(SECRET), false);
  await issue();
  await press(t('externalApi.reveal.copy'));
  await clickOn('.window-dialog-close');
  assert.equal(closes, 1);
  await act(async () => { setOpen(true); });
  await goTo('external');
  assert.equal(inDocument(SECRET), false);
});

test('FR-MCP-036 AC-2: a token that arrives after the user left the tab is not kept', async () => {
  let release = () => undefined as void;
  answerIssue = new Promise((resolve) => { release = resolve; });
  await openTab();
  await issue();
  await goTo('status');
  release();
  await settle();
  assert.equal(inDocument(SECRET), false);
  await goTo('external');
  assert.equal(inDocument(SECRET), false);
  assert.equal(screen().includes('CI'), true);
});

test('FR-MCP-036 AC-3: a row says name, masked value, scopes, range, last use and expiry, and an expiry within 14 days in words', async () => {
  tokens = [
    token('a', { name: 'CI alerts', workspaceIds: ['w2', 'gone'], lastUsedAt: '2026-12-20T03:04:00.000Z', expiresAt: inDays(3) }),
    token('b', { name: 'Forever', expiresAt: null, scopes: ['session:control'] }),
  ];
  await openTab();
  const [first, second] = $$('[data-token-id]').map((one) => one.textContent!);
  for (const part of ['CI alerts', 'bgx_', 'wxyz', 'session:input', 'session:read', 'Front', t('externalApi.range.deleted'), '2026']) {
    assert.equal(first.includes(part), true, part);
  }
  assert.equal(first.includes('Expires in 3 days'), true);
  for (const part of ['session:control', t('externalApi.range.all'), t('externalApi.tokens.neverUsed'), t('externalApi.tokens.noExpiry')]) {
    assert.equal(second.includes(part), true, part);
  }
});

test('FR-MCP-036 AC-3: rotate and revoke act only after the confirmation', async () => {
  tokens = [token('a')];
  await openTab();
  await press(t('externalApi.tokens.rotate'));
  await press(t('common.cancel'));
  await press(t('externalApi.tokens.revoke'));
  await press(t('common.cancel'));
  assert.equal(requests.length, 0);
  await press(t('externalApi.tokens.revoke'));
  await press(t('externalApi.revoke.confirm'));
  assert.equal(requests.join(), 'revoke a');
  const row = $$('[data-token-id="a"]')[0];
  assert.equal(row.closest('details') !== null && row.textContent!.includes(t('externalApi.tokens.revoked')), true);
  tokens = [token('b')];
  await goTo('status');
  await goTo('external');
  await press(t('externalApi.tokens.rotate'));
  await press(t('externalApi.rotate.confirm'));
  assert.equal(requests.join(), 'revoke a,rotate b');
  assert.equal($$('[data-testid="external-api-secret"]')[0].textContent, SECRET);
});

test('FR-MCP-036 AC-4: without a scope the issue button is off and says why; scopes, expiry and Workspaces are only picked', async () => {
  await openTab();
  await press(t('externalApi.tokens.new'));
  await fill('#external-api-name', 'CI');
  assert.equal(button(t('externalApi.form.issue'))!.disabled, false);
  await clickOn('input[name="external-api-scope"][value="session:input"]');
  await clickOn('input[name="external-api-scope"][value="session:read"]');
  assert.equal(button(t('externalApi.form.issue'))!.disabled, true);
  assert.equal(screen().includes(t('externalApi.form.blocked.scope')), true);
  await clickOn('input[name="external-api-scope"][value="session:control"]');
  await clickOn('input[name="external-api-expiry"][value="none"]');
  assert.equal(screen().includes(t('externalApi.form.noExpiryWarning')), true);
  await clickOn('input[name="external-api-range"][value="chosen"]');
  assert.equal(screen().includes(t('externalApi.form.blocked.workspace')), true);
  await clickOn('input[name="external-api-workspace"][value="w2"]');
  assert.equal($$('#mcp-control-panel-external input[type="text"]').length, 1);
  await press(t('externalApi.form.issue'));
  assert.equal(JSON.stringify(issued[0]), JSON.stringify({ name: 'CI', scopes: ['session:control'], expiresInDays: null, workspaceIds: ['w2'], ratePerMinute: 60 }));
});

test('FR-MCP-036 AC-5: the guide shows this server, the variable, the naming rules and the codes, and no token', async () => {
  tokens = [token('a')];
  await openTab();
  await press(t('externalApi.view.guide'));
  const guide = screen();
  for (const part of [window.location.origin + '/api/external/v1', '$BGX_TOKEN', 'NO_LEAD_SESSION', 'AMBIGUOUS_TARGET', 'RATE_LIMITED', t('externalApi.rule.name'), '/control', '/output']) {
    assert.equal(guide.includes(part), true, part);
  }
  assert.equal(guide.includes('bgx_'), false);
});

test('FR-MCP-036 AC-6: the record is filtered by token and result', async () => {
  tokens = [token('a'), token('b')];
  const call = (tokenId: string, over: Partial<ExternalApiCall>): ExternalApiCall => ({
    at: '2026-12-22T01:00:00.000Z', tokenId, tokenName: 'token-' + tokenId, kind: 'input', status: 202, code: 'OK', sourceIp: '10.0.0.9', ...over,
  });
  calls = [
    call('a', { session: { sessionKey: 'k1', name: 'Boss' }, byLead: true, promptPreview: 'run the tests', assignmentId: 'as-1' }),
    call('b', { status: 404, code: 'TARGET_NOT_FOUND' }),
    call('b', { kind: 'output', status: 200, lineCount: 42, session: { sessionKey: 'k2', name: 'Web' } }),
  ];
  await openTab();
  await press(t('externalApi.view.calls'));
  const rows = () => $$('[data-external-call]').map((one) => one.textContent!);
  assert.equal(rows().length, 3);
  for (const part of ['token-a', 'Boss', t('externalApi.calls.byLead'), 'run the tests', 'as-1', '10.0.0.9', '202']) assert.equal(rows()[0].includes(part), true, part);
  assert.equal(rows()[2].includes('42'), true);
  await fill('#external-api-call-token', 'b');
  assert.equal(rows().length, 2);
  await fill('#external-api-call-result', 'failed');
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].includes('TARGET_NOT_FOUND'), true);
});

test('FR-MCP-036 AC-6: the webhook tab recommends the external API for new integrations', async () => {
  await openTab('webhooks');
  assert.equal($$('#mcp-control-panel-webhooks')[0].textContent!.includes(t('externalApi.webhookHint')), true);
});

test('FR-MCP-036 AC-3: a list that cannot be read says why and offers no new token', async () => {
  listError = new Error('store is off');
  await openTab();
  assert.equal(screen().includes('store is off'), true);
  assert.equal(button(t('externalApi.tokens.new')) === undefined, true);
});

test('FR-MCP-036 AC-7: a token that arrives while another view is open brings the token view back and is shown', async () => {
  let release = () => undefined as void;
  answerIssue = new Promise((resolve) => { release = resolve; });
  await openTab();
  await issue();
  await press(t('externalApi.view.guide'));
  release();
  await settle();
  assert.equal($$('[data-testid="external-api-secret"]')[0]?.textContent, SECRET);
  assert.equal(button(t('externalApi.view.tokens'))!.getAttribute('aria-pressed'), 'true');
});

test('OBS-MCP-002 AC-4: a row that stands for several refusals says how many', async () => {
  const refused = { at: '2026-12-22T01:00:00.000Z', tokenId: 'a', tokenName: 'token-a', kind: 'list' as const, status: 401, code: 'TOKEN_REVOKED', sourceIp: '10.0.0.9' };
  calls = [{ ...refused, count: 1500 }, refused];
  await openTab();
  await press(t('externalApi.view.calls'));
  const rows = $$('[data-external-call]').map((one) => one.textContent!);
  assert.equal(rows.map((row) => row.includes('times')).join(), 'true,false');
  assert.equal(rows[0].includes('1500 times'), true);
});
