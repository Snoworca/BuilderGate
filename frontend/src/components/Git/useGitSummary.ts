/**
 * A component's view of a session's git summary. Subscribes while mounted with what
 * it needs (visible, running, mode) and tells the store when the session's status or
 * cwd changes, which asks again at once.
 *
 * @req FR-GIT-009
 * @req FR-GIT-011
 * @req FR-GIT-020 AC-4
 */
import { useEffect, useRef, useState } from 'react';
import type { GitDemand } from './gitPollPolicy.ts';
import type { GitSummaryState, GitSummaryStore, GitSummarySubscription } from './gitSummaryStore.ts';
import { gitSummaryStore } from './gitStores.ts';

export interface UseGitSummaryOptions extends GitDemand {
  status?: string;
  cwd?: string | null;
  /** Tests pass their own store. */
  store?: GitSummaryStore;
}

/** sessionId: the store key, a session's or one of its repository nodes' (gitSummaryKey). */
export function useGitSummary(sessionId: string, options: UseGitSummaryOptions): GitSummaryState {
  const store = options.store ?? gitSummaryStore();
  // The state remembers its key: after a key change the previous key's summary is never shown.
  const [state, setState] = useState<{ id: string; value: GitSummaryState }>(() => ({ id: sessionId, value: store.get(sessionId) }));
  const subRef = useRef<GitSummarySubscription | null>(null);
  const { visible, running, mode, wsl, detached, status, cwd } = options;

  useEffect(() => {
    const sync = () => setState((prev) => {
      const value = store.get(sessionId);
      return prev.id === sessionId && prev.value === value ? prev : { id: sessionId, value };
    });
    const sub = store.subscribe(sessionId, { visible, running, mode, wsl, detached }, sync);
    subRef.current = sub;
    sync();
    return () => { sub.unsubscribe(); subRef.current = null; };
    // The demand is pushed by the effect below; re-subscribing on every change would refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, sessionId]);

  useEffect(() => {
    subRef.current?.update({ visible, running, mode, wsl, detached });
  }, [visible, running, mode, wsl, detached]);

  useEffect(() => {
    store.notify(sessionId, { status, cwd });
  }, [store, sessionId, status, cwd]);

  return state.id === sessionId ? state.value : store.get(sessionId);
}
