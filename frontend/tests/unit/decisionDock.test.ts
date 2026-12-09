// FR-DEC-021: the decision window docked to a right-hand sidebar on a desktop. The pure part: where the decision
// window opens with the new docked surface remembered, the sidebar's folding and width kept for the browser, the
// width kept within its range, the phone falling back to the window, and what the folded bar counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const { DECISION_LAST_SURFACE_KEY, readDecisionLastSurface, rememberDecisionSurface } = await import('../../src/components/decision/decisionSurfaceMemory.ts');
const {
  DECISION_DOCK_KEY,
  DECISION_DOCK_DEFAULT_WIDTH,
  DECISION_DOCK_MAX_WIDTH,
  DECISION_DOCK_MIN_WIDTH,
  clampDecisionDockWidth,
  createDecisionDockStore,
  decisionDockBadge,
  decisionDeskLayout,
  decisionDockOpenPlace,
  decisionDocked,
  readDecisionDockLayout,
} = await import('../../src/components/decision/decisionDockModel.ts');
const { planDecisionArrivals } = await import('../../src/components/decision/decisionAutoOpen.ts');

test.afterEach(() => { localStorage.clear(); });

class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

test('FR-DEC-021 AC-4: docked is a third remembered surface beside page and popout', () => {
  rememberDecisionSurface('docked');
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'docked');
  assert.equal(readDecisionLastSurface(), 'docked');
  rememberDecisionSurface('out');
  assert.equal(readDecisionLastSurface(), 'popout');
  rememberDecisionSurface('page');
  assert.equal(readDecisionLastSurface(), 'page');
});

test('FR-DEC-021 AC-4 AC-5: a remembered dock opens docked on a desktop and as the window on a phone', () => {
  assert.equal(decisionDocked({ remembered: 'docked', mobile: false }), true);
  assert.equal(decisionDocked({ remembered: 'docked', mobile: true }), false, 'a phone falls back to its own presentation');
  assert.equal(decisionDocked({ remembered: 'page', mobile: false }), false);
  assert.equal(decisionDocked({ remembered: 'popout', mobile: false }), false);
  assert.equal(decisionDocked({ remembered: null, mobile: false }), false);
});

test('FR-DEC-021 AC-4: the width stays within its range and a value that is not a number is the default', () => {
  assert.equal(DECISION_DOCK_MIN_WIDTH, 320);
  assert.equal(DECISION_DOCK_MAX_WIDTH, 800);
  assert.ok(DECISION_DOCK_DEFAULT_WIDTH >= DECISION_DOCK_MIN_WIDTH && DECISION_DOCK_DEFAULT_WIDTH <= DECISION_DOCK_MAX_WIDTH);
  assert.equal(clampDecisionDockWidth(100), 320);
  assert.equal(clampDecisionDockWidth(5000), 800);
  assert.equal(clampDecisionDockWidth(512.4), 512);
  assert.equal(clampDecisionDockWidth(Number.NaN), DECISION_DOCK_DEFAULT_WIDTH);
});

test('FR-DEC-021 AC-3 AC-4: the stored layout reads its fold and width; anything broken reads as the default', () => {
  assert.deepEqual(readDecisionDockLayout(null), { collapsed: false, width: DECISION_DOCK_DEFAULT_WIDTH, openIn: 'dock' });
  assert.deepEqual(readDecisionDockLayout('not json'), { collapsed: false, width: DECISION_DOCK_DEFAULT_WIDTH, openIn: 'dock' });
  assert.deepEqual(readDecisionDockLayout('{"collapsed":true,"width":600,"openIn":"window"}'), { collapsed: true, width: 600, openIn: 'window' });
  assert.deepEqual(readDecisionDockLayout('{"collapsed":"yes","width":9000,"openIn":"moon"}'), { collapsed: false, width: 800, openIn: 'dock' });
});

test('FR-DEC-021 AC-1 AC-2 AC-3 AC-4 AC-6: the store docks, folds, sizes and floats, and a new store reads what was kept', () => {
  const storage = new MemoryStorage();
  const store = createDecisionDockStore(() => storage);
  let changes = 0;
  const stop = store.subscribe(() => { changes += 1; });
  assert.deepEqual(store.getState(), { docked: false, collapsed: false, width: DECISION_DOCK_DEFAULT_WIDTH, openIn: 'dock', tabsPlace: 'dock', view: 'list' });
  store.dockRequest();
  assert.equal(storage.getItem(DECISION_LAST_SURFACE_KEY), 'docked');
  assert.equal(store.getState().docked, true);
  assert.equal(store.getState().view, 'request', 'a request window docks showing its request');
  assert.equal(store.getState().tabsPlace, 'dock');
  store.setCollapsed(true);
  store.setWidth(10_000);
  assert.deepEqual({ ...store.getState() }, { docked: true, collapsed: true, width: 800, openIn: 'dock', tabsPlace: 'dock', view: 'request' });
  assert.deepEqual(JSON.parse(storage.getItem(DECISION_DOCK_KEY) ?? 'null'), { collapsed: true, width: 800, openIn: 'dock' });
  const reloaded = createDecisionDockStore(() => storage);
  assert.deepEqual({ docked: reloaded.getState().docked, collapsed: reloaded.getState().collapsed, width: reloaded.getState().width }, { docked: true, collapsed: true, width: 800 }, 'a reload opens the same way');
  store.float();
  assert.equal(storage.getItem(DECISION_LAST_SURFACE_KEY), 'page', 'floating again is the window in the page');
  assert.equal(store.getState().docked, false);
  assert.ok(changes >= 4, 'every change is told');
  stop();
  const snapshot = store.getState();
  assert.ok(store.getState() === snapshot, 'an unchanged state is the same snapshot');
});

test('FR-DEC-021 AC-6 AC-7: docking the list shows the list and puts requests where the setting says; the setting is kept', () => {
  const storage = new MemoryStorage();
  const store = createDecisionDockStore(() => storage);
  store.dockList();
  assert.deepEqual([store.getState().docked, store.getState().view, store.getState().tabsPlace], [true, 'list', 'dock']);
  store.setOpenIn('window');
  assert.equal(JSON.parse(storage.getItem(DECISION_DOCK_KEY) ?? 'null').openIn, 'window');
  assert.equal(createDecisionDockStore(() => storage).getState().openIn, 'window', 'kept for the next page');
  store.float();
  store.dockList();
  assert.equal(store.getState().tabsPlace, 'window', 'requests open in a window while the list is docked');
  store.setView('request');
  assert.equal(store.getState().view, 'request');
  store.setTabsPlace('dock');
  assert.equal(store.getState().tabsPlace, 'dock');
});

test('FR-DEC-021 AC-7: a row menu offers the place the setting does not', () => {
  assert.equal(decisionDockOpenPlace('dock', 'default'), 'dock');
  assert.equal(decisionDockOpenPlace('dock', 'other'), 'window');
  assert.equal(decisionDockOpenPlace('window', 'default'), 'window');
  assert.equal(decisionDockOpenPlace('window', 'other'), 'dock');
});

test('FR-DEC-021 AC-6: while docked the list lives in the dock, and the floating windows only hold what is not docked', () => {
  const base = { docked: true, mobile: false, listOpen: true, openCount: 0, tabsPlace: 'dock' as const };
  assert.deepEqual(decisionDeskLayout(base), { dock: true, listWindow: false, tabsWindow: false });
  assert.deepEqual(decisionDeskLayout({ ...base, listOpen: false, openCount: 2 }), { dock: true, listWindow: false, tabsWindow: false });
  assert.deepEqual(decisionDeskLayout({ ...base, openCount: 2, tabsPlace: 'window' }), { dock: true, listWindow: false, tabsWindow: true });
  assert.deepEqual(decisionDeskLayout({ ...base, docked: false, openCount: 1 }), { dock: false, listWindow: true, tabsWindow: true });
  assert.deepEqual(decisionDeskLayout({ ...base, mobile: true, openCount: 1 }), { dock: false, listWindow: true, tabsWindow: true }, 'AC-5: a phone never docks');
  assert.deepEqual(decisionDeskLayout({ ...base, docked: false, listOpen: false }), { dock: false, listWindow: false, tabsWindow: false });
});

test('FR-DEC-021 AC-6: while docked an arrival opens no window; it is announced and waits in the docked list', () => {
  const arrived = [{ id: 'n', status: 'pending', title: 'New one', requesterAlias: 'agent-n', requesterSessionKey: 'k-n' }];
  const context = { renderedSessionKeys: ['k-n'], tabVisible: true, decisionWindowOpen: false, mobile: false };
  assert.deepEqual(planDecisionArrivals(arrived as never, context).open, ['n'], 'control: undocked it opens');
  const docked = planDecisionArrivals(arrived as never, { ...context, docked: true });
  assert.deepEqual(docked.open, []);
  assert.equal(docked.notice?.id, 'n');
  assert.deepEqual(planDecisionArrivals(arrived as never, { ...context, tabsOpen: true, docked: true }).open, [], 'not as a tab either');
});

test('FR-DEC-021 AC-4: a store whose storage refuses keeps the choice in memory for this page', () => {
  const refusing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => undefined };
  const store = createDecisionDockStore(() => refusing);
  store.dockList();
  store.setWidth(500);
  assert.deepEqual([store.getState().docked, store.getState().width], [true, 500]);
});

test('FR-DEC-021 AC-3 AC-6: the folded bar counts the requests waiting for an answer and those opened in the dock', () => {
  const rows = [{ id: 'a', status: 'pending' }, { id: 'b', status: 'decided' }, { id: 'c', status: 'pending' }];
  assert.deepEqual(decisionDockBadge(['a', 'b'], rows), { open: 2, waiting: 2 });
  assert.deepEqual(decisionDockBadge([], [...rows, { id: 'd', status: 'pending' }]), { open: 0, waiting: 3 }, 'an arrival bumps the waiting count');
  assert.deepEqual(decisionDockBadge([], []), { open: 0, waiting: 0 });
});
