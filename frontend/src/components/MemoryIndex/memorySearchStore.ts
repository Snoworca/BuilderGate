// The memory search state as a small store outside React, so a progress event (once a second while
// indexing) draws only the components that read it - the header indicator and the settings card line -
// and not App, which owns the feed.
// @req FR-MEM-022 AC-1 AC-2
import { useSyncExternalStore } from 'react';
import type { ReceivedSearchStatus } from './memorySearchModel.ts';

export interface MemorySearchView {
  /** The last state and when it arrived; kept while the socket is down. */
  received: ReceivedSearchStatus | null;
  /** Whether the socket is up; the indicator shows nothing while it is down. */
  connected: boolean;
}

export interface MemorySearchStore {
  get(): MemorySearchView;
  set(next: MemorySearchView): void;
  subscribe(listener: () => void): () => void;
}

export function createMemorySearchStore(): MemorySearchStore {
  let view: MemorySearchView = { received: null, connected: false };
  const listeners = new Set<() => void>();
  return {
    get: () => view,
    set: (next) => {
      view = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function useMemorySearchView(store: MemorySearchStore): MemorySearchView {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
