// IR-DEC-002: buildergate.decision.request over MCP, against a real DecisionService on an in-memory database and an
// injected web origin and screen count (C-009: the calls need no network or clock; only the AC-11 scan reads source files).
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { createMcpToolService } from './McpToolService.js';
import { getDefaultMcpSessionScopes, getFixedMcpAccessKeyScopes } from './McpSecurityContract.js';
import { takesServerArgument } from './McpFederation.js';
import type { McpPeerLinks } from './McpPeerTools.js';
import {
  MCP_DECISION_TOOL_NAMES,
  connectedScreenCount,
  createDecisionWebOrigin,
  rememberAuthenticatedOrigin,
  type McpDecisionControl,
} from './McpDecisionTools.js';
import { openDecisionDatabase } from './decision/decisionDatabase.js';
import { DecisionService } from './decision/DecisionService.js';
import { decisionSkill, decisionSkillCandidates, loadDecisionSkill } from './decision/decisionSkill.js';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';
import type { DecisionExportWriter } from './decision/decisionExportWriter.js';

type Rec = Record<string, unknown>;

const START = new Date('2026-12-02T00:00:00.000Z');
const GUIDE = 'buildergate.decision.guide';
const WEB_ORIGIN = 'https://bg.example:2002';
const MCP_LISTENER_ORIGIN = 'http://127.0.0.1:23333';
/** The arguments that carry a part of the request body (IR-DEC-002 AC-10): items, options, background, operations on them. */
const BODY_ARGUMENTS = ['items', 'options', 'background', 'backgroundHtml', 'operations'];

const sessionActor = (sessionKey = 'key-a'): Rec => ({ type: 'mcp-session', sessionKey, scopes: getDefaultMcpSessionScopes() });

interface Harness {
  call: (name: string, args?: Rec, actor?: Rec) => Promise<Rec>;
  listTools: () => Rec;
  service: DecisionService;
  changed: string[];
  storeOff: () => void;
  db: SqliteDatabase;
  audits: Rec[];
  setNow: (at: Date) => void;
  closeSession: (sessionKey: string) => void;
  /** What the fake export writer was handed. */
  written: Array<{ sessionKey: string; fileName: string; html: string }>;
}

async function harness(control: Partial<McpDecisionControl> = {}, deps: Rec = {}): Promise<Harness> {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  const changed: string[] = [];
  const audits: Rec[] = [];
  let now = START;
  const closed = new Set<string>();
  const written: Harness['written'] = [];
  const exportWriter: DecisionExportWriter = {
    write: async (input) => {
      written.push({ ...input });
      return { ok: true, path: '/work/a/.buildergate/mcp-docs/' + input.fileName, relativePath: '.buildergate/mcp-docs/' + input.fileName, bytes: Buffer.byteLength(input.html, 'utf8') };
    },
  };
  const service = new DecisionService({
    db,
    clock: { now: () => now },
    paster: { paste: async () => ({ ok: false, reason: 'no terminal in this test' }) },
    notifier: { changed: (id) => changed.push(id) },
    sessions: { isOpen: (sessionKey) => !closed.has(sessionKey) },
  });
  let on = true;
  const tools = createMcpToolService({
    decisionControl: {
      service: () => (on ? service : undefined),
      webOrigin: () => WEB_ORIGIN,
      openClients: () => 3,
      exportWriter,
      ...control,
    },
    listSessions: () => [{ sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a', agentKind: 'claude', workspaceId: 'ws-1', cwd: '/work/a' }],
    mcpOrigin: () => MCP_LISTENER_ORIGIN,
    audit: (event: Rec) => { audits.push(event); },
    ...deps,
  } as Parameters<typeof createMcpToolService>[0]) as { callTool: (request: unknown) => Promise<Rec>; listTools: () => Rec };
  return {
    call: (name, args = {}, actor = sessionActor()) => tools.callTool({ name, arguments: args, actor, origin: MCP_LISTENER_ORIGIN }),
    listTools: () => tools.listTools(),
    service,
    changed,
    storeOff: () => { on = false; },
    db,
    audits,
    setNow: (at) => { now = at; },
    closeSession: (sessionKey) => { closed.add(sessionKey); },
    written,
  };
}

const option = (key: string, label = key): Rec => ({ key, label });

const minimal = (title = 'Login persistence'): Rec => ({
  title,
  items: [{ title: 'Token store', type: 'single', options: [option('cookie', 'Cookie'), option('local', 'Local storage')] }],
});

function storedCount(service: DecisionService): number {
  const listed = service.list('all');
  assert.equal(listed.ok, true);
  return (listed as { decisions: unknown[] }).decisions.length;
}

/** The example request of design §5.1 (docs/design/2026-12-02.decision-request.html), verbatim. */
const DESIGN_EXAMPLE: Rec = {
  title: '로그인 유지 방식',
  lang: 'ko',
  background: '새로고침하면 로그인이 풀린다는 이슈 #212 를 고치는 중입니다.\n\n| 방식 | 새로고침 뒤 유지 | 고칠 곳 |\n|---|---|---|\n| httpOnly 쿠키 | 예 | 서버 3곳, 프런트 1곳 |\n| localStorage | 예 | 프런트 1곳 |\n\n```mermaid\nflowchart LR\n  A[브라우저 새로고침] -->|쿠키가 함께 감| B[서버: 쿠키 확인] -->|세션 유효| C[로그인 유지]\n```',
  references: [
    {
      key: 'FR-AUTH-012 AC-2',
      title: '새로고침해도 로그인이 유지된다',
      body: 'WHEN 사용자가 페이지를 새로고침하면 THE SYSTEM SHALL 다시 로그인을 요구하지 않는다.',
      source: 'docs/spec/12.auth.srs.md',
    },
  ],
  items: [
    {
      key: 'token-store', type: 'single',
      title: '토큰 보관 위치',
      question: '로그인 토큰을 브라우저 어디에 둘까요?',
      detail: '(선택) 접어 두는 상세 마크다운. 표와 mermaid 가능',
      options: [
        {
          key: '가', label: 'httpOnly 쿠키',
          description: '서버가 Set-Cookie 로 내려 주고 스크립트는 읽지 못합니다.',
          pros: ['스크립트가 토큰을 읽지 못함', '새로고침 뒤에도 유지'],
          cons: ['CSRF 방어 추가 필요(서버 3곳)'],
          recommended: true,
          recommendReason: '토큰을 훔칠 수 없고 AC-2·AC-3 을 함께 닫을 수 있음',
        },
        { key: '나', label: 'localStorage', pros: ['수정 1곳'], cons: ['XSS 에 약함'] },
        { key: '다', label: '하지 않는다', kind: 'decline' },
      ],
      allowOther: true,
    },
    {
      key: 'ac-scope', type: 'multiple', min: 1,
      title: '이번에 함께 넣을 AC',
      question: '어느 AC 까지 이번 변경에 넣을까요?',
      options: [
        { key: 'AC-2', label: '새로고침해도 로그인이 유지된다', recommended: true },
        { key: 'AC-5', label: '다른 기기에서 로그아웃시킬 수 있다', cons: ['세션 표 필요(2일)'] },
      ],
    },
    {
      key: 'expire-copy', type: 'text',
      title: '만료 안내 문구',
      question: '7일 만료로 로그인이 풀렸을 때 보일 문구를 적어 주세요.',
      placeholder: '오랫동안 사용하지 않아 로그아웃되었습니다.',
      maxLength: 80,
    },
  ],
  replaces: 'DR-0040',
};

test('IR-DEC-002 AC-1 IR-DEC-004 AC-1: tools/list lists every decision tool, buildergate.decision.ack, buildergate.decision.revise and buildergate.decision.search included, each input schema closed with additionalProperties false', async () => {
  const { listTools } = await harness();
  const tools = listTools().tools as Rec[];
  const expected = [
    'buildergate.decision.request',
    'buildergate.decision.get',
    'buildergate.decision.list',
    'buildergate.decision.cancel',
    'buildergate.decision.guide',
    'buildergate.decision.explain',
    'buildergate.decision.export',
    'buildergate.decision.import',
    'buildergate.decision.ack',
    'buildergate.decision.revise',
    'buildergate.decision.search',
  ];
  assert.deepEqual([...MCP_DECISION_TOOL_NAMES].sort(), [...expected].sort());
  for (const name of expected) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, name + ' is listed');
    const schema = tool.inputSchema as Rec;
    assert.equal(schema.type, 'object', name);
    assert.equal(schema.additionalProperties, false, name);
    assert.equal(typeof tool.description, 'string', name);
    assert.notEqual(tool.description, name, name + ' has a description of its own');
  }
});

// @req IR-DEC-002 AC-10
test('IR-DEC-002 AC-10: the tool list has no tool that waits for the answer or decides for the user, no decision.update, and buildergate.decision.revise is the only tool that edits the body of a request', async () => {
  const { listTools } = await harness();
  const tools = listTools().tools as Rec[];
  const names = tools.map((tool) => String(tool.name)).filter((name) => /decision|decide/i.test(name));
  assert.ok(names.length > 0, 'the decision tools are listed, so the check below is not vacuous');
  assert.deepEqual(names.sort(), [...MCP_DECISION_TOOL_NAMES].sort());
  for (const name of names) {
    assert.doesNotMatch(name, /update|edit|wait|await|answer|submit|decide|choose|select/, name);
  }
  assert.equal(names.includes('buildergate.decision.update'), false, 'there is no decision.update');
  // A tool edits the body of a request when it names an existing request (id) and takes a body part: the items, the
  // options, the background, or operations on them. decision.request takes body parts but names no existing request.
  // Every tool of the MCP tool list is looked at, not only the decision tools.
  for (const tool of tools) assert.doesNotMatch(String(tool.name), /wait|answer|submit|decide|choose|select/i, String(tool.name));
  const bodyEditors = (listed: Rec[]): string[] => listed
    .filter((tool) => {
      const properties = Object.keys(((tool.inputSchema as Rec).properties ?? {}) as Rec);
      return properties.includes('id') && properties.some((property) => BODY_ARGUMENTS.includes(property));
    })
    .map((tool) => String(tool.name))
    .sort();
  assert.equal(JSON.stringify(bodyEditors(tools)), JSON.stringify(['buildergate.decision.revise']));
  for (const name of ['buildergate.decision.amend', 'buildergate.request.amend']) {
    const secondEditor: Rec = { name, inputSchema: { type: 'object', properties: { id: {}, items: {} } } };
    assert.equal(bodyEditors([...tools, secondEditor]).length, 2, 'a second tool that takes an id and a body part would be caught: ' + name);
  }
  const reviseSchema = (tools.find((tool) => tool.name === 'buildergate.decision.revise') as Rec).inputSchema as Rec;
  assert.equal(JSON.stringify([...(reviseSchema.required as string[])].sort()), JSON.stringify(['id', 'operations', 'reason']));
  const operations = String(((reviseSchema.properties as Rec).operations as Rec).description);
  for (const op of ['addOptions', 'editOption', 'removeOption', 'addItems', 'editItem', 'editBackground']) {
    assert.equal(operations.includes('"' + op + '"'), true, 'revise describes the body operation ' + op);
  }
  // No argument turns a tool into one that waits or decides. The peer-link argument server is SEC-DEC-001 AC-4's concern.
  const expectedArguments: Record<string, string[]> = {
    'buildergate.decision.request': ['background', 'backgroundHtml', 'followUp', 'items', 'lang', 'references', 'replaces', 'title'],
    'buildergate.decision.get': ['id', 'includeVersions'],
    'buildergate.decision.list': ['status'],
    'buildergate.decision.cancel': ['id', 'reason'],
    'buildergate.decision.guide': [],
    'buildergate.decision.explain': ['id', 'item', 'markdown', 'question', 'references'],
    'buildergate.decision.export': ['id', 'lang', 'theme'],
    'buildergate.decision.import': ['id', 'result'],
    'buildergate.decision.ack': ['id', 'note'],
    'buildergate.decision.revise': ['explanation', 'id', 'operations', 'reason'],
    'buildergate.decision.search': ['limit', 'query', 'requesterSessionKey', 'since', 'status', 'until', 'workspace'],
  };
  for (const name of names) {
    const properties = Object.keys(((tools.find((tool) => tool.name === name) as Rec).inputSchema as Rec).properties as Rec)
      .filter((property) => property !== 'server');
    assert.deepEqual(properties.sort(), expectedArguments[name], name);
  }
});

test('IR-DEC-002 AC-2: a failing decision tool returns {ok:false, code} as the result instead of throwing', async () => {
  const off = await harness();
  off.storeOff();
  const unavailable = await off.call('buildergate.decision.request', minimal());
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, 'MCP_DECISION_STORE_UNAVAILABLE');

  const throwing = await harness({
    service: () => ({ register: () => { throw new Error('disk on fire'); } }) as unknown as DecisionService,
  });
  const thrown = await throwing.call('buildergate.decision.request', minimal());
  assert.equal(thrown.ok, false);
  assert.equal(typeof thrown.code, 'string');

  const { call } = await harness();
  const missing = await call('buildergate.decision.get', { id: 'DR-0999' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'DECISION_NOT_FOUND');
});

test('IR-DEC-002 AC-3: decision.request accepts every field of the request format', async () => {
  const { call, service } = await harness();
  const first = await call('buildergate.decision.request', minimal('Earlier'));
  assert.equal(first.ok, true, JSON.stringify(first));
  const full: Rec = {
    title: 'Every field',
    lang: 'en',
    background: 'Some **markdown**.',
    references: [{ key: 'AC-2', title: 'Stays signed in', body: 'WHEN reloaded THE SYSTEM SHALL keep the login.', source: 'docs/spec/12.auth.srs.md' }],
    items: [
      {
        key: 'store', type: 'single', title: 'Store', question: 'Where?', detail: 'More _detail_.', allowOther: false,
        options: [
          { key: 'a', label: 'Cookie', description: 'Set by the server.', pros: ['safe'], cons: ['CSRF'], recommended: true, recommendReason: 'Safest.' },
          { key: 'b', label: 'Do nothing', kind: 'decline' },
        ],
      },
      { key: 'scope', type: 'multiple', title: 'Scope', min: 1, max: 2, options: [option('x'), option('y'), option('z')] },
      { key: 'copy', type: 'text', title: 'Copy', placeholder: 'Type here', maxLength: 80 },
    ],
    replaces: first.id,
  };
  const answer = await call('buildergate.decision.request', full);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const stored = service.get(String(answer.id));
  assert.equal(stored.ok, true);
  assert.deepEqual((stored as { decision: { request: unknown } }).decision.request, full);

  const noAllowOther = await call('buildergate.decision.request', minimal('allowOther left out'));
  assert.equal(noAllowOther.ok, true, 'allowOther is optional (default true)');
});

// @req IR-DEC-002 AC-3 AC-15
test('IR-DEC-002 AC-3 AC-15: the request schema describes an optional backgroundHtml string and still refuses unknown fields', async () => {
  const { listTools } = await harness();
  const tool = (listTools().tools as Rec[]).find((entry) => entry.name === 'buildergate.decision.request') as Rec;
  const schema = tool.inputSchema as Rec;
  assert.equal(schema.additionalProperties, false);
  const property = (schema.properties as Rec).backgroundHtml as Rec;
  assert.equal(property?.type, 'string');
  assert.match(String(property.description), /HTML/);
  assert.ok(!(schema.required as string[]).includes('backgroundHtml'), 'optional');
});

// @req IR-DEC-002 AC-15
test('IR-DEC-002 AC-15: backgroundHtml up to 131,072 UTF-8 bytes is stored unchanged and is not checked as a markdown field', async () => {
  const { call, service } = await harness();
  // Read as markdown this would break the 20,000-character and 3,000-line limits of a markdown field.
  const html = '<style>td{color:red}</style>\n<table><tr><td onclick="x()">a &amp; b</td></tr></table>\n' + '- not a list\n'.repeat(3_500);
  const answer = await call('buildergate.decision.request', { ...minimal(), background: 'Short **markdown**.', backgroundHtml: html });
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
  const stored = service.get(String(answer.id));
  assert.equal((stored as { decision: { request: Rec } }).decision.request.backgroundHtml, html);
  const full = await call('buildergate.decision.request', { ...minimal('at the limit'), backgroundHtml: 'a'.repeat(131_072) });
  assert.equal(full.ok, true, 'exactly 131,072 bytes');
});

// @req IR-DEC-002 AC-15
test('IR-DEC-002 AC-15: backgroundHtml over 131,072 UTF-8 bytes answers DECISION_TOO_LARGE, a non-string or NUL answers DECISION_INVALID, and nothing is stored', async () => {
  const { call, service } = await harness();
  const before = storedCount(service);
  // 131,072 characters, one of them two bytes: counted in bytes, not characters.
  const over = await call('buildergate.decision.request', { ...minimal(), backgroundHtml: 'a'.repeat(131_071) + 'é' });
  assert.equal(over.ok, false);
  assert.equal(over.code, 'DECISION_TOO_LARGE');
  assert.equal(over.field, 'backgroundHtml');
  assert.equal(over.limit, 131_072);
  for (const value of [42, null, ['<p>x</p>'], { html: 'x' }, true, '<p>a\u0000b</p>']) {
    const refused = await call('buildergate.decision.request', { ...minimal(), backgroundHtml: value });
    assert.equal(refused.ok, false, JSON.stringify(value));
    assert.equal(refused.code, 'DECISION_INVALID', JSON.stringify(value));
    assert.equal(refused.path, 'backgroundHtml', JSON.stringify(value));
  }
  // Within its own limit, but counted inside the 256 KB of the whole request.
  const total = await call('buildergate.decision.request', {
    title: 't', backgroundHtml: 'a'.repeat(131_072),
    items: Array.from({ length: 7 }, (_, n) => ({ title: 'i' + n, type: 'text', detail: 'y'.repeat(19_000) })),
  });
  assert.equal(total.code, 'DECISION_TOO_LARGE');
  assert.equal(total.field, 'request');
  assert.equal(storedCount(service), before);
});

// @req IR-DEC-002 AC-3
test('IR-DEC-002 AC-3: the request schema describes an optional followUp string of at most 500 characters', async () => {
  const { listTools } = await harness();
  const tool = (listTools().tools as Rec[]).find((entry) => entry.name === 'buildergate.decision.request') as Rec;
  const schema = tool.inputSchema as Rec;
  assert.equal(schema.additionalProperties, false);
  const property = (schema.properties as Rec).followUp as Rec;
  assert.equal(property?.type, 'string');
  assert.equal(property.maxLength, 500);
  assert.equal(typeof property.description, 'string');
  assert.equal((schema.required as string[]).includes('followUp'), false, 'optional');
});

// @req IR-DEC-002 AC-3
test('IR-DEC-002 AC-3: an accepted followUp is stored inside the request and decision.get returns it as sent', async () => {
  const { call, service } = await harness();
  const followUp = 'Once decided, I will switch the token store and rerun the login tests.';
  const answer = await call('buildergate.decision.request', { ...minimal(), followUp });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const stored = service.get(String(answer.id));
  assert.equal(stored.ok, true);
  assert.equal((stored as { decision: { request: Rec } }).decision.request.followUp, followUp);
  const read = await call('buildergate.decision.get', { id: answer.id });
  assert.equal(read.ok, true);
  assert.equal((read.request as Rec).followUp, followUp);

  const without = await call('buildergate.decision.request', minimal('no follow-up'));
  assert.equal(without.ok, true, JSON.stringify(without));
  const readWithout = await call('buildergate.decision.get', { id: without.id });
  assert.equal(Object.hasOwn(readWithout.request as Rec, 'followUp'), false, 'followUp stays optional and is not invented');
});

// @req IR-DEC-002 AC-3
test('IR-DEC-002 AC-3: a followUp of 500 code points is accepted, astral characters counting as one', async () => {
  const { call, service } = await harness();
  const astral = '\u{1F600}'.repeat(500);
  assert.equal(astral.length, 1_000, 'two UTF-16 units each, so a unit count would refuse it');
  const answer = await call('buildergate.decision.request', { ...minimal(), followUp: astral });
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
  const stored = service.get(String(answer.id));
  assert.equal((stored as { decision: { request: Rec } }).decision.request.followUp, astral);
  const plain = await call('buildergate.decision.request', { ...minimal('plain'), followUp: 'a'.repeat(500) });
  assert.equal(plain.ok, true, JSON.stringify(plain).slice(0, 300));
});

// @req IR-DEC-002 AC-3
test('IR-DEC-002 AC-3: a followUp over 500 code points answers DECISION_TOO_LARGE with field followUp and limit 500 and stores nothing', async () => {
  const { call, service } = await harness();
  const before = storedCount(service);
  for (const followUp of ['a'.repeat(501), '\u{1F600}'.repeat(501)]) {
    const over = await call('buildergate.decision.request', { ...minimal(), followUp });
    assert.equal(over.ok, false, String(followUp.length));
    assert.equal(over.code, 'DECISION_TOO_LARGE', String(followUp.length));
    assert.equal(over.field, 'followUp', String(followUp.length));
    assert.equal(over.limit, 500, String(followUp.length));
  }
  assert.equal(storedCount(service), before);
});

// @req IR-DEC-002 AC-3
test('IR-DEC-002 AC-3: a followUp that is not a string answers DECISION_INVALID at path followUp and stores nothing', async () => {
  const { call, service } = await harness();
  const before = storedCount(service);
  for (const value of [42, null, true, ['later'], { text: 'later' }]) {
    const refused = await call('buildergate.decision.request', { ...minimal(), followUp: value });
    assert.equal(refused.ok, false, JSON.stringify(value));
    assert.equal(refused.code, 'DECISION_INVALID', JSON.stringify(value));
    assert.equal(refused.path, 'followUp', JSON.stringify(value));
    assert.equal(refused.guide, GUIDE, JSON.stringify(value));
  }
  assert.equal(storedCount(service), before);
});

// @req SEC-DEC-004 AC-11
test('SEC-DEC-004 AC-11: decision.get returns backgroundHtml as stored, scripts and all', async () => {
  const { call } = await harness();
  const html = '<script>document.title = "x"</script><p onmouseover="y()">Hi</p><a href="javascript:z()">z</a>';
  const answer = await call('buildergate.decision.request', { ...minimal(), backgroundHtml: html });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const read = await call('buildergate.decision.get', { id: answer.id });
  assert.equal(read.ok, true);
  assert.equal((read.request as Rec).backgroundHtml, html);
});

test('IR-DEC-002 AC-4: a request over a size limit answers DECISION_TOO_LARGE with the field and the limit and stores nothing', async () => {
  const fence = (body: string) => '```mermaid\n' + body + '\n```';
  const manyOptions = Array.from({ length: 11 }, (_, n) => option('o' + n));
  const cases: Array<{ name: string; request: Rec; field: string; limit: number }> = [
    {
      name: '21 items',
      request: { title: 't', items: Array.from({ length: 21 }, (_, n) => ({ title: 'i' + n, type: 'text' })) },
      field: 'items', limit: 20,
    },
    {
      name: '11 options',
      request: { title: 't', items: [{ title: 'i', type: 'single', options: manyOptions }] },
      field: 'items[0].options', limit: 10,
    },
    {
      name: 'a markdown field of 20,001 characters',
      request: { ...minimal(), background: 'x'.repeat(20_001) },
      field: 'background', limit: 20_000,
    },
    {
      name: 'a markdown field counted in characters, not code units',
      request: { ...minimal(), items: [{ title: 'i', type: 'text', detail: '😀'.repeat(20_001) }] },
      field: 'items[0].detail', limit: 20_000,
    },
    {
      name: 'more than 256 KB in total',
      request: { title: 't', items: Array.from({ length: 14 }, (_, n) => ({ title: 'i' + n, type: 'text', detail: 'y'.repeat(19_000) })) },
      field: 'request', limit: 256 * 1024,
    },
    {
      name: 'more than 256 KB in total counted in UTF-8 bytes, not characters',
      request: { title: 't', items: Array.from({ length: 6 }, (_, n) => ({ title: 'i' + n, type: 'text', detail: '가'.repeat(19_000) })) },
      field: 'request', limit: 256 * 1024,
    },
    {
      name: 'a reference body of 20,001 characters',
      request: { ...minimal(), references: [{ key: 'R', body: 'x'.repeat(20_001) }] },
      field: 'references[0].body', limit: 20_000,
    },
    {
      name: 'a mermaid block over 20 KB',
      request: { ...minimal(), background: fence('가'.repeat(7_000)) },
      field: 'background', limit: 20 * 1024,
    },
    {
      name: 'a mermaid block over 20 KB indented by one space',
      request: { ...minimal(), background: ' ```mermaid\n' + '가'.repeat(7_000) + '\n ```' },
      field: 'background', limit: 20 * 1024,
    },
    {
      name: 'more than 10 mermaid blocks closed by a longer fence',
      request: { ...minimal(), background: Array.from({ length: 11 }, () => '```mermaid\nflowchart LR\n  A --> B\n````').join('\n\n') },
      field: 'mermaid', limit: 10,
    },
    {
      name: 'more than 10 mermaid blocks indented by up to three spaces',
      request: { ...minimal(), background: Array.from({ length: 11 }, (_, n) => ' '.repeat(n % 4) + '```mermaid\nA --> B\n```').join('\n\n') },
      field: 'mermaid', limit: 10,
    },
    {
      name: 'more than 10 mermaid blocks inside quotes and list items',
      request: {
        ...minimal(),
        background: [
          ...Array.from({ length: 6 }, () => '> ```mermaid\n> A --> B\n> ```'),
          ...Array.from({ length: 5 }, () => '- ```mermaid\n  A --> B\n  ```'),
        ].join('\n\n'),
      },
      field: 'mermaid', limit: 10,
    },
    {
      name: 'more than 10 mermaid blocks after a fence its list item closed',
      request: { ...minimal(), background: '- ~~~mermaid\n  flowchart LR\n  A --> B\n\nend of list\n\n' + Array.from({ length: 10 }, () => '```mermaid\nflowchart LR\n  A --> B\n```').join('\n\n') },
      field: 'mermaid', limit: 10,
    },
    {
      name: 'more than 10 mermaid blocks after a fence its quote closed',
      request: { ...minimal(), background: '> ````mermaid\n> flowchart LR\n\n' + Array.from({ length: 10 }, () => '```mermaid\nflowchart LR\n  A --> B\n```').join('\n\n') },
      field: 'mermaid', limit: 10,
    },
    {
      name: 'more than 10 mermaid blocks with carriage-return line ends',
      request: { ...minimal(), background: Array.from({ length: 11 }, () => '```mermaid\rflowchart LR\r  A --> B\r```').join('\r\r') },
      field: 'mermaid', limit: 10,
    },
    {
      name: 'more than 10 mermaid blocks whose info word is written with a character reference',
      request: { ...minimal(), background: Array.from({ length: 11 }, () => '```mer&#109;aid\nflowchart LR\n  A --> B\n```').join('\n\n') },
      field: 'mermaid', limit: 10,
    },
    {
      name: 'a mermaid block over 20 KB whose lines are indented',
      request: { ...minimal(), background: '```mermaid\nflowchart LR\n' + (' '.repeat(40) + 'A' + '가'.repeat(20) + ' --> B\n').repeat(290) + '```' },
      field: 'background', limit: 20 * 1024,
    },
    {
      name: 'a mermaid block over 20 KB holding an indented fence-like line',
      request: { ...minimal(), background: '```mermaid\nflowchart LR\n    ```\n' + '  가나다 --> 라마바\n'.repeat(1_400) + '```' },
      field: 'background', limit: 20 * 1024,
    },
    {
      name: 'more than 10 mermaid blocks',
      request: {
        ...minimal(),
        background: Array.from({ length: 6 }, () => fence('flowchart LR\n  A --> B')).join('\n\n'),
        references: [{ key: 'R', body: Array.from({ length: 5 }, () => fence('flowchart LR\n  C --> D')).join('\n\n') }],
      },
      field: 'mermaid', limit: 10,
    },
  ];
  for (const sample of cases) {
    const { call, service, changed } = await harness();
    const answer = await call('buildergate.decision.request', sample.request);
    assert.equal(answer.ok, false, sample.name);
    assert.equal(answer.code, 'DECISION_TOO_LARGE', sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.equal(answer.field, sample.field, sample.name);
    assert.equal(answer.limit, sample.limit, sample.name);
    assert.equal(storedCount(service), 0, sample.name + ' stores nothing');
    assert.deepEqual(changed, [], sample.name + ' tells no screen');
  }
});

test('IR-DEC-002 AC-4: tab-indented markdown is measured in CommonMark tab-stop columns, so it gets past neither mermaid limit', async () => {
  const tildeBlocks = (count: number) => Array.from({ length: count }, () => '~~~mermaid\nA --> B\n~~~').join('\n\n');
  const cases: Array<{ name: string; request: Rec; field: string; limit: number }> = [
    {
      name: 'a mermaid block over 20 KB in a list item whose lines are tab-indented',
      request: { ...minimal(), background: '- ```mermaid\n' + '\t가나다 --> 라마바\n'.repeat(820) + '\t```' },
      field: 'background', limit: 20 * 1024,
    },
    {
      name: 'more than 10 mermaid blocks after a list fence closed by a tab-indented fence',
      request: { ...minimal(), background: '- ```mermaid\n\tA --> B\n\t```\n\n' + tildeBlocks(10) },
      field: 'mermaid', limit: 10,
    },
    {
      name: 'a mermaid block over 20 KB in a quote whose lines keep part of a tab after the quote marker',
      request: { ...minimal(), background: '> ```mermaid\n' + '>\t가나다 --> 라마바\n'.repeat(800) + '> ```' },
      field: 'background', limit: 20 * 1024,
    },
    {
      name: 'more than 10 mermaid blocks after a tab-indented fence-like line that CommonMark reads as indented code',
      request: { ...minimal(), background: '\t```\n\n' + tildeBlocks(11) },
      field: 'mermaid', limit: 10,
    },
  ];
  for (const sample of cases) {
    const { call, service } = await harness();
    const answer = await call('buildergate.decision.request', sample.request);
    assert.equal(answer.code, 'DECISION_TOO_LARGE', sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.equal(answer.field, sample.field, sample.name);
    assert.equal(answer.limit, sample.limit, sample.name);
    assert.equal(storedCount(service), 0, sample.name + ' stores nothing');
  }
});

test('IR-DEC-002 AC-4: mermaid blocks are counted as CommonMark parses the markdown, so no other block hides them from the limit', async () => {
  const blocks = (count: number, block: string) => Array.from({ length: count }, () => block).join('\n\n');
  const cases: Array<{ name: string; background: string }> = [
    {
      name: 'a top-level fence-like line indented four spaces, which CommonMark reads as indented code, before fences indented one space',
      background: '    ```\n\n' + blocks(11, ' ```mermaid\nA --> B\n ```'),
    },
    {
      name: 'a fence inside a list item, which the next unindented line closes, before unindented tilde fences',
      background: '- x\n\n  ```\n' + blocks(11, '~~~mermaid\nA --> B\n~~~'),
    },
    {
      name: 'a fence-like line inside an HTML block, which CommonMark reads as HTML, before mermaid fences',
      background: '<div>\n```\n</div>\n\n' + blocks(11, '```mermaid\nA --> B\n```'),
    },
    {
      name: 'an ordered marker other than 1 that cannot interrupt a paragraph, before fences indented three spaces',
      background: 'a\n2. ```\n' + blocks(11, '   ```mermaid\nA --> B\n   ```'),
    },
  ];
  for (const sample of cases) {
    const { call, service } = await harness();
    const answer = await call('buildergate.decision.request', { ...minimal(), background: sample.background });
    assert.equal(answer.code, 'DECISION_TOO_LARGE', sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.equal(answer.field, 'mermaid', sample.name);
    assert.equal(answer.limit, 10, sample.name);
    assert.equal(storedCount(service), 0, sample.name + ' stores nothing');
  }
});

test('IR-DEC-002 AC-4: mermaid text shown inside a non-mermaid code block is not a mermaid block', async () => {
  const { call } = await harness();
  const answer = await call('buildergate.decision.request', {
    ...minimal(),
    background: [
      ...Array.from({ length: 10 }, () => '```mermaid\nA --> B\n```'),
      '````markdown\n```mermaid\nA --> B\n```\n````',
      'An example:\n\n    ```mermaid\n    A --> B\n    ```',
    ].join('\n\n'),
  });
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
});

test('IR-DEC-002 AC-4: a request of markdown that is slow to parse is still answered within a few seconds', async () => {
  // Each field reopens nested quotes and list items on every line, a shape CommonMark parsers take long on.
  const slow = '```mermaid\nA --> B\n```\n' + ('> - > - > - > ' + 'y'.repeat(17) + '\n').repeat(600);
  const { call, service } = await harness();
  const started = performance.now();
  const answer = await call('buildergate.decision.request', {
    title: 't',
    items: Array.from({ length: 12 }, (_, n) => ({ title: 'i' + n, type: 'text', detail: slow })),
  });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3_000, `answered after ${Math.round(elapsed)} ms`);
  assert.equal(answer.code, 'DECISION_TOO_LARGE', JSON.stringify(answer).slice(0, 300));
  assert.equal(answer.field, 'mermaid');
  assert.equal(storedCount(service), 0);
});

/** Runs fn while both clocks jump an hour ahead at every reading, so no answer can depend on how long anything took. */
async function withRunawayClocks<T>(fn: () => Promise<T>): Promise<T> {
  const ownNow = Object.getOwnPropertyDescriptor(performance, 'now');
  const readPerformance = performance.now.bind(performance);
  const readDate = Date.now;
  let ahead = 0;
  Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => readPerformance() + (ahead += 3_600_000) });
  Date.now = () => readDate() + (ahead += 3_600_000);
  try {
    return await fn();
  } finally {
    if (ownNow) Object.defineProperty(performance, 'now', ownNow);
    else delete (performance as { now?: unknown }).now;
    Date.now = readDate;
  }
}

/** Markdown of about the given length: headings, lists, paragraphs and two `ts` code blocks per part, no mermaid. */
function fencedMarkdown(length: number, paragraph = 'Some words about the code below.'): string {
  let text = '';
  for (let n = 0; text.length < length; n += 1) {
    text += `## Part ${n}\n\n- one\n- two\n\n${paragraph}\n\n\`\`\`ts\nconst value${n} = ${n};\n\`\`\`\n\n${paragraph}\n\n\`\`\`ts\nexport function part${n}(): number { return value${n}; }\n\`\`\`\n\n`;
  }
  return text;
}

test('IR-DEC-002 AC-4 AC-5: a large mermaid-free request full of code fences is accepted every time, however long parsing takes', async () => {
  const detail = fencedMarkdown(19_000);
  const request = { title: 't', items: Array.from({ length: 12 }, (_, n) => ({ title: 'i' + n, type: 'text', detail })) };
  assert.ok(Buffer.byteLength(JSON.stringify(request), 'utf8') <= 256 * 1024, 'the request is within the total size limit');
  const { call, service } = await harness();
  for (let run = 0; run < 3; run += 1) {
    const answer = await withRunawayClocks(() => call('buildergate.decision.request', { ...request, title: 'run ' + run }));
    assert.equal(answer.ok, true, `run ${run}: ` + JSON.stringify(answer).slice(0, 300));
  }
  assert.equal(storedCount(service), 3);
});

test('IR-DEC-002 AC-4: a field of code fences over 20 KB holding one small mermaid diagram is accepted, however long parsing takes', async () => {
  const half = fencedMarkdown(9_000, '아래 코드는 로그인 유지 방식을 비교하려고 붙인 예시입니다.');
  const background = half + '```mermaid\nflowchart LR\n  A --> B\n```\n\n' + half;
  assert.ok(Buffer.byteLength(background, 'utf8') > 20 * 1024, 'the field as a whole is larger than one mermaid block may be');
  assert.ok([...background].length <= 20_000, 'the field is within the markdown limit');
  const { call } = await harness();
  const answer = await withRunawayClocks(() => call('buildergate.decision.request', { ...minimal(), background }));
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
});

/** Lines that each open one more list level by indentation, the first at the given prefix. */
const nestedList = (levels: number, indent: (level: number) => string): string => Array.from({ length: levels }, (_, n) => indent(n) + '- x').join('\n');

test('IR-DEC-002 AC-4 AC-13: markdown nested deeper than 8 levels of lists and quotes answers DECISION_TOO_LARGE with the field and the limit and stores nothing', async () => {
  const cases: Array<{ name: string; request: Rec; field: string }> = [
    { name: 'nine quote and list markers on one line', request: { ...minimal(), background: 'intro\n\n> - > - > - > - > x' }, field: 'background' },
    { name: 'nine list levels opened by indentation', request: { ...minimal(), items: [{ title: 'i', type: 'text', detail: nestedList(9, (n) => '  '.repeat(n)) }] }, field: 'items[0].detail' },
    { name: 'nine list levels opened by tabs', request: { ...minimal(), references: [{ key: 'R', body: nestedList(9, (n) => '\t'.repeat(n)) }] }, field: 'references[0].body' },
    { name: 'a quote holding eight list levels', request: { ...minimal(), background: nestedList(8, (n) => '> ' + '  '.repeat(n)) }, field: 'background' },
  ];
  for (const sample of cases) {
    const { call, service, changed } = await harness();
    const answer = await call('buildergate.decision.request', sample.request);
    assert.equal(answer.code, 'DECISION_TOO_LARGE', sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.equal(answer.field, sample.field, sample.name);
    assert.equal(answer.limit, 8, sample.name);
    assert.match(String(answer.reason), /deeper than 8 levels/, sample.name);
    assert.equal(storedCount(service), 0, sample.name + ' stores nothing');
    assert.deepEqual(changed, [], sample.name + ' tells no screen');
  }
  const { call } = await harness();
  for (const background of ['> - > - > - > - x', nestedList(8, (n) => '  '.repeat(n)), nestedList(7, (n) => '> ' + '  '.repeat(n))]) {
    const answer = await call('buildergate.decision.request', { ...minimal(), background });
    assert.equal(answer.ok, true, 'eight levels are accepted: ' + JSON.stringify(answer).slice(0, 300));
  }
});

test('IR-DEC-002 AC-13: ordinary agent markdown under the depth limit is accepted: code blocks holding indented code, indented code after a paragraph, a list closed by a paragraph then indented text, an AC table', async () => {
  const fence = (lang: string, body: string): string => '```' + lang + '\n' + body + '\n```';
  const levels = (count: number): string => nestedList(count, (n) => '  '.repeat(n));
  const samples: Array<{ name: string; background: string }> = [
    { name: 'a YAML code block after a list four levels deep', background: levels(4) + '\n\nConfig:\n\n' + fence('yaml', 'jobs:\n  test:\n    steps:\n      - name: build\n        with:\n          - node: 22\n            - os: linux\n              - arch: x64') },
    { name: 'a Python code block with deep indentation after a list five levels deep', background: levels(5) + '\n\n' + fence('python', 'def f():\n    if a:\n        for x in y:\n            while z:\n                - 1\n                > 2') },
    { name: 'indented code after a paragraph, after a list six levels deep', background: levels(6) + '\n\nParagraph.\n\n    - code a\n        - code b\n            - code c\n                - code d' },
    { name: 'a list closed by a paragraph, then indented text', background: levels(6) + '\n\nThe list above is closed by this paragraph.\n\n  - indented again\n    - deeper\n      - deeper\n        > quote' },
    { name: 'an AC table after a nested list', background: levels(5) + '\n\n| AC | text |\n|---|---|\n| AC-1 | WHEN x THE SYSTEM SHALL y |' },
    { name: 'a Python prompt in a code block inside a list three levels deep', background: levels(3) + '\n      ```\n      >>> import x\n      ```' },
  ];
  const { call } = await harness();
  for (const sample of samples) {
    const answer = await call('buildergate.decision.request', { ...minimal(sample.name), background: sample.background });
    assert.equal(answer.ok, true, sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
  }
});

test('IR-DEC-002 AC-4 AC-13: a markdown field over 3,000 lines answers DECISION_TOO_LARGE with the field and the limit; 3,000 lines are accepted', async () => {
  const { call, service } = await harness();
  const over = await call('buildergate.decision.request', { ...minimal(), background: 'a\n'.repeat(3_000) + 'a' });
  assert.equal(over.code, 'DECISION_TOO_LARGE', JSON.stringify(over).slice(0, 300));
  assert.equal(over.field, 'background');
  assert.equal(over.limit, 3_000);
  assert.match(String(over.reason), /more than 3000 lines/);
  assert.equal(storedCount(service), 0);
  for (const background of ['a\n'.repeat(2_999) + 'a', 'a\n'.repeat(3_000), 'a\r\n'.repeat(3_000)]) {
    const answer = await call('buildergate.decision.request', { ...minimal(), background });
    assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
  }
});

test('IR-DEC-002 AC-4 AC-13: the markdown fields of a request over 25,000 lines together answer DECISION_TOO_LARGE for the request', async () => {
  const lines = (count: number) => 'x\n'.repeat(count);
  const { call, service } = await harness();
  const over = await call('buildergate.decision.request', { title: 't', items: Array.from({ length: 9 }, (_, n) => ({ title: 'i' + n, type: 'text', detail: lines(2_800) })) });
  assert.equal(over.code, 'DECISION_TOO_LARGE', JSON.stringify(over).slice(0, 300));
  assert.equal(over.field, 'request');
  assert.equal(over.limit, 25_000);
  assert.match(String(over.reason), /more than 25000 lines of markdown/);
  assert.equal(storedCount(service), 0);
  const within = await call('buildergate.decision.request', { title: 't', background: lines(2_600), items: Array.from({ length: 8 }, (_, n) => ({ title: 'i' + n, type: 'text', detail: lines(2_800) })) });
  assert.equal(within.ok, true, '25,000 lines together are accepted: ' + JSON.stringify(within).slice(0, 300));
});

test('IR-DEC-002 AC-4 AC-13: markdown whose list, quote and heading structure weighs over 3,000,000 in a request answers DECISION_TOO_LARGE for the request', async () => {
  // Each list item weighs the lines and markers before it in its field: 500 items after 2,000 blank lines weigh 1,249,500.
  const body = '\n'.repeat(2_000) + '- a\n'.repeat(500);
  const { call, service } = await harness();
  const over = await call('buildergate.decision.request', { ...minimal(), references: [0, 1, 2].map((n) => ({ key: 'R' + n, body })) });
  assert.equal(over.code, 'DECISION_TOO_LARGE', JSON.stringify(over).slice(0, 300));
  assert.equal(over.field, 'request');
  assert.equal(over.limit, 3_000_000);
  assert.match(String(over.reason), /weigh more than 3000000/);
  assert.equal(storedCount(service), 0);
  const within = await call('buildergate.decision.request', { ...minimal(), references: [0, 1].map((n) => ({ key: 'R' + n, body })) });
  assert.equal(within.ok, true, JSON.stringify(within).slice(0, 300));
});

const shapeFence = '```ts\nA\n```\n';
const referencesOf = (body: string, count: number): Rec[] => Array.from({ length: count }, (_, n) => ({ key: 'R' + n, body }));

test('IR-DEC-002 AC-4 AC-13: a field at the markdown shape limits in its costliest forms is accepted within 5 s', async () => {
  const samples: Array<{ name: string; background: string }> = [
    { name: '3,000 lines of link reference definitions, the slowest lines to parse', background: '[a]:b\n'.repeat(2_996) + shapeFence },
    { name: '3,000 lines of setext headings', background: shapeFence + 'a\n=\n'.repeat(1_498) + 'a' },
    // 288 lines of eight quote and list levels weigh just under 3,000,000; one more line goes over.
    { name: 'eight quote and list levels reopened on every line', background: shapeFence + '> - > - > - > - x\n'.repeat(288) },
  ];
  const { call } = await harness();
  for (const sample of samples) {
    const started = performance.now();
    const answer = await call('buildergate.decision.request', { ...minimal(), background: sample.background });
    const elapsed = performance.now() - started;
    assert.equal(answer.ok, true, sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.ok(elapsed < 5_000, `${sample.name} answered after ${Math.round(elapsed)} ms`);
  }
});

test('IR-DEC-002 AC-4 AC-13: a request at the markdown shape limits in its costliest forms is accepted within 10 s', async () => {
  const saw = shapeFence + Array.from({ length: 100 }, (_, n) => '  '.repeat(n % 8) + '- x\n').join('');
  const samples: Array<{ name: string; body: string; count: number; overByOne: boolean }> = [
    // 12 x 2,004 lines: the line limit of the request in the slowest lines to parse.
    { name: 'link reference definitions', body: shapeFence + '[a]:b\n'.repeat(2_000), count: 12, overByOne: false },
    // 47 x 503 lines of setext headings, and 66 x 103 lines of list items reopened at up to eight indentation levels,
    // weigh just under the weight limit of the request; one more field goes over it.
    { name: 'setext headings', body: shapeFence + 'a\n=\n'.repeat(250), count: 47, overByOne: true },
    { name: 'list items at up to eight levels', body: saw, count: 66, overByOne: true },
  ];
  const { call } = await harness();
  for (const sample of samples) {
    const request = { ...minimal(), references: referencesOf(sample.body, sample.count) };
    assert.ok(Buffer.byteLength(JSON.stringify(request), 'utf8') <= 256 * 1024, sample.name + ' is within the total size limit');
    const started = performance.now();
    const answer = await call('buildergate.decision.request', request);
    const elapsed = performance.now() - started;
    assert.equal(answer.ok, true, sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.ok(elapsed < 10_000, `${sample.name} (${sample.count} fields) answered after ${Math.round(elapsed)} ms`);
    if (sample.overByOne) {
      const over = await call('buildergate.decision.request', { ...minimal(), references: referencesOf(sample.body, sample.count + 1) });
      assert.equal(over.code, 'DECISION_TOO_LARGE', sample.name + ' + 1: ' + JSON.stringify(over).slice(0, 300));
      assert.equal(over.field, 'request', sample.name + ' + 1');
      assert.equal(over.limit, 3_000_000, sample.name + ' + 1');
    }
  }
});

test('IR-DEC-002 AC-4: a request just at every limit is accepted', async () => {
  const { call } = await harness();
  const fence = '```mermaid\nflowchart LR\n  A --> B\n```';
  // 6,826 three-byte characters and two one-byte ones: a mermaid block of exactly 20,480 bytes.
  const fullBlock = '```mermaid\n' + '가'.repeat(6_826) + 'xx' + '\n```';
  const answer = await call('buildergate.decision.request', {
    title: 't',
    background: Array.from({ length: 9 }, () => fence).join('\n\n'),
    items: [
      { title: 'i', type: 'single', options: Array.from({ length: 10 }, (_, n) => option('o' + n)) },
      { title: 'block', type: 'text', detail: fullBlock },
      { title: 'emoji', type: 'text', detail: '😀'.repeat(20_000) },
      ...Array.from({ length: 17 }, (_, n) => ({ title: 'i' + n, type: 'text' })),
    ],
    references: [{ key: 'R', body: 'z'.repeat(20_000) }],
  });
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
});

test('IR-DEC-002 AC-4: code blocks that are not mermaid diagrams do not count as mermaid blocks', async () => {
  const { call } = await harness();
  const answer = await call('buildergate.decision.request', {
    ...minimal(),
    background: [
      ...Array.from({ length: 6 }, () => '```mermaidish\nx\n```'),
      ...Array.from({ length: 6 }, () => '~~~markdown\n```mermaid\nA --> B\n```\n~~~'),
    ].join('\n\n'),
  });
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
});

test('IR-DEC-002 AC-5: a malformed request answers DECISION_INVALID with the JSON path, the reason and the guide tool, and stores nothing', async () => {
  const cases: Array<{ name: string; request: Rec; path: string }> = [
    { name: 'a single item with one option', request: { title: 't', items: [{ title: 'i', type: 'single', options: [option('a')] }] }, path: 'items[0].options' },
    {
      name: 'a multiple item with one option (second item)',
      request: { title: 't', items: [{ title: 'i', type: 'text' }, { title: 'j', type: 'multiple', options: [option('a')] }] },
      path: 'items[1].options',
    },
    { name: 'a single item without options', request: { title: 't', items: [{ title: 'i', type: 'single' }] }, path: 'items[0].options' },
    { name: 'no title', request: { items: minimal().items }, path: 'title' },
    { name: 'items not an array', request: { title: 't', items: 'many' }, path: 'items' },
    { name: 'no items', request: { title: 't', items: [] }, path: 'items' },
    { name: 'an unknown item type', request: { title: 't', items: [{ title: 'i', type: 'dropdown' }] }, path: 'items[0].type' },
    {
      name: 'an option without a key',
      request: { title: 't', items: [{ title: 'i', type: 'single', options: [{ label: 'A' }, option('b')] }] },
      path: 'items[0].options[0].key',
    },
    {
      name: 'two options with one key',
      request: { title: 't', items: [{ title: 'i', type: 'single', options: [option('a'), option('a')] }] },
      path: 'items[0].options[1].key',
    },
    {
      name: 'a kind other than decline',
      request: { title: 't', items: [{ title: 'i', type: 'single', options: [{ ...option('a'), kind: 'maybe' }, option('b')] }] },
      path: 'items[0].options[0].kind',
    },
    { name: 'an unknown top-level field', request: { ...minimal(), docPath: '/tmp/x' }, path: 'docPath' },
    { name: 'a reference without a key', request: { ...minimal(), references: [{ title: 'x' }] }, path: 'references[0].key' },
    { name: 'allowOther that is not a boolean', request: { title: 't', items: [{ ...(minimal().items as Rec[])[0], allowOther: 'yes' }] }, path: 'items[0].allowOther' },
    { name: 'a replaces that is not text', request: { ...minimal(), replaces: 42 }, path: 'replaces' },
  ];
  for (const sample of cases) {
    const { call, service, changed } = await harness();
    const answer = await call('buildergate.decision.request', sample.request);
    assert.equal(answer.ok, false, sample.name);
    assert.equal(answer.code, 'DECISION_INVALID', sample.name + ': ' + JSON.stringify(answer));
    assert.equal(answer.path, sample.path, sample.name);
    assert.equal(typeof answer.reason, 'string', sample.name);
    assert.ok(String(answer.reason).length > 0, sample.name);
    assert.equal(answer.guide, GUIDE, sample.name);
    assert.equal(storedCount(service), 0, sample.name + ' stores nothing');
    assert.deepEqual(changed, [], sample.name + ' shows nothing to the user');
  }
  const { call } = await harness();
  const fewer = await call('buildergate.decision.request', cases[0].request);
  assert.match(String(fewer.reason), /at least 2/);
});

test('IR-DEC-002 AC-6: a valid request answers at once with id, status, urlPath, url, openClients, duplicateOf and a hint, without docPath', async () => {
  const { call, changed } = await harness();
  const answer = await call('buildergate.decision.request', minimal());
  assert.deepEqual(Object.keys(answer).sort(), ['duplicateOf', 'hint', 'id', 'ok', 'openClients', 'status', 'url', 'urlPath']);
  assert.equal(answer.ok, true);
  assert.equal(answer.id, 'DR-0001');
  assert.equal(answer.status, 'pending');
  assert.equal(answer.urlPath, '/?decision=DR-0001');
  assert.equal(answer.url, WEB_ORIGIN + '/?decision=DR-0001');
  assert.equal(answer.openClients, 3);
  assert.equal(answer.duplicateOf, null);
  assert.match(String(answer.hint), /buildergate\.decision\.get/);
  assert.equal('docPath' in answer, false);
  assert.deepEqual(changed, ['DR-0001']);

  const again = await call('buildergate.decision.request', minimal());
  assert.equal(again.ok, true);
  assert.equal(again.id, 'DR-0001');
  assert.equal(again.duplicateOf, 'DR-0001');
});

test('IR-DEC-002 AC-6: openClients counts the browser screens the WebSocket router has connected', () => {
  assert.equal(connectedScreenCount(undefined), 0);
  assert.equal(connectedScreenCount({ getObservabilitySnapshot: () => ({ connectedClients: 4 }) }), 4);
});

test('IR-DEC-002 AC-6: openClients is read at the moment of the call', async () => {
  let screens = 0;
  const { call } = await harness({ openClients: () => screens });
  assert.equal((await call('buildergate.decision.request', minimal('first'))).openClients, 0);
  screens = 2;
  assert.equal((await call('buildergate.decision.request', minimal('second'))).openClients, 2);
});

test('IR-DEC-002 AC-7: url uses the latest authenticated web origin, else https://localhost:<PORT>, never the MCP listener', async () => {
  const origin = createDecisionWebOrigin(2222);
  assert.equal(origin.origin(), 'https://localhost:2222');
  origin.remember({ protocol: 'https', host: 'bg.lan:2002' });
  assert.equal(origin.origin(), 'https://bg.lan:2002');
  origin.remember({ protocol: 'https', host: undefined });
  assert.equal(origin.origin(), 'https://bg.lan:2002', 'a request without a host keeps the last origin');
  origin.remember({ protocol: 'https', host: '192.168.0.7:2222' });
  assert.equal(origin.origin(), 'https://192.168.0.7:2222');

  // Only a request the auth check let through moves the origin.
  const tracked = createDecisionWebOrigin(2222);
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  const refuse = () => undefined;
  const request = (host: string) => ({ protocol: 'https', get: (header: string) => (header.toLowerCase() === 'host' ? host : undefined) });
  let passedOn = 0;
  rememberAuthenticatedOrigin(refuse, tracked)(request('evil.example:2222'), {}, () => { passedOn += 1; });
  assert.equal(tracked.origin(), 'https://localhost:2222', 'a refused request leaves the origin as it was');
  assert.equal(passedOn, 0);
  rememberAuthenticatedOrigin(pass, tracked)(request('bg.lan:2002'), {}, () => { passedOn += 1; });
  assert.equal(tracked.origin(), 'https://bg.lan:2002');
  assert.equal(passedOn, 1, 'an authenticated request goes on to the route');

  const fallback = createDecisionWebOrigin('2002');
  const { call } = await harness({ webOrigin: () => fallback.origin() });
  const answer = await call('buildergate.decision.request', minimal());
  assert.equal(answer.url, 'https://localhost:2002/?decision=DR-0001');
  assert.ok(!String(answer.url).startsWith(MCP_LISTENER_ORIGIN));
});

test('IR-DEC-002 AC-8: replaces naming an existing request is stored as replaces_id of the new one', async () => {
  const { call, service } = await harness();
  const first = await call('buildergate.decision.request', minimal('first'));
  const second = await call('buildergate.decision.request', { ...minimal('second'), replaces: first.id });
  assert.equal(second.ok, true, JSON.stringify(second));
  const stored = service.get(String(second.id));
  assert.equal(stored.ok, true);
  assert.equal((stored as { decision: { replacesId: string | null } }).decision.replacesId, first.id);
  const plain = service.get(String(first.id));
  assert.equal((plain as { decision: { replacesId: string | null } }).decision.replacesId, null);
});

test('IR-DEC-002 AC-9: replaces naming an unknown id answers DECISION_NOT_FOUND and stores nothing', async () => {
  const { call, service, changed } = await harness();
  const answer = await call('buildergate.decision.request', { ...minimal(), replaces: 'DR-0999' });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'DECISION_NOT_FOUND');
  assert.equal(storedCount(service), 0);
  assert.deepEqual(changed, []);
});

test('IR-DEC-002 AC-11: the decision code exports no type DecisionRequest and uses no field decisionId', () => {
  const services = new URL('./', import.meta.url);
  const decisionDir = new URL('./decision/', import.meta.url);
  const sources = [
    new URL('McpDecisionTools.ts', services),
    ...readdirSync(decisionDir).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts')).map((file) => new URL(file, decisionDir)),
    new URL('../routes/decisionRoutes.ts', import.meta.url),
  ];
  for (const source of sources) {
    const text = readFileSync(source, 'utf8');
    assert.doesNotMatch(text, /\bexport\b[^;]*\bDecisionRequest\b/, source.pathname);
    assert.doesNotMatch(text, /\bdecisionId\b/, source.pathname);
  }
});

test('IR-DEC-002 AC-12: the example request of design §5.1 gets an id and a url, and decision.get returns it as sent', async () => {
  const { call } = await harness();
  // The example replaces DR-0040, so forty requests come first.
  for (let n = 1; n <= 40; n += 1) {
    const earlier = await call('buildergate.decision.request', minimal('earlier ' + n));
    assert.equal(earlier.ok, true);
  }
  const answer = await call('buildergate.decision.request', DESIGN_EXAMPLE);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.id, 'DR-0041');
  assert.equal(answer.url, WEB_ORIGIN + '/?decision=DR-0041');
  const read = await call('buildergate.decision.get', { id: answer.id });
  assert.equal(read.ok, true, JSON.stringify(read).slice(0, 300));
  assert.deepEqual(read.request, DESIGN_EXAMPLE);
});

/** The design example without replaces, for tests that register it on an empty store. */
const DESIGN_EXAMPLE_WITHOUT_REPLACES: Rec = Object.fromEntries(Object.entries(DESIGN_EXAMPLE).filter(([key]) => key !== 'replaces'));


// IR-DEC-003: decision.get, decision.list and decision.cancel. The explanation tool arrives in #346, so the tests write
// its rows the way the schema of DR-DEC-001 holds them.

const statusOf = (db: SqliteDatabase, id: string): string =>
  String((db.prepare('SELECT status FROM decision_requests WHERE id = ?').get(id) as Rec).status);

function askQuestion(db: SqliteDatabase, requestId: string, question: { id: string; itemNo: number; text: string; delivered: boolean }): void {
  db.prepare(`INSERT INTO decision_explanations (id, request_id, item_no, question, asked_at, state, delivery_state, delivered_at, delivered_session_key)
    VALUES (?, ?, ?, ?, ?, 'asked', ?, ?, ?)`).run(
    question.id, requestId, question.itemNo, question.text, START.toISOString(),
    question.delivered ? 'delivered' : 'waiting', question.delivered ? START.toISOString() : null, question.delivered ? 'key-a' : null,
  );
}

function answerQuestion(db: SqliteDatabase, requestId: string, questionId: string, seq: number, body: string): void {
  db.prepare(`INSERT INTO decision_explanation_answers (request_id, question_id, seq, body, answered_at, answered_by_session_key, answered_by_alias)
    VALUES (?, ?, ?, ?, ?, 'key-a', 'Agent A')`).run(requestId, questionId, seq, body, START.toISOString());
  db.prepare(`UPDATE decision_explanations SET state = 'answered', answered_at = ?, answered_by_session_key = 'key-a', answered_by_alias = 'Agent A'
    WHERE request_id = ? AND id = ?`).run(START.toISOString(), requestId, questionId);
}

function setQuestionState(db: SqliteDatabase, requestId: string, questionId: string, state: 'withdrawn' | 'superseded'): void {
  db.prepare('UPDATE decision_explanations SET state = ? WHERE request_id = ? AND id = ?').run(state, requestId, questionId);
}

const questionStates = (db: SqliteDatabase, requestId: string): Record<string, string> => Object.fromEntries(
  (db.prepare('SELECT id, state FROM decision_explanations WHERE request_id = ? ORDER BY id').all(requestId) as Rec[])
    .map((row) => [String(row.id), String(row.state)]),
);

test('IR-DEC-003 AC-1: decision.get returns the original request, status, revision, answers with via, the overall note, explanations with their answer bodies, the delivery state, the delivered text and urlPath to a session that did not register it', async () => {
  const { call, service, db } = await harness();
  const registered = await call('buildergate.decision.request', DESIGN_EXAMPLE_WITHOUT_REPLACES);
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const id = String(registered.id);
  askQuestion(db, id, { id: 'Q1', itemNo: 2, text: 'What do we lose without AC-5?', delivered: true });
  answerQuestion(db, id, 'Q1', 1, 'Two tests leave the scope:\n\n| test | effect |\n|---|---|\n| a | b |');
  answerQuestion(db, id, 'Q1', 2, 'A further **note**.');
  const submitted = service.submit(id, { requestVersion: 1,
    answers: [
      { itemNo: 1, itemKey: 'token-store', selectedOptionKeys: ['가'], note: 'SameSite=Strict, please.', via: 'user' },
      { itemNo: 2, itemKey: 'ac-scope', selectedOptionKeys: ['AC-2'], via: 'recommended-fill' },
      { itemNo: 3, itemKey: 'expire-copy', selectedOptionKeys: [], text: 'Signed out after a long time away.', via: 'user' },
    ],
    overallNote: 'Split the commits by item.',
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted).slice(0, 300));
  db.prepare(`UPDATE decision_requests SET delivery_state = 'delivered', delivered_at = ?, delivered_text = ? WHERE id = ?`)
    .run('2026-12-02T05:03:10.000Z', '[BuilderGate decision request DR-0001 answer] ...', id);

  const read = await call('buildergate.decision.get', { id }, sessionActor('key-b'));
  assert.equal(read.ok, true, JSON.stringify(read).slice(0, 300));
  assert.equal(read.id, id);
  assert.deepEqual(read.request, DESIGN_EXAMPLE_WITHOUT_REPLACES, 'the original, parsed from request_json');
  assert.equal(read.status, 'decided');
  assert.equal(read.revision, 1);
  assert.equal(read.urlPath, '/?decision=' + id);
  assert.equal(read.overallNote, 'Split the commits by item.');
  assert.equal(read.deliveredText, '[BuilderGate decision request DR-0001 answer] ...');
  const delivery = read.delivery as Rec;
  assert.equal(delivery.state, 'delivered');
  assert.equal(delivery.at, '2026-12-02T05:03:10.000Z');
  const answers = read.answers as Rec[];
  assert.deepEqual(answers.map((answer) => answer.via), ['user', 'recommended-fill', 'user']);
  assert.deepEqual(answers[0].selected, ['가']);
  assert.equal(answers[0].note, 'SameSite=Strict, please.');
  assert.equal(answers[2].text, 'Signed out after a long time away.');
  const explanations = read.explanations as Rec[];
  assert.equal(explanations.length, 1);
  assert.equal(explanations[0].question, 'Q1');
  assert.equal(explanations[0].item, 2);
  assert.equal(explanations[0].text, 'What do we lose without AC-5?');
  assert.equal(explanations[0].state, 'answered');
  assert.deepEqual((explanations[0].answers as Rec[]).map((answer) => answer.body), [
    'Two tests leave the scope:\n\n| test | effect |\n|---|---|\n| a | b |',
    'A further **note**.',
  ]);
  assert.equal('docPath' in read, false, 'no file path: decision.get is the only route back to the original');
});

test('IR-DEC-003 AC-1: decision.get of a pending request has no answers and no explanations yet', async () => {
  const { call, service } = await harness();
  const registered = await call('buildergate.decision.request', minimal());
  assert.equal(service.saveDraft(String(registered.id), { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  const read = await call('buildergate.decision.get', { id: registered.id }, sessionActor('key-b'));
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.status, 'pending');
  assert.equal(read.revision, 0);
  assert.deepEqual(read.answers, [], 'a saved draft is not an answer');
  assert.deepEqual(read.explanations, []);
  assert.equal(read.overallNote, null);
  assert.equal(read.deliveredText, null);
  assert.equal((read.delivery as Rec).state, 'none');
});

test('IR-DEC-003 AC-2: decision.list filters by pending (default), decided, cancelled, dismissed, superseded or all, longest wait first', async () => {
  const { call, service, db, setNow } = await harness();
  const at = (hours: number) => new Date(START.getTime() + hours * 3_600_000);
  const register = async (title: string, hours: number): Promise<string> => {
    setNow(at(hours));
    const answer = await call('buildergate.decision.request', minimal(title));
    assert.equal(answer.ok, true, JSON.stringify(answer));
    return String(answer.id);
  };
  const newest = await register('newest pending', 5);
  const oldest = await register('oldest pending', 0);
  const middle = await register('middle pending', 2);
  const decided = await register('decided', 1);
  const cancelled = await register('cancelled', 3);
  const dismissed = await register('dismissed', 4);
  const superseded = await register('superseded', 6);
  setNow(at(7));
  assert.equal(service.submit(decided, { requestVersion: 1 }).ok, true);
  assert.equal(service.cancel(cancelled).ok, true);
  assert.equal(service.dismiss(dismissed).ok, true);
  db.prepare("UPDATE decision_requests SET status = 'superseded' WHERE id = ?").run(superseded);

  const ids = (listed: Rec) => {
    assert.equal(listed.ok, true, JSON.stringify(listed));
    return (listed.decisions as Rec[]).map((row) => row.id);
  };
  assert.deepEqual(ids(await call('buildergate.decision.list', {}, sessionActor('key-b'))), [oldest, middle, newest], 'pending by default, longest wait first');
  assert.deepEqual(ids(await call('buildergate.decision.list', { status: 'pending' })), [oldest, middle, newest]);
  assert.deepEqual(ids(await call('buildergate.decision.list', { status: 'decided' })), [decided]);
  assert.deepEqual(ids(await call('buildergate.decision.list', { status: 'cancelled' })), [cancelled]);
  assert.deepEqual(ids(await call('buildergate.decision.list', { status: 'dismissed' })), [dismissed]);
  assert.deepEqual(ids(await call('buildergate.decision.list', { status: 'superseded' })), [superseded]);
  assert.deepEqual(ids(await call('buildergate.decision.list', { status: 'all' })), [oldest, decided, middle, cancelled, dismissed, newest, superseded]);

  const unknown = await call('buildergate.decision.list', { status: 'open' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'DECISION_INVALID');
});

test('IR-DEC-003 AC-2: list rows carry requesterAlive, pendingQuestions and urlPath and no request body', async () => {
  const listSessions = () => [
    { sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a', agentKind: 'claude', workspaceId: 'ws-1', cwd: '/work/a' },
    { sessionKey: 'key-b', alias: 'Agent B', tabId: 'tab-b', agentKind: 'codex', workspaceId: 'ws-0', cwd: '/work/b' },
  ];
  const { call, db, closeSession } = await harness({}, { listSessions });
  const marker = 'BODY-MARKER-only-in-the-request-body';
  const registered = await call('buildergate.decision.request', { ...minimal(), background: marker, references: [{ key: 'R', body: marker }] });
  const id = String(registered.id);
  askQuestion(db, id, { id: 'Q1', itemNo: 1, text: 'Why the cookie?', delivered: true });
  askQuestion(db, id, { id: 'Q2', itemNo: 1, text: 'And the expiry?', delivered: false });
  askQuestion(db, id, { id: 'Q3', itemNo: 1, text: 'Typed in, not answered yet', delivered: true });
  askQuestion(db, id, { id: 'Q4', itemNo: 1, text: 'Withdrawn by the user', delivered: true });
  askQuestion(db, id, { id: 'Q5', itemNo: 1, text: 'Superseded', delivered: false });
  answerQuestion(db, id, 'Q1', 1, 'Because it is safer.');
  setQuestionState(db, id, 'Q4', 'withdrawn');
  setQuestionState(db, id, 'Q5', 'superseded');
  const other = await call('buildergate.decision.request', minimal('another request'), sessionActor('key-b'));
  askQuestion(db, String(other.id), { id: 'Q1', itemNo: 1, text: 'A question on another request', delivered: false });

  const listed = await call('buildergate.decision.list', {});
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const rows = listed.decisions as Rec[];
  const row = rows.find((entry) => entry.id === id) as Rec;
  assert.ok(row, JSON.stringify(rows));
  assert.equal(row.requesterAlive, true);
  assert.equal(row.pendingQuestions, 2, 'Q2 and Q3 still wait; Q1 is answered, Q4 withdrawn, Q5 superseded');
  assert.equal((rows.find((entry) => entry.id === other.id) as Rec).pendingQuestions, 1, 'counted per request');
  closeSession('key-a');
  const afterClose = (await call('buildergate.decision.list', {})).decisions as Rec[];
  assert.equal((afterClose.find((entry) => entry.id === id) as Rec).requesterAlive, false, 'the tab of the requester closed');
  assert.equal((afterClose.find((entry) => entry.id === other.id) as Rec).requesterAlive, true);
  assert.equal(row.urlPath, '/?decision=' + id);
  assert.equal(row.title, 'Login persistence');
  for (const field of ['request', 'answers', 'draft', 'deliveredText', 'background', 'items', 'references']) {
    assert.equal(field in row, false, field + ' is not part of a list row');
  }
  assert.doesNotMatch(JSON.stringify(listed), new RegExp(marker), 'no request body in the list');
});

test('IR-DEC-003 AC-3: a session-bound caller cancels a pending request it did not register; it turns cancelled, the cancelling session is recorded and its waiting questions and undelivered input close', async () => {
  const { call, db, audits, changed } = await harness();
  const registered = await call('buildergate.decision.request', minimal());
  const id = String(registered.id);
  askQuestion(db, id, { id: 'Q1', itemNo: 1, text: 'Delivered and waiting for an answer', delivered: true });
  askQuestion(db, id, { id: 'Q2', itemNo: 1, text: 'Not typed in yet', delivered: false });
  askQuestion(db, id, { id: 'Q3', itemNo: 1, text: 'Already answered', delivered: true });
  answerQuestion(db, id, 'Q3', 1, 'The answer stays on record.');
  const other = await call('buildergate.decision.request', minimal('another request'));
  askQuestion(db, String(other.id), { id: 'Q1', itemNo: 1, text: 'Waits on another request', delivered: false });
  changed.length = 0;
  audits.length = 0;

  const cancelled = await call('buildergate.decision.cancel', { id, reason: 'The direction changed; I will ask again.' }, sessionActor('key-b'));
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(cancelled.id, id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(statusOf(db, id), 'cancelled');
  assert.deepEqual(questionStates(db, id), { Q1: 'superseded', Q2: 'superseded', Q3: 'answered' }, 'waiting questions and the undelivered prompt are closed; an answered one is kept');
  assert.deepEqual(questionStates(db, String(other.id)), { Q1: 'asked' }, 'another request keeps its questions');
  assert.equal(statusOf(db, String(other.id)), 'pending');
  assert.deepEqual(changed, [id], 'the screens hear of it');

  const record = audits.find((event) => event.action === 'buildergate.decision.cancel');
  assert.ok(record, 'the cancel is recorded: ' + JSON.stringify(audits));
  assert.equal(record.actorSessionKey, 'key-b', 'the cancelling session');
  assert.deepEqual(record.targetBinding, { id });
  assert.equal(record.result, 'ok');
  assert.doesNotMatch(JSON.stringify(record), /direction changed/, 'no user text in the audit record');
});

test('IR-DEC-003 AC-3: a cancel from a connection tied to no session is refused and leaves the request pending', async () => {
  const { call, db } = await harness();
  const registered = await call('buildergate.decision.request', minimal());
  const id = String(registered.id);
  const refused = await call('buildergate.decision.cancel', { id }, { type: 'mcp-session', scopes: getDefaultMcpSessionScopes() });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'DECISION_REQUESTER_REQUIRED');
  assert.equal(statusOf(db, id), 'pending');
});

test('IR-DEC-003 AC-4: decision.cancel of a decided request is refused with the current state and changes nothing', async () => {
  const { call, service, db, audits } = await harness();
  const registered = await call('buildergate.decision.request', minimal());
  const id = String(registered.id);
  assert.equal(service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  audits.length = 0;

  const refused = await call('buildergate.decision.cancel', { id }, sessionActor('key-b'));
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.code, 'DECISION_STATE_CONFLICT');
  assert.equal(refused.id, id);
  assert.equal(refused.status, 'decided', 'the current state');
  assert.equal(refused.revision, 1);
  assert.equal(refused.urlPath, '/?decision=' + id);
  assert.equal(statusOf(db, id), 'decided');
  assert.equal(audits.find((event) => event.action === 'buildergate.decision.cancel')?.result, 'denied');

  const missing = await call('buildergate.decision.cancel', { id: 'DR-0999' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'DECISION_NOT_FOUND');
});


// SEC-DEC-001: who may call the decision tools, where they run and what the audit keeps.
const READ_TOOLS = ['buildergate.decision.get', 'buildergate.decision.list', GUIDE, 'buildergate.decision.export', 'buildergate.decision.search'];
const WRITE_TOOLS = ['buildergate.decision.request', 'buildergate.decision.cancel', 'buildergate.decision.explain', 'buildergate.decision.import', 'buildergate.decision.ack', 'buildergate.decision.revise'];
const DECISION_SCOPES = ['mcp:decisions.read', 'mcp:decisions.write'];

const argsFor = (name: string, id = 'DR-0001'): Rec => {
  if (name === 'buildergate.decision.request') return minimal();
  if (name === 'buildergate.decision.get' || name === 'buildergate.decision.cancel' || name === 'buildergate.decision.export' || name === 'buildergate.decision.ack') return { id };
  if (name === 'buildergate.decision.import') return { id, result: 'no machine line' };
  if (name === 'buildergate.decision.revise') return { id, reason: 'Clearer background', operations: [{ op: 'editBackground', background: 'Why we ask.' }] };
  if (name === 'buildergate.decision.search') return { query: 'Login' };
  return {};
};

test('SEC-DEC-001 AC-1: a session-bound actor gets mcp:decisions.read and mcp:decisions.write; the fixed MCP access key gets neither', () => {
  const session = getDefaultMcpSessionScopes();
  const fixed = getFixedMcpAccessKeyScopes();
  for (const scope of DECISION_SCOPES) {
    assert.equal(session.includes(scope), true, 'session default scopes hold ' + scope);
    assert.equal(fixed.includes(scope), false, 'fixed key scopes do not hold ' + scope);
  }
});

test('SEC-DEC-001 AC-1 IR-DEC-004 AC-1: get, list and guide need mcp:decisions.read; request, cancel and explain need mcp:decisions.write', async () => {
  const { call } = await harness();
  const registered = await call('buildergate.decision.request', minimal());
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const id = String(registered.id);
  const withoutDecisionScopes = getDefaultMcpSessionScopes().filter((scope) => !DECISION_SCOPES.includes(scope));
  const only = (scope?: string): Rec => ({ type: 'mcp-session', sessionKey: 'key-a', scopes: scope ? [...withoutDecisionScopes, scope] : withoutDecisionScopes });
  assert.deepEqual([...READ_TOOLS, ...WRITE_TOOLS].sort(), [...MCP_DECISION_TOOL_NAMES].sort(), 'every decision tool has a scope');
  for (const name of READ_TOOLS) {
    assert.equal((await call(name, argsFor(name, id), only())).code, 'INVALID_SCOPE', name + ' without a decision scope');
    assert.equal((await call(name, argsFor(name, id), only('mcp:decisions.write'))).code, 'INVALID_SCOPE', name + ' with write only');
    const read = await call(name, argsFor(name, id), only('mcp:decisions.read'));
    assert.notEqual(read.code, 'INVALID_SCOPE', name + ' with read');
    assert.equal(read.ok, true, name + ' with read: ' + JSON.stringify({ ok: read.ok, code: read.code }));
  }
  for (const name of WRITE_TOOLS) {
    assert.equal((await call(name, argsFor(name, id), only())).code, 'INVALID_SCOPE', name + ' without a decision scope');
    assert.equal((await call(name, argsFor(name, id), only('mcp:decisions.read'))).code, 'INVALID_SCOPE', name + ' with read only');
  }
  const written = await call('buildergate.decision.request', minimal('With write'), only('mcp:decisions.write'));
  assert.equal(written.ok, true, JSON.stringify(written));
  const cancelled = await call('buildergate.decision.cancel', { id: String(written.id) }, only('mcp:decisions.write'));
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
});

test('SEC-DEC-001 AC-2: every decision tool refuses an actor without a session key with DECISION_REQUESTER_REQUIRED, before the scope check', async () => {
  const { call, db } = await harness();
  const registered = await call('buildergate.decision.request', minimal());
  const id = String(registered.id);
  const fixedKey: Rec = { type: 'mcp-fixed-access-key', scopes: getFixedMcpAccessKeyScopes() };
  const noScopes: Rec = { type: 'mcp-session', scopes: [] };
  const allScopes: Rec = { type: 'mcp-session', scopes: getDefaultMcpSessionScopes() };
  for (const name of MCP_DECISION_TOOL_NAMES) {
    for (const [label, actor] of [['fixed key', fixedKey], ['no scopes', noScopes], ['all session scopes', allScopes]] as const) {
      const refused = await call(name, argsFor(name, id), actor);
      assert.equal(refused.ok, false, name + ' / ' + label);
      assert.equal(refused.code, 'DECISION_REQUESTER_REQUIRED', name + ' / ' + label + ': ' + JSON.stringify(refused));
    }
  }
  assert.equal(statusOf(db, id), 'pending', 'the refused cancel left the request pending');
});

test('SEC-DEC-001 AC-2: a fixed-key connection that claimed a session is accepted', async () => {
  const { call } = await harness();
  const claimed: Rec = {
    type: 'mcp-fixed-access-key',
    viaFixedKey: true,
    sessionKey: 'key-a',
    scopes: [...new Set([...getDefaultMcpSessionScopes(), ...getFixedMcpAccessKeyScopes()])],
  };
  const registered = await call('buildergate.decision.request', minimal(), claimed);
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const read = await call('buildergate.decision.get', { id: String(registered.id) }, claimed);
  assert.equal(read.ok, true, JSON.stringify(read));
  const listed = await call('buildergate.decision.list', {}, claimed);
  assert.equal(listed.ok, true, JSON.stringify(listed));
});

const requesterRow = (db: SqliteDatabase, id: string): Rec => ({
  ...(db.prepare(`SELECT requester_session_key, requester_alias, requester_tab_id, agent_kind, workspace_id, workspace_name, cwd
    FROM decision_requests WHERE id = ?`).get(id) as Rec),
});

test('SEC-DEC-001 AC-3: decision.request reads the requester (session key, alias, tab id, agent kind, workspace id and name, cwd) from the connection', async () => {
  const workspaceControl = { listWorkspaces: () => [{ id: 'ws-0', name: 'Other' }, { id: 'ws-1', name: 'Main' }] };
  const listSessions = () => [
    { sessionKey: 'key-b', alias: 'Agent B', tabId: 'tab-b', agentKind: 'codex', workspaceId: 'ws-0', cwd: '/work/b' },
    { sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a', agentKind: 'claude', workspaceId: 'ws-1', cwd: '/work/a' },
  ];
  const { call, db } = await harness({}, { workspaceControl, listSessions });
  const fromA = await call('buildergate.decision.request', minimal('From A'), sessionActor('key-a'));
  assert.equal(fromA.ok, true, JSON.stringify(fromA));
  assert.deepEqual(requesterRow(db, String(fromA.id)), {
    requester_session_key: 'key-a',
    requester_alias: 'Agent A',
    requester_tab_id: 'tab-a',
    agent_kind: 'claude',
    workspace_id: 'ws-1',
    workspace_name: 'Main',
    cwd: '/work/a',
  });
  const fromB = await call('buildergate.decision.request', minimal('From B'), sessionActor('key-b'));
  assert.equal(fromB.ok, true, JSON.stringify(fromB));
  assert.deepEqual(requesterRow(db, String(fromB.id)), {
    requester_session_key: 'key-b',
    requester_alias: 'Agent B',
    requester_tab_id: 'tab-b',
    agent_kind: 'codex',
    workspace_id: 'ws-0',
    workspace_name: 'Other',
    cwd: '/work/b',
  });
});

test('SEC-DEC-001 AC-3: requester fields in the arguments are refused and never stored', async () => {
  const { call, db, service } = await harness();
  const forged: Rec = {
    sessionKey: 'key-z', alias: 'Forged', tabId: 'tab-z', agentKind: 'codex', workspaceId: 'ws-z', workspaceName: 'Forged WS', cwd: '/forged',
  };
  for (const [field, value] of Object.entries(forged)) {
    const refused = await call('buildergate.decision.request', { ...minimal(), [field]: value });
    assert.equal(refused.ok, false, field);
    assert.equal(refused.code, 'DECISION_INVALID', field + ': ' + JSON.stringify(refused));
  }
  const requester = await call('buildergate.decision.request', { ...minimal(), requester: forged });
  assert.equal(requester.code, 'DECISION_INVALID');
  assert.equal(storedCount(service), 0, 'nothing was stored');
  const ok = await call('buildergate.decision.request', minimal(), sessionActor('key-a'));
  const row = requesterRow(db, String(ok.id));
  assert.doesNotMatch(JSON.stringify(row), /key-z|Forged|tab-z|codex|ws-z|forged/);
});

test('SEC-DEC-001 AC-3 AC-6: decision.request from a session key that matches no live session is refused with DECISION_REQUESTER_REQUIRED and stores nothing', async () => {
  const { call, service } = await harness();
  const unbound = await call('buildergate.decision.request', minimal(), { type: 'mcp-session', scopes: getDefaultMcpSessionScopes() });
  const refused = await call('buildergate.decision.request', minimal(), sessionActor('key-gone'));
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.code, 'DECISION_REQUESTER_REQUIRED', JSON.stringify(refused));
  assert.deepEqual(refused, unbound, 'the same refusal as a connection tied to no session');
  assert.equal(storedCount(service), 0, 'nothing was stored');
});

test('SEC-DEC-001 AC-6: a caller whose session is gone can still use decision.get, decision.list and decision.cancel', async () => {
  const { call, service, db } = await harness();
  const registered = await call('buildergate.decision.request', minimal());
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const id = String(registered.id);
  const gone = sessionActor('key-gone');
  const read = await call('buildergate.decision.get', { id }, gone);
  assert.equal(read.ok, true, JSON.stringify(read));
  const listed = await call('buildergate.decision.list', {}, gone);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const cancelled = await call('buildergate.decision.cancel', { id }, gone);
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(statusOf(db, id), 'cancelled');
  const again = await call('buildergate.decision.request', minimal('Another'), gone);
  assert.equal(again.code, 'DECISION_REQUESTER_REQUIRED', JSON.stringify(again));
  assert.equal(storedCount(service), 1, 'the refused request stored nothing');
});

function peerLinksStub(relayed: Rec[]): McpPeerLinks {
  return {
    nodeName: () => 'self',
    hasPeer: () => true,
    call: async (request: Rec) => { relayed.push(request); return { ok: true, relayed: true }; },
  } as unknown as McpPeerLinks;
}

test('SEC-DEC-001 AC-4 FR-MCP-022 AC-11: every decision tool is local only: no server property in its schema and no peer relay', async () => {
  const relayed: Rec[] = [];
  const { call, listTools } = await harness({}, { peerLinks: peerLinksStub(relayed) });
  const tools = listTools().tools as Rec[];
  const registered = await call('buildergate.decision.request', { ...minimal(), server: 'other' });
  assert.equal(registered.ok, true, 'a server argument is dropped, the request runs here: ' + JSON.stringify(registered));
  const id = String(registered.id);
  for (const name of MCP_DECISION_TOOL_NAMES) {
    assert.equal(takesServerArgument(name), false, name + ' takes no server argument');
    const tool = tools.find((entry) => entry.name === name) as Rec;
    assert.ok(tool, name + ' is listed');
    assert.equal(Object.hasOwn((tool.inputSchema as Rec).properties as Rec, 'server'), false, name + ' schema has no server property');
    await call(name, { ...argsFor(name, id), server: 'other' });
    const viaPeerCall = await call('buildergate.peer.call', { peer: 'other', tool: name, arguments: argsFor(name, id) });
    assert.equal(viaPeerCall.ok, false, name + ' through buildergate.peer.call');
    assert.equal(viaPeerCall.code, 'PEER_RELAY_REFUSED', name + ': ' + JSON.stringify(viaPeerCall));
  }
  assert.deepEqual(relayed, [], 'no decision call went over the peer link');
});

test('SEC-DEC-001 AC-5: decision tool audit records hold ids and status only, never markdown or user text', async () => {
  const { call, audits } = await harness();
  const secret = 'USER-TEXT-7f3a';
  const request: Rec = {
    title: 'Title ' + secret,
    background: '**ONLY-MD** ' + secret,
    references: [{ key: 'R1', title: 'Ref ' + secret, body: 'Body ' + secret, source: 'src ' + secret }],
    items: [{ key: 'k', type: 'single', title: 'Item ' + secret, question: 'Q ' + secret, detail: 'D ' + secret,
      options: [option('a', 'A ' + secret), option('b', 'B ' + secret)] }],
  };
  const registered = await call('buildergate.decision.request', request);
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const id = String(registered.id);
  await call('buildergate.decision.request', { ...request, title: 123 });
  await call('buildergate.decision.get', { id });
  await call('buildergate.decision.list', { status: 'all' });
  await call('buildergate.decision.cancel', { id, reason: 'Reason ' + secret });
  await call(GUIDE, {});
  const decisionAudits = audits.filter((event) => String(event.action).startsWith('buildergate.decision.'));
  assert.equal(decisionAudits.length, 6, JSON.stringify(decisionAudits));
  for (const event of decisionAudits) {
    const label = String(event.action);
    assert.doesNotMatch(JSON.stringify(event), new RegExp(secret + '|ONLY-MD|Reason '), label + ' keeps no user text');
    assert.ok(event.targetBinding === undefined || (Object.keys(event.targetBinding as Rec).join() === 'id' && /^DR-\d{4,}$/.test(String((event.targetBinding as Rec).id))),
      label + ' names at most the request id: ' + JSON.stringify(event.targetBinding));
    for (const field of ['reason', 'code'] as const) {
      assert.ok(event[field] === undefined || /^[A-Z_]+$/.test(String(event[field])), label + ' ' + field + ' is a status code: ' + String(event[field]));
    }
  }
  const byAction = (action: string) => decisionAudits.filter((event) => event.action === action);
  assert.deepEqual(byAction('buildergate.decision.request')[0]?.targetBinding, { id }, 'the request names the id it created');
  assert.equal(byAction('buildergate.decision.request')[1]?.result, 'denied');
  assert.equal(byAction('buildergate.decision.request')[1]?.reason, 'DECISION_INVALID');
  assert.deepEqual(byAction('buildergate.decision.get')[0]?.targetBinding, { id }, 'get names the id it read');
  assert.deepEqual(byAction('buildergate.decision.cancel')[0]?.targetBinding, { id });
});


// FR-DEC-002: the authoring guide, one SKILL.md served by buildergate.decision.guide.
const SKILL_URL = new URL('../mcp-skills/decision-request/SKILL.md', import.meta.url);
const skillSource = (): string => readFileSync(SKILL_URL, 'utf8');
const skillSection = (heading: string): string => {
  const section = skillSource().split(/^## /m).find((part) => part.startsWith(heading));
  assert.ok(section, 'SKILL.md has a "## ' + heading + '" section');
  return section;
};
const jsonBlockOf = (section: string): Rec => {
  const block = /```json\n([\s\S]*?)\n```/.exec(section);
  assert.ok(block, 'the section holds a json code block');
  return JSON.parse(block[1]) as Rec;
};

test('FR-DEC-002 AC-1: the guide is one English SKILL.md with front matter name and description only, covering every required topic', () => {
  const skillsRoot = new URL('../mcp-skills/', import.meta.url);
  const skillFiles = readdirSync(skillsRoot, { recursive: true }).map((entry) => String(entry).replace(/\\/g, '/')).filter((entry) => entry.endsWith('SKILL.md'));
  assert.deepEqual(skillFiles, ['decision-request/SKILL.md']);
  const text = skillSource();
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(front, 'SKILL.md starts with front matter');
  const keys = front[1].split('\n').map((line) => /^([^\s#][^:]*):/.exec(line)?.[1]).filter((key) => key !== undefined);
  assert.deepEqual(keys, ['name', 'description']);
  assert.match(front[1], /^name: decision-request$/m);
  assert.doesNotMatch(text, /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]/, 'the guide is written in English');
  const headings = (text.match(/^## .+$/gm) ?? []).join('\n');
  for (const topic of ['When to use it', 'How the answer comes back', 'Request shape', 'Writing items', 'Writing options', 'Markdown rules', 'Mermaid rules',
    'References', 'After you send it', 'Errors and how to fix them', 'Good example', 'Common mistakes']) {
    assert.match(headings, new RegExp('^## ' + topic, 'm'));
  }
  assert.match(skillSection('How the answer comes back'), /arrives[^.]*terminal input|typed into[^.]*terminal/i, 'the answer arrives as terminal input');
  const shape = skillSection('Request shape');
  for (const field of ['title', 'items', 'background', 'references', 'replaces']) assert.match(shape, new RegExp('`' + field + '`'), 'Request shape names ' + field);
  for (const type of ['single', 'multiple', 'text']) assert.match(skillSection('Writing items'), new RegExp('`' + type + '`'), 'Writing items names ' + type);
  assert.match(skillSection('Markdown rules'), /GFM/);
  assert.match(skillSection('Markdown rules'), /raw HTML/i);
  assert.match(skillSection('Mermaid rules'), /```mermaid/);
  assert.match(skillSection('Common mistakes'), /bad example/i, 'the bad example sits in Common mistakes');
  assert.match(skillSection('After you send it'), /compaction[\s\S]*buildergate\.decision\.get|buildergate\.decision\.get[\s\S]*compaction/i);
  assert.match(text, /DR-<n>[^\n]*decision id[^\n]*not a requirement id/i);
});

test('FR-DEC-002 AC-1: the bad example in SKILL.md is refused with DECISION_INVALID', async () => {
  const { call, service } = await harness();
  const answer = await call('buildergate.decision.request', jsonBlockOf(skillSection('Common mistakes')));
  assert.equal(answer.ok, false, JSON.stringify(answer));
  assert.equal(answer.code, 'DECISION_INVALID');
  assert.equal(storedCount(service), 0);
});

test('FR-DEC-002 AC-2: SKILL.md is looked up in src/mcp-skills, dist/mcp-skills and ../dist/mcp-skills and read once through the injected reader', () => {
  const server = resolve('/srv/bg/server');
  assert.equal(decisionSkillCandidates(resolve(server, 'src/services/decision'))[0], resolve(server, 'src/mcp-skills'), 'tsx reads the source first');
  assert.equal(decisionSkillCandidates(resolve(server, 'dist/services/decision'))[0], resolve(server, 'dist/mcp-skills'), 'compiled reads its own copy first');
  assert.equal(decisionSkillCandidates(resolve(server, 'dist-pkg')).includes(resolve(server, 'dist/mcp-skills')), true, 'dist-pkg bundle');

  const bytes = Buffer.from('---\nname: decision-request\n---\n# Caf\u00e9 \u{1F600}\r\n', 'utf8');
  const found = resolve(server, 'dist/mcp-skills/decision-request/SKILL.md');
  const reads: string[] = [];
  const skill = loadDecisionSkill({ here: resolve(server, 'dist/services/decision'), read: (file) => { reads.push(file); return file === found ? bytes : undefined; } });
  assert.equal(skill.ok, true, JSON.stringify(skill));
  if (!skill.ok) return;
  assert.equal(skill.text, bytes.toString('utf8'));
  assert.equal(skill.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(skill.size, bytes.byteLength);
  assert.equal(reads.filter((file) => file === found).length, 1, 'the file is read once');

  const missing = loadDecisionSkill({ here: resolve(server, 'dist/services/decision'), read: () => undefined });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reason, /SKILL\.md/);

  const real = decisionSkill();
  assert.equal(real === decisionSkill(), true, 'the default source is read once and kept');
  assert.equal(real.ok, true, JSON.stringify(real.ok ? {} : real));
  if (!real.ok) return;
  assert.equal(real.text, skillSource());
  assert.equal(real.size, statSync(SKILL_URL).size);
  assert.equal(real.sha256, createHash('sha256').update(readFileSync(SKILL_URL)).digest('hex'));
});

test('FR-DEC-002 AC-3: buildergate.decision.guide with no arguments returns the SKILL.md body byte for byte', async () => {
  const bytes = Buffer.from('---\r\nname: decision-request\r\n---\r\n# Guide  \n\u00e9 \u{1F600}\n\n', 'utf8');
  const injected = loadDecisionSkill({ here: resolve('/srv/bg/server/src/services/decision'), read: () => bytes });
  let reads = 0;
  const counted = loadDecisionSkill({ here: resolve('/srv/bg/server/src/services/decision'), read: () => { reads += 1; return bytes; } });
  const { call } = await harness({}, { decisionSkill: counted });
  const answer = await call(GUIDE, {});
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal((await call(GUIDE, {})).text, answer.text);
  assert.equal(reads, 1, 'the guide serves what was read at start, never reading again per call');
  assert.equal(injected.ok, true);
  assert.equal(Buffer.compare(Buffer.from(String(answer.text), 'utf8'), bytes), 0, 'the injected body, byte for byte');
  assert.equal((JSON.parse(JSON.stringify(answer)) as Rec).text, bytes.toString('utf8'), 'unchanged through the JSON result');

  const real = await harness();
  real.storeOff();
  const served = await real.call(GUIDE, {});
  assert.equal(served.ok, true, 'the guide needs no decision store: ' + JSON.stringify({ ok: served.ok, code: served.code }));
  assert.equal(Buffer.compare(Buffer.from(String(served.text), 'utf8'), readFileSync(SKILL_URL)), 0, 'the SKILL.md file, byte for byte');
});

test('FR-DEC-002 AC-4: decision.request is described in three or four sentences and no guide content is repeated in tool descriptions or instructions', async () => {
  const { listTools } = await harness();
  const tools = listTools().tools as Rec[];
  const description = String((tools.find((tool) => tool.name === 'buildergate.decision.request') as Rec).description);
  const sentences = description.split(/(?<=[.!?])\s+/).filter((sentence) => sentence.trim() !== '');
  assert.equal(sentences.length >= 3 && sentences.length <= 4, true, sentences.length + ' sentences: ' + description);
  assert.match(description, /instead of asking in the terminal/, 'when to use it');
  assert.match(description, /new session[^.]*buildergate\.decision\.guide/, 'read decision.guide first in a new session');
  assert.match(description, /answer arrives[^.]*terminal/, 'the answer arrives as terminal input');
  const htmlLine = sentences.find((sentence) => sentence.includes('backgroundHtml'));
  assert.ok(htmlLine, 'one line on backgroundHtml: ' + description);
  assert.match(htmlLine, /tables/);
  assert.match(htmlLine, /diagrams/);
  assert.match(htmlLine, /when (?:you )?(?:can|possible)/i);
  assert.ok(htmlLine.length <= 140, 'a short line: ' + htmlLine.length);

  const instructions = String((createMcpToolService({ getAgentAliases: () => ({ claude: ['claudep'], codex: ['codexp'] }) }) as { getInstructions: () => string }).getInstructions());
  const schemaDescriptions = (node: unknown): string[] => {
    if (Array.isArray(node)) return node.flatMap(schemaDescriptions);
    if (!node || typeof node !== 'object') return [];
    return Object.entries(node as Rec).flatMap(([key, value]) => (key === 'description' && typeof value === 'string' ? [value] : schemaDescriptions(value)));
  };
  const surfaces = [...tools.map((tool) => String(tool.description)), ...tools.flatMap((tool) => schemaDescriptions(tool.inputSchema)), instructions];
  const guideSentences = skillSource().split('\n').map((line) => line.replace(/^(description:|[-*>#]+|\d+\.)\s*/, ''))
    .flatMap((line) => line.split(/(?<=[.!?])\s+/)).map((sentence) => sentence.trim()).filter((sentence) => sentence.length >= 40);
  assert.ok(guideSentences.length > 10, 'the guide has prose sentences to compare');
  for (const sentence of guideSentences) {
    for (const surface of surfaces) assert.equal(surface.includes(sentence), false, 'guide text repeated outside SKILL.md: ' + sentence);
  }
});

// @req FR-DEC-002 AC-8
test('FR-DEC-002 AC-8: SKILL.md says in one short line to write the background as backgroundHtml with tables and diagrams when possible', () => {
  const lines = skillSource().split('\n').filter((line) => line.includes('`backgroundHtml`') && /tables/.test(line) && /diagrams/.test(line) && /when (?:you )?(?:can|possible)/i.test(line));
  assert.ok(lines.length >= 1, 'a line that asks for backgroundHtml with tables and diagrams');
  assert.ok(lines.some((line) => line.length <= 160), 'one of them is short: ' + lines.join(' | '));
  assert.match(skillSection('Request shape'), /`backgroundHtml`/, 'Request shape names backgroundHtml');
});

// @req FR-DEC-002 AC-8
test('FR-DEC-002 AC-8: the markdown rules say HTML inside background still shows as text and a styled background goes in backgroundHtml', () => {
  const rules = skillSection('Markdown rules');
  assert.doesNotMatch(skillSource(), /Do not write HTML/);
  assert.doesNotMatch(rules, /No raw HTML/);
  const line = rules.split('\n').find((entry) => entry.startsWith('- ') && /raw HTML/i.test(entry));
  assert.ok(line, 'a rule on raw HTML in markdown');
  assert.match(line, /shows as text|appears as text/);
  assert.match(line, /`backgroundHtml`/);
  assert.doesNotMatch(skillSection('Common mistakes'), /Writing HTML/, 'HTML is no longer a mistake');
});

// @req FR-DEC-002 AC-8
test('FR-DEC-002 AC-8: SKILL.md gives the backgroundHtml rules with a short example', () => {
  const section = skillSection('HTML background');
  for (const [rule, pattern] of [
    ['external resources and network never load', /network/i],
    ['scripts run only after the user allows them', /scripts?[^.]*(?:only )?after the user allows/i],
    ['the page reads well without scripts', /without (?:them|scripts|its scripts)/i],
    ['colours through the provided CSS variables', /var\(--fg\)|CSS variables/],
    ['pictures as inline SVG or data: images', /inline SVG[^.]*data:|data:[^.]*inline SVG/],
    ['the 128 KiB limit', /128 KiB/],
    ['mermaid only in the markdown background', /mermaid[^.]*(?:only|markdown)/i],
  ] as const) assert.match(section, pattern, rule);
  for (const variable of ['--bg', '--fg', '--muted', '--line', '--accent', '--raised']) assert.ok(section.includes(variable), variable);
  const example = /```html\n([\s\S]*?)\n```/.exec(section);
  assert.ok(example, 'an html example block');
  assert.ok(example[1].split('\n').length <= 20, 'a short example');
  assert.match(example[1], /<table|<svg/);
  assert.doesNotMatch(example[1], /<script|https?:/, 'the example loads nothing and runs nothing');
});

// FR-DEC-002 AC-9..AC-11: the guide teaches unapplied first, ack, decision.get over the delivered text, revise and search.
const sentencesOf = (text: string): string[] => text.split('\n').map((line) => line.replace(/^(description:|[-*>#]+|\d+\.)\s*/, ''))
  .flatMap((line) => line.split(/(?<=[.!?])\s+/)).map((sentence) => sentence.trim()).filter((sentence) => sentence !== '');
const hasSentence = (text: string, patterns: readonly RegExp[]): boolean =>
  sentencesOf(text).some((sentence) => !/\b(?:do not|don't|never)\b/i.test(sentence) && patterns.every((pattern) => pattern.test(sentence)));

test('FR-DEC-002 AC-9: SKILL.md tells agents to list unapplied decisions first after compaction or a restart, to ack after applying and to read the original with decision.get', () => {
  const after = skillSection('After you send it');
  assert.equal(hasSentence(after, [/compaction/i, /restart/i, /buildergate\.decision\.list/, /`unapplied`/, /\bfirst\b/i]), true, 'list unapplied first after compaction or a restart');
  assert.equal(hasSentence(after, [/buildergate\.decision\.ack/, /after (?:you (?:have )?)?(?:appl|act)/i]), true, 'ack after applying a decision');
  assert.equal(hasSentence(after, [/buildergate\.decision\.get/, /instead of (?:trusting|relying on)/i, /delivered|typed/i]), true, 'read the original with decision.get instead of trusting the delivered text');
});

test('FR-DEC-002 AC-10: SKILL.md tells agents to revise a pending request with buildergate.decision.revise when an explanation changes direction, instead of replacing it', () => {
  const after = skillSection('After you send it');
  assert.equal(hasSentence(after, [/buildergate\.decision\.revise/, /pending/i, /explanation|explain/i, /direction/i, /instead of[^.]*`replaces`/i]), true,
    'revise a pending request when an explanation conversation changes direction, instead of replaces');
  assert.equal(hasSentence(after, [/`replaces`/, /send (?:it|a new request|a new one)/i, /(?:does not fit a revise|cannot revise|no longer pending)/i]), true, 'replaces is kept for a change a revise cannot make');
});

test('FR-DEC-002 AC-11: SKILL.md tells agents to search with buildergate.decision.search before asking a similar decision again', () => {
  assert.equal(hasSentence(skillSection('When to use it'), [/buildergate\.decision\.search/, /\bbefore\b/i, /similar/i, /again/i]), true,
    'search before asking a similar decision again');
});

test('FR-DEC-002 AC-6: the good example request in SKILL.md, and every other request example outside Common mistakes, is accepted by buildergate.decision.request', async () => {
  const { call } = await harness();
  const answer = await call('buildergate.decision.request', jsonBlockOf(skillSection('Good example')));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.match(String(answer.id), /^DR-\d{4,}$/);
  const examples = skillSource().split(/^## /m).filter((section) => !section.startsWith('Common mistakes'))
    .flatMap((section) => [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map((block) => block[1]));
  assert.ok(examples.length >= 1);
  for (const [index, example] of examples.entries()) {
    const accepted = await call('buildergate.decision.request', { ...(JSON.parse(example) as Rec), title: 'Example ' + index });
    assert.equal(accepted.ok, true, 'example ' + index + ': ' + JSON.stringify(accepted));
  }
});


// OPS-DEC-001: the build copies src/mcp-skills to dist/mcp-skills, where the compiled server's decisionSkill looks first.
test('OPS-DEC-001 AC-1: the server build copies src/mcp-skills to dist/mcp-skills right after the shell-integration copy', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
  const steps = manifest.scripts.build.split('&&').map((step) => step.trim());
  const shellCopy = steps.findIndex((step) => step.includes("'src/shell-integration'"));
  assert.notEqual(shellCopy, -1, 'the build copies shell-integration');
  const skillsCopy = steps[shellCopy + 1] ?? '';
  assert.match(skillsCopy, /src\/mcp-skills/, 'the next build step copies mcp-skills: ' + skillsCopy);

  const server = mkdtempSync(join(tmpdir(), 'ops-dec-001-'));
  try {
    mkdirSync(join(server, 'src/mcp-skills/decision-request'), { recursive: true });
    copyFileSync(SKILL_URL, join(server, 'src/mcp-skills/decision-request/SKILL.md'));
    const run = spawnSync(skillsCopy, { cwd: server, shell: true, encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 0, run.stderr);
    const compiledRoot = decisionSkillCandidates(join(server, 'dist/services/decision'))[0];
    assert.equal(compiledRoot, resolve(server, 'dist/mcp-skills'), 'the copy lands where the compiled server reads first');
    assert.equal(readFileSync(join(compiledRoot, 'decision-request/SKILL.md'), 'utf8'), skillSource(), 'SKILL.md is copied byte for byte');
  } finally {
    rmSync(server, { recursive: true, force: true });
  }
});


// IR-DEC-004: buildergate.decision.explain, the agent's answer to an explanation question of one item.

const EXPLAIN = 'buildergate.decision.explain';

const explanationAnswerRows = (db: SqliteDatabase, requestId: string): Rec[] =>
  (db.prepare('SELECT question_id, seq, body, answered_by_session_key, answered_by_alias FROM decision_explanation_answers WHERE request_id = ? ORDER BY question_id, seq')
    .all(requestId) as Rec[]).map((row) => ({ ...row }));

test('IR-DEC-004 AC-1: buildergate.decision.explain is listed with id, item, question, markdown and references, and needs mcp:decisions.write', async () => {
  const { call, listTools } = await harness();
  const tool = (listTools().tools as Rec[]).find((entry) => entry.name === EXPLAIN);
  assert.ok(tool, 'explain is listed');
  const schema = tool.inputSchema as Rec;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual([...(schema.required as string[])].sort(), ['id', 'item', 'markdown']);
  assert.equal(((schema.properties as Rec).markdown as Rec).maxLength, 20000);
  const registered = await call('buildergate.decision.request', minimal());
  const id = String(registered.id);
  const withoutDecisionScopes = getDefaultMcpSessionScopes().filter((scope) => !DECISION_SCOPES.includes(scope));
  const readOnly: Rec = { type: 'mcp-session', sessionKey: 'key-a', scopes: [...withoutDecisionScopes, 'mcp:decisions.read'] };
  const writeOnly: Rec = { type: 'mcp-session', sessionKey: 'key-a', scopes: [...withoutDecisionScopes, 'mcp:decisions.write'] };
  const args = { id, item: 1, markdown: 'Because.' };
  assert.equal((await call(EXPLAIN, args, readOnly)).code, 'INVALID_SCOPE');
  const answered = await call(EXPLAIN, args, writeOnly);
  assert.equal(answered.ok, true, JSON.stringify(answered));
});

test('IR-DEC-004 AC-2: explain from another session stores the markdown as seq 1 with the answering session, answers at once and leaves the request as it was', async () => {
  const { call, db, changed } = await harness();
  const registered = await call('buildergate.decision.request', DESIGN_EXAMPLE_WITHOUT_REPLACES);
  const id = String(registered.id);
  askQuestion(db, id, { id: 'Q1', itemNo: 2, text: 'What do we lose without AC-5?', delivered: true });
  const request = JSON.stringify(db.prepare('SELECT * FROM decision_requests WHERE id = ?').get(id));
  changed.length = 0;
  const markdown = 'Two tests leave the scope:\n\n| test | effect |\n|---|---|\n| a | b |';
  const answered = await call(EXPLAIN, { id, item: 'ac-scope', question: 'Q1', markdown }, sessionActor('key-b'));
  assert.deepEqual(answered, { ok: true, id, question: 'Q1', seq: 1, state: 'answered', decisionStatus: 'pending', urlPath: '/?decision=' + id });
  assert.deepEqual(explanationAnswerRows(db, id), [
    { question_id: 'Q1', seq: 1, body: markdown, answered_by_session_key: 'key-b', answered_by_alias: 'key-b' },
  ], 'the session the connection is bound to; key-b is not live, so its alias is its key');
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM decision_requests WHERE id = ?').get(id)), request, 'the request row is unchanged');
  assert.deepEqual(changed, [id]);
  const read = await call('buildergate.decision.get', { id });
  const explanations = read.explanations as Rec[];
  assert.deepEqual((explanations[0].answers as Rec[]).map((answer) => answer.body), [markdown]);
});

test('IR-DEC-004 AC-2: the references of an answer are kept with it in the stored body, after the markdown', async () => {
  const { call, db } = await harness();
  const id = String((await call('buildergate.decision.request', minimal())).id);
  const references = [{ key: 'AC-5', title: 'Sign out elsewhere', body: 'WHEN the user signs out **elsewhere**', source: 'docs/spec/12.auth.srs.md' }, { key: 'R2' }];
  const answered = await call(EXPLAIN, { id, item: 1, markdown: 'See the references.', references });
  assert.equal(answered.ok, true, JSON.stringify(answered));
  const stored = String(explanationAnswerRows(db, id)[0].body);
  assert.ok(stored.startsWith('See the references.\n'), stored);
  let from = 'See the references.'.length;
  for (const part of ['AC-5', 'Sign out elsewhere', 'WHEN the user signs out **elsewhere**', 'docs/spec/12.auth.srs.md', 'R2']) {
    const found = stored.indexOf(part, from);
    assert.ok(found > 0, part + ' follows in order: ' + stored);
    from = found + part.length;
  }
});

test('IR-DEC-004 AC-5: a late answer to a decided, cancelled, dismissed or superseded request is recorded and answered ok with decisionStatus and a hint that no more is needed', async () => {
  for (const status of ['decided', 'cancelled', 'dismissed', 'superseded'] as const) {
    const { call, service, db } = await harness();
    const id = String((await call('buildergate.decision.request', minimal())).id);
    if (status === 'decided') assert.equal(service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
    if (status === 'cancelled') assert.equal(service.cancel(id).ok, true);
    if (status === 'dismissed') assert.equal(service.dismiss(id).ok, true);
    if (status === 'superseded') assert.equal((await call('buildergate.decision.request', { ...minimal('Newer'), replaces: id })).ok, true);
    const late = await call(EXPLAIN, { id, item: 1, markdown: 'Late.' });
    assert.equal(late.ok, true, status + ': ' + JSON.stringify(late));
    assert.equal(late.decisionStatus, status);
    assert.equal(typeof late.hint, 'string', status);
    assert.match(String(late.hint), /no more/i, status);
    assert.deepEqual(explanationAnswerRows(db, id).map((row) => row.body), ['Late.'], status);
  }
  const { call } = await harness();
  const id = String((await call('buildergate.decision.request', minimal())).id);
  const onTime = await call(EXPLAIN, { id, item: 1, markdown: 'On time.' });
  assert.equal(onTime.decisionStatus, 'pending');
  assert.equal('hint' in onTime, false, 'a pending request needs no hint');
});

test('IR-DEC-004 AC-6: markdown over 20,000 characters answers DECISION_TOO_LARGE and stores nothing; 20,000 characters are accepted', async () => {
  const { call, db } = await harness();
  const id = String((await call('buildergate.decision.request', minimal())).id);
  askQuestion(db, id, { id: 'Q1', itemNo: 1, text: 'Why?', delivered: true });
  db.prepare("UPDATE decision_explanations SET read_at = ? WHERE request_id = ? AND id = 'Q1'").run(START.toISOString(), id);
  const question = (): string => JSON.stringify(db.prepare('SELECT * FROM decision_explanations WHERE request_id = ?').all(id));
  const waiting = question();
  for (const tooLong of ['a'.repeat(20001), '\u{1F600}'.repeat(20001)]) {
    const refused = await call(EXPLAIN, { id, item: 1, markdown: tooLong });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'DECISION_TOO_LARGE', JSON.stringify(refused).slice(0, 200));
    assert.equal(refused.field, 'markdown');
    assert.equal(refused.limit, 20000);
  }
  assert.equal(explanationAnswerRows(db, id).length, 0, 'nothing was stored');
  assert.equal(question(), waiting, 'the waiting question is untouched: no state, read_at or answerer change');
  for (const atLimit of ['a'.repeat(20000), '\u{1F600}'.repeat(20000)]) {
    const accepted = await call(EXPLAIN, { id, item: 1, markdown: atLimit });
    assert.equal(accepted.ok, true, JSON.stringify(accepted).slice(0, 200));
  }
});

test('IR-DEC-004 AC-6: the answer keeps the request size limits (D-024): mermaid blocks of at most 20 KB and 10 an answer, 256 KB in all; over them DECISION_TOO_LARGE stores nothing', async () => {
  const { call, db } = await harness();
  const id = String((await call('buildergate.decision.request', minimal())).id);
  const diagram = '```mermaid\nflowchart LR\n  A --> B\n```';
  const diagrams = (count: number) => Array.from({ length: count }, () => diagram).join('\n\n');
  const over: Array<[string, Rec, string, number]> = [
    ['11 mermaid blocks across markdown and references', { markdown: diagrams(6), references: [{ key: 'R1', body: diagrams(5) }] }, 'mermaid', 10],
    ['a mermaid block over 20 KB', { markdown: '```mermaid\n' + '\u00e9'.repeat(10_300) + '\n```' }, 'markdown', 20 * 1024],
    ['an answer over 256 KB', { markdown: 'x', references: Array.from({ length: 14 }, (_, n) => ({ key: 'R' + n, body: 'b'.repeat(19_000) })) }, 'answer', 256 * 1024],
    ['reference titles and sources that make the answer over 256 KB', {
      markdown: 'x', references: Array.from({ length: 50 }, (_, n) => ({ key: 'R' + n, title: 't'.repeat(20_000), body: 'b', source: 's'.repeat(20_000) })),
    }, 'answer', 256 * 1024],
  ];
  for (const [name, args, field, limit] of over) {
    const refused = await call(EXPLAIN, { id, item: 1, ...args });
    assert.equal(refused.code, 'DECISION_TOO_LARGE', name + ': ' + JSON.stringify(refused).slice(0, 300));
    assert.equal(refused.field, field, name + ': ' + JSON.stringify(refused).slice(0, 300));
    assert.equal(refused.limit, limit, name);
  }
  assert.equal(explanationAnswerRows(db, id).length, 0, 'nothing was stored');
  const within: Array<[string, Rec]> = [
    ['10 mermaid blocks', { markdown: diagrams(5), references: [{ key: 'R1', body: diagrams(5) }] }],
    ['an answer under 256 KB', { markdown: 'x', references: Array.from({ length: 13 }, (_, n) => ({ key: 'R' + n, body: 'b'.repeat(19_000) })) }],
  ];
  for (const [name, args] of within) {
    const accepted = await call(EXPLAIN, { id, item: 1, ...args });
    assert.equal(accepted.ok, true, name + ': ' + JSON.stringify(accepted).slice(0, 300));
  }
});

test('IR-DEC-004 AC-2: malformed explain arguments answer DECISION_INVALID with the path and store nothing', async () => {
  const { call, db } = await harness();
  const id = String((await call('buildergate.decision.request', minimal())).id);
  askQuestion(db, id, { id: 'Q1', itemNo: 1, text: 'Why?', delivered: true });
  const cases: Array<[Rec, string]> = [
    [{ item: 1, markdown: 'x' }, 'id'],
    [{ id, markdown: 'x' }, 'item'],
    [{ id, item: true, markdown: 'x' }, 'item'],
    [{ id, item: 1 }, 'markdown'],
    [{ id, item: 1, markdown: 7 }, 'markdown'],
    [{ id, item: 1, markdown: '' }, 'markdown'],
    [{ id, item: 1, markdown: ' \n\t' }, 'markdown'],
    [{ id, item: 1, markdown: 'a\ud800b' }, 'markdown'],
    [{ id, item: 1, markdown: 'x', references: [{ key: 'R1', body: 'a\udc00' }] }, 'references[0].body'],
    [{ id, item: 1, markdown: 'x', question: 3 }, 'question'],
    [{ id, item: 1, markdown: 'x', references: 'R1' }, 'references'],
    [{ id, item: 1, markdown: 'x', references: [{ title: 'no key' }] }, 'references[0].key'],
    [{ id, item: 1, markdown: 'x', references: [{ key: 'R1', body: 5 }] }, 'references[0].body'],
    [{ id, item: 1, markdown: 'x', references: [{ key: 'R1', extra: 'y' }] }, 'references[0].extra'],
  ];
  for (const [args, path] of cases) {
    const refused = await call(EXPLAIN, args);
    assert.equal(refused.code, 'DECISION_INVALID', path + ': ' + JSON.stringify(refused));
    assert.equal(refused.path, path, JSON.stringify(refused));
  }
  const tooLongReference = await call(EXPLAIN, { id, item: 1, markdown: 'x', references: [{ key: 'R1', body: 'b'.repeat(20001) }] });
  assert.equal(tooLongReference.code, 'DECISION_TOO_LARGE');
  assert.equal(tooLongReference.field, 'references[0].body');
  const unknownItem = await call(EXPLAIN, { id, item: 9, markdown: 'x' });
  assert.equal(unknownItem.code, 'DECISION_INVALID', JSON.stringify(unknownItem));
  const unknownId = await call(EXPLAIN, { id: 'DR-0999', item: 1, markdown: 'x' });
  assert.equal(unknownId.code, 'DECISION_NOT_FOUND');
  assert.equal(explanationAnswerRows(db, id).length, 0, 'nothing was stored');
  assert.equal(String((db.prepare("SELECT state FROM decision_explanations WHERE request_id = ? AND id = 'Q1'").get(id) as Rec).state), 'asked',
    'the waiting question is still waiting');
});

test('IR-DEC-004 AC-2 SEC-DEC-001 AC-5: the explain audit names the request id and keeps no markdown', async () => {
  const { call, audits } = await harness();
  const id = String((await call('buildergate.decision.request', minimal())).id);
  const secret = 'EXPLAIN-TEXT-91c2';
  const answered = await call(EXPLAIN, { id, item: 1, markdown: '**' + secret + '**', references: [{ key: 'R1', body: secret }] });
  assert.equal(answered.ok, true, JSON.stringify(answered));
  const event = audits.find((entry) => entry.action === EXPLAIN) as Rec;
  assert.ok(event, 'the call is audited');
  assert.doesNotMatch(JSON.stringify(event), new RegExp(secret));
  assert.deepEqual(event.targetBinding, { id });
});

const BACKTICKS = '\u0060\u0060\u0060';
const NINE_MARKERS = '> - > - > - > - > x';

test('IR-DEC-002 AC-14: list and quote markers inside a fenced code block do not count toward nesting depth', async () => {
  const samples: Array<{ name: string; background: string }> = [
    { name: 'nine quote and list markers on a line of a backtick block', background: 'intro\n\n' + BACKTICKS + 'text\n' + NINE_MARKERS + '\n' + BACKTICKS },
    { name: 'nine list levels by indentation in a tilde block closed by a longer run', background: '~~~\n' + nestedList(9, (n) => '  '.repeat(n)) + '\n~~~~' },
    { name: 'a shorter run inside the block does not close it', background: BACKTICKS + '\u0060\n' + BACKTICKS + '\n' + NINE_MARKERS + '\n' + BACKTICKS + '\u0060' },
    { name: 'a block inside a two-level quote: the markers after the quote prefix are code', background: '> > ' + BACKTICKS + '\n> > - - - - - - - x\n> > ' + BACKTICKS },
    { name: 'a block indented into a list item: the markers after the indentation are code', background: '- step\n\n  ' + BACKTICKS + 'yaml\n  - - - - - - - - - x\n  ' + BACKTICKS },
    { name: 'a block right after a paragraph line', background: 'Config:\n' + BACKTICKS + '\n' + NINE_MARKERS + '\n' + BACKTICKS + '\nDone.' },
    { name: 'CRLF line ends', background: BACKTICKS + '\r\n' + NINE_MARKERS + '\r\n' + BACKTICKS + '\r\n' },
  ];
  const { call } = await harness();
  for (const sample of samples) {
    const answer = await call('buildergate.decision.request', { ...minimal(sample.name), background: sample.background });
    assert.equal(answer.ok, true, sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
  }
});

test('IR-DEC-002 AC-14: the counted depth is never below the real depth: nine real levels are refused with and without fences, and markers after a closed fence count again', async () => {
  const fenced = BACKTICKS + '\ncode\n' + BACKTICKS;
  const samples: Array<{ name: string; background: string }> = [
    { name: 'nine levels with no fence', background: NINE_MARKERS },
    { name: 'nine levels after a closed fence', background: fenced + '\n\n' + NINE_MARKERS },
    { name: 'nine levels after a closed fence that held markers', background: BACKTICKS + '\n' + NINE_MARKERS + '\n' + BACKTICKS + '\n' + NINE_MARKERS },
    { name: 'nine levels before a fence', background: nestedList(9, (n) => '  '.repeat(n)) + '\n\n' + fenced },
    { name: 'a fence that opens under nine quote markers', background: '> > > > > > > > > ' + BACKTICKS + '\n> > > > > > > > > x\n> > > > > > > > > ' + BACKTICKS },
    { name: 'an unclosed fence in a quote ends with the quote', background: '> ' + BACKTICKS + '\n> code\n\n' + NINE_MARKERS },
    { name: 'an unclosed fence in a list item ends with the item', background: '- a\n  ' + BACKTICKS + '\n- - - - - - - - - x' },
    { name: 'a backtick run with a backtick in its info string opens nothing', background: BACKTICKS + 'a\u0060b\n' + NINE_MARKERS },
    { name: 'a fence run indented as code opens nothing', background: 'intro\n\n    ' + BACKTICKS + '\n\n' + NINE_MARKERS },
    { name: 'a fence run inside an HTML block opens nothing', background: '<div>\n' + BACKTICKS + '\n</div>\n\n' + NINE_MARKERS },
    { name: 'a fence run inside an HTML comment opens nothing', background: '<!--\n' + BACKTICKS + '\n-->\n\n' + NINE_MARKERS },
    { name: 'a run of the other fence character does not close the block', background: '~~~\n' + BACKTICKS + '\n~~~\n' + NINE_MARKERS + '\n' + BACKTICKS },
  ];
  for (const sample of samples) {
    const { call, service } = await harness();
    const answer = await call('buildergate.decision.request', { ...minimal(sample.name), background: sample.background });
    assert.equal(answer.code, 'DECISION_TOO_LARGE', sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.equal(answer.field, 'background', sample.name);
    assert.equal(answer.limit, 8, sample.name);
    assert.equal(storedCount(service), 0, sample.name + ' stores nothing');
  }
});

test('IR-DEC-002 AC-14: the quote prefix of the lines inside a fenced block in a two-level quote keeps its depth and its structure weight', async () => {
  // Each line inside weighs its depth (2) times the lines and markers before it (3 a line): 1,000 lines weigh 3,003,000.
  const quoted = (lines: number) => '> > ' + BACKTICKS + '\n' + '> > x\n'.repeat(lines) + '> > ' + BACKTICKS;
  const { call, service } = await harness();
  const over = await call('buildergate.decision.request', { ...minimal(), background: quoted(1_000) });
  assert.equal(over.code, 'DECISION_TOO_LARGE', JSON.stringify(over).slice(0, 300));
  assert.equal(over.field, 'request');
  assert.equal(over.limit, 3_000_000);
  assert.equal(storedCount(service), 0);
  const within = await call('buildergate.decision.request', { ...minimal(), background: quoted(900) });
  assert.equal(within.ok, true, JSON.stringify(within).slice(0, 300));
  // The same lines with markers after the prefix weigh the same: the markers are code, the prefix is not.
  const marked = await call('buildergate.decision.request', { ...minimal(), background: '> > ' + BACKTICKS + '\n' + '> > - - - - - - - x\n'.repeat(900) + '> > ' + BACKTICKS });
  assert.equal(marked.ok, true, JSON.stringify(marked).slice(0, 300));
});

test('IR-DEC-002 AC-14: an HTML block ends at a blank line only: a fence run after a line of markers alone inside it opens nothing', async () => {
  const samples: Array<{ name: string; background: string }> = [
    { name: 'a lone quote marker inside the HTML block', background: '<div>\n>\n' + BACKTICKS + '\n\n' + NINE_MARKERS },
    { name: 'a lone list marker inside the HTML block', background: '<div>\n-\n' + BACKTICKS + '\n\n' + NINE_MARKERS },
    { name: 'indented marker lines inside the HTML block, then a tilde run', background: '<a>\n   > <x\n      > -\n~~~~\n\n>  > - > - > - > - > x' },
  ];
  for (const sample of samples) {
    const { call, service } = await harness();
    const answer = await call('buildergate.decision.request', { ...minimal(sample.name), background: sample.background });
    assert.equal(answer.code, 'DECISION_TOO_LARGE', sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.equal(answer.field, 'background', sample.name);
    assert.equal(answer.limit, 8, sample.name);
    assert.equal(storedCount(service), 0, sample.name + ' stores nothing');
  }
});

test('IR-DEC-002 AC-14: nine real levels are refused without a fence when the list items stay open under a line of quote markers alone', async () => {
  const samples: Array<{ name: string; background: string }> = [
    { name: 'five quote markers that continue four open list items', background: '> - > - > - > - a\n>   >   >   >   > x' },
    { name: 'a quote marker at the content column of eight open list items', background: nestedList(8, (n) => '  '.repeat(n)) + '\n' + '  '.repeat(8) + '> x' },
    { name: 'an ordered marker that cannot interrupt a paragraph is text, so the quote after it is real', background: 'para\n2. ' + BACKTICKS + '\n   ' + NINE_MARKERS },
    { name: 'quote markers at other columns on the next line still continue the list items of the quote', background: '   >  1. - -\n>         > - > - > x' },
    { name: 'a fence run four columns into a list item is text while a wider item is open, in no quote', background: '- a\n\n  1.    para\n      ' + BACKTICKS + '\n        ' + NINE_MARKERS },
    { name: 'a fence run four columns into a quote is text while a wide item is open in the quote', background: '> 1.    para\n>     ' + BACKTICKS + '\n>       ' + NINE_MARKERS },
    { name: 'a closing run indented eight columns is code, so the next run closes the block', background: BACKTICKS + '\n        ' + BACKTICKS + '\n' + BACKTICKS + '\n' + NINE_MARKERS },
    { name: 'an HTML comment not closed on its line holds the fence run after it', background: '<!-- a >\n' + BACKTICKS + '\n-->\n' + NINE_MARKERS },
    { name: 'a list item whose text starts five columns after its marker has its content right after the marker', background: '-      x\n\n  > - > - > - > - x' },
  ];
  for (const sample of samples) {
    const { call, service } = await harness();
    const answer = await call('buildergate.decision.request', { ...minimal(sample.name), background: sample.background });
    assert.equal(answer.code, 'DECISION_TOO_LARGE', sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.equal(answer.field, 'background', sample.name);
    assert.equal(answer.limit, 8, sample.name);
    assert.equal(storedCount(service), 0, sample.name + ' stores nothing');
  }
});

test('IR-DEC-002 AC-14: markers inside a fenced block of a list item, of a list marker line and after a closed HTML comment do not count toward nesting depth', async () => {
  const fencedMarkers = (indent: string): string => indent + BACKTICKS + '\n' + indent + NINE_MARKERS + '\n' + indent + BACKTICKS;
  const samples: Array<{ name: string; background: string }> = [
    { name: 'a block indented four columns into a nested list item', background: '- a\n  - b\n\n' + fencedMarkers('    ') },
    { name: 'a block under a two-digit ordered item', background: '10. step\n\n' + fencedMarkers('    ') },
    { name: 'a fence on the line of its list marker', background: '1. ' + BACKTICKS + 'bash\n   ' + NINE_MARKERS + '\n   ' + BACKTICKS },
    { name: 'a top-level block after a block on a list marker line', background: '1. ' + BACKTICKS + 'bash\n   npm i\n   ' + BACKTICKS + '\n\ntext\n\n' + fencedMarkers('') },
    { name: 'a fence after a bullet and a quote marker', background: '- > ' + BACKTICKS + '\n  > ' + NINE_MARKERS + '\n  > ' + BACKTICKS },
    { name: 'a block after an HTML comment closed on its line', background: '<!-- note -->\n\n' + fencedMarkers('') },
    { name: 'a block right after an HTML comment closed on its line', background: '<!-- a --> b\n' + fencedMarkers('') },
  ];
  const { call } = await harness();
  for (const sample of samples) {
    const answer = await call('buildergate.decision.request', { ...minimal(sample.name), background: sample.background });
    assert.equal(answer.ok, true, sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
  }
});

test('IR-DEC-002 AC-13 AC-14: list items a later marker closes are not counted as open: tight lists of five to eight real levels with no blank line between them are accepted', async () => {
  const samples: Array<{ name: string; background: string }> = [
    { name: 'bullets and numbers by turns, four columns a level, five levels', background: '- Setup\n1.  Prepare\n    - Tools\n    1.  Install node\n        - Check version\n        1.  Use nvm\n            - Pick LTS\n            1.  Run nvm install\n                - Verify\n' },
    { name: 'an outline of eight levels, a heading, then a list of five levels four columns apart', background: '## Deep outline\n' + nestedList(8, (n) => '  '.repeat(n)) + '\n## Other\n' + nestedList(5, (n) => '    '.repeat(n)) + '\n' },
    { name: 'an outline of eight levels, then a list of five levels four columns apart', background: nestedList(8, (n) => '  '.repeat(n)) + '\n' + nestedList(5, (n) => '    '.repeat(n)) },
    { name: 'a task list of six levels with sibling items of other markers', background: '2)  [x] and user user tab the to server browser\n    1)  [x] then a over session\n- [x] and to and config browser a user opens over when\n    - session and starts starts is and websocket starts\n        1.  starts when browser when\n        - session user server terminal the terminal when over\n            1. **a**: then output when output to terminal\n                - and config browser session websocket websocket the\n                    -  **user**: opens config browser and starts server opens' },
    { name: 'an outline of seven levels in a quote, then a list of five levels four columns apart in the quote', background: nestedList(7, (n) => '> ' + '  '.repeat(n)) + '\n' + nestedList(5, (n) => '> ' + '    '.repeat(n)) },
  ];
  const { call } = await harness();
  for (const sample of samples) {
    const answer = await call('buildergate.decision.request', { ...minimal(sample.name), background: sample.background });
    assert.equal(answer.ok, true, sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
  }
});

test('IR-DEC-002 AC-13 AC-14: a tight list weighs what its real levels weigh: 1,146 lines of four levels with sibling markers are accepted and 1,300 are over the weight limit', async () => {
  const unit = ['- a', '1.  b', '    - c', '    1.  d', '        - e', '        1.  f', '            - g'];
  const tight = (lines: number): string => Array.from({ length: lines }, (_, n) => unit[n % unit.length]).join('\n');
  const { call, service } = await harness();
  const within = await call('buildergate.decision.request', { ...minimal(), background: tight(1_146) });
  assert.equal(within.ok, true, JSON.stringify(within).slice(0, 300));
  const stored = storedCount(service);
  const over = await call('buildergate.decision.request', { ...minimal(), background: tight(1_300) });
  assert.equal(over.code, 'DECISION_TOO_LARGE', JSON.stringify(over).slice(0, 300));
  assert.equal(over.field, 'request');
  assert.equal(over.limit, 3_000_000);
  assert.equal(storedCount(service), stored, 'the request over the limit stores nothing');
});

test('IR-DEC-002 AC-14: a line that looks like a closer four columns into an item is text and closes nothing: nine real levels after it are refused', async () => {
  const seven = '> - > - > - > x';
  const samples: Array<{ name: string; background: string }> = [
    { name: 'a list marker before the content of an open item', background: '- a\n     - b\n      - c\n       ' + seven },
    { name: 'a list marker before the content of an open item, in a quote', background: '> - a\n>      - b\n>       - c\n>        > - > - > - x' },
    { name: 'a quote marker before the content of an open item', background: '- a\n     - b\n      > c\n       ' + seven },
    { name: 'a heading before the content of an open item', background: '- a\n     - b\n      # h\n       ' + seven },
    { name: 'a list marker four columns in while a quote holds the paragraph', background: '- a\n  > - para\n      - c\n  >   > - > - > - x' },
  ];
  for (const sample of samples) {
    const { call, service } = await harness();
    const answer = await call('buildergate.decision.request', { ...minimal(sample.name), background: sample.background });
    assert.equal(answer.code, 'DECISION_TOO_LARGE', sample.name + ': ' + JSON.stringify(answer).slice(0, 300));
    assert.equal(answer.field, 'background', sample.name);
    assert.equal(answer.limit, 8, sample.name);
    assert.equal(storedCount(service), 0, sample.name + ' stores nothing');
  }
});

// IR-DEC-007: buildergate.decision.export and buildergate.decision.import.
const EXPORT = 'buildergate.decision.export';
const IMPORT = 'buildergate.decision.import';
const withDiagram = (title = 'Login persistence'): Rec => ({ ...minimal(title), background: 'Why.\n\n```mermaid\ngraph TD; A-->B\n```' });
const docHashOf = (db: SqliteDatabase, id: string): string => String((db.prepare('SELECT doc_hash FROM decision_requests WHERE id = ?').get(id) as Rec).doc_hash);
const bgdr = (db: SqliteDatabase, id: string, over: Rec = {}): string => 'RESULT-SUMMARY-TEXT\n-----\nBGDR1:'
  + Buffer.from(JSON.stringify({ v: 1, id, hash: docHashOf(db, id), by: 'Kim Lee', at: '2026-12-05T01:02:03.000Z', lang: 'en',
    answers: [{ itemNo: 1, itemKey: null, selectedOptionKeys: ['cookie'], otherText: null, text: null, note: 'safer', via: 'user' }], overallNote: null, ...over }), 'utf8').toString('base64url') + ';';
const registerOne = async (h: Harness, request: Rec = withDiagram()): Promise<string> => {
  const registered = await h.call('buildergate.decision.request', request);
  assert.equal(registered.ok, true, JSON.stringify(registered));
  return String(registered.id);
};

test('IR-DEC-007 AC-1 AC-11 SEC-DEC-001 AC-7: export takes {id, lang?, theme?} under mcp:decisions.read and import takes {id, result} under mcp:decisions.write, with no parameter that fills or submits', async () => {
  const h = await harness();
  const tools = h.listTools().tools as Rec[];
  const schemaOf = (name: string): Rec => (tools.find((tool) => tool.name === name) as Rec).inputSchema as Rec;
  const exported = schemaOf(EXPORT);
  assert.deepEqual(Object.keys(exported.properties as Rec).sort(), ['id', 'lang', 'theme']);
  assert.deepEqual([((exported.properties as Rec).lang as Rec).enum, ((exported.properties as Rec).theme as Rec).enum, exported.required, exported.additionalProperties], [['en', 'ko'], ['light', 'dark'], ['id'], false]);
  const imported = schemaOf(IMPORT);
  assert.deepEqual(Object.keys(imported.properties as Rec).sort(), ['id', 'result']);
  assert.deepEqual([[...(imported.required as string[])].sort(), imported.additionalProperties], [['id', 'result'], false]);
  const id = await registerOne(h);
  const filling = await h.call(IMPORT, { id, result: bgdr(h.db, id), fill: true, submit: true });
  assert.equal(filling.ok, false, 'an argument outside the schema is refused: ' + JSON.stringify({ ok: filling.ok, code: filling.code }));
  assert.equal(statusOf(h.db, id), 'pending');
  assert.equal((await h.call(EXPORT, { id })).ok, true, 'a default session actor may export');
  assert.equal((await h.call(IMPORT, { id, result: bgdr(h.db, id) })).ok, true, 'a default session actor may import');
});

test('IR-DEC-007 AC-2 AC-3 AC-4 AC-9 FR-DEC-001 AC-15: export builds the file with the one builder, no diagrams and the asked theme, hands it to the injected writer and never answers the HTML', async () => {
  const h = await harness();
  const id = await registerOne(h);
  const answer = await h.call(EXPORT, { id });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ['bytes', 'diagrams', 'documentHash', 'fileName', 'id', 'ok', 'path', 'relativePath', 'status', 'warning']);
  const light = h.service.exportHtml(id, { theme: 'light', diagrams: [] });
  assert.ok(light.ok);
  assert.deepEqual(h.written, [{ sessionKey: 'key-a', fileName: light.file.fileName, html: light.file.html }], 'light without a theme, written for the caller session');
  assert.deepEqual([answer.id, answer.status, answer.fileName, answer.bytes, answer.documentHash, answer.diagrams],
    [id, 'pending', light.file.fileName, light.file.bytes, docHashOf(h.db, id), { drawn: 0, asSource: 1 }]);
  assert.deepEqual([answer.path, answer.relativePath], ['/work/a/.buildergate/mcp-docs/' + light.file.fileName, '.buildergate/mcp-docs/' + light.file.fileName]);
  assert.match(String(answer.warning), /whole request/);
  assert.match(String(answer.warning), /source text/);
  assert.equal(JSON.stringify(answer).includes('<!doctype'), false, 'the HTML is never in the answer');
  assert.ok(light.file.html.includes('graph TD; A--&gt;B'), 'the mermaid block is source text');

  const dark = await h.call(EXPORT, { id, theme: 'dark', lang: 'ko' });
  assert.equal(dark.ok, true, JSON.stringify(dark));
  const builtDark = h.service.exportHtml(id, { theme: 'dark', lang: 'ko', diagrams: [] });
  assert.ok(builtDark.ok);
  assert.equal(h.written[1].html, builtDark.file.html);
  assert.notEqual(h.written[1].html, light.file.html);
  for (const bad of [{ id, theme: 'sepia' }, { id, lang: 'fr' }, { lang: 'en' }]) assert.equal((await h.call(EXPORT, bad)).ok, false, JSON.stringify(bad));
  assert.equal(h.written.length, 2);

  assert.equal((await h.call('buildergate.decision.cancel', { id })).ok, true);
  const cancelled = await h.call(EXPORT, { id });
  assert.deepEqual([cancelled.ok, cancelled.status], [true, 'cancelled'], 'a request in any status is exported');
  h.db.prepare('UPDATE decision_requests SET request_json = NULL WHERE id = ?').run(id);
  assert.equal((await h.call(EXPORT, { id })).code, 'DECISION_DOCUMENT_UNAVAILABLE');
  assert.equal((await h.call(EXPORT, { id: 'DR-0404' })).code, 'DECISION_NOT_FOUND');
  assert.equal(h.written.length, 3);
});

test('IR-DEC-007 AC-6: export answers DECISION_EXPORT_NO_FOLDER when the writer finds no session folder, and when no writer is wired', async () => {
  const refusing: DecisionExportWriter = { write: async () => ({ ok: false, code: 'DECISION_EXPORT_NO_FOLDER', reason: 'the calling session has no folder' }) };
  for (const control of [{ exportWriter: refusing }, { exportWriter: undefined }]) {
    const h = await harness(control);
    const id = await registerOne(h);
    const refused = await h.call(EXPORT, { id });
    assert.deepEqual([refused.ok, refused.code], [false, 'DECISION_EXPORT_NO_FOLDER'], JSON.stringify(refused));
    assert.equal('path' in refused, false);
  }
});

test('IR-DEC-007 AC-10 SEC-DEC-003 AC-12: import stages the result as the caller session and tells that the user applies it; over a result the user staged it is refused with the current state', async () => {
  const h = await harness();
  const id = await registerOne(h);
  const answer = await h.call(IMPORT, { id, result: bgdr(h.db, id) });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ['checks', 'decidedBy', 'hint', 'id', 'ok', 'staged', 'status']);
  assert.deepEqual([answer.id, answer.status, answer.staged, answer.decidedBy], [id, 'pending', true, 'Kim Lee']);
  assert.match(String(answer.hint), /user[^.]*decision window/);
  assert.deepEqual({ ...(h.db.prepare('SELECT staged_by, staged_by_alias, filled_at FROM decision_imports WHERE request_id = ?').get(id) as Rec) },
    { staged_by: 'key-a', staged_by_alias: 'Agent A', filled_at: null });
  const state = h.service.get(id);
  assert.ok(state.ok);
  assert.deepEqual([state.decision.status, state.decision.revision, state.decision.draft.length], ['pending', 0, 0]);

  assert.equal(h.service.stageImportedResult(id, bgdr(h.db, id, { by: 'The user pick' }), 'user').ok, true);
  const refused = await h.call(IMPORT, { id, result: bgdr(h.db, id, { by: 'Intruder' }) });
  assert.deepEqual([refused.ok, refused.code, refused.id, refused.status], [false, 'DECISION_STATE_CONFLICT', id, 'pending'], JSON.stringify(refused));
  assert.equal('decision' in refused, false, 'the refusal carries the state, not the record');
  assert.equal((h.db.prepare('SELECT decided_by FROM decision_imports WHERE request_id = ?').get(id) as Rec).decided_by, 'The user pick');
  assert.equal((await h.call(IMPORT, { id, result: 'no machine line' })).code, 'DECISION_RESULT_UNREADABLE');
  assert.equal((await h.call(IMPORT, { id })).ok, false);
});

test('SEC-DEC-003 AC-13: every decision tool, import included and in repeated order, leaves a pending request pending at revision 0 with an empty draft and no terminal delivery', async () => {
  const h = await harness();
  const id = await registerOne(h);
  // decision.cancel is the one tool whose purpose is a status change (to cancelled, never decided); it runs last, below.
  const calls: Array<[string, () => Rec]> = [
    ['buildergate.decision.request', () => minimal('Another request')],
    ['buildergate.decision.get', () => ({ id })],
    ['buildergate.decision.list', () => ({ status: 'all' })],
    [GUIDE, () => ({})],
    ['buildergate.decision.explain', () => ({ id, item: 1, markdown: 'A note from the agent.' })],
    [EXPORT, () => ({ id })],
    [IMPORT, () => ({ id, result: bgdr(h.db, id) })],
    ['buildergate.decision.ack', () => ({ id, note: 'Applied it' })],
    ['buildergate.decision.revise', () => ({ id, reason: 'Clearer background', operations: [{ op: 'editBackground', background: 'Why we ask.' }] })],
    ['buildergate.decision.search', () => ({ query: 'Login' })],
  ];
  assert.deepEqual([...calls.map(([name]) => name), 'buildergate.decision.cancel'].sort(), [...MCP_DECISION_TOOL_NAMES].sort(), 'every decision tool is run');
  const pendingUntouched = (label: string): void => {
    const state = h.service.get(id);
    assert.ok(state.ok);
    assert.deepEqual([state.decision.status, state.decision.revision, state.decision.draft.length, state.decision.answers.length, state.decision.deliveryState, state.decision.deliveredText, state.decision.decidedAt],
      ['pending', 0, 0, 0, 'none', null, null], label);
    assert.equal(Number((h.db.prepare('SELECT count(*) AS n FROM decision_answers WHERE request_id = ?').get(id) as Rec).n), 0, label + ': no answer of any revision');
  };
  for (const order of [calls, [...calls].reverse(), calls]) {
    for (const [name, args] of order) await h.call(name, args());
    pendingUntouched('after one pass');
  }
  assert.equal(h.service.stageImportedResult(id, bgdr(h.db, id, { by: 'The user pick' }), 'user').ok, true);
  for (const [name, args] of [...calls, ...calls]) await h.call(name, args());
  pendingUntouched('with a result the user staged');
  const staged = h.service.get(id);
  assert.equal(staged.ok && staged.decision.stagedImport?.decidedBy, 'The user pick', 'a later MCP import does not replace it');
  assert.equal(h.service.fillFromImport(id).ok, true, 'only the user fills');
  await h.call(IMPORT, { id, result: bgdr(h.db, id) });
  const filled = h.service.get(id);
  assert.deepEqual(filled.ok && [filled.decision.status, filled.decision.revision, filled.decision.stagedImport?.decidedBy, filled.decision.stagedImport?.filled], ['pending', 0, 'The user pick', true]);
  assert.equal((await h.call('buildergate.decision.cancel', { id })).ok, true);
  const closed = h.service.get(id);
  assert.deepEqual(closed.ok && [closed.decision.status, closed.decision.revision, closed.decision.answers.length, closed.decision.deliveryState], ['cancelled', 0, 0, 'none'], 'cancel withdraws; it never decides');
});

test('SEC-DEC-001 AC-8: export and import are local only: no server argument and no relay over a peer link', async () => {
  const relayed: Rec[] = [];
  const h = await harness({}, { peerLinks: peerLinksStub(relayed) });
  const id = await registerOne(h);
  for (const name of [EXPORT, IMPORT]) {
    assert.equal(takesServerArgument(name), false, name);
    const viaPeerCall = await h.call('buildergate.peer.call', { peer: 'other', tool: name, arguments: argsFor(name, id) });
    assert.deepEqual([viaPeerCall.ok, viaPeerCall.code], [false, 'PEER_RELAY_REFUSED'], name);
  }
  assert.deepEqual(relayed, []);
  assert.equal(h.written.length, 0);
});

test('SEC-DEC-001 AC-9: the audit of export and import holds the request id only, never byte counts, the result text, the decider name or the file path', async () => {
  const h = await harness();
  const id = await registerOne(h);
  const result = bgdr(h.db, id);
  const exported = await h.call(EXPORT, { id });
  await h.call(IMPORT, { id, result });
  await h.call(IMPORT, { id, result: result.replace('BGDR1:', 'BGDR9:') });
  const events = h.audits.filter((event) => event.action === EXPORT || event.action === IMPORT);
  assert.equal(events.length, 3, JSON.stringify(events));
  const machineLine = result.slice(result.indexOf('BGDR1:') + 6, result.indexOf('BGDR1:') + 40);
  for (const event of events) {
    const text = JSON.stringify(event);
    for (const secret of ['Kim Lee', 'RESULT-SUMMARY-TEXT', machineLine, '/work/a', '.buildergate', String(exported.fileName), String(exported.bytes), 'bytes']) {
      assert.equal(text.includes(secret), false, String(event.action) + ' audit holds ' + secret + ': ' + text);
    }
    assert.ok(event.targetBinding === undefined || JSON.stringify(event.targetBinding) === JSON.stringify({ id }), text);
  }
  assert.deepEqual(events.slice(0, 2).map((event) => event.targetBinding), [{ id }, { id }]);
});

test('IR-DEC-007 AC-12 FR-DEC-002 AC-7: the two descriptions and SKILL.md say when to export, that the path is a copy for sending and that import only stages, with the server instructions unchanged', async () => {
  const h = await harness();
  const tools = h.listTools().tools as Rec[];
  const descriptionOf = (name: string): string => String((tools.find((tool) => tool.name === name) as Rec).description);
  assert.match(descriptionOf(EXPORT), /cannot open|no access|without access/i, 'when to export');
  assert.match(descriptionOf(EXPORT), /copy/i);
  assert.match(descriptionOf(EXPORT), /send/i);
  assert.match(descriptionOf(IMPORT), /only stages/i);
  assert.match(descriptionOf(IMPORT), /decision window/i);
  const skill = skillSource();
  for (const needed of [EXPORT, IMPORT, 'copy for sending', 'only stages']) assert.ok(skill.includes(needed), 'SKILL.md tells: ' + needed);
  const instructions = String((createMcpToolService({ getAgentAliases: () => ({ claude: ['claudep'], codex: ['codexp'] }) }) as { getInstructions: () => string }).getInstructions());
  assert.equal(/decision\.(export|import)/.test(instructions), false, 'the server instructions name neither tool');
  const guideSentences = skill.split('\n').map((line) => line.replace(/^(description:|[-*>#]+|\d+\.)\s*/, ''))
    .flatMap((line) => line.split(/(?<=[.!?])\s+/)).map((sentence) => sentence.trim()).filter((sentence) => sentence.length >= 40);
  for (const sentence of guideSentences) {
    for (const name of [EXPORT, IMPORT]) assert.equal(descriptionOf(name).includes(sentence), false, 'guide text repeated in ' + name + ': ' + sentence);
  }
});


// FR-DEC-025: buildergate.decision.ack marks a decided request applied; decision.list lists the caller's unapplied ones.
const ACK = 'buildergate.decision.ack';

/** A request made by key-a over MCP and decided in the window; its delivery then put in the given state. */
async function decidedOverMcp(h: Harness, title = 'Applied one', state = 'delivered'): Promise<string> {
  const made = await h.call('buildergate.decision.request', minimal(title));
  assert.equal(made.ok, true, JSON.stringify(made));
  const id = String(made.id);
  const decided = h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] });
  assert.equal(decided.ok, true, JSON.stringify(decided).slice(0, 300));
  h.db.prepare('UPDATE decision_requests SET delivery_state = ? WHERE id = ?').run(state, id);
  return id;
}

test('FR-DEC-025 AC-1 AC-6 buildergate.decision.ack from the requester marks a decided request applied, keeps its state and tells the screens', async () => {
  const h = await harness();
  const id = await decidedOverMcp(h);
  h.changed.length = 0;
  const acked = await h.call(ACK, { id, note: 'Moved the token to a cookie' });
  assert.equal(acked.ok, true, JSON.stringify(acked));
  assert.equal(JSON.stringify([acked.id, acked.status, acked.deliveryState, acked.appliedAt, acked.appliedNote]),
    JSON.stringify([id, 'decided', 'delivered', START.toISOString(), 'Moved the token to a cookie']));
  const row = { ...(h.db.prepare('SELECT status, delivery_state, applied_note, applied_by_session_key, applied_revision FROM decision_requests WHERE id = ?').get(id) as Rec) };
  assert.equal(JSON.stringify(row), JSON.stringify({ status: 'decided', delivery_state: 'delivered', applied_note: 'Moved the token to a cookie', applied_by_session_key: 'key-a', applied_revision: 1 }));
  assert.equal(h.changed.join(','), id);
});

test('FR-DEC-025 AC-2 buildergate.decision.ack on a pending request is refused with DECISION_STATE_CONFLICT and its current state', async () => {
  const h = await harness();
  const made = await h.call('buildergate.decision.request', minimal());
  const refused = await h.call(ACK, { id: String(made.id) });
  assert.equal(JSON.stringify([refused.ok, refused.code, refused.id, refused.status]), JSON.stringify([false, 'DECISION_STATE_CONFLICT', made.id, 'pending']));
  assert.equal('decision' in refused, false, 'the refusal carries the state, not the record');
});

test('FR-DEC-025 AC-3 buildergate.decision.ack from another session is refused with DECISION_NOT_PERMITTED and changes nothing', async () => {
  const h = await harness();
  const id = await decidedOverMcp(h);
  const refused = await h.call(ACK, { id }, sessionActor('key-b'));
  assert.equal(JSON.stringify([refused.ok, refused.code]), JSON.stringify([false, 'DECISION_NOT_PERMITTED']));
  assert.equal((h.db.prepare('SELECT applied_at FROM decision_requests WHERE id = ?').get(id) as Rec).applied_at, null);
});

test('FR-DEC-025 AC-4 buildergate.decision.ack refuses a note over 200 code points or with a line break with DECISION_INVALID at path note, and an unknown argument', async () => {
  const h = await harness();
  const id = await decidedOverMcp(h);
  for (const note of ['n'.repeat(201), 'one\ntwo']) {
    const refused = await h.call(ACK, { id, note });
    assert.equal(JSON.stringify([refused.ok, refused.code, refused.path]), JSON.stringify([false, 'DECISION_INVALID', 'note']), JSON.stringify(refused));
  }
  const extra = await h.call(ACK, { id, applied: true });
  assert.equal(JSON.stringify([extra.ok, extra.code, extra.path]), JSON.stringify([false, 'DECISION_INVALID', 'applied']));
  assert.equal((h.db.prepare('SELECT applied_at FROM decision_requests WHERE id = ?').get(id) as Rec).applied_at, null);
  const acked = await h.call(ACK, { id });
  assert.equal(JSON.stringify([acked.ok, acked.appliedNote]), JSON.stringify([true, null]));
});

test('FR-DEC-025 AC-7 decision.list with status unapplied lists the calling session\'s decided requests without an applied mark', async () => {
  const workspaceControl = { listWorkspaces: () => [{ id: 'ws-1', name: 'Main' }] };
  const listSessions = () => [
    { sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a', agentKind: 'claude', workspaceId: 'ws-1', cwd: '/work/a' },
    { sessionKey: 'key-b', alias: 'Agent B', tabId: 'tab-b', agentKind: 'codex', workspaceId: 'ws-1', cwd: '/work/b' },
  ];
  const h = await harness({}, { workspaceControl, listSessions });
  const open = await decidedOverMcp(h, 'Open one');
  const applied = await decidedOverMcp(h, 'Applied one');
  assert.equal((await h.call(ACK, { id: applied })).ok, true);
  const fromB = await h.call('buildergate.decision.request', minimal('From B'), sessionActor('key-b'));
  assert.equal(h.service.submit(String(fromB.id), { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] }).ok, true);
  const listed = await h.call('buildergate.decision.list', { status: 'unapplied' });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal((listed.decisions as Rec[]).map((row) => row.id).join(','), open);
  const forB = await h.call('buildergate.decision.list', { status: 'unapplied' }, sessionActor('key-b'));
  assert.equal((forB.decisions as Rec[]).map((row) => row.id).join(','), String(fromB.id));
  const schema = ((h.listTools().tools as Rec[]).find((tool) => tool.name === 'buildergate.decision.list') as Rec).inputSchema as Rec;
  assert.equal(((schema.properties as Rec).status as { enum: string[] }).enum.includes('unapplied'), true);
});

test('FR-DEC-025 AC-8 decision.list rows and decision.get carry appliedAt and appliedNote, null while unapplied', async () => {
  const h = await harness();
  const id = await decidedOverMcp(h);
  const fieldsOf = async (): Promise<string> => {
    const row = ((await h.call('buildergate.decision.list', { status: 'all' })).decisions as Rec[]).find((entry) => entry.id === id) as Rec;
    const got = await h.call('buildergate.decision.get', { id });
    return JSON.stringify([row.appliedAt, row.appliedNote, got.appliedAt, got.appliedNote]);
  };
  assert.equal(await fieldsOf(), JSON.stringify([null, null, null, null]));
  assert.equal((await h.call(ACK, { id, note: 'done' })).ok, true);
  const at = START.toISOString();
  assert.equal(await fieldsOf(), JSON.stringify([at, 'done', at, 'done']));
});

test('FR-DEC-025 AC-1 the ack audit names the request id only, never the note', async () => {
  const h = await harness();
  const id = await decidedOverMcp(h);
  const secret = 'NOTE-TEXT-91c2';
  await h.call(ACK, { id, note: secret });
  await h.call(ACK, { id, note: secret }, sessionActor('key-b'));
  const events = h.audits.filter((event) => event.action === ACK);
  assert.equal(events.length, 2);
  for (const event of events) assert.equal(JSON.stringify(event).includes(secret), false, JSON.stringify(event));
  assert.equal(JSON.stringify(events[0].targetBinding), JSON.stringify({ id }));
});


// IR-DEC-003 AC-2 after #413: the decision.list contract end to end through the MCP tool, unapplied included.
const TWO_SESSIONS = {
  workspaceControl: { listWorkspaces: () => [{ id: 'ws-1', name: 'Main' }] },
  listSessions: () => [
    { sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a', agentKind: 'claude', workspaceId: 'ws-1', cwd: '/work/a' },
    { sessionKey: 'key-b', alias: 'Agent B', tabId: 'tab-b', agentKind: 'codex', workspaceId: 'ws-1', cwd: '/work/b' },
  ],
};

test('IR-DEC-003 AC-2: the decision.list schema offers pending, decided, cancelled, dismissed, superseded, all and unapplied, and no status lists pending', async () => {
  const h = await harness();
  const schema = ((h.listTools().tools as Rec[]).find((tool) => tool.name === 'buildergate.decision.list') as Rec).inputSchema as Rec;
  const status = (schema.properties as Rec).status as { type: string; enum: string[] };
  assert.equal(status.type, 'string');
  assert.equal([...status.enum].sort().join(','), ['all', 'cancelled', 'decided', 'dismissed', 'pending', 'superseded', 'unapplied'].sort().join(','));
  assert.equal(schema.additionalProperties, false);
  const pendingId = String((await h.call('buildergate.decision.request', minimal('still pending'))).id);
  const decidedId = await decidedOverMcp(h, 'decided one');
  const byDefault = await h.call('buildergate.decision.list', {});
  assert.equal(byDefault.ok, true, JSON.stringify(byDefault));
  assert.equal((byDefault.decisions as Rec[]).map((row) => String(row.id) + ':' + String(row.status)).join(','), pendingId + ':pending');
  assert.notEqual(pendingId, decidedId);
});

test('IR-DEC-003 AC-2: decision.list unapplied returns only the caller\'s decided requests without an applied mark, longest wait first', async () => {
  const h = await harness({}, TWO_SESSIONS);
  const at = (hours: number) => new Date(START.getTime() + hours * 3_600_000);
  const register = async (title: string, hours: number, sessionKey = 'key-a'): Promise<string> => {
    h.setNow(at(hours));
    const made = await h.call('buildergate.decision.request', minimal(title), sessionActor(sessionKey));
    assert.equal(made.ok, true, JSON.stringify(made));
    return String(made.id);
  };
  const newer = await register('newer decided', 4);
  const older = await register('older decided', 1);
  const pending = await register('still pending', 0);
  const acked = await register('acked', 2);
  const toA = await register('asked by B, delivered to A', 3, 'key-b');
  const onlyB = await register('B only', 0.5, 'key-b');
  const cancelled = await register('cancelled', 0.2);
  const dismissed = await register('dismissed', 0.3);
  const superseded = await register('superseded', 0.4);
  assert.equal(h.service.cancel(cancelled).ok, true);
  assert.equal(h.service.dismiss(dismissed).ok, true);
  h.db.prepare("UPDATE decision_requests SET status = 'superseded' WHERE id = ?").run(superseded);
  const decideOrder = [toA, acked, newer, onlyB, older];
  for (const [index, id] of decideOrder.entries()) {
    h.setNow(at(5 + index));
    assert.equal(h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true, id);
  }
  h.db.prepare('UPDATE decision_requests SET delivery_target_session_key = ? WHERE id = ?').run('key-a', toA);
  h.setNow(at(10));
  assert.equal((await h.call(ACK, { id: acked })).ok, true);

  const forA = await h.call('buildergate.decision.list', { status: 'unapplied' });
  assert.equal(forA.ok, true, JSON.stringify(forA));
  assert.equal((forA.decisions as Rec[]).map((row) => row.id).join(','), [older, toA, newer].join(','), 'created first comes first, not decided first');
  assert.equal((forA.decisions as Rec[]).every((row) => row.status === 'decided'), true);
  const forB = await h.call('buildergate.decision.list', { status: 'unapplied' }, sessionActor('key-b'));
  assert.equal((forB.decisions as Rec[]).map((row) => row.id).join(','), [onlyB, toA].join(','), 'B asked both; the one delivered to A stays B\'s too');
  assert.equal([pending, acked, cancelled, dismissed, superseded].some((id) => (forA.decisions as Rec[]).some((row) => row.id === id)), false);
});

test('IR-DEC-003 AC-2: unapplied rows carry appliedAt and appliedNote as null and no request body; after ack the decided row carries them set', async () => {
  const h = await harness();
  const marker = 'BODY-MARKER-unapplied-row';
  const made = await h.call('buildergate.decision.request', { ...minimal('With a body'), background: marker, references: [{ key: 'R', body: marker }] });
  assert.equal(made.ok, true, JSON.stringify(made));
  const id = String(made.id);
  assert.equal(h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);

  const unapplied = await h.call('buildergate.decision.list', { status: 'unapplied' });
  const row = (unapplied.decisions as Rec[]).find((entry) => entry.id === id) as Rec;
  assert.ok(row, JSON.stringify(unapplied).slice(0, 300));
  assert.equal(JSON.stringify(['appliedAt' in row, row.appliedAt, 'appliedNote' in row, row.appliedNote]), JSON.stringify([true, null, true, null]));
  assert.equal(JSON.stringify([row.requesterAlive, row.pendingQuestions, row.urlPath]), JSON.stringify([true, 0, '/?decision=' + id]));
  for (const field of ['request', 'answers', 'draft', 'deliveredText', 'background', 'items', 'references']) {
    assert.equal(field in row, false, field + ' is not part of a list row');
  }
  assert.equal(JSON.stringify(unapplied).includes(marker), false, 'no request body in the unapplied list');

  const ackedAt = new Date(START.getTime() + 3_600_000);
  h.setNow(ackedAt);
  assert.equal((await h.call(ACK, { id, note: 'applied it' })).ok, true);
  const after = await h.call('buildergate.decision.list', { status: 'unapplied' });
  assert.equal((after.decisions as Rec[]).length, 0, 'an acked request is no longer unapplied');
  const decided = await h.call('buildergate.decision.list', { status: 'decided' });
  const ackedRow = (decided.decisions as Rec[]).find((entry) => entry.id === id) as Rec;
  assert.equal(JSON.stringify([ackedRow.appliedAt, ackedRow.appliedNote]), JSON.stringify([ackedAt.toISOString(), 'applied it']));
  assert.equal(JSON.stringify(decided).includes(marker), false, 'no request body in the decided list');
});


// FR-DEC-026: buildergate.decision.revise changes a pending request in place; decision.get carries its version and changes.
const REVISE = 'buildergate.decision.revise';
const ADD_SESSION_OPTION = { op: 'addOptions', item: 1, options: [{ key: 'session', label: 'Session storage' }] };

test('FR-DEC-026 AC-1 AC-2: buildergate.decision.revise from the requester applies the operations, answers requestVersion 2 and tells the screens', async () => {
  const h = await harness();
  const made = await h.call('buildergate.decision.request', minimal());
  const id = String(made.id);
  const read = await h.call('buildergate.decision.get', { id });
  assert.equal(JSON.stringify([read.requestVersion, read.revision, read.changes]), JSON.stringify([1, 0, []]), 'requestVersion is its own field beside the answer revision');
  h.changed.length = 0;
  const revised = await h.call(REVISE, { id, reason: 'A third place came up', operations: [ADD_SESSION_OPTION] });
  assert.equal(revised.ok, true, JSON.stringify(revised));
  assert.equal(JSON.stringify([revised.id, revised.status, revised.requestVersion, revised.revision]), JSON.stringify([id, 'pending', 2, 0]));
  assert.equal(h.changed.join(','), id);
  const stored = JSON.parse(String((h.db.prepare('SELECT request_json FROM decision_requests WHERE id = ?').get(id) as Rec).request_json));
  assert.equal(JSON.stringify(stored.items[0].options.map((entry: Rec) => entry.key)), '["cookie","local","session"]');
});

test('FR-DEC-026 AC-3: buildergate.decision.revise from another session is refused with DECISION_NOT_PERMITTED, and on a decided request with DECISION_STATE_CONFLICT and its state', async () => {
  const h = await harness();
  const made = await h.call('buildergate.decision.request', minimal());
  const id = String(made.id);
  const other = await h.call(REVISE, { id, reason: 'Mine now', operations: [ADD_SESSION_OPTION] }, sessionActor('key-b'));
  assert.equal(JSON.stringify([other.ok, other.code]), JSON.stringify([false, 'DECISION_NOT_PERMITTED']));
  assert.equal(typeof other.message, 'string');
  const decidedId = await decidedOverMcp(h);
  const decided = await h.call(REVISE, { id: decidedId, reason: 'Too late', operations: [ADD_SESSION_OPTION] });
  assert.equal(JSON.stringify([decided.ok, decided.code, decided.id, decided.status]), JSON.stringify([false, 'DECISION_STATE_CONFLICT', decidedId, 'decided']));
  assert.equal('decision' in decided, false, 'the refusal carries the state, not the record');
  const unchanged = await h.call('buildergate.decision.get', { id });
  assert.equal(unchanged.requestVersion, 1);
});

test('FR-DEC-026 AC-5 AC-9: buildergate.decision.revise refuses an unknown argument, an unknown operation and a missing reason with DECISION_INVALID and the path', async () => {
  const h = await harness();
  const id = String((await h.call('buildergate.decision.request', minimal())).id);
  const cases: Array<[Rec, string]> = [
    [{ id, reason: 'x', operations: [ADD_SESSION_OPTION], title: 'New title' }, 'title'],
    [{ id, reason: 'x', operations: [{ op: 'setType', item: 1, type: 'multiple' }] }, 'operations[0].op'],
    [{ id, operations: [ADD_SESSION_OPTION] }, 'reason'],
    [{ id, reason: 'one\ntwo', operations: [ADD_SESSION_OPTION] }, 'reason'],
    [{ reason: 'x', operations: [ADD_SESSION_OPTION] }, 'id'],
  ];
  for (const [args, path] of cases) {
    const refused = await h.call(REVISE, args);
    assert.equal(JSON.stringify([refused.ok, refused.code, refused.path]), JSON.stringify([false, 'DECISION_INVALID', path]), JSON.stringify(refused));
  }
  assert.equal((await h.call('buildergate.decision.get', { id })).requestVersion, 1);
});

test('FR-DEC-026 AC-11 AC-15: decision.get carries the changes after the seen version, and with includeVersions every stored version with its reason and time', async () => {
  const h = await harness();
  const id = String((await h.call('buildergate.decision.request', minimal())).id);
  assert.equal((await h.call(REVISE, { id, reason: 'A third place came up', operations: [ADD_SESSION_OPTION] })).ok, true);
  const read = await h.call('buildergate.decision.get', { id });
  assert.equal(read.requestVersion, 2);
  assert.equal(JSON.stringify(read.changes), JSON.stringify([
    { target: 'option', kind: 'added', itemNo: 1, optionKey: 'session', before: null, after: { key: 'session', label: 'Session storage' } },
  ]));
  assert.equal('versions' in read, false);
  const withVersions = await h.call('buildergate.decision.get', { id, includeVersions: true });
  assert.equal(JSON.stringify(withVersions.versions), JSON.stringify([
    { version: 2, reason: 'A third place came up', createdAt: START.toISOString(), questionId: null, answerSeq: null },
  ]));
  const wrong = await h.call('buildergate.decision.get', { id, includeVersions: 'yes' });
  assert.equal(JSON.stringify([wrong.ok, wrong.code, wrong.path]), JSON.stringify([false, 'DECISION_INVALID', 'includeVersions']));
});

test('FR-DEC-026 AC-1: the audit of buildergate.decision.revise names the request id only, never the reason or the revised text', async () => {
  const h = await harness();
  const id = String((await h.call('buildergate.decision.request', minimal())).id);
  await h.call(REVISE, { id, reason: 'SECRET-REASON', operations: [{ op: 'editBackground', background: 'SECRET-BODY' }] });
  await h.call(REVISE, { id, reason: 'SECRET-REASON', operations: [{ op: 'nope' }] });
  const events = h.audits.filter((event) => event.action === REVISE);
  assert.equal(events.length, 2, JSON.stringify(events));
  for (const event of events) assert.equal(/SECRET-/.test(JSON.stringify(event)), false, JSON.stringify(event));
  assert.equal(JSON.stringify(events[0].targetBinding), JSON.stringify({ id }));
});


// @req IR-DEC-002 AC-10
test('IR-DEC-002 AC-10: no decision tool but buildergate.decision.revise changes the stored request body, and revise changes it only for the requester session of a pending request', async () => {
  const h = await harness();
  const bodyOf = (id: string): string => String((h.db.prepare('SELECT request_json FROM decision_requests WHERE id = ?').get(id) as Rec).request_json);
  const id = await registerOne(h);
  const original = bodyOf(id);
  const stateOf = (requestId: string): string => {
    const state = h.service.get(requestId);
    assert.ok(state.ok);
    return JSON.stringify([state.decision.status, state.decision.revision, state.decision.draft.length, state.decision.answers.length]);
  };
  const untouched = JSON.stringify(['pending', 0, 0, 0]);
  // [tool, arguments, the result it answers, the state it leaves]. ack on a pending request is refused; its success path runs below.
  const others: Array<[string, Rec, string, string]> = [
    ['buildergate.decision.request', minimal('Another request'), '[true,null]', untouched],
    ['buildergate.decision.get', { id }, '[true,null]', untouched],
    ['buildergate.decision.list', { status: 'all' }, '[true,null]', untouched],
    [GUIDE, {}, '[true,null]', untouched],
    [EXPLAIN, { id, item: 1, markdown: 'A note from the agent.' }, '[true,null]', untouched],
    [EXPORT, { id }, '[true,null]', untouched],
    [IMPORT, { id, result: bgdr(h.db, id) }, '[true,null]', untouched],
    [ACK, { id, note: 'Applied it' }, '[false,"DECISION_STATE_CONFLICT"]', untouched],
    ['buildergate.decision.search', { query: 'Login' }, '[true,null]', untouched],
    ['buildergate.decision.cancel', { id, reason: 'Not needed' }, '[true,null]', JSON.stringify(['cancelled', 0, 0, 0])],
  ];
  assert.equal(JSON.stringify([...others.map(([name]) => name), REVISE].sort()), JSON.stringify([...MCP_DECISION_TOOL_NAMES].sort()), 'every decision tool is covered');
  for (const [name, args, answer, after] of others) {
    const result = await h.call(name, args);
    assert.equal(JSON.stringify([result.ok, result.code ?? null]), answer, name + ': ' + JSON.stringify(result).slice(0, 200));
    assert.equal(stateOf(id), after, name + ' neither decides nor answers for the user');
    assert.equal(bodyOf(id) === original, true, name + ' leaves the request body as it was');
  }
  const decidedId = await decidedOverMcp(h);
  const decidedBody = bodyOf(decidedId);
  const decidedState = stateOf(decidedId);
  const acked = await h.call(ACK, { id: decidedId, note: 'Applied it' });
  assert.equal(JSON.stringify([acked.ok, acked.code ?? null]), '[true,null]', JSON.stringify(acked).slice(0, 200));
  assert.equal(stateOf(decidedId), decidedState, 'ack keeps the decided request as it was');
  assert.equal(bodyOf(decidedId) === decidedBody, true, 'ack leaves the request body as it was');

  const pendingId = String((await h.call('buildergate.decision.request', minimal('Revised one'))).id);
  const before = bodyOf(pendingId);
  const other = await h.call(REVISE, { id: pendingId, reason: 'Mine now', operations: [ADD_SESSION_OPTION] }, sessionActor('key-b'));
  assert.equal(JSON.stringify([other.ok, other.code]), JSON.stringify([false, 'DECISION_NOT_PERMITTED']));
  assert.equal(bodyOf(pendingId) === before, true, 'another session cannot change the body');
  const own = await h.call(REVISE, { id: pendingId, reason: 'A third place came up', operations: [ADD_SESSION_OPTION] });
  assert.equal(JSON.stringify([own.ok, own.requestVersion]), JSON.stringify([true, 2]), JSON.stringify(own));
  const revised = bodyOf(pendingId);
  assert.equal(revised === before, false, 'the requester session changes the body');
  assert.equal((await h.call('buildergate.decision.cancel', { id: pendingId, reason: 'Not needed' })).ok, true);
  const late = await h.call(REVISE, { id: pendingId, reason: 'Too late', operations: [{ op: 'editBackground', background: 'Late.' }] });
  assert.equal(JSON.stringify([late.ok, late.code, late.status]), JSON.stringify([false, 'DECISION_STATE_CONFLICT', 'cancelled']), JSON.stringify(late));
  assert.equal(bodyOf(pendingId) === revised, true, 'a request that is no longer pending keeps its body');
});


test('IR-DEC-003 AC-1: decision.get gives a session that did not register the request its original with followUp, status, revision, requestVersion with the changes after the seen version, answers with via, the overall note, explanations with their answer bodies, the delivery, the delivered text, appliedAt, appliedNote and urlPath', async () => {
  const h = await harness();
  const sent: Rec = { ...minimal(), followUp: 'Report back which store you chose.' };
  const made = await h.call('buildergate.decision.request', sent);
  assert.equal(made.ok, true, JSON.stringify(made));
  const id = String(made.id);
  const reader = sessionActor('key-b');

  const first = await h.call('buildergate.decision.get', { id }, reader);
  assert.equal(JSON.stringify([first.ok, first.status, first.revision, first.requestVersion]), JSON.stringify([true, 'pending', 0, 1]));
  assert.equal(JSON.stringify(first.changes), '[]', 'nothing changed after registration');
  assert.equal(JSON.stringify(first.request), JSON.stringify(sent), 'the original, as sent');

  const revised = await h.call(REVISE, {
    id,
    reason: 'Clearer option names',
    operations: [{ op: 'editOption', item: 1, option: 'local', set: { label: 'Browser storage' } }, ADD_SESSION_OPTION],
  });
  assert.equal(JSON.stringify([revised.ok, revised.requestVersion]), JSON.stringify([true, 2]), JSON.stringify(revised));

  const second = await h.call('buildergate.decision.get', { id }, reader);
  assert.equal(JSON.stringify([second.ok, second.status, second.revision, second.requestVersion]), JSON.stringify([true, 'pending', 0, 2]));
  assert.equal(JSON.stringify(second.changes), JSON.stringify([
    { target: 'option', kind: 'edited', itemNo: 1, optionKey: 'local', before: { label: 'Local storage' }, after: { label: 'Browser storage' } },
    { target: 'option', kind: 'added', itemNo: 1, optionKey: 'session', before: null, after: { key: 'session', label: 'Session storage' } },
  ]));

  askQuestion(h.db, id, { id: 'Q1', itemNo: 1, text: 'Why not a cookie?', delivered: true });
  answerQuestion(h.db, id, 'Q1', 1, 'A cookie needs **CSRF** checks.');
  const submitted = h.service.submit(id, {
    answers: [{ itemNo: 1, selectedOptionKeys: ['session'], note: 'Per tab is fine.', via: 'user' }],
    overallNote: 'Ship it this week.',
    requestVersion: 2,
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted).slice(0, 300));
  h.db.prepare("UPDATE decision_requests SET delivery_state = 'delivered', delivered_at = ?, delivered_text = ?, delivery_target_session_key = 'key-a' WHERE id = ?")
    .run('2026-12-02T05:03:10.000Z', 'DELIVERED-TEXT', id);
  const appliedAt = new Date('2026-12-02T06:00:00.000Z');
  h.setNow(appliedAt);
  const acked = await h.call(ACK, { id, note: 'Moved the token to session storage.' });
  assert.equal(acked.ok, true, JSON.stringify(acked).slice(0, 300));

  const read = await h.call('buildergate.decision.get', { id }, reader);
  assert.equal(read.ok, true, JSON.stringify(read).slice(0, 300));
  const stored = String((h.db.prepare('SELECT request_json FROM decision_requests WHERE id = ?').get(id) as Rec).request_json);
  assert.equal(JSON.stringify(read.request), JSON.stringify(JSON.parse(stored)), 'the request parsed from request_json');
  const request = read.request as Rec;
  assert.equal(request.followUp, 'Report back which store you chose.');
  assert.equal(JSON.stringify(((request.items as Rec[])[0].options as Rec[]).map((entry) => entry.label)), JSON.stringify(['Cookie', 'Browser storage', 'Session storage']));
  assert.equal(JSON.stringify([read.id, read.status, read.revision, read.requestVersion]), JSON.stringify([id, 'decided', 1, 2]));
  assert.equal(JSON.stringify((read.changes as Rec[]).map((change) => [change.kind, change.optionKey])), JSON.stringify([['edited', 'local'], ['added', 'session']]),
    'the user has not seen version 2, so its changes stay');
  const answers = read.answers as Rec[];
  assert.equal(JSON.stringify(answers.map((answer) => [answer.item, JSON.stringify(answer.selected), answer.note, answer.via])),
    JSON.stringify([[1, '["session"]', 'Per tab is fine.', 'user']]));
  assert.equal(read.overallNote, 'Ship it this week.');
  const explanations = read.explanations as Rec[];
  assert.equal(JSON.stringify(explanations.map((entry) => [entry.question, entry.item, entry.text, entry.state])), JSON.stringify([['Q1', 1, 'Why not a cookie?', 'answered']]));
  assert.equal(JSON.stringify((explanations[0].answers as Rec[]).map((answer) => answer.body)), JSON.stringify(['A cookie needs **CSRF** checks.']));
  const delivery = read.delivery as Rec;
  assert.equal(JSON.stringify([delivery.state, delivery.at, delivery.session]), JSON.stringify(['delivered', '2026-12-02T05:03:10.000Z', 'key-a']));
  assert.equal(read.deliveredText, 'DELIVERED-TEXT');
  assert.equal(JSON.stringify([read.appliedAt, read.appliedNote]), JSON.stringify([appliedAt.toISOString(), 'Moved the token to session storage.']));
  assert.equal(read.urlPath, '/?decision=' + id);
  assert.equal('docPath' in read, false, 'no file path: decision.get is the only route back to the original');

  assert.equal(h.service.markExplanationsRead(id, undefined, 2).ok, true);
  const seen = await h.call('buildergate.decision.get', { id }, reader);
  assert.equal(JSON.stringify([seen.requestVersion, JSON.stringify(seen.changes)]), JSON.stringify([2, '[]']), 'once version 2 is seen, no change is after it');
});


// FR-DEC-027: buildergate.decision.search over MCP.
const SEARCH = 'buildergate.decision.search';

test('FR-DEC-027 AC-1: buildergate.decision.search takes a closed schema, needs mcp:decisions.read and answers requests with id, title, status, summary and matches plus the mode', async () => {
  const h = await harness();
  const tool = (h.listTools().tools as Rec[]).find((entry) => entry.name === SEARCH) as Rec;
  assert.ok(tool, 'the search tool is listed');
  const schema = tool.inputSchema as Rec;
  assert.equal(schema.additionalProperties, false);
  assert.equal(JSON.stringify(schema.required), JSON.stringify(['query']));
  const limit = (schema.properties as Rec).limit as Rec;
  assert.equal(JSON.stringify([limit.type, limit.minimum, limit.maximum, limit.default]), JSON.stringify(['integer', 1, 20, 10]));
  const id = String((await h.call('buildergate.decision.request', minimal('Login persistence'))).id);
  await h.call('buildergate.decision.request', minimal('Unrelated choice'));
  const found = await h.call(SEARCH, { query: 'persistence' });
  assert.equal(found.ok, true, JSON.stringify(found).slice(0, 300));
  assert.equal(found.mode, 'substring', 'no index in this harness');
  const requests = found.requests as Rec[];
  assert.equal(JSON.stringify(requests.map((request) => [request.id, request.title, request.status, request.summary])), JSON.stringify([[id, 'Login persistence', 'pending', '']]));
  assert.equal(JSON.stringify(requests[0].matches), JSON.stringify([{ locator: 'title', excerpt: 'Login persistence' }]));
  const unknown = await h.call(SEARCH, { query: 'x', body: 'y' });
  assert.equal(JSON.stringify([unknown.ok, unknown.code, unknown.path]), JSON.stringify([false, 'DECISION_INVALID', 'body']));
  const tooMany = await h.call(SEARCH, { query: 'x', limit: 21 });
  assert.equal(JSON.stringify([tooMany.ok, tooMany.code]), JSON.stringify([false, 'DECISION_INVALID']));
});

test('FR-DEC-027 AC-1 SEC-DEC-001 AC-5: the search audit keeps no query text, no excerpt and no title', async () => {
  const h = await harness();
  const secret = 'SEARCH-TEXT-4d1e';
  await h.call('buildergate.decision.request', minimal('Title ' + secret));
  const found = await h.call(SEARCH, { query: secret });
  assert.equal(found.ok, true);
  assert.equal((found.requests as Rec[]).length, 1);
  const event = h.audits.find((entry) => entry.action === SEARCH) as Rec;
  assert.ok(event, 'the call is audited');
  assert.doesNotMatch(JSON.stringify(event), new RegExp(secret));
  assert.equal(event.targetBinding, undefined, 'a search names no request id');
});


// SEC-DEC-001 AC-10 AC-11: the scopes, the local-only tuple and the audit of ack, revise and search.
test('SEC-DEC-001 AC-10: search needs mcp:decisions.read, ack and revise need mcp:decisions.write, and all three stay local only through the decision tool tuple', async () => {
  const relayed: Rec[] = [];
  const h = await harness({}, { peerLinks: peerLinksStub(relayed) });
  const session = getDefaultMcpSessionScopes();
  const fixed = getFixedMcpAccessKeyScopes();
  assert.equal(JSON.stringify(DECISION_SCOPES.map((scope) => [session.includes(scope), fixed.includes(scope)])), JSON.stringify([[true, false], [true, false]]),
    'a session-bound actor holds both decision scopes, the fixed key neither');
  const decidedId = await decidedOverMcp(h);
  const pendingId = String((await h.call('buildergate.decision.request', minimal('Pending one'))).id);
  const withoutDecisionScopes = session.filter((scope) => !DECISION_SCOPES.includes(scope));
  const only = (scope?: string): Rec => ({ type: 'mcp-session', sessionKey: 'key-a', scopes: scope ? [...withoutDecisionScopes, scope] : withoutDecisionScopes });
  const cases: Array<[string, string, Rec]> = [
    [SEARCH, 'mcp:decisions.read', { query: 'Login' }],
    [ACK, 'mcp:decisions.write', { id: decidedId, note: 'applied' }],
    [REVISE, 'mcp:decisions.write', { id: pendingId, reason: 'Clearer', operations: [ADD_SESSION_OPTION] }],
  ];
  for (const [name, needed, args] of cases) {
    const other = needed === 'mcp:decisions.read' ? 'mcp:decisions.write' : 'mcp:decisions.read';
    assert.equal(String((await h.call(name, args, only())).code), 'INVALID_SCOPE', name + ' without a decision scope');
    assert.equal(String((await h.call(name, args, only(other))).code), 'INVALID_SCOPE', name + ' with ' + other + ' only');
    const allowed = await h.call(name, args, only(needed));
    assert.equal(JSON.stringify([allowed.ok, allowed.code ?? null]), JSON.stringify([true, null]), name + ' with ' + needed);
  }
  const tools = h.listTools().tools as Rec[];
  for (const [name, , args] of cases) {
    assert.equal((MCP_DECISION_TOOL_NAMES as readonly string[]).includes(name), true, name + ' is in the decision tool tuple');
    assert.equal(takesServerArgument(name), false, name + ' takes no server argument');
    const tool = tools.find((entry) => entry.name === name) as Rec | undefined;
    assert.ok(tool, name + ' is listed');
    assert.equal(Object.hasOwn((tool.inputSchema as Rec).properties as Rec, 'server'), false, name + ' schema has no server property');
    const viaPeerCall = await h.call('buildergate.peer.call', { peer: 'other', tool: name, arguments: args });
    assert.equal(JSON.stringify([viaPeerCall.ok, viaPeerCall.code]), JSON.stringify([false, 'PEER_RELAY_REFUSED']), name + ' through buildergate.peer.call');
  }
  assert.equal(relayed.length, 0, 'no ack, revise or search call went over the peer link');
});

test('SEC-DEC-001 AC-11: the audit of ack, revise and search records request ids and status only, never the ack note, the revise reason or body, or the search query', async () => {
  const h = await harness();
  const secret = 'AUDIT-SECRET-5b7e';
  const decidedId = await decidedOverMcp(h, 'Decided ' + secret);
  const pendingId = String((await h.call('buildergate.decision.request', minimal('Pending ' + secret))).id);
  h.audits.length = 0;
  assert.equal((await h.call(ACK, { id: decidedId, note: 'Note ' + secret })).ok, true);
  assert.equal(String((await h.call(ACK, { id: pendingId, note: 'Note ' + secret })).code), 'DECISION_STATE_CONFLICT');
  assert.equal((await h.call(REVISE, { id: pendingId, reason: 'Reason ' + secret, operations: [{ op: 'editBackground', background: 'Body ' + secret }] })).ok, true);
  assert.equal(String((await h.call(REVISE, { id: pendingId, reason: 'Reason ' + secret, operations: [{ op: 'nope' }] })).code), 'DECISION_INVALID');
  const hit = await h.call(SEARCH, { query: secret });
  assert.equal(JSON.stringify([hit.ok, (hit.requests as Rec[]).length]), JSON.stringify([true, 2]), 'the query matched both titles');
  assert.equal((await h.call(SEARCH, { query: 'Missing ' + secret })).ok, true);
  const events = [...h.audits];
  assert.equal(JSON.stringify(events.map((event) => event.action)), JSON.stringify([ACK, ACK, REVISE, REVISE, SEARCH, SEARCH]), 'these six calls write these six audit events and no other');
  for (const event of events) {
    const text = JSON.stringify(event);
    assert.equal(text.includes(secret), false, String(event.action) + ' audit keeps no user text: ' + text);
    assert.ok(event.targetBinding === undefined || (Object.keys(event.targetBinding as Rec).join() === 'id' && /^DR-\d{4,}$/.test(String((event.targetBinding as Rec).id))),
      String(event.action) + ' names at most the request id: ' + JSON.stringify(event.targetBinding));
    for (const field of ['reason', 'code'] as const) {
      assert.ok(event[field] === undefined || /^[A-Z_]+$/.test(String(event[field])), String(event.action) + ' ' + field + ' is a status code: ' + String(event[field]));
    }
  }
  assert.equal(JSON.stringify(events.map((event) => [event.result, event.reason ?? null, (event.targetBinding as Rec | undefined)?.id ?? null])), JSON.stringify([
    ['ok', null, decidedId], ['denied', 'DECISION_STATE_CONFLICT', pendingId],
    ['ok', null, pendingId], ['denied', 'DECISION_INVALID', null],
    ['ok', null, null], ['ok', null, null],
  ]), 'ack and revise name the request id with the outcome; search names no request');
});
