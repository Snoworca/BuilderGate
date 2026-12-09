// FR-DEC-021: the decision window docked to a right-hand sidebar on a desktop. Whether it is docked is the remembered
// surface of FR-DEC-020 with a third value; the sidebar's fold and width are kept beside it for the whole browser.
// Every storage access may throw (private mode, blocked site data): the page then keeps the choice in memory.
import { useSyncExternalStore } from 'react';
import { DECISION_LAST_SURFACES, DECISION_LAST_SURFACE_KEY, type DecisionLastSurface } from './decisionSurfaceMemory.ts';

export const DECISION_DOCK_KEY = 'buildergate.decision.dock';
export const DECISION_DOCK_MIN_WIDTH = 320;
export const DECISION_DOCK_MAX_WIDTH = 800;
export const DECISION_DOCK_DEFAULT_WIDTH = 440;

/** FR-DEC-021 AC-7: where a request chosen in the docked list opens: inside the dock, or in the floating window. */
export type DecisionDockPlace = 'dock' | 'window';

/** FR-DEC-021 AC-6: what the dock shows: the list, or the requests opened in it. */
export type DecisionDockView = 'list' | 'request';

export interface DecisionDockLayout {
  readonly collapsed: boolean;
  readonly width: number;
  /** FR-DEC-021 AC-7: the setting. */
  readonly openIn: DecisionDockPlace;
}

export interface DecisionDockState extends DecisionDockLayout {
  /** The user last put the decision window in the dock. */
  readonly docked: boolean;
  /** FR-DEC-021 AC-6 AC-7: where the open requests are drawn while the list is docked; not kept across a reload. */
  readonly tabsPlace: DecisionDockPlace;
  /** FR-DEC-021 AC-6: not kept across a reload, which starts on the list. */
  readonly view: DecisionDockView;
}

// @req FR-DEC-021 AC-4
export function clampDecisionDockWidth(width: number): number {
  if (!Number.isFinite(width)) return DECISION_DOCK_DEFAULT_WIDTH;
  return Math.round(Math.min(DECISION_DOCK_MAX_WIDTH, Math.max(DECISION_DOCK_MIN_WIDTH, width)));
}

// @req FR-DEC-021 AC-3 AC-4
/** The kept fold and width; anything missing or broken reads as unfolded at the default width. */
export function readDecisionDockLayout(raw: string | null): DecisionDockLayout {
  const initial: DecisionDockLayout = { collapsed: false, width: DECISION_DOCK_DEFAULT_WIDTH, openIn: 'dock' };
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
    openIn: record.openIn === 'window' ? 'window' : 'dock',
  };
}

// @req FR-DEC-021 AC-4 AC-5
/** Whether the decision window opens in the dock: only where the user last put it there, and never on a phone. */
export function decisionDocked({ remembered, mobile }: { remembered: DecisionLastSurface | null; mobile: boolean }): boolean {
  return remembered === 'docked' && !mobile;
}

// @req FR-DEC-021 AC-3 AC-6
/** What the folded bar shows: the requests waiting for an answer (an arrival adds one), and those opened in the dock. */
export function decisionDockBadge(ids: readonly string[], rows: readonly { id: string; status?: string }[]): { open: number; waiting: number } {
  return { open: ids.length, waiting: rows.filter((row) => row.status === 'pending').length };
}

// @req FR-DEC-021 AC-7
/** Where a request from the docked list opens: the setting's place, or the other one a row menu offers. */
export function decisionDockOpenPlace(openIn: DecisionDockPlace, which: 'default' | 'other'): DecisionDockPlace {
  if (which === 'default') return openIn;
  return openIn === 'dock' ? 'window' : 'dock';
}

export interface DecisionDeskInput {
  docked: boolean;
  mobile: boolean;
  /** The list was asked for (FR-DEC-008). */
  listOpen: boolean;
  /** Requests open as tabs. */
  openCount: number;
  tabsPlace: DecisionDockPlace;
}

// @req FR-DEC-021 AC-5 AC-6
/**
 * What the desktop draws: while docked, the dock always, holding the list, and the floating request window only for
 * requests opened in a window; otherwise the list window and the request window as before.
 */
export function decisionDeskLayout({ docked, mobile, listOpen, openCount, tabsPlace }: DecisionDeskInput): { dock: boolean; listWindow: boolean; tabsWindow: boolean } {
  if (docked && !mobile) return { dock: true, listWindow: false, tabsWindow: openCount > 0 && tabsPlace === 'window' };
  return { dock: false, listWindow: listOpen, tabsWindow: openCount > 0 };
}

export interface DecisionDockStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface DecisionDockStore {
  subscribe(listener: () => void): () => void;
  getState(): DecisionDockState;
  /** A request window docks: its requests show in the dock. @req FR-DEC-021 AC-1 AC-6 */
  dockRequest(): void;
  /** The list docks: the dock shows it, and requests go where the setting says. @req FR-DEC-021 AC-6 AC-7 */
  dockList(): void;
  setOpenIn(place: DecisionDockPlace): void;
  /** Null follows the setting. */
  setTabsPlace(place: DecisionDockPlace | null): void;
  setView(view: DecisionDockView): void;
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
  let cache: { surface: string | null; layout: string | null; session: object; state: DecisionDockState } | null = null;
  /** What this page shows; a reload starts on the list with requests where the setting says. */
  let session: { tabsPlace: DecisionDockPlace | null; view: DecisionDockView } = { tabsPlace: null, view: 'list' };
  const notify = () => { for (const listener of [...listeners]) listener(); };
  const setSession = (next: Partial<typeof session>) => {
    if (Object.entries(next).every(([key, value]) => session[key as keyof typeof session] === value)) return;
    session = { ...session, ...next };
    notify();
  };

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
    notify();
  };

  const getState = (): DecisionDockState => {
    const surface = read(DECISION_LAST_SURFACE_KEY);
    const layout = read(DECISION_DOCK_KEY);
    if (cache !== null && cache.surface === surface && cache.layout === layout && cache.session === session) return cache.state;
    const remembered = DECISION_LAST_SURFACES.find((value) => value === surface) ?? null;
    const kept = readDecisionDockLayout(layout);
    cache = { surface, layout, session, state: { docked: remembered === 'docked', ...kept, tabsPlace: session.tabsPlace ?? kept.openIn, view: session.view } };
    return cache.state;
  };
  const writeLayout = (next: Partial<DecisionDockLayout>) => {
    const { collapsed, width, openIn } = { ...getState(), ...next };
    write(DECISION_DOCK_KEY, JSON.stringify({ collapsed, width, openIn }));
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getState,
    dockRequest: () => {
      session = { tabsPlace: 'dock', view: 'request' };
      write(DECISION_LAST_SURFACE_KEY, 'docked');
    },
    dockList: () => {
      session = { tabsPlace: null, view: 'list' };
      write(DECISION_LAST_SURFACE_KEY, 'docked');
    },
    float: () => write(DECISION_LAST_SURFACE_KEY, 'page'),
    setOpenIn: (openIn) => {
      if (openIn !== getState().openIn) writeLayout({ openIn });
    },
    setTabsPlace: (tabsPlace) => setSession({ tabsPlace }),
    setView: (view) => setSession({ view }),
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
