// FR-SBOARD-003 AC-4: whether the session board is open, kept in this browser. Its place and size belong to the dock.
import { useSyncExternalStore } from 'react';
import { MOBILE_LAYOUT_QUERY } from '../../utils/layoutMode.ts';
import { revealSideDockPanel, sideDockStore } from '../sideDock/sideDockModel.ts';

export const SESSION_BOARD_PANEL_ID = 'session-board';
const OPEN_KEY = 'buildergate.sessionBoard.open';

type PanelStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface SessionBoardPanelStore {
  getState(): boolean;
  subscribe(listener: () => void): () => void;
  setOpen(open: boolean): void;
}

// @req FR-SBOARD-003 AC-4
export function createSessionBoardPanelStore(storage: PanelStorage | null, restoreOpen: boolean): SessionBoardPanelStore {
  let open = false;
  try {
    open = restoreOpen && storage?.getItem(OPEN_KEY) === '1';
  } catch (error) {
    console.warn('[SessionBoard] could not read whether the panel was open:', error);
  }
  const listeners = new Set<() => void>();
  return {
    getState: () => open,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setOpen: (next) => {
      if (next === open) return;
      open = next;
      try {
        storage?.setItem(OPEN_KEY, next ? '1' : '0');
      } catch (error) {
        console.warn('[SessionBoard] could not keep whether the panel is open:', error);
      }
      for (const listener of [...listeners]) listener();
    },
  };
}

function browserStorage(): PanelStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null; // A browser that blocks storage: the panel then starts closed.
  }
}

// A phone does not start with a page over the app.
const phoneLayout = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_LAYOUT_QUERY).matches;

export const sessionBoardPanelStore = createSessionBoardPanelStore(browserStorage(), !phoneLayout());

export function useSessionBoardOpen(): boolean {
  return useSyncExternalStore(sessionBoardPanelStore.subscribe, sessionBoardPanelStore.getState, sessionBoardPanelStore.getState);
}

/** Opens the panel where it can be seen, also when its dock area or the panel itself was folded. */
export function openSessionBoard(): void {
  sideDockStore.update((layout) => revealSideDockPanel(layout, SESSION_BOARD_PANEL_ID));
  sessionBoardPanelStore.setOpen(true);
}
