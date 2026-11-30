// #287: how the memory and the role registry see tabs. Reads the live workspace state on every call,
// so a rename, a restart (new session id) or a close shows at once.
import type { WorkspaceState } from '../../types/workspace.types.js';
import type { RoleTab } from './RoleRegistry.js';

export interface WorkspaceTabLookup {
  /** The tab holding sessionKey now; a stopped tab counts (FR-MEM-012 AC-8). */
  tabOf(sessionKey: string): RoleTab | undefined;
  workspaceExists(workspaceId: string): boolean;
  /** FR-MEM-012 AC-2: every sessionKey that has a tab, for the periodic check. */
  openSessionKeys(): Set<string>;
}

export function createWorkspaceTabLookup(getState: () => Pick<WorkspaceState, 'workspaces' | 'tabs'>): WorkspaceTabLookup {
  return {
    tabOf: (sessionKey) => {
      const state = getState();
      const tab = state.tabs.find((entry) => entry.sessionKey === sessionKey);
      if (!tab) return undefined;
      return {
        alias: tab.name,
        workspaceId: tab.workspaceId,
        workspaceName: state.workspaces.find((workspace) => workspace.id === tab.workspaceId)?.name ?? '',
        currentSessionId: tab.sessionId ?? null,
      };
    },
    workspaceExists: (workspaceId) => getState().workspaces.some((workspace) => workspace.id === workspaceId),
    openSessionKeys: () => new Set(getState().tabs.map((tab) => tab.sessionKey).filter((key): key is string => Boolean(key))),
  };
}
