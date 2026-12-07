// The to-do panel's view state: open, width, which completed entries show, which entries are folded,
// the selected entry.
// The header button, the terminal shortcut, the menus and the panel sit in unrelated parts of the
// tree, so they read one module store with useSyncExternalStore. Kept in the browser; every storage
// access may throw (private mode, blocked site data) and the panel keeps working from memory.
// @req FR-TODO-002 FR-TODO-003 FR-TODO-007 FR-TODO-008 FR-TODO-009

import { useSyncExternalStore } from 'react';
import { MOBILE_LAYOUT_QUERY } from '../../utils/layoutMode.ts';

export const TODO_PANEL_STORAGE_KEY = 'buildergate.todoPanel';
export const TODO_PANEL_DEFAULT_WIDTH = 320;
export const TODO_PANEL_MIN_WIDTH = 240;
export const TODO_PANEL_MAX_WIDTH = 800;
/** FR-TODO-002 AC-5. */
export const TODO_PANEL_DEFAULT_FONT_SIZE = 13;
export const TODO_PANEL_MIN_FONT_SIZE = 11;
export const TODO_PANEL_MAX_FONT_SIZE = 20;

export interface TodoPanelStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** FR-TODO-009: the right-hand panel, or a separate browser window. */
export type TodoPanelPlacement = 'panel' | 'window';

export interface TodoPanelState {
  readonly open: boolean;
  /** Not kept (FR-TODO-009 AC-5): a reload starts in the panel. */
  readonly placement: TodoPanelPlacement;
  readonly width: number;
  readonly fontSize: number;
  readonly hideDone: boolean;
  readonly categoryShowDone: Readonly<Record<number, boolean>>;
  /** FR-TODO-007 AC-4: entries whose detail the user hid. */
  readonly hiddenDetails: Readonly<Record<number, true>>;
  /** FR-TODO-008 AC-3: entries the user folded. */
  readonly collapsed: Readonly<Record<number, true>>;
  /** Not kept: a reload starts with nothing selected. */
  readonly selectedId: number | null;
}

export interface TodoPanelStore {
  subscribe(listener: () => void): () => void;
  getState(): TodoPanelState;
  /** Closing also brings the list back to the panel, so the next open is there (FR-TODO-009 AC-3). */
  setOpen(open: boolean): void;
  /** In a separate window: back to the panel, open. In the panel: open or close. @req FR-TODO-009 AC-3 */
  toggle(): void;
  /** An open list goes out into a separate window. @req FR-TODO-009 AC-1 */
  popOut(): void;
  /** Back to the panel, open. @req FR-TODO-009 AC-3 */
  dock(): void;
  setWidth(width: number): void;
  /** One step larger (1) or smaller (-1), within the range. */
  changeFontSize(step: 1 | -1 | 2 | -2): void;
  setHideDone(hideDone: boolean): void;
  toggleCategoryDone(categoryId: number): void;
  setDetailHidden(id: number, hidden: boolean): void;
  /** FR-TODO-008 AC-1. */
  setCollapsed(id: number, collapsed: boolean): void;
  select(id: number | null): void;
}

const clampFontSize = (size: number) => Math.round(Math.min(TODO_PANEL_MAX_FONT_SIZE, Math.max(TODO_PANEL_MIN_FONT_SIZE, size)));
const clampWidth = (width: number) => Math.round(Math.min(TODO_PANEL_MAX_WIDTH, Math.max(TODO_PANEL_MIN_WIDTH, width)));

export interface TodoPanelStoreOptions {
  /** False on a phone: the panel is a full-screen page there and a reload starts with it closed. */
  readonly restoreOpen?: boolean;
}

function readState(storage: TodoPanelStorage | null, restoreOpen: boolean): TodoPanelState {
  const initial: TodoPanelState = { open: false, placement: 'panel', width: TODO_PANEL_DEFAULT_WIDTH, fontSize: TODO_PANEL_DEFAULT_FONT_SIZE, hideDone: false, categoryShowDone: {}, hiddenDetails: {}, collapsed: {}, selectedId: null };
  let raw: string | null = null;
  try {
    raw = storage?.getItem(TODO_PANEL_STORAGE_KEY) ?? null;
  } catch {
    return initial;
  }
  if (raw === null) return initial;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return initial;
  }
  if (!value || typeof value !== 'object') return initial;
  const record = value as Record<string, unknown>;
  const categoryShowDone: Record<number, boolean> = {};
  if (record.categoryShowDone && typeof record.categoryShowDone === 'object') {
    for (const [key, shown] of Object.entries(record.categoryShowDone as Record<string, unknown>)) {
      if (typeof shown === 'boolean' && Number.isInteger(Number(key))) categoryShowDone[Number(key)] = shown;
    }
  }
  const hiddenDetails: Record<number, true> = {};
  if (record.hiddenDetails && typeof record.hiddenDetails === 'object') {
    for (const [key, hidden] of Object.entries(record.hiddenDetails as Record<string, unknown>)) {
      if (hidden === true && Number.isInteger(Number(key))) hiddenDetails[Number(key)] = true;
    }
  }
  // @req FR-TODO-008 AC-3
  const collapsed: Record<number, true> = {};
  if (record.collapsed && typeof record.collapsed === 'object') {
    for (const [key, folded] of Object.entries(record.collapsed as Record<string, unknown>)) {
      if (folded === true && Number.isInteger(Number(key))) collapsed[Number(key)] = true;
    }
  }
  return {
    // @req FR-UIDS-026 AC-2
    open: restoreOpen && record.open === true,
    placement: 'panel',
    width: typeof record.width === 'number' && Number.isFinite(record.width) ? clampWidth(record.width) : TODO_PANEL_DEFAULT_WIDTH,
    fontSize: typeof record.fontSize === 'number' && Number.isFinite(record.fontSize) ? clampFontSize(record.fontSize) : TODO_PANEL_DEFAULT_FONT_SIZE,
    hideDone: record.hideDone === true,
    categoryShowDone,
    hiddenDetails,
    collapsed,
    selectedId: null,
  };
}

export function createTodoPanelStore(storage: TodoPanelStorage | null, options: TodoPanelStoreOptions = {}): TodoPanelStore {
  let state = readState(storage, options.restoreOpen ?? true);
  const listeners = new Set<() => void>();

  const update = (next: Partial<TodoPanelState>) => {
    state = { ...state, ...next };
    if (Object.keys(next).some((key) => key !== 'selectedId' && key !== 'placement')) {
      const { selectedId: _selected, placement: _placement, ...kept } = state;
      try {
        storage?.setItem(TODO_PANEL_STORAGE_KEY, JSON.stringify(kept));
      } catch {
        // Memory only.
      }
    }
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getState: () => state,
    setOpen: (open) => {
      if (open !== state.open) update(open ? { open } : { open, placement: 'panel' });
    },
    toggle: () => update(state.placement === 'window' ? { placement: 'panel' } : { open: !state.open }),
    popOut: () => { if (state.open && state.placement !== 'window') update({ placement: 'window' }); },
    dock: () => { if (state.placement !== 'panel') update({ placement: 'panel' }); },
    setWidth: (width) => {
      const next = clampWidth(width);
      if (next !== state.width) update({ width: next });
    },
    changeFontSize: (step) => {
      const next = clampFontSize(state.fontSize + step);
      if (next !== state.fontSize) update({ fontSize: next });
    },
    // FR-TODO-003 AC-4: the top toggle decides for every category again.
    setHideDone: (hideDone) => update({ hideDone, categoryShowDone: {} }),
    toggleCategoryDone: (categoryId) => {
      const shown = state.categoryShowDone[categoryId] ?? !state.hideDone;
      update({ categoryShowDone: { ...state.categoryShowDone, [categoryId]: !shown } });
    },
    setDetailHidden: (id, hidden) => {
      if (hidden === (state.hiddenDetails[id] === true)) return;
      const { [id]: _was, ...rest } = state.hiddenDetails;
      update({ hiddenDetails: hidden ? { ...rest, [id]: true } : rest });
    },
    // @req FR-TODO-008 AC-1 AC-3
    setCollapsed: (id, collapsed) => {
      if (collapsed === (state.collapsed[id] === true)) return;
      const next = { ...state.collapsed };
      if (collapsed) next[id] = true;
      else delete next[id];
      update({ collapsed: next });
    },
    select: (id) => { if (id !== state.selectedId) update({ selectedId: id }); },
  };
}

function browserStorage(): TodoPanelStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

// @req FR-UIDS-026 AC-2: a phone does not reopen the full-screen panel over the app after a reload.
function phoneLayout(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_LAYOUT_QUERY).matches;
  } catch {
    return false;
  }
}

export const todoPanelStore: TodoPanelStore = createTodoPanelStore(browserStorage(), { restoreOpen: !phoneLayout() });

export function useTodoPanelState(): TodoPanelState {
  return useSyncExternalStore(todoPanelStore.subscribe, todoPanelStore.getState, todoPanelStore.getState);
}

/** FR-TODO-002 AC-2, FR-TODO-009 AC-4: the terminal context menu's entry. */
export function todoPanelMenuOption(): { open: boolean; poppedOut: boolean; onToggle: () => void } {
  const { open, placement } = todoPanelStore.getState();
  return { open, poppedOut: open && placement === 'window', onToggle: () => todoPanelStore.toggle() };
}
