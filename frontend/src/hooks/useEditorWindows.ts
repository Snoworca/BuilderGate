// The open editor windows, the path context menu that creates them and the
// header tray that lists them, held in one place so that `AppContent` carries
// the wiring rather than the rules.
//
// Every decision this hook makes is delegated: the menu items, the duplicate
// key, the anchor tab and what a failed read means to `editorFileMenu`; the
// tray scope and the revival to `editorTrayModel`; the placement transitions to
// `editorWindowPlacement`. What is left here is React state and the order the
// steps run in, which is exactly the part this repository's frontend suite
// cannot test -- there is no DOM environment and no renderer.
//
// The window rect is deliberately absent from the decisions above. It is
// computed by `EditorWindowLayer`, which is the only place that knows the
// terminal host registry and every window at once, and it is never stored here.
// The one rect this hook does hold is the one a drag produced, which arrives
// through `updateWindowRect` and is what a `floating` window floats at.
//
// @req FR-MDE-007
// @req FR-MDE-008

import { t } from '../i18n/i18n.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ContextMenuItem } from '../components/ContextMenu/ContextMenu';
import type { DialogRect } from '../components/dialog/types';
import {
  toEditorWindowRecord,
  type EditorWindowRecord,
} from '../components/editor/editorWindowRecord.ts';
import { selectRestorableDocuments } from './editorRestoreAdmission.ts';
import type { UseWindowStateResult } from './useWindowState.ts';
import { gitSummaryStore } from '../components/Git/gitStores.ts';
import {
  createEditorWindowPlacementState,
  enterFloating,
  toggleMaximize,
  type EditorWindowPlacement,
} from '../components/editor/editorWindowPlacement.ts';
import {
  closeEditorTab,
  closeEditorTabs,
  selectEditorTab,
} from '../components/editor/editorWindowTabs.ts';
import { raiseDialogById } from '../components/dialog/dialogStack.ts';
import { actedInPoppedWindow, focusPoppedWindow, requestPopOut, returnToPage, usePoppedWindow, type PoppedWindow } from '../components/popout/popoutStore.ts';
import { saveWindowStateForWorkspace } from './windowStateStorage.ts';
import type { OwnerDocument } from '../components/popout/ownerDocument.ts';
import { decideEditorOpenPlacement, editorPopoutId } from '../components/editor/editorWindowPopout.ts';
import {
  editorWindowDialogId,
  EDITOR_WINDOW_MIN_SIZE,
} from '../components/editor/editorWindowIdentity.ts';
import { computeInitialEditorWindowRect } from '../components/editor/editorWindowInitialRect.ts';
import { EDITOR_WINDOW_BOUNDS_SELECTOR } from '../components/editor/editorWindowBounds.ts';
import {
  readEditorWindowGeometry,
  writeEditorWindowGeometry,
} from '../components/editor/editorWindowGeometryCache.ts';
import {
  resolveEditorWindowPlacementMode,
} from '../components/editor/editorWindowPlacementMode.ts';
import {
  minimizeEditorWindow,
  type EditorWindowScreen,
} from '../components/editor/editorWindowVisibility.ts';
import {
  countEditorTrayWindows,
  hasEditorTrayWindows,
  listEditorTrayEntries,
  type EditorTrayWindow,
} from '../components/editor/editorTrayModel.ts';
import {
  buildEditorFileMenuItems,
  resolveEditorFilePath,
  selectEditorPathMenuTab,
  type EditorFileMenuSelection,
} from '../utils/editorFileMenu.ts';
import { fileApi } from '../services/api';
import {
  parseEditorOpenRequest,
  planEditorRemoteOpen,
  type EditorOpenRequest,
} from '../components/editor/editorRemoteOpen.ts';
import { requestHtmlView, setHtmlViewHint, type HtmlView } from '../components/editor/htmlTabModel.ts';
import { planImageStep } from '../components/editor/imageSiblings.ts';
import {
  loadDocument,
  planOpenDocument,
  type LoadedDocument,
  type OpenDocumentRecord,
} from './editorDocumentLoad.ts';

/**
 * One open document: a tab of its workspace's editor window.
 *
 * The placement fields that used to sit here have moved up to the window, which
 * there is now one of per workspace. What stays is what differs between
 * documents -- where it came from, where it saves to, and whether it is
 * unsaved.
 * @req FR-MDE-007
 * @req FR-MDE-008
 */
// An image is a document too: `kind` and `image` ride on the same record, so
// the tab bar, the tray and the close path read it as they read any other.
// @req FR-MDE-018
export type EditorDocumentState = OpenDocumentRecord;

/** The reads the open and restore paths go through. @req FR-MDE-018 */
const documentLoadDeps = {
  readFile: (sessionId: string, path: string) => fileApi.readFile(sessionId, path),
  readImage: (sessionId: string, path: string) => fileApi.readImage(sessionId, path),
};

/**
 * A workspace's editor window, which exists exactly while that workspace has
 * an open document.
 *
 * Kept per workspace rather than globally: the visibility rule scopes a window
 * to its workspace, so one global window would show workspace A's tabs while
 * the user is in B. Only the geometry is shared, and that lives in the dialog
 * store rather than here.
 * @req FR-MDE-001
 */
export interface EditorWindowShell {
  /** The workspace this window belongs to, which is what scopes its visibility. */
  workspaceId: string;
  placement: EditorWindowPlacement;
  /** The placement recorded on entry to `stage`, or null when none was. */
  placementBeforeStage: EditorWindowPlacement | null;
  /** Where a `floating` window floats. Null until it has been dragged. */
  floatingRect: DialogRect | null;
  minimized: boolean;
  /** Which tab is on screen. Null only between the last close and the unmount. */
  activeFilePath: string | null;
}

/**
 * Builds the window a workspace's first document goes into.
 *
 * Both paths that can create one call this: opening a file by hand, and
 * reopening the documents a reload found stored. They used to build it
 * separately, and the reopen path built it without consulting the geometry
 * cache -- so a drag wrote a rect that a reload then ignored, and the window
 * came back covering the stage. One builder is what keeps the two answers from
 * drifting apart again.
 *
 * The measuring happens here rather than inside the placement rules, so those
 * rules stay decidable without a browser. The `typeof` guards are not defensive
 * padding: the unit suite runs this module with no DOM installed, where a bare
 * `window` is a ReferenceError rather than an absent value.
 *
 * @req FR-MDE-001
 * @req FR-MDE-009
 */
function createEditorWindowShell(
  workspaceId: string,
  activeFilePath: string,
  isMobile: boolean,
): EditorWindowShell {
  const mode = resolveEditorWindowPlacementMode({ isMobile });

  // On mobile the window fills the stage, and the placement state is left at
  // its `stage` default with no rect of its own.
  if (!mode.usesGeometryCache) {
    return {
      ...createEditorWindowPlacementState(),
      workspaceId,
      minimized: false,
      activeFilePath,
    };
  }

  const viewport = typeof window === 'undefined'
    ? { width: 0, height: 0 }
    : { width: window.innerWidth, height: window.innerHeight };
  const stage = typeof document === 'undefined'
    ? null
    : document.querySelector(EDITOR_WINDOW_BOUNDS_SELECTOR);
  const bounds = stage === null
    ? { left: 0, top: 0, ...viewport }
    : stage.getBoundingClientRect();

  // Where the user last left a window wins over the opening placement. The
  // cache is global, so a window opened in any workspace comes up where the
  // last one was dragged to -- which is what "one cached position" means.
  const cached = typeof localStorage === 'undefined'
    ? null
    : readEditorWindowGeometry(viewport, EDITOR_WINDOW_MIN_SIZE, localStorage);

  // A window opens floating at seven tenths of the viewport rather than filling
  // the stage. Filling it would put the window over the terminal's own path
  // bar, which is the only way to open another file while one is up.
  //
  // Two boxes are measured, not one. The size comes from the viewport; the
  // position is centred inside the stage, because the stage is what the window
  // layer confines a floating window to. Centring against the viewport alone
  // put the window against the stage's left edge, the sidebar's width away
  // from where it belonged.
  const initialRect = cached ?? computeInitialEditorWindowRect(
    viewport,
    bounds,
    EDITOR_WINDOW_MIN_SIZE,
  );

  return {
    ...enterFloating(createEditorWindowPlacementState(), initialRect),
    workspaceId,
    minimized: false,
    activeFilePath,
  };
}

/** Where the path context menu was opened, and which tab's path it was. */
export interface EditorPathMenuAnchor {
  x: number;
  y: number;
  tabId: string;
}

/** A file that is not there yet, and the tab that asked for it. */
export interface EditorCreatePrompt {
  filePath: string;
  tabId: string;
  /** The separate browser window the file was asked for in, if any. @req FR-MDE-036 AC-9 */
  from?: PoppedWindow | null;
}

/**
 * The app state the visibility rules read. It is passed in rather than reached
 * for, so this hook holds no opinion about where a screen or a tab comes from.
 */
export interface UseEditorWindowsInput {
  /**
   * Returned to when a document is chosen from the tray while the settings
   * screen is up. The screen itself is not read: a window is hidden by the
   * visibility rule, which the layer applies, rather than by this hook.
   */
  setScreen: (screen: EditorWindowScreen) => void;
  activeWorkspaceId: string | null;
  /**
   * Moves the app to another workspace.
   *
   * Needed because the document list spans every workspace: choosing a row for
   * a document that lives elsewhere is how the user asks to go there.
   * @req FR-MDE-008
   */
  setActiveWorkspaceId: (workspaceId: string) => void;
  /**
   * The workspaces, by id and display name. Only the name is read, and it is
   * read for the tray rows -- this hook holds no opinion about what else a
   * workspace is.
   */
  workspaces: readonly { id: string; name: string }[];
  /**
   * The mobile layout is being rendered. A window fills the stage there and
   * leaves the shared position cache alone, so a phone-sized rect is not
   * inherited by the next desktop window.
   * @req FR-MDE-001
   */
  isMobile: boolean;
  /**
   * Only the id, the displayed cwd and the name are read, so the workspace type
   * stays out. The name is what a tray row shows for the terminal a document
   * saves to.
   */
  tabs: readonly { id: string; cwd: string; name: string; workspaceId?: string }[];
  /**
   * The session a tab is running at the moment of the call. Resolved per call
   * rather than stored, because a restart replaces the session and keeps the
   * tab -- a stored id would be stale from the first restart onwards.
   */
  resolveTabSession: (tabId: string) => string | undefined;
  /**
   * The ids of the tabs belonging to the active workspace, which is the set a
   * restore filters its stored records against. Narrower than `tabs`, which the
   * path menu reads and which spans every workspace: a record whose tab has
   * moved to another workspace still names a live tab, but not one that exists
   * here, and restoring it would put a window over a terminal that is not here.
   * @req FR-MDE-009
   */
  activeWorkspaceTabIds: readonly string[];
  /**
   * The per-workspace window store, already bound to a workspace by the caller.
   * It is handed in rather than opened here because the binding is a decision
   * about which workspace is active, and that decision is already made one
   * level up -- making it twice would let the two answers differ.
   * @req FR-MDE-009
   */
  windowState: UseWindowStateResult;
  /**
   * Opens the file explorer for a tab. Given to the session path menu, which
   * leaves the explorer entry out when this is absent.
   * @req FR-FEX-010
   */
  onOpenFileExplorer?: (tabId: string) => void;
  /** Opens a tab's Git window; offered in the path menu only for a repository. @req FR-GIT-003 */
  onOpenGitWindow?: (tabId: string) => void;
}

export interface UseEditorWindowsResult {
  /** Every open document, of every workspace, in the order they were opened. */
  documents: EditorDocumentState[];
  /**
   * One window per workspace that has an open document.
   *
   * Every workspace's, not only the active one's: the layer mounts them all and
   * hides the ones that are not on screen, because unmounting a window would
   * take the editors inside it and the bodies nobody has saved.
   */
  editorWindows: EditorWindowShell[];
  /** The documents of one window, in tab order. */
  tabsOf: (workspaceId: string) => EditorDocumentState[];
  selectDocument: (filePath: string) => void;
  closeDocument: (filePath: string) => void;
  /** Closes several documents in one update (FR-MDE-021). */
  closeDocuments: (filePaths: readonly string[], keepActive?: string) => void;
  /** Whether the tray icon renders. Scoped exactly as the list is. */
  hasWindows: boolean;
  /** How many documents are open, which the tray icon carries as a badge. */
  openCount: number;
  trayItems: ContextMenuItem[];
  pathMenu: EditorPathMenuAnchor | null;
  pathMenuItems: ContextMenuItem[];
  openPathMenu: (x: number, y: number, tabId: string) => void;
  closePathMenu: () => void;
  /** The 404 question, or null when none is being asked. */
  createPrompt: EditorCreatePrompt | null;
  confirmCreate: () => void;
  cancelCreate: () => void;
  /** A read failure that is not a 404, or null when none is being reported. */
  openError: string | null;
  dismissOpenError: () => void;
  /**
   * Where the 404 question and the read failure are drawn: the separate browser window the file
   * was asked for in while it is still open, or null for the page.
   * @req FR-MDE-036 AC-9
   */
  promptOwner: OwnerDocument | null;
  /** Shows a workspace's editor window in the page: one asked to go out that could not. @req FR-MDE-036 AC-11 */
  showWindowInPage: (workspaceId: string) => void;
  updateWindowRect: (rect: DialogRect) => void;
  /** A document started, or stopped, differing from the file. */
  setWindowDirty: (filePath: string, dirty: boolean) => void;
  minimizeWindow: () => void;
  toggleMaximizeWindow: () => void;
  writeFile: (sessionId: string, path: string, content: string) => Promise<{ success: boolean }>;
  /**
   * Opens an absolute path in the editor for `tabId`, or brings the document
   * forward when it is already open. The same decision the path menu makes, so
   * a file reached through the explorer and through the menu is one window.
   * Keeps its identity while documents open and close.
   * @req FR-FEX-003
   */
  openDocument: (filePath: string, tabId: string) => void;
  /**
   * An `editor:open` broadcast from the MCP editor tools: shows the terminal's workspace and opens
   * the file there.
   * @req FR-MCP-012
   */
  requestRemoteOpen: (data: unknown) => void;
  /**
   * Shows `toPath` in the image tab that holds `fromPath`, in the same tab position; selects the
   * tab instead when `toPath` is already open.
   * @req FR-MDE-027
   */
  navigateImage: (fromPath: string, toPath: string) => void;
  /**
   * FR-MDE-030: reads a document's file again and shows it. `canApply` is asked when the read
   * lands, so edits typed meanwhile are not dropped by an automatic reload.
   */
  reloadDocument: (filePath: string, canApply: () => boolean) => Promise<ReloadOutcome>;
  /** FR-MDE-030 AC-5: a short notice shown over the stage for a few seconds. */
  notice: string | null;
  showNotice: (message: string) => void;
}

/**
 * @req FR-MDE-007
 * @req FR-MDE-008
 */
/** FR-MDE-030: what a reload did. 'skipped' means unsaved edits (or a newer read) won. */
export type ReloadOutcome = 'applied' | 'skipped' | 'failed' | 'gone';

/** FR-MDE-030 AC-5: how long a notice stays on screen. */
const NOTICE_MS = 3200;

export function useEditorWindows(input: UseEditorWindowsInput): UseEditorWindowsResult {
  const {
    setScreen,
    activeWorkspaceId,
    setActiveWorkspaceId,
    workspaces,
    isMobile,
    tabs,
    resolveTabSession,
    activeWorkspaceTabIds,
    windowState,
    onOpenFileExplorer,
    onOpenGitWindow,
  } = input;
  const { restoreWindows, saveWindows } = windowState;

  // FR-MDE-007's path menu is one of the two things that creates a window; the
  // other is FR-MDE-009's restore, below.
  const [documents, setDocuments] = useState<EditorDocumentState[]>([]);
  // One shell per workspace, created with that workspace's first document and
  // dropped with its last. Keyed rather than singular because the visibility
  // rule scopes a window to its workspace.
  const [shells, setShells] = useState<Record<string, EditorWindowShell>>({});
  const [pathMenu, setPathMenu] = useState<EditorPathMenuAnchor | null>(null);
  const [createPrompt, setCreatePrompt] = useState<EditorCreatePrompt | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  // @req FR-MDE-036 AC-9: the separate window the last question or failure belongs to.
  const [promptFromId, setPromptFromId] = useState<string | null>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // Which workspaces this page load has already read the store for. The read
  // happens once per workspace and never again: leaving a workspace does not
  // unmount its windows, so coming back finds the unsaved bodies still in
  // memory, and reading the store again would rebuild them from disk and throw
  // that work away. Writing is gated on the same set, so nothing is written to
  // a workspace's key before its stored value has been read.
  // @req FR-MDE-009
  const restoreStartedRef = useRef(new Set<string>());
  // Per workspace, the records that have been read from the store but have not
  // become windows yet -- still loading, or their file could not be read. They
  // are written back alongside the live windows so that a save landing in that
  // interval does not erase them.
  // @req FR-MDE-009
  const pendingRestoreRef = useRef(new Map<string, EditorWindowRecord[]>());
  // The session lookup as it is right now. The restore reads it per file rather
  // than closing over it, for the reason this hook resolves sessions per call
  // everywhere else: a restart replaces the session and keeps the tab.
  const resolveTabSessionRef = useRef(resolveTabSession);
  // The committed document list, for the restore to compare against once its
  // reads have finished. The list it captured when the effect ran was the one
  // before any of them landed.
  const documentsRef = useRef(documents);
  // Assigned after the commit rather than during the render. A render body runs
  // for renders React then throws away, so a ref written there can hold a value
  // that was never committed -- and the restore reads these from an async
  // continuation, where "the latest render" and "what is on screen" differ.
  // Declared above the effects that read them so it runs first in each commit.
  useEffect(() => {
    resolveTabSessionRef.current = resolveTabSession;
    documentsRef.current = documents;
  });

  /**
   * Drops a path from every workspace's pending list. A pending record is one
   * the store holds and this page load has not turned into a window yet; once
   * it has become one -- restored, or opened by hand -- it stops being carried,
   * so that closing that window removes it from the store rather than leaving
   * the pending copy to bring it back on the next load.
   *
   * Every workspace, not just the one the window landed in, because a window's
   * identity is its path and only one window per path can be open at a time.
   * A record left behind in another workspace could never be restored -- the
   * path already belongs to a window elsewhere -- and would be written back on
   * every save for the rest of the session.
   * @req FR-MDE-009
   */
  /**
   * Paths the user has closed in this page load.
   *
   * The reopen's reads take as long as they take, and the user is looking at
   * the screen throughout. A close that happens in that gap has already
   * happened by the time the results land, and the reopen compares against the
   * documents that are open at that moment -- where a document closed on
   * purpose looks exactly like one that was never opened. Measured: a
   * hand-opened document, closed to an empty screen, came back.
   *
   * A ref rather than state: nothing renders from it, and a render triggered
   * by a close would be a render for a set that has not changed.
   * @req FR-MDE-009
   */
  const closedByUserRef = useRef(new Set<string>());

  const forgetPendingRestore = useCallback((filePath: string) => {
    pendingRestoreRef.current.forEach((pending, workspaceId) => {
      const next = pending.filter(record => record.filePath !== filePath);
      if (next.length !== pending.length) pendingRestoreRef.current.set(workspaceId, next);
    });
  }, []);

  /**
   * Applies one change to the active workspace's shell, creating nothing. A
   * workspace with no window has nothing for these controls to act on.
   * @req FR-MDE-001
   */
  const updateShell = useCallback((
    change: (shell: EditorWindowShell) => EditorWindowShell,
  ) => {
    const workspaceId = activeWorkspaceId;
    if (workspaceId === null) return;

    setShells((current) => {
      const shell = current[workspaceId];
      if (shell === undefined) return current;

      const next = change(shell);
      return next === shell ? current : { ...current, [workspaceId]: next };
    });
  }, [activeWorkspaceId]);

  /**
   * Brings a document to the screen: un-hides its window, returns to the
   * workspace screen if the settings screen is up, and selects its tab.
   *
   * The terminal tab is deliberately not touched. A window holds documents
   * opened from several terminals, so there is no one terminal to switch to,
   * and switching would move the user's terminal out from under them.
   * @req FR-MDE-007
   * @req FR-MDE-008
   */
  // @req FR-MDE-036 AC-6 AC-7 AC-8: where the window goes when a file opens in it. `from` is the
  // separate browser window the file was opened in, or null for the page. Answers whether the
  // window is out, or on its way out.
  const placeEditorWindow = useCallback((workspaceId: string, from: PoppedWindow | null): boolean => {
    const id = editorPopoutId(workspaceId);
    const placement = decideEditorOpenPlacement({
      editorOut: focusPoppedWindow(id),
      openedFromSeparateWindow: from !== null,
    });
    if (placement === 'pop-out' && from !== null) requestPopOut(id, from.window);
    return placement !== 'stay';
  }, []);

  const reviveByPath = useCallback((filePath: string, targetWorkspaceId?: string, from: PoppedWindow | null = null) => {
    const workspaceId = targetWorkspaceId ?? activeWorkspaceId;
    if (workspaceId === null) return;

    // A window that is out, or on its way out, is in no workspace's page: the main tab stays
    // where it is.
    const out = placeEditorWindow(workspaceId, from);
    if (!out) setScreen('workspace');

    // The document may live in another workspace, and the list spans them all.
    // Moving there is the whole of what makes the row work; the window itself
    // is already mounted, so nothing is read from disk and no unsaved body is
    // rebuilt.
    if (!out && workspaceId !== activeWorkspaceId) {
      setActiveWorkspaceId(workspaceId);
    }

    setShells((current) => {
      const shell = current[workspaceId];
      if (shell === undefined) return current;

      return {
        ...current,
        [workspaceId]: { ...shell, minimized: false, activeFilePath: filePath },
      };
    });
    raiseDialogById(editorWindowDialogId(workspaceId), 'modeless');
  }, [activeWorkspaceId, placeEditorWindow, setActiveWorkspaceId, setScreen]);

  const openPathMenu = useCallback((x: number, y: number, tabId: string) => {
    setPathMenu({ x, y, tabId });
  }, []);

  const closePathMenu = useCallback(() => {
    setPathMenu(null);
  }, []);

  /**
   * Adds the window and hands the body to it. The workspace is read here rather
   * than stored on the selection because a window belongs to the workspace it
   * was opened in, and that is the active one at this moment.
   * @req FR-MDE-007
   */
  const addWindow = useCallback((
    filePath: string,
    tabId: string,
    loaded: LoadedDocument,
    from: PoppedWindow | null = null,
  ) => {
    // @req FR-MDE-036 AC-6: a file opened from a separate browser window goes into the editor
    // window of the workspace its terminal is in, since that window does not have to be the
    // active workspace's to be seen. From the page it opens into the active workspace's, as before.
    const workspaceId = (from === null ? undefined : tabsRef.current.find(tab => tab.id === tabId)?.workspaceId) ?? activeWorkspaceId;
    if (workspaceId === null) return;

    // This path is open now, so the store no longer needs the restore to carry
    // its stored record: closing this document must remove it.
    // @req FR-MDE-009
    forgetPendingRestore(filePath);
    // Opening it again is a new decision and rescinds the earlier close, or a
    // path closed once could never be reopened by a restore for the rest of
    // the page load.
    // @req FR-MDE-009
    closedByUserRef.current.delete(filePath);

    setDocuments((current) => {
      if (current.some(document => document.filePath === filePath)) {
        return current;
      }

      // A document opens on the body it just read, so it starts clean. The
      // panel reports every change to this through `setWindowDirty`.
      return [...current, planOpenDocument({ filePath, tabId, workspaceId, document: loaded })];
    });

    setShells((current) => {
      const shell = current[workspaceId];
      if (shell !== undefined) {
        // The window is already open; the document becomes its active tab.
        return { ...current, [workspaceId]: { ...shell, minimized: false, activeFilePath: filePath } };
      }

      return {
        ...current,
        [workspaceId]: createEditorWindowShell(workspaceId, filePath, isMobile),
      };
    });

    // Reopening a file that is already open selects its tab instead of adding
    // a second one, which is what the guard above leaves to be done. A window
    // being created for the first time has not registered yet, so this finds
    // nothing and says so -- which is right: it is the only window there is.
    // @req FR-MDE-007
    raiseDialogById(editorWindowDialogId(workspaceId), 'modeless');
    placeEditorWindow(workspaceId, from);
  }, [activeWorkspaceId, forgetPendingRestore, placeEditorWindow]);

  /**
   * The read, and the three answers it can give. A window is opened only on
   * success or after the user agrees to create the file -- never on an error
   * whose cause is unknown, because the body it would open on is unknown too.
   * @req FR-MDE-007
   */
  const openWindow = useCallback(async (filePath: string, tabId: string, from: PoppedWindow | null = null) => {
    setPromptFromId(from?.id ?? null);
    const sessionId = resolveTabSession(tabId);
    if (sessionId === undefined) {
      setOpenError(t('editor.open.noSessionOpen'));
      return;
    }

    // An image never answers `missing`: its read failure opens the tab with
    // the reason inside it rather than asking to create the file.
    // @req FR-MDE-018
    const outcome = await loadDocument({ filePath, sessionId }, documentLoadDeps);
    if (outcome.status === 'loaded') {
      addWindow(filePath, tabId, outcome.document, from);
      return;
    }
    if (outcome.status === 'missing') {
      setCreatePrompt({ filePath, tabId, from });
      return;
    }
    const { error } = outcome;
    setOpenError(error instanceof Error ? error.message : String(error));
  }, [addWindow, resolveTabSession]);

  /**
   * The answer to the 404 question. The file is created empty and the window
   * opens on that same empty body, so nothing is read back -- the write is the
   * document's whole history at this point.
   * @req FR-MDE-007
   */
  const confirmCreate = useCallback(() => {
    const prompt = createPrompt;
    setCreatePrompt(null);
    if (prompt === null) return;

    const sessionId = resolveTabSession(prompt.tabId);
    if (sessionId === undefined) {
      setOpenError(t('editor.open.noSessionCreate'));
      return;
    }

    void fileApi.writeFile(sessionId, prompt.filePath, '')
      .then(() => addWindow(prompt.filePath, prompt.tabId, { kind: 'text', bodyAtOpen: '', encoding: 'utf-8' }, prompt.from ?? null))
      .catch((error: unknown) => {
        setOpenError(error instanceof Error ? error.message : String(error));
      });
  }, [addWindow, createPrompt, resolveTabSession]);

  const cancelCreate = useCallback(() => {
    setCreatePrompt(null);
  }, []);

  const dismissOpenError = useCallback(() => {
    setOpenError(null);
  }, []);

  const handleSelect = useCallback((selection: EditorFileMenuSelection) => {
    setPathMenu(null);

    if (selection.kind === 'revive') {
      // The menu offers documents of every workspace, so the window is the document's own.
      reviveByPath(selection.filePath, documentsRef.current.find(document => document.filePath === selection.filePath)?.workspaceId);
      return;
    }

    void openWindow(selection.filePath, selection.tabId);
  }, [openWindow, reviveByPath]);

  // The items are built from the menu's own anchor rather than from the active
  // tab: a right click in grid mode targets a tile that is not the active one.
  const pathMenuItems = useMemo(() => {
    if (pathMenu === null) return [];
    const targetTab = selectEditorPathMenuTab(tabs, pathMenu.tabId);
    if (targetTab === null) return [];

    // FR-GIT-003: "Open Git window" leads the menu when the tab's cwd is in a repository,
    // as the chip's shared summary last reported it.
    const sessionId = (targetTab as { sessionId?: string }).sessionId;
    const inRepo = sessionId !== undefined && gitSummaryStore().get(sessionId).summary?.repo === true;
    return buildEditorFileMenuItems({
      cwd: targetTab.cwd,
      tabId: targetTab.id,
      openWindows: documents,
      onSelect: handleSelect,
      onOpenFileExplorer,
      onOpenGitWindow: inRepo ? onOpenGitWindow : undefined,
    });
  }, [documents, handleSelect, onOpenFileExplorer, onOpenGitWindow, pathMenu, tabs]);

  // Read through documentsRef rather than closed over, so the function keeps
  // its identity while documents come and go: the explorer's memoized panels
  // take it as a prop and would otherwise re-render on every open and close.
  // The path is split and re-joined through resolveEditorFilePath so that its
  // separators are unified exactly as the path menu's are; otherwise a path
  // with mixed separators would miss the open document and open a second
  // window onto the same file. The path style is read from its prefix, as
  // everywhere else: a backslash is a legal character in a POSIX file name, and
  // treating it as a separator would rewrite the path sent to the server. A
  // POSIX directory holding a backslash is passed through untouched for the
  // same reason.
  // @req FR-FEX-003
  // `htmlView` (FR-MCP-013): the view an HTML document opens in, or switches to when it is open.
  // `origin` is `page` for an open nobody pressed for in a window: one an agent asked for.
  const openDocument = useCallback((filePath: string, tabId: string, htmlView?: HtmlView, origin?: 'page') => {
    const windowsStyle = /^[A-Za-z]:/.test(filePath) || filePath.startsWith('\\');
    const cut = windowsStyle
      ? Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
      : filePath.lastIndexOf('/');
    const dir = filePath.slice(0, cut + 1);
    const key = cut < 0 || (!windowsStyle && dir.includes('\\'))
      ? filePath
      : resolveEditorFilePath(dir, filePath.slice(cut + 1));
    // @req FR-MDE-036 AC-6: the separate browser window the user last acted in is where they
    // just asked for the file; null when that was the page.
    const from = origin === 'page' ? null : actedInPoppedWindow();
    const existing = documentsRef.current.find(document => document.filePath === key);
    if (existing !== undefined) {
      reviveByPath(key, existing.workspaceId, from);
      if (htmlView !== undefined) requestHtmlView(key, htmlView);
      return;
    }
    if (htmlView !== undefined) setHtmlViewHint(key, htmlView);
    void openWindow(key, tabId, from);
  }, [openWindow, reviveByPath]);

  // FR-MCP-012 AC-7: a request for another workspace waits here until that workspace is active,
  // because a document opens into the active workspace's window.
  const [pendingRemoteOpen, setPendingRemoteOpen] = useState<EditorOpenRequest | null>(null);
  const requestRemoteOpen = useCallback((data: unknown) => {
    const request = parseEditorOpenRequest(data);
    if (request !== null) setPendingRemoteOpen(request);
  }, []);
  const remoteTabKey = tabs.map(tab => `${tab.id}\u0000${tab.workspaceId ?? ''}`).join('\u0001');
  useEffect(() => {
    if (pendingRemoteOpen === null) return;
    const step = planEditorRemoteOpen(pendingRemoteOpen, {
      activeWorkspaceId,
      tabs: tabs.map(tab => ({ id: tab.id, workspaceId: tab.workspaceId ?? '' })),
    });
    if (step.action === 'switch') {
      setScreen('workspace');
      setActiveWorkspaceId(step.workspaceId);
      return;
    }
    setPendingRemoteOpen(null);
    if (step.action === 'open') {
      setScreen('workspace');
      // @req FR-MDE-036 AC-6: an agent's request follows no window the user is in.
      openDocument(step.filePath, step.tabId, step.view, 'page');
    }
    // `tabs` is rebuilt every render; its ids and workspaces are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingRemoteOpen, activeWorkspaceId, remoteTabKey, openDocument, setActiveWorkspaceId, setScreen]);

  // FR-MDE-027: the image tab moves to a neighbour of its directory without leaving its place.
  const navigateImage = useCallback((fromPath: string, toPath: string) => {
    const step = planImageStep(documentsRef.current.map(document => document.filePath), fromPath, toPath);
    if (step === 'ignore') return;
    if (step === 'select') {
      const existing = documentsRef.current.find(document => document.filePath === toPath)!;
      reviveByPath(toPath, existing.workspaceId);
      return;
    }
    const current = documentsRef.current.find(document => document.filePath === fromPath)!;
    // @req FR-MDE-036 AC-9: a failure of this step is reported where the editor window is.
    setPromptFromId(editorPopoutId(current.workspaceId));
    const sessionId = resolveTabSessionRef.current(current.tabId);
    if (sessionId === undefined) {
      setOpenError(t('editor.open.noSessionOpen'));
      return;
    }
    void loadDocument({ filePath: toPath, sessionId }, documentLoadDeps).then((outcome) => {
      if (outcome.status === 'missing') {
        setOpenError(t('editor.image.notFound'));
        return;
      }
      if (outcome.status !== 'loaded') {
        setOpenError(outcome.error instanceof Error ? outcome.error.message : String(outcome.error));
        return;
      }
      const replacement = planOpenDocument({
        filePath: toPath,
        tabId: current.tabId,
        workspaceId: current.workspaceId,
        document: outcome.document,
      });
      forgetPendingRestore(toPath);
      setDocuments(list => (list.some(document => document.filePath === toPath)
        ? list
        : list.map(document => (document.filePath === fromPath ? replacement : document))));
      setShells((shells) => {
        const shell = shells[current.workspaceId];
        if (shell === undefined || shell.activeFilePath !== fromPath) return shells;
        return { ...shells, [current.workspaceId]: { ...shell, activeFilePath: toPath } };
      });
    });
  }, [forgetPendingRestore, reviveByPath]);

  // The names the rows read, attached here rather than looked up inside the
  // tray model: that model turns documents into rows and has no business
  // knowing what a workspace list is. A name that is gone comes through as
  // undefined, and the row says so rather than going blank.
  //
  // Keyed on the names rather than on the arrays holding them. `tabs` and
  // `workspaces` are rebuilt on every render, so depending on them rebuilds
  // this list every render, and every rebuild is a new `trayItems` -- which is
  // a new prop for the header, which re-renders it. A component that re-renders
  // on every commit keeps replacing its own DOM nodes, and anything measuring
  // that DOM sees a list that never settles. The same reason the restore effect
  // below keys on a joined id list.
  const trayNameKey = [
    workspaces.map(workspace => `${workspace.id}\u0000${workspace.name}`).join('\u0001'),
    tabs.map(tab => `${tab.id}\u0000${tab.name}`).join('\u0001'),
  ].join('\u0002');

  const trayItems = useMemo<ContextMenuItem[]>(
    () => {
      const named: EditorTrayWindow[] = documents.map(document => ({
        ...document,
        workspaceName: workspaces.find(workspace => workspace.id === document.workspaceId)?.name,
        tabName: tabs.find(tab => tab.id === document.tabId)?.name,
      }));

      return listEditorTrayEntries(named).map(entry => ({
        label: entry.label,
        // The rows carry absolute paths, which are long. The class is what lets
        // the menu set a smaller type for them without shrinking every other
        // context menu in the application.
        className: 'editor-tray-item',
        // @req FR-UIDS-032 AC-4: the tray is how the user asks for the window itself, so one
        // that is out comes back into the page. Opening a file leaves it out (FR-MDE-036 AC-8).
        onClick: () => {
          returnToPage(editorPopoutId(entry.workspaceId));
          reviveByPath(entry.filePath, entry.workspaceId);
        },
      }));
    },
    // `tabs` and `workspaces` are read inside but are deliberately not depended
    // on: their identities change every render while their names do not, and
    // `trayNameKey` carries exactly the part that matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [documents, reviveByPath, trayNameKey],
  );

  /**
   * Applies one change to the document holding `filePath` and leaves the rest
   * alone, so the identity rule -- the resolved absolute path -- is stated
   * once.
   * @req FR-MDE-001
   */
  const updateDocument = useCallback((
    filePath: string,
    change: (document: EditorDocumentState) => EditorDocumentState,
  ) => {
    setDocuments((current) => {
      const next = current.map(document => (
        document.filePath === filePath ? change(document) : document
      ));

      // The same list when nothing moved, so a change that decides to keep the
      // record it was given does not cost a render.
      return next.every((document, index) => document === current[index])
        ? current
        : next;
    });
  }, []);

  /**
   * FR-MDE-030: the same path read again. The record keeps its tab and workspace and gets a new
   * revision, which remounts its panel on the new content. A file gone by now is left to the
   * next check, which closes or asks.
   * @req FR-MDE-030
   */
  const reloadSeqRef = useRef(new Map<string, number>());
  const reloadDocument = useCallback((filePath: string, canApply: () => boolean): Promise<ReloadOutcome> => {
    const current = documentsRef.current.find(document => document.filePath === filePath);
    if (current === undefined) return Promise.resolve('gone');
    const sessionId = resolveTabSessionRef.current(current.tabId);
    if (sessionId === undefined) return Promise.resolve('failed');
    const seq = (reloadSeqRef.current.get(filePath) ?? 0) + 1;
    reloadSeqRef.current.set(filePath, seq);
    return loadDocument({ filePath, sessionId }, documentLoadDeps).then((outcome) => {
      // Only the latest read of a path lands; a slower, older one would show older content.
      if (reloadSeqRef.current.get(filePath) !== seq) return 'skipped';
      if (outcome.status !== 'loaded') return 'failed';
      if (outcome.document.kind === 'image' && outcome.document.image.status === 'error') return 'failed';
      if (!documentsRef.current.some(document => document.filePath === filePath)) return 'gone';
      if (!canApply()) return 'skipped';
      const fresh = planOpenDocument({ filePath, tabId: current.tabId, workspaceId: current.workspaceId, document: outcome.document });
      updateDocument(filePath, existing => ({ ...fresh, revision: (existing.revision ?? 0) + 1, tabId: existing.tabId, workspaceId: existing.workspaceId }));
      return 'applied';
    }, () => 'failed' as const);
  }, [updateDocument]);

  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showNotice = useCallback((message: string) => {
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    setNotice(message);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(null);
    }, NOTICE_MS);
  }, []);
  useEffect(() => () => {
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
  }, []);

  /**
   * A rect the user produced. `WindowDialog` emits this from its drag and
   * resize handlers only -- a controlled rect never round-trips through it --
   * so an arrival here means the window was moved by hand, and that is what
   * turns it `floating`. The placement follows the interaction rather than a
   * control, which is why no button sets it.
   * @req FR-MDE-001
   */
  const updateWindowRect = useCallback((rect: DialogRect) => {
    // `WindowDialog` emits this from its drag and resize handlers only, so an
    // arrival here means the user placed the window by hand. That is both what
    // turns the placement `floating` and what the cache is meant to remember --
    // a rect the application computed would teach it nothing.
    if (resolveEditorWindowPlacementMode({ isMobile }).usesGeometryCache
      && typeof localStorage !== 'undefined') {
      writeEditorWindowGeometry(rect, localStorage);
    }
    updateShell(shell => ({ ...shell, ...enterFloating(shell, rect) }));
  }, [isMobile, updateShell]);

  /**
   * The window's document has diverged from the file, or has stopped diverging.
   *
   * The save controller lives inside the window and is the only thing that
   * knows this, so the record it feeds cannot work it out for itself -- it
   * would have to hold a second copy of the body to do so. Reported instead,
   * which is what lets the tray mark the entry.
   *
   * The record is returned unchanged when the flag already matches. Without
   * that, the window reports on every render and every report allocates a new
   * list, which is a re-render that produces the next report.
   * @req FR-MDE-008
   */
  const setWindowDirty = useCallback((filePath: string, dirty: boolean) => {
    updateDocument(filePath, document => (
      document.dirty === dirty ? document : { ...document, dirty }
    ));
  }, [updateDocument]);

  /**
   * Closes one document. The window goes with its last tab: an empty window
   * shows nothing and carries no title.
   * @req FR-MDE-010
   */
  const closeDocument = useCallback((filePath: string) => {
    // @req FR-MDE-036 AC-2: the document's own window, which is not the active workspace's when
    // that window is out in a separate browser window.
    const workspaceId = documentsRef.current.find(document => document.filePath === filePath)?.workspaceId ?? activeWorkspaceId;

    // Recorded before the state changes, so a reopen that lands in between
    // reads the close rather than racing it.
    // @req FR-MDE-009
    closedByUserRef.current.add(filePath);

    setDocuments(current => current.filter(document => document.filePath !== filePath));

    if (workspaceId === null) return;
    setShells((current) => {
      const shell = current[workspaceId];
      if (shell === undefined) return current;

      const own = documentsRef.current.filter(document => document.workspaceId === workspaceId);
      const closed = closeEditorTab(
        { tabs: own, activeFilePath: shell.activeFilePath },
        filePath,
      );

      if (closed.tabs.length === 0) {
        const { [workspaceId]: _removed, ...rest } = current;
        return rest;
      }

      return { ...current, [workspaceId]: { ...shell, activeFilePath: closed.activeFilePath } };
    });
  }, [activeWorkspaceId]);

  /**
   * Closes several documents in one update (the tab menu's 다른 탭 닫기 /
   * 모든 탭 닫기), so no close reads a tab list another one already changed.
   * `keepActive` becomes the active tab when it survives.
   * @req FR-MDE-021
   */
  const closeDocuments = useCallback((filePaths: readonly string[], keepActive?: string) => {
    if (filePaths.length === 0) return;
    const workspaceId = documentsRef.current.find(document => document.filePath === filePaths[0])?.workspaceId ?? activeWorkspaceId;
    const closing = new Set(filePaths);
    for (const filePath of filePaths) closedByUserRef.current.add(filePath);

    setDocuments(current => current.filter(document => !closing.has(document.filePath)));

    if (workspaceId === null) return;
    setShells((current) => {
      const shell = current[workspaceId];
      if (shell === undefined) return current;

      const own = documentsRef.current.filter(document => document.workspaceId === workspaceId);
      const closed = closeEditorTabs({ tabs: own, activeFilePath: shell.activeFilePath }, filePaths, keepActive);

      if (closed.tabs.length === 0) {
        const { [workspaceId]: _removed, ...rest } = current;
        return rest;
      }

      return { ...current, [workspaceId]: { ...shell, activeFilePath: closed.activeFilePath } };
    });
  }, [activeWorkspaceId]);

  /** Selects an already-open document's tab. */
  const selectDocument = useCallback((filePath: string) => {
    const workspaceId = documentsRef.current.find(document => document.filePath === filePath)?.workspaceId ?? activeWorkspaceId;
    if (workspaceId === null) return;

    setShells((current) => {
      const shell = current[workspaceId];
      if (shell === undefined) return current;

      const own = documentsRef.current.filter(document => document.workspaceId === workspaceId);
      const selected = selectEditorTab({ tabs: own, activeFilePath: shell.activeFilePath }, filePath);
      if (selected.activeFilePath === shell.activeFilePath) return current;

      return { ...current, [workspaceId]: { ...shell, activeFilePath: selected.activeFilePath } };
    });
  }, [activeWorkspaceId]);

  // There is deliberately no bulk close here. One that discarded every
  // document of a workspace in a single call is what emptied a window of a
  // dozen tabs on one press, and it asked nothing first because the branch
  // that reached it was the one taken when nothing was dirty. The window goes
  // with its last document instead, which `closeDocument` above already does.
  // @req FR-MDE-011

  const minimizeWindow = useCallback(() => {
    updateShell(shell => ({ ...shell, ...minimizeEditorWindow(shell) }));
  }, [updateShell]);

  const toggleMaximizeWindow = useCallback(() => {
    updateShell(shell => ({ ...shell, ...toggleMaximize(shell) }));
  }, [updateShell]);

  /**
   * Rebuilds a workspace's windows from the store, once per page load.
   *
   * The body is not in the store and is read from disk here, which is what
   * makes this asynchronous: the store holds placement, and the document comes
   * from the file as it is now. A file that cannot be read leaves its window
   * unrestored and says nothing -- the user did not ask for this read and has
   * no action to take on it, which is the same reason a missing or malformed
   * stored value is silent.
   *
   * An unrestored record is **not** dropped from the store. A read fails for
   * reasons that pass -- a session that has not come up yet, a network blip --
   * and writing the successful subset back would turn a moment's trouble into
   * the permanent loss of a layout the user never asked to change. The records
   * still waiting are therefore carried into every write below until they
   * become windows.
   *
   * The tab list is waited for, and it is the tab list of the workspace being
   * restored. Every stored record names a tab, so restoring against an empty
   * list would drop all of them; restoring against every workspace's tabs would
   * keep a record whose tab has moved elsewhere, and that window would have no
   * terminal here to dock to.
   * @req FR-MDE-009
   */
  const tabIdsKey = activeWorkspaceTabIds.join(',');
  useEffect(() => {
    const workspaceId = activeWorkspaceId;
    if (workspaceId === null
      || tabIdsKey === ''
      || restoreStartedRef.current.has(workspaceId)) {
      return;
    }
    restoreStartedRef.current.add(workspaceId);

    const records = restoreWindows(activeWorkspaceTabIds);
    // Held before the first read, so a write that happens while the reads are
    // still running carries them and nothing is lost. They leave this list one
    // at a time as their windows appear.
    pendingRestoreRef.current.set(workspaceId, records);
    if (records.length === 0) return;

    // Deliberately not cancelled when this effect re-runs. `activeWorkspaceTabIds`
    // is rebuilt on every render, so a cleanup that aborted the reads would abort
    // them on the very next render -- and the guard above would then refuse to
    // start again, leaving the workspace permanently unrestored. Finishing is
    // also the right answer on a workspace switch: these windows belong to the
    // workspace they were read for, and the list holds every workspace's at once.
    void (async () => {
      const restored: EditorDocumentState[] = [];
      for (const record of records) {
        // Resolved through the ref rather than the captured lookup: a tab
        // restart keeps the tab id and replaces the session, and a lookup
        // captured when this effect ran would keep handing out the dead one.
        const sessionId = resolveTabSessionRef.current(record.tabId);
        if (sessionId === undefined) continue;

        // The path is judged again, so an image reopens through the image
        // read and an SVG comes back in the viewer.
        // @req FR-MDE-018
        const outcome = await loadDocument({ filePath: record.filePath, sessionId }, documentLoadDeps);
        // The file is gone or unreadable. The record stays pending, so the
        // store keeps it and a later page load can try again. An image read
        // that failed counts the same way here.
        if (outcome.status !== 'loaded') continue;
        if (outcome.document.kind === 'image' && outcome.document.image.status === 'error') continue;
        restored.push(planOpenDocument({
          filePath: record.filePath,
          tabId: record.tabId,
          workspaceId,
          document: outcome.document,
        }));
      }

      // A document the user opened by hand while the reads were in flight
      // wins: it is the same file and it already holds the body they are
      // looking at.
      //
      // The comparison reads the committed list through a ref rather than from
      // inside the updater. React does not promise to run an updater at the
      // moment it is dispatched -- with another update already pending on this
      // component it is deferred to the render phase -- so a value computed in
      // there and read afterwards would still be empty.
      const added = selectRestorableDocuments({
        restored,
        alreadyOpen: documentsRef.current.map(document => document.filePath),
        closedByUser: closedByUserRef.current,
      });

      if (added.length === 0) return;

      // The updater still checks for itself. `added` was decided against the
      // last committed list, and a document opened between that commit and
      // this dispatch would otherwise be added a second time under the path.
      setDocuments((current) => {
        const admitted = selectRestorableDocuments({
          restored: added,
          alreadyOpen: current.map(document => document.filePath),
          closedByUser: closedByUserRef.current,
        });
        return admitted.length === 0 ? current : [...current, ...admitted];
      });
      added.forEach(document => forgetPendingRestore(document.filePath));

      // The reopened documents need a window to be tabs of. The first of them
      // becomes the active tab, and the window is built by the same function a
      // hand-opened document builds it with -- so a reload puts it back where
      // the user dragged it, exactly as opening a file does. Two builders here
      // is how the cache came to be written on every drag and read on none.
      setShells((current) => {
        if (current[workspaceId] !== undefined) return current;

        return {
          ...current,
          [workspaceId]: createEditorWindowShell(workspaceId, added[0].filePath, isMobile),
        };
      });
    })();
    // `activeWorkspaceTabIds` is a fresh array on every render, so the identity
    // of the tab set is what this depends on rather than the array itself --
    // the same reason `useMosaicLayout` keys its reload on a joined id list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWorkspaceId, tabIdsKey]);

  /**
   * Writes the active workspace's open documents after every change to the set.
   * One write per change rather than a debounced one: the set changes when a
   * document opens or closes, which is rare enough not to need batching.
   *
   * Where the window sits is not written here. `editorWindowGeometryCache` owns
   * that under a global key, so this effect does not depend on the shell and a
   * drag does not reach it.
   *
   * Records still waiting to be restored are written alongside the live
   * documents, so a write that lands mid-restore preserves what has not been
   * reopened yet. A document whose tab has closed is still open and is still
   * written -- the tray lists it and the user may yet save it elsewhere -- so
   * its record names a tab that is gone; the next page load's reopen is what
   * drops it, because the tab filter refuses it and the first save afterwards
   * writes without it.
   *
   * Documents of other workspaces are filtered out rather than written under
   * this key: the store is per workspace, and a record naming a tab from
   * elsewhere would name nothing in the workspace it was reopened into.
   * @req FR-MDE-009
   */
  useEffect(() => {
    // @req FR-MDE-036 AC-2: an editor window out in a separate browser window changes its tabs
    // while another workspace is active, so every workspace whose restore has run is written,
    // each under its own key. One that has not been restored yet is left alone: writing it
    // would erase what it is about to restore.
    for (const workspaceId of restoreStartedRef.current) {
      const own = documents.filter(document => document.workspaceId === workspaceId);
      const openPaths = new Set(own.map(document => document.filePath));
      const stillPending = (pendingRestoreRef.current.get(workspaceId) ?? [])
        .filter(record => !openPaths.has(record.filePath));
      const records = [
        ...own.map(document => toEditorWindowRecord({
          tabId: document.tabId,
          filePath: document.filePath,
        })),
        ...stillPending,
      ];
      if (workspaceId === activeWorkspaceId) saveWindows(records);
      else saveWindowStateForWorkspace(workspaceId, records);
    }
  }, [activeWorkspaceId, documents, saveWindows]);

  // @req FR-MDE-036 AC-9: follows the asking window, so a question is not left in one that closed.
  const promptWindow = usePoppedWindow(promptFromId ?? undefined);
  const promptOwner = createPrompt !== null || openError !== null ? promptWindow?.owner ?? null : null;

  // @req FR-MDE-036 AC-11: a window that could not go out is shown in the page.
  const showWindowInPage = useCallback((workspaceId: string) => {
    setScreen('workspace');
    setActiveWorkspaceId(workspaceId);
  }, [setActiveWorkspaceId, setScreen]);

  // In a stable order, so a workspace whose window mounted earlier keeps its
  // position in the tree. React keys them by workspace, but an order that
  // shuffled would still reorder the DOM nodes for no reason.
  const editorWindows = useMemo(
    () => Object.keys(shells).sort().map(id => shells[id]),
    [shells],
  );

  const tabsOf = useCallback(
    (workspaceId: string) => documents.filter(document => document.workspaceId === workspaceId),
    [documents],
  );

  return {
    documents,
    editorWindows,
    tabsOf,
    selectDocument,
    closeDocument,
    closeDocuments,
    hasWindows: hasEditorTrayWindows(documents),
    openCount: countEditorTrayWindows(documents),
    trayItems,
    pathMenu,
    pathMenuItems,
    openPathMenu,
    closePathMenu,
    createPrompt,
    confirmCreate,
    cancelCreate,
    openError,
    dismissOpenError,
    promptOwner,
    showWindowInPage,
    updateWindowRect,
    setWindowDirty,
    minimizeWindow,
    toggleMaximizeWindow,
    writeFile: fileApi.writeFile,
    openDocument,
    requestRemoteOpen,
    navigateImage,
    reloadDocument,
    notice,
    showNotice,
  };
}
