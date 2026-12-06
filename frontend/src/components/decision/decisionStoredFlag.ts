// A yes-or-no choice of the decision surfaces kept for the whole browser in localStorage, read as React state by
// every open surface, which all follow a change at once (this page) or on the storage event (another tab); and a
// choice among named values read only when it is needed.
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
/** The stored value: 'true' is on; anything else, or a blocked storage, is off. */
export function readStoredFlag(storage: FlagStorage | null, key: string): boolean {
  if (storage === null) return false;
  try {
    return storage.getItem(key) === 'true';
  } catch {
    return false;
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
export function createDecisionStoredFlag(key: string, { rememberWhenBlocked = true }: DecisionStoredFlagOptions = {}): DecisionStoredFlag {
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
    read: () => unstored ?? readStoredFlag(browserStorage(), key),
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

export interface DecisionStoredChoice<T extends string> {
  read(): T | null;
  write(value: T): void;
}

// @req FR-DEC-007 AC-20
/** One of the allowed values kept under key: anything else, or a blocked storage, reads as null, and a write the storage refuses is dropped. */
export function createDecisionStoredChoice<T extends string>(key: string, allowed: readonly T[]): DecisionStoredChoice<T> {
  return {
    read() {
      const storage = browserStorage();
      if (storage === null) return null;
      try {
        const stored = storage.getItem(key);
        return allowed.find((value) => value === stored) ?? null;
      } catch {
        return null;
      }
    },
    write(value) {
      try {
        browserStorage()?.setItem(key, value);
      } catch {
        // A blocked storage remembers nothing; the next box falls back to its preselection by state.
      }
    },
  };
}

/** The flag as React state and its setter. */
export function useDecisionStoredFlag(flag: DecisionStoredFlag): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(flag.subscribe, flag.read);
  const set = useCallback((next: boolean) => flag.write(next), [flag]);
  return [on, set];
}
