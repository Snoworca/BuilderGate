// IR-DEC-002: buildergate.decision.request over MCP, against a real DecisionService on an in-memory database and an
// injected web origin and screen count (C-009: the calls need no network or clock; only the AC-11 scan reads source files).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createMcpToolService } from './McpToolService.js';
import { getDefaultMcpSessionScopes } from './McpSecurityContract.js';
import {
  MCP_DECISION_TOOL_NAMES,
  connectedScreenCount,
  createDecisionWebOrigin,
  rememberAuthenticatedOrigin,
  type McpDecisionControl,
} from './McpDecisionTools.js';
import { openDecisionDatabase } from './decision/decisionDatabase.js';
import { DecisionService } from './decision/DecisionService.js';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';

type Rec = Record<string, unknown>;

const START = new Date('2026-12-02T00:00:00.000Z');
const GUIDE = 'buildergate.decision.guide';
const WEB_ORIGIN = 'https://bg.example:2002';
const MCP_LISTENER_ORIGIN = 'http://127.0.0.1:23333';

const sessionActor = (sessionKey = 'key-a'): Rec => ({ type: 'mcp-session', sessionKey, scopes: getDefaultMcpSessionScopes() });

interface Harness {
  call: (name: string, args?: Rec, actor?: Rec) => Promise<Rec>;
  listTools: () => Rec;
  service: DecisionService;
  changed: string[];
  storeOff: () => void;
}

async function harness(control: Partial<McpDecisionControl> = {}): Promise<Harness> {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  const changed: string[] = [];
  const service = new DecisionService({
    db,
    clock: { now: () => START },
    paster: { paste: async () => ({ ok: false, reason: 'no terminal in this test' }) },
    notifier: { changed: (id) => changed.push(id) },
    sessions: { isOpen: () => true },
  });
  let on = true;
  const tools = createMcpToolService({
    decisionControl: {
      service: () => (on ? service : undefined),
      webOrigin: () => WEB_ORIGIN,
      openClients: () => 3,
      ...control,
    },
    listSessions: () => [{ sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a', agentKind: 'claude', workspaceId: 'ws-1', cwd: '/work/a' }],
    mcpOrigin: () => MCP_LISTENER_ORIGIN,
  }) as { callTool: (request: unknown) => Promise<Rec>; listTools: () => Rec };
  return {
    call: (name, args = {}, actor = sessionActor()) => tools.callTool({ name, arguments: args, actor, origin: MCP_LISTENER_ORIGIN }),
    listTools: () => tools.listTools(),
    service,
    changed,
    storeOff: () => { on = false; },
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

test('IR-DEC-002 AC-1: tools/list lists the five decision tools, each input schema closed with additionalProperties false', async () => {
  const { listTools } = await harness();
  const tools = listTools().tools as Rec[];
  const expected = [
    'buildergate.decision.request',
    'buildergate.decision.get',
    'buildergate.decision.list',
    'buildergate.decision.cancel',
    'buildergate.decision.guide',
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

test('IR-DEC-002 AC-10: the tool list has no tool that waits for the answer, decides for the user or edits a request', async () => {
  const { listTools } = await harness();
  const tools = listTools().tools as Rec[];
  const names = tools.map((tool) => String(tool.name)).filter((name) => /decision|decide/i.test(name));
  assert.ok(names.length > 0, 'the decision tools are listed, so the check below is not vacuous');
  assert.deepEqual(names.sort(), [...MCP_DECISION_TOOL_NAMES].sort());
  for (const name of names) {
    assert.doesNotMatch(name, /update|edit|wait|await|answer|submit|decide|choose|select/, name);
  }
  // No argument turns a tool into one that waits or decides. The peer-link argument server is SEC-DEC-001 AC-4's concern.
  const expectedArguments: Record<string, string[]> = {
    'buildergate.decision.request': ['background', 'items', 'lang', 'references', 'replaces', 'title'],
    'buildergate.decision.get': ['id'],
    'buildergate.decision.list': ['status'],
    'buildergate.decision.cancel': ['id', 'reason'],
    'buildergate.decision.guide': [],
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
