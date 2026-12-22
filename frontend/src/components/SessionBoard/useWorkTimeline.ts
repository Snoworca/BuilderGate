// FR-SBOARD-023: the timeline of a range, read while it is shown: at once, every minute, and after a merge became known.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWebSocketActions, useWebSocketState } from '../../contexts/WebSocketContext';
import { sessionBoardApi } from '../../services/api';
import { rangeStart, type TimelineRange, type WorkTimeline } from './workTimelineModel.ts';

export const SESSION_TIMELINE_CHANGED_EVENT = 'session-board:timeline';
const READ_EVERY_MS = 60_000;

export interface WorkTimelineState {
  kind: 'loading' | 'ready' | 'off';
  timeline: WorkTimeline | null;
  /** The last read failed; the timeline is that of the read before it. */
  failed: boolean;
  reload: () => void;
}

const LOADING = { kind: 'loading', timeline: null, failed: false } as const;

// @req FR-SBOARD-023 AC-1 AC-6
export function useWorkTimeline(range: TimelineRange): WorkTimelineState {
  const [state, setState] = useState<Omit<WorkTimelineState, 'reload'> & { range: TimelineRange }>({ ...LOADING, range });
  const readSeq = useRef(0);
  const { registerAppEventHandler } = useWebSocketActions();
  const { status } = useWebSocketState();

  const reload = useCallback(() => {
    const seq = ++readSeq.current;
    sessionBoardApi.timeline(rangeStart(range, new Date()).toISOString()).then((timeline) => {
      if (seq !== readSeq.current) return;
      setState(timeline === null ? { kind: 'off', timeline: null, failed: false, range } : { kind: 'ready', timeline, failed: false, range });
    }, (error: unknown) => {
      if (seq !== readSeq.current) return;
      console.warn('[SessionBoard] could not read the timeline:', error);
      setState((current) => ({ ...(current.range === range ? current : LOADING), failed: true, range }));
    });
  }, [range]);

  useEffect(() => {
    if (status !== 'connected') return undefined;
    reload();
    const timer = window.setInterval(reload, READ_EVERY_MS);
    return () => {
      window.clearInterval(timer);
      readSeq.current += 1;
    };
  }, [status, reload]);
  useEffect(() => registerAppEventHandler(SESSION_TIMELINE_CHANGED_EVENT, reload), [registerAppEventHandler, reload]);
  // The other range's works are not this one's.
  return { ...(state.range === range ? state : LOADING), reload };
}
