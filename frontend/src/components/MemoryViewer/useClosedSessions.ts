// The closed sessions, read while the tab shows them and again whenever the store of the open ones changes: a session that
// closes leaves that store, and a reconnect reads it anew.
// @req FR-SBOARD-016 AC-1 AC-5
import { useEffect, useState } from 'react';
import { sessionMetaApi } from '../../services/api.ts';
import type { SessionMetaView } from '../SessionMeta/sessionMetaStore.ts';
import type { SessionMeta } from '../SessionMeta/sessionMetaTypes.ts';

export interface ClosedSessions {
  /** null until the first answer. */
  sessions: readonly SessionMeta[] | null;
  failure: string | null;
}

export function useClosedSessions(active: boolean, { kind, sessions }: SessionMetaView): ClosedSessions {
  const [read, setRead] = useState<ClosedSessions>({ sessions: null, failure: null });
  useEffect(() => {
    if (!active || kind !== 'ready') return undefined;
    let current = true;
    void sessionMetaApi.list({ includeClosed: true }).then((answer) => {
      if (!current) return;
      setRead((before) => (answer.ok
        ? { sessions: answer.value.filter(({ closedAt }) => closedAt !== null), failure: null }
        : { ...before, failure: answer.refusal.message }));
    });
    return () => { current = false; };
  }, [active, kind, sessions]);
  return read;
}
