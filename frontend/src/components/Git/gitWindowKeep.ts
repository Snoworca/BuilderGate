/**
 * What a session's Git window keeps while it is open, though it is drawn again: minimized, another
 * workspace, the tray, taken out. Closing the window drops it.
 *
 * @req FR-GIT-020 AC-3
 * @req FR-GIT-018 AC-7
 * @req FR-GIT-022 AC-9
 * @req REL-GIT-001 AC-4 AC-7
 */
import { createGitWritesStore, disposeGitWritesStore, type GitWritesStore } from './useGitWrites.tsx';

export interface GitWindowKeep {
  /** The picked node ('' the session repository). */
  target: string;
  /** The open request the target was last set for; null before the window is drawn. */
  nonce: number | null;
  /** The open request already applied to the session repository (-1 none). */
  requestUsed: number;
  writes: GitWritesStore;
}

export function createGitWindowKeep(): GitWindowKeep {
  return { target: '', nonce: null, requestUsed: -1, writes: createGitWritesStore() };
}

export function disposeGitWindowKeep(keep: GitWindowKeep): void {
  disposeGitWritesStore(keep.writes);
}
