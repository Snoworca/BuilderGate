// FR-UIDS-034: the side panel dock areas of the desktop, without React: which panel sits in which area and in what
// order, the split ratios, the tab merge, the folding, the area widths, and what is kept across a reload.
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  SIDE_DOCK_DEFAULT_WIDTH,
  SIDE_DOCK_KEY,
  SIDE_DOCK_MAX_WIDTH,
  SIDE_DOCK_MIN_WIDTH,
  createSideDockStore,
  defaultSideDockLayout,
  moveSideDockPanel,
  readSideDockLayout,
  resizeSideDockSplit,
  revealSideDockPanel,
  setSideDockAreaCollapsed,
  setSideDockAreaWidth,
  setSideDockMerged,
  setSideDockActive,
  setSideDockPanelCollapsed,
  sideDockAreaView,
  sideDockPanelMenu,
  sideDockPanelShown,
  sideDockSideOf,
} = await import('../../src/components/sideDock/sideDockModel.ts');

const BOTH = ['decision', 'todo'];

class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

test('FR-UIDS-034 AC-1: two open panels of one area are stacked by their weights; the area has one width', () => {
  const layout = defaultSideDockLayout();
  assert.equal(sideDockSideOf(layout, 'todo'), 'right');
  assert.equal(sideDockSideOf(layout, 'decision'), 'right');
  const view = sideDockAreaView(layout, 'right', BOTH);
  assert.deepEqual(view.panels.map((panel) => panel.id), ['decision', 'todo']);
  assert.deepEqual(view.panels.map((panel) => panel.grow), [1, 1]);
  assert.equal(view.width, SIDE_DOCK_DEFAULT_WIDTH);
  assert.equal(view.empty, false);
  assert.equal(sideDockAreaView(layout, 'left', BOTH).empty, true, 'an area with no open panel takes no space');
  assert.equal(sideDockAreaView(layout, 'right', []).empty, true);
});

test('FR-UIDS-034 AC-1: dragging the splitter moves weight between the two neighbours, never below the floor', () => {
  let layout = defaultSideDockLayout();
  layout = resizeSideDockSplit(layout, 'decision', 'todo', 0.5);
  assert.deepEqual(sideDockAreaView(layout, 'right', BOTH).panels.map((panel) => panel.grow), [1.5, 0.5]);
  layout = resizeSideDockSplit(layout, 'decision', 'todo', 5);
  const [upper, lower] = sideDockAreaView(layout, 'right', BOTH).panels.map((panel) => panel.grow);
  assert.ok(lower >= 0.2 - 1e-9 && Math.abs(upper + lower - 2) < 1e-9, `kept within the floor and the sum: ${upper} ${lower}`);
});

test('FR-UIDS-034 AC-2: merging makes one tabbed group showing one panel; splitting stacks them again', () => {
  let layout = setSideDockMerged(defaultSideDockLayout(), 'right', true, BOTH);
  let view = sideDockAreaView(layout, 'right', BOTH);
  assert.equal(view.merged, true);
  assert.equal(view.active, 'decision', 'the first open panel shows');
  assert.equal(sideDockPanelShown(layout, 'decision', BOTH), true);
  assert.equal(sideDockPanelShown(layout, 'todo', BOTH), false);
  layout = setSideDockActive(layout, 'right', 'todo');
  assert.equal(sideDockPanelShown(layout, 'todo', BOTH), true);
  assert.equal(sideDockPanelShown(layout, 'decision', BOTH), false);
  view = sideDockAreaView(layout, 'right', ['decision']);
  assert.equal(view.active, 'decision', 'a closed active panel gives way to an open one');
  layout = setSideDockMerged(layout, 'right', false, BOTH);
  assert.equal(sideDockPanelShown(layout, 'decision', BOTH) && sideDockPanelShown(layout, 'todo', BOTH), true);
});

test('FR-UIDS-034 AC-3: up and down reorder within the area; left and right move to the other area', () => {
  let layout = moveSideDockPanel(defaultSideDockLayout(), 'todo', 'up', BOTH);
  assert.deepEqual(sideDockAreaView(layout, 'right', BOTH).panels.map((panel) => panel.id), ['todo', 'decision']);
  layout = moveSideDockPanel(layout, 'todo', 'down', BOTH);
  assert.deepEqual(sideDockAreaView(layout, 'right', BOTH).panels.map((panel) => panel.id), ['decision', 'todo']);
  layout = moveSideDockPanel(layout, 'todo', 'left', BOTH);
  assert.equal(sideDockSideOf(layout, 'todo'), 'left');
  assert.deepEqual(sideDockAreaView(layout, 'left', BOTH).panels.map((panel) => panel.id), ['todo']);
  assert.deepEqual(sideDockAreaView(layout, 'right', BOTH).panels.map((panel) => panel.id), ['decision']);
  assert.equal(moveSideDockPanel(layout, 'todo', 'left', BOTH), layout, 'already there: nothing changes');
});

test('FR-UIDS-034 AC-2 AC-3: the panel menu offers what applies to the panel where it is', () => {
  const layout = defaultSideDockLayout();
  const menu = (id: string, open = BOTH, at = layout) => Object.fromEntries(sideDockPanelMenu(at, id, open).map((entry) => [entry.action, entry.enabled]));
  assert.deepEqual(menu('decision'), { up: false, down: true, merge: true, left: true });
  assert.deepEqual(menu('todo'), { up: true, down: false, merge: true, left: true });
  assert.deepEqual(menu('todo', ['todo']), { up: false, down: false, merge: false, left: true }, 'alone, nothing to merge with');
  assert.deepEqual(menu('todo', BOTH, setSideDockMerged(layout, 'right', true, BOTH)), { up: true, down: false, split: true, left: true });
  assert.deepEqual(menu('todo', BOTH, moveSideDockPanel(layout, 'todo', 'left', BOTH)), { up: false, down: false, merge: false, right: true });
});

test('FR-UIDS-034 AC-4: a folded panel keeps only its header and gives its height to the others; a folded area is a bar', () => {
  let layout = setSideDockPanelCollapsed(defaultSideDockLayout(), 'decision', true);
  const view = sideDockAreaView(layout, 'right', BOTH);
  assert.deepEqual(view.panels.map((panel) => [panel.id, panel.collapsed, panel.grow]), [['decision', true, 0], ['todo', false, 1]]);
  assert.equal(sideDockPanelShown(layout, 'decision', BOTH), false);
  layout = setSideDockAreaCollapsed(layout, 'right', true);
  assert.equal(sideDockAreaView(layout, 'right', BOTH).collapsed, true);
  assert.equal(sideDockPanelShown(layout, 'todo', BOTH), false, 'nothing shows in a folded area');
  layout = revealSideDockPanel(layout, 'decision');
  assert.equal(sideDockAreaView(layout, 'right', BOTH).collapsed, false, 'revealing a panel unfolds its area');
  assert.equal(sideDockPanelShown(layout, 'decision', BOTH), true, 'and the panel');
  const merged = revealSideDockPanel(setSideDockMerged(defaultSideDockLayout(), 'right', true, BOTH), 'todo');
  assert.equal(sideDockAreaView(merged, 'right', BOTH).active, 'todo', 'and selects its tab');
});

test('FR-UIDS-034 AC-5: the width stays within its range', () => {
  assert.equal(setSideDockAreaWidth(defaultSideDockLayout(), 'left', 10).areas.left.width, SIDE_DOCK_MIN_WIDTH);
  assert.equal(setSideDockAreaWidth(defaultSideDockLayout(), 'left', 9000).areas.left.width, SIDE_DOCK_MAX_WIDTH);
  assert.equal(setSideDockAreaWidth(defaultSideDockLayout(), 'right', 512.6).areas.right.width, 513);
});

test('FR-UIDS-034 AC-5: everything is kept and read back; broken or missing values fall back, and the old widths seed the first layout', () => {
  const storage = new MemoryStorage();
  const store = createSideDockStore(() => storage, () => ({ width: 500, collapsedPanels: ['decision'] }));
  assert.equal(store.getState().areas.right.width, 500, 'the old dock width seeds the area');
  assert.equal(store.getState().panels.decision.collapsed, true, 'and the old fold');
  store.update((layout) => moveSideDockPanel(layout, 'todo', 'left', BOTH));
  store.update((layout) => setSideDockAreaWidth(layout, 'left', 300));
  store.update((layout) => setSideDockMerged(layout, 'right', true, BOTH));
  store.update((layout) => resizeSideDockSplit(layout, 'decision', 'todo', 0.25));
  store.update((layout) => setSideDockAreaCollapsed(layout, 'left', true));
  const kept = JSON.parse(storage.getItem(SIDE_DOCK_KEY) ?? 'null');
  assert.ok(kept, 'stored under ' + SIDE_DOCK_KEY);
  const again = createSideDockStore(() => storage, () => ({ width: 999 })).getState();
  assert.deepEqual(again, store.getState(), 'a reload restores area, order, ratios, merge, folding and widths');
  assert.deepEqual(readSideDockLayout('nonsense'), defaultSideDockLayout());
  const partial = readSideDockLayout(JSON.stringify({ areas: { left: { order: ['todo', 'todo', 'ghost'], width: 'x' } } }));
  assert.equal(sideDockSideOf(partial, 'todo'), 'left', 'a panel appears once');
  assert.equal(sideDockSideOf(partial, 'decision'), 'right', 'a panel missing from the stored order goes right');
  assert.equal(partial.areas.left.width, SIDE_DOCK_DEFAULT_WIDTH);
  assert.ok(!partial.areas.left.order.includes('ghost'), 'unknown panels are dropped');
});

test('FR-UIDS-034 AC-5: a store whose storage refuses keeps the layout for this page', () => {
  const refusing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  const store = createSideDockStore(() => refusing, () => ({}));
  store.update((layout) => setSideDockAreaWidth(layout, 'right', 420));
  assert.equal(store.getState().areas.right.width, 420);
});
