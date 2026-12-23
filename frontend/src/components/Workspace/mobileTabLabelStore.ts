// FR-UIDS-024 AC-6: whether mobile tabs show the session title (the default) or the folder name.
// Kept in this browser; read with useSyncExternalStore so the tab bar changes the moment the
// setting does. Every storage access may throw (private mode, blocked site data); the session
// title is used then.
// @req FR-UIDS-024 AC-6

import { useSyncExternalStore } from 'react';
import type { MobileTabLabelMode } from './terminalListModel.ts';

export const MOBILE_TAB_LABEL_STORAGE_KEY = 'buildergate.mobileTabs.label';

export interface MobileTabLabelStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface MobileTabLabelStore {
  subscribe(listener: () => void): () => void;
  getState(): MobileTabLabelMode;
  setMode(mode: MobileTabLabelMode): void;
}

function readMode(storage: MobileTabLabelStorage | null): MobileTabLabelMode {
  try {
    return storage?.getItem(MOBILE_TAB_LABEL_STORAGE_KEY) === 'folder' ? 'folder' : 'title';
  } catch {
    return 'title';
  }
}

export function createMobileTabLabelStore(storage: MobileTabLabelStorage | null): MobileTabLabelStore {
  let mode = readMode(storage);
  const listeners = new Set<() => void>();

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getState: () => mode,
    setMode: (next) => {
      if (next === mode) return;
      mode = next;
      try {
        storage?.setItem(MOBILE_TAB_LABEL_STORAGE_KEY, next);
      } catch {
        // Memory only.
      }
      for (const listener of listeners) listener();
    },
  };
}

function browserStorage(): MobileTabLabelStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export const mobileTabLabelStore: MobileTabLabelStore = createMobileTabLabelStore(browserStorage());

export function useMobileTabLabelMode(): MobileTabLabelMode {
  return useSyncExternalStore(mobileTabLabelStore.subscribe, mobileTabLabelStore.getState, mobileTabLabelStore.getState);
}
