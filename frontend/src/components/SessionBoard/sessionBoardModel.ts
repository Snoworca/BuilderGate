// FR-SBOARD-003: the waiting sessions as the server lists them, and the words for a state and a waited time.
// FR-SBOARD-014: every open session as a row of the board, and which rows go where.
import type { MessageKey } from '../../i18n/i18n.ts';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import type { ChipTone } from '../ui/uiClasses.ts';
import type { IconName } from '../common/iconGlyphs.ts';
import type { ProgressReport, ProgressState, SessionMeta } from '../SessionMeta/sessionMetaTypes.ts';

export type WaitingState = 'waiting_input' | 'decision_pending' | 'limited' | 'failed';

export interface UsageLimit {
  /** Null when the agent did not say. */
  resetsAt: string | null;
  /** The agent waits for the reset and goes on by itself. */
  continues: boolean;
}

export interface WaitingSession {
  sessionKey: string;
  tabId: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  state: WaitingState;
  reason: string | null;
  /** The pending decision requests of the session, oldest first. */
  decisionIds: string[];
  /** For a limited session only. */
  limit: UsageLimit | null;
  issue: number | null;
  since: string;
}

export interface WaitingSessions {
  sessions: WaitingSession[];
  /** The server's clock when it answered. */
  now: string;
}

// @req FR-SBOARD-003 AC-1
export const WAITING_STATE_LOOK = {
  waiting_input: { label: 'sessionBoard.state.waitingInput', tone: 'warn', icon: 'keyboard' },
  decision_pending: { label: 'sessionBoard.state.decisionPending', tone: 'accent', icon: 'check-circle' },
  limited: { label: 'sessionBoard.state.limited', tone: 'warn', icon: 'lock' },
  failed: { label: 'sessionBoard.state.failed', tone: 'danger', icon: 'alert' },
} satisfies Record<WaitingState, { label: MessageKey; tone: ChipTone; icon: IconName }>;

const localDay = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;

// @req FR-SBOARD-004 AC-4
/** What a limited session waits for; null when the agent did not say when the limit resets. */
export function limitText(limit: UsageLimit, now: number): string | null {
  if (limit.resetsAt === null) return null;
  const resets = new Date(limit.resetsAt);
  if (resets.getTime() <= now) return limit.continues ? t('sessionBoard.limit.resetContinues') : t('sessionBoard.limit.reset');
  const time = new Intl.DateTimeFormat(activeLanguage(), {
    hour: 'numeric', minute: '2-digit', ...(localDay(resets) === localDay(new Date(now)) ? {} : { month: 'short', day: 'numeric' }),
  }).format(resets);
  return limit.continues ? t('sessionBoard.limit.continuesAt', { time }) : t('sessionBoard.limit.resetsAt', { time });
}

// @req FR-SBOARD-003 AC-3
export function waitedText(waitedMs: number): string {
  const minutes = Math.floor(waitedMs / 60_000);
  if (minutes < 1) return t('sessionBoard.waited.justNow');
  if (minutes < 60) return t('sessionBoard.waited.minutes', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('sessionBoard.waited.hoursMinutes', { hours, minutes: minutes % 60 });
  return t('sessionBoard.waited.daysHours', { days: Math.floor(hours / 24), hours: hours % 24 });
}

export interface BoardSession {
  sessionKey: string;
  name: string;
  workspaceName: string;
  cwd: string | null;
  project: { id: number; name: string } | null;
  duty: string | null;
  goal: string | null;
  progress: ProgressReport | null;
  /** Set while the server sees the session wait for the user. */
  waiting: WaitingSession | null;
}

export interface BoardSources {
  tabs: ReadonlyArray<{ sessionKey?: string; name: string; workspaceId: string; cwd: string }>;
  workspaces: ReadonlyArray<{ id: string; name: string }>;
  metas: ReadonlyMap<string, SessionMeta>;
  waiting: readonly WaitingSession[];
}

export type ProgressFilter = ProgressState | 'none';

export interface BoardFilter {
  query: string;
  /** Empty: every state. */
  states: ReadonlySet<ProgressFilter>;
}

export interface BoardGroup {
  project: { id: number; name: string } | null;
  sessions: BoardSession[];
  /** How many more of its sessions are on top, among those that need the user. */
  above: number;
}

// @req FR-SBOARD-014 AC-1
/** The tabs say which sessions are open. The waiting list can be a moment ahead of them, so its other rows come too. */
export function boardSessions({ tabs, workspaces, metas, waiting }: BoardSources): BoardSession[] {
  const workspaceNames = new Map(workspaces.map(({ id, name }) => [id, name]));
  const waitingByKey = new Map(waiting.map((session) => [session.sessionKey, session]));
  const row = (sessionKey: string, name: string, workspaceName: string, cwd: string): BoardSession => {
    const meta = metas.get(sessionKey);
    return {
      sessionKey, name, workspaceName, cwd: cwd || (meta?.cwd ?? null), project: meta?.project ?? null, duty: meta?.duty ?? null,
      goal: meta?.goal ?? null, progress: meta?.progress ?? null, waiting: waitingByKey.get(sessionKey) ?? null,
    };
  };
  const open = tabs.flatMap((tab) => (tab.sessionKey === undefined ? [] : [row(tab.sessionKey, tab.name, workspaceNames.get(tab.workspaceId) ?? '', tab.cwd)]));
  const known = new Set(open.map(({ sessionKey }) => sessionKey));
  return [...open, ...waiting.filter(({ sessionKey }) => !known.has(sessionKey)).map((session) => row(session.sessionKey, session.name, session.workspaceName, ''))];
}

// @req FR-SBOARD-014 AC-7
export function isHandProgress(state: ProgressState | undefined): state is 'blocked' | 'review' {
  return state === 'blocked' || state === 'review';
}

// @req FR-SBOARD-014 AC-1
export function needsHand(session: BoardSession): boolean {
  return session.waiting !== null || isHandProgress(session.progress?.state);
}

export function handCount(sessions: readonly BoardSession[]): number {
  return sessions.filter(needsHand).length;
}

/** The earlier of both reasons: a session that was blocked before its prompt has waited since then. */
function handSince({ waiting, progress }: BoardSession): number {
  const since = [waiting?.since, isHandProgress(progress?.state) ? progress?.reportedAt : undefined];
  return Math.min(...since.flatMap((time) => (time === undefined ? [] : [Date.parse(time)])));
}

const reportTime = ({ progress }: BoardSession) => (progress === null ? 0 : Date.parse(progress.reportedAt));
const filterOf = ({ progress }: BoardSession): ProgressFilter => progress?.state ?? 'none';

// @req FR-SBOARD-014 AC-4
export function progressCounts(sessions: readonly BoardSession[]): Record<ProgressFilter, number> {
  const counts = { in_progress: 0, blocked: 0, review: 0, done: 0, none: 0 };
  for (const session of sessions) counts[filterOf(session)] += 1;
  return counts;
}

export function isFiltering({ query, states }: BoardFilter): boolean {
  return states.size > 0 || query.trim() !== '';
}

function matches(session: BoardSession, { query, states }: BoardFilter): boolean {
  const wanted = query.trim().toLowerCase();
  return (states.size === 0 || states.has(filterOf(session)))
    && [session.name, session.cwd, session.duty, session.goal].some((text) => (text ?? '').toLowerCase().includes(wanted));
}

// @req FR-SBOARD-014 AC-1 AC-2 AC-4
export function boardView(sessions: readonly BoardSession[], filter: BoardFilter, language: string): { hand: BoardSession[]; groups: BoardGroup[] } {
  const shown = sessions.filter((session) => matches(session, filter));
  const groups = new Map<number | null, BoardGroup>();
  for (const session of shown) {
    const id = session.project?.id ?? null;
    const group = groups.get(id) ?? { project: session.project, sessions: [], above: 0 };
    groups.set(id, group);
    if (needsHand(session)) group.above += 1;
    else group.sessions.push(session);
  }
  for (const group of groups.values()) group.sessions.sort((a, b) => reportTime(b) - reportTime(a));
  const place = ({ project, sessions: rest }: BoardGroup) => (project === null ? 2 : rest.length === 0 ? 1 : 0);
  return {
    hand: shown.filter(needsHand).sort((a, b) => handSince(a) - handSince(b)),
    groups: [...groups.values()]
      .filter((group) => group.sessions.length > 0 || !isFiltering(filter))
      .sort((a, b) => place(a) - place(b) || (a.project?.name ?? '').localeCompare(b.project?.name ?? '', language)),
  };
}
