// FR-DEC-007 AC-3 AC-13 AC-15: brings the terminal of a session forward, found by the sessionKey of its tab. App builds
// it once and gives it to every decision surface, so Go to terminal and a delivered decision move the same way.

export interface DecisionTerminalTab {
  id: string;
  workspaceId: string;
  sessionKey?: string;
}

export interface DecisionTerminalMoves {
  tabs(): readonly DecisionTerminalTab[];
  /** Only tried: a popped-out decision window cannot always hand the focus back. */
  focusMainWindow(): void;
  /** Leaves the Settings screen. */
  showWorkspaceScreen(): void;
  activateWorkspace(workspaceId: string): void;
  /** Shows the tab at once; what it returns (the server save of the tab choice) is not waited for. */
  activateTab(workspaceId: string, tabId: string): unknown;
  focusTerminal(tabId: string): void;
}

// @req FR-DEC-007 AC-3 AC-13 AC-15
export function createGoToTerminal(moves: DecisionTerminalMoves): (sessionKey: string) => void {
  return (sessionKey) => {
    const tab = moves.tabs().find((candidate) => candidate.sessionKey === sessionKey);
    if (tab === undefined) return;
    try {
      moves.focusMainWindow();
    } catch {
      // The browser may refuse to raise the main window; the move goes on inside it.
    }
    moves.showWorkspaceScreen();
    moves.activateWorkspace(tab.workspaceId);
    // The tab shows at once; its save to the server may lag or fail without holding the focus back.
    Promise.resolve(moves.activateTab(tab.workspaceId, tab.id)).catch(() => undefined);
    moves.focusTerminal(tab.id);
  };
}
