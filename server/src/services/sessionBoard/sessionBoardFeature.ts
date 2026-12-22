// The session board assembly: opens sessions.db, looks at the sessions on a slow tick and whenever something that
// decides a state changes, and tells the browsers when the list of waiting sessions changed.
import type { AgentDeskPorts, OpenTab } from './agentDesk.js';
import { FailureReports } from './failureReports.js';
import { HandoffLog, type Handoff } from './handoffLog.js';
import { createPullRequestMerges, type PullRequestMerges } from './pullRequestMerges.js';
import type { GatewayLines } from './reportRouting.js';
import { createProjectDetection } from './projectDetection.js';
import { openSessionBoardDatabase, sessionBoardDatabasePath } from './sessionBoardDatabase.js';
import { createSessionDesk, type SessionDesk } from './sessionDesk.js';
import { SessionStateLog, type PendingDecision, type SessionObservation, type WaitingSession } from './sessionStateLog.js';
import { readLimitNotice } from './usageLimitNotice.js';
import { createWorkLookup, issueNumberOf, type WorkLookup } from './workKey.js';
import { readWorkTimeline, type TimelineGroup } from './workTimeline.js';

export const SESSION_BOARD_CHANGED_EVENT = 'session-board:changed';
export const SESSION_TIMELINE_CHANGED_EVENT = 'session-board:timeline';
export const SESSION_BOARD_UNAVAILABLE = 'SESSION_BOARD_UNAVAILABLE';
export const SESSION_BOARD_DISABLED = 'SESSION_BOARD_DISABLED';
/** Why there is no board: the file could not be opened, or the user switched it off. */
export type NoBoard = typeof SESSION_BOARD_UNAVAILABLE | typeof SESSION_BOARD_DISABLED;

// @req FR-SBOARD-001 AC-3
const LOOK_EVERY_MS = 15_000;
/** Seven days, and a day for the one that has begun. */
const LONGEST_TIMELINE_MS = 8 * 86_400_000;

export type SessionBoardSource = Omit<SessionObservation, 'decisions' | 'failure' | 'limit' | 'repo' | 'issue' | 'branch'> & { cwd: string | undefined };

/** What a changed tab may carry that decides a state or is shown. */
export interface SessionBoardTabChanges {
  awaitingInput?: unknown;
  agentStatus?: string;
  agentStatusDetail?: string;
  name?: unknown;
  workspaceId?: unknown;
}

export interface SessionBoardScheduler {
  every(ms: number, run: () => void): { stop(): void };
}

export interface SessionBoardFeatureDeps {
  /** The server working directory; sessions.db lives in its data/ folder. */
  cwd: string;
  sessions: () => readonly SessionBoardSource[];
  /** The open tabs as the workspace service holds them now, for the session fields. */
  tabs: () => readonly OpenTab[];
  /** Tells the folder of a tab when it is opened and whenever it changes. */
  onTabCwdChanged: (listener: (change: { sessionKey: string; cwd: string }) => void) => void;
  agents: AgentDeskPorts;
  /** The pending decision requests of each session, by sessionKey. */
  decisions: () => ReadonlyMap<string, readonly PendingDecision[]>;
  broadcast: (type: string, data: object) => void;
  /** The bottom rows of a session's screen, or null when it has none. */
  screen: (sessionKey: string) => Promise<string | null>;
  lookup?: WorkLookup;
  merges?: (onNews: () => void) => PullRequestMerges;
  gatewayLines?: GatewayLines;
  now?: () => Date;
  scheduler?: SessionBoardScheduler;
  /** Changes that come together are looked at once. */
  pokeDelayMs?: number;
}

export type SessionBoardFeature =
  | {
    ok: true;
    desk: SessionDesk;
    waiting: () => WaitingSession[];
    timeline: (from: Date) => Promise<{ from: string; now: string; groups: TimelineGroup[] }>;
    /** Never throws: a hand-over that cannot be kept must not fail the tool that made it. */
    handedOver: (handoff: Handoff) => void;
    poke: () => void;
    tabChanged: (sessionKey: string | undefined, changes: SessionBoardTabChanges) => void;
    /** handOutReports: the board is switched off, so what waits for a busy session is typed whole now. */
    close: (options?: { handOutReports?: boolean }) => Promise<void>;
  }
  | { ok: false; code: NoBoard; reason: string };

// @req FR-SBOARD-024 AC-3
export const SESSION_BOARD_OFF: SessionBoardFeature = Object.freeze({ ok: false, code: SESSION_BOARD_DISABLED, reason: 'The session board is switched off on this server (Settings).' });

const INTERVAL_SCHEDULER: SessionBoardScheduler = {
  every: (ms, run) => {
    const timer = setInterval(run, ms);
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
  },
};

// @req DR-SBOARD-001 AC-1 AC-2
// @req FR-SBOARD-001 AC-3
// @req FR-SBOARD-003 AC-3
export async function startSessionBoardFeature(deps: SessionBoardFeatureDeps): Promise<SessionBoardFeature> {
  const opened = await openSessionBoardDatabase(sessionBoardDatabasePath(deps.cwd));
  if (!opened.ok) return { ok: false, code: SESSION_BOARD_UNAVAILABLE, reason: opened.reason };
  const { db } = opened;
  const { lookup = createWorkLookup(), scheduler = INTERVAL_SCHEDULER, pokeDelayMs = 200 } = deps;
  let log: SessionStateLog;
  let desk: SessionDesk;
  try {
    log = new SessionStateLog(db, deps.now);
    // @req DR-SBOARD-002 AC-2
    desk = createSessionDesk({ db, tabs: deps.tabs, waiting: () => log.waiting(), ports: deps.agents, broadcast: deps.broadcast, scheduler, now: deps.now, gatewayLines: deps.gatewayLines });
  } catch (error) {
    db.close();
    return { ok: false, code: SESSION_BOARD_UNAVAILABLE, reason: `sessions.db could not be used: ${error instanceof Error ? error.message : String(error)}` };
  }
  // @req FR-SBOARD-017 AC-1 AC-7
  const detection = createProjectDetection({ assign: desk.assignRepository });
  deps.onTabCwdChanged(({ sessionKey, cwd }) => { void detection.look(sessionKey, cwd); });
  for (const tab of deps.tabs()) if (tab.sessionKey && tab.lastCwd) void detection.look(tab.sessionKey, tab.lastCwd);
  const failures = new FailureReports();
  const now = deps.now ?? (() => new Date());
  const handoffs = new HandoffLog(db, now);
  const createMerges = deps.merges ?? ((onNews: () => void) => createPullRequestMerges({ onNews }));
  const merges = createMerges(() => { if (!closed) deps.broadcast(SESSION_TIMELINE_CHANGED_EVENT, {}); });
  let closed = false;
  let looking: Promise<void> | null = null;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  // @req FR-SBOARD-004 AC-1
  const limitOf = async (sessionKey: string) => {
    try {
      const screen = await deps.screen(sessionKey);
      return screen === null ? null : readLimitNotice(screen);
    } catch {
      return null;
    }
  };
  const lookOnce = async () => {
    // The repositories and the screens are read first, so the states are taken at one moment right before they are written.
    const agents = deps.sessions().filter((seen) => seen.agent);
    const [heads, limits] = await Promise.all([
      Promise.all(agents.map(async (seen) => [seen.sessionKey, await lookup(seen.cwd)] as const)).then((read) => new Map(read)),
      Promise.all(agents.filter((seen) => !seen.running).map(async (seen) => [seen.sessionKey, await limitOf(seen.sessionKey)] as const)).then((read) => new Map(read)),
    ]);
    if (closed) return;
    const decisions = deps.decisions();
    const sessions = deps.sessions();
    failures.keepOnly(new Set(sessions.map((seen) => seen.sessionKey)));
    const changed = log.observe(sessions.map(({ cwd: _cwd, ...seen }) => {
      const head = heads.get(seen.sessionKey) ?? null;
      return { ...seen, failure: failures.current(seen.sessionKey, seen.running), limit: limits.get(seen.sessionKey) ?? null, decisions: decisions.get(seen.sessionKey) ?? [], repo: head?.repo ?? null, branch: head?.branch ?? null, issue: issueNumberOf(seen.name, head?.branch ?? null) };
    }));
    if (changed) deps.broadcast(SESSION_BOARD_CHANGED_EVENT, {});
  };
  const look = () => {
    if (closed) return;
    if (looking !== null) {
      again = true;
      return;
    }
    looking = lookOnce()
      .catch((error) => console.warn('[SessionBoard] could not record the session states:', error))
      .finally(() => {
        looking = null;
        if (again) {
          again = false;
          look();
        }
      });
  };
  const poke = () => {
    if (closed || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      look();
    }, pokeDelayMs);
    timer.unref?.();
  };

  const ticks = scheduler.every(LOOK_EVERY_MS, look);
  look();
  return {
    ok: true,
    desk,
    waiting: () => log.waiting(),
    // @req FR-SBOARD-021 AC-6
    // @req FR-SBOARD-022 AC-3
    timeline: async (wanted) => {
      const until = now();
      const from = new Date(Math.min(until.getTime(), Math.max(wanted.getTime(), until.getTime() - LONGEST_TIMELINE_MS)));
      const repos = new Set<string>();
      const tabs = new Map(deps.sessions().map(({ sessionKey, name, workspaceId, workspaceName }) => [sessionKey, { name, workspaceId, workspaceName }]));
      const groups = await readWorkTimeline(db, { from, now: until, tabs, merges: (repo) => { repos.add(repo); return merges.known(repo); } });
      merges.ask([...repos]);
      return { from: from.toISOString(), now: until.toISOString(), groups };
    },
    // @req FR-SBOARD-020 AC-3
    handedOver: (handoff) => {
      if (closed) return;
      try {
        handoffs.record(handoff);
      } catch (error) {
        console.warn('[SessionBoard] could not record a hand-over:', error);
      }
    },
    poke,
    // @req FR-SBOARD-001 AC-3 AC-6
    tabChanged: (sessionKey, changes) => {
      if (sessionKey && changes.agentStatus !== undefined) {
        // Only what this report said: the tab keeps the text of an earlier one.
        if (changes.agentStatus === 'failed') failures.report(sessionKey, changes.agentStatusDetail ?? '');
        else failures.withdraw(sessionKey);
      }
      if ('awaitingInput' in changes || 'agentStatus' in changes || 'name' in changes || 'workspaceId' in changes) poke();
    },
    close: async ({ handOutReports = false } = {}) => {
      closed = true;
      detection.stop();
      desk.stop();
      merges.stop();
      ticks.stop();
      if (timer !== null) clearTimeout(timer);
      // @req FR-SBOARD-024 AC-6
      const handedOut = handOutReports ? desk.handOutReports().catch((error) => console.warn('[SessionBoard] could not hand out the waiting reports:', error)) : undefined;
      await looking;
      await handedOut;
      try {
        log.stop();
      } catch (error) {
        // The next start ends the open stretches at the last look instead; the rest of the shutdown goes on.
        console.warn('[SessionBoard] could not end the open stretches:', error);
      }
      db.close();
    },
  };
}
