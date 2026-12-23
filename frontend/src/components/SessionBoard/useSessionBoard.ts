// FR-SBOARD-003 AC-3 AC-5: the waiting sessions, read on every socket connect and after each session-board:changed.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useWebSocketActions, useWebSocketState } from '../../contexts/WebSocketContext';
import { sessionBoardApi } from '../../services/api';
import { SESSION_BOARD_SWITCHED_EVENT } from '../SessionMeta/sessionMetaFeed.ts';
import { sessionMetaStore } from '../SessionMeta/sessionMetaStore.ts';
import { boardSessions, handCount, type BoardSources, type WaitingSession } from './sessionBoardModel.ts';

export const SESSION_BOARD_CHANGED_EVENT = 'session-board:changed';

export interface SessionBoardState {
  kind: 'loading' | 'ready' | 'off';
  sessions: readonly WaitingSession[];
  /** The last read failed; the sessions are those of the read before it. */
  failed: boolean;
  /** Server clock minus this computer's clock. */
  clockOffsetMs: number;
  reload: () => void;
}

// @req FR-SBOARD-003 AC-3 AC-5
export function useSessionBoard(): SessionBoardState {
  const [state, setState] = useState<Omit<SessionBoardState, 'reload'>>({ kind: 'loading', sessions: [], failed: false, clockOffsetMs: 0 });
  const readSeq = useRef(0);
  const { registerAppEventHandler } = useWebSocketActions();
  const { status } = useWebSocketState();

  const reload = useCallback(() => {
    const seq = ++readSeq.current;
    sessionBoardApi.waiting().then((answer) => {
      if (seq !== readSeq.current) return;
      setState(answer === null
        ? { kind: 'off', sessions: [], failed: false, clockOffsetMs: 0 }
        : { kind: 'ready', sessions: answer.sessions, failed: false, clockOffsetMs: Date.parse(answer.now) - Date.now() });
    }, (error: unknown) => {
      if (seq !== readSeq.current) return;
      console.warn('[SessionBoard] could not read the waiting sessions:', error);
      setState((current) => ({ ...current, failed: true }));
    });
  }, []);

  useEffect(() => {
    if (status === 'connected') reload();
  }, [status, reload]);
  useEffect(() => registerAppEventHandler(SESSION_BOARD_CHANGED_EVENT, reload), [registerAppEventHandler, reload]);
  // @req FR-SBOARD-024 AC-7
  useEffect(() => registerAppEventHandler(SESSION_BOARD_SWITCHED_EVENT, reload), [registerAppEventHandler, reload]);
  return { ...state, reload };
}

// @req FR-SBOARD-014 AC-1
/** How many sessions need the user. A number, so App draws again only when it changes and not with every report. */
export function useHandCount(waiting: readonly WaitingSession[], tabs: BoardSources['tabs']): number {
  const count = () => handCount(boardSessions({ tabs, workspaces: [], metas: sessionMetaStore.get().sessions, waiting }));
  return useSyncExternalStore(sessionMetaStore.subscribe, count, count);
}
