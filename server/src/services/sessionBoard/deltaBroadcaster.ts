// IR-SBOARD-001 AC-5: tells the open browsers which rows changed, at most once per window.
export const SESSION_META_CHANGED_EVENT = 'session-meta:changed';

const WINDOW_MS = 250;

export interface ChangedRows<S, P> {
  sessions?: readonly S[];
  projects?: readonly P[];
}

export interface DeltaBroadcaster<S, P> {
  changed(rows: ChangedRows<S, P>): void;
  stop(): void;
}

// @req IR-SBOARD-001 AC-5
/** The window opens at the first change; a row that changes again in it is sent once, as it is last. */
export function createDeltaBroadcaster<S extends { sessionKey: string }, P extends { id: number }>(broadcast: (type: string, data: object) => void): DeltaBroadcaster<S, P> {
  const sessions = new Map<string, S>();
  const projects = new Map<number, P>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const send = () => {
    timer = null;
    const data = { sessions: [...sessions.values()], projects: [...projects.values()] };
    sessions.clear();
    projects.clear();
    broadcast(SESSION_META_CHANGED_EVENT, data);
  };
  return {
    changed: (rows) => {
      for (const row of rows.sessions ?? []) sessions.set(row.sessionKey, row);
      for (const row of rows.projects ?? []) projects.set(row.id, row);
      if (timer !== null || sessions.size + projects.size === 0) return;
      timer = setTimeout(send, WINDOW_MS);
      timer.unref?.();
    },
    stop: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
