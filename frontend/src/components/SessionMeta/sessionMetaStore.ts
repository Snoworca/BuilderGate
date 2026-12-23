// The session fields and projects of this screen, in one store outside React. sessionMetaFeed.ts fills it; any component reads
// it with useSessionMeta, which asks the server for nothing.
// @req FR-SBOARD-014 AC-6
import { useSyncExternalStore } from 'react';
import type { Project, SessionMeta } from './sessionMetaTypes.ts';

export interface SessionMetaView {
  /** off: the server could not open its record file. disabled: the user switched the session board off, so nothing of it shows. */
  kind: 'loading' | 'ready' | 'off' | 'disabled';
  /** The last read failed; the rest is from the read before it. */
  failed: boolean;
  /** By sessionKey. A tab opened a moment ago can be missing: it has no fields yet. */
  sessions: ReadonlyMap<string, SessionMeta>;
  projects: readonly Project[];
}

export const NO_SESSION_META: SessionMetaView = { kind: 'loading', failed: false, sessions: new Map(), projects: [] };

let view = NO_SESSION_META;
const listeners = new Set<() => void>();

export const sessionMetaStore = {
  get: (): SessionMetaView => view,
  update: (change: (current: SessionMetaView) => SessionMetaView): void => {
    view = change(view);
    for (const listener of [...listeners]) listener();
  },
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export function useSessionMeta(): SessionMetaView {
  return useSyncExternalStore(sessionMetaStore.subscribe, sessionMetaStore.get, sessionMetaStore.get);
}

// @req FR-SBOARD-024 AC-7
export function useSessionBoardDisabled(): boolean {
  const disabled = () => view.kind === 'disabled';
  return useSyncExternalStore(sessionMetaStore.subscribe, disabled, disabled);
}
