// FR-DEC-021: the decision window docked to a right-hand sidebar on a desktop. Whether it is docked is the remembered
// surface of FR-DEC-020 with a third value; the sidebar's fold and width are kept beside it for the whole browser.
// Every storage access may throw (private mode, blocked site data): the page then keeps the choice in memory.
import { useSyncExternalStore } from 'react';
import { DECISION_LAST_SURFACES, DECISION_LAST_SURFACE_KEY, type DecisionLastSurface } from './decisionSurfaceMemory.ts';

export const DECISION_DOCK_KEY = 'buildergate.decision.dock';
export const DECISION_DOCK_MIN_WIDTH = 320;
export const DECISION_DOCK_MAX_WIDTH = 800;
export const DECISION_DOCK_DEFAULT_WIDTH = 440;

export interface DecisionDockLayout {
  readonly collapsed: boolean;
  readonly width: number;
}

export interface DecisionDockState extends DecisionDockLayout {
  /** The user last put the decision window in the dock. */
  readonly docked: boolean;
}

// @req FR-DEC-021 AC-4
export function clampDecisionDockWidth(width: number): number {
  if (!Number.isFinite(width)) return DECISION_DOCK_DEFAULT_WIDTH;
  return Math.round(Math.min(DECISION_DOCK_MAX_WIDTH, Math.max(DECISION_DOCK_MIN_WIDTH, width)));
}

// @req FR-DEC-021 AC-3 AC-4
/** The kept fold and width; anything missing or broken reads as unfolded at the default width. */
export function readDecisionDockLayout(raw: string | null): DecisionDockLayout {
  const initial = { collapsed: false, width: DECISION_DOCK_DEFAULT_WIDTH };
  if (raw === null) return initial;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return initial;
  }
  if (value === null || typeof value !== 'object') return initial;
  const record = value as Record<string, unknown>;
  return {
    collapsed: record.collapsed === true,
    width: typeof record.width === 'number' ? clampDecisionDockWidth(record.width) : DECISION_DOCK_DEFAULT_WIDTH,
  };
}

// @req FR-DEC-021 AC-4 AC-5
/** Whether the decision window opens in the dock: only where the user last put it there, and never on a phone. */
export function decisionDocked({ remembered, mobile }: { remembered: DecisionLastSurface | null; mobile: boolean }): boolean {
  return remembered === 'docked' && !mobile;
}

// @req FR-DEC-021 AC-3
/** What the folded bar shows: the open requests, and how many of them still wait for an answer. */
export function decisionDockBadge(ids: readonly string[], rows: readonly { id: string; status?: string }[]): { count: number; waiting: number } {
  const waiting = ids.filter((id) => rows.find((row) => row.id === id)?.status === 'pending').length;
  return { count: ids.length, waiting };
}

export interface DecisionDockStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface DecisionDockStore {
  subscribe(listener: () => void): () => void;
  getState(): DecisionDockState;
  /** Into the dock; remembered as the surface. @req FR-DEC-021 AC-1 */
  dock(): void;
  /** Back to the floating window in the page; remembered as page. @req FR-DEC-021 AC-2 */
  float(): void;
  setCollapsed(collapsed: boolean): void;
  setWidth(width: number): void;
}

// @req FR-DEC-021 AC-1 AC-2 AC-3 AC-4
export function createDecisionDockStore(storage: () => DecisionDockStorage | null): DecisionDockStore {
  const listeners = new Set<() => void>();
  /** What was written while the storage refused it, so this page still follows the choice until a write is kept. */
  const memory = new Map<string, string>();
  let cache: { surface: string | null; layout: string | null; state: DecisionDockState } | null = null;

  const read = (key: string): string | null => {
    if (memory.has(key)) return memory.get(key) ?? null;
    try {
      return storage()?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  const write = (key: string, value: string) => {
    try {
      const target = storage();
      if (target === null) throw new Error('no storage');
      target.setItem(key, value);
      memory.delete(key);
    } catch {
      memory.set(key, value);
    }
    for (const listener of [...listeners]) listener();
  };

  const getState = (): DecisionDockState => {
    const surface = read(DECISION_LAST_SURFACE_KEY);
    const layout = read(DECISION_DOCK_KEY);
    if (cache !== null && cache.surface === surface && cache.layout === layout) return cache.state;
    const remembered = DECISION_LAST_SURFACES.find((value) => value === surface) ?? null;
    cache = { surface, layout, state: { docked: remembered === 'docked', ...readDecisionDockLayout(layout) } };
    return cache.state;
  };
  const writeLayout = (next: Partial<DecisionDockLayout>) => {
    const { collapsed, width } = { ...getState(), ...next };
    write(DECISION_DOCK_KEY, JSON.stringify({ collapsed, width }));
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getState,
    dock: () => write(DECISION_LAST_SURFACE_KEY, 'docked'),
    float: () => write(DECISION_LAST_SURFACE_KEY, 'page'),
    setCollapsed: (collapsed) => {
      if (collapsed !== getState().collapsed) writeLayout({ collapsed });
    },
    setWidth: (width) => {
      const next = clampDecisionDockWidth(width);
      if (next !== getState().width) writeLayout({ width: next });
    },
  };
}

function browserStorage(): DecisionDockStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export const decisionDockStore: DecisionDockStore = createDecisionDockStore(browserStorage);

// @req FR-DEC-021 AC-4
export function useDecisionDockState(): DecisionDockState {
  return useSyncExternalStore(decisionDockStore.subscribe, decisionDockStore.getState, decisionDockStore.getState);
}
