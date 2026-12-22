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
  readSideDockLegacy,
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
const { createTodoPanelStore } = await import('../../src/components/Todo/todoPanelStore.ts');
const { createDecisionDockStore } = await import('../../src/components/decision/decisionDockModel.ts');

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

// FR-TODO-002 AC-6: a default the older docks stored is not a width the user chose.
const reload = (storage: MemoryStorage) => createSideDockStore(() => storage, () => readSideDockLegacy(storage)).getState();

test('FR-TODO-002 AC-6: with no width chosen, the panel is as wide after a reload as when it was first opened', () => {
  const storage = new MemoryStorage();
  assert.equal(reload(storage).areas.right.width, SIDE_DOCK_DEFAULT_WIDTH, 'first open');
  createTodoPanelStore({ getItem: (key) => storage.getItem(key), setItem: (key, value) => storage.setItem(key, value), removeItem: () => undefined }).setOpen(true);
  assert.equal(JSON.parse(storage.getItem('buildergate.todoPanel') ?? '{}').width, 320, 'opening stored the old default');
  assert.equal(reload(storage).areas.right.width, SIDE_DOCK_DEFAULT_WIDTH, 'after opening the list');
  createDecisionDockStore(() => storage).setOpenIn('window');
  assert.equal(JSON.parse(storage.getItem('buildergate.decision.dock') ?? '{}').width, 440, 'the setting stored the old default');
  assert.equal(reload(storage).areas.right.width, SIDE_DOCK_DEFAULT_WIDTH, 'after a decision setting');
});

test('FR-TODO-002 AC-6: a width chosen before the side dock existed is kept', () => {
  const chosen = (todo: number | null, decision: number | null) => {
    const storage = new MemoryStorage();
    if (todo !== null) storage.setItem('buildergate.todoPanel', JSON.stringify({ width: todo }));
    if (decision !== null) storage.setItem('buildergate.decision.dock', JSON.stringify({ width: decision, collapsed: true }));
    return reload(storage);
  };
  assert.equal(chosen(473, null).areas.right.width, 473);
  assert.equal(chosen(473, 440).areas.right.width, 473, 'a decision default does not hide the to-do choice');
  assert.equal(chosen(320, 512).areas.right.width, 512);
  assert.equal(chosen(320, 440).panels.decision.collapsed, true, 'the old fold is kept beside a default width');
});

test('FR-TODO-002 AC-6: a layout kept with the old default in both areas goes to the default; a chosen width stays', () => {
  const kept = (left: number, right: number) => {
    const { areas } = readSideDockLayout(JSON.stringify({ areas: { left: { width: left }, right: { width: right, collapsed: true } } }));
    return [areas.left.width, areas.right.width, areas.right.collapsed];
  };
  assert.deepEqual(kept(320, 320), [SIDE_DOCK_DEFAULT_WIDTH, SIDE_DOCK_DEFAULT_WIDTH, true]);
  assert.deepEqual(kept(360, 320), [360, 320, true], 'one area at 320 was sized by hand');
  assert.deepEqual(kept(320, 500), [320, 500, true]);
});

test('FR-UIDS-034 AC-5: a store whose storage refuses keeps the layout for this page', () => {
  const refusing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  const store = createSideDockStore(() => refusing, () => ({}));
  store.update((layout) => setSideDockAreaWidth(layout, 'right', 420));
  assert.equal(store.getState().areas.right.width, 420);
});
