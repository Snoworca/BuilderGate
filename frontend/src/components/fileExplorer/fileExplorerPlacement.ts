// How the explorer window is laid out on screen (FR-FEX-028).
//
// On a phone there is no room to float a window beside the terminal, so it
// fills the stage like the editor does (resolveEditorWindowPlacementMode). The
// stored placement is left alone: a window maximized or floated on a desktop
// comes back that way when the layout is a desktop one again. The answers
// travel together because they are one decision -- a window that fills the
// stage cannot be dragged, and one that cannot be dragged writes no geometry.
// @req FR-FEX-028

import type { EditorWindowPlacement } from '../editor/editorWindowPlacement.ts';

export interface FileExplorerWindowLayoutInput {
  /** The mobile layout is being rendered, as `useResponsive` reports it. */
  isMobile: boolean;
  /** The placement the window record holds. */
  placement: EditorWindowPlacement;
  /** The window is out in a separate browser window (FR-FEX-034). */
  detached?: boolean;
}

export interface FileExplorerWindowLayout {
  /** The window takes the stage's rect. */
  fillsStage: boolean;
  /** The window can be moved and resized by hand (and so persists geometry). */
  movable: boolean;
  /** The title bar shows the 최대화 toggle; on a phone it would do nothing. */
  showMaximizeToggle: boolean;
  /** The title bar shows minimize; the tray it sends the window to is in the page. */
  showMinimize: boolean;
}

export function resolveFileExplorerWindowLayout(input: FileExplorerWindowLayoutInput): FileExplorerWindowLayout {
  const fillsStage = input.isMobile || input.placement === 'stage';
  // @req FR-FEX-034 AC-3: out, the separate browser window is the frame, so neither button has
  // anything to do. The placement is not changed: the window comes back as it left.
  const detached = input.detached === true;
  return { fillsStage, movable: !fillsStage, showMaximizeToggle: !input.isMobile && !detached, showMinimize: !detached };
}

/** The id a workspace's explorer has among the windows out in a separate browser window. @req FR-FEX-034 AC-1 */
export function fileExplorerPopoutId(workspaceId: string): string {
  return `file-explorer-${workspaceId}`;
}

/**
 * Whether the window is not to be seen. A window that is out is in no workspace's page, so
 * another workspace being active does not hide it.
 * @req FR-FEX-034 AC-2
 */
export function isFileExplorerOffScreen(input: { hidden: boolean; detached: boolean }): boolean {
  return input.hidden && !input.detached;
}
