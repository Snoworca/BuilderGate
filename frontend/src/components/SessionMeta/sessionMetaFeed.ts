// Fills sessionMetaStore: a read on every socket connect, then the session-meta:changed broadcast and the answers to this
// screen's own writes. useSessionMetaFeed runs once, in App.
// @req FR-SBOARD-014 AC-6
import { useEffect } from 'react';
import { useWebSocketActions, useWebSocketState } from '../../contexts/WebSocketContext';
import { sessionMetaApi } from '../../services/api.ts';
import { NO_SESSION_META, sessionMetaStore, type SessionMetaView } from './sessionMetaStore.ts';
import type { Project, SessionMeta, SessionMetaAnswer, SessionMetaChanges } from './sessionMetaTypes.ts';

export const SESSION_META_CHANGED_EVENT = 'session-meta:changed';
/** The user switched the session board off or on (FR-SBOARD-024 AC-7). */
export const SESSION_BOARD_SWITCHED_EVENT = 'session-board:switched';

const WITHOUT_BOARD: Record<string, SessionMetaView['kind']> = { SESSION_BOARD_UNAVAILABLE: 'off', SESSION_BOARD_DISABLED: 'disabled' };

let sessionReads = 0;
let projectReads = 0;
let reading = false;
/** What changed while a read is on its way: newer than its answer. */
let changedSinceRead: SessionMeta[] = [];

function withChanges(sessions: ReadonlyMap<string, SessionMeta>, changed: readonly SessionMeta[]): ReadonlyMap<string, SessionMeta> {
  const next = new Map(sessions);
  for (const session of changed) {
    if (session.closedAt === null) next.set(session.sessionKey, session);
    else next.delete(session.sessionKey);
  }
  return next;
}

function applySessions(changed: readonly SessionMeta[]): void {
  if (changed.length === 0) return;
  if (reading) changedSinceRead.push(...changed);
  if (sessionMetaStore.get().kind === 'disabled') return;
  sessionMetaStore.update((view) => ({ ...view, sessions: withChanges(view.sessions, changed) }));
}

// @req FR-SBOARD-018 AC-5
/** Reads the projects again, for counts that are right now; answers whether that worked. */
export async function reloadProjects(): Promise<boolean> {
  const read = ++projectReads;
  const answer = await sessionMetaApi.projects();
  if (answer.ok && read === projectReads) sessionMetaStore.update((view) => ({ ...view, projects: answer.value }));
  return answer.ok;
}

/** Reads everything again. */
export async function reloadSessionMeta(): Promise<void> {
  const read = ++sessionReads;
  changedSinceRead = [];
  reading = true;
  const [sessions, projectsRead] = await Promise.all([sessionMetaApi.list(), reloadProjects()]);
  if (read !== sessionReads) return;
  reading = false;
  if (sessions.ok) {
    const open = withChanges(new Map(), [...sessions.value, ...changedSinceRead]);
    sessionMetaStore.update((view) => ({ ...view, kind: 'ready', failed: !projectsRead, sessions: open }));
  } else {
    const kind = WITHOUT_BOARD[sessions.refusal.code ?? ''];
    sessionMetaStore.update((view) => (kind ? { ...NO_SESSION_META, kind } : { ...view, failed: true }));
  }
}

/** Writes the fields of one session and shows the answer at once, before the broadcast comes. */
export async function saveSessionMeta(sessionKey: string, changes: SessionMetaChanges): Promise<SessionMetaAnswer<SessionMeta>> {
  const answer = await sessionMetaApi.update(sessionKey, changes);
  if (answer.ok) applySessions([answer.value]);
  return answer;
}

function onChanged(data: unknown): void {
  const { sessions = [], projects = [] } = (data ?? {}) as { sessions?: SessionMeta[]; projects?: Project[] };
  applySessions(sessions);
  // A project that a merge removed is in no event, so only the whole list tells which are left.
  if (projects.length > 0) void reloadProjects();
}

export function useSessionMetaFeed(): void {
  const { registerAppEventHandler } = useWebSocketActions();
  const { status } = useWebSocketState();
  useEffect(() => {
    if (status === 'connected') void reloadSessionMeta();
  }, [status]);
  useEffect(() => registerAppEventHandler(SESSION_META_CHANGED_EVENT, onChanged), [registerAppEventHandler]);
  // @req FR-SBOARD-024 AC-7
  useEffect(() => registerAppEventHandler(SESSION_BOARD_SWITCHED_EVENT, () => { void reloadSessionMeta(); }), [registerAppEventHandler]);
}
