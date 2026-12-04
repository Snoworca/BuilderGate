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
  /** FR-DEC-009 AC-7: the new requests broadcasts named before the first rows came; those rows announce them as arrivals. */
  namedBeforeFirstRead: readonly string[];
}

type FeedValue = { kind: 'list'; rows: DecisionListRow[] } | { kind: 'changed'; id: string; pending: number | null; created: boolean };

// @req FR-DEC-003 AC-12
/** The broadcast's id, pending count and whether it announces a new request, or null for anything else. */
function readChange(data: unknown): FeedValue | null {
  if (typeof data !== 'object' || data === null) return null;
  const { id, pending, created } = data as { id?: unknown; pending?: unknown; created?: unknown };
  if (typeof id !== 'string') return null;
  return { kind: 'changed', id, pending: Number.isInteger(pending) ? pending as number : null, created: created === true };
}

const countPending = (rows: readonly DecisionListRow[]): number => rows.filter((row) => row.status === 'pending').length;

// @req FR-DEC-003 AC-12
export function useDecisions(client: DecisionClient): DecisionsState {
  const [state, setState] = useState<DecisionsState>({ pending: 0, rows: [], namedBeforeFirstRead: [] });
  const readSeq = useRef(0);
  // @req FR-DEC-009 AC-7: null once the first rows are in the state.
  const namedEarly = useRef<string[] | null>([]);

  const applyRows = useCallback((rows: DecisionListRow[], pending: number | null) => {
    const named = namedEarly.current;
    namedEarly.current = null;
    setState((current) => ({
      rows,
      pending: pending ?? current.pending,
      namedBeforeFirstRead: named ?? current.namedBeforeFirstRead,
    }));
  }, []);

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
      applyRows(value.rows, countPending(value.rows));
      return;
    }
    if (value.created && namedEarly.current !== null) namedEarly.current = [...namedEarly.current, value.id];
    noteDecisionChanged(value.id);
    if (value.pending !== null) setState((current) => ({ ...current, pending: value.pending as number }));
    const seq = ++readSeq.current;
    void client.list().then((rows) => {
      if (rows !== null && seq === readSeq.current) applyRows(rows, null);
    }, () => {
      // The next broadcast or reconnect reads the list again.
    });
  }, [client, applyRows]);

  useServerFeed<FeedValue>({ read: readList, event: DECISIONS_CHANGED_EVENT, parse: readChange, onValue });
  return state;
}
