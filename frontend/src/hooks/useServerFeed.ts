// A server state the screen reads on every socket connect (GET) and keeps current by one broadcast.
// The read and the broadcast race: a read still on its way when a broadcast lands is older than it
// and is dropped. Used by the role registry (FR-MEM-014) and the memory search state (FR-MEM-022).
// @req FR-MEM-014 AC-1 AC-2 AC-3
// @req FR-MEM-022 AC-1
import { useEffect, useRef } from 'react';
import { useWebSocketActions, useWebSocketState } from '../contexts/WebSocketContext';

export interface ServerFeed<T> {
  /** The GET; null when the server has nothing to give (an older server, a 503). */
  read: () => Promise<T | null>;
  /** The broadcast's event type. */
  event: string;
  /** The broadcast's data as a value, or null to ignore it. */
  parse: (data: unknown) => T | null;
  onValue: (value: T) => void;
}

export function useServerFeed<T>(feed: ServerFeed<T>): void {
  const { registerAppEventHandler } = useWebSocketActions();
  const { status } = useWebSocketState();
  const feedRef = useRef(feed);
  const requestRef = useRef(0);

  useEffect(() => { feedRef.current = feed; });

  useEffect(() => {
    if (status !== 'connected') return;
    const request = ++requestRef.current;
    feedRef.current.read().then((value) => {
      if (value !== null && request === requestRef.current) feedRef.current.onValue(value);
    }, () => {
      // Kept as it was; the next broadcast or reconnect reads it again.
    });
  }, [status]);

  const { event } = feed;
  useEffect(() => registerAppEventHandler(event, (data) => {
    const value = feedRef.current.parse(data);
    if (value === null) return;
    requestRef.current += 1; // a read still on its way is older than this broadcast
    feedRef.current.onValue(value);
  }), [registerAppEventHandler, event]);
}
