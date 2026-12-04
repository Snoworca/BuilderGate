// FR-DEC-003 AC-12: the decision requests as the screen knows them, kept current by the
// decisions:changed broadcast through useServerFeed. Each broadcast, and each socket connect, also
// makes an open window reread its request by REST (decisionWindowStore), since the broadcast carries
// only the id and a broadcast sent while the socket was down is missed.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWebSocketState } from '../../contexts/WebSocketContext';
import { useServerFeed } from '../../hooks/useServerFeed.ts';
import type { DecisionClient, DecisionListRow } from './decisionModel.ts';
import { noteDecisionChanged, rereadOpenDecisions } from './decisionWindowStore.ts';

export const DECISIONS_CHANGED_EVENT = 'decisions:changed';

export interface DecisionsState {
  /** The requests still waiting for the user. */
  pending: number;
  rows: readonly DecisionListRow[];
}

type FeedValue = { kind: 'list'; rows: DecisionListRow[] } | { kind: 'changed'; id: string; pending: number | null };

// @req FR-DEC-003 AC-12
/** The broadcast's id and pending count, or null for anything else. */
function readChange(data: unknown): FeedValue | null {
  if (typeof data !== 'object' || data === null) return null;
  const { id, pending } = data as { id?: unknown; pending?: unknown };
  if (typeof id !== 'string') return null;
  return { kind: 'changed', id, pending: Number.isInteger(pending) ? pending as number : null };
}

const countPending = (rows: readonly DecisionListRow[]): number => rows.filter((row) => row.status === 'pending').length;

// @req FR-DEC-003 AC-12
export function useDecisions(client: DecisionClient): DecisionsState {
  const [state, setState] = useState<DecisionsState>({ pending: 0, rows: [] });
  const readSeq = useRef(0);

  // @req FR-DEC-003 AC-10 AC-12: on every socket connect an open window rereads its request, as the feed reads the list.
  const { status } = useWebSocketState();
  useEffect(() => {
    if (status === 'connected') rereadOpenDecisions();
  }, [status]);

  const readList = useCallback(async (): Promise<FeedValue | null> => {
    const rows = await client.list();
    return rows === null ? null : { kind: 'list', rows };
  }, [client]);

  const onValue = useCallback((value: FeedValue) => {
    if (value.kind === 'list') {
      setState({ rows: value.rows, pending: countPending(value.rows) });
      return;
    }
    noteDecisionChanged(value.id);
    if (value.pending !== null) setState((current) => ({ ...current, pending: value.pending as number }));
    const seq = ++readSeq.current;
    void client.list().then((rows) => {
      if (rows !== null && seq === readSeq.current) setState((current) => ({ ...current, rows }));
    }, () => {
      // The next broadcast or reconnect reads the list again.
    });
  }, [client]);

  useServerFeed<FeedValue>({ read: readList, event: DECISIONS_CHANGED_EVENT, parse: readChange, onValue });
  return state;
}
