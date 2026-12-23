// The session fields the browser shares between the session board, the tab strip and the editors: one store read once for
// the app, its broadcast, and the progress chip with its menu. The socket is faked and the server is a fake fetch.
// Runs through test:unit:side-dock (tsx + module mocks).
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
    useWebSocketActions: () => ({
      registerAppEventHandler: (type: string, handler: Handler) => {
        handlers.set(type, (handlers.get(type) ?? new Set<Handler>()).add(handler));
        return () => { handlers.get(type)?.delete(handler); };
      },
    }),
  },
});

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { ContextMenu } = await import('../../src/components/ContextMenu/ContextMenu.tsx');
const { SessionProgressChip } = await import('../../src/components/SessionMeta/SessionProgressChip.tsx');
const { progressMenuItems, isStaleReport, reportedAgo } = await import('../../src/components/SessionMeta/sessionProgress.ts');
const { NO_SESSION_META, sessionMetaStore, useSessionMeta } = await import('../../src/components/SessionMeta/sessionMetaStore.ts');
const { reloadProjects, reloadSessionMeta, saveSessionMeta, useSessionMetaFeed } = await import('../../src/components/SessionMeta/sessionMetaFeed.ts');
const { sessionMetaApi } = await import('../../src/services/api.ts');
const h = React.createElement;

const meta = (sessionKey: string, over: Record<string, unknown> = {}) => ({
  sessionKey, tabId: `t-${sessionKey}`, workspaceId: 'w1', project: null, duty: null, goal: null, progress: null, agentNote: null, userMemo: null,
  sources: {}, supervisorSessionKey: null, cwd: null, createdAt: null, updatedAt: null, closedAt: null, ...over,
});
const project = (id: number, name: string, over: Record<string, unknown> = {}) => ({ id, name, nameSource: 'user', rootPath: null, remoteUrl: null, openSessions: 1, closedSessions: 0, createdAt: '', updatedAt: '', ...over });

const requests: string[] = [];
let respond: (request: string) => unknown | Promise<unknown> = () => ({});
const refused = (httpStatus: number, code: string) => ({ httpStatus, code });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = `${init?.method ?? 'GET'} ${String(input)}${init?.body ? ` ${String(init.body)}` : ''}`;
  requests.push(request);
  const body = await respond(request);
  const { httpStatus, code } = body as Partial<ReturnType<typeof refused>>;
  return httpStatus === undefined
    ? new Response(JSON.stringify(body), { status: 200 })
    : new Response(JSON.stringify({ error: { code, message: 'refused' } }), { status: httpStatus });
}) as typeof fetch;
const serve = (sessions: unknown[], projects: unknown[] = []) => { respond = (request) => (request.includes('/api/projects') ? { projects } : { sessions }); };
const emit = (data: unknown) => act(async () => { for (const handler of handlers.get('session-meta:changed') ?? []) handler(data); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

function Reader({ id }: { id: string }) {
  const view = useSessionMeta();
  const rows = [...view.sessions.values()].map((one) => `${one.sessionKey}=${one.progress?.state ?? '-'}`).join(',');
  return h('p', { id }, `${view.kind} ${view.failed} [${rows}] [${view.projects.map((one) => one.name).join(',')}]`);
}
function Desk() {
  useSessionMetaFeed();
  return h(React.Fragment, null, h(Reader, { id: 'one' }), h(Reader, { id: 'two' }));
}
let root: ReturnType<typeof createRoot> | null = null;
async function show(element: React.ReactElement) {
  if (root === null) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root!.render(element); });
  await settle();
}
const text = (id: string) => document.getElementById(id)?.textContent;
test.afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  document.body.replaceChildren();
  sessionMetaStore.update(() => NO_SESSION_META);
  requests.length = 0;
  status = 'connected';
});

const blocked = { state: 'blocked', summary: 'waits', reportedAt: '2026-12-22T01:00:00.000Z' };

test('FR-SBOARD-014 AC-6 every reader shares one read, and a reconnect reads again', async () => {
  serve([meta('A', { progress: blocked })], [project(1, 'Alpha')]);
  await show(h(Desk));
  assert.equal(text('one'), 'ready false [A=blocked] [Alpha]');
  assert.equal(text('two'), text('one'));
  assert.deepEqual([...requests].sort(), ['GET /api/projects', 'GET /api/session-meta']);
  status = 'disconnected';
  await show(h(Desk));
  assert.equal(requests.length, 2);
  serve([meta('B')]);
  status = 'connected';
  await show(h(Desk));
  assert.equal(text('one'), 'ready false [B=-] []');
});

test('FR-SBOARD-014 AC-6 a broadcast changes the rows it names, drops a closed one, and wins over a read that was on its way', async () => {
  serve([meta('A'), meta('B')]);
  await show(h(Desk));
  await emit({ sessions: [meta('A', { progress: blocked }), meta('B', { closedAt: '2026-12-22T01:00:00.000Z' })], projects: [] });
  assert.equal(text('one'), 'ready false [A=blocked] []');
  assert.equal(requests.length, 2, 'no read for rows the broadcast carries');

  let release: (value: unknown) => void = () => {};
  respond = (request) => (request.includes('/api/projects') ? { projects: [] } : new Promise((resolve) => { release = resolve; }));
  status = 'disconnected';
  await show(h(Desk));
  status = 'connected';
  await show(h(Desk));
  await emit({ sessions: [meta('A', { progress: { ...blocked, state: 'done' } })], projects: [] });
  await act(async () => { release({ sessions: [meta('A', { progress: blocked }), meta('C')] }); });
  await settle();
  assert.equal(text('one'), 'ready false [A=done,C=-] []');
});

test('FR-SBOARD-018 AC-5 a broadcast that names a project reads the projects again, so a merged one goes away', async () => {
  serve([meta('A')], [project(1, 'Alpha'), project(2, 'Beta')]);
  await show(h(Desk));
  serve([], [project(2, 'Beta', { openSessions: 2 })]);
  await emit({ sessions: [], projects: [project(2, 'Beta')] });
  await settle();
  assert.equal(text('one'), 'ready false [A=-] [Beta]');
  assert.deepEqual(sessionMetaStore.get().projects.map((one) => one.openSessions), [2]);
  await act(async () => { assert.equal(await reloadProjects(), true); });
  respond = () => refused(500, 'INTERNAL_ERROR');
  await act(async () => { assert.equal(await reloadProjects(), false); });
  assert.equal(sessionMetaStore.get().projects.length, 1, 'a failed read keeps the projects');
});

test('FR-SBOARD-014 AC-6 a board that is off and a failed read are told apart; a failed read keeps the rows', async () => {
  respond = () => refused(503, 'SESSION_BOARD_UNAVAILABLE');
  await show(h(Desk));
  assert.equal(text('one'), 'off false [] []');
  const reconnect = async () => {
    status = 'disconnected';
    await show(h(Desk));
    status = 'connected';
    await show(h(Desk));
  };
  serve([meta('A')]);
  await reconnect();
  respond = () => { throw new Error('no network'); };
  await reconnect();
  assert.equal(text('one'), 'ready true [A=-] []');
  serve([meta('A')]);
  await reconnect();
  assert.equal(text('one'), 'ready false [A=-] []');
});

test('FR-SBOARD-014 AC-6 saving a field shows the answer at once and says why it was refused', async () => {
  serve([meta('A')]);
  await show(h(Desk));
  respond = () => ({ session: meta('A', { progress: { ...blocked, state: 'review' } }) });
  await act(async () => { assert.equal((await saveSessionMeta('A', { progress: { state: 'review' } })).ok, true); });
  assert.equal(requests.at(-1), 'PATCH /api/session-meta/A {"progress":{"state":"review"}}');
  assert.equal(text('one'), 'ready false [A=review] []');
  respond = () => refused(404, 'SESSION_META_NOT_FOUND');
  await act(async () => {
    const answer = await saveSessionMeta('A', { progress: null });
    assert.equal(answer.ok ? '' : `${answer.refusal.code} ${answer.refusal.message}`, `SESSION_META_NOT_FOUND ${en['apiError.SESSION_META_NOT_FOUND']}`);
  });
  assert.equal(requests.at(-1), 'PATCH /api/session-meta/A {"progress":null}');
  assert.equal(text('one'), 'ready false [A=review] []');
});

test('FR-SBOARD-018 AC-5 the calls for history, renaming and merging use the routes of the server', async () => {
  respond = (request) => (request.includes('/history') ? { entries: [], nextCursor: '7' } : { project: project(2, 'Beta'), movedSessions: 3 });
  const history = await sessionMetaApi.history('A/b', '12');
  assert.equal(history.ok && history.value.nextCursor, '7');
  await sessionMetaApi.renameProject(2, 'Beta');
  const merged = await sessionMetaApi.mergeProject(1, 2);
  assert.equal(merged.ok && merged.value.movedSessions, 3);
  await sessionMetaApi.list({ includeClosed: true });
  assert.deepEqual(requests, [
    'GET /api/session-meta/A%2Fb/history?cursor=12',
    'PATCH /api/projects/2 {"name":"Beta"}',
    'POST /api/projects/1/merge {"intoProjectId":2}',
    'GET /api/session-meta?includeClosed=1',
  ]);
});

test('FR-SBOARD-014 AC-8 the progress chip names its state in words, and only a chip with a menu is a button', async () => {
  await show(h('div', null, h(SessionProgressChip, { state: 'blocked' }), h(SessionProgressChip, { state: null })));
  const [chip, none] = [...document.querySelectorAll('.session-progress-chip')];
  assert.equal(chip.tagName, 'SPAN');
  assert.equal(chip.textContent, en['sessionMeta.progress.blocked']);
  assert.ok(chip.classList.contains('ui-chip-danger'));
  assert.equal(none.textContent, en['sessionMeta.progress.none']);
  assert.ok(none.classList.contains('session-progress-chip--none'));
  const opened: string[] = [];
  await show(h(SessionProgressChip, { state: 'review', onOpenMenu: (button) => { opened.push(button.tagName); } }));
  const button = document.querySelector<HTMLElement>('button.session-progress-chip')!;
  assert.equal(button.getAttribute('aria-haspopup'), 'menu');
  assert.equal(button.getAttribute('aria-label'), en['sessionMeta.progress.change'].replace('{state}', en['sessionMeta.progress.review']));
  await act(async () => { button.click(); });
  assert.deepEqual(opened, ['BUTTON']);
});

test('FR-SBOARD-014 AC-6 the progress menu offers the four states and clear, and marks the present one', async () => {
  const chosen: string[] = [];
  await show(h(ContextMenu, { position: { x: 1, y: 1 }, onClose: () => {}, items: progressMenuItems('blocked', (state) => { chosen.push(String(state)); }) }));
  const items = [...document.querySelectorAll<HTMLElement>('.context-menu-item')];
  assert.deepEqual(items.map((item) => item.textContent), ['in_progress', 'blocked', 'review', 'done', 'clear'].map((name) => en[`sessionMeta.progress.${name}`]));
  assert.deepEqual(items.map((item) => `${item.getAttribute('role')} ${item.getAttribute('aria-checked')}`), [
    'menuitemradio false', 'menuitemradio true', 'menuitemradio false', 'menuitemradio false', 'menuitem null',
  ]);
  for (const item of items) await act(async () => { item.click(); });
  assert.deepEqual(chosen, ['in_progress', 'blocked', 'review', 'done', 'null']);
});

test('FR-SBOARD-014 AC-3 a report that is not done is stale after two hours', () => {
  const now = Date.parse('2026-12-22T03:00:00.000Z');
  const report = (state: string, reportedAt: string) => ({ state, summary: '', reportedAt }) as never;
  assert.equal(isStaleReport(report('in_progress', '2026-12-22T01:00:00.000Z'), now), false);
  assert.equal(isStaleReport(report('in_progress', '2026-12-22T00:59:59.000Z'), now), true);
  assert.equal(isStaleReport(report('done', '2026-12-21T01:00:00.000Z'), now), false);
  assert.equal(isStaleReport(null, now), false);
  assert.equal(reportedAgo('2026-12-22T01:00:00.000Z', now), '2 hours ago');
  assert.equal(reportedAgo('2026-12-22T03:00:05.000Z', now), en['sessionMeta.justNow']);
});

test('FR-SBOARD-024 AC-7 a board that is switched off is told apart from one that cannot be used, and is read again when it is switched', async () => {
  sessionMetaStore.update((view) => ({ ...view, kind: 'ready', sessions: new Map([['A', {}]]) as never }));
  respond = () => refused(503, 'SESSION_BOARD_DISABLED');
  await reloadSessionMeta();
  assert.equal(`${sessionMetaStore.get().kind} ${sessionMetaStore.get().sessions.size} ${sessionMetaStore.get().failed}`, 'disabled 0 false');
});
