// FR-UIDS-034: the side panel dock areas of the desktop. A left area between the workspace sidebar and the terminal
// area and a right area beside the terminal area hold the side panels (the to-do list, the decision requests). In
// an area the open panels stack top to bottom by their weights or merge into one tabbed group; a panel or the whole
// area folds. The layout is kept for the whole browser; every storage access may throw, and the page then keeps the
// layout in memory. Nothing here applies to a phone, which keeps its own presentation of each panel.
import { useSyncExternalStore } from 'react';

export type SideDockSide = 'left' | 'right';
export type SideDockMove = 'up' | 'down' | 'left' | 'right';
export type SideDockMenuAction = 'up' | 'down' | 'merge' | 'split' | 'left' | 'right';

/** The panels the dock knows, in their first order in the right area. */
export const SIDE_DOCK_PANEL_IDS: readonly string[] = ['decision', 'todo', 'session-board'];
export const SIDE_DOCK_KEY = 'buildergate.sideDock';
export const SIDE_DOCK_MIN_WIDTH = 240;
export const SIDE_DOCK_MAX_WIDTH = 800;
export const SIDE_DOCK_DEFAULT_WIDTH = 360;
/**
 * The first widths of the separate docks of before. Those docks store their width along with any other setting, so a
 * stored width equal to its first one is not a choice of the user.
 */
const LEGACY_DEFAULT_WIDTH = { decision: 440, todo: 320 } as const;
/** The least weight a panel keeps when a splitter is dragged against it. */
export const SIDE_DOCK_MIN_WEIGHT = 0.2;

export interface SideDockAreaLayout {
  readonly width: number;
  readonly collapsed: boolean;
  readonly merged: boolean;
  /** The selected tab of a merged area. */
  readonly active: string | null;
  /** The panels that live in this area, top first, open or not. */
  readonly order: readonly string[];
}

export interface SideDockPanelLayout {
  readonly collapsed: boolean;
  readonly weight: number;
}

export interface SideDockLayout {
  readonly areas: Readonly<Record<SideDockSide, SideDockAreaLayout>>;
  readonly panels: Readonly<Record<string, SideDockPanelLayout>>;
}

/** What the separate docks of before kept, read once to seed the first layout. */
export interface SideDockLegacy {
  width?: number | null;
  collapsedPanels?: readonly string[];
}

const SIDES: readonly SideDockSide[] = ['left', 'right'];
const otherSide = (side: SideDockSide): SideDockSide => (side === 'left' ? 'right' : 'left');

// @req FR-UIDS-034 AC-5
export function clampSideDockWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDE_DOCK_DEFAULT_WIDTH;
  return Math.round(Math.min(SIDE_DOCK_MAX_WIDTH, Math.max(SIDE_DOCK_MIN_WIDTH, width)));
}

const area = (order: readonly string[], width = SIDE_DOCK_DEFAULT_WIDTH): SideDockAreaLayout => ({ width, collapsed: false, merged: false, active: null, order });

// @req FR-UIDS-034 AC-1 AC-5
/** Every panel in the right area, stacked evenly; the old dock width and folds, when there were any. */
export function defaultSideDockLayout(legacy: SideDockLegacy = {}): SideDockLayout {
  const width = typeof legacy.width === 'number' ? clampSideDockWidth(legacy.width) : SIDE_DOCK_DEFAULT_WIDTH;
  const panels: Record<string, SideDockPanelLayout> = {};
  for (const id of SIDE_DOCK_PANEL_IDS) panels[id] = { collapsed: legacy.collapsedPanels?.includes(id) === true, weight: 1 };
  return { areas: { left: area([], width), right: area(SIDE_DOCK_PANEL_IDS, width) }, panels };
}

// @req FR-UIDS-034 AC-5
/** The kept layout; anything missing or broken falls back, every known panel appears in exactly one area. */
export function readSideDockLayout(raw: string | null, legacy: SideDockLegacy = {}): SideDockLayout {
  const fallback = defaultSideDockLayout(legacy);
  if (raw === null) return fallback;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (value === null || typeof value !== 'object') return fallback;
  const record = value as { areas?: Record<string, unknown>; panels?: Record<string, unknown> };
  const placed = new Set<string>();
  const areas = {} as Record<SideDockSide, SideDockAreaLayout>;
  for (const side of SIDES) {
    const stored = (record.areas?.[side] ?? {}) as Record<string, unknown>;
    const order = (Array.isArray(stored.order) ? stored.order : [])
      .filter((id): id is string => typeof id === 'string' && SIDE_DOCK_PANEL_IDS.includes(id) && !placed.has(id) && (placed.add(id), true));
    areas[side] = {
      width: typeof stored.width === 'number' ? clampSideDockWidth(stored.width) : fallback.areas[side].width,
      collapsed: stored.collapsed === true,
      merged: stored.merged === true,
      active: typeof stored.active === 'string' && SIDE_DOCK_PANEL_IDS.includes(stored.active) ? stored.active : null,
      order,
    };
  }
  // @req FR-TODO-002 AC-6: the to-do list's first width, once taken for a choice, seeded both areas; a drag sizes only one.
  if (SIDES.every((side) => areas[side].width === LEGACY_DEFAULT_WIDTH.todo)) {
    for (const side of SIDES) areas[side] = { ...areas[side], width: SIDE_DOCK_DEFAULT_WIDTH };
  }
  const missing = SIDE_DOCK_PANEL_IDS.filter((id) => !placed.has(id));
  if (missing.length > 0) areas.right = { ...areas.right, order: [...areas.right.order, ...missing] };
  const panels: Record<string, SideDockPanelLayout> = {};
  for (const id of SIDE_DOCK_PANEL_IDS) {
    const stored = (record.panels?.[id] ?? {}) as Record<string, unknown>;
    const weight = typeof stored.weight === 'number' && Number.isFinite(stored.weight) && stored.weight > 0 ? stored.weight : 1;
    panels[id] = { collapsed: stored.collapsed === true, weight };
  }
  return { areas, panels };
}

export function sideDockSideOf(layout: SideDockLayout, id: string): SideDockSide {
  return layout.areas.left.order.includes(id) ? 'left' : 'right';
}

/** The open panels of an area, top first. */
export function sideDockOpenPanels(layout: SideDockLayout, side: SideDockSide, open: readonly string[]): string[] {
  return layout.areas[side].order.filter((id) => open.includes(id));
}

const withArea = (layout: SideDockLayout, side: SideDockSide, next: Partial<SideDockAreaLayout>): SideDockLayout => ({
  ...layout,
  areas: { ...layout.areas, [side]: { ...layout.areas[side], ...next } },
});
const withPanel = (layout: SideDockLayout, id: string, next: Partial<SideDockPanelLayout>): SideDockLayout => ({
  ...layout,
  panels: { ...layout.panels, [id]: { ...(layout.panels[id] ?? { collapsed: false, weight: 1 }), ...next } },
});

/** The shown tab of a merged area: the kept one while it is open, else the first open panel. */
function activeOf(layout: SideDockLayout, side: SideDockSide, open: readonly string[]): string | null {
  const panels = sideDockOpenPanels(layout, side, open);
  const kept = layout.areas[side].active;
  return kept !== null && panels.includes(kept) ? kept : panels[0] ?? null;
}

// @req FR-UIDS-034 AC-3
/** Up and down swap the panel with the open panel next to it; left and right move it to the end of the other area. */
export function moveSideDockPanel(layout: SideDockLayout, id: string, move: SideDockMove, open: readonly string[]): SideDockLayout {
  const side = sideDockSideOf(layout, id);
  if (move === 'left' || move === 'right') {
    if (move === side) return layout;
    const moved = withArea(layout, side, { order: layout.areas[side].order.filter((other) => other !== id) });
    return withArea(moved, move, { order: [...moved.areas[move].order.filter((other) => other !== id), id], active: id });
  }
  const panels = sideDockOpenPanels(layout, side, open);
  const at = panels.indexOf(id);
  const neighbour = panels[move === 'up' ? at - 1 : at + 1];
  if (at < 0 || neighbour === undefined) return layout;
  const order = [...layout.areas[side].order];
  const from = order.indexOf(id);
  const to = order.indexOf(neighbour);
  order[from] = neighbour;
  order[to] = id;
  return withArea(layout, side, { order });
}

// @req FR-UIDS-034 AC-2
export function setSideDockMerged(layout: SideDockLayout, side: SideDockSide, merged: boolean, open: readonly string[]): SideDockLayout {
  return withArea(layout, side, { merged, active: merged ? activeOf(layout, side, open) : layout.areas[side].active });
}

// @req FR-UIDS-034 AC-2
export function setSideDockActive(layout: SideDockLayout, side: SideDockSide, id: string): SideDockLayout {
  return layout.areas[side].active === id ? layout : withArea(layout, side, { active: id });
}

// @req FR-UIDS-034 AC-4
export function setSideDockPanelCollapsed(layout: SideDockLayout, id: string, collapsed: boolean): SideDockLayout {
  return layout.panels[id]?.collapsed === collapsed ? layout : withPanel(layout, id, { collapsed });
}

// @req FR-UIDS-034 AC-4
export function setSideDockAreaCollapsed(layout: SideDockLayout, side: SideDockSide, collapsed: boolean): SideDockLayout {
  return layout.areas[side].collapsed === collapsed ? layout : withArea(layout, side, { collapsed });
}

// @req FR-UIDS-034 AC-1 AC-5
export function setSideDockAreaWidth(layout: SideDockLayout, side: SideDockSide, width: number): SideDockLayout {
  const next = clampSideDockWidth(width);
  return layout.areas[side].width === next ? layout : withArea(layout, side, { width: next });
}

// @req FR-UIDS-034 AC-1
/** The splitter between upper and lower moved by delta weight: the sum of the two stays, neither goes below the floor. */
export function resizeSideDockSplit(layout: SideDockLayout, upper: string, lower: string, delta: number): SideDockLayout {
  const a = layout.panels[upper]?.weight ?? 1;
  const b = layout.panels[lower]?.weight ?? 1;
  const sum = a + b;
  const nextA = Math.min(sum - SIDE_DOCK_MIN_WEIGHT, Math.max(SIDE_DOCK_MIN_WEIGHT, a + delta));
  return withPanel(withPanel(layout, upper, { weight: nextA }), lower, { weight: sum - nextA });
}

// @req FR-UIDS-034 AC-4
/** The panel is wanted on screen: it and its area unfold, and its tab is selected in a merged area. */
export function revealSideDockPanel(layout: SideDockLayout, id: string): SideDockLayout {
  const side = sideDockSideOf(layout, id);
  let next = setSideDockAreaCollapsed(setSideDockPanelCollapsed(layout, id, false), side, false);
  if (next.areas[side].merged) next = setSideDockActive(next, side, id);
  return next;
}

// @req FR-UIDS-034 AC-2 AC-3
/** The entries of a panel's arrange menu, with whether each applies. */
export function sideDockPanelMenu(layout: SideDockLayout, id: string, open: readonly string[]): Array<{ action: SideDockMenuAction; enabled: boolean }> {
  const side = sideDockSideOf(layout, id);
  const panels = sideDockOpenPanels(layout, side, open);
  const at = panels.indexOf(id);
  const merged = layout.areas[side].merged;
  return [
    { action: 'up', enabled: at > 0 },
    { action: 'down', enabled: at >= 0 && at < panels.length - 1 },
    merged ? { action: 'split', enabled: true } : { action: 'merge', enabled: panels.length > 1 },
    { action: otherSide(side), enabled: true },
  ];
}

// @req FR-UIDS-034 AC-2 AC-4
/** Whether the panel's body is on screen: open, its area unfolded, itself unfolded, and its tab selected when merged. */
export function sideDockPanelShown(layout: SideDockLayout, id: string, open: readonly string[]): boolean {
  if (!open.includes(id)) return false;
  const side = sideDockSideOf(layout, id);
  const areaLayout = layout.areas[side];
  if (areaLayout.collapsed || layout.panels[id]?.collapsed === true) return false;
  return !areaLayout.merged || activeOf(layout, side, open) === id;
}

export interface SideDockAreaView {
  panels: Array<{ id: string; collapsed: boolean; grow: number }>;
  merged: boolean;
  active: string | null;
  collapsed: boolean;
  width: number;
  /** No open panel: the area takes no space. */
  empty: boolean;
}

// @req FR-UIDS-034 AC-1 AC-2 AC-4
/** What an area draws: its open panels top first, each growing by its weight unless folded to its header. */
export function sideDockAreaView(layout: SideDockLayout, side: SideDockSide, open: readonly string[]): SideDockAreaView {
  const areaLayout = layout.areas[side];
  const panels = sideDockOpenPanels(layout, side, open).map((id) => {
    const collapsed = layout.panels[id]?.collapsed === true;
    return { id, collapsed, grow: collapsed ? 0 : layout.panels[id]?.weight ?? 1 };
  });
  return {
    panels,
    merged: areaLayout.merged,
    active: activeOf(layout, side, open),
    collapsed: areaLayout.collapsed,
    width: areaLayout.width,
    empty: panels.length === 0,
  };
}

export interface SideDockStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SideDockStore {
  subscribe(listener: () => void): () => void;
  getState(): SideDockLayout;
  update(change: (layout: SideDockLayout) => SideDockLayout): void;
}

// @req FR-UIDS-034 AC-5
export function createSideDockStore(storage: () => SideDockStorage | null, legacy: () => SideDockLegacy): SideDockStore {
  const listeners = new Set<() => void>();
  let state: SideDockLayout | null = null;
  const read = (): SideDockLayout => {
    if (state !== null) return state;
    let raw: string | null = null;
    try {
      raw = storage()?.getItem(SIDE_DOCK_KEY) ?? null;
    } catch {
      raw = null;
    }
    let seed: SideDockLegacy = {};
    if (raw === null) {
      try {
        seed = legacy();
      } catch {
        seed = {};
      }
    }
    state = readSideDockLayout(raw, seed);
    return state;
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getState: read,
    update(change) {
      const next = change(read());
      if (next === state) return;
      state = next;
      try {
        storage()?.setItem(SIDE_DOCK_KEY, JSON.stringify(next));
      } catch {
        // Memory only.
      }
      for (const listener of [...listeners]) listener();
    },
  };
}

function browserStorage(): SideDockStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function readJson(storage: SideDockStorage | null, key: string): Record<string, unknown> | null {
  try {
    const raw = storage?.getItem(key) ?? null;
    const value: unknown = raw === null ? null : JSON.parse(raw);
    return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// @req FR-TODO-002 AC-6
function chosenWidth(record: Record<string, unknown> | null, firstWidth: number): number | null {
  return typeof record?.width === 'number' && record.width !== firstWidth ? record.width : null;
}

// @req FR-UIDS-034 AC-5: the decision dock's width and fold, else the to-do panel's width, seed the first layout.
export function readSideDockLegacy(storage: SideDockStorage | null): SideDockLegacy {
  const decision = readJson(storage, 'buildergate.decision.dock');
  const todo = readJson(storage, 'buildergate.todoPanel');
  const width = chosenWidth(decision, LEGACY_DEFAULT_WIDTH.decision) ?? chosenWidth(todo, LEGACY_DEFAULT_WIDTH.todo);
  return { width, collapsedPanels: decision?.collapsed === true ? ['decision'] : [] };
}

export const sideDockStore: SideDockStore = createSideDockStore(browserStorage, () => readSideDockLegacy(browserStorage()));

// @req FR-UIDS-034 AC-5
export function useSideDockLayout(): SideDockLayout {
  return useSyncExternalStore(sideDockStore.subscribe, sideDockStore.getState, sideDockStore.getState);
}
