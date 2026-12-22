import type { Workspace, WorkspaceTab } from '../../types/workspace.types.js';
import type { ExternalSession } from './externalSessionApi.js';

/** The open tabs as the external API knows them. getSession answers nothing once the terminal is gone. */
export function externalSessionsOf(
  state: { tabs: readonly WorkspaceTab[]; workspaces: ReadonlyArray<Pick<Workspace, 'id' | 'name'>> },
  getSession: (sessionId: string) => { lastActiveAt: string } | null | undefined,
): ExternalSession[] {
  const workspaceNames = new Map(state.workspaces.map(({ id, name }) => [id, name] as const));
  return state.tabs.map((tab) => {
    const sessionId = tab.currentSessionId ?? tab.sessionId;
    const running = getSession(sessionId);
    return {
      sessionKey: tab.sessionKey ?? sessionId,
      sessionId,
      name: tab.name,
      terminalTitle: tab.terminalTitle,
      workspaceId: tab.workspaceId,
      workspaceName: workspaceNames.get(tab.workspaceId) ?? '',
      live: Boolean(running) && tab.lifecycleState !== 'stopped',
      agentStatus: tab.agentStatus ?? 'unknown',
      lastActivityAt: running?.lastActiveAt ?? null,
    };
  });
}
