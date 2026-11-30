// FR-UIDS-016: whether the desktop workspace sidebar is folded to its column of circles.
// App sizes the column from it and hands it to WorkspaceSidebar, so it is one module store
// read with useSyncExternalStore. Kept in the browser; every storage access may throw
// (private mode, blocked site data), and the sidebar then starts expanded and keeps
// working from memory.
// The folded style (AC-9) is a second store of the same shape: circles unless names is stored.
// @req FR-UIDS-016 AC-2 AC-5 AC-9

import { useSyncExternalStore } from 'react';

export const WORKSPACE_SIDEBAR_STORAGE_KEY = 'buildergate.workspaceSidebar.collapsed';
/** The desktop column in pixels: the width it always had, and folded to one circle per row. */
export const WORKSPACE_SIDEBAR_WIDTH = 220;
export const WORKSPACE_SIDEBAR_COLLAPSED_WIDTH = 56;
/** AC-9: folded with names, the column is wider so a short name fits on a line. */
export const WORKSPACE_SIDEBAR_NAMES_WIDTH = 72;
export const WORKSPACE_SIDEBAR_FOLDED_STYLE_KEY = 'buildergate.workspaceSidebar.foldedStyle';

/** AC-9: circles with the first letter (the default) or the names themselves. */
export type WorkspaceSidebarFoldedStyle = 'initial' | 'names';

export function workspaceSidebarFoldedWidth(style: WorkspaceSidebarFoldedStyle): number {
  return style === 'names' ? WORKSPACE_SIDEBAR_NAMES_WIDTH : WORKSPACE_SIDEBAR_COLLAPSED_WIDTH;
}

export interface WorkspaceSidebarStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface WorkspaceSidebarStore {
  subscribe(listener: () => void): () => void;
  /** True while folded. */
  getState(): boolean;
  setCollapsed(collapsed: boolean): void;
}

/** AC-5: only a stored 'true' folds; nothing stored, any other value or a throwing storage is expanded. */
function readCollapsed(storage: WorkspaceSidebarStorage | null): boolean {
  try {
    return storage?.getItem(WORKSPACE_SIDEBAR_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function createWorkspaceSidebarStore(storage: WorkspaceSidebarStorage | null): WorkspaceSidebarStore {
  let collapsed = readCollapsed(storage);
  const listeners = new Set<() => void>();

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getState: () => collapsed,
    setCollapsed: (next) => {
      if (next === collapsed) return;
      collapsed = next;
      try {
        storage?.setItem(WORKSPACE_SIDEBAR_STORAGE_KEY, String(next));
      } catch {
        // Memory only.
      }
      for (const listener of listeners) listener();
    },
  };
}

function browserStorage(): WorkspaceSidebarStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export const workspaceSidebarStore: WorkspaceSidebarStore = createWorkspaceSidebarStore(browserStorage());

export function useWorkspaceSidebarCollapsed(): boolean {
  return useSyncExternalStore(workspaceSidebarStore.subscribe, workspaceSidebarStore.getState, workspaceSidebarStore.getState);
}

export interface WorkspaceSidebarFoldedStyleStore {
  subscribe(listener: () => void): () => void;
  getState(): WorkspaceSidebarFoldedStyle;
  setFoldedStyle(style: WorkspaceSidebarFoldedStyle): void;
}

/** AC-9: only a stored 'names' picks names; nothing stored, any other value or a throwing storage is circles. */
function readFoldedStyle(storage: WorkspaceSidebarStorage | null): WorkspaceSidebarFoldedStyle {
  try {
    return storage?.getItem(WORKSPACE_SIDEBAR_FOLDED_STYLE_KEY) === 'names' ? 'names' : 'initial';
  } catch {
    return 'initial';
  }
}

export function createWorkspaceSidebarFoldedStyleStore(storage: WorkspaceSidebarStorage | null): WorkspaceSidebarFoldedStyleStore {
  let style = readFoldedStyle(storage);
  const listeners = new Set<() => void>();

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getState: () => style,
    setFoldedStyle: (next) => {
      if (next === style) return;
      style = next;
      try {
        storage?.setItem(WORKSPACE_SIDEBAR_FOLDED_STYLE_KEY, next);
      } catch {
        // Memory only.
      }
      for (const listener of listeners) listener();
    },
  };
}

export const workspaceSidebarFoldedStyleStore: WorkspaceSidebarFoldedStyleStore = createWorkspaceSidebarFoldedStyleStore(browserStorage());

export function useWorkspaceSidebarFoldedStyle(): WorkspaceSidebarFoldedStyle {
  return useSyncExternalStore(
    workspaceSidebarFoldedStyleStore.subscribe,
    workspaceSidebarFoldedStyleStore.getState,
    workspaceSidebarFoldedStyleStore.getState,
  );
}
