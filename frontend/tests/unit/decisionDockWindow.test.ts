// FR-DEC-021: the decision window docked to a right-hand sidebar on a desktop, rendered under jsdom through
// DecisionTabsWindow and the dock slot the app puts beside the terminal area (test:unit:decision). The same tab views
// move between the floating window and the dock, so what was typed, the scroll and the tabs survive the switch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
const { useDecisionListOpen } = await import('../../src/components/decision/DecisionList.tsx');
const { useResponsive } = await import('../../src/hooks/useResponsive.ts');
// FR-UIDS-034: the docked decisions are the decision panel of the side panel dock.
const { SideDockArea } = await import('../../src/components/sideDock/SideDockArea.tsx');
const { defaultSideDockLayout, setSideDockAreaCollapsed, setSideDockPanelCollapsed, sideDockStore } = await import('../../src/components/sideDock/sideDockModel.ts');
const { DECISION_WINDOW_DIALOG_ID, DECISION_LIST_DIALOG_ID, addDecisionTab, closeAllDecisions, closeDecision, closeDecisionList, openDecision, openDecisionIds, showDecisionList, useOpenDecisions } = await import('../../src/components/decision/decisionWindowStore.ts');
const { DECISION_LAST_SURFACE_KEY } = await import('../../src/components/decision/decisionSurfaceMemory.ts');
const { DECISION_DOCK_KEY, decisionDeskLayout, decisionDockStore, useDecisionDockState } = await import('../../src/components/decision/decisionDockModel.ts');
const { MOBILE_LAYOUT_QUERY } = await import('../../src/utils/layoutMode.ts');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionListSource = import('../../src/components/decision/decisionListModel.ts').DecisionListSource;
type DecisionListClient = import('../../src/components/decision/decisionListModel.ts').DecisionListClient;

const h = React.createElement;
const TITLES: Record<string, string> = { a: 'Alpha choice', b: 'Beta choice', c: 'Gamma choice' };
const STATUSES: Record<string, string> = { b: 'decided' };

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
const answer = async (id: string) => ({ ok: true as const, decision: record(id) });
const anyClient = {
  list: async () => [], get: answer, saveDraft: answer, submit: answer, cancelDelivery: answer,
  delivery: async (id: string) => ({
    ok: true, decision: record(id),
    delivery: { id, state: 'none', targetSessionKey: null, enter: false, reason: null, reasons: [], waitingSince: null, elapsedMs: null, insertNowEmphasised: false, failure: null, deliveredAt: null, text: 'preview', actions: [] },
  }),
  deliveryAction: async () => ({ ok: false, code: 'x', message: 'x' }),
  targets: async () => [],
  correctionPreview: async () => ({ ok: true, previewText: '' }),
  exportHtml: async () => ({ ok: false, code: 'x', message: 'x' }),
  importResult: async () => ({ ok: false, code: 'x', message: 'x' }),
  fillImport: answer, discardImport: answer,
} as unknown as DecisionClient;
const listClient: DecisionListClient = { listAll: async () => [], dismiss: async () => ({ ok: false, code: 'x', message: 'x' }) } as unknown as DecisionListClient;
const rowOf = (id: string) => ({ id, status: STATUSES[id] ?? 'pending', title: TITLES[id] ?? id, requesterAlias: 'agent-' + id, requesterSessionKey: 'k-' + id, createdAt: '2026-12-09T03:00:00.000Z', itemCount: 1 }) as unknown as DecisionListSource;
const rows = ['a', 'b', 'c'].map((id) => ({ id, status: STATUSES[id] ?? 'pending', title: TITLES[id], requesterAlias: 'agent-' + id, requesterSessionKey: 'k-' + id })) as unknown as DecisionListSource[];

Object.defineProperty(view(), 'innerWidth', { configurable: true, value: 1600 });
Object.defineProperty(view(), 'innerHeight', { configurable: true, value: 1000 });

const desktopMatchMedia = view().matchMedia;
function usePhoneLayout(on: boolean) {
  const phone = (query: string) => ({
    matches: on && query === MOBILE_LAYOUT_QUERY, media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
  });
  (view() as unknown as Record<string, unknown>).matchMedia = on ? phone : desktopMatchMedia;
  (globalThis as unknown as Record<string, unknown>).matchMedia = on ? phone : desktopMatchMedia;
}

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
  return Object.assign(cleanup, { rerender: async (next: React.ReactElement) => { await act(async () => { root.render(next); }); await settle(); } });
}
test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  await act(async () => { closeAllDecisions(); closeDecisionList(); decisionDockStore.setView('list'); decisionDockStore.setTabsPlace(null); sideDockStore.update(() => defaultSideDockLayout()); });
  view().localStorage.clear();
  usePhoneLayout(false);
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
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true, detail: 1 })); });
  await settle();
}
async function key(element: Element | null | undefined, name: string) {
  assert.ok(element, 'the element to type on is on screen');
  await act(async () => { element.dispatchEvent(new (view().KeyboardEvent)('keydown', { key: name, bubbles: true, cancelable: true })); });
  await settle();
}
async function store(change: () => void) {
  await act(async () => { change(); });
  await settle();
}
async function pointer(element: Element, type: string, clientX: number) {
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)(type, { bubbles: true, cancelable: true, clientX, button: 0 })); });
}

/** The app: the right side panel area beside the terminal area, and the decision list and requests drawn as App draws them. */
function Desk({ feed }: { feed: readonly DecisionListSource[] }) {
  const ids = useOpenDecisions();
  const listOpen = useDecisionListOpen();
  const dockState = useDecisionDockState();
  const { isMobile } = useResponsive();
  const layout = decisionDeskLayout({ docked: dockState.docked, mobile: isMobile, listOpen, openCount: ids.length, tabsPlace: dockState.tabsPlace });
  return h(React.Fragment, null,
    h('div', { className: 'main' }, h('main', { className: 'content' }), h(SideDockArea, { side: 'right' })),
    layout.listWindow ? h(DecisionListWindow, { surface: 'window', rows: feed, workspaceId: null, client: listClient, onClose: closeDecisionList }) : null,
    layout.dock || layout.tabsWindow ? h(DecisionTabsWindow, { rows: feed, client: anyClient, list: { workspaceId: null, client: listClient } }) : null);
}
const app = (feed: readonly DecisionListSource[] = rows) => h(Desk, { feed });
const windowEl = () => (document.querySelector('[aria-labelledby="' + DECISION_WINDOW_DIALOG_ID + '-title"]')?.closest('.window-dialog') ?? null) as HTMLElement | null;
const dock = () => document.querySelector<HTMLElement>('.side-dock .decision-dock');
/** The decision panel of the side panel dock: its header, with the dock's buttons, and the dock. */
const dockPanel = () => document.querySelector<HTMLElement>('[data-side-dock-panel="decision"]');
const area = () => document.querySelector<HTMLElement>('.side-dock-right');
/** The docked decisions are not on screen: the panel or its area is folded. */
const folded = () => area()?.classList.contains('side-dock-collapsed') === true || dockPanel()?.querySelector<HTMLElement>('.side-dock-panel-body')?.hidden === true;
const tabs = (root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>('[role="tab"]')];
const panelOf = (id: string) => document.getElementById('decision-tabpanel-' + id);
const loaded = (id: string) => (panelOf(id)?.textContent ?? '').includes('Item of ' + id);
const button = (root: ParentNode | null | undefined, label: string) => root?.querySelector<HTMLElement>('button[aria-label="' + label + '"]') ?? null;

const listWindowEl = () => (document.querySelector('[aria-labelledby="' + DECISION_LIST_DIALOG_ID + '-title"]')?.closest('.window-dialog') ?? null) as HTMLElement | null;
const dockList = () => dock()?.querySelector<HTMLElement>('.decision-dock-list') ?? null;
const listRow = (root: ParentNode | null | undefined, id: string) => root?.querySelector<HTMLElement>('[data-decision-row="' + id + '"]') ?? null;

test('FR-DEC-021 AC-1: Dock to sidebar closes the window and shows the same tabs, views and typed text in the dock beside the terminal area', async () => {
  await store(() => { openDecision('a'); addDecisionTab('c'); });
  await render(app());
  assert.ok(await eventually(() => loaded('a') && loaded('c')));
  const panel = panelOf('a');
  const note = panel?.querySelector<HTMLTextAreaElement>('textarea.decision-item-note');
  assert.ok(note, 'the note field of the item');
  await act(async () => {
    Object.getOwnPropertyDescriptor(view().HTMLTextAreaElement.prototype, 'value')?.set?.call(note, 'kept while moving');
    note.dispatchEvent(new (view().Event)('input', { bubbles: true }));
  });
  const local = [...(panel?.querySelectorAll<HTMLInputElement>('input') ?? [])].find((input) => input.closest('label')?.textContent?.includes('Local storage'));
  assert.ok(local, 'the Local storage option');
  await press(local);
  assert.equal(local.checked, true);
  const scroller = panel?.querySelector<HTMLElement>('.decision-view');
  assert.ok(scroller);
  scroller.scrollTop = 90;
  assert.equal(dock(), null, 'nothing is docked yet');
  assert.ok(button(windowEl(), en['decision.dock.attach']), 'the request window offers the dock');
  await press(button(windowEl(), en['decision.dock.attach']));
  assert.equal(windowEl(), null, 'the floating window closed');
  assert.ok(dock(), 'the dock is drawn in the slot beside the terminal area');
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'docked');
  assert.deepEqual(tabs(dock()!).map((tab) => tab.getAttribute('aria-selected')), ['true', 'false'], 'the same tabs, the same selection');
  assert.ok(panelOf('a') === panel, 'the view was moved, not drawn again');
  assert.ok(dock()!.contains(panel), 'the view is in the dock');
  assert.equal(note.value, 'kept while moving', 'the typed text stayed');
  assert.equal(local.checked, true, 'the chosen answer stayed');
  assert.equal(scroller.scrollTop, 90, 'the scroll stayed');
  assert.deepEqual(openDecisionIds(), ['a', 'c']);
  assert.ok(area()!.style.width.endsWith('px'), 'FR-UIDS-034 AC-1: the dock takes the width of its side panel area, so the terminal area shrinks by it');
  assert.ok(dock()!.contains(document.activeElement), 'the focus followed the request into the dock');
  assert.ok(button(dockPanel(), en['decision.dock.back']), 'AC-6: the request window docks into the dock with its list one click away');
});

test('FR-DEC-021 AC-2: Float as window brings the same tabs back to the floating window', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { decisionDockStore.setView('request'); openDecision('a'); addDecisionTab('c'); });
  await render(app());
  assert.ok(await eventually(() => loaded('a') && loaded('c')));
  assert.equal(windowEl(), null, 'a remembered dock opens docked');
  const panel = panelOf('c');
  await press(button(dockPanel(), en['decision.dock.float']));
  assert.equal(dock(), null);
  assert.ok(windowEl(), 'the floating window is back');
  assert.ok(panelOf('c') === panel && windowEl()!.contains(panel), 'the same view moved into the window');
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'page');
  assert.equal(listWindowEl(), null, 'the dock showed a request, so no list window opens');
  assert.ok(button(windowEl(), en['decision.dock.attach']), 'the window can be docked again');
});

test('FR-DEC-021 AC-3 FR-UIDS-034 AC-4: folding the side panel area leaves a bar that counts the waiting requests; the bar expands it', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(app());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  const panel = panelOf('a');
  await press(button(dockPanel(), en['sideDock.collapseArea']));
  assert.ok(folded(), 'folded');
  const bar = document.querySelector<HTMLElement>('[data-side-dock-bar="decision"]');
  assert.ok(bar, 'a narrow bar with the decision panel on it');
  assert.equal(bar.getAttribute('aria-expanded'), 'false');
  assert.equal(bar.querySelector('.side-dock-count')?.textContent, '2', 'two requests wait for an answer (a and c)');
  assert.ok(panelOf('a') === panel, 'folding keeps the views');
  assert.equal(JSON.parse(localStorage.getItem('buildergate.sideDock') ?? '{}').areas.right.collapsed, true, 'kept');
  await press(bar);
  assert.equal(folded(), false, 'expanded');
});

test('FR-DEC-021 AC-3 AC-4 FR-UIDS-034 AC-4: an arrival keeps the kept fold; a request the user opens unfolds the dock', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { sideDockStore.update((layout) => setSideDockPanelCollapsed(layout, 'decision', true)); });
  // An arriving request opens the dock as it was kept, folded, without taking the user's attention.
  await store(() => { addDecisionTab('a'); });
  await render(app());
  assert.ok(folded(), 'a reload keeps it folded');
  await store(() => { openDecision('c'); });
  assert.equal(folded(), false);
});

test('FR-DEC-021 AC-4 FR-UIDS-034 AC-1 AC-5: dragging the inner edge sizes the dock within 240 to 800 px, and the next request opens docked at that width', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { openDecision('a'); });
  const cleanup = await render(app());
  const edge = area()!.querySelector<HTMLElement>('.side-dock-resize');
  assert.ok(edge, 'a resize edge');
  assert.equal(edge.getAttribute('aria-label'), en['sideDock.resize']);
  const start = parseInt(area()!.style.width, 10);
  await pointer(edge, 'pointerdown', 1000);
  await pointer(edge, 'pointermove', 900);
  await pointer(edge, 'pointerup', 900);
  await settle();
  assert.equal(parseInt(area()!.style.width, 10), start + 100, 'dragging left widens it');
  await pointer(edge, 'pointerdown', 1000);
  await pointer(edge, 'pointermove', -5000);
  await pointer(edge, 'pointerup', -5000);
  await settle();
  assert.equal(area()!.style.width, '800px', 'no wider than 800');
  await pointer(edge, 'pointerdown', 0);
  await pointer(edge, 'pointermove', 5000);
  await pointer(edge, 'pointerup', 5000);
  await settle();
  assert.equal(area()!.style.width, '240px', 'no narrower than 240');
  await cleanup();
  await store(() => { closeAllDecisions(); openDecision('c'); });
  await render(app());
  assert.ok(dock(), 'the next request opens docked');
  assert.equal(area()!.style.width, '240px', 'at the remembered width');
});

test('FR-DEC-021 AC-1: in the dock Escape closes nothing while tabs show, and a single request closes with Escape as before', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { openDecision('a'); addDecisionTab('c'); });
  await render(app());
  assert.ok(await eventually(() => loaded('a') && loaded('c')));
  await key(panelOf('a'), 'Escape');
  assert.deepEqual(openDecisionIds(), ['a', 'c'], 'a tab closes only once its decision is made');
  await store(() => { closeDecision('c'); });
  await key(panelOf('a'), 'Escape');
  assert.deepEqual(openDecisionIds(), []);
  assert.ok(dock(), 'AC-6: the dock stays with its list');
  assert.ok(dockList() !== null && !dockList()!.hidden, 'and shows the list again');
});

test('FR-DEC-021 AC-5: on a phone a remembered dock opens as before, with no dock button', async () => {
  usePhoneLayout(true);
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { openDecision('a'); });
  await render(app());
  assert.equal(dock(), null, 'no dock on a phone');
  assert.ok(windowEl(), 'the decision window opens as before');
  assert.equal(button(windowEl(), en['decision.dock.attach']), null, 'no dock button');
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'docked', 'the desktop choice is kept');
});

test('FR-DEC-021 AC-1 AC-2 AC-3 AC-6 AC-7: the dock strings are in both catalogs', () => {
  for (const name of ['decision.dock.attach', 'decision.dock.float', 'decision.dock.label', 'decision.dock.back', 'decision.list.row.openInWindow', 'decision.list.row.openInSidebar', 'settings.decision.display', 'settings.decision.displayDocked', 'settings.decision.displayWindow', 'settings.decision.openIn', 'settings.decision.openInDock', 'settings.decision.openInWindow']) {
    assert.ok(en[name], 'en ' + name);
    assert.ok(ko[name], 'ko ' + name);
  }
  assert.equal(ko['decision.dock.attach'], '사이드바에 붙이기');
  assert.equal(ko['decision.dock.float'], '창으로 띄우기');
});

test('FR-DEC-021 AC-6: the list window docks the list itself, and a request chosen there opens in the dock with Back to list', async () => {
  await store(() => { showDecisionList(); });
  await render(app());
  assert.ok(listWindowEl(), 'the list window is open');
  await press(button(listWindowEl(), en['decision.dock.attach']));
  assert.equal(listWindowEl(), null, 'the floating list closed');
  assert.ok(dock(), 'the list is docked');
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'docked');
  assert.ok(listRow(dockList(), 'a') && listRow(dockList(), 'c'), 'the docked list shows the requests');
  await press(listRow(dockList(), 'a')?.querySelector('.decision-list-open'));
  assert.deepEqual(openDecisionIds(), ['a']);
  assert.equal(windowEl(), null, 'no floating window');
  assert.ok(await eventually(() => loaded('a')));
  assert.ok(dock()!.contains(panelOf('a')), 'the request opened inside the dock');
  assert.equal(dockList()?.hidden, true, 'the list makes way for it');
  const panel = panelOf('a');
  await press(button(dockPanel(), en['decision.dock.back']));
  assert.equal(dockList()?.hidden, false, 'Back to list shows the list');
  assert.ok(panelOf('a') === panel, 'the request stays open behind it');
  await press(listRow(dockList(), 'a')?.querySelector('.decision-list-open'));
  assert.equal(dockList()?.hidden, true, 'one click brings it back');
});

test('FR-DEC-021 AC-6: while docked an arriving request shows in the docked list and the folded bar, with no window', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  const view = await render(app([rowOf('a')]));
  assert.ok(dock(), 'a remembered dock shows its list with nothing open');
  await press(button(dockPanel(), en['sideDock.collapseArea']));
  const count = () => document.querySelector('[data-side-dock-bar="decision"] .side-dock-count')?.textContent;
  assert.equal(count(), '1');
  await view.rerender(app([rowOf('a'), rowOf('c')]));
  assert.equal(count(), '2', 'the arrival bumps the folded bar');
  assert.equal(windowEl(), null);
  await press(document.querySelector('[data-side-dock-bar="decision"]'));
  assert.ok(listRow(dockList(), 'c'), 'and waits in the docked list');
});

test('FR-DEC-021 AC-6: a request opened from elsewhere (the arrival notice) while docked opens in the dock and unfolds it', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { sideDockStore.update((layout) => setSideDockAreaCollapsed(layout, 'right', true)); });
  await render(app());
  assert.ok(folded());
  await store(() => { openDecision('c'); });
  assert.equal(folded(), false, 'unfolded');
  assert.ok(await eventually(() => loaded('c')));
  assert.ok(dock()!.contains(panelOf('c')));
  assert.equal(windowEl(), null);
});

test('FR-DEC-021 AC-6: floating a dock that shows the list opens the list window and remembers page', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await render(app());
  await press(button(dockPanel(), en['decision.dock.float']));
  assert.equal(dock(), null);
  assert.ok(listWindowEl(), 'the list is a window again');
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'page');
});

test('FR-DEC-021 AC-7: with Open in a window set, a request from the docked list opens in the floating window; its menu offers the sidebar', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  localStorage.setItem(DECISION_DOCK_KEY, JSON.stringify({ collapsed: false, width: 400, openIn: 'window' }));
  await render(app());
  await store(() => { decisionDockStore.dockList(); });
  await press(listRow(dockList(), 'a')?.querySelector('.decision-list-open'));
  assert.ok(windowEl(), 'the request opened in the floating decision window');
  assert.ok(await eventually(() => loaded('a')));
  assert.ok(windowEl()!.contains(panelOf('a')));
  assert.ok(dockList() !== null && !dockList()!.hidden, 'the docked list stays');
  await press(listRow(dockList(), 'c')?.querySelector('.decision-list-menu-button'));
  const item = [...(listRow(dockList(), 'c')?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].find((node) => node.textContent === en['decision.list.row.openInSidebar']);
  assert.ok(item, 'the menu offers the other place');
  const panel = panelOf('a');
  await press(item);
  assert.equal(windowEl(), null, 'the requests moved into the dock');
  assert.ok(await eventually(() => loaded('c')));
  assert.ok(dock()!.contains(panelOf('c')) && panelOf('a') === panel && dock()!.contains(panel), 'with the earlier request, not drawn again');
});

test('FR-DEC-021 AC-7: with the default Inside the sidebar, the row menu offers Open in a window', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await render(app());
  await press(listRow(dockList(), 'a')?.querySelector('.decision-list-menu-button'));
  const item = [...(listRow(dockList(), 'a')?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].find((node) => node.textContent === en['decision.list.row.openInWindow']);
  assert.ok(item);
  await press(item);
  assert.ok(windowEl(), 'opened in the floating window');
  assert.ok(dockList() !== null && !dockList()!.hidden);
});

test('FR-DEC-021 AC-1 AC-6: the floating request window docks back into the dock it came out of', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  localStorage.setItem(DECISION_DOCK_KEY, JSON.stringify({ collapsed: false, width: 400, openIn: 'window' }));
  await render(app());
  await press(listRow(dockList(), 'a')?.querySelector('.decision-list-open'));
  assert.ok(windowEl());
  await press(button(windowEl(), en['decision.dock.attach']));
  assert.equal(windowEl(), null);
  assert.ok(await eventually(() => loaded('a')));
  assert.ok(dock()!.contains(panelOf('a')) && dockList()?.hidden === true, 'shown in the dock');
});

test('FR-DEC-021 AC-5 AC-6 AC-7: on a phone stored docked and inside-the-sidebar values change nothing: the list and its requests open as windows, with no dock and no new control', async () => {
  usePhoneLayout(true);
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  localStorage.setItem(DECISION_DOCK_KEY, JSON.stringify({ openIn: 'dock' }));
  await store(() => { showDecisionList(); });
  await render(app());
  assert.equal(dock(), null, 'no dock');
  assert.equal(document.querySelector('.side-dock'), null, 'FR-UIDS-034 AC-5: no side panel area on a phone');
  assert.ok(listWindowEl(), 'the list opens as before');
  assert.equal(button(listWindowEl(), en['decision.dock.attach']), null, 'no dock button on the list');
  await press(listRow(listWindowEl(), 'a')?.querySelector('.decision-list-menu-button'));
  const items = [...(listRow(listWindowEl(), 'a')?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].map((node) => node.textContent);
  assert.ok(!items.includes(en['decision.list.row.openInWindow']) && !items.includes(en['decision.list.row.openInSidebar']), 'the row menu is as before');
  await press(listRow(listWindowEl(), 'a')?.querySelector('.decision-list-open'));
  assert.deepEqual(openDecisionIds(), ['a']);
  assert.ok(windowEl(), 'the request opens in its window as before');
  assert.equal(button(windowEl(), en['decision.dock.attach']), null, 'with no dock button');
});
