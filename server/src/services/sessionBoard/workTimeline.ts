// FR-SBOARD-011: the recorded stretches of a range, put together by the piece of work they belong to: who gave it, when
// it began and ended, and how much of it was work and how much was waiting.
import path from 'node:path';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import type { SessionState } from './sessionStateLog.js';

export interface PullRequestMerge {
  pr: number;
  at: string;
  branch: string;
  /** The issues of the same repository it closed. */
  issues: number[];
}

export interface TimelineSegment {
  kind: 'work' | 'wait' | 'idle';
  from: string;
  to: string;
  /** For a wait: what it waited for. */
  state?: SessionState;
  reason?: string | null;
}

export interface TimelineSession {
  sessionKey: string;
  name: string;
  open: boolean;
  workedMs: number;
  waitedMs: number;
  /** Empty for the only session of a work: they are the work's own. */
  segments: TimelineSegment[];
}

export type TimelineWorkState = 'active' | 'waiting' | 'resting' | 'merged' | 'closed';

export interface TimelineWork {
  key: string;
  /** The last folder name of the repository. */
  repo: string | null;
  issue: number | null;
  branch: string | null;
  name: string;
  state: TimelineWorkState;
  start: string;
  end: string;
  workedMs: number;
  waitedMs: number;
  segments: TimelineSegment[];
  merges: Array<{ pr: number; at: string }>;
  sessions: TimelineSession[];
}

export interface TimelineGroup {
  key: string;
  kind: 'session' | 'workspace';
  name: string;
  /** The session that gave the work, while its tab is open. */
  sessionKey: string | null;
  works: TimelineWork[];
}

export interface TimelineInput {
  from: Date;
  now: Date;
  /** The open tabs by sessionKey. */
  tabs: ReadonlyMap<string, { name: string; workspaceId: string; workspaceName: string }>;
  merges: (repo: string) => readonly PullRequestMerge[];
}

interface Row {
  id: number;
  session_key: string;
  tab_name: string;
  workspace_id: string;
  workspace_name: string | null;
  state: SessionState;
  reason: string | null;
  repo: string | null;
  issue: number | null;
  branch: string | null;
  started_at: string;
  ended_at: string | null;
}
interface Stretch { row: Row; from: number; to: number }
interface Segment { kind: TimelineSegment['kind']; from: number; to: number; state?: SessionState; reason?: string | null }

const HOUR_MS = 3_600_000;
const HANDED_BEFORE_MS = HOUR_MS;
const ANSWER_WITHIN_MS = 6 * HOUR_MS;
const AFTER_MERGE_MS = 30 * 60_000;
/** Redrawing the screen counts as work for a moment. */
const WORKED_MS = 60_000;
const ALONE_MS = HOUR_MS;
/** About how many steps wide a drawn range is; a shorter pause inside work cannot be seen. */
const DRAWN_STEPS = 500;
const PAGE_ROWS = 4_000;
/** The terminals share this thread. */
const BUSY_AT_MOST_MS = 15;

const COLUMNS = 'id, session_key, tab_name, workspace_id, workspace_name, state, reason, repo, issue, branch, started_at, ended_at';
const iso = (ms: number) => new Date(ms).toISOString();

/** A branch that many pieces of work use at once tells none of them. */
const isSharedBranch = (branch: string) => /^(?:main|master|develop|dev|trunk)$|^release\//i.test(branch);
const ownBranch = (row: Row) => (row.repo !== null && row.branch !== null && !isSharedBranch(row.branch) ? row.branch : null);

// @req FR-SBOARD-011 AC-1
function workKeyOf(row: Row): string {
  if (row.issue !== null) return `issue:${row.repo ?? ''}#${row.issue}`;
  const branch = ownBranch(row);
  return branch !== null ? `branch:${row.repo}@${branch}` : `tab:${row.session_key}`;
}

// @req FR-SBOARD-011 AC-5
/** What was going on at each moment over all the stretches: work before waiting before resting. */
function layOver(stretches: readonly Stretch[]): Segment[] {
  const edges = stretches.flatMap((stretch) => [{ at: stretch.from, stretch, begins: true }, { at: stretch.to, stretch, begins: false }]).sort((a, b) => a.at - b.at);
  const going = new Set<Stretch>();
  const segments: Segment[] = [];
  let since = 0;
  const close = (until: number) => {
    if (until <= since || going.size === 0) return;
    let top: Stretch | undefined;
    for (const stretch of going) {
      if (stretch.row.state === 'working') {
        top = stretch;
        break;
      }
      if (top === undefined || (top.row.state === 'idle' && stretch.row.state !== 'idle')) top = stretch;
    }
    const { state, reason } = top!.row;
    const next: Segment = state === 'working' ? { kind: 'work', from: since, to: until } : state === 'idle' ? { kind: 'idle', from: since, to: until } : { kind: 'wait', from: since, to: until, state, reason };
    const last = segments.at(-1);
    if (last && last.to === since && last.kind === next.kind && last.state === next.state && last.reason === next.reason) last.to = until;
    else segments.push(next);
  };
  for (const { at, stretch, begins } of edges) {
    close(at);
    since = at;
    if (begins) going.add(stretch);
    else going.delete(stretch);
  }
  return segments;
}

const clip = <T extends { from: number; to: number }>(parts: readonly T[], from: number, to: number): T[] =>
  parts.filter((part) => part.to > from && part.from < to).map((part) => ({ ...part, from: Math.max(part.from, from), to: Math.min(part.to, to) }));
const lasted = (segments: readonly Segment[], kind: Segment['kind']) => segments.reduce((sum, segment) => (segment.kind === kind ? sum + segment.to - segment.from : sum), 0);

// @req FR-SBOARD-011 AC-4 AC-6
/** Work and waits, in order, without the moments of work that stand alone: those are redrawn screens. */
function busyOf(stretches: readonly Stretch[]): Stretch[] {
  const busy = stretches.filter((stretch) => stretch.row.state !== 'idle').sort((a, b) => a.from - b.from);
  let reached = -Infinity;
  return busy.filter(({ row, from, to }, index) => {
    const alone = from - reached >= ALONE_MS && (busy[index + 1]?.from ?? Infinity) - to >= ALONE_MS;
    reached = Math.max(reached, to);
    return !alone || row.state !== 'working' || row.ended_at === null || to - from >= WORKED_MS;
  });
}

/** Without the pauses inside work that are too short to be drawn. */
function drawn(segments: readonly Segment[], stepMs: number): TimelineSegment[] {
  const kept: Segment[] = [];
  segments.forEach((segment, index) => {
    const last = kept.at(-1);
    const next = segments[index + 1];
    if (last?.kind === 'work' && segment.kind !== 'work' && segment.to - segment.from < stepMs && next?.kind === 'work' && next.from === segment.to && last.to === segment.from) last.to = segment.to;
    else if (last?.kind === 'work' && segment.kind === 'work' && segment.from - last.to < stepMs) last.to = segment.to;
    else kept.push({ ...segment });
  });
  return kept.map((segment) => ({ ...segment, from: iso(segment.from), to: iso(segment.to) }));
}

// @req FR-SBOARD-011 AC-2 AC-3
/** Who gave `session` the work it began at `beganMs`, and when. */
function createHandoffReader(db: SqliteDatabase) {
  type Given = { from_key: string; from_name: string; at: string };
  const openedBy = db.prepare("SELECT from_key, from_name, at FROM session_handoffs WHERE to_key = ? AND via = 'tab' AND at <= ? ORDER BY at DESC LIMIT 1");
  const messages = db.prepare("SELECT from_key, from_name, at FROM session_handoffs WHERE to_key = ? AND via = 'message' AND at >= ? AND at <= ? ORDER BY at DESC");
  const firstContact = db.prepare('SELECT from_key FROM session_handoffs WHERE to_key IN (?, ?) AND from_key IN (?, ?) AND at >= ? AND at < ? ORDER BY at LIMIT 1');
  const isAnswer = (session: string, message: Given) => {
    if ((openedBy.get(message.from_key, message.at) as Given | undefined)?.from_key === session) return true;
    const first = firstContact.get(session, message.from_key, session, message.from_key, iso(Date.parse(message.at) - ANSWER_WITHIN_MS), message.at) as { from_key: string } | undefined;
    return first?.from_key === session;
  };
  return (session: string, beganMs: number, within: ReadonlySet<string>): { key: string; name: string; at: number | null } | null => {
    const opener = openedBy.get(session, iso(beganMs)) as Given | undefined;
    const sent = (messages.all(session, iso(beganMs - HANDED_BEFORE_MS), iso(beganMs)) as Given[]).filter((message) => !isAnswer(session, message));
    const given = [...(opener ? [opener] : []), ...sent].filter((entry) => !within.has(entry.from_key)).sort((a, b) => b.at.localeCompare(a.at));
    if (given.length === 0) return null;
    const [{ from_key, from_name }] = given;
    const times = given.filter((entry) => entry.from_key === from_key).map((entry) => Date.parse(entry.at)).filter((at) => at >= beganMs - HANDED_BEFORE_MS);
    return { key: from_key, name: from_name, at: times.length > 0 ? Math.min(...times) : null };
  };
}

// @req FR-SBOARD-012 AC-2
function mergesOf(rows: readonly Row[], merges: TimelineInput['merges']): PullRequestMerge[] {
  const { repo, issue } = rows[0];
  if (repo === null) return [];
  const branches = new Set(rows.map(ownBranch));
  return merges(repo).filter((merge) => branches.has(merge.branch) || (issue !== null && merge.issues.includes(issue)));
}

/** Lets the terminals have their turn once this has worked for a while. */
function createBreather() {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < BUSY_AT_MOST_MS) return;
    await new Promise((resolve) => setImmediate(resolve));
    since = performance.now();
  };
}

/** The stretches that reach into the range, by work, each work in the order they began. */
async function readWorks(db: SqliteDatabase, fromMs: number, breathe: () => Promise<void>): Promise<Map<string, Row[]>> {
  const works = new Map<string, Row[]>();
  const add = (rows: Row[]) => {
    for (const row of rows) {
      const key = workKeyOf(row);
      const known = works.get(key);
      if (known) known.push(row);
      else works.set(key, [row]);
    }
  };
  const page = db.prepare(`SELECT ${COLUMNS} FROM session_state_spans WHERE ended_at >= ? AND (ended_at > ? OR id > ?) ORDER BY ended_at, id LIMIT ${PAGE_ROWS}`);
  let endedAt = iso(fromMs);
  let id = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = page.all(endedAt, endedAt, id) as Row[];
    add(rows);
    if (rows.length < PAGE_ROWS) break;
    endedAt = rows.at(-1)!.ended_at!;
    id = rows.at(-1)!.id;
    await breathe();
  }
  // In the same turn as the last page, so a stretch that ends meanwhile is neither missed nor read twice.
  add(db.prepare(`SELECT ${COLUMNS} FROM session_state_spans WHERE ended_at IS NULL ORDER BY id`).all() as Row[]);
  for (const rows of works.values()) rows.sort((a, b) => a.id - b.id);
  return works;
}

// @req FR-SBOARD-011 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6
export async function readWorkTimeline(db: SqliteDatabase, input: TimelineInput): Promise<TimelineGroup[]> {
  const fromMs = input.from.getTime();
  const nowMs = input.now.getTime();
  const breathe = createBreather();
  const works = await readWorks(db, fromMs, breathe);
  const earlierOfIssue = db.prepare(`SELECT ${COLUMNS} FROM session_state_spans WHERE repo IS ? AND issue = ? AND ended_at <= ? ORDER BY started_at, id`);
  const earlierOfBranch = db.prepare(`SELECT ${COLUMNS} FROM session_state_spans WHERE repo = ? AND branch = ? AND issue IS NULL AND ended_at <= ? ORDER BY started_at, id`);
  const giverOf = createHandoffReader(db);
  const groups = new Map<string, TimelineGroup>();
  // The view draws from the first thing done, not from the start of the range.
  let first = iso(nowMs);
  for (const rows of works.values()) for (const row of rows) if (row.state !== 'idle' && row.started_at < first) first = row.started_at;
  const stepMs = Math.max(WORKED_MS, (nowMs - Math.max(Date.parse(first), fromMs)) / DRAWN_STEPS);

  for (const [key, inRange] of works) {
    if (!inRange.some((row) => row.state !== 'idle')) continue;
    await breathe();
    const { repo, issue } = inRange[0];
    const byTab = key.startsWith('tab:');
    const earlier = byTab ? [] : (issue !== null ? earlierOfIssue.all(repo, issue, iso(fromMs)) : earlierOfBranch.all(repo, inRange[0].branch, iso(fromMs))) as Row[];
    const rows = [...earlier, ...inRange];
    const all: Stretch[] = rows.map((row) => ({ row, from: Date.parse(row.started_at), to: row.ended_at === null ? nowMs : Date.parse(row.ended_at) }));
    const stretches = byTab ? clip(all, fromMs, nowMs) : all;
    const busy = busyOf(stretches);
    if (busy.length === 0) continue;

    const began = new Map<string, number>();
    for (const { row, from } of busy) if (!began.has(row.session_key)) began.set(row.session_key, from);
    const sessionKeys = new Set(began.keys());
    let giver: ReturnType<typeof giverOf> = null;
    let startMs = Math.min(...began.values());
    for (const [session, at] of [...began].sort((a, b) => a[1] - b[1])) {
      giver = giverOf(session, at, sessionKeys);
      if (giver === null) continue;
      if (giver.at !== null && at === startMs) startMs = byTab ? Math.max(giver.at, fromMs) : giver.at;
      break;
    }

    const lastBusyMs = Math.max(...busy.map((stretch) => stretch.to));
    const merges = mergesOf(rows, input.merges).filter((merge) => Date.parse(merge.at) >= startMs).sort((a, b) => a.at.localeCompare(b.at));
    const mergedMs = merges.length > 0 ? Date.parse(merges.at(-1)!.at) : null;
    const wentOn = mergedMs !== null && busy.some((stretch) => stretch.row.state === 'working' && stretch.to - Math.max(stretch.from, mergedMs + AFTER_MERGE_MS) >= WORKED_MS);
    const openRows = inRange.filter((row) => row.ended_at === null);
    const state: TimelineWorkState = mergedMs !== null && !wentOn ? 'merged'
      : openRows.some((row) => row.state === 'working') ? 'active'
      : openRows.some((row) => row.state !== 'idle') ? 'waiting'
      : openRows.length > 0 ? 'resting' : 'closed';
    const endMs = state === 'merged' ? mergedMs! : lastBusyMs;

    const measure = (parts: readonly Stretch[]) => {
      const segments = clip(layOver(parts), startMs, endMs);
      return { workedMs: lasted(segments, 'work'), waitedMs: lasted(segments, 'wait'), segments: drawn(clip(segments, fromMs, nowMs), stepMs) };
    };
    const whole = measure(stretches);
    if (!whole.segments.some((segment) => segment.kind !== 'idle')) continue;
    const latest = rows.at(-1)!;
    const latestFirst = [...rows].reverse();
    // A tab that went on to other work has the name of that one now.
    const nameOf = (session: string) => (openRows.some((row) => row.session_key === session) ? input.tabs.get(session)?.name : undefined) ?? latestFirst.find((row) => row.session_key === session)!.tab_name;
    const work: TimelineWork = {
      key, repo: repo === null ? null : path.basename(repo), issue, branch: latestFirst.find((row) => ownBranch(row) !== null)?.branch ?? null,
      name: nameOf([...began].sort((a, b) => a[1] - b[1])[0][0]),
      state, start: iso(startMs), end: iso(endMs), ...whole,
      merges: merges.map(({ pr, at }) => ({ pr, at })),
      sessions: [...sessionKeys].map((session) => ({
        sessionKey: session, name: nameOf(session), open: input.tabs.has(session),
        ...(sessionKeys.size === 1 ? { ...whole, segments: [] } : measure(stretches.filter((stretch) => stretch.row.session_key === session))),
      })),
    };
    const giverTab = giver && input.tabs.get(giver.key);
    const group: Omit<TimelineGroup, 'works'> = giver
      ? { key: `session:${giver.key}`, kind: 'session', name: giverTab?.name ?? giver.name, sessionKey: giverTab ? giver.key : null }
      : { key: `workspace:${latest.workspace_id}`, kind: 'workspace', name: [...input.tabs.values()].find((tab) => tab.workspaceId === latest.workspace_id)?.workspaceName ?? latest.workspace_name ?? '', sessionKey: null };
    const known = groups.get(group.key);
    if (known) known.works.push(work);
    else groups.set(group.key, { ...group, works: [work] });
  }

  const latestEnd = (group: TimelineGroup) => group.works.reduce((latest, work) => (work.end > latest ? work.end : latest), '');
  for (const group of groups.values()) group.works.sort((a, b) => a.start.localeCompare(b.start) || a.key.localeCompare(b.key));
  return [...groups.values()].sort((a, b) => latestEnd(b).localeCompare(latestEnd(a)) || a.key.localeCompare(b.key));
}
