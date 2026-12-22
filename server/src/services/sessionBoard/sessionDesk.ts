// The desk of the session board: the session fields over the open tabs, their life through close, restore and a new
// sessionKey, and the browser event about what changed.
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { createAgentDesk, REPORT_CHECK_EVERY_MS, type AgentDesk, type AgentDeskDeps, type AgentDeskPorts, type OpenTab } from './agentDesk.js';
import { createDeltaBroadcaster } from './deltaBroadcaster.js';
import type { FoundRepository } from './projectRepository.js';
import { GatewayLines } from './reportRouting.js';
import type { SessionBoardScheduler } from './sessionBoardFeature.js';
import { emptyMeta, SessionMetaStore, type HistoryRow, type MergeResult, type MetaChanges, type MetaField, type MetaWriter, type MetaWriteResult, type Project, type ProjectChanges, type ProjectResult, type SessionMeta, type WriteSource } from './sessionMetaStore.js';

const RECONCILE_EVERY_MS = 60_000;
const PURGE_EVERY_MS = 3_600_000;
const HISTORY_PAGE = 50;

export interface SessionDeskDeps {
  db: SqliteDatabase;
  /** The open tabs as the workspace service holds them now. */
  tabs: () => readonly OpenTab[];
  /** The sessions that wait for a person now. */
  waiting: AgentDeskDeps['waiting'];
  ports: AgentDeskPorts;
  broadcast: (type: string, data: object) => void;
  scheduler: SessionBoardScheduler;
  /** Given when it has to outlive this desk. */
  gatewayLines?: GatewayLines;
  now?: () => Date;
}

/** What agents may see: everything but the user's memo. */
export type AgentSessionMeta = Omit<SessionMeta, 'userMemo' | 'sources'> & { sources: Record<Exclude<MetaField, 'userMemo'>, WriteSource | null> };

export type HistoryEntry = Omit<HistoryRow, 'actorSessionKey'> & { actor: { sessionKey: string; alias: string } | null };
export type HistoryResult =
  | { ok: true; entries: HistoryEntry[]; nextCursor: string | null }
  | { ok: false; code: 'SESSION_META_NOT_FOUND' | 'INVALID_VALUE' };

export interface SessionDesk {
  /** For agents. undefined when no such tab is open and nothing was ever written about it. */
  get(sessionKey: string): AgentSessionMeta | undefined;
  /** With the user memo: for the signed-in user only. */
  browserGet(sessionKey: string): SessionMeta | undefined;
  /** With the user memo: for the signed-in user only. Closed sessions are included. */
  browserList(): SessionMeta[];
  /** One page, newest first. For the signed-in user only: it holds the user memo. */
  history(sessionKey: string, cursor: unknown): HistoryResult;
  write(sessionKey: string, writer: MetaWriter, changes: MetaChanges): MetaWriteResult;
  projects(): Project[];
  createProject(changes: ProjectChanges): ProjectResult;
  updateProject(id: number, changes: ProjectChanges): ProjectResult;
  mergeProjects(id: number, intoId: unknown): MergeResult;
  /** The repository the folder of an open session is in. */
  assignRepository(sessionKey: string, repository: FoundRepository): void;
  inheritTab(oldTabId: string, newTabId: string): void;
  /** What the MCP tools of the agents use. */
  agents: AgentDesk;
  tabsRemoved(sessionKeys: readonly string[]): void;
  /** Types every waiting report whole, for a board that is being turned off. */
  handOutReports(): Promise<void>;
  stop(): void;
}

// @req IR-SBOARD-001 AC-6
function withoutMemo({ userMemo: _memo, sources: { userMemo: _source, ...sources }, ...meta }: SessionMeta): AgentSessionMeta {
  return { ...meta, sources };
}

/** Throws when the tables cannot be used, so the feature can turn itself off. */
export function createSessionDesk(deps: SessionDeskDeps): SessionDesk {
  const store = new SessionMetaStore(deps.db, deps.now);
  const delta = createDeltaBroadcaster<SessionMeta, Project>(deps.broadcast);
  let missingOnce = new Set<string>();
  // The workspace service changes a tab in place, so a tab kept here still knows its last folder after it was closed.
  let seen = new Map<string, OpenTab>();

  const openTabs = (): Map<string, OpenTab> => {
    seen = new Map(deps.tabs().flatMap((tab) => (tab.sessionKey ? [[tab.sessionKey, tab] as const] : [])));
    return seen;
  };
  // @req FR-SBOARD-019 AC-6 AC-7
  const present = (meta: SessionMeta | undefined, tab: OpenTab | undefined): SessionMeta | undefined => {
    if (!tab) return meta;
    return { ...(meta ?? emptyMeta(tab.sessionKey!)), tabId: tab.id, workspaceId: tab.workspaceId, cwd: tab.lastCwd ?? meta?.cwd ?? null };
  };
  const browserGet = (sessionKey: string) => present(store.get(sessionKey), openTabs().get(sessionKey));
  const tell = (sessionKeys: readonly string[], projects: readonly Project[] = []) => {
    delta.changed({ sessions: sessionKeys.flatMap((key) => browserGet(key) ?? []), projects });
  };

  // @req FR-SBOARD-005 AC-4 AC-5
  const reconcile = () => {
    const tabs = openTabs();
    const byId = new Map([...tabs.values()].map((tab) => [tab.id, tab]));
    const changed: string[] = [];
    const missing = new Set<string>();
    for (const row of store.openRows()) {
      if (tabs.has(row.sessionKey)) continue;
      const tab = byId.get(row.tabId);
      if (tab) changed.push(...store.rekey(row.sessionKey, tab));
      else if (!missingOnce.has(row.sessionKey)) missing.add(row.sessionKey);
      else if (store.close(row.sessionKey, null)) changed.push(row.sessionKey);
    }
    missingOnce = missing;
    for (const tab of tabs.values()) if (store.follow(tab)) changed.push(tab.sessionKey!);
    tell(changed);
  };
  const purge = () => store.purge(new Set(openTabs().keys()));
  // A tick runs outside any caller, where a throw would end the server.
  const guarded = (what: string, run: () => void) => () => {
    try {
      run();
    } catch (error) {
      console.warn(`[SessionBoard] could not ${what}:`, error);
    }
  };

  const get = (sessionKey: string) => {
    const meta = browserGet(sessionKey);
    return meta && withoutMemo(meta);
  };
  const browserList = () => {
    const tabs = openTabs();
    const written = store.list();
    const known = new Set(written.map((meta) => meta.sessionKey));
    const unwritten = [...tabs.values()].filter((tab) => !known.has(tab.sessionKey!));
    return [...written.map((meta) => present(meta, tabs.get(meta.sessionKey))!), ...unwritten.map((tab) => present(undefined, tab)!)];
  };
  const write = (sessionKey: string, writer: MetaWriter, changes: MetaChanges) => {
    const result = store.write(sessionKey, openTabs().get(sessionKey), writer, changes);
    if (result.ok) tell([sessionKey], result.changedProjects);
    return result;
  };
  // @req IR-SBOARD-002 AC-3
  const history = (sessionKey: string, cursor: unknown): HistoryResult => {
    if (cursor !== undefined && !(typeof cursor === 'string' && /^\d{1,15}$/.test(cursor))) return { ok: false, code: 'INVALID_VALUE' };
    if (!browserGet(sessionKey)) return { ok: false, code: 'SESSION_META_NOT_FOUND' };
    const found = store.history(sessionKey, cursor === undefined ? null : Number(cursor), HISTORY_PAGE + 1);
    const page = found.slice(0, HISTORY_PAGE);
    const entries = page.map(({ actorSessionKey: actor, ...row }) => ({ ...row, actor: actor === null ? null : { sessionKey: actor, alias: seen.get(actor)?.name ?? actor } }));
    return { ok: true, entries, nextCursor: found.length > page.length ? String(page[page.length - 1].id) : null };
  };
  const agents = createAgentDesk({
    db: deps.db, now: deps.now ?? (() => new Date()), tabs: openTabs, get, list: () => browserList().map(withoutMemo), write,
    // @req FR-SBOARD-005 AC-2
    keepRow: (sessionKey) => {
      if (!store.get(sessionKey)) store.write(sessionKey, openTabs().get(sessionKey), { source: 'system', sessionKey: null }, {});
    },
    waiting: deps.waiting, ports: deps.ports, gatewayLines: deps.gatewayLines ?? new GatewayLines(),
  });

  // @req DR-SBOARD-002 AC-7: also at the start, since a server restarted within the hour would never get to it.
  purge();
  const ticks = [
    deps.scheduler.every(RECONCILE_EVERY_MS, guarded('compare the session rows with the open tabs', reconcile)),
    deps.scheduler.every(PURGE_EVERY_MS, guarded('purge old rows', purge)),
    // @req FR-SBOARD-008 AC-3
    deps.scheduler.every(REPORT_CHECK_EVERY_MS, guarded('type the waiting reports', agents.flushReports)),
  ];

  return {
    get,
    browserGet,
    browserList,
    history,
    write,
    agents,
    projects: () => store.projects(),
    createProject: (changes) => {
      const result = store.createProject(changes);
      if (result.ok) tell([], [result.project]);
      return result;
    },
    updateProject: (id, changes) => {
      const result = store.updateProject(id, changes);
      // A session row shows the name of its project, so a new name changes those rows too.
      if (result.ok) tell(changes.name === undefined ? [] : store.openKeysOfProject(id), [result.project]);
      return result;
    },
    // @req FR-SBOARD-018 AC-1
    mergeProjects: (id, intoId) => {
      const result = store.mergeProjects(id, intoId);
      if (result.ok) tell(result.movedSessions, [result.project]);
      return result;
    },
    // @req FR-SBOARD-017 AC-1
    assignRepository: (sessionKey, repository) => {
      const tab = openTabs().get(sessionKey);
      if (!tab) return;
      const { sessionChanged, changedProjects } = store.assignRepository(sessionKey, tab, repository);
      tell(sessionChanged ? [sessionKey] : [], changedProjects);
    },
    // @req FR-SBOARD-005 AC-2 AC-6 AC-7
    inheritTab: (oldTabId, newTabId) => {
      const tabs = openTabs();
      const byId = new Map([...tabs.values()].map((tab) => [tab.id, tab]));
      const tab = byId.get(newTabId);
      if (!tab || byId.has(oldTabId)) return;
      const heir = store.heirOf(oldTabId);
      if (heir !== undefined && !tabs.has(heir)) tell(store.inherit(heir, tab));
    },
    // @req FR-SBOARD-005 AC-1
    tabsRemoved: (sessionKeys) => {
      agents.dropReports(sessionKeys);
      const closing = seen;
      tell(sessionKeys.filter((key) => store.close(key, closing.get(key)?.lastCwd ?? null)));
    },
    handOutReports: agents.handOutReports,
    stop: () => {
      for (const tick of ticks) tick.stop();
      delta.stop();
    },
  };
}
