// FR-SBOARD-001: turns what the server sees of each session into stretches of one state, kept in sessions.db, and
// answers which open stretches need the user's hand (FR-SBOARD-003).
import { inTransaction, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import { limitResetAt, type LimitNotice } from './usageLimitNotice.js';

export type SessionState = 'working' | 'idle' | 'waiting_input' | 'decision_pending' | 'limited' | 'failed';
type SpanEnd = 'changed' | 'gone' | 'server-stop' | 'unobserved';

export interface PendingDecision {
  id: string;
  title: string;
  createdAt: string;
}

export interface SessionObservation {
  sessionKey: string;
  tabId: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  /** An agent runs in it; a plain shell is not logged. */
  agent: boolean;
  running: boolean;
  awaitingInput: boolean;
  /** What the agent said when it reported a failure; null when it did not. */
  failure: string | null;
  /** The usage limit notice on the screen of a stopped session. */
  limit: LimitNotice | null;
  decisions: readonly PendingDecision[];
  repo: string | null;
  issue: number | null;
  branch: string | null;
}

export interface WaitingSession {
  sessionKey: string;
  tabId: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  state: SessionState;
  reason: string | null;
  decisionIds: string[];
  /** For a limited session: when the limit resets, null when the notice does not say. */
  limit: { resetsAt: string | null; continues: boolean } | null;
  issue: number | null;
  since: string;
}

interface OpenSpan {
  id: number;
  state: SessionState;
  reason: string | null;
  resetsAt: string | null;
  repo: string | null;
  issue: number | null;
  branch: string | null;
}

// @req FR-SBOARD-011 AC-7
/** The states that need the user, each with its flag in the board of the agents: a state added here is in both. */
export const NEEDS_HAND = {
  waiting_input: 'awaitingInput', decision_pending: 'decisionPending', limited: 'limited', failed: 'failed',
} as const satisfies Partial<Record<SessionState, string>>;
const UNOBSERVED_MS = 2 * 60_000;
/** A limit of the next day with the same time is met at most five hours before it resets. */
const SAME_LIMIT_MS = 19 * 3_600_000;
const WORKED_MS = 60_000;
const DAY_MS = 86_400_000;
const KEEP_DAYS = 90;

const oldestFirst = (decisions: readonly PendingDecision[]) => [...decisions].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

// @req FR-SBOARD-001 AC-1
// @req FR-SBOARD-004 AC-1 AC-2
export function classifySession(seen: SessionObservation): { state: SessionState; reason: string | null } {
  if (seen.awaitingInput) return { state: 'waiting_input', reason: null };
  if (seen.running) return { state: 'working', reason: null };
  const [decision] = oldestFirst(seen.decisions);
  if (decision) return { state: 'decision_pending', reason: `${decision.id} ${decision.title}` };
  if (seen.limit) return { state: 'limited', reason: seen.limit.text };
  if (seen.failure !== null) return { state: 'failed', reason: seen.failure || null };
  return { state: 'idle', reason: null };
}

export class SessionStateLog {
  private readonly open = new Map<string, OpenSpan>();
  /** Since when each session is in its state; a stretch cut by a gap or by another issue number does not restart it. */
  private readonly stateSince = new Map<string, { state: SessionState; at: string }>();
  private lastSeenAt: number | null = null;
  private prunedAt = Number.NEGATIVE_INFINITY;
  private waitingRows: WaitingSession[] = [];

  constructor(private readonly db: SqliteDatabase, private readonly now: () => Date = () => new Date()) {
    // @req FR-SBOARD-001 AC-5: a server that died left its stretches open; they end where it last looked.
    const clock = db.prepare('SELECT last_seen_at FROM session_board_clock WHERE id = 1').get() as { last_seen_at: string } | undefined;
    // Run without a clock too: a file whose stretches cannot be written must not start.
    this.endAll(clock?.last_seen_at ?? this.now().toISOString(), 'unobserved');
  }

  /** Longest wait first. */
  waiting(): WaitingSession[] {
    return this.waitingRows;
  }

  // @req FR-SBOARD-001 AC-2 AC-4 AC-5
  /** One look at every open session; answers whether the waiting list changed. */
  observe(sessions: readonly SessionObservation[]): boolean {
    const nowMs = this.now().getTime();
    const at = new Date(nowMs).toISOString();
    const agents = sessions.filter((seen) => seen.agent);
    try {
      inTransaction(this.db, () => {
        if (this.lastSeenAt !== null && nowMs - this.lastSeenAt > UNOBSERVED_MS) this.endAll(new Date(this.lastSeenAt).toISOString(), 'unobserved');
        const here = new Set(agents.map((seen) => seen.sessionKey));
        for (const [key, span] of this.open) if (!here.has(key)) this.end(key, span, at, 'gone');
        for (const seen of agents) this.look(seen, at);
        this.db.prepare('INSERT INTO session_board_clock (id, last_seen_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET last_seen_at = excluded.last_seen_at').run(at);
        this.prune(nowMs);
      });
    } catch (error) {
      this.reload();
      throw error;
    }
    this.lastSeenAt = nowMs;
    this.noteSince(agents, at);
    const before = JSON.stringify(this.waitingRows);
    this.waitingRows = this.readWaiting(agents);
    return JSON.stringify(this.waitingRows) !== before;
  }

  // @req FR-SBOARD-003 AC-6
  private noteSince(agents: readonly SessionObservation[], at: string): void {
    const here = new Set(agents.map((seen) => seen.sessionKey));
    for (const key of this.stateSince.keys()) if (!here.has(key)) this.stateSince.delete(key);
    for (const key of here) {
      const state = this.open.get(key)!.state;
      if (this.stateSince.get(key)?.state !== state) this.stateSince.set(key, { state, at });
    }
  }

  // @req FR-SBOARD-001 AC-5
  stop(): void {
    this.endAll(this.now().toISOString(), 'server-stop');
  }

  private look(seen: SessionObservation, at: string): void {
    const next = classifySession(seen);
    const span = this.open.get(seen.sessionKey);
    // @req FR-SBOARD-002 AC-5
    // @req DR-SBOARD-010 AC-4: a value not found this time does not take away the one already known.
    const otherWork = span !== undefined
      && (['issue', 'repo', 'branch'] as const).some((field) => span[field] !== null && seen[field] !== null && span[field] !== seen[field]);
    if (span && span.state === next.state && !otherWork) {
      const issue = span.issue ?? seen.issue;
      const repo = span.repo ?? seen.repo;
      const branch = span.branch ?? seen.branch;
      if (issue === span.issue && repo === span.repo && branch === span.branch && next.reason === span.reason) return;
      const resetsAt = next.reason === span.reason ? span.resetsAt : this.resetsAt(seen.sessionKey, next, at);
      this.db.prepare('UPDATE session_state_spans SET reason = ?, resets_at = ?, repo = ?, issue = ?, branch = ? WHERE id = ?').run(next.reason, resetsAt, repo, issue, branch, span.id);
      this.open.set(seen.sessionKey, { ...span, reason: next.reason, resetsAt, repo, issue, branch });
      return;
    }
    if (span) this.end(seen.sessionKey, span, at, 'changed');
    const { repo, issue, branch } = this.workOf(seen, span, otherWork);
    const resetsAt = this.resetsAt(seen.sessionKey, next, at);
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO session_state_spans
      (session_key, tab_name, workspace_id, workspace_name, state, reason, resets_at, repo, issue, branch, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(seen.sessionKey, seen.name, seen.workspaceId, seen.workspaceName, next.state, next.reason, resetsAt, repo, issue, branch, at);
    this.open.set(seen.sessionKey, { id: Number(lastInsertRowid), ...next, resetsAt, repo, issue, branch });
  }

  // @req DR-SBOARD-010 AC-4
  /** The work of a new stretch. A folder that could not be read, or a head detached by a rebase, is still on the work before it. */
  private workOf(seen: SessionObservation, before: OpenSpan | undefined, otherWork: boolean): Pick<OpenSpan, 'repo' | 'issue' | 'branch'> {
    const { repo, issue, branch } = seen;
    if (!before) return { repo, issue, branch };
    if (otherWork) return { repo: repo ?? before.repo, issue, branch };
    const unread = (repo === null && before.repo !== null) || (branch === null && before.branch !== null);
    return unread ? { repo: repo ?? before.repo, issue: issue ?? before.issue, branch: branch ?? before.branch } : { repo, issue, branch };
  }

  // @req FR-SBOARD-004 AC-3
  private resetsAt(key: string, next: { state: SessionState; reason: string | null }, at: string): string | null {
    if (next.state !== 'limited' || next.reason === null) return null;
    // The notice names a time of day, so the same notice seen again after its reset would read as the next day's.
    const before = this.db.prepare("SELECT id, resets_at FROM session_state_spans WHERE session_key = ? AND state = 'limited' AND reason = ? ORDER BY id DESC LIMIT 1").get(key, next.reason) as
      { id: number; resets_at: string | null } | undefined;
    if (before?.resets_at && (Date.parse(at) < Date.parse(before.resets_at) + SAME_LIMIT_MS || !this.workedSince(key, before.id))) return before.resets_at;
    return limitResetAt(next.reason, new Date(at))?.toISOString() ?? null;
  }

  /** Redrawing the screen counts as work for a moment, so only a longer stretch does here. */
  private workedSince(key: string, spanId: number): boolean {
    const stretches = this.db.prepare("SELECT started_at, ended_at FROM session_state_spans WHERE session_key = ? AND id > ? AND state = 'working' AND ended_at IS NOT NULL").all(key, spanId) as
      Array<{ started_at: string; ended_at: string }>;
    return stretches.some((stretch) => Date.parse(stretch.ended_at) - Date.parse(stretch.started_at) >= WORKED_MS);
  }

  private end(key: string, span: OpenSpan, at: string, reason: SpanEnd): void {
    this.db.prepare('UPDATE session_state_spans SET ended_at = max(started_at, ?), end_reason = ? WHERE id = ?').run(at, reason, span.id);
    this.open.delete(key);
  }

  private endAll(at: string, reason: SpanEnd): void {
    this.db.prepare('UPDATE session_state_spans SET ended_at = max(started_at, ?), end_reason = ? WHERE ended_at IS NULL').run(at, reason);
    this.open.clear();
  }

  /** After a rolled back look, the open stretches are again what the file says. */
  private reload(): void {
    this.open.clear();
    const rows = this.db.prepare('SELECT id, session_key, state, reason, resets_at AS resetsAt, repo, issue, branch FROM session_state_spans WHERE ended_at IS NULL').all() as Array<{
      id: number; session_key: string; state: SessionState; reason: string | null; resetsAt: string | null; repo: string | null; issue: number | null; branch: string | null;
    }>;
    for (const { session_key, ...row } of rows) this.open.set(session_key, row);
  }

  // @req DR-SBOARD-001 AC-4
  // @req DR-SBOARD-010 AC-3
  private prune(nowMs: number): void {
    if (nowMs - this.prunedAt < DAY_MS) return;
    const before = new Date(nowMs - KEEP_DAYS * DAY_MS).toISOString();
    this.db.prepare('DELETE FROM session_state_spans WHERE ended_at < ?').run(before);
    this.db.prepare('DELETE FROM session_handoffs WHERE at < ?').run(before);
    this.prunedAt = nowMs;
  }

  // @req FR-SBOARD-003 AC-1
  private readWaiting(agents: readonly SessionObservation[]): WaitingSession[] {
    return agents.flatMap((seen) => {
      const span = this.open.get(seen.sessionKey);
      if (!span || !Object.hasOwn(NEEDS_HAND, span.state)) return [];
      const decisions = span.state === 'decision_pending' ? oldestFirst(seen.decisions) : [];
      return [{
        sessionKey: seen.sessionKey, tabId: seen.tabId, name: seen.name, workspaceId: seen.workspaceId, workspaceName: seen.workspaceName,
        state: span.state, reason: span.reason, decisionIds: decisions.map((decision) => decision.id), issue: span.issue,
        limit: span.state === 'limited' ? { resetsAt: span.resetsAt, continues: seen.limit?.continues ?? false } : null,
        // The user has been asked since the request was made, even when the agent went on working for a while.
        since: decisions[0]?.createdAt ?? this.stateSince.get(seen.sessionKey)!.at,
      }];
    }).sort((a, b) => a.since.localeCompare(b.since) || a.sessionKey.localeCompare(b.sessionKey));
  }
}
