// A yes-or-no choice of the decision surfaces kept for the whole browser in localStorage, read as React state by
// every open surface, which all follow a change at once (this page) or on the storage event (another tab).
import { useCallback, useSyncExternalStore } from 'react';

type FlagStorage = Pick<Storage, 'getItem'>;

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

// @req FR-DEC-007 AC-11
/** The stored value: 'true' or 'false'; anything else, or a blocked storage, is the fallback. */
export function readStoredFlag(storage: FlagStorage | null, key: string, fallback = false): boolean {
  if (storage === null) return fallback;
  try {
    const stored = storage.getItem(key);
    return stored === 'true' ? true : stored === 'false' ? false : fallback;
  } catch {
    return fallback;
  }
}

export interface DecisionStoredFlag {
  read(): boolean;
  write(on: boolean): void;
  subscribe(onChange: () => void): () => void;
}

export interface DecisionStoredFlagOptions {
  /** Whether a choice the storage refused is still followed on this page until reload; off for a choice that must be stored to count. */
  rememberWhenBlocked?: boolean;
}

// @req FR-DEC-007 AC-11
export function createDecisionStoredFlag(key: string, fallback = false, { rememberWhenBlocked = true }: DecisionStoredFlagOptions = {}): DecisionStoredFlag {
  const listeners = new Set<() => void>();
  // What the user chose while the storage refused it, so the page still follows the choice.
  let unstored: boolean | null = null;
  const notify = () => { for (const listener of [...listeners]) listener(); };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== key && event.key !== null) return;
    unstored = null;
    notify();
  };
  return {
    read: () => unstored ?? readStoredFlag(browserStorage(), key, fallback),
    write(on) {
      try {
        const storage = browserStorage();
        if (storage === null) throw new Error('no storage');
        storage.setItem(key, String(on));
        unstored = null;
      } catch {
        unstored = rememberWhenBlocked ? on : null;
      }
      notify();
    },
    subscribe(onChange) {
      listeners.add(onChange);
      if (listeners.size === 1) window.addEventListener('storage', onStorage);
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0) window.removeEventListener('storage', onStorage);
      };
    },
  };
}

/** The flag as React state and its setter. */
export function useDecisionStoredFlag(flag: DecisionStoredFlag): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(flag.subscribe, flag.read);
  const set = useCallback((next: boolean) => flag.write(next), [flag]);
  return [on, set];
}
