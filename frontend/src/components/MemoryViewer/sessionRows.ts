// The rows of the sessions tab: a tab with what the session board keeps about its session, or a closed session.
// @req FR-SBOARD-016 AC-1
import { progressLabel } from '../SessionMeta/sessionProgress.ts';
import type { SessionMeta } from '../SessionMeta/sessionMetaTypes.ts';
import type { MemoryWorkspace } from './memoryViewerModel.ts';
import { closedSessionName, deletedWorkspaceName } from './memoryViewerText.ts';

export interface SessionTabInfo {
  sessionKey?: string;
  name: string;
  workspaceId: string;
  sortOrder: number;
}

export interface SessionRow {
  sessionKey: string;
  name: string;
  workspace: string;
  /** Missing for a tab opened a moment ago. */
  meta: SessionMeta | undefined;
}

/** In the order of the Workspaces, and in each of its tabs. */
export function openRows(tabs: readonly SessionTabInfo[], workspaces: readonly MemoryWorkspace[], sessions: ReadonlyMap<string, SessionMeta>): SessionRow[] {
  return workspaces.flatMap(({ id, name: workspace }) => tabs
    .filter((tab) => tab.workspaceId === id)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .flatMap(({ sessionKey, name }) => (sessionKey === undefined ? [] : [{ sessionKey, name, workspace, meta: sessions.get(sessionKey) }])));
}

/** The last closed first. The server keeps no name for a session whose tab is gone. */
export function closedRows(sessions: readonly SessionMeta[], workspaces: readonly MemoryWorkspace[]): SessionRow[] {
  const names = new Map(workspaces.map(({ id, name }) => [id, name]));
  return sessions
    .filter(({ closedAt }) => closedAt !== null)
    .sort((a, b) => Date.parse(b.closedAt ?? '') - Date.parse(a.closedAt ?? ''))
    .map((meta) => ({
      sessionKey: meta.sessionKey,
      name: closedSessionName(meta.sessionKey),
      workspace: meta.workspaceId === null ? '' : names.get(meta.workspaceId) ?? deletedWorkspaceName(meta.workspaceId),
      meta,
    }));
}

export function matchesSearch({ name, workspace, meta }: SessionRow, query: string): boolean {
  const progress = meta?.progress ? progressLabel(meta.progress.state) : '';
  const words = [name, workspace, meta?.project?.name, meta?.duty, meta?.goal, progress].join('\n');
  return words.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}
