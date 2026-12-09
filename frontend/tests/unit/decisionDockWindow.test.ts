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
const { DecisionTabsWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
const { DecisionDockSlot } = await import('../../src/components/decision/DecisionDockSlot.tsx');
const { DECISION_WINDOW_DIALOG_ID, addDecisionTab, closeAllDecisions, closeDecision, openDecision, openDecisionIds } = await import('../../src/components/decision/decisionWindowStore.ts');
const { DECISION_LAST_SURFACE_KEY } = await import('../../src/components/decision/decisionSurfaceMemory.ts');
const { DECISION_DOCK_KEY } = await import('../../src/components/decision/decisionDockModel.ts');
const { MOBILE_LAYOUT_QUERY } = await import('../../src/utils/layoutMode.ts');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionListSource = import('../../src/components/decision/decisionListModel.ts').DecisionListSource;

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
  return cleanup;
}
test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  await act(async () => { closeAllDecisions(); });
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

/** The app: the dock slot beside the terminal area, and the decision window drawn wherever the user put it. */
const app = () => h(React.Fragment, null, h('div', { className: 'main' }, h('main', { className: 'content' }), h(DecisionDockSlot)), h(DecisionTabsWindow, { rows, client: anyClient }));
const windowEl = () => (document.querySelector('[aria-labelledby="' + DECISION_WINDOW_DIALOG_ID + '-title"]')?.closest('.window-dialog') ?? null) as HTMLElement | null;
const dock = () => document.querySelector<HTMLElement>('.decision-dock-slot .decision-dock');
const tabs = (root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>('[role="tab"]')];
const panelOf = (id: string) => document.getElementById('decision-tabpanel-' + id);
const loaded = (id: string) => (panelOf(id)?.textContent ?? '').includes('Item of ' + id);
const button = (root: ParentNode | null | undefined, label: string) => root?.querySelector<HTMLElement>('button[aria-label="' + label + '"]') ?? null;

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
  assert.ok(dock()!.style.width.endsWith('px'), 'the dock takes its width from the row, so the terminal area shrinks by it');
  assert.ok(dock()!.contains(document.activeElement), 'the focus followed the request into the dock');
});

test('FR-DEC-021 AC-2: Float as window brings the same tabs back to the floating window', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { openDecision('a'); addDecisionTab('c'); });
  await render(app());
  assert.ok(await eventually(() => loaded('a') && loaded('c')));
  assert.equal(windowEl(), null, 'a remembered dock opens docked');
  const panel = panelOf('c');
  await press(button(dock(), en['decision.dock.float']));
  assert.equal(dock(), null);
  assert.ok(windowEl(), 'the floating window is back');
  assert.ok(panelOf('c') === panel && windowEl()!.contains(panel), 'the same view moved into the window');
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'page');
  assert.ok(button(windowEl(), en['decision.dock.attach']), 'the window can be docked again');
});

test('FR-DEC-021 AC-3: the collapse button folds the dock to a bar that counts the requests and those waiting; the bar expands it', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { openDecision('a'); addDecisionTab('b'); });
  await render(app());
  assert.ok(await eventually(() => loaded('a') && loaded('b')));
  const panel = panelOf('a');
  await press(button(dock(), en['decision.dock.collapse']));
  assert.ok(dock()?.classList.contains('decision-dock-collapsed'), 'folded');
  const bar = dock()!.querySelector<HTMLElement>('.decision-dock-bar');
  assert.ok(bar, 'a narrow bar');
  assert.equal(bar.getAttribute('aria-expanded'), 'false');
  assert.match(bar.textContent ?? '', /2/, 'two open requests');
  assert.match(dock()!.querySelector('.decision-dock-waiting')?.textContent ?? '', /1/, 'one still waiting for an answer');
  assert.ok(panelOf('a') === panel, 'folding keeps the views');
  assert.equal(JSON.parse(localStorage.getItem(DECISION_DOCK_KEY) ?? '{}').collapsed, true);
  await store(() => { addDecisionTab('c'); });
  assert.match(dock()!.querySelector('.decision-dock-bar')?.textContent ?? '', /3/, 'an arrival counts while folded');
  await press(dock()!.querySelector('.decision-dock-bar'));
  assert.equal(dock()?.classList.contains('decision-dock-collapsed'), false, 'expanded');
  assert.equal(JSON.parse(localStorage.getItem(DECISION_DOCK_KEY) ?? '{}').collapsed, false);
});

test('FR-DEC-021 AC-3 AC-4: an arrival keeps the kept fold; a request the user opens unfolds the dock', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  localStorage.setItem(DECISION_DOCK_KEY, JSON.stringify({ collapsed: true, width: 400 }));
  // An arriving request opens the dock as it was kept, folded, without taking the user's attention.
  await store(() => { addDecisionTab('a'); });
  await render(app());
  assert.ok(dock()?.classList.contains('decision-dock-collapsed'), 'a reload keeps it folded');
  await store(() => { openDecision('c'); });
  assert.equal(dock()?.classList.contains('decision-dock-collapsed'), false);
});

test('FR-DEC-021 AC-4: dragging the left edge sizes the dock within 320 to 800 px and a reload opens it docked at that width and fold', async () => {
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'docked');
  await store(() => { openDecision('a'); });
  const cleanup = await render(app());
  const edge = dock()!.querySelector<HTMLElement>('[role="separator"]');
  assert.ok(edge, 'a resize edge');
  assert.equal(edge.getAttribute('aria-label'), en['decision.dock.resize']);
  const start = parseInt(dock()!.style.width, 10);
  await pointer(edge, 'pointerdown', 1000);
  await pointer(edge, 'pointermove', 900);
  await pointer(edge, 'pointerup', 900);
  await settle();
  assert.equal(parseInt(dock()!.style.width, 10), start + 100, 'dragging left widens it');
  await pointer(edge, 'pointerdown', 1000);
  await pointer(edge, 'pointermove', -5000);
  await pointer(edge, 'pointerup', -5000);
  await settle();
  assert.equal(dock()!.style.width, '800px', 'no wider than 800');
  await pointer(edge, 'pointerdown', 0);
  await pointer(edge, 'pointermove', 5000);
  await pointer(edge, 'pointerup', 5000);
  await settle();
  assert.equal(dock()!.style.width, '320px', 'no narrower than 320');
  await cleanup();
  await store(() => { closeAllDecisions(); openDecision('c'); });
  await render(app());
  assert.ok(dock(), 'the next request opens docked');
  assert.equal(dock()!.style.width, '320px', 'at the remembered width');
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
  assert.equal(dock(), null, 'the dock goes with its last request');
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

test('FR-DEC-021 AC-1 AC-2 AC-3: the dock strings are in both catalogs', () => {
  for (const name of ['decision.dock.attach', 'decision.dock.float', 'decision.dock.collapse', 'decision.dock.resize', 'decision.dock.label', 'decision.dock.expand', 'decision.dock.waiting']) {
    assert.ok(en[name], 'en ' + name);
    assert.ok(ko[name], 'ko ' + name);
  }
  assert.equal(ko['decision.dock.attach'], '사이드바에 붙이기');
  assert.equal(ko['decision.dock.float'], '창으로 띄우기');
});
