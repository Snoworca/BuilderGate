// FR-GIT-014: the Git window taken out into a separate browser window, rendered under jsdom
// (test:unit:git-viewer). A second jsdom window stands in for the separate one, as in
// windowPopoutDom.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { GitWindow } = await import('../../src/components/Git/GitWindow.tsx');
const { useGitWindows } = await import('../../src/components/Git/useGitWindows.ts');
const { shownGitWindows } = await import('../../src/components/Git/gitWindowModel.ts');
const { getDialogStackEntries, raiseDialogById, registerDialogStackEntry } = await import('../../src/components/dialog/dialogStack.ts');
const { createGitSummaryStore } = await import('../../src/components/Git/gitSummaryStore.ts');
type GitDemand = import('../../src/components/Git/gitPollPolicy.ts').GitDemand;
type GitSummaryStore = import('../../src/components/Git/gitSummaryStore.ts').GitSummaryStore;
type UseGitWindowsResult = import('../../src/components/Git/useGitWindows.ts').UseGitWindowsResult;

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const h = React.createElement;

const matchMedia = (query: string) => ({
  matches: false, media: query, onchange: null,
  addEventListener: () => undefined, removeEventListener: () => undefined,
  addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
});
(globalThis as Record<string, unknown>).matchMedia = matchMedia;
(view() as unknown as Record<string, unknown>).matchMedia = matchMedia;

interface FakePopup { win: View; closes: number; focuses: number; observed: Element[]; setHidden: (hidden: boolean) => void }
const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';

function fakePopup(): FakePopup {
  const win = new JSDOM(POPOUT_PAGE, { url: 'https://localhost:2222/popout.html', pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  let hidden = false;
  const popup: FakePopup = {
    win, closes: 0, focuses: 0, observed: [],
    setHidden: (next) => { hidden = next; win.document.dispatchEvent(new win.Event('visibilitychange')); },
  };
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  Object.defineProperty(win.document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  win.close = () => { popup.closes += 1; closed = true; };
  win.focus = () => { popup.focuses += 1; };
  (win as unknown as Record<string, unknown>).ResizeObserver = class {
    observe(element: Element) { popup.observed.push(element); }
    unobserve() {}
    disconnect() {}
  };
  return popup;
}

let nextPopup: FakePopup | null = null;
view().open = (() => nextPopup?.win ?? null) as View['open'];

const mounted = new Set<() => Promise<void>>();
const settle = async (ms = 0) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };
async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return { container, root, cleanup };
}
const realInnerWidth = view().innerWidth;
test.afterEach(async () => {
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  for (const cleanup of [...mounted]) await cleanup();
  nextPopup = null;
  Object.defineProperty(view(), 'innerWidth', { configurable: true, value: realInnerWidth });
  view().localStorage.clear();
});

function assertAbsent(element: Element | null | undefined, message: string): void {
  assert.ok(element === null || element === undefined, `${message} (found: ${JSON.stringify(element?.textContent?.slice(0, 80) ?? '')})`);
}
async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
}
function loaded(win: View): Promise<void> {
  if (win.document.readyState === 'complete') return Promise.resolve();
  return new Promise((resolve) => { win.addEventListener('load', () => resolve(), { once: true }); });
}

const OPEN = '[aria-label="Open in a separate window"]';
const DOCK = '[aria-label="Return to page"]';
const MINIMIZE = '[aria-label="Minimize"]';
const WINDOW = '[role="dialog"]';

async function popOut(from: ParentNode = document): Promise<FakePopup> {
  const popup = fakePopup();
  nextPopup = popup;
  await click(from.querySelector(OPEN));
  await act(async () => { await loaded(popup.win); });
  await settle();
  return popup;
}

const summary = {
  repo: true, root: 'C:/work/ProjectMaster', subdir: '', branch: 'feat/x', detached: false, head: 'a'.repeat(40), upstream: null, ahead: 0, behind: 0,
  base: null, compare: { ref: 'origin/main' }, operation: null, counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, paths: 0 }, untrackedScan: 'normal', checkedAt: 1,
};
const never = () => new Promise<never>(() => undefined);
/** A client whose lists are empty and whose details never arrive: the window frame is what is under test. */
const client = {
  summary: async () => summary, log: async () => ({ commits: [], hasMore: false, refs: [] }), status: never,
  commit: never, diff: never, compare: never,
} as never;
const liveStore = () => createGitSummaryStore({ fetchSummary: async () => summary as never });

/** A store that answers at once and keeps what each subscriber asked for. */
function recordingStore(): { store: GitSummaryStore; demands: GitDemand[] } {
  const demands: GitDemand[] = [];
  const state = { summary: summary as never, error: null, stale: false, loading: false, checkedAt: 1 };
  const store: GitSummaryStore = {
    subscribe(_id, demand) {
      demands.push(demand);
      return { update: (next) => { demands.push(next); }, unsubscribe: () => undefined };
    },
    get: () => state,
    notify: () => undefined,
    refresh: () => undefined,
  };
  return { store, demands };
}

const last = (demands: GitDemand[]): GitDemand | undefined => demands[demands.length - 1];

function gitWindow(extra: Record<string, unknown> = {}) {
  return h(GitWindow, {
    sessionId: 's1', sessionName: 'claude-api', cascade: 0, client, store: liveStore(),
    onMinimize: () => undefined, onClose: () => undefined, onFocus: () => undefined, ...extra,
  } as never);
}

// @req FR-GIT-014 AC-1
test('FR-GIT-014 AC-1: the Git window goes out into a separate window titled like the window, and comes back', async () => {
  await render(gitWindow());
  assert.ok(document.querySelector(OPEN), 'the title bar has the pop-out button');
  const popup = await popOut();
  const out = popup.win.document.querySelector(WINDOW);
  assert.ok(out, 'the window is in the separate window');
  assert.match(out.textContent ?? '', /Git · ProjectMaster/);
  assert.equal(popup.win.document.title, 'Git · ProjectMaster');
  assertAbsent(document.querySelector(WINDOW), 'no Git window is left in the page');
  await click(popup.win.document.querySelector(DOCK));
  assert.ok(document.querySelector(WINDOW), 'Return to page brings it back');
});

// @req FR-GIT-014 AC-3
test('FR-GIT-014 AC-3: a window that is out has no minimize button; back in the page it has one again', async () => {
  await render(gitWindow());
  assert.ok(document.querySelector(MINIMIZE));
  const popup = await popOut();
  assertAbsent(popup.win.document.querySelector(MINIMIZE), 'no minimize button in the separate window');
  await click(popup.win.document.querySelector(DOCK));
  assert.ok(document.querySelector(MINIMIZE));
});

// @req FR-GIT-014 AC-5
test('FR-GIT-014 AC-5: out, the window asks as a detached subscriber, visible while its own window is', async () => {
  const { store, demands } = recordingStore();
  await render(gitWindow({ store }));
  assert.equal(last(demands)?.visible, true);
  assert.ok(!last(demands)?.detached, 'in the page it follows the main tab');
  const popup = await popOut();
  assert.deepEqual({ visible: last(demands)?.visible, detached: last(demands)?.detached }, { visible: true, detached: true });
  await act(async () => { popup.setHidden(true); });
  await settle();
  assert.deepEqual({ visible: last(demands)?.visible, detached: last(demands)?.detached }, { visible: false, detached: true }, 'the separate window is hidden');
  await act(async () => { popup.setHidden(false); });
  await settle();
  assert.equal(last(demands)?.visible, true);
  await click(popup.win.document.querySelector(DOCK));
  assert.ok(!last(demands)?.detached, 'back in the page it follows the main tab again');
  assert.equal(last(demands)?.visible, true);
});

// @req FR-GIT-014 AC-6
test('FR-GIT-014 AC-6: out, the panes are measured by the separate window, and a narrow main tab does not turn it into the phone layout', async () => {
  await render(gitWindow());
  const popup = await popOut();
  const doc = popup.win.document;
  const graph = doc.querySelector('[data-pane="graph"]');
  const side = doc.querySelector('[data-pane="side"]');
  assert.ok(graph && side);
  assert.ok(popup.observed.includes(graph), 'the graph pane is observed with the separate window\'s ResizeObserver');
  assert.ok(popup.observed.includes(side), 'the side pane is observed with the separate window\'s ResizeObserver');
  Object.defineProperty(view(), 'innerWidth', { configurable: true, value: 500 });
  await act(async () => { view().dispatchEvent(new (view().Event)('resize')); });
  await settle();
  assert.ok(doc.querySelector(WINDOW), 'still a window in the separate window');
  assertAbsent(document.querySelector('.git-mobile'), 'no phone layout in the page');
  assertAbsent(doc.querySelector('.git-mobile'), 'no phone layout in the separate window');
  assert.equal(popup.closes, 0);
});

// ---- the window list ----

let api: UseGitWindowsResult | null = null;
function Host({ active, store }: { active: string; store: GitSummaryStore }) {
  const windows = useGitWindows({ sessionIds: HOST_SESSIONS, workspaceOf: hostWorkspaceOf });
  api = windows;
  return h(React.Fragment, null, shownGitWindows(windows.state, active, windows.detached).map((w) => h(GitWindow, {
    key: w.sessionId, sessionId: w.sessionId, sessionName: w.sessionId, cascade: w.cascade, request: w.request, client, store,
    onMinimize: () => windows.minimize(w.sessionId), onClose: () => windows.close(w.sessionId), onFocus: () => windows.focus(w.sessionId),
  } as never)));
}
const HOST_SESSIONS = ['s1', 's2'];
const hostWorkspaceOf = (sessionId: string) => (sessionId === 's1' ? 'w1' : 'w2');

// @req FR-GIT-014 AC-2
test('FR-GIT-014 AC-2: a window that is out stays in its separate window, not redrawn, when the workspace changes', async () => {
  const store = liveStore();
  const r = await render(h(Host, { active: 'w1', store }));
  await act(async () => { api?.open('s1'); });
  await settle();
  const popup = await popOut();
  const before = popup.win.document.querySelector(WINDOW);
  assert.ok(before);
  await act(async () => { r.root.render(h(Host, { active: 'w2', store })); });
  await settle();
  assert.ok(popup.win.document.querySelector(WINDOW) === before, 'the same window is still out');
  assert.equal(popup.closes, 0);
});

// @req FR-UIDS-032 AC-2
// FR-GIT-014 AC-4 said the separate window is brought forward. FR-UIDS-032 replaced that.
test('FR-UIDS-032 AC-2: opening the Git window of a session whose window is out closes the separate window and shows the window in the page', async () => {
  const store = liveStore();
  await render(h(Host, { active: 'w1', store }));
  await act(async () => { api?.open('s1'); });
  await settle();
  const popup = await popOut();
  await act(async () => { api?.open('s1', 'compare'); });
  await settle();
  assert.equal(popup.closes, 1, 'the separate window is closed');
  assert.equal(document.querySelectorAll(WINDOW).length, 1, 'the window is in the page, once');
  assertAbsent(popup.win.document.querySelector(WINDOW), 'and no longer in the separate window');
  assert.equal(api?.state.windows.find((w) => w.sessionId === 's1')?.request.target, 'compare', 'the request reaches the window');
});

// @req FR-UIDS-032 AC-2
test('FR-UIDS-032 AC-2: the Git window that comes back is in front of the windows of the page', async () => {
  const store = liveStore();
  await render(h(Host, { active: 'w1', store }));
  await act(async () => { api?.open('s1'); });
  await settle();
  await popOut();
  // Another window of the page is used while the Git window is out.
  const drop = registerDialogStackEntry({ token: 'other-window', dialogId: 'other-window', mode: 'modeless' });
  try {
    raiseDialogById('other-window', 'modeless');
    await act(async () => { api?.open('s1'); });
    await settle();
    assert.equal(getDialogStackEntries('modeless').at(-1)?.dialogId, 'git-window-s1', 'not behind the window used last');
  } finally {
    drop();
  }
});

// @req FR-GIT-014 AC-2
test('FR-GIT-014 AC-2: in the page, a window of another workspace is not drawn', async () => {
  const store = liveStore();
  const r = await render(h(Host, { active: 'w1', store }));
  await act(async () => { api?.open('s1'); });
  await settle();
  assert.ok(document.querySelector(WINDOW));
  await act(async () => { r.root.render(h(Host, { active: 'w2', store })); });
  await settle();
  assertAbsent(document.querySelector(WINDOW), 'the page shows only the active workspace\'s windows');
});

// @req FR-GIT-020 AC-3
// @req REL-GIT-001 AC-7
test('FR-GIT-020 AC-3, REL-GIT-001 AC-7: a window keeps one holder while it is open; the tray brings it back without a new request; closing disposes the holder', async () => {
  const store = liveStore();
  await render(h(Host, { active: 'w1', store }));
  await act(async () => { api?.open('s1'); });
  await settle();
  const keep = api!.keepOf('s1');
  const request = api!.state.windows[0].request;
  await act(async () => { api?.minimize('s1'); });
  await act(async () => { api?.restore('s1'); });
  await settle();
  assert.equal(api!.state.windows[0].minimized, false);
  assert.equal(api!.state.windows[0].request, request, 'not a new open request');
  assert.equal(api!.keepOf('s1'), keep, 'the same holder');
  await act(async () => { api?.close('s1'); });
  await settle();
  assert.equal(keep.writes.life.signal.aborted, true, 'its writes stop being followed');
  assert.notEqual(api!.keepOf('s1'), keep, 'a new window starts afresh');
  await act(async () => { api?.close('s1'); });
});
