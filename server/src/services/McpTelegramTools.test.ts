// FR-TGS-005, SEC-TGS-001 AC-5: buildergate.telegram.send, the report of a session to the user's Telegram chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { takesServerArgument } from './McpFederation.js';
import { getDefaultMcpSessionScopes, getFixedMcpAccessKeyScopes } from './McpSecurityContract.js';
import type { McpTelegramControl } from './McpTelegramTools.js';
import { BUILDERGATE_MCP_TOOL_NAMES, createMcpToolService } from './McpToolService.js';

type Rec = Record<string, unknown>;
const TOOL = 'buildergate.telegram.send';

function harness(answer: Awaited<ReturnType<McpTelegramControl['report']>> = { ok: true, sent: true, shortened: false, replied: true }) {
  const reports: unknown[] = [];
  const audits: unknown[] = [];
  const tools = createMcpToolService({
    telegramControl: { report: async (sessionKey: string, input: unknown) => { reports.push([sessionKey, input]); return answer; } },
    audit: (event: unknown) => { audits.push(event); },
  } as never) as { callTool: (request: unknown) => Promise<Rec>; listTools: () => { tools: Rec[] } };
  return {
    reports, audits, tools,
    call: (args: Rec, actor: Rec = { type: 'mcp-session', sessionKey: 'api', scopes: getDefaultMcpSessionScopes() }) => tools.callTool({ name: TOOL, arguments: args, actor }),
  };
}

test('FR-TGS-005 AC-1 AC-2: the report goes out for the calling session, never for one named in the arguments', async () => {
  const h = harness();
  assert.deepEqual(await h.call({ text: '찾았습니다', replyTo: '7', sessionKey: 'lead', from: '총괄' }), { ok: true, sent: true, shortened: false, replied: true });
  assert.deepEqual(await h.call({ text: '먼저 보고' }), { ok: true, sent: true, shortened: false, replied: true });
  assert.deepEqual(h.reports, [['api', { text: '찾았습니다', replyTo: '7' }], ['api', { text: '먼저 보고', replyTo: undefined }]]);
});

test('FR-TGS-005 AC-3 AC-4 AC-6: why nothing was sent, or that the end was left out, is told to the agent', async () => {
  for (const code of ['TELEGRAM_SESSION_CHAT_OFF', 'TELEGRAM_SESSION_NOT_ALLOWED', 'TELEGRAM_NOT_CONNECTED', 'TELEGRAM_RATE_LIMITED', 'TELEGRAM_TEXT_EMPTY', 'TELEGRAM_SEND_FAILED'] as const) {
    const refused = await harness({ ok: false, code }).call({ text: 'x' });
    assert.deepEqual([refused.ok, refused.code, String(refused.message).length > 20], [false, code, true]);
  }
  assert.equal((await harness({ ok: true, sent: true, shortened: true, replied: false }).call({ text: 'x' })).shortened, true);
});

test('FR-TGS-005 AC-3: a connection that names no session, a missing text and a missing scope are refused', async () => {
  const h = harness();
  assert.equal((await h.call({ text: 'x' }, { type: 'api-key', scopes: getDefaultMcpSessionScopes() })).code, 'UNBOUND_ACTOR');
  assert.equal((await h.call({ text: 'x' }, { type: 'api-key', scopes: getFixedMcpAccessKeyScopes() })).ok, false);
  assert.equal((await h.call({ text: 'x' }, { type: 'mcp-session', sessionKey: 'api', scopes: [] })).code, 'INVALID_SCOPE');
  assert.equal((await h.call({ text: 5 })).code, 'VALIDATION_ERROR');
  assert.deepEqual(h.reports, []);
});

test('SEC-TGS-001 AC-5: the one Telegram tool reports only; it takes no switch, permission, chat or server', () => {
  assert.deepEqual(BUILDERGATE_MCP_TOOL_NAMES.filter((name) => /telegram/i.test(name)), [TOOL]);
  const tool = harness().tools.listTools().tools.find(({ name }) => name === TOOL);
  assert.deepEqual(Object.keys((tool?.inputSchema as { properties: Rec }).properties), ['text', 'replyTo', 'files']);
  assert.match(String(tool?.description), /phone[\s\S]*short[\s\S]*secret/);
  assert.equal(takesServerArgument(TOOL), false);
});

test('SEC-TGS-001 AC-6: the audit of the tool holds no text', async () => {
  const h = harness();
  await h.call({ text: 'BODY-SECRET', files: ['BODY-SECRET.pdf'] });
  assert.equal(h.audits.length, 1);
  assert.doesNotMatch(JSON.stringify(h.audits), /BODY-SECRET/);
});

test('FR-TGS-007 AC-1 AC-4: one to five paths go with the text; anything else is refused before the session chat is asked', async () => {
  const h = harness();
  await h.call({ text: 'x', files: ['a.pdf', 'b.png'] });
  assert.deepEqual(h.reports, [['api', { text: 'x', replyTo: undefined, files: ['a.pdf', 'b.png'] }]]);
  for (const files of ['a.pdf', [], [5], ['']]) assert.equal((await h.call({ text: 'x', files })).code, 'VALIDATION_ERROR');
  const many = await h.call({ text: 'x', files: ['1', '2', '3', '4', '5', '6'] });
  assert.deepEqual([many.code, /At most 5 files/.test(String(many.message))], ['TELEGRAM_TOO_MANY_FILES', true]);
  assert.equal(h.reports.length, 1);
});

test('FR-TGS-007 AC-4 AC-5: a refusal names the file and what to do, and a part that went is named too', async () => {
  for (const [reason, words] of [['TYPE', /type/], ['OUTSIDE', /outside/], ['TOO_LARGE', /50 MB/], ['PRIVATE_KEY', /secret key/], ['NOT_FOUND', /no such file/i], ['EMPTY', /empty/], ['UNREADABLE', /could not be read/]] as const) {
    const refused = await harness({ ok: false, code: 'TELEGRAM_FILE_REFUSED', file: 'r.pdf', reason }).call({ text: 'x', files: ['r.pdf'] });
    assert.match(String(refused.message), /^r\.pdf: .*Nothing was sent/);
    assert.match(String(refused.message), words);
  }
  assert.match(String((await harness({ ok: false, code: 'TELEGRAM_FILES_OFF' }).call({ text: 'x', files: ['a.pdf'] })).message), /off\. Nothing was sent/);
  const part = await harness({ ok: false, code: 'TELEGRAM_FILES_NOT_SENT', sent: ['a.pdf'], notSent: ['b.pdf'] }).call({ text: 'x', files: ['a.pdf', 'b.pdf'] });
  assert.match(String(part.message), /Sent: the text, a\.pdf\. Not sent: b\.pdf\./);
  assert.match(String((await harness({ ok: false, code: 'TELEGRAM_SEND_UNSURE' }).call({ text: 'x' })).message), /text may have arrived[\s\S]*Ask the user before you send it again/);
  const unsure = await harness({ ok: false, code: 'TELEGRAM_FILES_NOT_SENT', sent: [], notSent: ['c.pdf'], unsure: ['b.pdf'] }).call({ text: 'x', files: ['b.pdf', 'c.pdf'] });
  assert.match(String(unsure.message), /Not sent: c\.pdf\. No answer, so it may have arrived: b\.pdf; ask the user before you send it again\./);
});

test('FR-TGS-007 AC-6: the tool says how a page must be made to show on a phone, and what must not be sent', () => {
  const tool = harness().tools.listTools().tools.find(({ name }) => name === TOOL);
  assert.match(String(tool?.description), /HTML one single file with its pictures and styles inside[\s\S]*no secrets, personal data or source code/);
  assert.match(String(tool?.description), /inside of a PDF or an Office file is not checked/);
  assert.match(String(tool?.description), /got no answer in time[\s\S]*may have arrived[\s\S]*ask the user/i);
});
