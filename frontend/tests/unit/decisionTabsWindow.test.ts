// FR-DEC-020: the open decision requests as tabs of one decision window, in the page and in a separate browser
// window, and the surface that window last used. Rendered under jsdom through DecisionTabsWindow with a fake client
// (test:unit:decision). A second jsdom window stands in for the separate browser window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
(view().Element.prototype as unknown as Record<string, unknown>).scrollIntoView = () => undefined;

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const ko = JSON.parse(readText('../../public/locales/messages.ko.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionTabsWindow, DecisionListWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
const { DECISION_WINDOW_DIALOG_ID, activateDecisionTab, addDecisionTab, closeAllDecisions, closeDecision, openDecision, openDecisionIds, activeDecisionId, showDecisionPage } = await import('../../src/components/decision/decisionWindowStore.ts');
const { DECISION_LAST_SURFACE_KEY } = await import('../../src/components/decision/decisionSurfaceMemory.ts');
const { readDialogGeometry } = await import('../../src/components/dialog/dialogGeometry.ts');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionListClient = import('../../src/components/decision/decisionListModel.ts').DecisionListClient;
type DecisionListSource = import('../../src/components/decision/decisionListModel.ts').DecisionListSource;

const h = React.createElement;
const TITLES: Record<string, string> = { a: 'Alpha choice', b: 'Beta choice', c: 'Gamma choice' };
/** Requests that can no longer be decided; the rest are pending. */
const STATUSES: Record<string, string> = { x: 'cancelled', y: 'decided', z: 'decided' };
/** Requests whose decided result waits for its delivery, so the delivery bar shows. */
const WAITING = new Set(['z']);

function record(id: string): DecisionRecord {
  const title = TITLES[id] ?? id;
  return {
    id, title, status: STATUSES[id] ?? 'pending', revision: 0, formTypes: ['single'],
    requesterSessionKey: 'k-' + id, requesterAlias: 'agent-' + id, requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=' + id, replacesId: null,
    overallNote: null, createdAt: '2026-12-09T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, draft: [], answers: [], stagedImport: null,
    request: { title, items: [{ key: 'store', type: 'single', title: 'Item of ' + id, options: [{ key: 'cookie', label: 'Cookie', recommended: true }, { key: 'local', label: 'Local storage' }] }] },
  } as unknown as DecisionRecord;
}

/** One client for every request, as the app has, answering with the request it is asked about. */
const answer = async (id: string) => ({ ok: true as const, decision: record(id) });
const anyClient = {
  list: async () => [], get: answer, saveDraft: answer, submit: answer, cancelDelivery: answer,
  delivery: async (id: string) => ({
    ok: true, decision: record(id),
    delivery: { id, state: WAITING.has(id) ? 'waiting' : 'none', targetSessionKey: null, enter: false, reason: null, reasons: [], waitingSince: null, elapsedMs: null, insertNowEmphasised: false, failure: null, deliveredAt: null, text: 'preview', actions: [] },
  }),
  deliveryAction: async () => ({ ok: false, code: 'x', message: 'x' }),
  targets: async () => [],
  correctionPreview: async () => ({ ok: true, previewText: '' }),
  exportHtml: async () => ({ ok: false, code: 'x', message: 'x' }),
  importResult: async () => ({ ok: false, code: 'x', message: 'x' }),
  fillImport: answer, discardImport: answer,
} as unknown as DecisionClient;
const listClient: DecisionListClient = { listAll: async () => [], dismiss: async () => ({ ok: false, code: 'x', message: 'x' }) };
const rows = ['a', 'b', 'c'].map((id) => ({ id, status: 'pending', title: TITLES[id], requesterAlias: 'agent-' + id, requesterSessionKey: 'k-' + id })) as unknown as DecisionListSource[];

// ---- the separate window ----

const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';
interface Popup { win: View; setClosed(closed: boolean): void }
function fakePopup(): Popup {
  const win = new JSDOM(POPOUT_PAGE, { url: 'https://localhost:2222/popout.html', pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  win.close = () => { closed = true; };
  win.focus = () => undefined;
  (win as unknown as Record<string, unknown>).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  return { win, setClosed: (value) => { closed = value; } };
}
let nextPopup: Popup | null = null;
let opens = 0;
view().open = (() => { opens += 1; return nextPopup?.win ?? null; }) as View['open'];

Object.defineProperty(view(), 'innerWidth', { configurable: true, value: 1600 });
Object.defineProperty(view(), 'innerHeight', { configurable: true, value: 1000 });

// ---- rendering ----

const mounted = new Set<() => Promise<void>>();
const settle = async (ms = 10) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };
async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return cleanup;
}
test.afterEach(async () => {
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  for (const cleanup of [...mounted]) await cleanup();
  await act(async () => { closeAllDecisions(); });
  view().localStorage.clear();
  nextPopup = null;
  opens = 0;
});

async function eventually(condition: () => boolean, rounds = 200): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) {
    if (condition()) return true;
    await settle();
  }
  return condition();
}
async function press(element: Element | null | undefined) {
  assert.ok(element, 'the element to press is on screen');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
}
async function key(element: Element | null | undefined, name: string) {
  assert.ok(element, 'the element to type on is on screen');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); });
  await settle();
}
async function store(change: () => void) {
  await act(async () => { change(); });
  await settle();
}

const tabsWindow = () => h(DecisionTabsWindow, { rows, client: anyClient });
const windowEl = (doc: Document = document) => (doc.querySelector('[aria-labelledby="' + DECISION_WINDOW_DIALOG_ID + '-title"]')?.closest('.window-dialog') ?? null) as HTMLElement | null;
const tabs = (doc: Document = document) => [...doc.querySelectorAll<HTMLElement>('[role="tab"]')];
const tabOf = (id: string, doc: Document = document) => tabs(doc).find((tab) => tab.textContent?.includes(TITLES[id])) ?? null;
const panelOf = (id: string, doc: Document = document) => {
  const controls = tabOf(id, doc)?.getAttribute('aria-controls');
  return doc.getElementById(controls ?? 'decision-tabpanel-' + id);
};
const windowTitle = (doc: Document = document) => doc.getElementById(DECISION_WINDOW_DIALOG_ID + '-title')?.textContent ?? '';
const loaded = (id: string, doc: Document = document) => (panelOf(id, doc)?.textContent ?? '').includes('Item of ' + id);

test('FR-DEC-020 AC-1 AC-8: two open requests are two tabs of one window; each view stays mounted and only the selected one shows', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.equal(document.querySelectorAll('.window-dialog').length, 1, 'one window');
  const list = document.querySelector('[role="tablist"]');
  assert.ok(list, 'a tab strip');
  assert.equal(list.getAttribute('aria-label'), en['decision.tabs.label']);
  assert.deepEqual(tabs().map((tab) => tab.getAttribute('aria-selected')), ['true', 'false']);
  assert.ok(await eventually(() => loaded('a') && loaded('b')), 'both views are mounted and read their request');
  assert.equal(panelOf('a')?.getAttribute('role'), 'tabpanel');
  assert.equal(panelOf('a')?.hidden, false);
  assert.equal(panelOf('b')?.hidden, true, 'the other view is kept but not shown');
  assert.equal(windowTitle(), TITLES.a);
  assert.ok(tabOf('b')?.textContent?.includes('agent-b'), 'a tab names the requester');
});

test('FR-DEC-020 AC-1: a single open request shows no tab strip', async () => {
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  assert.equal(document.querySelectorAll('[role="tablist"]').length, 0);
  assert.ok(await eventually(() => (windowEl()?.textContent ?? '').includes('Item of a')));
});

test('FR-DEC-020 AC-2: an arrival adds an unread tab at the end and leaves the shown request, its node and the focus alone', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a')));
  const shown = panelOf('a');
  const focusTarget = shown?.querySelector<HTMLElement>('input, button');
  focusTarget?.focus();
  const focused = document.activeElement;
  await store(() => { addDecisionTab('c'); });
  assert.deepEqual(tabs().map((tab) => tab.getAttribute('aria-selected')), ['true', 'false', 'false']);
  assert.ok(tabOf('c')?.closest('.decision-tab')?.querySelector('.decision-tab-unread'), 'the new tab is marked unread');
  assert.ok(panelOf('a') === shown, 'the shown view was not drawn again');
  assert.equal(shown?.hidden, false);
  assert.ok(document.activeElement === focused, 'the focus stayed');
  assert.equal(windowTitle(), TITLES.a);
});

test('FR-DEC-020 AC-3: pressing a tab shows its request and clears its mark; arrows move between tabs without selecting', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); addDecisionTab('c'); });
  await render(tabsWindow());
  await press(tabOf('b'));
  assert.equal(tabOf('b')?.getAttribute('aria-selected'), 'true');
  assert.equal(tabOf('b')?.closest('.decision-tab')?.querySelector('.decision-tab-unread'), null);
  assert.equal(panelOf('b')?.hidden, false);
  assert.equal(panelOf('a')?.hidden, true);
  assert.equal(windowTitle(), TITLES.b);
  tabOf('b')?.focus();
  await key(tabOf('b'), 'ArrowRight');
  assert.ok(document.activeElement === tabOf('c'), 'the focus moved to the next tab');
  assert.equal(activeDecisionId(), 'b', 'the selection did not move');
  await key(tabOf('c'), 'Home');
  assert.ok(document.activeElement === tabOf('a'), 'Home moved the focus to the first tab');
  assert.deepEqual(tabs().map((tab) => tab.tabIndex), [-1, 0, -1], 'only the selected tab is in the tab order');
});

test('FR-DEC-020 AC-1 AC-4: tabs have no close button; a tab closed by its decision shows its right neighbour; the window close button closes every tab', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); addDecisionTab('c'); });
  await render(tabsWindow());
  await press(tabOf('b'));
  assert.equal(windowEl()?.querySelector('.decision-tabs button:not([role="tab"])'), null, 'the tab strip holds tabs only');
  await store(() => { closeDecision('b'); });
  assert.deepEqual(openDecisionIds(), ['a', 'c']);
  assert.equal(tabOf('c')?.getAttribute('aria-selected'), 'true');
  await press(windowEl()?.querySelector('.window-dialog-titlebar .window-dialog-close'));
  assert.deepEqual(openDecisionIds(), []);
  assert.equal(windowEl(), null);
});

test('FR-DEC-020 AC-4: while tabs show Escape closes nothing; a single request closes with Escape and its window place is saved', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  await key(panelOf('a'), 'Escape');
  assert.deepEqual(openDecisionIds(), ['a', 'b'], 'a tab closes only once its decision is made');
  await store(() => { closeDecision('b'); });
  const fallback = { x: 37, y: 41, width: 300, height: 300 };
  const before = readDialogGeometry(DECISION_WINDOW_DIALOG_ID, fallback, { width: 1600, height: 1000 }, { width: 1, height: 1 });
  assert.equal(before.x, 37, 'nothing stored yet');
  await key(windowEl()?.querySelector('.decision-tab-panel'), 'Escape');
  assert.deepEqual(openDecisionIds(), []);
  assert.equal(windowEl(), null);
  const after = readDialogGeometry(DECISION_WINDOW_DIALOG_ID, fallback, { width: 1600, height: 1000 }, { width: 1, height: 1 });
  assert.notDeepEqual(after, fallback, 'the last close saved the window place, as the close button does');
});

test('FR-DEC-020 AC-4: the title bar holds the export action of the shown request only', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  assert.equal(windowEl()?.querySelectorAll('.window-dialog-titlebar .decision-export-button').length, 1);
  assert.equal(document.querySelectorAll('.decision-export-button').length, 1, 'no hidden view draws its own');
});

test('FR-DEC-020 AC-5: the pop-out button stores popout, Return to page stores page; the list window stores nothing', async () => {
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  nextPopup = fakePopup();
  await press(windowEl()?.querySelector('button[aria-label="' + en['dialog.popout.open'] + '"]'));
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'popout');
  const popup = nextPopup.win;
  assert.ok(await eventually(() => windowEl(popup.document) !== null), 'the window went out');
  await press(windowEl(popup.document)?.querySelector('button[aria-label="' + en['dialog.popout.dock'] + '"]'));
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'page');

  localStorage.clear();
  await render(h(DecisionListWindow, { surface: 'window', rows: [], workspaceId: null, client: listClient, onClose: () => undefined }));
  nextPopup = fakePopup();
  const list = document.querySelector('[aria-labelledby="decision-list-title"]')?.closest('.window-dialog');
  await press(list?.querySelector('button[aria-label="' + en['dialog.popout.open'] + '"]'));
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), null);
});

test('FR-DEC-020 AC-5: closing the separate window with the operating system control stores page', async () => {
  // The afterEach of the test before hid the main tab just now; a close that near would count as a browser quit.
  await settle(1100);
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  const popup = fakePopup();
  nextPopup = popup;
  await press(windowEl()?.querySelector('button[aria-label="' + en['dialog.popout.open'] + '"]'));
  assert.ok(await eventually(() => windowEl(popup.win.document) !== null));
  popup.setClosed(true);
  await act(async () => { popup.win.dispatchEvent(new popup.win.Event('pagehide')); });
  await settle();
  assert.ok(windowEl(), 'the window is back in the page');
  await settle(1300);
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'page');
});

test('FR-DEC-020 AC-5: a browser quit that closes the separate window before the main tab leaves popout stored', async () => {
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  const popup = fakePopup();
  nextPopup = popup;
  await press(windowEl()?.querySelector('button[aria-label="' + en['dialog.popout.open'] + '"]'));
  assert.ok(await eventually(() => windowEl(popup.win.document) !== null));
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'popout');
  popup.setClosed(true);
  await act(async () => { popup.win.dispatchEvent(new popup.win.Event('pagehide')); });
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  await settle(1300);
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'popout', 'the user did not choose the page');
});

test('FR-DEC-020 AC-6: with popout stored the window opens out, and a tab added later is drawn there without another window', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'popout');
  const popup = fakePopup();
  nextPopup = popup;
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => windowEl(popup.win.document) !== null), 'the window opened out');
  assert.equal(opens, 1);
  await store(() => { addDecisionTab('b'); });
  assert.ok(await eventually(() => tabOf('b', popup.win.document) !== null), 'the new tab is in the separate window');
  assert.equal(opens, 1, 'no other browser window was opened');
  assert.equal(tabOf('a', popup.win.document)?.getAttribute('aria-selected'), 'true');
});

test('FR-DEC-020 AC-6: with page or nothing stored the window opens in the page', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'page');
  nextPopup = fakePopup();
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  await settle(30);
  assert.equal(opens, 0);
  assert.ok(windowEl());
});

test('FR-DEC-020 AC-7: a refused separate window leaves the window in the page with the pop-up guidance, and popout stays stored', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'popout');
  nextPopup = null;
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => (windowEl()?.textContent ?? '').includes(en['decision.popout.blocked'])), 'the guidance shows');
  assert.equal(opens, 1);
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'popout');
});

test('FR-DEC-020 AC-8: the tab strip and the banner strings are in both catalogs', () => {
  for (const key of ['decision.tabs.label', 'decision.tabs.unread', 'decision.popout.blocked']) {
    assert.ok(en[key], 'en ' + key);
    assert.ok(ko[key], 'ko ' + key);
  }
  assert.match(en['decision.popout.blocked'], /pop-up/i);
  assert.match(ko['decision.popout.blocked'], /팝업/);
});

// A tab closed by the store while the window shows it goes away with it.
test('FR-DEC-020 AC-4: a request closed elsewhere leaves the tab strip and the window follows', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  await store(() => { closeDecision('a'); });
  assert.equal(tabOf('a'), null);
  assert.equal(activeDecisionId(), 'b');
  assert.equal(windowTitle(), TITLES.b);
});

/** The z-index the dialog layer of an element is drawn at. */
function layerZ(element: Element | null | undefined): number {
  let node = element as HTMLElement | null | undefined;
  while (node && node.style?.zIndex === '') node = node.parentElement;
  return Number(node?.style.zIndex ?? NaN);
}

test('FR-DEC-020 AC-3: opening a request that has no tab yet brings the open decision window in front of the list', async () => {
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  await render(h(DecisionListWindow, { surface: 'window', rows: [], workspaceId: null, client: listClient, onClose: () => undefined }));
  const list = document.querySelector('[aria-labelledby="decision-list-title"]');
  assert.ok(layerZ(list) > layerZ(windowEl()), 'the list opened last is in front');
  await store(() => { openDecision('b'); });
  assert.ok(layerZ(windowEl()) > layerZ(list), 'the decision window came to the front with the new tab');
  assert.equal(tabOf('b')?.getAttribute('aria-selected'), 'true');
});

test('FR-DEC-020 AC-3: opening a request while the window is out brings its separate window forward', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'popout');
  const popup = fakePopup();
  let focuses = 0;
  popup.win.focus = () => { focuses += 1; };
  nextPopup = popup;
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => windowEl(popup.win.document) !== null));
  const before = focuses;
  await store(() => { openDecision('b'); });
  assert.ok(focuses > before, 'the separate window was brought forward');
  assert.equal(tabOf('b', popup.win.document)?.getAttribute('aria-selected'), 'true');
});

test('FR-DEC-020 AC-1: a tab shown again gets back its scroll and, when the focus was lost, its focus', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  const scroller = panelOf('a')?.querySelector<HTMLElement>('.decision-view');
  assert.ok(scroller, 'the scrolling view of a');
  scroller.scrollTop = 120;
  await act(async () => { scroller.dispatchEvent(new (view().Event)('scroll')); });
  const field = panelOf('a')?.querySelector<HTMLElement>('input, button.decision-decide, button');
  assert.ok(field);
  field.focus();
  await store(() => { activateDecisionTab('b'); });
  // A browser drops both while the panel is not displayed.
  scroller.scrollTop = 0;
  field.blur();
  await store(() => { activateDecisionTab('a'); });
  assert.equal(scroller.scrollTop, 120, 'the scroll came back');
  assert.ok(document.activeElement === field, 'the focus came back to ' + (document.activeElement?.className ?? 'nothing'));
});

test('FR-DEC-020 AC-4: closing the shown tab leaves the focus in the window, so the shortcuts still work', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  panelOf('a')?.querySelector<HTMLElement>('button')?.focus();
  await store(() => { closeDecision('a'); });
  assert.equal(activeDecisionId(), 'b');
  const focused = document.activeElement;
  assert.ok(focused !== null && focused !== document.body && windowEl()?.contains(focused), 'the focus is inside the decision window');
});

test('FR-DEC-020 AC-4 FR-DEC-014 AC-1: Fill with recommendations in a later tab moves the focus to that tab\'s Decide', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  await press(tabOf('b'));
  await press(panelOf('b')?.querySelector('.decision-fill-recommended'));
  assert.ok(await eventually(() => document.activeElement?.classList.contains('decision-decide') === true));
  assert.ok(panelOf('b')?.contains(document.activeElement), 'the Decide of the shown tab, not of a hidden one');
});

test('FR-DEC-020 AC-1: a tab whose feed row is missing is named by its id', async () => {
  await store(() => { openDecision('a'); addDecisionTab('zz'); });
  await render(h(DecisionTabsWindow, { rows: rows.filter((row) => row.id !== 'zz'), client: anyClient }));
  assert.ok(tabs().some((tab) => tab.textContent?.includes(en['decision.window.titleWithId'].replace('{id}', 'zz'))));
});

// ---- #400: review follow-ups ----

test('FR-DEC-020 AC-3: the selected tab is scrolled into view in the tab strip', async () => {
  const scrolled: Element[] = [];
  const proto = view().Element.prototype as unknown as Record<string, unknown>;
  const before = proto.scrollIntoView;
  proto.scrollIntoView = function (this: Element) { scrolled.push(this); };
  try {
    await store(() => { openDecision('a'); addDecisionTab('b'); addDecisionTab('c'); });
    await render(tabsWindow());
    scrolled.length = 0;
    await store(() => { activateDecisionTab('c'); });
    assert.ok(scrolled.includes(tabOf('c') as Element), 'the tab of c was scrolled into view');
  } finally {
    proto.scrollIntoView = before;
  }
});

test('FR-DEC-020 AC-4: a tab closed from the tab strip leaves the focus on the tab now shown', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  await store(() => { addDecisionTab('c'); });
  tabOf('a')?.focus();
  await store(() => { closeDecision('a'); });
  assert.deepEqual(openDecisionIds(), ['b', 'c']);
  assert.ok(await eventually(() => document.activeElement === tabOf('b') || openDecisionIds().length !== 1), 'focus on the tab of b');
  assert.ok(document.activeElement === tabOf('b'), 'the focus is on the tab of b, not ' + (document.activeElement?.className ?? 'nothing'));
});

test('FR-DEC-020 AC-3: a request opened from a notice, the list or another tab gets the focus in its panel', async () => {
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a')));
  (document.activeElement as HTMLElement | null)?.blur();
  await store(() => { openDecision('b'); });
  assert.ok(await eventually(() => loaded('b')));
  assert.ok(await eventually(() => panelOf('b')?.contains(document.activeElement) === true || document.activeElement?.classList.contains('window-dialog-surface') === true), 'the focus went to the opened request, not ' + (document.activeElement?.className ?? 'nothing'));
  assert.ok(windowEl()?.contains(document.activeElement) && !panelOf('a')?.contains(document.activeElement));
  addDecisionTab('c');
  await settle();
  const inB = panelOf('b')?.querySelector<HTMLElement>('button');
  inB?.focus();
  await store(() => { openDecision('c'); });
  assert.ok(await eventually(() => loaded('c')));
  assert.ok(await eventually(() => !panelOf('b')?.contains(document.activeElement)), 'the focus left the hidden tab b');
});

test('FR-DEC-020 AC-1: a tab whose last focused control can no longer take the focus gives it to the window', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  const control = panelOf('a')?.querySelector<HTMLButtonElement>('button');
  assert.ok(control);
  control.focus();
  await store(() => { activateDecisionTab('b'); });
  // A browser refuses the focus to a disabled control; jsdom does not, so the refusal is made here.
  control.disabled = true;
  control.focus = () => undefined;
  (document.activeElement as HTMLElement | null)?.blur();
  await store(() => { activateDecisionTab('a'); });
  const focused = document.activeElement;
  assert.ok(focused !== null && focused !== document.body && windowEl()?.contains(focused), 'the focus is in the window, not ' + (focused?.nodeName ?? 'nothing'));
});

test('FR-DEC-020 AC-4: the last tab closed by the decision page saves the window place as its close button does', async () => {
  await store(() => { openDecision('a'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a')));
  const fallback = { x: 37, y: 41, width: 300, height: 300 };
  assert.equal(readDialogGeometry(DECISION_WINDOW_DIALOG_ID, fallback, { width: 1600, height: 1000 }, { width: 1, height: 1 }).x, 37, 'nothing stored yet');
  await store(() => { showDecisionPage('a'); });
  await store(() => { showDecisionPage(null); });
  assert.deepEqual(openDecisionIds(), []);
  const after = readDialogGeometry(DECISION_WINDOW_DIALOG_ID, fallback, { width: 1600, height: 1000 }, { width: 1, height: 1 });
  assert.notDeepEqual(after, fallback, 'the window place was saved');
});

test('FR-DEC-020 AC-4: Escape and Delete on a tab do nothing', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  for (const tab of ['a', 'b']) {
    tabOf(tab)?.focus();
    await key(tabOf(tab), 'Escape');
    await key(tabOf(tab), 'Delete');
  }
  assert.deepEqual(openDecisionIds(), ['a', 'b']);
  assert.equal(activeDecisionId(), 'a');
  assert.ok(windowEl());
});

test('FR-DEC-020 AC-3: a tab chosen with the pointer gives the focus back to where it was in that request; chosen with Enter it stays on the tab', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  const field = panelOf('a')?.querySelector<HTMLElement>('button');
  assert.ok(field);
  field.focus();
  const click = async (element: Element | null | undefined, detail: number) => {
    assert.ok(element);
    if (detail > 0) (element as HTMLElement).focus();
    await act(async () => { element.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true, detail })); });
    await settle();
  };
  await click(tabOf('b'), 1);
  await click(tabOf('a'), 1);
  assert.ok(document.activeElement === field, 'the pointer brought the focus back to ' + field.className + ', not ' + (document.activeElement?.className ?? 'nothing'));
  tabOf('b')?.focus();
  await click(tabOf('b'), 0);
  assert.equal(activeDecisionId(), 'b');
  assert.ok(document.activeElement === tabOf('b'), 'Enter keeps the focus on the tab');
});

// ---- #400 review ----

test('FR-DEC-020 AC-2 AC-4: a tab closing in the background leaves the focus where the user went after the tab strip', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); addDecisionTab('c'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a')));
  tabOf('a')?.focus();
  const outside = document.createElement('button');
  document.body.append(outside);
  try {
    outside.focus();
    await store(() => { closeDecision('c'); });
    assert.ok(document.activeElement === outside, 'the focus stayed outside the window, not on ' + (document.activeElement?.id || document.activeElement?.className || 'nothing'));
  } finally {
    outside.remove();
  }
});

test('FR-DEC-020 AC-4: the shown tab closed from the tab strip puts the focus on the next tab even where that request had a focus of its own', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); addDecisionTab('c'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  await store(() => { activateDecisionTab('b'); });
  panelOf('b')?.querySelector<HTMLElement>('button')?.focus();
  await store(() => { activateDecisionTab('a'); });
  tabOf('a')?.focus();
  await store(() => { closeDecision('a'); });
  assert.equal(activeDecisionId(), 'b');
  assert.ok(document.activeElement === tabOf('b'), 'the focus is on the tab of b, not ' + (document.activeElement?.id || document.activeElement?.className || 'nothing'));
});

test('FR-DEC-020 AC-4: Escape on a tab or in a request while tabs show stops at the window', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a')));
  const reached: string[] = [];
  const listener = (event: Event) => { reached.push((event as KeyboardEvent).key); };
  document.addEventListener('keydown', listener);
  try {
    await key(tabOf('b'), 'Escape');
    await key(panelOf('a'), 'Escape');
  } finally {
    document.removeEventListener('keydown', listener);
  }
  assert.deepEqual(reached, [], 'no other part of the app saw the Escape');
  assert.deepEqual(openDecisionIds(), ['a', 'b']);
});

test('FR-DEC-020 AC-4: a tab whose request can no longer be decided shows Close in the place of Decide, and it closes that tab only', async () => {
  await store(() => { openDecision('a'); addDecisionTab('x'); addDecisionTab('y'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('x') && loaded('y')));
  assert.equal(panelOf('a')?.querySelector('.decision-close-request'), null, 'a pending request closes by its decision only');
  assert.ok(panelOf('a')?.querySelector('.decision-decide'));
  for (const id of ['x', 'y']) {
    const close = panelOf(id)?.querySelector<HTMLElement>('.decision-close-request');
    assert.ok(close, id + ' shows Close');
    assert.equal(close.textContent, en['common.close']);
    assert.equal(panelOf(id)?.querySelector('.decision-decide'), null, id + ' has no Decide');
  }
  await store(() => { activateDecisionTab('x'); });
  await press(panelOf('x')?.querySelector('.decision-close-request'));
  assert.deepEqual(openDecisionIds(), ['a', 'y']);
  assert.ok(windowEl(), 'the window stays for the others');
});

test('FR-DEC-020 AC-4 FR-DEC-007 AC-12: a tab that can no longer be decided and shows the delivery bar has its Close in that bar, with no second bar', async () => {
  await store(() => { openDecision('a'); addDecisionTab('z'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('z') && panelOf('z')?.querySelector('.decision-delivery-bar') !== null));
  const panel = panelOf('z');
  assert.equal(panel?.querySelector('.decision-decide-bar'), null, 'no decide bar under the delivery bar');
  const close = panel?.querySelector<HTMLElement>('.decision-delivery-bar .decision-close-request');
  assert.ok(close, 'Close sits in the delivery bar');
  await store(() => { activateDecisionTab('z'); });
  await press(close);
  assert.deepEqual(openDecisionIds(), ['a']);
});

test('FR-DEC-020 AC-4: the shown tab closed from the tab strip with one tab left gives the focus to that request, not to the page', async () => {
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(tabsWindow());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  tabOf('a')?.focus();
  await store(() => { closeDecision('a'); });
  assert.equal(activeDecisionId(), 'b');
  const focused = document.activeElement;
  assert.ok(focused !== null && focused !== document.body && windowEl()?.contains(focused), 'the focus stays in the window, not on ' + (focused?.tagName ?? 'nothing'));
});
