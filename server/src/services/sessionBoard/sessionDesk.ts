// The desk of the session board: the session fields over the open tabs, their life through close, restore and a new
// sessionKey, and the browser event about what changed.
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { createDeltaBroadcaster } from './deltaBroadcaster.js';
import type { SessionBoardScheduler } from './sessionBoardFeature.js';
import { emptyMeta, SessionMetaStore, type DeskTab, type MetaChanges, type MetaField, type MetaWriter, type MetaWriteResult, type Project, type ProjectChanges, type ProjectResult, type SessionMeta, type WriteSource } from './sessionMetaStore.js';

const RECONCILE_EVERY_MS = 60_000;
const PURGE_EVERY_MS = 3_600_000;

export interface SessionDeskDeps {
  db: SqliteDatabase;
  /** The open tabs as the workspace service holds them now. */
  tabs: () => readonly DeskTab[];
  broadcast: (type: string, data: object) => void;
  scheduler: SessionBoardScheduler;
  now?: () => Date;
}

/** What agents may see: everything but the user's memo. */
export type AgentSessionMeta = Omit<SessionMeta, 'userMemo' | 'sources'> & { sources: Record<Exclude<MetaField, 'userMemo'>, WriteSource | null> };

export interface SessionDesk {
  /** For agents. undefined when no such tab is open and nothing was ever written about it. */
  get(sessionKey: string): AgentSessionMeta | undefined;
  /** With the user memo: for the signed-in user only. */
  browserGet(sessionKey: string): SessionMeta | undefined;
  /** With the user memo: for the signed-in user only. Closed sessions are included. */
  browserList(): SessionMeta[];
  write(sessionKey: string, writer: MetaWriter, changes: MetaChanges): MetaWriteResult;
  projects(): Project[];
  createProject(changes: ProjectChanges): ProjectResult;
  updateProject(id: number, changes: ProjectChanges): ProjectResult;
  inheritTab(oldTabId: string, newTabId: string): void;
  tabsRemoved(sessionKeys: readonly string[]): void;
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
  let seen = new Map<string, DeskTab>();

  const openTabs = (): Map<string, DeskTab> => {
    seen = new Map(deps.tabs().flatMap((tab) => (tab.sessionKey ? [[tab.sessionKey, tab] as const] : [])));
    return seen;
  };
  // @req FR-SBOARD-004 AC-6 AC-7
  const present = (meta: SessionMeta | undefined, tab: DeskTab | undefined): SessionMeta | undefined => {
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

  // @req DR-SBOARD-002 AC-7: also at the start, since a server restarted within the hour would never get to it.
  purge();
  const ticks = [
    deps.scheduler.every(RECONCILE_EVERY_MS, guarded('compare the session rows with the open tabs', reconcile)),
    deps.scheduler.every(PURGE_EVERY_MS, guarded('purge old rows', purge)),
  ];

  return {
    get: (sessionKey) => {
      const meta = browserGet(sessionKey);
      return meta && withoutMemo(meta);
    },
    browserGet,
    browserList: () => {
      const tabs = openTabs();
      const written = store.list();
      const known = new Set(written.map((meta) => meta.sessionKey));
      const unwritten = [...tabs.values()].filter((tab) => !known.has(tab.sessionKey!));
      return [...written.map((meta) => present(meta, tabs.get(meta.sessionKey))!), ...unwritten.map((tab) => present(undefined, tab)!)];
    },
    write: (sessionKey, writer, changes) => {
      const result = store.write(sessionKey, openTabs().get(sessionKey), writer, changes);
      if (result.ok) tell([sessionKey], result.createdProject ? [result.createdProject] : []);
      return result;
    },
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
    // @req FR-SBOARD-005 AC-2
    inheritTab: (oldTabId, newTabId) => {
      const tab = [...openTabs().values()].find((open) => open.id === newTabId);
      if (tab) tell(store.inherit(oldTabId, tab));
    },
    // @req FR-SBOARD-005 AC-1
    tabsRemoved: (sessionKeys) => {
      const closing = seen;
      tell(sessionKeys.filter((key) => store.close(key, closing.get(key)?.lastCwd ?? null)));
    },
    stop: () => {
      for (const tick of ticks) tick.stop();
      delta.stop();
    },
  };
}
