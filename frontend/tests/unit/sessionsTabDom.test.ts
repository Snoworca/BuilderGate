// FR-SBOARD-016: the "Sessions" tab of the memory window, under jsdom over a fake fetch and a fake socket.
// Runs through test:unit:session-meta (tsx + module mocks).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type Handler = (data: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
let status = 'connected';
mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status, clientId: null }),
    useWebSocketActions: () => ({ registerAppEventHandler }),
  },
});
function registerAppEventHandler(type: string, handler: Handler) {
  handlers.set(type, (handlers.get(type) ?? new Set<Handler>()).add(handler));
  return () => { handlers.get(type)?.delete(handler); };
}

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog, t, tn } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { MemoryViewerWindow } = await import('../../src/components/MemoryViewer/MemoryViewerWindow.tsx');
const { absoluteTime } = await import('../../src/components/MemoryViewer/memoryViewerText.ts');
const { createMemorySearchStore } = await import('../../src/components/MemoryIndex/memorySearchStore.ts');
const { NO_SESSION_META, sessionMetaStore } = await import('../../src/components/SessionMeta/sessionMetaStore.ts');
const { useSessionMetaFeed } = await import('../../src/components/SessionMeta/sessionMetaFeed.ts');
const h = React.createElement;

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const meta = (sessionKey: string, over: Record<string, unknown> = {}) => ({
  sessionKey, tabId: `t-${sessionKey}`, workspaceId: 'w1', project: null as { id: number; name: string } | null, duty: null as string | null, goal: null as string | null,
  progress: null as { state: string; summary: string; reportedAt: string } | null, agentNote: null, userMemo: null as string | null, sources: {}, supervisorSessionKey: null,
  cwd: null, createdAt: null, updatedAt: ago(60) as string | null, closedAt: null as string | null, ...over,
});
type Meta = ReturnType<typeof meta>;
const START: Meta[] = [
  meta('A', { project: { id: 1, name: 'Alpha' }, duty: 'Server API', goal: 'Ship it', progress: { state: 'blocked', summary: '', reportedAt: ago(5) } }),
  meta('B', { workspaceId: 'w2', duty: 'Screens' }),
  meta('C'),
  meta('OLD-1234-5678', { duty: 'Old work', goal: 'Was done', userMemo: 'kept memo', closedAt: ago(120) }),
  meta('OLDER-12-3456', { workspaceId: 'gone', closedAt: ago(500) }),
];
const TABS = [
  { sessionKey: 'B', name: 'web', workspaceId: 'w2', sortOrder: 0 },
  { sessionKey: 'C', name: 'cli', workspaceId: 'w1', sortOrder: 1 },
  { sessionKey: 'A', name: 'api', workspaceId: 'w1', sortOrder: 0 },
];

let sessions: Meta[] = [];
let boardOff: false | 'SESSION_BOARD_UNAVAILABLE' | 'SESSION_BOARD_DISABLED' = false;
let refused: Record<string, { status: number; code: string }> = {};
let histories: unknown[] = [];
const patches: string[] = [];
/** Holds the answers to the writes back until it is resolved. */
let slowWrites: Promise<void> | null = null;
const historyReads: string[] = [];
const PROJECT = { id: 1, name: 'Alpha', nameSource: 'user', rootPath: null, remoteUrl: null, openSessions: 1, closedSessions: 0, createdAt: '', updatedAt: '' };
const error = (code: string, status: number) => ({ status, body: { error: { code, message: code } } });
function answer(url: string, method: string, body: string): { status: number; body: unknown } {
  if (boardOff) return error(boardOff, 503);
  const path = url.replace(/^.*\/api/, '');
  if (path === '/projects') return { status: 200, body: { projects: [PROJECT] } };
  const history = /^\/session-meta\/([^/]+)\/history(?:\?cursor=(\d+))?$/.exec(path);
  if (history) {
    historyReads.push(`${history[1]} ${history[2] ?? '-'}`);
    const from = Number(history[2] ?? 0);
    return { status: 200, body: { entries: histories.slice(from, from + 50), nextCursor: histories.length > from + 50 ? String(from + 50) : null } };
  }
  if (method === 'PATCH') {
    const key = path.split('/').pop()!;
    patches.push(`${key} ${body}`);
    if (refused[key]) return error(refused[key].code, refused[key].status);
    const changes = JSON.parse(body) as Record<string, unknown>;
    const { project, ...rest } = changes;
    sessions = sessions.map((one) => (one.sessionKey !== key ? one : { ...one, ...rest, ...('project' in changes ? { project: project && { id: 9, name: project } } : {}), updatedAt: ago(0) } as Meta));
    return { status: 200, body: { session: sessions.find((one) => one.sessionKey === key) } };
  }
  return { status: 200, body: { sessions: sessions.filter((one) => path.includes('includeClosed') || one.closedAt === null) } };
}
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const { status, body } = answer(String(input), init?.method ?? 'GET', String(init?.body ?? ''));
  if (init?.method === 'PATCH') await slowWrites;
  return new Response(JSON.stringify(body), { status });
}) as typeof fetch;

let memoryCode = 'MEMORY_DISABLED';
const memoryOff = async () => ({ ok: false as const, refusal: { status: 409, code: memoryCode, message: 'memory is off', current: null, used: null, limit: null, reason: 'broken file' } });
const client = { browse: memoryOff, roleHistory: memoryOff } as never;

let root: ReturnType<typeof createRoot> | null = null;
let closed = 0;
let tabs = TABS;
const settle = (ms = 10) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
function App({ surface }: { surface: 'window' | 'mobile' }) {
  useSessionMetaFeed();
  return h(MemoryViewerWindow, {
    surface, client, tabs, onClose: () => { closed += 1; }, workspaces: [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }], activeWorkspaceId: 'w1',
    memorySearch: createMemorySearchStore(), roles: null,
  });
}
let draw: () => Promise<void> = async () => undefined;
async function open(surface: 'window' | 'mobile' = 'window') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  draw = async () => { await act(async () => { root!.render(h(App, { surface })); }); await settle(); };
  await draw();
  await press(en['memoryViewer.tab.sessions']);
}
test.beforeEach(() => { sessions = START; });
test.afterEach(async () => {
  await act(async () => { root?.unmount(); });
  await settle();
  root = null;
  status = 'connected';
  boardOff = false;
  slowWrites = null;
  refused = {};
  histories = [];
  tabs = TABS;
  closed = 0;
  patches.length = 0;
  historyReads.length = 0;
  localStorage.clear();
  document.body.replaceChildren();
  sessionMetaStore.update(() => NO_SESSION_META);
});

const visible = (one: Element) => one.closest('[hidden]') === null;
const $$ = <T extends HTMLElement = HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)].filter(visible);
const text = (selector: string) => $$(selector).map((one) => one.textContent).join(' | ');
const labelOf = (one: Element) => one.getAttribute('aria-label') ?? one.textContent;
const button = (label: string) => $$<HTMLButtonElement>('button').find((one) => labelOf(one) === label);
async function press(label: string) {
  assert.equal(button(label) !== undefined, true, `no button "${label}"`);
  await act(async () => { button(label)!.click(); });
  await settle();
}
const rows = () => $$('[data-session-key]');
const cells = (key: string) => [...rows().find((row) => row.dataset.sessionKey === key)!.querySelectorAll('td, th')].map((cell) => cell.textContent);
const checkbox = (name: string) => $$<HTMLInputElement>('input[type="checkbox"]').find((one) => labelOf(one) === t('sessionsTab.selectOne', { name }));
async function check(...names: string[]) {
  for (const name of names) {
    await act(async () => { checkbox(name)!.click(); });
    await settle();
  }
}
const FIELD = { project: 'sessionMeta.field.project', duty: 'sessionMeta.field.duty', goal: 'sessionMeta.field.goal', userMemo: 'sessionMeta.field.userMemo' } as const;
const control = (field: keyof typeof FIELD) => {
  const label = $$<HTMLLabelElement>('label').find((one) => one.textContent === en[FIELD[field]] && one.htmlFor !== '');
  return document.getElementById(label?.htmlFor ?? '-') as HTMLInputElement | null;
};
async function typeInto(input: HTMLInputElement, value: string) {
  const proto = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}
const type = (field: keyof typeof FIELD, value: string) => typeInto(control(field)!, value);
const emit = async (changed: Meta) => {
  sessions = sessions.map((one) => (one.sessionKey === changed.sessionKey ? changed : one));
  await act(async () => { for (const handler of handlers.get('session-meta:changed') ?? []) handler({ sessions: [changed] }); });
  await settle();
};
const NONE = en['sessionMeta.none'];
const saveTo = (count: number) => tn('sessionsTab.bulk.save', count);

test('FR-SBOARD-016 AC-1 the open sessions stand in a table in the order of their Workspaces and tabs', async () => {
  await open();
  assert.deepEqual($$('thead th').slice(1).map((one) => one.textContent), [
    en['sessionsTab.column.name'], en['sessionsTab.column.workspace'], en['sessionMeta.field.project'], en['sessionMeta.field.duty'], en['sessionMeta.field.goal'], en['sessionMeta.field.progress'],
  ]);
  assert.equal(rows().map((row) => row.dataset.sessionKey).join(), 'A,C,B');
  assert.deepEqual(cells('A').slice(1), ['api', 'One', 'Alpha', 'Server API', 'Ship it', en['sessionMeta.progress.blocked']]);
  assert.deepEqual(cells('C').slice(1), ['cli', 'One', NONE, '', '', NONE]);
  assert.equal(text('.sessions-count'), tn('sessionsTab.count', 3));
});

test('FR-SBOARD-016 AC-1 the search keeps the sessions with the words in any column', async () => {
  await open();
  const search = $$<HTMLInputElement>('input[type="search"]').find((one) => labelOf(one) === en['sessionsTab.search'])!;
  for (const [query, found] of [['SCREENS', 'B'], ['one', 'A,C'], ['alpha', 'A'], ['blocked', 'A'], ['nothing like it', '']]) {
    await typeInto(search, query);
    assert.equal(rows().map((row) => row.dataset.sessionKey).join(), found, query);
  }
  assert.equal(text('.sessions-empty').includes(en['sessionsTab.noMatch']), true);
});

test('FR-SBOARD-016 AC-1 the closed filter shows the closed sessions, the last one first, with their closing time and nothing to edit', async () => {
  await open();
  await press(en['sessionsTab.closed']);
  assert.equal(rows().map((row) => row.dataset.sessionKey).join(), 'OLD-1234-5678,OLDER-12-3456');
  const old = rows()[0];
  assert.equal(old.textContent?.includes(absoluteTime(START[3].closedAt!)), true);
  assert.equal(old.textContent?.includes('Old work'), true);
  assert.equal($$('input[type="checkbox"]').length, 0);
  await press(t('memoryViewer.closedSession', { key: 'OLD-1234' }));
  assert.equal(text('.sessions-pane').includes('kept memo'), true);
  assert.equal(text('.sessions-pane').includes(en['sessionsTab.closedNote']), true);
  assert.equal($$('.sessions-pane input, .sessions-pane textarea').length, 0);
  assert.equal(button(en['common.save']), undefined);
  assert.equal(historyReads.join(), 'OLD-1234-5678 -');
  await press(en['sessionsTab.open']);
  assert.equal(rows().length, 3);
  assert.equal($$('.sessions-pane').length, 0, 'the closed session is not kept open over the other list');
});

test('FR-SBOARD-016 AC-2 the fields filled in for several sessions are saved to all of them, the others are left out', async () => {
  await open();
  await check('api', 'web');
  assert.equal(text('.sessions-count').includes(tn('sessionsTab.selected', 2)), true);
  assert.equal(control('duty')?.value, '', 'no value of one session stands for all');
  assert.equal(control('userMemo'), null);
  assert.equal(button(saveTo(2))?.disabled, true);
  await type('duty', 'Reviews');
  await press(saveTo(2));
  assert.deepEqual(patches, ['A {"duty":"Reviews"}', 'B {"duty":"Reviews"}']);
  assert.equal(cells('B')[4], 'Reviews');
  assert.equal(text('[role="status"]').includes(en['sessionMeta.saved']), true);
});

test('FR-SBOARD-016 AC-2 project, goal and progress reach all selected sessions as well', async () => {
  await open();
  await act(async () => { $$<HTMLInputElement>('input[type="checkbox"]').find((one) => labelOf(one) === en['sessionsTab.selectAll'])!.click(); });
  await settle();
  await type('project', 'Beta');
  await type('goal', 'Together');
  await act(async () => { $$('label').find((one) => one.textContent === en['sessionMeta.progress.clear'])!.querySelector('input')!.click(); });
  await press(saveTo(3));
  const sent = '{"project":"Beta","goal":"Together","progress":null}';
  assert.deepEqual(patches, [`A ${sent}`, `C ${sent}`, `B ${sent}`]);
});

test('FR-SBOARD-016 AC-2 when some fail, they are named with the reason, stay selected and can be saved again', async () => {
  await open();
  await check('api', 'cli', 'web');
  await type('duty', 'Reviews');
  refused = { C: { status: 404, code: 'SESSION_META_NOT_FOUND' } };
  await press(saveTo(3));
  const alert = text('.sessions-pane [role="alert"]');
  assert.equal(alert.includes(t('sessionsTab.bulk.failed', { total: 3, failed: 1 })), true);
  assert.equal(alert.includes(`cli: ${en['apiError.SESSION_META_NOT_FOUND']}`), true);
  assert.deepEqual(['api', 'cli', 'web'].map((name) => checkbox(name)?.checked), [false, true, false]);
  assert.equal(control('duty')?.value, 'Reviews');
  refused = {};
  patches.length = 0;
  await press(tn('sessionsTab.bulk.saveAgain', 1));
  assert.deepEqual(patches, ['C {"duty":"Reviews"}']);
  assert.equal($$('.sessions-pane [role="alert"]').length, 0);
});

const entry = (id: number, over: Record<string, unknown> = {}) => ({ id, at: ago(id), field: 'duty', oldValue: `old ${id}`, newValue: `new ${id}`, source: 'user', actor: null, ...over });

test('FR-SBOARD-016 AC-3 one selected session shows the editor and its history, 50 at a time', async () => {
  histories = [
    entry(1, { field: 'progress', oldValue: null, newValue: { state: 'review', summary: 'please look' }, source: 'self' }),
    entry(2, { source: 'supervisor', actor: { sessionKey: 'B', alias: 'lead-main' } }),
    entry(3, { field: 'supervisor', oldValue: null, newValue: 'B', source: 'system' }),
    ...Array.from({ length: 52 }, (_v, n) => entry(n + 4)),
  ];
  await open();
  await check('api');
  assert.equal(control('duty')?.value, 'Server API');
  const events = () => $$('.session-history-entry').map((one) => one.textContent ?? '');
  assert.equal(events().length, 50);
  const has = (index: number, ...words: string[]) => assert.deepEqual(words.filter((word) => !events()[index].includes(word)), [], events()[index]);
  has(0, en['sessionMeta.field.progress'], en['sessionsTab.history.by.self'], absoluteTime(ago(1)), t('sessionsTab.history.change', { from: NONE, to: `${en['sessionMeta.progress.review']} — please look` }));
  has(1, en['sessionMeta.field.duty'], t('sessionsTab.history.by.supervisor', { name: 'lead-main' }), t('sessionsTab.history.change', { from: 'old 2', to: 'new 2' }));
  has(2, en['sessionsTab.history.supervisor'], en['sessionMeta.source.system'], t('sessionsTab.history.change', { from: NONE, to: 'web' }));
  has(3, en['memoryViewer.author.user']);
  await press(en['memoryViewer.role.more']);
  assert.equal(events().length, 55);
  assert.equal(button(en['memoryViewer.role.more']), undefined);
});

test('FR-SBOARD-016 AC-3 a save from the tab goes to the one session and its history is read again', async () => {
  await open();
  await press('api');
  await type('userMemo', 'mine');
  await press(en['common.save']);
  assert.deepEqual(patches, ['A {"userMemo":"mine"}']);
  assert.equal(historyReads.join(), 'A -,A -');
  assert.equal(text('[role="status"]').includes(en['sessionMeta.saved']), true);
});

for (const [code, words] of [['MEMORY_DISABLED', 'memory is off'], ['MEMORY_STORE_UNAVAILABLE', 'broken file']]) {
  test(`FR-SBOARD-016 AC-4 the tab works while the memory answers ${code}`, async () => {
    memoryCode = code;
    await open();
    assert.equal(rows().length, 3);
    await press('api');
    assert.equal(control('duty')?.value, 'Server API');
    await press(en['memoryViewer.tab.memory']);
    assert.equal(text('[role="tabpanel"]').includes(words), true, 'the fixture has the memory off');
  });
}

test('FR-SBOARD-016 AC-4 without the session board only this tab says so, and it can be tried again', async () => {
  boardOff = 'SESSION_BOARD_UNAVAILABLE';
  await open();
  assert.equal(text('[role="alert"]').includes(en['sessionsTab.off.title']), true);
  assert.equal(rows().length, 0);
  await press(en['memoryViewer.tab.roles']);
  assert.equal(text('.memory-roles').includes(en['memoryViewer.role.current']), true);
  assert.equal($$('[role="tabpanel"]').some((one) => one.textContent?.includes(en['sessionsTab.off.title'])), false);
  await press(en['memoryViewer.tab.sessions']);
  boardOff = false;
  await press(en['sessionsTab.retry']);
  assert.equal(rows().length, 3);
});

test('FR-SBOARD-016 AC-5 a broadcast and a reconnect refresh the table and leave the text being typed', async () => {
  await open();
  await press('api');
  await type('duty', 'Typing');
  await emit({ ...sessions[0], duty: 'Theirs', goal: 'New goal' });
  assert.deepEqual([cells('A')[4], cells('A')[5]], ['Theirs', 'New goal']);
  assert.deepEqual([control('duty')?.value, control('goal')?.value], ['Typing', 'New goal']);

  status = 'disconnected';
  await draw();
  sessions = sessions.map((one) => (one.sessionKey === 'B' ? { ...one, duty: 'While away' } : one));
  status = 'connected';
  await draw();
  assert.equal(cells('B')[4], 'While away');
  assert.equal(control('duty')?.value, 'Typing');
});

test('FR-SBOARD-016 AC-5 the closed list follows a session that closes, and its typed text stays to be read', async () => {
  await open();
  await press('api');
  await type('duty', 'Typing');
  tabs = TABS.filter(({ sessionKey }) => sessionKey !== 'A');
  await emit({ ...sessions[0], closedAt: ago(0) });
  await draw();
  assert.equal(rows().map((row) => row.dataset.sessionKey).join(), 'C,B');
  assert.equal(control('duty')?.value, 'Typing');
  assert.equal(text('.sessions-pane').includes(en['sessionsTab.closedMeanwhile']), true);
  assert.equal(button(en['common.save'])?.disabled, true);

  await press(en['sessionsTab.closed']);
  await press(en['memoryViewer.discard.confirm']);
  assert.equal(rows()[0].dataset.sessionKey, 'A');
  await emit({ ...sessions[2], closedAt: ago(-1) });
  assert.equal(rows()[0].dataset.sessionKey, 'C');
});

test('FR-SBOARD-016 AC-5 unsaved text survives a look at another tab and is asked about before it goes', async () => {
  await open();
  await press('api');
  await type('duty', 'Typing');
  await press(en['memoryViewer.tab.roles']);
  await press(en['memoryViewer.tab.sessions']);
  assert.equal(control('duty')?.value, 'Typing');
  await press('web');
  assert.equal(control('duty')?.value, 'Typing');
  await press(en['memoryViewer.discard.keep']);
  await press(en['memoryViewer.tab.memory']);
  await press(en['common.close']);
  assert.equal(closed, 0, 'the window asks for a tab that is not in front as well');
  await press(en['memoryViewer.discard.confirm']);
  assert.equal(closed, 1);
});

test('FR-SBOARD-016 AC-5 more sessions can join a bulk form without losing its text', async () => {
  await open();
  await check('api', 'web');
  await type('duty', 'Reviews');
  await check('cli');
  assert.equal(control('duty')?.value, 'Reviews');
  assert.equal(button(saveTo(3))?.disabled, false);
});

test('FR-SBOARD-016 AC-2 AC-3 a phone shows cards, and the editor as a page that Back leaves', async () => {
  await open('mobile');
  assert.equal($$('table').length, 0);
  assert.equal(rows().length, 3);
  await press('api');
  assert.equal(rows().length, 0, 'the page is over the list');
  assert.equal(control('duty')?.value, 'Server API');
  await press(en['sessionsTab.back']);
  assert.equal(rows().length, 3);
  await check('api', 'web');
  await press(en['sessionsTab.bulk.open']);
  await type('duty', 'Reviews');
  await act(async () => { window.history.back(); });
  await settle(40);
  assert.equal(rows().length, 3, 'Back shows the list again');
  assert.equal(closed, 0);
  await press(en['sessionsTab.bulk.open']);
  assert.equal(control('duty')?.value, 'Reviews');
  await press(saveTo(2));
  assert.equal(patches.length, 2);
});

test('FR-SBOARD-016 AC-6 while a bulk save runs the selection stays, so a session cannot pass for saved', async () => {
  await open();
  await check('api', 'web');
  await type('duty', 'Reviews');
  refused = { B: { status: 404, code: 'SESSION_META_NOT_FOUND' } };
  let arrive = () => {};
  slowWrites = new Promise((resolve) => { arrive = resolve; });
  await press(saveTo(2));
  const checked = () => ['api', 'cli', 'web'].map((name) => Number(checkbox(name)!.checked)).join('');
  const locked = () => $$<HTMLInputElement>('input[type="checkbox"]').map((one) => Number(one.disabled)).join('');
  assert.equal(`${checked()} ${locked()}`, '101 1111');
  await check('cli', 'api');
  for (const label of ['cli', en['sessionsTab.selectNone'], en['sessionsTab.closed'], en['sessionsTab.closePane']]) await press(label);
  assert.equal($$('.sessions-pane h2')[0]?.textContent, tn('sessionsTab.bulk.title', 2));
  assert.equal(`${checked()} ${button(en['memoryViewer.discard.confirm']) === undefined} ${rows().length}`, '101 true 3');
  await act(async () => { arrive(); });
  await settle();
  assert.equal(patches.map((one) => one[0]).join(), 'A,B');
  assert.equal(`${checked()} ${locked()}`, '001 0000', 'the one that failed can be saved again');
  await check('cli');
  assert.equal(checked(), '011');
});

test('FR-SBOARD-016 AC-7 a session that closes leaves the values seen last, not those from when it was chosen', async () => {
  await open();
  await press('api');
  await type('duty', 'Typing');
  await emit({ ...sessions[0], goal: 'Newer goal', userMemo: 'newer memo' });
  await emit({ ...sessions[0], closedAt: ago(0) });
  assert.equal([control('goal')?.value, control('userMemo')?.value].join(), 'Newer goal,newer memo', 'the event comes before the tab goes');
  tabs = TABS.filter(({ sessionKey }) => sessionKey !== 'A');
  await draw();
  assert.equal([control('duty')?.value, control('goal')?.value, control('userMemo')?.value].join(), 'Typing,Newer goal,newer memo');
  assert.equal(text('.sessions-pane').includes(en['sessionsTab.closedMeanwhile']), true);
});

async function reconnect() {
  status = 'disconnected';
  await draw();
  status = 'connected';
  await draw();
}

test('FR-SBOARD-016 AC-7 a board that turns off on a reconnect leaves the last values and the typed text', async () => {
  await open();
  await press('api');
  await type('duty', 'Typing');
  boardOff = 'SESSION_BOARD_UNAVAILABLE';
  await reconnect();
  assert.equal(text('[role="alert"]').includes(en['sessionsTab.off.title']), true);
  assert.equal(rows().length, 0);
  assert.equal([control('duty')?.value, control('goal')?.value].join(), 'Typing,Ship it');
  assert.equal(text('.sessions-pane').includes(en['sessionsTab.closedMeanwhile']), false, 'the session is still open');
  boardOff = false;
  await press(en['sessionsTab.retry']);
  assert.equal(rows().length, 3);
  assert.equal(control('duty')?.value, 'Typing');
});

test('FR-SBOARD-016 AC-7 a board that turns off leaves the text for several sessions and their selection', async () => {
  await open();
  await check('api', 'web');
  await type('duty', 'Reviews');
  boardOff = 'SESSION_BOARD_UNAVAILABLE';
  await reconnect();
  assert.equal(control('duty')?.value, 'Reviews');
  boardOff = false;
  await press(en['sessionsTab.retry']);
  await press(saveTo(2));
  assert.equal(patches.join(), 'A {"duty":"Reviews"},B {"duty":"Reviews"}');
});

test('FR-SBOARD-024 AC-7 switched off, the Sessions tab goes, the window shows the memories and the typed text is dropped', async () => {
  await open();
  await check('api');
  await type('goal', 'half a sentence');
  const board = async (off: typeof boardOff) => {
    boardOff = off;
    await act(async () => { for (const handler of handlers.get('session-board:switched') ?? []) handler({}); });
    await settle();
  };
  const tabsNow = () => $$('[role="tab"]').map((one) => `${one.textContent}${one.getAttribute('aria-selected') === 'true' ? '*' : ''}`).join();
  const [MEMORY, ROLES, SESSIONS] = (['memory', 'roles', 'sessions'] as const).map((id) => en[`memoryViewer.tab.${id}`]);
  await board('SESSION_BOARD_DISABLED');
  assert.equal(`${tabsNow()} ${rows().length}`, `${MEMORY}*,${ROLES} 0`);
  await board(false);
  assert.equal(tabsNow(), `${MEMORY}*,${ROLES},${SESSIONS}`);
  await press(en['common.close']);
  assert.equal(closed, 1, 'nothing is left to ask about');
  await press(SESSIONS);
  assert.equal(rows().length, 3);
  assert.equal($$('.sessions-pane').length, 0);
});

test('FR-SBOARD-024 AC-7 another tab stays in front when the board is switched off', async () => {
  await open();
  await press(en['memoryViewer.tab.roles']);
  boardOff = 'SESSION_BOARD_DISABLED';
  await act(async () => { for (const handler of handlers.get('session-board:switched') ?? []) handler({}); });
  await settle();
  assert.equal($$('[role="tab"]').find((one) => one.getAttribute('aria-selected') === 'true')?.textContent, en['memoryViewer.tab.roles']);
});
