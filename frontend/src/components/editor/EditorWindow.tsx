// The one editor window of a workspace: a WindowDialog holding a row of tabs
// and the document panels behind them.
//
// The window owns the frame, the title bar and which tab is active. It owns no
// document: each panel holds its own editor instance, its own save controller
// and the body the user has typed, and the title bar reaches the active one
// through a handle that panel registers. A window that held copies of those
// would have to answer for whichever copy was written last.
//
// Every open document stays mounted, including the ones behind inactive tabs.
// The editor reads `markdownSource` once at mount and owns the document from
// then on, so unmounting a panel to hide it throws away whatever is unsaved in
// it. Hiding is `display: none` and nothing else.
//
// @req FR-MDE-001
// @req FR-MDE-002
// @req FR-MDE-006
// @req FR-MDE-010
// @req FR-MDE-011
// @req FR-MDE-012
// @req FR-MDE-030

import { t, tn } from '../../i18n/i18n.ts';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { IconButton, IconToggleButton } from '../common';
import { Chip } from '../ui';
import { ContextMenu } from '../ContextMenu/ContextMenu';
import { WindowDialog } from '../dialog/WindowDialog';
import { readEditorTreePaneState, saveEditorTreePaneState } from '../../hooks/windowStateStorage.ts';
import { useResponsive } from '../../hooks/useResponsive.ts';
import { useLongPress } from '../../hooks/useLongPress.ts';
import type { DialogRect, DialogSize } from '../dialog/types';
// The window's own light surface. Imported here because the rules it sets are
// scoped to `.editor-window-surface`, which is this component's class.
import './EditorWindow.css';
import { EditorDocumentPanel, type EditorDocumentHandle } from './EditorDocumentPanel.tsx';
import type { ImageDocumentState } from '../../hooks/editorDocumentLoad.ts';
import { isOutsideSessionFolder, type DocumentEncoding } from './editorDocumentAccess.ts';
import { EditorFileTreePane } from './EditorFileTreePane.tsx';
import type { EditorPaneToggle } from './EditorDocumentToolbar.tsx';
import { useEditorTheme } from './useEditorTheme.ts';
import { buildTabCloseMenuItems, planBulkTabClose } from '../../utils/tabCloseMenu.ts';
import '../Modal/RenameModal.css';
import '../Modal/ConfirmModal.css';
import {
  applyPaneDrag,
  buildEditorWindowContextMenu,
  decidePaneAvailability,
  paneToggleLabelKey,
  clampPaneDragWidth,
  collapseAfterOpen,
  isEditorWindowMenuTarget,
  paneInitiallyCollapsed,
  renderPaneWidth,
  resetPaneWidth,
  type EditorWindowMenuTarget,
} from './editorFileTreePaneModel.ts';
import { EditorTabBar } from './EditorTabBar.tsx';
import { planEditorTabClose, planEditorWindowCloseControl } from './editorWindowCloseControl.ts';
import { createEditorWindowSaveShortcutHandler } from './editorWindowSaveShortcut.ts';
import { autoRefreshStore, createEditorFileWatcher, type ExternalAction, type StatResult } from './editorAutoRefresh.ts';
import { fileApi } from '../../services/api.ts';
import { isMissingFileError } from '../../utils/editorFileMenu.ts';
import { isElementNode, useOwnerDocument } from '../popout/ownerDocument.ts';
import { usePoppedWindow } from '../popout/popoutStore.ts';
import { editorPlacementControls, editorPopoutId, isEditorWindowOffScreen } from './editorWindowPopout.ts';
import { followDocument, remeasureEditors } from './editorViewDocument.ts';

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

// WindowDialog reads this into its uncontrolled rect on every mount, whatever
// `persistGeometry` says, and the controlled `rect` below then supersedes it.
const SUPERSEDED_DEFAULT_RECT: DialogRect = { x: 0, y: 0, width: 720, height: 520 };

const ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '4px',
};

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

/** One open document, as the window needs to know it. */
export interface EditorWindowTab {
  /** The normalized absolute file path. Identity of the tab. */
  filePath: string;
  /** The terminal tab this document saves to. */
  tabId: string;
  /** The content read from disk when the document opened. */
  bodyAtOpen: string;
  /** What the read reported. `unknown` opens the document read-only. @req FR-MDE-016 */
  encoding: DocumentEncoding;
  /** The other worktree the file was read from; the document opens read-only. @req SEC-FOP-002 */
  worktree?: string;
  /** Read from outside the session folder: read-only, and no file tree while in front. @req FR-MDE-035 AC-2 AC-3 */
  outside?: true;
  /** An image tab's bytes or read failure; absent or null for text. @req FR-MDE-018 */
  image?: ImageDocumentState | null;
  /** Bumped when the file is read again (FR-MDE-030); a new value remounts the panel. */
  revision?: number;
  /** The document differs from the file, as the panel last reported it. */
  dirty: boolean;
}

export interface EditorWindowProps {
  /** In the order they were opened, which is the order the row draws them. */
  tabs: readonly EditorWindowTab[];
  /** Which tab is on screen. Null only while the window is closing. */
  activeFilePath: string | null;
  onSelectTab: (filePath: string) => void;
  /** The tab's close control was used. The panel may prompt before it goes. */
  onCloseTab: (filePath: string) => void;
  /** Closes several tabs in one update, after any question was answered (FR-MDE-021). */
  onCloseTabs?: (filePaths: readonly string[], keepActive?: string) => void;
  /** An image tab moves to another image of its directory (FR-MDE-027). */
  onNavigateImage?: (fromPath: string, toPath: string) => void;
  rect: DialogRect;
  onRectChange: (rect: DialogRect) => void;
  /** Drag boundary. The stage, whatever the placement. */
  boundsElement?: string | Element;
  /**
   * The window can be moved and resized by hand.
   *
   * False on a mobile layout, where the window fills the stage: there is
   * nowhere to move it to, and a drag would emit a rect the host would cache --
   * a cache shared with the desktop layout, which would then open its windows
   * at a phone's size.
   * @req FR-MDE-001
   */
  placeable: boolean;
  /** The workspace this window belongs to. Its dialog id is derived from it. */
  workspaceId: string;
  /** The visibility predicate said no. The surface hides; nothing unmounts. */
  hidden: boolean;
  resolveTabSession: (tabId: string) => string | undefined;
  writeFile: (sessionId: string, path: string, content: string) => Promise<{ success: boolean }>;
  /**
   * The window is filling the stage right now.
   *
   * Passed in rather than held here: the placement is the layer's to own, and a
   * second copy in this component would answer for whichever of the two was
   * written last.
   */
  maximized: boolean;
  onToggleMaximize: () => void;
  onMinimize: () => void;
  /**
   * A document started, or stopped, differing from the file it was read from.
   * @req FR-MDE-008
   */
  onDirtyChange: (filePath: string, dirty: boolean) => void;
  /**
   * The working directory of a terminal tab's session, which is where the
   * left file-tree pane starts. Undefined while the tab has none to report.
   * @req FR-MDE-012
   */
  resolveTabCwd: (tabId: string) => string | undefined;
  /**
   * A file chosen in the left file-tree pane opens as a tab of this window,
   * bound to the active tab's terminal tab -- the route the explorer's files
   * take.
   * @req FR-MDE-012
   */
  onOpenFile: (filePath: string, tabId: string) => void;
  /** Files open in the editor, which the file tree pane draws bold. */
  openFileKeys?: ReadonlySet<string>;
  /** FR-MDE-030: read this document's file again and show it, if `canApply` still agrees. */
  onReloadDocument: (filePath: string, canApply: () => boolean) => Promise<'applied' | 'skipped' | 'failed' | 'gone'>;
  /**
   * The window was asked to go out and could not: show it in the page, whatever workspace the
   * main tab is on.
   * @req FR-MDE-036 AC-11
   */
  onShowInPage?: () => void;
  /** FR-MDE-030 AC-5: a short notice that outlives the window (the last tab may be closing). */
  onNotice: (message: string) => void;
}

async function statForWatch(sessionId: string, filePath: string): Promise<StatResult> {
  try {
    const stat = await fileApi.statPath(sessionId, filePath);
    return { modified: stat.modified, size: stat.size };
  } catch (error) {
    if (isMissingFileError(error)) return 'missing';
    throw error;
  }
}

/** A drag of the pane's splitter, from pointerdown to its end. */
interface PaneDrag {
  pointerId: number;
  startX: number;
  startWidth: number;
  /** The width the drag last produced: what is saved when it ends. */
  width: number;
  /** A press that never moved saves nothing, or it would save a clipped width. */
  moved: boolean;
}

function fileNameOf(filePath: string): string {
  const segments = filePath.split(/[\\/]/);
  return segments[segments.length - 1] || filePath;
}

/**
 * @req FR-MDE-001
 * @req FR-MDE-006
 */
export function EditorWindow({
  workspaceId,
  tabs,
  activeFilePath,
  onSelectTab,
  onCloseTab,
  onCloseTabs,
  onNavigateImage,
  rect,
  onRectChange,
  boundsElement,
  placeable,
  hidden: hiddenInPage,
  resolveTabSession,
  writeFile,
  maximized,
  onToggleMaximize,
  onMinimize,
  onDirtyChange,
  resolveTabCwd,
  onOpenFile,
  openFileKeys,
  onReloadDocument,
  onNotice,
  onShowInPage,
}: EditorWindowProps) {
  // @req FR-MDE-036 AC-2: out in a separate browser window the window is in no workspace's page.
  const popoutId = editorPopoutId(workspaceId);
  const popped = usePoppedWindow(popoutId);
  const detached = popped !== null;
  const home = useOwnerDocument();
  // The document and window this window's DOM is in right now.
  const owner = popped?.owner ?? home;
  const hidden = isEditorWindowOffScreen({ hidden: hiddenInPage, detached });
  const { isMobile } = useResponsive();
  const placementControls = editorPlacementControls({ detached, isMobile });
  const actionsRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLElement | null>(null);
  const shownFrameDisplayRef = useRef<string | null>(null);
  const shownSurfaceDisplayRef = useRef<string | null>(null);

  // What each mounted panel handed over. A plain ref rather than state: the
  // window reads it inside callbacks, never during a render, so a registration
  // arriving between renders does not need one of its own.
  const handlesRef = useRef(new Map<string, EditorDocumentHandle>());

  const registerHandle = useCallback((filePath: string, handle: EditorDocumentHandle | null) => {
    if (handle === null) {
      handlesRef.current.delete(filePath);
      return;
    }
    handlesRef.current.set(filePath, handle);
  }, []);

  // ---------------------------------------------------------------------------
  // FR-MDE-030: follow the active tab's file on disk while the toggle is on and the window is on
  // screen. A clean tab reloads or closes; a tab with unsaved edits asks with a bar.
  const autoRefresh = useSyncExternalStore(autoRefreshStore.subscribe, autoRefreshStore.get);
  // @req FR-MDE-036 AC-5: the browser window the editor is in decides whether it is seen.
  const [pageVisible, setPageVisible] = useState(() => owner.document.visibilityState !== 'hidden');
  useEffect(() => {
    const ownerDocument = owner.document;
    const onVisibility = () => setPageVisible(ownerDocument.visibilityState !== 'hidden');
    onVisibility();
    ownerDocument.addEventListener('visibilitychange', onVisibility);
    return () => ownerDocument.removeEventListener('visibilitychange', onVisibility);
  }, [owner]);
  // One bar per file: a bar on a tab behind another stays until that tab is decided.
  const [externalPrompts, setExternalPrompts] = useState<ReadonlyMap<string, 'changed' | 'deleted'>>(() => new Map());
  const setPrompt = useCallback((filePath: string, kind: 'changed' | 'deleted') => {
    setExternalPrompts((current) => (current.get(filePath) === kind ? current : new Map(current).set(filePath, kind)));
  }, []);
  const dropPrompt = useCallback((filePath: string) => {
    setExternalPrompts((current) => {
      if (!current.has(filePath)) return current;
      const next = new Map(current);
      next.delete(filePath);
      return next;
    });
  }, []);
  const documentsRef = useRef<HTMLDivElement | null>(null);
  // AC-3: a reloaded markdown or code tab comes back at the scroll position it had.
  const pendingScrollRef = useRef<{ filePath: string; top: number } | null>(null);
  const onExternalActionRef = useRef<(action: Exclude<ExternalAction, 'none'>, filePath: string) => void>(() => {});
  onExternalActionRef.current = (action, filePath) => {
    if (action === 'reload') {
      reloadKeepingScroll(filePath, () => !(handlesRef.current.get(filePath)?.isDirty() ?? false));
      return;
    }
    if (action === 'close') {
      onCloseTab(filePath);
      onNotice(t('editor.autoRefresh.closed', { name: fileNameOf(filePath) }));
      return;
    }
    setPrompt(filePath, action === 'ask-reload' ? 'changed' : 'deleted');
  };
  // AC-3, AC-4: the read is checked again when it lands; edits typed meanwhile turn it into the
  // question, and a failed read is tried again on the next check.
  const reloadKeepingScroll = (filePath: string, canApply: () => boolean) => {
    const scroller = documentsRef.current?.querySelector<HTMLElement>(`[data-document-id="${CSS.escape(filePath)}"] .cm-scroller`);
    const top = scroller?.scrollTop ?? null;
    void onReloadDocument(filePath, canApply).then((outcome) => {
      if (outcome === 'applied') {
        pendingScrollRef.current = top === null ? null : { filePath, top };
        dropPrompt(filePath);
        return;
      }
      if (outcome === 'skipped') {
        if (handlesRef.current.get(filePath)?.isDirty()) setPrompt(filePath, 'changed');
        return;
      }
      if (outcome === 'failed') watcherRef.current?.retry(filePath);
    });
  };
  const watcherRef = useRef<ReturnType<typeof createEditorFileWatcher> | null>(null);
  if (watcherRef.current === null) {
    watcherRef.current = createEditorFileWatcher({
      stat: statForWatch,
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (handle) => window.clearTimeout(handle as number),
      now: () => performance.now(),
      onAction: (action, filePath) => onExternalActionRef.current(action, filePath),
    });
  }
  useEffect(() => () => watcherRef.current?.stop(), []);
  // Saves go through the watcher, so this editor's own write is not taken as a change (AC-2).
  const watchedWriteFile = useCallback((sessionId: string, path: string, content: string) => {
    const write = writeFile(sessionId, path, content);
    watcherRef.current?.noteSave(path, sessionId, write);
    // A saved file is decided: its bar, changed or deleted, goes.
    write.then(() => dropPrompt(path), () => {});
    return write;
  }, [dropPrompt, writeFile]);

  const activeTab = tabs.find(tab => tab.filePath === activeFilePath) ?? null;

  // FR-MDE-030 AC-1, AC-2: only the active tab of a window on screen, and only while on.
  const watchSessionId = activeTab === null ? undefined : resolveTabSession(activeTab.tabId);
  const watchedPath = activeTab?.filePath ?? null;
  useEffect(() => {
    const watcher = watcherRef.current;
    if (watcher === null) return;
    const on = autoRefresh && !hidden && pageVisible && activeTab !== null && watchSessionId !== undefined && watchedPath !== null;
    watcher.watch(on ? {
      filePath: watchedPath,
      sessionId: watchSessionId,
      isDirty: () => handlesRef.current.get(watchedPath)?.isDirty() ?? false,
    } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- activeTab is read for presence; its path is a dependency
  }, [autoRefresh, hidden, pageVisible, watchedPath, watchSessionId, activeTab?.revision]);
  // AC-3: put a reloaded document back at its scroll position once its editor has mounted.
  useEffect(() => {
    const pending = pendingScrollRef.current;
    if (pending === null || pending.filePath !== watchedPath) return undefined;
    let frames = 0;
    let handle = 0;
    const restore = () => {
      const scroller = documentsRef.current?.querySelector<HTMLElement>(`[data-document-id="${CSS.escape(pending.filePath)}"] .cm-scroller`);
      if (scroller) {
        scroller.scrollTop = pending.top;
        pendingScrollRef.current = null;
        return;
      }
      frames += 1;
      if (frames < 30) handle = owner.window.requestAnimationFrame(restore);
      else pendingScrollRef.current = null;
    };
    handle = owner.window.requestAnimationFrame(restore);
    return () => owner.window.cancelAnimationFrame(handle);
  }, [owner, watchedPath, activeTab?.revision]);

  // @req FR-MDE-036 AC-4: editors that changed document are pointed at it, and measured again
  // when the area they share changes size -- the separate window resized, the tree pane moved --
  // or another tab comes forward.
  useLayoutEffect(() => {
    const documents = documentsRef.current;
    if (documents === null) return undefined;
    followDocument(documents, owner.document);
    if (!detached) return undefined;
    const observer = new owner.window.ResizeObserver(() => remeasureEditors(documents));
    observer.observe(documents);
    return () => observer.disconnect();
  }, [detached, owner]);
  useEffect(() => {
    if (detached && documentsRef.current !== null) remeasureEditors(documentsRef.current);
  }, [activeFilePath, detached]);
  const activeTabClosed = activeTab !== null && resolveTabSession(activeTab.tabId) === undefined;

  // The left file-tree pane follows the active tab's session (FR-MDE-012 AC-5).
  // Without a live session or a directory to start from there is nothing to
  // list, so the pane is not mounted at all.
  const paneSessionId = activeTab === null ? undefined : resolveTabSession(activeTab.tabId);
  const paneCwd = activeTab === null ? undefined : resolveTabCwd(activeTab.tabId);
  const paneMounted = paneSessionId !== undefined && paneCwd !== undefined && paneCwd !== '';
  // @req FR-MDE-035 AC-3: the tree lists the session folder, so it does not show while a document
  // from outside it is in front. It stays mounted, hidden, so its folders and the fold come back.
  const paneAvailability = decidePaneAvailability({
    sessionReady: paneMounted,
    documentOutside: activeTab !== null && isOutsideSessionFolder(activeTab),
  });
  const paneShown = paneAvailability === 'available';

  // Width and fold are the workspace's (AC-12). The saved width is what the
  // user chose; what is drawn is that width clipped to this window (AC-11), and
  // the clip never flows back into what is saved.
  const [savedPane] = useState(() => readEditorTreePaneState(workspaceId));
  const [paneWidth, setPaneWidth] = useState(savedPane.width);
  const [paneCollapsed, setPaneCollapsed] = useState(() => paneInitiallyCollapsed({ isMobile, savedCollapsed: savedPane.collapsed }));
  // A pane that was never opened is never mounted, so a window that does not
  // use it lists no directory. Once opened it stays mounted while folded, so
  // expanded folders and the selection survive a close and reopen.
  const [paneEverOpened, setPaneEverOpened] = useState(!paneCollapsed);
  // @req FR-MDE-036 AC-4: out, the window is as wide as its separate browser window, not as the
  // in-page rect it keeps for coming back.
  const [outWidth, setOutWidth] = useState<number | null>(null);
  useEffect(() => {
    if (!detached) {
      setOutWidth(null);
      return undefined;
    }
    const ownerWindow = owner.window;
    const measure = () => setOutWidth(ownerWindow.innerWidth);
    measure();
    ownerWindow.addEventListener('resize', measure);
    return () => ownerWindow.removeEventListener('resize', measure);
  }, [detached, owner]);
  const windowWidth = outWidth ?? rect.width;
  const paneRenderWidth = renderPaneWidth(paneWidth, windowWidth);
  const paneDragRef = useRef<PaneDrag | null>(null);

  // A phone's fold is not remembered: the pane always starts folded there, and
  // opening it for one file must not open it on the desktop next time.
  const setPaneOpen = useCallback((open: boolean) => {
    // With no session to list, or a document from outside the session folder in
    // front, there is no pane to open or fold; flipping the state would change
    // and save a fold the user cannot see. @req FR-MDE-035 AC-3
    if (!paneShown) return;
    setPaneCollapsed(!open);
    if (open) setPaneEverOpened(true);
    if (!isMobile) saveEditorTreePaneState(workspaceId, { width: paneWidth, collapsed: !open });
  }, [isMobile, paneShown, paneWidth, workspaceId]);

  // A window narrowed to phone width would leave the pane covering the
  // document; it folds, and that fold is not saved.
  useEffect(() => {
    if (isMobile) setPaneCollapsed(true);
  }, [isMobile]);

  const startPaneDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    // The drag starts from the width on screen, so the band does not jump when
    // the saved width is wider than this window allows.
    paneDragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: paneRenderWidth, width: paneWidth, moved: false };
  };

  const movePaneDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = paneDragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    drag.width = applyPaneDrag(drag.startWidth, event.clientX - drag.startX, windowWidth);
    drag.moved = true;
    setPaneWidth(drag.width);
  };

  // Saved once, when the drag ends: a pointermove fires many times a second.
  const endPaneDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = paneDragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    paneDragRef.current = null;
    if (drag.moved) saveEditorTreePaneState(workspaceId, { width: drag.width, collapsed: paneCollapsed });
  };

  // Clamped to this window, so a reset in a narrow window does not save a
  // width past its cap.
  const resetPaneDrag = () => {
    const width = clampPaneDragWidth(resetPaneWidth(), windowWidth);
    setPaneWidth(width);
    saveEditorTreePaneState(workspaceId, { width, collapsed: paneCollapsed });
  };

  // The close button is inside the pane, and folding hides it with focus on
  // it, which drops focus to body and leaves the editor's shortcuts dead.
  // Focus moves to the window surface first, which is what those shortcuts
  // measure against.
  const closePane = useCallback(() => {
    surfaceRef.current?.focus({ preventScroll: true });
    setPaneOpen(false);
  }, [setPaneOpen]);

  // On a phone the pane covers the document, so it folds once a file is open.
  const handlePaneOpenFile = useCallback((filePath: string) => {
    if (activeTab === null) return;
    onOpenFile(filePath, activeTab.tabId);
    if (collapseAfterOpen(isMobile)) setPaneCollapsed(true);
  }, [activeTab, isMobile, onOpenFile]);

  // The window menu opens only on the empty parts of the tab bar and the title
  // bar (AC-2). The document keeps the browser's own menu, which is in real use
  // in an editor.
  const [windowMenu, setWindowMenu] = useState<{ x: number; y: number } | null>(null);
  const windowMenuItems = buildEditorWindowContextMenu({
    paneOpen: paneShown && !paneCollapsed,
    paneAvailable: paneShown,
    onTogglePane: () => setPaneOpen(paneCollapsed),
  });

  const handleTabBarContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    const target: EditorWindowMenuTarget = isElementNode(event.target) && event.target.closest('.editor-tab') !== null
      ? 'tab'
      : 'tabbar-empty';
    if (!isEditorWindowMenuTarget(target)) return;
    event.preventDefault();
    setWindowMenu({ x: event.clientX, y: event.clientY });
  };

  // iOS Safari raises no contextmenu for a long press, so on a phone the same
  // menu is reached by holding the same empty areas. Touch only: a held mouse
  // button on the title bar is the start of a drag.
  const openWindowMenuAt = useCallback((point: { clientX: number; clientY: number }) => {
    setWindowMenu({ x: point.clientX, y: point.clientY });
  }, []);
  const {
    onTouchStart: startWindowMenuLongPress,
    onTouchMove: moveWindowMenuLongPress,
    onTouchEnd: endWindowMenuLongPress,
  } = useLongPress(openWindowMenuAt);

  const handleTabBarTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    const target: EditorWindowMenuTarget = isElementNode(event.target) && event.target.closest('.editor-tab') !== null
      ? 'tab'
      : 'tabbar-empty';
    if (!isEditorWindowMenuTarget(target)) return;
    startWindowMenuLongPress(event);
  };

  // WindowDialog portals into document.body and forwards no ref, so both nodes
  // are reached from one this component owns. They are different nodes and are
  // used for different things: the surface is what focus is measured against,
  // and the frame -- react-rnd's positioned root -- is what hiding and raising
  // act on. Hiding the surface alone would leave that root behind at full rect
  // with `pointer-events: auto` and its resize handles live, so an invisible
  // window would still swallow clicks meant for the terminal underneath.
  //
  // The frame goes into state rather than only a ref so the effects below re-run
  // when it resolves, instead of resting on layout effects running first.
  const [frame, setFrame] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const surface = actionsRef.current?.closest<HTMLElement>('.window-dialog-surface') ?? null;
    surfaceRef.current = surface;

    const nextFrame = surface?.closest<HTMLElement>('.window-dialog') ?? null;
    setFrame((previous) => (previous === nextFrame ? previous : nextFrame));
  });

  // Both nodes are hidden, and each for its own reason.
  //
  // The surface is what the criterion names, and it is what an assertion can
  // read: `display` is not inherited, so a surface inside a hidden frame still
  // computes the `flex` its stylesheet gives it.
  //
  // The frame -- react-rnd's positioned root -- has to go too. Hiding the
  // surface alone would leave that root at its full rect with
  // `pointer-events: auto` and its resize handles live, so an invisible window
  // would still swallow clicks meant for the terminal underneath it.
  //
  // Each remembers the value it had rather than being restored to an empty
  // string: react-rnd writes the frame's, and the surface's comes from a
  // stylesheet.
  // @req FR-MDE-002
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (frame === null || surface === null) return;

    if (shownFrameDisplayRef.current === null) {
      shownFrameDisplayRef.current = frame.style.display;
    }
    if (shownSurfaceDisplayRef.current === null) {
      shownSurfaceDisplayRef.current = surface.style.display;
    }

    frame.style.display = hidden ? 'none' : shownFrameDisplayRef.current;
    surface.style.display = hidden ? 'none' : shownSurfaceDisplayRef.current;
  }, [frame, hidden]);

  // WindowDialog draws the title bar and takes no menu for it, so its right
  // click is reached with a native listener on the node it renders.
  // @req FR-MDE-012
  useEffect(() => {
    const titlebar = frame?.querySelector<HTMLElement>('.window-dialog-titlebar') ?? null;
    if (titlebar === null) return undefined;
    const handleTitlebarContextMenu = (event: globalThis.MouseEvent) => {
      const target: EditorWindowMenuTarget = isElementNode(event.target) && event.target.closest('button') !== null
        ? 'titlebar-button'
        : 'titlebar-empty';
      if (!isEditorWindowMenuTarget(target)) return;
      event.preventDefault();
      setWindowMenu({ x: event.clientX, y: event.clientY });
    };
    // The title bar is a node WindowDialog renders, so its long press takes
    // native listeners too. useLongPress only reads `touches`, which the native
    // event carries with the same shape.
    const handleTitlebarTouchStart = (event: globalThis.TouchEvent) => {
      const target: EditorWindowMenuTarget = isElementNode(event.target) && event.target.closest('button') !== null
        ? 'titlebar-button'
        : 'titlebar-empty';
      if (!isEditorWindowMenuTarget(target)) return;
      startWindowMenuLongPress(event as unknown as ReactTouchEvent);
    };
    const handleTitlebarTouchMove = (event: globalThis.TouchEvent) => moveWindowMenuLongPress(event as unknown as ReactTouchEvent);
    titlebar.addEventListener('contextmenu', handleTitlebarContextMenu);
    titlebar.addEventListener('touchstart', handleTitlebarTouchStart);
    titlebar.addEventListener('touchmove', handleTitlebarTouchMove);
    titlebar.addEventListener('touchend', endWindowMenuLongPress);
    titlebar.addEventListener('touchcancel', endWindowMenuLongPress);
    return () => {
      titlebar.removeEventListener('contextmenu', handleTitlebarContextMenu);
      titlebar.removeEventListener('touchstart', handleTitlebarTouchStart);
      titlebar.removeEventListener('touchmove', handleTitlebarTouchMove);
      titlebar.removeEventListener('touchend', endWindowMenuLongPress);
      titlebar.removeEventListener('touchcancel', endWindowMenuLongPress);
    };
  }, [endWindowMenuLongPress, frame, moveWindowMenuLongPress, startWindowMenuLongPress]);

  const saveActive = useCallback(() => {
    if (activeFilePath === null) return;
    handlesRef.current.get(activeFilePath)?.save();
  }, [activeFilePath]);

  // Focus decides which window writes, and the active tab decides which
  // document it writes. There is one window per workspace, so the first half no
  // longer separates windows from each other -- what it still separates is the
  // editor from the rest of the page, which is what the criterion asks for.
  //
  // The whole surface counts, not just the editor: the title bar, the drag
  // handle and the close button are inside the window the user is looking at,
  // and pressing the close button then cancelling must not leave the shortcut
  // dead.
  // @req FR-MDE-006
  useEffect(() => {
    if (activeTab === null) return undefined;
    const { filePath, tabId } = activeTab;

    const handle = createEditorWindowSaveShortcutHandler({
      listWindows: () => {
        // A document whose terminal tab has closed has no save path at all, so
        // its press is not taken from the browser either.
        if (resolveTabSession(tabId) === undefined) {
          return [];
        }

        // @req FR-MDE-036 AC-4: the focus is read in the document the window is in.
        const active = owner.document.activeElement;
        if (active === null) {
          return [];
        }

        const surface = surfaceRef.current;
        const focused = surface !== null && surface.contains(active);

        return [{ documentId: filePath, focused }];
      },
      save: () => saveActive(),
    });

    const onKeyDown = (event: KeyboardEvent) => handle(event);
    const ownerDocument = owner.document;
    ownerDocument.addEventListener('keydown', onKeyDown);
    return () => ownerDocument.removeEventListener('keydown', onKeyDown);
  }, [activeTab, owner, resolveTabSession, saveActive]);

  /**
   * The title bar's close control closes the active document -- one per press.
   *
   * It goes through that document's own panel, which is the same path the
   * tab's own `x` takes, so the close branches of FR-MDE-006 decide whether
   * anything is asked. Closing the tab behind the panel's back would discard
   * an unsaved body with no prompt.
   *
   * The window is not closed here, and there is no longer anything that
   * closes it: it disappears when its last document does, which is already
   * what closing the last tab produces.
   * @req FR-MDE-011
   */
  /**
   * Closes one document through its own panel, so the dirty branches of
   * FR-MDE-006 decide whether anything is asked. Both the tab's `x` and the
   * title bar control come here. A background tab is brought forward first:
   * its panel is hidden, and a hidden panel cancels the prompt it raises.
   * @req FR-MDE-011
   */
  const requestCloseTab = useCallback((filePath: string) => {
    const handle = handlesRef.current.get(filePath);
    // A tab whose panel has not registered yet has no unsaved body to lose,
    // so closing it directly is the same answer the panel would have given.
    if (handle === undefined) {
      onCloseTab(filePath);
      return;
    }

    if (planEditorTabClose({ activeFilePath, filePath }).select) {
      onSelectTab(filePath);
    }
    handle.requestClose();
  }, [activeFilePath, onCloseTab, onSelectTab]);

  const requestCloseActiveTab = useCallback(() => {
    const plan = planEditorWindowCloseControl({ tabs, activeFilePath });
    if (plan.kind === 'nothing') return;

    requestCloseTab(plan.filePath);
  }, [activeFilePath, requestCloseTab, tabs]);

  // The tab menu: 이 탭 닫기 · 다른 탭 닫기 · 모든 탭 닫기 (FR-MDE-021).
  // 이 탭 닫기 is the tab's own x. The two batch closes ask one question when
  // any target has unsaved changes, then close in one update.
  // @req FR-MDE-021
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; filePath: string } | null>(null);
  const [bulkClosePrompt, setBulkClosePrompt] = useState<{
    targets: string[];
    dirty: string[];
    keep?: string;
  } | null>(null);

  const closeBatch = useCallback((filePaths: readonly string[], keep?: string) => {
    if (filePaths.length === 0) return;
    if (onCloseTabs !== undefined) {
      onCloseTabs(filePaths, keep);
      return;
    }
    for (const filePath of filePaths) onCloseTab(filePath);
  }, [onCloseTab, onCloseTabs]);

  const requestBulkClose = useCallback((keep: string | null) => {
    const plan = planBulkTabClose(tabs.map(tab => ({ id: tab.filePath, dirty: tab.dirty })), keep);
    if (plan.dirty.length === 0) {
      closeBatch(plan.targets, keep ?? undefined);
      return;
    }
    setBulkClosePrompt({ targets: plan.targets, dirty: plan.dirty, keep: keep ?? undefined });
  }, [closeBatch, tabs]);

  const answerBulkClose = useCallback(async (choice: 'save' | 'discard' | 'cancel') => {
    const prompt = bulkClosePrompt;
    setBulkClosePrompt(null);
    if (prompt === null || choice === 'cancel') return;
    if (choice === 'discard') {
      closeBatch(prompt.targets, prompt.keep);
      return;
    }
    // Save each dirty document; one that fails stays open with its own error.
    const failed = new Set<string>();
    for (const filePath of prompt.dirty) {
      const handle = handlesRef.current.get(filePath);
      const saved = handle === undefined ? false : await handle.saveForClose();
      if (!saved) failed.add(filePath);
    }
    closeBatch(prompt.targets.filter(filePath => !failed.has(filePath)), prompt.keep);
  }, [bulkClosePrompt, closeBatch]);

  const tabMenuItems = tabMenu === null ? [] : buildTabCloseMenuItems({
    tabCount: tabs.length,
    onCloseThis: () => requestCloseTab(tabMenu.filePath),
    onCloseOthers: () => requestBulkClose(tabMenu.filePath),
    onCloseAll: () => requestBulkClose(null),
  });

  // Escape answers the question with cancel, as the single-document prompt does.
  useEffect(() => {
    if (bulkClosePrompt === null) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') void answerBulkClose('cancel');
    };
    const ownerDocument = owner.document;
    ownerDocument.addEventListener('keydown', onKeyDown);
    return () => ownerDocument.removeEventListener('keydown', onKeyDown);
  }, [answerBulkClose, bulkClosePrompt, owner]);

  // The file tree pane, also on the window menu (FR-MDE-012 AC-2/AC-3). The
  // menu alone was too hard to find, so each document's toolbar carries a
  // toggle, left of the wrap toggle (FR-MDE-020 AC-8). Disabled, with the
  // reason as its tooltip, when this document's terminal has no session or folder.
  // @req FR-MDE-020
  const paneToggle = useMemo<EditorPaneToggle>(() => ({
    pressed: paneShown && !paneCollapsed,
    disabled: !paneShown,
    label: t(paneToggleLabelKey(paneAvailability)),
    onToggle: () => setPaneOpen(paneCollapsed),
  }), [paneAvailability, paneCollapsed, paneShown, setPaneOpen]);

  // Dark mode reaches the tab bar and the tree pane too (FR-MDE-020 AC-9):
  // in light the tab bar, the splitter and the pane stand on the paper surface
  // beside the white document, and in dark they keep the chrome tokens.
  const [theme] = useEditorTheme();
  const paneSurface = theme === 'light' ? 'paper' : undefined;
  const activePrompt = activeFilePath === null ? undefined : externalPrompts.get(activeFilePath);

  const titlebarActions = (
    <div ref={actionsRef} style={ACTIONS_STYLE} className="editor-window-actions">
      {activeTabClosed && (
        <Chip tone="warn" title={t('editor.window.tabClosedTitle')}>
          {t('editor.window.cannotSave')}
        </Chip>
      )}
      <button
        type="button"
        className="editor-auto-refresh"
        aria-pressed={autoRefresh}
        title={t('editor.autoRefresh.toggleHint')}
        onClick={() => autoRefreshStore.set(!autoRefresh)}
      >
        <span className="editor-auto-refresh-dot" aria-hidden="true" />
        {t('editor.autoRefresh.toggle')}
      </button>
      <IconButton
        icon="save"
        label={t('common.save')}
        disabled={activeTabClosed || activeTab === null}
        onClick={saveActive}
      />
      {/* One control for an axis with two ends, so the drawing says which end
          the window is at. Two separate buttons would have left that to the
          user to work out from the window itself. */}
      {placementControls.showMaximizeToggle && (
        <IconToggleButton
          pressed={maximized}
          icons={{ on: 'restore', off: 'maximize' }}
          label={t('editor.window.maximize')}
          onToggle={onToggleMaximize}
        />
      )}
      {placementControls.showMinimize && (
        <IconButton
          icon="minimize"
          label={t('editor.window.minimize')}
          onClick={onMinimize}
        />
      )}
    </div>
  );

  return (
    <WindowDialog
      dialogId={editorWindowDialogId(workspaceId)}
      title={activeTab === null ? t('editor.window.title') : fileNameOf(activeTab.filePath)}
      mode="modeless"
      defaultRect={SUPERSEDED_DEFAULT_RECT}
      minSize={EDITOR_WINDOW_MIN_SIZE}
      onClose={requestCloseActiveTab}
      showCloseButton
      resizable={placeable}
      movable={placeable}
      persistGeometry={false}
      surfaceClassName="editor-window-surface"
      rect={rect}
      onRectChange={onRectChange}
      boundsElement={boundsElement}
      popout={{ id: popoutId, titleKey: 'editor.window.title' }}
      onPopOutRefused={onShowInPage}
      titlebarActions={titlebarActions}
      onTitlebarDoubleClick={placementControls.showMaximizeToggle ? onToggleMaximize : undefined}
      dirty={activeTab?.dirty === true}
    >
      {/* The pane sits left of the tab bar rather than under it: the tabs
          belong to the documents, the tree to the whole window (design 9.1). */}
      <div className="editor-window-row" data-editor-theme={theme}>
        {paneMounted && paneEverOpened && activeTab !== null && (
          <EditorFileTreePane
            workspaceId={workspaceId}
            tabId={activeTab.tabId}
            sessionId={paneSessionId}
            sessionCwd={paneCwd}
            hidden={paneCollapsed || !paneShown}
            isMobile={isMobile}
            style={{ width: paneRenderWidth }}
            onClose={closePane}
            onOpenFile={handlePaneOpenFile}
            theme={theme}
            openFileKeys={openFileKeys}
          />
        )}
        {paneShown && !paneCollapsed && !isMobile && (
          <div
            className="editor-tree-splitter"
            data-surface={paneSurface}
            role="separator"
            aria-orientation="vertical"
            aria-label={t('editor.fileTree.width')}
            onPointerDown={startPaneDrag}
            onPointerMove={movePaneDrag}
            onPointerUp={endPaneDrag}
            onPointerCancel={endPaneDrag}
            onLostPointerCapture={endPaneDrag}
            onDoubleClick={resetPaneDrag}
          />
        )}
        <div className="editor-window-documents" ref={documentsRef}>
          <div
            className="editor-tab-bar-host"
            data-surface={paneSurface}
            onContextMenu={handleTabBarContextMenu}
            onTouchStart={handleTabBarTouchStart}
            onTouchMove={moveWindowMenuLongPress}
            onTouchEnd={endWindowMenuLongPress}
            onTouchCancel={endWindowMenuLongPress}
          >
            <EditorTabBar
              tabs={tabs}
              activeFilePath={activeFilePath}
              onSelect={onSelectTab}
              onClose={requestCloseTab}
              onContextMenu={(filePath, point) => setTabMenu({ ...point, filePath })}
            />
          </div>
          {activePrompt !== undefined && activeFilePath !== null && (
            <div className={`editor-external-bar is-${activePrompt}`} data-surface={paneSurface} role="alert">
              <span className="editor-external-message">
                {activePrompt === 'changed' ? t('editor.autoRefresh.changed') : t('editor.autoRefresh.deleted')}
              </span>
              {activePrompt === 'changed' ? (
                <>
                  <button type="button" className="is-primary" onClick={() => { dropPrompt(activeFilePath); reloadKeepingScroll(activeFilePath, () => true); }}>{t('editor.autoRefresh.reload')}</button>
                  <button type="button" onClick={() => dropPrompt(activeFilePath)}>{t('editor.autoRefresh.keep')}</button>
                </>
              ) : (
                <>
                  <button type="button" className="is-primary" onClick={() => handlesRef.current.get(activeFilePath)?.save()}>{t('editor.autoRefresh.resave')}</button>
                  <button type="button" onClick={() => { dropPrompt(activeFilePath); onCloseTab(activeFilePath); }}>{t('editor.autoRefresh.discard')}</button>
                </>
              )}
            </div>
          )}
          {tabs.map(tab => (
            <EditorDocumentPanel
              key={`${tab.filePath}#${tab.revision ?? 0}`}
              filePath={tab.filePath}
              tabId={tab.tabId}
              bodyAtOpen={tab.bodyAtOpen}
              encoding={tab.encoding}
              worktree={tab.worktree}
              outside={tab.outside}
              image={tab.image ?? null}
              hidden={tab.filePath !== activeFilePath}
              resolveTabSession={resolveTabSession}
              writeFile={watchedWriteFile}
              onDirtyChange={(dirty) => onDirtyChange(tab.filePath, dirty)}
              onClose={() => onCloseTab(tab.filePath)}
              onRegisterHandle={registerHandle}
              paneToggle={paneToggle}
              onNavigateImage={onNavigateImage === undefined ? undefined : (toPath) => onNavigateImage(tab.filePath, toPath)}
              reloaded={(tab.revision ?? 0) > 0}
              onOpenLinkedFile={(linkedPath) => onOpenFile(linkedPath, tab.tabId)}
            />
          ))}
        </div>
        {windowMenu !== null && (
          <ContextMenu position={windowMenu} items={windowMenuItems} onClose={() => setWindowMenu(null)} />
        )}
        {tabMenu !== null && (
          <ContextMenu position={{ x: tabMenu.x, y: tabMenu.y }} items={tabMenuItems} onClose={() => setTabMenu(null)} />
        )}
        {bulkClosePrompt !== null && (
          <div className="modal-overlay editor-bulk-close-prompt" onClick={() => void answerBulkClose('cancel')}>
            <div className="modal-content" onClick={(event) => event.stopPropagation()}>
              <h2 className="modal-title">{t('editor.close.unsavedTitle')}</h2>
              <p className="confirm-message">
                {tn('editor.close.bulkMessage', bulkClosePrompt.dirty.length)}
              </p>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => void answerBulkClose('cancel')}>
                  {t('common.cancel')}
                </button>
                <button type="button" className="btn-cancel btn-destructive" onClick={() => void answerBulkClose('discard')}>
                  {t('editor.close.dontSave')}
                </button>
                <button type="button" className="btn-submit" onClick={() => void answerBulkClose('save')}>
                  {t('editor.close.saveAll')}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </WindowDialog>
  );
}
