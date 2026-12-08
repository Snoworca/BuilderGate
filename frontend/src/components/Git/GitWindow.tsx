/**
 * A session's Git window: a modeless window like the editor's, with the commit graph
 * on the left and the commit detail, file list and diff on the right.
 * Escape does nothing (as in WindowDialog); minimize sends it to the tray.
 *
 * @req FR-GIT-004
 * @req FR-GIT-009
 * @req FR-GIT-010
 * @req FR-GIT-014
 * @req FR-GIT-015 AC-1 AC-6
 * @req FR-GIT-016 AC-1
 * @req FR-GIT-017 AC-1
 * @req FR-GIT-019 AC-2 AC-4 AC-6
 * @req FR-GIT-020 AC-1 AC-2 AC-3 AC-4 AC-5 AC-7
 * @req FR-GIT-021 AC-1 AC-4
 * @req FR-GIT-023 AC-1 AC-6 AC-7 AC-8
 * @req FR-GIT-018 AC-7
 * @req REL-GIT-001 AC-4 AC-7
 * @req FR-GIT-024 AC-1
 * @req NFR-GIT-003 AC-4
 * @req PERF-GIT-001 AC-2
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, useSyncExternalStore } from 'react';
import { GitApiError, scopeGitClient, type BranchList, type GitClient, type LogScope, type RepoNodeState, type RepoTree, type WriteJobKind } from './gitApi.ts';
import { GitGraphList } from './GitGraphList.tsx';
import { GitWindowBanner, pickGitBanner } from './GitWindowBanner.tsx';
import { GitSidePanel, rowResizeKeyStep, startRowResizeDrag, type GitDiffContext, type GitFileEntry } from './GitSidePanel.tsx';
import { editorPathFor, GitDiffView } from './GitDiffView.tsx';
import type { GitCompare, GitLogCommit } from './gitApi.ts';
import { GitBranchPanel } from './GitBranchPanel.tsx';
import { GitRepoTree } from './GitRepoTree.tsx';
import { nodeAvailability, repoNodeMenu, repoTreeRows, treeLimitsText } from './gitRepoTreeModel.ts';
import { buildGitFileMenu, isOutsideFolder, nodePathOf } from './gitFileMenu.ts';
import { codeText } from './gitWriteModel.ts';
import { useGitWrites } from './useGitWrites.tsx';
import { createGitWindowKeep, type GitWindowKeep } from './gitWindowKeep.ts';
import { gitSummaryKey } from './gitSummaryStore.ts';
import { pollInterval } from './gitPollPolicy.ts';
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import { settingsApi } from '../../services/api.ts';
import { clipboardDepsOf, copyTextToClipboard } from '../../utils/clipboardCopy.ts';
import type { GitOpenTarget } from './gitWindowModel.ts';
import { gitApi } from '../../services/api.ts';
import { WindowDialog } from '../dialog/WindowDialog';
import { Icon, IconButton } from '../common';
import type { GitSummaryStore } from './gitSummaryStore.ts';
import { useGitSummary } from './useGitSummary.ts';
import { gitSummaryStore } from './gitStores.ts';
import { CASCADE_PX, gitPopoutId, gitWindowDialogId } from './gitWindowModel.ts';
import { usePoppedWindow } from '../popout/popoutStore.ts';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { formatRelativeTime } from '../../utils/relativeTime.ts';
import { MOBILE_LAYOUT_QUERY } from '../../utils/layoutMode.ts';
import { subjectWrapStore } from './gitSubjectWrap.ts';
import './gitViewer.css';

export const GIT_WINDOW_MIN_SIZE = { width: 760, height: 420 } as const;
const DEFAULT_SPLIT = 0.46;
const SPLIT_STEP = 16;
const CHECKED_TICK_MS = 10_000;
/** FR-GIT-019 AC-4: the tree's node states, while it shows. */
const STATES_MS = 15_000;
/** The branch area and the repository tree on the left (FR-GIT-015 AC-1, FR-GIT-019 AC-2). */
const NAV_PX = 220;
const NAV_MIN = 160;
/** The body's grid minimums (250 + 6 + 270 px) and the left column's splitter. */
const BODY_MIN = 526;
const SPLITTER_PX = 6;
const TREE_MIN = 60;
const BRANCHES_MIN = 120;
export const GIT_MOBILE_BELOW = 900;

/** True while the viewport is narrower than the phone breakpoint, or the app shows its mobile layout (FR-UIDS-015). */
function useNarrowViewport(): boolean {
  const read = () => (typeof window === 'undefined'
    ? false
    : window.innerWidth < GIT_MOBILE_BELOW || window.matchMedia(MOBILE_LAYOUT_QUERY).matches);
  const [narrow, setNarrow] = useState(read);
  useEffect(() => {
    const onResize = () => setNarrow(read());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return narrow;
}

/** Columns of the commit list a graph pane of this width can show. */
export function graphColumns(width: number): { author: boolean; sha: boolean } {
  return { author: width >= 520, sha: width >= 450 };
}

export function clampSplit(ratio: number): number {
  return Math.min(0.7, Math.max(0.3, ratio));
}

/** @req FR-GIT-015 AC-1: the left column is at least 160 px and leaves the body its minimum width. */
function navMaxWidth(mainWidth: number): number {
  return Math.max(NAV_MIN, (mainWidth || 1000) - BODY_MIN - SPLITTER_PX);
}
function clampNavWidth(width: number, mainWidth: number): number {
  return Math.round(Math.min(navMaxWidth(mainWidth), Math.max(NAV_MIN, width)));
}
/** @req FR-GIT-015 AC-1: the repository tree is at least 60 px and leaves the branch area 120 px. */
function treeMaxHeight(navHeight: number): number {
  return Math.max(TREE_MIN, (navHeight || 600) - BRANCHES_MIN - SPLITTER_PX);
}
function clampTreeHeight(height: number, navHeight: number): number {
  return Math.round(Math.min(treeMaxHeight(navHeight), Math.max(TREE_MIN, height)));
}

export function defaultGitWindowRect(cascade: number, viewport = { width: typeof window === 'undefined' ? 1440 : window.innerWidth, height: typeof window === 'undefined' ? 900 : window.innerHeight }) {
  const width = Math.max(GIT_WINDOW_MIN_SIZE.width, Math.min(viewport.width - 16, Math.round(viewport.width * 0.5) + NAV_PX));
  const height = Math.max(GIT_WINDOW_MIN_SIZE.height, Math.round(viewport.height * 0.9));
  const offset = cascade * CASCADE_PX;
  return { x: Math.max(0, viewport.width - width - 16) - offset, y: 16 + offset, width, height };
}

export interface GitWindowProps {
  sessionId: string;
  sessionName: string;
  cascade: number;
  onMinimize: () => void;
  onClose: () => void;
  onFocus: () => void;
  store?: GitSummaryStore;
  client?: GitClient;
  /** The last open request (target and nonce) from the chip, the menu or the tray. */
  request?: { target: GitOpenTarget; nonce: number };
  nameOf?: (sessionId: string) => string;
  /** The session's cwd as the tab reports it, for the "moved" banner. */
  cwd?: string | null;
  /** The session is gone: keep the last state, stop refreshing. */
  ended?: boolean;
  /** Replaces the diff of the selected file (tests). */
  renderDiff?: (file: GitFileEntry | null, ctx: GitDiffContext) => ReactNode;
  /** Opens a working-tree file in the editor (FR-GIT-007). */
  onOpenEditor?: (path: string) => void;
  /** Phone layout (FR-GIT-010); by default the viewport width decides. */
  mobile?: boolean;
  /** FR-GIT-021 AC-4: whether Settings allow opening files outside the session folder (FR-MDE-035); null when unknown. */
  readOutsideSetting?: () => Promise<boolean | null>;
  /** PERF-GIT-001 AC-2: the session's shell is WSL, so its reads are spaced wider. */
  wsl?: boolean;
  /** What the window keeps while it is open, though it is drawn again; without one it starts afresh each time. */
  keep?: GitWindowKeep;
}

// FR-GIT-014 AC-5: in the page, the window reads nothing while the main tab is hidden.
const subscribePage = (fn: () => void) => { document.addEventListener('visibilitychange', fn); return () => document.removeEventListener('visibilitychange', fn); };
const pageVisible = () => document.visibilityState !== 'hidden';
// FR-GIT-017 AC-1: the Switch branch requests whose picker has opened; the window record keeps the request object.
const pickedRequests = new WeakSet<object>();

const readOutsideFromSettings = () => settingsApi.getSettings().then((s) => s.values.fileManager.allowOutsideSessionFiles === true, () => null);
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const errorCode = (e: unknown) => (e instanceof GitApiError ? e.code : 'GIT_FAILED');

export function GitWindow({ sessionId, sessionName, cascade, onMinimize, onClose, onFocus, store, client = gitApi, request, nameOf = (id) => id, cwd = null, ended = false, renderDiff, onOpenEditor, mobile: mobileProp, readOutsideSetting = readOutsideFromSettings, wsl = false, keep: keepProp }: GitWindowProps) {
  const narrow = useNarrowViewport();
  // @req FR-GIT-014: the separate browser window this window is in, when it has been taken out.
  const popoutId = gitPopoutId(sessionId);
  const popped = usePoppedWindow(popoutId);
  const detached = popped !== null;
  // @req FR-GIT-014 AC-6: the phone layout is not a window, so switching to it would close the
  // separate window; a narrow main tab says nothing about that window anyway.
  const mobile = !detached && (mobileProp ?? narrow);
  // @req FR-GIT-014 AC-5: out, the window is visible while its own browser window is.
  const [outVisible, setOutVisible] = useState(true);
  useEffect(() => {
    if (popped === null) return undefined;
    const doc = popped.owner.document;
    const read = () => setOutVisible(doc.visibilityState !== 'hidden');
    read();
    doc.addEventListener('visibilitychange', read);
    return () => doc.removeEventListener('visibilitychange', read);
  }, [popped]);
  // FR-GIT-020: the repository the window shows: '' the session's, else a node of the tree.
  // AC-3: the picked node stays while the window is open, though it is drawn again.
  const [ownKeep] = useState(createGitWindowKeep);
  const keep = keepProp ?? ownKeep;
  const nonce = request?.nonce ?? 0;
  if (keep.nonce === null) keep.nonce = nonce;
  const [target, setTargetState] = useState(keep.target);
  const setTarget = useCallback((next: string) => { keep.target = next; setTargetState(next); }, [keep]);
  // AC-3: a new open request returns to the session repository.
  const [seenNonce, setSeenNonce] = useState(keep.nonce);
  if (seenNonce !== nonce) {
    keep.nonce = nonce;
    setSeenNonce(nonce);
    setTarget('');
  }
  const summaryKey = gitSummaryKey(sessionId, target);
  const view = useMemo(() => scopeGitClient(client, target), [client, target]);
  // "Keep this window" after a move freezes the window on what it showed.
  const [frozen, setFrozen] = useState(false);
  const visible = !ended && !frozen && (!detached || outVisible);
  const pageShown = useSyncExternalStore(subscribePage, pageVisible, () => true);
  // @req FR-GIT-014 AC-5: the branches and the tree states stop with the main tab, unless the window is out.
  const polling = visible && (detached || pageShown);
  const git = useGitSummary(summaryKey, { visible, running: false, mode: 'window', wsl, detached, store, cwd });
  const live = git.summary;
  const [root0, setRoot0] = useState<string | null>(null);
  const [shown, setShown] = useState(live);
  // FR-GIT-009: with auto refresh off, a new state waits behind a badge on the list.
  const [auto, setAuto] = useState(true);
  // FR-GIT-013: shared by every Git window and kept in this browser.
  const wrapSubjects = useSyncExternalStore(subjectWrapStore.subscribe, subjectWrapStore.get);
  const [checkedAt, setCheckedAt] = useState(() => Date.now());
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), CHECKED_TICK_MS);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    if (!live || frozen) return;
    setCheckedAt(Date.now());
    if (root0 === null && live.repo) setRoot0(live.root);
    if (root0 === null) { setShown(live); return; }
    if (live.repo && live.root === root0 && (auto || !shown)) setShown(live);
    // shown is read only to tell the first answer apart.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, frozen, root0, auto]);
  const summary = shown?.repo ? shown : null;
  const pending = !auto && live?.repo && summary && live.root === summary.root && (live.head !== summary.head || JSON.stringify(live.counts) !== JSON.stringify(summary.counts));
  const refresh = useCallback(() => { (store ?? gitSummaryStore()).refresh(summaryKey); }, [store, summaryKey]);
  const moved = !frozen && root0 !== null && live !== null && (!live.repo || live.root !== root0)
    ? { path: cwd ?? '', repo: live.repo }
    : null;
  const repo = summary ? summary.root.split(/[\\/]/).filter(Boolean).pop() ?? summary.root : '';
  const branch = summary ? (summary.detached ? (summary.head ?? '').slice(0, 7) : summary.branch ?? '') : '';
  const [split, setSplit] = useState(DEFAULT_SPLIT);
  // @req FR-GIT-015 AC-1
  const [navWidth, setNavWidth] = useState(NAV_PX);
  // @req FR-GIT-015 AC-1
  const [treeHeight, setTreeHeight] = useState<number | null>(null);
  // @req FR-GIT-015 AC-1: what is drawn is limited by the window's size now; the set size stays for a larger window.
  const [mainSize, setMainSize] = useState({ width: 0, height: 0 });
  const navWidthShown = clampNavWidth(navWidth, mainSize.width);
  const treeHeightShown = treeHeight === null ? null : clampTreeHeight(treeHeight, mainSize.height);
  const [scope, setScope] = useState<LogScope>('head');
  const [selected, setSelected] = useState<string>('');
  const [reloadKey, setReloadKey] = useState(0);
  const [toast, setToast] = useState<'committed' | 'discarded' | null>(null);
  const [loadedKeys, setLoadedKeys] = useState<Set<string> | null>(null);
  const [compare, setCompare] = useState<GitCompare | null>(null);
  // FR-GIT-020 AC-4: another target never shows what the previous one showed.
  const [shownKey, setShownKey] = useState(summaryKey);
  if (shownKey !== summaryKey) {
    setShownKey(summaryKey);
    setRoot0(null);
    setShown(null);
    setFrozen(false);
    setScope('head');
    setSelected('');
    setToast(null);
    setLoadedKeys(null);
    setCompare(null);
  }
  const applied = useRef('');
  // FR-GIT-003: what the chip or menu asked for: the uncommitted row when there are
  // changes (or when asked), else HEAD; "compare" switches the scope. FR-GIT-020 AC-3: the
  // request applies to the session repository; a node opens as automatic.
  useEffect(() => {
    if (!summary) return;
    const key = `${nonce}|${summaryKey}`;
    if (applied.current === key) return;
    applied.current = key;
    // FR-GIT-020 AC-3: kept with the window, so the tray (the same request) does not apply it again.
    const fromRequest = !target && keep.requestUsed !== nonce;
    keep.requestUsed = nonce;
    const want = fromRequest ? request?.target ?? 'auto' : 'auto';
    if (want === 'compare' && 'ref' in summary.compare) { setScope('cmp'); setSelected('CMP'); return; }
    setScope('head');
    setSelected(want === 'worktree' || summary.counts.paths > 0 ? 'WORKTREE' : summary.head ?? '');
  }, [request, summary, summaryKey, target, nonce, keep]);
  // A new HEAD or a changed working tree reloads the list; the selection stays by sha.
  const headKey = summary ? `${summary.head}:${summary.counts.paths}` : '';
  useEffect(() => { setReloadKey((k) => k + 1); }, [headKey]);
  // The uncommitted row vanishing (a commit, a stash, a reset) moves to HEAD with a note.
  const prevSummary = useRef(summary);
  useEffect(() => {
    const prev = prevSummary.current;
    prevSummary.current = summary;
    if (!prev || !summary || selected !== 'WORKTREE' || summary.counts.paths > 0 || prev.counts.paths === 0) return;
    setSelected(summary.head ?? '');
    setToast(prev.head !== summary.head ? 'committed' : 'discarded');
    // Runs when the shown summary changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary]);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(id);
  }, [toast]);
  // FR-GIT-009: the selected commit vanishing (amend, reset, rebase) keeps it on screen.
  const subjects = useRef(new Map<string, string>());
  const onLoaded = useCallback((commits: GitLogCommit[]) => {
    for (const c of commits) subjects.current.set(c.sha, c.subject);
    setLoadedKeys(new Set(commits.map((c) => c.sha)));
  }, []);
  const vanished = loadedKeys && selected && selected !== 'WORKTREE' && selected !== 'CMP' && !loadedKeys.has(selected) && subjects.current.has(selected)
    ? { sha: selected, subject: subjects.current.get(selected) ?? '' }
    : null;
  const banner = pickGitBanner({
    ended,
    moved,
    vanished,
    compare: scope === 'cmp' && compare ? { base: compare.base.ref, mergeBase: compare.mergeBase, commits: compare.commits.length, fetchedAt: compare.fetchedAt } : null,
  });
  const [graphWidth, setGraphWidth] = useState(600);

  // FR-GIT-019 AC-2, FR-GIT-023 AC-7: the repository tree, found when the window opens and on Find again.
  const [tree, setTree] = useState<RepoTree | null>(null);
  const [states, setStates] = useState<ReadonlyMap<string, RepoNodeState>>(() => new Map());
  const [statesTick, setStatesTick] = useState(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const scan = useCallback(async () => {
    try {
      const next = await client.repos(sessionId, true);
      if (alive.current) setTree(next);
    } catch {
      // No tree: the window is as it was without one.
    }
    if (alive.current) setStatesTick((n) => n + 1);
  }, [client, sessionId]);
  useEffect(() => { void scan(); }, [scan]);
  const hasNodes = (tree?.nodes.length ?? 0) > 0;
  const [navOpen, setNavOpen] = useState(false);
  const [step, setStep] = useState(0);
  const navShown = navOpen && step === 1;
  // FR-GIT-019 AC-4: the node states every 15 s while the tree shows, after a write and on Find again.
  const treeShows = polling && hasNodes && (!mobile || navShown);
  useEffect(() => {
    if (!treeShows) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = async () => {
      try {
        const s = await client.repoStates(sessionId, controller.signal);
        if (!controller.signal.aborted) {
          setStates((prev) => {
            const next = new Map(s.nodes.map((n) => [n.path, n]));
            return JSON.stringify([...prev]) === JSON.stringify([...next]) ? prev : next;
          });
        }
      } catch {
        // The last states stay.
      }
      if (!controller.signal.aborted) timer = setTimeout(read, STATES_MS);
    };
    void read();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [client, sessionId, treeShows, statesTick]);

  // FR-GIT-015 AC-6: the target's branches on the window's period, and at once after a write.
  const [branchState, setBranchState] = useState<{ key: string; list: BranchList | null; error: string | null }>({ key: '', list: null, error: null });
  const [branchTick, setBranchTick] = useState(0);
  useEffect(() => {
    if (!polling) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    // PERF-GIT-001 AC-2, FR-GIT-011: the window's period, wider for WSL, a slow repository and a list that stays the same.
    const poll = { lastDurationMs: 0, sameCount: 0, json: '' };
    const read = async () => {
      const started = Date.now();
      try {
        const list = await client.branches(sessionId, controller.signal, target || undefined);
        const json = JSON.stringify(list);
        poll.sameCount = json === poll.json ? poll.sameCount + 1 : 0;
        poll.json = json;
        if (!controller.signal.aborted) {
          setBranchState((prev) => (prev.key === summaryKey && !prev.error && JSON.stringify(prev.list) === json ? prev : { key: summaryKey, list, error: null }));
        }
      } catch (e) {
        if (!controller.signal.aborted) setBranchState((prev) => ({ key: summaryKey, list: prev.key === summaryKey ? prev.list : null, error: errorCode(e) }));
      }
      poll.lastDurationMs = Date.now() - started;
      const ms = pollInterval([{ visible: true, running: false, mode: 'window', wsl, detached }], poll);
      if (!controller.signal.aborted && ms !== null) timer = setTimeout(read, ms);
    };
    void read();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [client, sessionId, target, summaryKey, polling, branchTick, wsl, detached]);
  const branches = branchState.key === summaryKey ? branchState : { list: null, error: null };

  // FR-GIT-021 AC-4: FR-MDE-035's switch decides how a file outside the session folder opens.
  const [outsideAllowed, setOutsideAllowed] = useState<boolean | null>(null);
  useEffect(() => {
    let on = true;
    readOutsideSetting().then((v) => { if (on) setOutsideAllowed(v); }, () => {});
    return () => { on = false; };
    // Read once per window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const node = target ? tree?.nodes.find((n) => n.path === target) ?? null : null;
  // FR-GIT-023 AC-1: a node whose git directory is outside the session repository is only read.
  const readOnly = !!node?.readOnly;
  const sessionBranch = useRef('');
  if (!target && summary) sessionBranch.current = summary.detached ? (summary.head ?? '').slice(0, 7) : summary.branch ?? '';
  const sessionRepoName = tree ? baseName(tree.root) : !target && summary ? baseName(summary.root) : sessionName;
  // FR-GIT-019 AC-3: the session repository row follows the session branch.
  const rootBranch = sessionBranch.current;
  const treeRows = useMemo(() => (tree ? repoTreeRows(tree, states, { name: sessionRepoName, branch: rootBranch }) : []), [tree, states, sessionRepoName, rootBranch]);

  const writes = useGitWrites({
    store: keepProp?.writes,
    sessionId,
    client,
    repo: target,
    readOnly,
    submodule: node?.kind === 'submodule',
    head: (live?.repo ? live.head : summary?.head) ?? null,
    onWritten: (kind: WriteJobKind) => {
      const s = store ?? gitSummaryStore();
      s.refresh(summaryKey);
      if (summaryKey !== sessionId) s.refresh(sessionId);
      setReloadKey((k) => k + 1);
      setBranchTick((k) => k + 1);
      // FR-GIT-024: the job can initialize submodules, so the tree is found again.
      if (kind === 'submodule-update') void scan();
      else setStatesTick((k) => k + 1);
    },
  });

  // FR-GIT-020 AC-5: the node went away or cannot be opened any more: back to the session repository.
  const lost = !!target && (
    (tree !== null && !node)
    || (node !== null && !nodeAvailability(states.get(target)?.condition ?? node.condition).selectable)
    || git.error === 'REPO_NODE_NOT_FOUND' || git.error === 'REPO_NODE_INCOMPLETE'
  );
  useEffect(() => {
    if (!lost) return;
    setTarget('');
    writes.notify([{ text: t('git.target.lost', { path: target }) }]);
    // Runs when the target turns lost.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lost]);

  // FR-GIT-017 AC-1: Switch branch from the chip menu opens the picker, once per request, even when
  // the window is drawn again (another workspace and back).
  useEffect(() => {
    if (request?.target !== 'switch' || pickedRequests.has(request)) return;
    pickedRequests.add(request);
    writes.pick();
  }, [request, writes]);

  const onSplitKey = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const total = e.currentTarget.parentElement?.clientWidth || 1000;
    setSplit((s) => clampSplit(s + ((e.key === 'ArrowRight' ? 1 : -1) * SPLIT_STEP) / total));
  }, []);
  const onSplitDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const handle = e.currentTarget;
    const body = handle.parentElement;
    if (!body) return;
    handle.setPointerCapture?.(e.pointerId);
    const move = (ev: PointerEvent) => {
      const r = body.getBoundingClientRect();
      if (r.width > 0) setSplit(clampSplit((ev.clientX - r.left) / r.width));
    };
    const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  }, []);
  // @req FR-GIT-015 AC-1
  const onNavSplitKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const mainWidth = e.currentTarget.parentElement?.clientWidth ?? 0;
    setNavWidth(clampNavWidth(navWidthShown + (e.key === 'ArrowRight' ? 1 : -1) * SPLIT_STEP, mainWidth));
  };
  const onNavSplitDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const handle = e.currentTarget;
    const main = handle.parentElement;
    if (!main) return;
    handle.setPointerCapture?.(e.pointerId);
    const move = (ev: PointerEvent) => setNavWidth(clampNavWidth(ev.clientX - main.getBoundingClientRect().left, main.clientWidth));
    const ends = ['pointerup', 'pointercancel', 'lostpointercapture'] as const;
    const up = () => {
      handle.removeEventListener('pointermove', move);
      for (const type of ends) handle.removeEventListener(type, up);
    };
    handle.addEventListener('pointermove', move);
    for (const type of ends) handle.addEventListener(type, up);
  }, []);
  // @req FR-GIT-015 AC-1
  const navHeightOf = (handle: HTMLElement) => handle.parentElement?.clientHeight ?? 0;
  const treeStart = (handle: HTMLElement) => treeHeightShown ?? Math.max(TREE_MIN, (handle.previousElementSibling as HTMLElement | null)?.offsetHeight ?? 0);
  const onTreeSplitKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const handle = e.currentTarget;
    const step = rowResizeKeyStep(e);
    if (step) setTreeHeight(clampTreeHeight(treeStart(handle) + step, navHeightOf(handle)));
  };
  const onTreeSplitDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const handle = e.currentTarget;
    startRowResizeDrag(e, treeStart(handle), (h) => setTreeHeight(clampTreeHeight(h, navHeightOf(handle))));
  };
  // FR-GIT-010: on a phone the window is a stack of list (0), commit (1) and diff (2).
  // Each step has a history entry, so the browser's back steps out and finally closes.
  // NFR-GIT-003 AC-4: the branches and the tree open as step 1 of their own.
  const stepRef = useRef(0);
  const closing = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useLayoutEffect(() => {
    if (!mobile) return;
    // A soft keyboard (the terminal's input) goes down before the window opens.
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && active.matches('input, textarea, select, [contenteditable]')) active.blur();
    window.history.pushState({ gitWindow: sessionId, step: 0 }, '');
    stepRef.current = 0;
    setStep(0);
    const onPop = () => {
      if (closing.current) return;
      if (stepRef.current > 0) {
        stepRef.current -= 1;
        setStep(stepRef.current);
        if (stepRef.current === 0) setNavOpen(false);
        return;
      }
      closing.current = true;
      onCloseRef.current();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [mobile, sessionId]);
  const goStep = useCallback((next: number) => {
    while (stepRef.current < next) {
      stepRef.current += 1;
      window.history.pushState({ gitWindow: sessionId, step: stepRef.current }, '');
    }
    setStep(stepRef.current);
  }, [sessionId]);
  const closeMobile = useCallback(() => {
    closing.current = true;
    const entries = stepRef.current + 1;
    onCloseRef.current();
    window.history.go(-entries);
  }, []);
  // R refreshes from anywhere in the window except a text field.
  const onWindowKey = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey || (e.key !== 'r' && e.key !== 'R')) return;
    const target = e.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    e.preventDefault();
    refresh();
  }, [refresh]);
  const graphRef = useRef<HTMLDivElement | null>(null);
  const sideRef = useRef<HTMLDivElement | null>(null);
  const [sideWidth, setSideWidth] = useState(800);
  useLayoutEffect(() => {
    const el = sideRef.current;
    if (!el) return;
    // @req FR-GIT-014 AC-6: an observer reports only elements of its own window, so the one of
    // the window the panes are in now is used, and made again when they change window.
    const observer = new (popped?.window ?? globalThis).ResizeObserver(() => setSideWidth(el.clientWidth || 800));
    observer.observe(el);
    return () => observer.disconnect();
  }, [mobile, popped]);
  // @req FR-GIT-015 AC-1: the row width limits the left column and the column height the tree.
  const mainRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    const read = () => setMainSize((prev) => {
      const next = { width: main.clientWidth, height: navRef.current?.clientHeight ?? 0 };
      return prev.width === next.width && prev.height === next.height ? prev : next;
    });
    read();
    const observer = new (popped?.window ?? globalThis).ResizeObserver(read);
    observer.observe(main);
    return () => observer.disconnect();
  }, [mobile, popped]);
  useLayoutEffect(() => {
    const el = graphRef.current;
    if (!el) return;
    const observer = new (popped?.window ?? globalThis).ResizeObserver(() => setGraphWidth(el.clientWidth || 600));
    observer.observe(el);
    return () => observer.disconnect();
  }, [mobile, popped]);

  const pickNode = (path: string) => {
    setTarget(path);
    if (mobile && navShown) window.history.back();
  };
  const fileMenu = (file: GitFileEntry, ctx: { worktree: boolean; showDiff: () => void }): ContextMenuItem[] => {
    const absPath = summary?.root ? editorPathFor(summary.root, file.path) : null;
    // FR-GIT-020 AC-2, FR-GIT-023 AC-8: the row of a submodule or a nested repository leads to its node.
    const nodePath = file.node ? nodePathOf(target, file.path) : null;
    const row = nodePath === null ? undefined : treeRows.find((r) => r.path === nodePath);
    return buildGitFileMenu({
      file,
      worktree: ctx.worktree,
      absPath,
      outside: absPath !== null && isOutsideFolder(absPath, cwd),
      outsideAllowed,
      move: nodePath === null ? null : { path: nodePath, why: row ? (row.selectable ? null : row.why) : codeText('REPO_NODE_NOT_FOUND') },
      onOpenEditor,
      onShowDiff: ctx.showDiff,
      onCopy: (text) => { void copyTextToClipboard(text, clipboardDepsOf(popped?.window ?? window)).catch(() => {}); },
      onMove: pickNode,
    });
  };
  // FR-GIT-016 AC-1: a commit row starts a branch at that commit.
  const rowMenu = (c: GitLogCommit): ContextMenuItem[] => [readOnly
    ? { label: t('git.graph.menu.newBranch'), disabled: true, description: codeText('REPO_READ_ONLY') }
    : { label: t('git.graph.menu.newBranch'), onClick: () => writes.create({ start: c.sha, startSha: c.sha, label: t('git.create.startCommit', { sha: c.sha.slice(0, 7), subject: c.subject }), tracks: null }) }];

  // FR-GIT-020 AC-1: the title holds the path of the target.
  const title = target ? t('git.window.titleNode', { repo: sessionRepoName, path: target }) : t('git.window.title', { repo: repo || sessionName });
  const subtitle = t('git.window.subtitle', { session: sessionName, branch });
  const bannerEl = (
    <GitWindowBanner
      banner={banner}
      onFollow={() => {
        setRoot0(live?.repo ? live.root : null); setShown(live); setSelected(''); applied.current = ''; keep.requestUsed = -1;
        // FR-GIT-023 AC-7: the session repository the window follows changed: back to it, and the tree is found again.
        setTarget('');
        void scan();
      }}
      onStay={() => setFrozen(true)}
      onLatestHead={() => setSelected(summary?.head ?? '')}
    />
  );
  const toolsEl = (
    <div className="git-window-tools">
      <label className="git-check"><input type="checkbox" data-opt="auto" checked={auto} onChange={(e) => { setAuto(e.target.checked); if (e.target.checked && live) setShown(live); }} />{t('git.window.autoRefresh')}</label>
      <label className="git-check"><input type="checkbox" data-opt="wrap-subjects" checked={wrapSubjects} onChange={(e) => subjectWrapStore.set(e.target.checked)} />{t('git.window.wrapSubjects')}</label>
      <button type="button" className="git-icon-btn" data-refresh="" aria-label={t('git.window.refresh')} title={t('git.window.refresh')} onClick={refresh}><Icon name="refresh" size={14} /></button>
      <span className="git-muted" data-checked="">{t('git.window.checked', { time: formatRelativeTime((frozen || !auto ? undefined : git.checkedAt) ?? checkedAt, Date.now(), activeLanguage(), t('git.time.justNow')) })}</span>
      <span className="git-spacer" />
      <span role="status" className="git-window-status">
        {pending && <button type="button" className="git-badge" data-list-badge="" onClick={() => live && setShown(live)}>{t('git.window.listBadge')}</button>}
        {toast && <span className="git-toast" data-toast={toast}>{t(toast === 'committed' ? 'git.window.committed' : 'git.window.discarded')}</span>}
      </span>
    </div>
  );
  const navEl = (
    <>
      {hasNodes && tree && (
        <GitRepoTree
          sessionId={sessionId}
          rows={treeRows}
          target={target}
          limits={treeLimitsText(tree.limits)}
          onPick={pickNode}
          onRescan={() => { void scan(); }}
          menuFor={(row) => repoNodeMenu({ row, tree, onOpen: pickNode, onSubmodules: writes.submodules })}
          height={mobile ? null : treeHeightShown}
        />
      )}
      {/* @req FR-GIT-015 AC-1 */}
      {hasNodes && tree && !mobile && (
        <div
          className="git-hsplit"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('git.tree.splitter')}
          aria-valuenow={treeHeightShown ?? undefined}
          tabIndex={0}
          onKeyDown={onTreeSplitKey}
          onPointerDown={onTreeSplitDrag}
          onDoubleClick={() => setTreeHeight(null)}
        />
      )}
      <GitBranchPanel
        sessionId={sessionId}
        list={branches.list}
        error={branches.error}
        readOnly={readOnly}
        onSwitch={writes.switchTo}
        onNewBranch={writes.create}
        onDelete={writes.remove}
        onDeleteRemote={writes.removeRemote}
      />
    </>
  );
  const graphEl = (
    <GitGraphList
      sessionId={sessionId}
      client={view}
      summary={summary}
      scope={scope}
      onScope={(next) => { setScope(next); if (next === 'cmp') setSelected('CMP'); else if (selected === 'CMP') setSelected(summary?.head ?? ''); }}
      selected={selected}
      onSelect={setSelected}
      onOpen={mobile ? () => { setNavOpen(false); goStep(1); } : undefined}
      width={graphWidth}
      reloadKey={reloadKey}
      nameOf={nameOf}
      vanished={vanished}
      onLoaded={onLoaded}
      onCompare={setCompare}
      wrapSubjects={wrapSubjects}
      rowMenu={rowMenu}
    />
  );
  const sideEl = (
    <GitSidePanel
      sessionId={sessionId}
      client={view}
      summary={summary}
      selected={selected}
      reloadKey={reloadKey}
      onSelectCommit={setSelected}
      layout={mobile ? (step === 2 ? 'diff' : 'files') : undefined}
      onOpenFile={mobile ? () => goStep(2) : undefined}
      fileMenu={fileMenu}
      diff={(file, ctx) => (renderDiff ? renderDiff(file, ctx) : (
        <GitDiffView
          sessionId={sessionId}
          client={view}
          file={file}
          selected={ctx.selected}
          wt={ctx.wt}
          reloadKey={reloadKey}
          width={sideWidth}
          position={ctx.position}
          onMoveFile={ctx.moveFile}
          onOpenEditor={onOpenEditor}
          root={summary?.root}
          mobile={mobile}
        />
      ))}
    />
  );

  if (mobile) {
    return (
      <div className="git-mobile" role="dialog" aria-modal="true" aria-label={title} data-step={step} onKeyDown={onWindowKey}>
        <div className="git-mobile-head">
          <button type="button" className="git-mobile-btn" data-back="" aria-label={t('git.window.back')} onClick={() => window.history.back()}><Icon name="chevron-left" size={20} /></button>
          <span className="git-mobile-title"><b>{title}</b><span className="git-window-sub">{subtitle}</span></span>
          <button type="button" className="git-mobile-btn" data-nav="tree" aria-label={t('git.window.nav')} aria-pressed={navShown} onClick={() => { setNavOpen(true); if (stepRef.current > 1) window.history.back(); else goStep(1); }}><Icon name="hierarchy" size={20} /></button>
          <button type="button" className="git-mobile-btn" data-close="" aria-label={t('common.close')} onClick={closeMobile}><Icon name="close" size={20} /></button>
        </div>
        {bannerEl}
        {writes.element}
        {toolsEl}
        <div className="git-mobile-step" data-pane="graph" ref={graphRef} hidden={step !== 0}>{graphEl}</div>
        <nav className="git-mobile-step git-nav" data-pane="nav" aria-label={t('git.window.nav')} hidden={!navShown}>{navEl}</nav>
        <div className="git-mobile-step" data-pane="side" ref={sideRef} hidden={step === 0 || navShown}>{sideEl}</div>
      </div>
    );
  }

  return (
    <WindowDialog
      dialogId={gitWindowDialogId(sessionId)}
      title={title}
      mode="modeless"
      defaultRect={defaultGitWindowRect(cascade)}
      minSize={GIT_WINDOW_MIN_SIZE}
      onClose={onClose}
      showCloseButton
      surfaceClassName="git-window"
      popout={{ id: popoutId, title }}
      titlebarActions={(
        <>
          <span className="git-window-sub">{subtitle}</span>
          {/* @req FR-GIT-014 AC-3: the tray is in the page; a window that is out is not sent there. */}
          {!detached && <IconButton icon="minimize" label={t('git.window.minimize')} onClick={onMinimize} />}
        </>
      )}
    >
      {bannerEl}
      {writes.element}
      {toolsEl}
      <div className="git-window-main" ref={mainRef} onPointerDown={onFocus} onKeyDown={onWindowKey}>
      <nav className="git-nav" ref={navRef} aria-label={t('git.window.nav')} style={{ width: navWidthShown }}>{navEl}</nav>
      {/* @req FR-GIT-015 AC-1 */}
      <div
        className="git-vsplit"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('git.window.navSplitter')}
        aria-valuemin={NAV_MIN}
        aria-valuemax={navMaxWidth(mainSize.width)}
        aria-valuenow={navWidthShown}
        tabIndex={0}
        onKeyDown={onNavSplitKey}
        onPointerDown={onNavSplitDrag}
        onDoubleClick={() => setNavWidth(NAV_PX)}
      />
      <div className="git-window-body" style={{ gridTemplateColumns: `minmax(250px, ${Math.round(split * 100)}%) 6px minmax(270px, 1fr)` }}>
        <div className="git-pane-graph" data-pane="graph" ref={graphRef}>{graphEl}</div>
        <div
          className="git-vsplit"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('git.window.splitter')}
          aria-valuemin={30}
          aria-valuemax={70}
          aria-valuenow={Math.round(split * 100)}
          tabIndex={0}
          onKeyDown={onSplitKey}
          onPointerDown={onSplitDrag}
          onDoubleClick={() => setSplit(DEFAULT_SPLIT)}
        />
        <div className="git-pane-side" data-pane="side" ref={sideRef}>{sideEl}</div>
      </div>
      </div>
    </WindowDialog>
  );
}
