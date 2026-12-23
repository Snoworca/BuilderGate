// FR-SBOARD-003, FR-SBOARD-014, FR-SBOARD-018: the session board panel under jsdom: the sessions that need a hand, every
// other open session by project, search and filter, the progress picker, renaming and merging a project, and the ways of
// having nothing to show. The socket and the API are faked.
// Runs through test:unit:side-dock (tsx + module mocks).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type Handler = (data?: unknown) => void;
const handlers = new Set<Handler>();
const metaHandlers = new Set<Handler>();
let status = 'connected';
mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status, clientId: null }),
    useWebSocketActions: () => ({
      registerAppEventHandler: (type: string, handler: Handler) => {
        const of = type === 'session-meta:changed' ? metaHandlers : handlers;
        of.add(handler);
        return () => { of.delete(handler); };
      },
    }),
  },
});
let answer: () => Promise<unknown> = async () => null;
type Answer = { ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } };
const good = (value: unknown): Answer => ({ ok: true, value });
const refusal = (code: string, message = code): Answer => ({ ok: false, refusal: { code, message } });
let metas: unknown[] = [];
let projects: unknown[] = [];
/** The writes that were asked for; `write` answers them. */
const writes: string[] = [];
let projectReads = 0;
let readProjects: () => Answer = () => good(projects);
let write: () => Answer | Promise<Answer> = () => good({});
let listMetas: () => Answer = () => good(metas);
const written = (name: string) => async (...args: unknown[]) => { writes.push([name, ...args.map((arg) => JSON.stringify(arg))].join(' ')); return write(); };
mock.module('../../src/services/api.ts', {
  namedExports: {
    sessionBoardApi: { waiting: () => answer() },
    sessionMetaApi: {
      list: async () => listMetas(),
      projects: async () => { projectReads += 1; return readProjects(); },
      update: written('update'), renameProject: written('rename'), mergeProject: written('merge'),
    },
  },
});

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { SideDockArea } = await import('../../src/components/sideDock/SideDockArea.tsx');
const { SessionBoardButton, SessionBoardPanel } = await import('../../src/components/SessionBoard/SessionBoardPanel.tsx');
const { sessionBoardPanelStore, createSessionBoardPanelStore } = await import('../../src/components/SessionBoard/sessionBoardPanelStore.ts');
const { useSessionBoard } = await import('../../src/components/SessionBoard/useSessionBoard.ts');
const { limitText, waitedText } = await import('../../src/components/SessionBoard/sessionBoardModel.ts');
const { useHandCount } = await import('../../src/components/SessionBoard/useSessionBoard.ts');
const { useSessionMetaFeed } = await import('../../src/components/SessionMeta/sessionMetaFeed.ts');
const { NO_SESSION_META, sessionMetaStore } = await import('../../src/components/SessionMeta/sessionMetaStore.ts');
const { SessionMetaDialog } = await import('../../src/components/SessionMeta/SessionMetaDialog.tsx');
const { centeredX } = await import('../../src/components/dialog/index.ts');
const h = React.createElement;

const row = (over: Record<string, unknown> = {}) => ({
  sessionKey: 'A', tabId: 't-a', name: 'Alpha', workspaceId: 'w1', workspaceName: 'One',
  state: 'waiting_input', reason: null, decisionIds: [], limit: null, issue: 418, since: '2026-12-22T00:00:00.000Z', ...over,
});
// The server clock is 72 minutes past `since`, whatever this computer's clock says.
const board = (...sessions: unknown[]) => ({ sessions, now: '2026-12-22T01:12:00.000Z' });

const workspaces = [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }];
const tab = (sessionKey: string, workspaceId = 'w1') => ({ sessionKey, name: `tab-${sessionKey}`, workspaceId, cwd: `/work/${sessionKey}` });
let tabs: ReturnType<typeof tab>[] = [];
const meta = (sessionKey: string, over: Record<string, unknown> = {}) => ({ sessionKey, project: null, duty: null, goal: null, progress: null, cwd: null, closedAt: null, ...over });
const progress = (state: string, reportedAt: string, summary = '') => ({ state, summary, reportedAt });
const web = { id: 1, name: 'web' };
const site = { id: 2, name: 'site' };
const projectRow = (project: { id: number; name: string }, openSessions = 1, closedSessions = 0) => ({ ...project, openSessions, closedSessions });

const went: string[] = [];
const openedDecisions: string[] = [];
function Desk({ isMobile = false }: { isMobile?: boolean }) {
  const state = useSessionBoard();
  useSessionMetaFeed();
  const count = useHandCount(state.sessions, tabs);
  return h(React.Fragment, null,
    h(SessionBoardButton, { count }),
    h(SideDockArea, { side: 'right' }),
    h(SessionBoardPanel, { board: state, count, tabs, workspaces, isMobile, onGoToTerminal: (key: string) => { went.push(key); }, onOpenDecision: (id: string) => { openedDecisions.push(id); } }));
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
let root: ReturnType<typeof createRoot> | null = null;
async function mount(props: { isMobile?: boolean } = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(h(Desk, props)); });
  await settle();
}
test.afterEach(async () => {
  await act(async () => { root?.unmount(); sessionBoardPanelStore.setOpen(false); });
  root = null;
  document.body.replaceChildren();
  sessionMetaStore.update(() => NO_SESSION_META);
  localStorage.clear();
  tabs = [];
  metas = [];
  projects = [];
  writes.length = 0;
  projectReads = 0;
  readProjects = () => good(projects);
  write = () => good({});
  listMetas = () => good(metas);
  went.length = 0;
  openedDecisions.length = 0;
  status = 'connected';
});
const press = async (element: Element | null | undefined) => {
  assert.ok(element, 'the element to press is on screen');
  await act(async () => { (element as HTMLElement).click(); });
  await settle();
};
const panel = () => document.querySelector<HTMLElement>('.session-board');
const rows = () => [...document.querySelectorAll<HTMLElement>('.session-board__row')];
const openBoard = async (props: { isMobile?: boolean } = {}) => {
  await mount(props);
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
};
const group = (name: string) => [...document.querySelectorAll<HTMLElement>('.session-board__group')].find((node) => node.getAttribute('aria-label') === name);
const fold = (name: string) => group(name)?.querySelector<HTMLElement>('.session-board__fold');
/** Every group on screen as "name: the names of its rows". */
const groups = () => [...document.querySelectorAll<HTMLElement>('.session-board__group')].map((node) =>
  `${node.getAttribute('aria-label')}: ${[...node.querySelectorAll('.session-board__name')].map((name) => name.textContent).join(',')}`);
const rowOf = (name: string) => rows().find((node) => node.querySelector('.session-board__name')?.textContent === name);
const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('.context-menu-item')].find((node) => node.textContent === label);
const buttonNamed = (label: string) => [...document.querySelectorAll<HTMLElement>('button')].find((node) => node.textContent === label || node.getAttribute('aria-label') === label);
const words = (key: string, params: Record<string, string | number> = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), en[key]);
const typeInto = async (input: HTMLInputElement | null, value: string) => {
  assert.ok(input !== null, 'the input is on screen');
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
};
const HAND = en['sessionBoard.hand'];
const NO_PROJECT = en['sessionBoard.noProject'];

test('FR-SBOARD-003 AC-1 AC-4 the header button counts the waiting sessions and opens the panel with a row for each', async () => {
  answer = async () => board(row({ sessionKey: 'D', name: 'Delta', state: 'decision_pending', reason: 'DR-0009 Pick one', decisionIds: ['DR-0009', 'DR-0010'] }), row(), row({ sessionKey: 'F', name: 'Fox', state: 'failed', reason: 'build broke', issue: null }));
  await mount();
  const button = document.querySelector('[data-session-board-button]');
  assert.equal(button?.querySelector('.ui-badge')?.textContent, '3');
  assert.equal(panel(), null);
  await press(button);
  assert.deepEqual(rows().map((node) => node.querySelector('.session-board__name')?.textContent), ['Delta', 'Alpha', 'Fox'], 'in the order the server gave');
  const [delta, alpha, fox] = rows().map((node) => node.textContent ?? '');
  assert.match(delta, /One/);
  assert.match(delta, /Waiting for a decision/);
  assert.match(delta, /DR-0009 Pick one/);
  assert.match(delta, /\+1 more/);
  assert.match(alpha, /Waiting for input/);
  assert.match(alpha, /#418/);
  assert.match(alpha, new RegExp(waitedText(72 * 60_000)));
  assert.match(fox, /Reported a failure/);
  assert.match(fox, /build broke/);
  assert.doesNotMatch(fox, /#/);
});

test('FR-SBOARD-003 AC-2 a row goes to its session, and a decision row also opens its oldest request', async () => {
  answer = async () => board(row(), row({ sessionKey: 'D', state: 'decision_pending', reason: 'DR-0009 Pick', decisionIds: ['DR-0009'] }));
  await mount();
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
  await press(rows()[0].querySelector('.session-board__go'));
  assert.deepEqual(went, ['A']);
  assert.equal(rows()[0].querySelector('.session-board__decision'), null);
  await press(rows()[1].querySelector('.session-board__decision'));
  assert.deepEqual(openedDecisions, ['DR-0009']);
  assert.deepEqual(went, ['A'], 'opening the request does not also move to the tab');
  assert.ok(panel(), 'the panel stays beside the terminals');
});

test('FR-SBOARD-003 AC-3 a broadcast reads the list again, and a late older answer does not replace a newer one', async () => {
  answer = async () => board(row());
  await mount();
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  let releaseOld: (value: unknown) => void = () => {};
  answer = () => new Promise((resolve) => { releaseOld = resolve; });
  await act(async () => { for (const handler of handlers) handler(); });
  answer = async () => board(row({ name: 'New' }));
  await act(async () => { for (const handler of handlers) handler(); });
  await settle();
  await act(async () => { releaseOld(board(row({ name: 'Old' }))); });
  await settle();
  assert.equal(rows()[0].querySelector('.session-board__name')?.textContent, 'New');
});

test('FR-SBOARD-003 AC-3 the waited time grows by itself', () => {
  assert.equal(waitedText(30_000), en['sessionBoard.waited.justNow']);
  assert.equal(waitedText(-5_000), en['sessionBoard.waited.justNow']);
  assert.notEqual(waitedText(60_000), waitedText(120_000));
  assert.notEqual(waitedText(60 * 60_000), waitedText(25 * 60 * 60_000));
});

test('FR-SBOARD-003 AC-4 on a phone the panel is a full page that closes when it leads somewhere', async () => {
  answer = async () => board(row());
  await mount({ isMobile: true });
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
  assert.ok(panel()?.classList.contains('session-board--mobile'));
  await press(rows()[0].querySelector('.session-board__go'));
  assert.deepEqual(went, ['A']);
  assert.equal(panel(), null);
});

test('FR-SBOARD-003 AC-4 the open panel is kept across a reload on a PC, not on a phone', () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
  createSessionBoardPanelStore(storage, true).setOpen(true);
  assert.equal(createSessionBoardPanelStore(storage, true).getState(), true);
  assert.equal(createSessionBoardPanelStore(storage, false).getState(), false);
  const throwing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  const store = createSessionBoardPanelStore(throwing, true);
  store.setOpen(true);
  assert.equal(store.getState(), true);
});

test('FR-SBOARD-003 AC-5 nothing waiting, a board that is off and a failed read are told apart; a failed read keeps the last rows', async () => {
  tabs = [tab('Q')];
  answer = async () => board();
  await openBoard();
  assert.match(panel()?.textContent ?? '', new RegExp(en['sessionBoard.empty'].slice(0, 20)));
  answer = async () => null;
  await act(async () => { for (const handler of handlers) handler(); });
  await settle();
  assert.ok(panel()?.textContent?.includes(en['sessionBoard.off']));
  answer = async () => board(row());
  await act(async () => { for (const handler of handlers) handler(); });
  await settle();
  answer = async () => { throw new Error('no network'); };
  await act(async () => { for (const handler of handlers) handler(); });
  await settle();
  assert.ok(panel()?.textContent?.includes(en['sessionBoard.failed']));
  assert.equal(rows().length, 2);
  answer = async () => board();
  await press(panel()?.querySelector('.ui-banner button') ?? [...panel()!.querySelectorAll('button')].find((node) => node.textContent === en['sessionBoard.retry']));
  assert.equal(rows().length, 1);
  assert.ok(!panel()?.textContent?.includes(en['sessionBoard.failed']));
});

test('FR-SBOARD-014 AC-1 blocked and review reports join the waiting sessions on top, and a session is there once', async () => {
  tabs = [tab('A'), tab('B'), tab('C'), tab('D')];
  metas = [
    meta('A', { project: web, progress: progress('blocked', '2026-12-22T00:30:00.000Z', 'which table?') }),
    meta('B', { project: web, progress: progress('review', '2026-12-21T22:00:00.000Z', 'five places') }),
    meta('C', { project: web, progress: progress('in_progress', '2026-12-22T01:00:00.000Z', 'quiet words') }),
  ];
  answer = async () => board(row({ reason: 'pick one' }));
  await openBoard();
  assert.deepEqual(groups(), [`${HAND}: tab-B,tab-A`, 'web: tab-C', `${NO_PROJECT}: tab-D`]);
  assert.equal(document.querySelector('[data-session-board-button] .ui-badge')?.textContent, '2');
  assert.match(rowOf('tab-B')?.textContent ?? '', /five places/);
  assert.match(rowOf('tab-A')?.textContent ?? '', /pick one/);
  assert.match(rowOf('tab-A')?.textContent ?? '', /web/);
  assert.doesNotMatch(rowOf('tab-C')?.textContent ?? '', /quiet words/);
  assert.match(fold('web')?.textContent ?? '', new RegExp(words('sessionBoard.above', { count: 2 })));
});

test('FR-SBOARD-014 AC-2 a group folds, says so, and is still folded when the board opens again', async () => {
  tabs = [tab('A'), tab('B')];
  metas = [meta('A', { project: web })];
  answer = async () => board();
  await openBoard();
  assert.equal(fold('web')?.getAttribute('aria-expanded'), 'true');
  await press(fold('web'));
  assert.equal(fold('web')?.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(groups(), [`${HAND}: `, 'web: ', `${NO_PROJECT}: tab-B`]);
  await act(async () => { sessionBoardPanelStore.setOpen(false); });
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
  assert.deepEqual(groups(), [`${HAND}: `, 'web: ', `${NO_PROJECT}: tab-B`]);
  await press(fold('web'));
  assert.deepEqual(groups(), [`${HAND}: `, 'web: tab-A', `${NO_PROJECT}: tab-B`]);
});

test('FR-SBOARD-014 AC-3 a row says duty, goal, progress and the age of the report, dimmed after two hours only below the top group', async () => {
  tabs = [tab('A', 'w2'), tab('B'), tab('C'), tab('D')];
  metas = [
    meta('A', { duty: 'Server API', goal: 'Keep the history', progress: progress('in_progress', '2026-12-21T22:12:00.000Z') }),
    meta('B', { progress: progress('blocked', '2026-12-21T22:12:00.000Z') }),
    meta('C', { progress: progress('done', '2026-12-21T22:12:00.000Z') }),
    meta('D', { progress: progress('in_progress', '2026-12-22T00:12:00.000Z') }),
  ];
  answer = async () => board();
  await openBoard();
  for (const part of ['Server API', 'Keep the history', en['sessionMeta.progress.in_progress'], '3 hours ago', 'Two']) assert.ok(rowOf('tab-A')?.textContent?.includes(part), part);
  const stale = (name: string) => rowOf(name)?.classList.contains('session-board__row--stale');
  assert.deepEqual(['tab-A', 'tab-B', 'tab-C', 'tab-D'].map(stale), [true, false, false, false]);
});

test('FR-SBOARD-014 AC-4 search and filter leave the matching rows, and one press shows everything again', async () => {
  tabs = [tab('A'), tab('B'), tab('C')];
  metas = [
    meta('A', { project: web, goal: 'Fix the login', progress: progress('in_progress', '2026-12-22T01:00:00.000Z') }),
    meta('B', { project: site, progress: progress('done', '2026-12-22T01:00:00.000Z') }),
  ];
  answer = async () => board();
  await openBoard();
  const filter = (name: string) => [...document.querySelectorAll<HTMLElement>('.session-board__filter')].find((node) => node.textContent?.startsWith(name));
  assert.deepEqual([...document.querySelectorAll('.session-board__filter')].map((node) => node.textContent?.replace(/\D/g, '')), ['1', '0', '0', '1', '1']);
  await press(filter(en['sessionMeta.progress.done']));
  assert.equal(filter(en['sessionMeta.progress.done'])?.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(groups(), ['site: tab-B']);
  await press(filter(en['sessionMeta.progress.done']));
  const search = document.querySelector<HTMLInputElement>('.session-board__search input');
  assert.equal(search?.getAttribute('aria-label'), en['sessionBoard.search.label']);
  await typeInto(search, 'LOGIN');
  assert.deepEqual(groups(), ['web: tab-A']);
  await typeInto(search, 'nothing like it');
  assert.deepEqual(groups(), []);
  assert.ok(panel()?.textContent?.includes(en['sessionBoard.noMatch.title']));
  await press(buttonNamed(en['sessionBoard.noMatch.reset']));
  assert.equal(rows().length, 3);
  assert.equal(search?.value, '');
});

test('FR-SBOARD-014 AC-4 no open session at all is told apart from no match', async () => {
  answer = async () => board();
  await openBoard();
  assert.ok(panel()?.textContent?.includes(en['sessionBoard.noSessions.title']));
  assert.ok(!panel()?.textContent?.includes(en['sessionBoard.noMatch.title']));
});

test('FR-SBOARD-014 AC-5 a row of a project goes to its tab, and its progress button does not', async () => {
  tabs = [tab('A')];
  metas = [meta('A', { project: web })];
  answer = async () => board();
  await openBoard();
  await press(rowOf('tab-A')?.querySelector('button.session-progress-chip'));
  assert.deepEqual(went, []);
  await press(rowOf('tab-A')?.querySelector('.session-board__go'));
  assert.deepEqual(went, ['A']);
});

test('FR-SBOARD-014 AC-6 choosing another progress saves it, moves the row to the top and keeps the focus on it', async () => {
  tabs = [tab('A')];
  metas = [meta('A', { project: web, progress: progress('in_progress', '2026-12-22T01:00:00.000Z', 'old words') })];
  answer = async () => board();
  await openBoard();
  const chip = () => rowOf('tab-A')?.querySelector<HTMLElement>('button.session-progress-chip');
  await press(chip());
  assert.equal(menuItem(en['sessionMeta.progress.in_progress'])?.getAttribute('aria-checked'), 'true');
  write = () => good(meta('A', { project: web, progress: progress('blocked', '2026-12-22T01:12:00.000Z') }));
  await press(menuItem(en['sessionMeta.progress.blocked']));
  assert.deepEqual(writes, ['update "A" {"progress":{"state":"blocked"}}']);
  assert.deepEqual(groups(), [`${HAND}: tab-A`, 'web: ']);
  assert.ok(rowOf('tab-A')?.classList.contains('session-board__row--moved'));
  assert.equal(document.activeElement === chip(), true, 'the keyboard stays on the row that moved');

  await press(chip());
  write = () => good(meta('A', { project: web }));
  await press(menuItem(en['sessionMeta.progress.clear']));
  assert.equal(writes.at(-1), 'update "A" {"progress":null}');
  assert.equal(chip()?.textContent, en['sessionMeta.progress.none']);
});

test('FR-SBOARD-014 AC-6 a report from elsewhere changes the board, and a refused save says why and changes nothing', async () => {
  tabs = [tab('A')];
  metas = [meta('A')];
  answer = async () => board();
  await openBoard();
  await act(async () => { for (const handler of metaHandlers) handler({ sessions: [meta('A', { progress: progress('review', '2026-12-22T01:00:00.000Z') })], projects: [] }); });
  assert.deepEqual(groups(), [`${HAND}: tab-A`, `${NO_PROJECT}: `]);
  write = () => refusal('SESSION_META_NOT_FOUND', 'gone from here');
  await press(rowOf('tab-A')?.querySelector('button.session-progress-chip'));
  await press(menuItem(en['sessionMeta.progress.done']));
  assert.match(panel()?.querySelector('[role="alert"]')?.textContent ?? '', /tab-A.*gone from here/);
  assert.deepEqual(groups(), [`${HAND}: tab-A`, `${NO_PROJECT}: `]);
  await press(panel()?.querySelector('[role="alert"] button'));
  assert.equal(panel()?.querySelector('[role="alert"]') === null, true);
});

test('FR-SBOARD-014 AC-6 when the fields cannot be read the waiting sessions still show, with a way to try again', async () => {
  tabs = [tab('A')];
  listMetas = () => refusal('INTERNAL_ERROR');
  answer = async () => board(row());
  await openBoard();
  assert.ok(panel()?.textContent?.includes(en['sessionBoard.failed']));
  assert.equal(rows().length, 1);
  metas = [meta('A', { duty: 'API' })];
  listMetas = () => good(metas);
  await press(buttonNamed(en['sessionBoard.retry']));
  assert.ok(!panel()?.textContent?.includes(en['sessionBoard.failed']));
  assert.match(rowOf('tab-A')?.textContent ?? '', /API/);
});

const twoProjects = async () => {
  tabs = [tab('A'), tab('B')];
  metas = [meta('A', { project: web }), meta('B', { project: site })];
  projects = [projectRow(site, 1, 4), projectRow(web, 1, 7)];
  answer = async () => board();
  await openBoard();
};
const openGroupMenu = (name: string) => press(buttonNamed(words('sessionBoard.group.menu', { name })));

test('FR-SBOARD-018 AC-5 a project group has a menu with rename and merge; the other groups have none', async () => {
  await twoProjects();
  assert.equal(document.querySelectorAll('.session-board__group-menu').length, 2);
  await openGroupMenu('web');
  assert.deepEqual([...document.querySelectorAll('.context-menu-item')].map((node) => node.textContent), [en['sessionBoard.group.rename'], en['sessionBoard.group.merge']]);
});

test('FR-SBOARD-018 AC-5 renaming sends the trimmed name and closes; the same name of another project offers to merge instead', async () => {
  await twoProjects();
  await openGroupMenu('web');
  await press(menuItem(en['sessionBoard.group.rename']));
  const input = () => document.querySelector<HTMLInputElement>('[data-dialog-id="session-board-rename"] input, .session-board-dialog input');
  assert.equal(input()?.value, 'web');
  await typeInto(input(), '   ');
  assert.equal((buttonNamed(en['sessionBoard.rename.submit']) as HTMLButtonElement).disabled, true);
  await typeInto(input(), ' SITE ');
  write = () => refusal('PROJECT_NAME_TAKEN');
  await press(buttonNamed(en['sessionBoard.rename.submit']));
  assert.deepEqual(writes, ['rename 1 "SITE"']);
  assert.equal(input()?.getAttribute('aria-invalid'), 'true');
  await press(buttonNamed(en['sessionBoard.rename.mergeInstead']));
  assert.equal(input() === null, true);
  assert.equal(document.querySelector<HTMLSelectElement>('.session-board-dialog select')?.value, '2');
  await press(buttonNamed(en['common.cancel']));

  await openGroupMenu('web');
  await press(menuItem(en['sessionBoard.group.rename']));
  await typeInto(input(), 'web app');
  write = () => good(projectRow({ id: 1, name: 'web app' }));
  metas = [meta('A', { project: { id: 1, name: 'web app' } }), meta('B', { project: site })];
  await press(buttonNamed(en['sessionBoard.rename.submit']));
  assert.equal(input() === null, true);
  assert.deepEqual(groups(), [`${HAND}: `, 'site: tab-B', 'web app: tab-A']);
});

test('FR-SBOARD-018 AC-5 merging shows the counts of now, asks before it moves anything, and the merged group goes away', async () => {
  await twoProjects();
  const readsBefore = projectReads;
  projects = [projectRow(site, 1, 4), projectRow(web, 1, 9)];
  await openGroupMenu('web');
  await press(menuItem(en['sessionBoard.group.merge']));
  assert.equal(projectReads, readsBefore + 1, 'the counts are read when the dialog opens');
  const dialog = () => document.querySelector<HTMLElement>('.session-board-dialog');
  assert.deepEqual([...dialog()!.querySelectorAll('option')].map((node) => node.textContent), ['site'], 'not into itself');
  assert.ok(dialog()?.textContent?.includes(words('sessionBoard.merge.count.other', { count: 10 })));
  assert.ok(dialog()?.textContent?.includes(words('sessionBoard.merge.counts', { open: 1, closed: 9 })));
  assert.ok(dialog()?.textContent?.includes(words('sessionBoard.merge.note', { from: 'web', into: 'site' })));
  assert.deepEqual(writes, []);
  write = () => refusal('PROJECT_NOT_FOUND', 'no such project');
  await press(buttonNamed(words('sessionBoard.merge.submit.other', { count: 10 })));
  assert.match(dialog()?.querySelector('[role="alert"]')?.textContent ?? '', /no such project/);
  write = () => good({ project: projectRow(site, 2, 13), movedSessions: 10 });
  metas = [meta('A', { project: site }), meta('B', { project: site })];
  projects = [projectRow(site, 2, 13)];
  await press(buttonNamed(words('sessionBoard.merge.submit.other', { count: 10 })));
  assert.deepEqual(writes, ['merge 1 2', 'merge 1 2']);
  assert.equal(dialog() === null, true);
  assert.deepEqual(groups(), [`${HAND}: `, 'site: tab-A,tab-B']);
});

test('FR-SBOARD-018 AC-5 without the counts of now there is no way to merge, and the dialog says so', async () => {
  await twoProjects();
  readProjects = () => refusal('INTERNAL_ERROR');
  await openGroupMenu('web');
  await press(menuItem(en['sessionBoard.group.merge']));
  const dialog = document.querySelector<HTMLElement>('.session-board-dialog');
  assert.ok(dialog?.querySelector('[role="alert"]')?.textContent?.includes(en['sessionBoard.merge.countFailed']));
  assert.equal(dialog?.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
});

test('FR-SBOARD-018 AC-6 the target of a merge stays while the dialog is open, and is asked for again when it is gone', async () => {
  await twoProjects();
  await openGroupMenu('web');
  await press(menuItem(en['sessionBoard.group.merge']));
  const select = () => document.querySelector<HTMLSelectElement>('#session-board-merge-into');
  const submit = () => document.querySelector<HTMLButtonElement>('.session-board-dialog button[type="submit"]');
  const seen = () => `${select()?.selectedOptions[0]?.textContent} ${submit()?.disabled}`;
  const nowProjects = async (...rows: ReturnType<typeof projectRow>[]) => {
    await act(async () => { sessionMetaStore.update((known) => ({ ...known, projects: rows as never })); });
  };
  const early = projectRow({ id: 3, name: 'api' });
  assert.equal(seen(), 'site false');
  await nowProjects(early, projectRow(site), projectRow(web));
  assert.equal(seen(), 'site false', 'a project that sorts first is not taken instead');
  await nowProjects(early, projectRow(web));
  assert.equal(seen(), `${en['sessionBoard.merge.choose']} true`);
  await nowProjects(early, projectRow(site), projectRow(web));
  assert.equal(seen(), `${en['sessionBoard.merge.choose']} true`, 'also when it comes back');
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select()), 'value')!.set!.call(select(), '3');
    select()!.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  assert.equal(seen(), 'api false');
  assert.equal([...select()!.options].map((option) => option.textContent).join(), 'api,site');
  write = () => good({ project: early, movedSessions: 1 });
  await press(submit());
  assert.equal(writes.join(), 'merge 1 3');
});

test('FR-SBOARD-018 AC-5 with one project there is nothing to merge into', async () => {
  tabs = [tab('A')];
  metas = [meta('A', { project: web })];
  projects = [projectRow(web)];
  answer = async () => board();
  await openBoard();
  await openGroupMenu('web');
  assert.equal(menuItem(`${en['sessionBoard.group.merge']}${en['sessionBoard.group.noOther']}`)?.getAttribute('aria-disabled'), 'true');
});

for (const [entry, field] of [['rename', 'input'], ['merge', 'select']] as const) {
  test(`FR-SBOARD-018 AC-7 Escape closes the ${entry} dialog from its ${field} and changes nothing, but not while it is saving`, async () => {
    await twoProjects();
    const dialog = () => document.querySelector<HTMLElement>('.session-board-dialog');
    const escape = (isComposing = false) => act(async () => {
      dialog()!.querySelector(field)!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', isComposing, bubbles: true, cancelable: true }));
    });
    const openDialog = async () => { await openGroupMenu('web'); await press(menuItem(en[`sessionBoard.group.${entry}`])); };
    await openDialog();
    await escape(true);
    assert.equal(dialog() !== null, true, 'Escape ends the composition of a letter first');
    await escape();
    assert.equal(`${dialog() === null} ${writes.length}`, 'true 0');

    await openDialog();
    let arrive: (answer: Answer) => void = () => {};
    write = () => new Promise<Answer>((resolve) => { arrive = resolve; });
    await press(dialog()!.querySelector('button[type="submit"]'));
    await escape();
    assert.equal(`${dialog() !== null} ${writes.length}`, 'true 1');
    await act(async () => { arrive(refusal('INTERNAL_ERROR')); });
    await settle();
    await escape();
    assert.equal(dialog() === null, true);
  });
}

test('FR-SBOARD-018 AC-7 the project dialogs open in the middle of the page, where the session editor of the same width does', async () => {
  const { innerWidth } = window;
  window.innerWidth = 1500;
  assert.equal(centeredX(440), 530);
  window.innerWidth = innerWidth;
  // jsdom measures nothing, so its transform is no position of its own; it is the same for the same place.
  const place = (surface: string) => {
    const frame = document.querySelector<HTMLElement>(surface)!.closest<HTMLElement>('.window-dialog')!;
    return `${frame.style.width} ${frame.style.transform.split(',')[0]}`;
  };
  const container = document.createElement('div');
  const editor = createRoot(container);
  await act(async () => { editor.render(h(SessionMetaDialog, { sessionKey: 'A', name: 'A', closed: false, onClose: () => {} })); });
  const middle = place('.session-meta-dialog');
  await act(async () => { editor.unmount(); });
  await twoProjects();
  for (const entry of ['rename', 'merge']) {
    await openGroupMenu('web');
    await press(menuItem(en[`sessionBoard.group.${entry}`]));
    assert.equal(place('.session-board-dialog'), middle, entry);
    await press(buttonNamed(en['common.cancel']));
  }
});

test('FR-SBOARD-014 AC-8 states are words in a bordered chip, and no row has a coloured strip at its left', () => {
  const css = [readText('../../src/components/SessionBoard/SessionBoardPanel.css'), readText('../../src/components/SessionMeta/SessionProgressChip.css')].join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /border-left|border-inline-start|inset\s+[1-9]\d*px\s+0/);
  for (const tone of ['danger', 'accent', 'ok']) assert.match(css, new RegExp(`session-progress-chip\\.ui-chip-${tone} \\{ border-color: var\\(--${tone}\\)`));
});

test('FR-SBOARD-004 AC-4 a limited session says when the limit resets, that it has, or that the agent goes on by itself', async () => {
  const limited = (over: Record<string, unknown>, limit: unknown) => row({ state: 'limited', reason: 'RAW NOTICE', limit, ...over });
  answer = async () => board(
    limited({ sessionKey: 'soon' }, { resetsAt: '2026-12-22T02:00:00.000Z', continues: false }),
    limited({ sessionKey: 'past' }, { resetsAt: '2026-12-22T01:00:00.000Z', continues: false }),
    limited({ sessionKey: 'self' }, { resetsAt: '2026-12-22T02:00:00.000Z', continues: true }),
    limited({ sessionKey: 'unsaid' }, { resetsAt: null, continues: false }),
  );
  await mount();
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
  const [soon, past, self, unsaid] = rows().map((node) => node.textContent ?? '');
  const time = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(new Date('2026-12-22T02:00:00.000Z'));
  assert.match(soon, /Stopped by the usage limit/);
  assert.ok(soon.includes(`The limit resets at ${time}.`), soon);
  assert.match(past, /The limit has reset\. Tell the agent in this tab to go on\./);
  assert.ok(self.includes(`The agent goes on by itself at ${time}.`), self);
  assert.match(unsaid, /RAW NOTICE/);
  for (const text of [soon, past, self]) assert.doesNotMatch(text, /RAW NOTICE/);
  const far = limitText({ resetsAt: '2026-12-26T02:00:00.000Z', continues: false }, Date.parse('2026-12-22T01:12:00.000Z'));
  assert.equal(limitText({ resetsAt: '2026-12-22T01:00:00.000Z', continues: true }, Date.parse('2026-12-22T01:12:00.000Z')), 'The limit has reset. The agent goes on by itself.');
  assert.match(far ?? '', /Dec 26/, 'a reset on another day names the day');
});

const switched = () => act(async () => { for (const handler of handlers) handler(); await new Promise((resolve) => setTimeout(resolve, 10)); });
for (const isMobile of [false, true]) {
  test(`FR-SBOARD-024 AC-7 switched off, the button and the panel go without a reload, and come back when it is on again (${isMobile ? 'phone' : 'PC'})`, async () => {
    tabs = [tab('A')];
    metas = [meta('A', { progress: progress('blocked', '2026-12-22T01:00:00.000Z') })];
    answer = async () => board(row());
    await openBoard({ isMobile });
    const shown = () => `${document.querySelector('[data-session-board-button]') !== null} ${panel() !== null}`;
    assert.equal(shown(), 'true true');
    answer = async () => null;
    listMetas = readProjects = () => refusal('SESSION_BOARD_DISABLED');
    await switched();
    assert.equal(shown(), 'false false');
    await act(async () => { for (const handler of metaHandlers) handler({ sessions: [meta('A', { progress: progress('blocked', '2026-12-22T01:00:00.000Z') })], projects: [] }); });
    assert.equal(sessionMetaStore.get().sessions.size, 0, 'a report that was on its way marks no tab');
    answer = async () => board(row());
    listMetas = () => good(metas);
    readProjects = () => good(projects);
    await switched();
    assert.equal(shown(), isMobile ? 'true false' : 'true true', 'on a phone no page comes over the app by itself');
    assert.equal(sessionMetaStore.get().sessions.size, 1);
  });
}
