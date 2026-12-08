/**
 * The app's Git windows: open/minimize/close with gitWindowModel, saved to
 * localStorage, and restored once the session list is known (ended sessions stay closed).
 *
 * @req FR-GIT-004
 * @req FR-GIT-020 AC-3
 * @req REL-GIT-001 AC-7
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  GIT_WINDOWS_KEY, closeGitWindow, emptyGitWindows, focusGitWindow, gitPopoutId, gitWindowDialogId, minimizeGitWindow, openGitWindow,
  restoreGitWindows, serializeGitWindows, type GitOpenTarget, type GitWindowsState,
} from './gitWindowModel.ts';
import { gitSummaryStore } from './gitStores.ts';
import { createGitWindowKeep, disposeGitWindowKeep, type GitWindowKeep } from './gitWindowKeep.ts';
import { getPoppedWindow, returnToPage, subscribePopouts } from '../popout/popoutStore.ts';
import { raiseDialogById } from '../dialog/dialogStack.ts';

function storage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export interface UseGitWindowsInput {
  /** Live session ids; empty until the workspace state has loaded. */
  sessionIds: readonly string[];
  workspaceOf: (sessionId: string) => string | null;
}

export interface UseGitWindowsResult {
  state: GitWindowsState;
  /** Sessions whose window is out in a separate browser window. @req FR-GIT-014 */
  detached: ReadonlySet<string>;
  open: (sessionId: string, target?: GitOpenTarget) => void;
  /** FR-GIT-020 AC-3: the tray brings a window back; not a new open request. */
  restore: (sessionId: string) => void;
  /** What the window keeps while it is open (FR-GIT-020 AC-3, REL-GIT-001 AC-7). */
  keepOf: (sessionId: string) => GitWindowKeep;
  minimize: (sessionId: string) => void;
  close: (sessionId: string) => void;
  focus: (sessionId: string) => void;
}

export function useGitWindows({ sessionIds, workspaceOf }: UseGitWindowsInput): UseGitWindowsResult {
  const [state, setState] = useState<GitWindowsState>(emptyGitWindows);
  const restored = useRef(false);

  useEffect(() => {
    if (restored.current || sessionIds.length === 0) return;
    restored.current = true;
    setState(restoreGitWindows(storage()?.getItem(GIT_WINDOWS_KEY) ?? null, new Set(sessionIds), Date.now()));
  }, [sessionIds]);

  useEffect(() => {
    if (!restored.current) return;
    try { storage()?.setItem(GIT_WINDOWS_KEY, serializeGitWindows(state)); } catch { /* a convenience */ }
  }, [state]);

  // @req FR-GIT-014: which of these windows are out. The store's answer is turned into one string,
  // so the set changes only when its members do.
  const detachedKey = useSyncExternalStore(subscribePopouts, () => state.windows
    .filter((w) => getPoppedWindow(gitPopoutId(w.sessionId)) !== null)
    .map((w) => w.sessionId)
    .join('\n'));
  const detached = useMemo<ReadonlySet<string>>(() => new Set(detachedKey === '' ? [] : detachedKey.split('\n')), [detachedKey]);
  const detachedRef = useRef(detached);
  detachedRef.current = detached;

  const openWith = useCallback((sessionId: string, target: GitOpenTarget, keepRequest: boolean) => {
    const workspaceId = workspaceOf(sessionId);
    if (!workspaceId) return;
    const summary = gitSummaryStore().get(sessionId).summary;
    restored.current = true;
    // @req FR-UIDS-032 AC-2: a window that is out comes back into the page, where the chip is.
    const returned = returnToPage(gitPopoutId(sessionId));
    const detached = returned
      ? new Set([...detachedRef.current].filter((id) => id !== sessionId))
      : detachedRef.current;
    setState((s) => openGitWindow(s, { sessionId, workspaceId, repoRoot: summary?.repo ? summary.root : null, target, now: Date.now(), detached, keepRequest }).state);
    // Back in the page it is in front of the windows used while it was out.
    if (returned) raiseDialogById(gitWindowDialogId(sessionId), 'modeless');
  }, [workspaceOf]);
  const minimize = useCallback((sessionId: string) => setState((s) => minimizeGitWindow(s, sessionId)), []);
  const open = useCallback((sessionId: string, target: GitOpenTarget = 'auto') => openWith(sessionId, target, false), [openWith]);
  const restore = useCallback((sessionId: string) => openWith(sessionId, 'auto', true), [openWith]);
  const keeps = useRef(new Map<string, GitWindowKeep>());
  const keepOf = useCallback((sessionId: string) => {
    let keep = keeps.current.get(sessionId);
    if (!keep) {
      keep = createGitWindowKeep();
      keeps.current.set(sessionId, keep);
    }
    return keep;
  }, []);
  const close = useCallback((sessionId: string) => {
    setState((s) => closeGitWindow(s, sessionId));
    const keep = keeps.current.get(sessionId);
    if (keep) {
      disposeGitWindowKeep(keep);
      keeps.current.delete(sessionId);
    }
  }, []);
  const focus = useCallback((sessionId: string) => setState((s) => focusGitWindow(s, sessionId, Date.now())), []);
  return { state, detached, open, restore, keepOf, minimize, close, focus };
}
