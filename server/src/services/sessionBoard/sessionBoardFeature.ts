// The session board assembly: opens sessions.db, looks at the sessions on a slow tick and whenever something that
// decides a state changes, and tells the browsers when the list of waiting sessions changed.
import { FailureReports } from './failureReports.js';
import { openSessionBoardDatabase, sessionBoardDatabasePath } from './sessionBoardDatabase.js';
import { SessionStateLog, type PendingDecision, type SessionObservation, type WaitingSession } from './sessionStateLog.js';
import { readLimitNotice } from './usageLimitNotice.js';
import { createWorkLookup, issueNumberOf, type WorkLookup } from './workKey.js';

export const SESSION_BOARD_CHANGED_EVENT = 'session-board:changed';
export const SESSION_BOARD_UNAVAILABLE = 'SESSION_BOARD_UNAVAILABLE';

// @req FR-SBOARD-001 AC-3
const LOOK_EVERY_MS = 15_000;

export type SessionBoardSource = Omit<SessionObservation, 'decisions' | 'failure' | 'limit' | 'repo' | 'issue'> & { cwd: string | undefined };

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
  /** The pending decision requests of each session, by sessionKey. */
  decisions: () => ReadonlyMap<string, readonly PendingDecision[]>;
  broadcast: (type: string, data: object) => void;
  /** The bottom rows of a session's screen, or null when it has none. */
  screen: (sessionKey: string) => Promise<string | null>;
  lookup?: WorkLookup;
  now?: () => Date;
  scheduler?: SessionBoardScheduler;
  /** Changes that come together are looked at once. */
  pokeDelayMs?: number;
}

export type SessionBoardFeature =
  | { ok: true; waiting: () => WaitingSession[]; poke: () => void; tabChanged: (sessionKey: string | undefined, changes: SessionBoardTabChanges) => void; close: () => Promise<void> }
  | { ok: false; reason: string };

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
  if (!opened.ok) return opened;
  const { db } = opened;
  const { lookup = createWorkLookup(), scheduler = INTERVAL_SCHEDULER, pokeDelayMs = 200 } = deps;
  let log: SessionStateLog;
  try {
    log = new SessionStateLog(db, deps.now);
  } catch (error) {
    db.close();
    return { ok: false, reason: `sessions.db could not be used: ${error instanceof Error ? error.message : String(error)}` };
  }
  const failures = new FailureReports();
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
      return { ...seen, failure: failures.current(seen.sessionKey, seen.running), limit: limits.get(seen.sessionKey) ?? null, decisions: decisions.get(seen.sessionKey) ?? [], repo: head?.repo ?? null, issue: issueNumberOf(seen.name, head?.branch ?? null) };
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
    waiting: () => log.waiting(),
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
    close: async () => {
      closed = true;
      ticks.stop();
      if (timer !== null) clearTimeout(timer);
      await looking;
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
