// The editor window out in a separate browser window (FR-MDE-036): its pop-out id, what it shows
// while it is out, and where it goes when a file is opened. Values only, so the rules can be
// judged without a DOM.

/** The pop-out id of a workspace's editor window. @req FR-MDE-036 AC-1 */
export function editorPopoutId(workspaceId: string): string {
  return `editor-window-${workspaceId}`;
}

/**
 * Whether the window is off screen. Out in a separate browser window it is in no workspace's
 * page, so neither another workspace being active nor another screen of the main tab hides it.
 * @req FR-MDE-036 AC-2
 */
export function isEditorWindowOffScreen(input: { hidden: boolean; detached: boolean }): boolean {
  return input.hidden && !input.detached;
}

/**
 * The title bar buttons that place the window in the page. Out, the separate browser window is
 * what the user sizes and minimizes, so the window shows neither. In the mobile layout, as for the
 * file explorer, there is no maximize (nor its title double click).
 * @req FR-MDE-036 AC-3
 * @req FR-UIDS-033 AC-3
 */
export function editorPlacementControls(input: { detached: boolean; isMobile: boolean }): { showMaximizeToggle: boolean; showMinimize: boolean } {
  return { showMaximizeToggle: !input.isMobile && !input.detached, showMinimize: !input.detached };
}

/** What opening a file does to the place of the editor window it opens in. */
export type EditorOpenPlacement = 'stay' | 'focus-out' | 'pop-out';

/**
 * Where the editor window goes when a file is opened.
 *
 * A workspace has one editor window, so it cannot be in the page for one opener and out for
 * another. A window that is out stays out and comes forward, wherever the file was opened from:
 * pulling it back on every open from the page would undo a window the user put on another
 * screen. A window in the page -- or one that does not exist yet -- goes out when the file was
 * opened from a separate browser window, and stays in the page otherwise.
 * @req FR-MDE-036 AC-6 AC-7 AC-8
 */
export function decideEditorOpenPlacement(input: {
  /** The editor window is out already. */
  editorOut: boolean;
  /** The file was opened from a separate browser window. */
  openedFromSeparateWindow: boolean;
}): EditorOpenPlacement {
  if (input.editorOut) return 'focus-out';
  return input.openedFromSeparateWindow ? 'pop-out' : 'stay';
}
