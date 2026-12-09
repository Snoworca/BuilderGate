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
  decisionDocked,
  readDecisionDockLayout,
} = await import('../../src/components/decision/decisionDockModel.ts');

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
  assert.deepEqual(readDecisionDockLayout(null), { collapsed: false, width: DECISION_DOCK_DEFAULT_WIDTH });
  assert.deepEqual(readDecisionDockLayout('not json'), { collapsed: false, width: DECISION_DOCK_DEFAULT_WIDTH });
  assert.deepEqual(readDecisionDockLayout('{"collapsed":true,"width":600}'), { collapsed: true, width: 600 });
  assert.deepEqual(readDecisionDockLayout('{"collapsed":"yes","width":9000}'), { collapsed: false, width: 800 });
});

test('FR-DEC-021 AC-1 AC-2 AC-3 AC-4: the store docks, folds, sizes and floats, and a new store reads what was kept', () => {
  const storage = new MemoryStorage();
  const store = createDecisionDockStore(() => storage);
  let changes = 0;
  const stop = store.subscribe(() => { changes += 1; });
  assert.deepEqual(store.getState(), { docked: false, collapsed: false, width: DECISION_DOCK_DEFAULT_WIDTH });
  store.dock();
  assert.equal(storage.getItem(DECISION_LAST_SURFACE_KEY), 'docked');
  assert.equal(store.getState().docked, true);
  store.setCollapsed(true);
  store.setWidth(10_000);
  assert.deepEqual(store.getState(), { docked: true, collapsed: true, width: 800 });
  assert.deepEqual(JSON.parse(storage.getItem(DECISION_DOCK_KEY) ?? 'null'), { collapsed: true, width: 800 });
  const reloaded = createDecisionDockStore(() => storage);
  assert.deepEqual(reloaded.getState(), { docked: true, collapsed: true, width: 800 }, 'a reload opens the same way');
  store.float();
  assert.equal(storage.getItem(DECISION_LAST_SURFACE_KEY), 'page', 'floating again is the window in the page');
  assert.equal(store.getState().docked, false);
  assert.ok(changes >= 4, 'every change is told');
  stop();
  const snapshot = store.getState();
  assert.ok(store.getState() === snapshot, 'an unchanged state is the same snapshot');
});

test('FR-DEC-021 AC-4: a store whose storage refuses keeps the choice in memory for this page', () => {
  const refusing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => undefined };
  const store = createDecisionDockStore(() => refusing);
  store.dock();
  store.setWidth(500);
  assert.deepEqual(store.getState(), { docked: true, collapsed: false, width: 500 });
});

test('FR-DEC-021 AC-3: the folded bar counts the open requests and those still waiting for an answer', () => {
  const rows = [{ id: 'a', status: 'pending' }, { id: 'b', status: 'decided' }, { id: 'c', status: 'pending' }];
  assert.deepEqual(decisionDockBadge(['a', 'b'], rows), { count: 2, waiting: 1 });
  assert.deepEqual(decisionDockBadge(['a', 'b', 'c', 'missing'], rows), { count: 4, waiting: 2 });
  assert.deepEqual(decisionDockBadge([], rows), { count: 0, waiting: 0 });
});
