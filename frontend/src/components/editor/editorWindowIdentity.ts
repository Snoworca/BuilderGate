/**
 * The editor window's identity and floor size, kept apart from `EditorWindow.tsx`
 * so the eagerly loaded window layer and hooks can read them without pulling in the
 * editor itself, which loads on first open.
 * @req PERF-BGSTAB-034 AC-1
 */
import type { DialogSize } from '../dialog/types';

/**
 * The smallest an editor window asks to be drawn at.
 *
 * Module level so the reference is stable: WindowDialog puts minSize into
 * callback dependencies, and a fresh object per render would rebuild them all.
 *
 * Exported because `EditorWindowLayer` needs the same numbers for the floor the
 * placement is not shrunk below, and two copies of a floor drift apart.
 * @req FR-MDE-001
 */
export const EDITOR_WINDOW_MIN_SIZE: DialogSize = { width: 320, height: 240 };

/**
 * The dialog id the editor window of  registers under.
 *
 * Keyed by workspace rather than by document: one window holds every document
 * of a workspace, so an id that moved with the active tab would re-register the
 * same window under a new id on every tab switch. Keyed at all rather than
 * constant because every workspace's window is mounted at once -- only one is
 * on screen, but they all live in the modeless stack, and two sharing an id
 * would make a raise ambiguous.
 *
 * Exported because raising the window from outside it -- opening a file, or
 * choosing one from the tray -- names it by this id, and an id spelled out at
 * both ends would drift.
 * @req FR-MDE-003
 * @req FR-MDE-009
 */
export function editorWindowDialogId(workspaceId: string): string {
  return `editor-window:${workspaceId}`;
}
