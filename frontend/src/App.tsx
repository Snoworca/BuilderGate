/**
 * Main Application — Step 7: CMUX-Style Workspace Pivot
 * Workspace-based multi-terminal management
 */

import { createStatusHysteresis } from './utils/statusHysteresis';
import { lazy, Suspense, useState, useCallback, useMemo, useRef, useEffect, useSyncExternalStore } from 'react';
import { useAuth } from './contexts/AuthContext';
import { t } from './i18n/i18n.ts';
import { useHeartbeat } from './hooks/useHeartbeat';
import { useResponsive } from './hooks/useResponsive';
import { useVerifiedScreenPaths } from './hooks/useVerifiedScreenPaths';
import { useWorkspaceManager } from './hooks/useWorkspaceManager';
import { useContextMenu } from './hooks/useContextMenu';
import { useTerminalRuntimeResidency } from './hooks/useTerminalRuntimeResidency';
import { useTerminalInputFocus } from './hooks/useTerminalInputFocus';
import { getLastKeyboardInset, useSystemKeyboardUp, useVisualViewportLock } from './hooks/useVisualViewportInset';
import {
  MobileKeyBar,
  MobileSpecialKeyboard,
  decideMobileKeyBar,
  shouldDockMobileKeyBar,
  specialPanelHeight,
  useActiveTerminalMouseTracking,
  useMobileKeyBarVisible,
  useResetLatchWhenNotMobile,
  useSpecialKeyboardPanel,
} from './components/MobileKeyboard';
import { commandPresetApi, decisionApi, decisionBatchApi, decisionListApi, decisionTelegramApi, fileApi, loopApi, memoryViewerApi, sessionApi } from './services/api';
import { focusPoppedWindow, poppedWindows, subscribePopouts } from './components/popout/popoutStore';
import { watchScreenActivity } from './utils/screenActivity';
import { decisionBatchOthers } from './components/decision/decisionBatchModel';
import { MessageBox } from './components/dialog/MessageBox';
import { decideTerminalPathOpen, subscribeTerminalPathOpen } from './utils/terminalPathOpen';
import type { TerminalPathsAtPoint } from './utils/terminalPathLinks';
import type { TerminalPathTarget } from './utils/terminalPathDetection';
import { AuthGuard } from './components/Auth';
import { Header } from './components/Header';
import { TerminalHostSlot, TerminalRuntimeLayer, TerminalRuntimeProvider } from './components/Terminal';
import { useTerminalRuntimeContext } from './components/Terminal/TerminalRuntimeContext';
import type { TerminalHandle } from './components/Terminal/TerminalView';
import { ConfirmModal } from './components/Modal';
import { MESSENGER_OPEN_SETTINGS_EVENT } from './components/Messenger/messengerSettingsLink.ts';
import {
  WorkspaceSidebar,
  WorkspaceTabBar,
  MobileDrawer,
  EmptyState,
  DisconnectedOverlay,
  WorkspaceMoveDialog,
} from './components/Workspace';
import { isTabMovable, resolveWorkspaceDropTarget } from './components/Workspace/workspaceMoveTargets.ts';
import { MobileDrawerMenu } from './components/Workspace/MobileDrawerMenu';
import { buildWorkspaceSwitcherItems } from './components/Workspace/mobileDrawerMenuModel.ts';
import {
  WORKSPACE_DELETE_MIN_BUSY_MS,
  WORKSPACE_DELETE_SLOW_AFTER_MS,
  canDismissWorkspaceDelete,
  failWorkspaceDelete,
  markWorkspaceDeleteSlow,
  openWorkspaceDelete,
  startWorkspaceDelete,
  workspaceDeleteDialogProps,
  type WorkspaceDeleteState,
} from './components/Workspace/workspaceDeleteFlow';
import {
  WORKSPACE_SIDEBAR_WIDTH,
  useWorkspaceSidebarCollapsed,
  useWorkspaceSidebarFoldedStyle,
  workspaceSidebarFoldedWidth,
  workspaceSidebarStore,
} from './components/Workspace/workspaceSidebarStore.ts';
import { MosaicContainer } from './components/Grid';
import { MetadataRow } from './components/MetadataBar/MetadataRow';
import { EditorWindowLayer, EDITOR_WINDOW_WAITING_RECT } from './components/editor/EditorWindowLayer';
import { EDITOR_WINDOW_BOUNDS_SELECTOR } from './components/editor/editorWindowBounds';

import { createTabSessionLookup } from './components/editor/editorWindowRecord';
import { useEditorWindows } from './hooks/useEditorWindows';
import { useFileExplorerWindows } from './hooks/useFileExplorerWindows';
import { GitWindowTray } from './components/Git/GitWindowTray';
import { useGitWindows } from './components/Git/useGitWindows';
import { shownGitWindows } from './components/Git/gitWindowModel';
import {
  decideReviveFileExplorerAction,
  hasHeaderTrayWindows,
  listFileExplorerTrayEntries,
} from './components/fileExplorer/fileExplorerTrayModel';
import { FileJobStatusBar } from './components/fileExplorer/FileJobStatusBar';
import { openFileKeys } from './components/fileExplorer/fileTreeState';
import { useFileJobStoreSync } from './hooks/useFileJobStoreSync';
import { useFileTransferPageGuards } from './hooks/useFileTransferPageGuards';
import { getFileTransferSnapshot, subscribeFileTransfers } from './components/fileExplorer/fileTransferStore';
import type { ContextMenuItem } from './components/ContextMenu/ContextMenu';
import { useWindowState } from './hooks/useWindowState';
import { ContextMenu } from './components/ContextMenu';
import { AgentAliasDialog } from './components/AgentAlias/AgentAliasDialog';
import { TerminalTextDialog } from './components/Terminal/TerminalTextDialog';
import { SessionComposer } from './components/Terminal/SessionComposer';
import {
  SessionComposerHostContext,
  composerMenuOption,
  runComposerShortcut,
  type SessionComposerHost,
} from './components/Terminal/sessionComposerHost.ts';
import { decideTerminalClickFocus } from './components/Terminal/sessionComposerModel.ts';
import { sessionComposerStore } from './components/Terminal/sessionComposerStore.ts';
import { isTouchMenuScreen } from './utils/terminalTextExport';
import { TodoButton, TodoPanel } from './components/Todo/TodoPanel';
import { todoPanelMenuOption, todoPanelStore } from './components/Todo/todoPanelStore.ts';
import { appShortcutForWindowKey } from './utils/terminalShortcutBindings.ts';
import { requestNewTab, subscribeNewTabRequests } from './utils/newTabRequests.ts';
import { resolveNewTabRequest } from './hooks/newTabRequest.ts';
// Not through the Messenger barrel: it re-exports the messenger window, which loads on demand (PERF-BGSTAB-034).
import { MessengerButton } from './components/Messenger/MessengerButton';
import { returnMessengerToPage } from './components/Messenger/messengerPopout';
import { useMessenger } from './components/Messenger/useMessenger';
import { SessionRoomsContext } from './components/Messenger/sessionRoomsContext';
import { SessionRoleNotice, SessionRolesContext, useSessionRoles } from './components/SessionRoles';
import { decisionSurfaceFor } from './components/decision/decisionSurface';
import { useDecisionDeepLink } from './components/decision/decisionDeepLink';
import { useDecisionListOpen } from './components/decision/DecisionList';
import { useDecisions } from './components/decision/useDecisions';
import { addDecisionTab, closeDecision, openDecision, openDecisionIds, showDecisionList, showDecisionPage, useOpenDecisions } from './components/decision/decisionWindowStore';
import { decisionDeskLayout, decisionDockStore, useDecisionDockState } from './components/decision/decisionDockModel';
import { createGoToTerminal } from './components/decision/decisionGoToTerminal';
import {
  closeDecisionList,
  decisionFeedClient,
  decisionHeaderState,
  isDecisionListOpen,
  openDecisionList,
  pendingDecisionSessionKeys,
} from './components/decision/decisionListModel';
import { SessionBoardButton, SessionBoardPanel } from './components/SessionBoard/SessionBoardPanel';
import { openSessionBoard } from './components/SessionBoard/sessionBoardPanelStore.ts';
import { useHandCount, useSessionBoard } from './components/SessionBoard/useSessionBoard.ts';
import { useSessionMetaFeed } from './components/SessionMeta/sessionMetaFeed.ts';
import { useSessionBoardDisabled } from './components/SessionMeta/sessionMetaStore.ts';
import { SessionMetaMenuDialogs } from './components/SessionMeta/SessionMetaMenuDialogs.tsx';
import { useSessionMetaMenu } from './components/SessionMeta/useSessionMetaMenu.ts';
import { DecisionHeaderButton } from './components/decision/DecisionHeaderButton';
import { SideDockArea } from './components/sideDock/SideDockArea';
import { DecisionNotice } from './components/decision/DecisionNotice';
import { decisionNoticeToShow, nextDecisionNotice, planDecisionArrivals, renderedSessionKeys, useDecisionArrivals, useDecisionTabTitle, type DecisionNoticeContent } from './components/decision/decisionAutoOpen';
import { MemoryIndexIndicator, useMemorySearchFeed } from './components/MemoryIndex';
import { MEMORY_VIEWER_DIALOG_ID } from './components/MemoryViewer/memoryViewerWindowId.ts';
import { raiseDialogById } from './components/dialog/dialogStack.ts';
import {
  RestoreReportBanner,
  RestoreReportDialog,
  SessionSaveDialog,
  aiTabSignature,
  claimsRestoreNotice,
  showsRestoreNotice,
  reportAutoDismissMs,
  saveButtonState,
  useSessionSnapshot,
} from './components/SessionSave';
import { buildCommandPresetPasteInput } from './components/CommandPresetManager/commandPresetPaste';
import {
  TerminalShortcutDialog,
  TerminalShortcutProvider,
  useTerminalShortcutContext,
} from './components/TerminalShortcutManager';
import { buildTerminalContextMenuItems } from './utils/contextMenuBuilder';
import type {
  TerminalClipboardActionResult,
  TerminalClipboardSource,
} from './utils/terminalClipboardCoordinator';
import { TAB_COLORS } from './types/workspace';
import type { WorkspaceTabRuntime } from './types/workspace';
import type { CommandPreset, ShellInfo, TerminalShortcutState } from './types';
import { WebSocketProvider } from './contexts/WebSocketContext';
import { createTerminalRedrawScheduler, isTabSwitch, redrawTargetTabIds, type TerminalRedrawScheduler } from './utils/terminalRedrawScheduler';
import { remoteTabActivations } from './components/Terminal/remoteTabActivation';
import { readBrowserAutoRedrawSettings } from './utils/autoRedrawSettings';
import { LazyWindowFallback } from './components/common/LazyWindowFallback';
import './styles/globals.css';
import './components/Workspace/breathing.css';

function buildMissingTerminalClipboardResult(
  source: TerminalClipboardSource,
): TerminalClipboardActionResult {
  return {
    ok: false,
    action: 'paste',
    reason: 'context-changed',
    source,
  };
}

function TerminalWorkspaceStage({
  children,
  tabs,
  terminalRefsMap,
  onStatusChange,
  onCwdChange,
  onAuthError,
  onFitAll,
  onRedrawRequest,
  onComposerRequest,
  terminalShortcutState,
}: {
  children: (onLayoutChange: () => void) => React.ReactNode;
  tabs: WorkspaceTabRuntime[];
  terminalRefsMap: React.MutableRefObject<Map<string, { current: TerminalHandle | null }>>;
  onStatusChange: (sessionId: string, status: WorkspaceTabRuntime['status']) => void;
  onCwdChange: (sessionId: string, cwd: string) => void;
  onAuthError: () => void;
  onFitAll: () => void;
  onRedrawRequest: (tabId: string) => void;
  /** FR-CMP-001 AC-3: the composer shortcut pressed in a terminal. */
  onComposerRequest: (tabId: string) => void;
  terminalShortcutState: TerminalShortcutState | null;
}) {
  const { invalidateHostLayouts } = useTerminalRuntimeContext();

  const handleLayoutChange = useCallback(() => {
    invalidateHostLayouts();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        onFitAll();
      });
    });
  }, [invalidateHostLayouts, onFitAll]);

  return (
    <div
      className="terminal-workspace-stage"
      style={{ flex: 1, overflow: 'hidden', position: 'relative' }}
    >
      {children(handleLayoutChange as never)}
      <TerminalRuntimeLayer
        tabs={tabs}
        terminalRefsMap={terminalRefsMap}
        onStatusChange={onStatusChange}
        onCwdChange={onCwdChange}
        onAuthError={onAuthError}
        onRedrawRequest={onRedrawRequest}
        onComposerRequest={onComposerRequest}
        terminalShortcutState={terminalShortcutState}
      />
    </div>
  );
}

// @req PERF-BGSTAB-034 AC-1 AC-2
// Windows and dialogs that are not on screen at start load on their first opening, so the
// entry chunk carries none of their code (CodeMirror, markdown, Git, explorer, decisions, ...).
// Each render site sits in a Suspense whose fallback is LazyWindowFallback.
const EditorWindow = lazy(() => import('./components/editor/EditorWindow').then((m) => ({ default: m.EditorWindow })));
const FileExplorerWindow = lazy(() => import('./components/fileExplorer/FileExplorerWindow').then((m) => ({ default: m.FileExplorerWindow })));
const GitWindow = lazy(() => import('./components/Git/GitWindow').then((m) => ({ default: m.GitWindow })));
const DecisionListWindow = lazy(() => import('./components/decision/DecisionWindow').then((m) => ({ default: m.DecisionListWindow })));
const DecisionTabsWindow = lazy(() => import('./components/decision/DecisionWindow').then((m) => ({ default: m.DecisionTabsWindow })));
const DecisionWindow = lazy(() => import('./components/decision/DecisionWindow').then((m) => ({ default: m.DecisionWindow })));
const SettingsPage = lazy(() => import('./components/Settings/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const MemoryViewerWindow = lazy(() => import('./components/MemoryViewer/MemoryViewerWindow').then((m) => ({ default: m.MemoryViewerWindow })));
const McpControlDialog = lazy(() => import('./components/McpControlManager').then((m) => ({ default: m.McpControlDialog })));
const LoopDialog = lazy(() => import('./components/Loop/LoopDialog').then((m) => ({ default: m.LoopDialog })));
const MessengerLayer = lazy(() => import('./components/Messenger/MessengerWindow').then((m) => ({ default: m.MessengerLayer })));
const CommandPresetDialog = lazy(() => import('./components/CommandPresetManager').then((m) => ({ default: m.CommandPresetDialog })));

// @req FR-DEC-008 AC-1 AC-7
/** The one decisions:changed feed of the screen; it lists every state, so the list window also shows decided requests. */
const decisionFeed = decisionFeedClient(decisionApi, decisionListApi);

function AppContent() {
  const { logout } = useAuth();
  const terminalShortcuts = useTerminalShortcutContext();
  // FR-TODO-002 AC-2 / FR-ARCH-018 AC-2: the panel and new-tab keys outside a terminal. A terminal
  // handles them itself (and a user binding there may send the key to the program), so keys from
  // inside one are left to it.
  const terminalShortcutStateRef = useRef(terminalShortcuts.state);
  terminalShortcutStateRef.current = terminalShortcuts.state;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const shortcut = appShortcutForWindowKey(event, terminalShortcutStateRef.current);
      if (shortcut === null) return;
      event.preventDefault();
      if (shortcut === 'new-tab') requestNewTab();
      else todoPanelStore.toggle();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  // @req FR-DEC-024 AC-1: a decision request goes to Telegram at once while nobody uses a screen.
  useEffect(() => watchScreenActivity({
    page: window, popouts: poppedWindows, onPopoutsChanged: subscribePopouts, report: decisionTelegramApi.reportActivity,
  }), []);
  const [screen, setScreen] = useState<'workspace' | 'settings'>('workspace');
  // @req PERF-BGSTAB-034 AC-1: the settings page's code loads on its first visit.
  const [settingsVisited, setSettingsVisited] = useState(false);
  if (screen === 'settings' && !settingsVisited) setSettingsVisited(true);
  // @req FR-MSG-030 AC-16: the messenger asks for Settings when its folders cannot be used.
  useEffect(() => {
    const open = () => setScreen('settings');
    window.addEventListener(MESSENGER_OPEN_SETTINGS_EVENT, open);
    return () => window.removeEventListener(MESSENGER_OPEN_SETTINGS_EVENT, open);
  }, []);
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const { isMobile, isTouchInput, sidebarOpen, toggleSidebar, closeSidebar } = useResponsive();
  // FR-UIDS-016: the desktop column folds to its circles, as this browser last left it.
  // @req FR-UIDS-016 AC-2 AC-5 AC-7
  const sidebarCollapsed = useWorkspaceSidebarCollapsed();
  const sidebarFoldedStyle = useWorkspaceSidebarFoldedStyle();
  const [availableShells, setAvailableShells] = useState<ShellInfo[]>([]);
  const [showCommandPresetDialog, setShowCommandPresetDialog] = useState(false);
  const [showTerminalShortcutDialog, setShowTerminalShortcutDialog] = useState(false);
  const [showAgentCommandDialog, setShowAgentCommandDialog] = useState(false);
  // FR-ARCH-017: the text the touch text dialog shows, copied when it opened.
  const [terminalTextDialog, setTerminalTextDialog] = useState<string | null>(null);
  const [showMcpControlDialog, setShowMcpControlDialog] = useState(false);
  // FR-LOOP-006: Tools › Loop, and how many loops are on for the menu.
  const [showLoopDialog, setShowLoopDialog] = useState(false);
  const [loopEnabledCount, setLoopEnabledCount] = useState(0);
  // FR-MSG-013: the messenger window and the state behind its header badge.
  const messenger = useMessenger();
  const [messengerOpen, setMessengerOpen] = useState(false);
  // @req PERF-BGSTAB-034 AC-1 AC-2: the messenger layer loads when the window first opens or an invite
  // first needs its toast, and stays mounted from then on so its dialogs and dismissals survive closing.
  const [messengerMounted, setMessengerMounted] = useState(false);
  if (!messengerMounted && (messengerOpen || (messenger.state?.invites.length ?? 0) > 0)) setMessengerMounted(true);
  // FR-MEM-013 / FR-MEM-025 / FR-MEM-028: the lead and coordinator icons, the menu's role items and their notice.
  const sessionRoles = useSessionRoles();
  // FR-DEC-003: decision requests kept current by decisions:changed, and the ones open in a window.
  // FR-DEC-008: the list window draws the rows of the same feed.
  const decisions = useDecisions(decisionFeed);
  const openDecisions = useOpenDecisions();
  const decisionListOpen = useDecisionListOpen();
  // @req FR-DEC-021 AC-5 AC-6: docked, the list lives in the dock beside the terminal area; a phone or touch screen never docks.
  const decisionDock = useDecisionDockState();
  const decisionDesk = decisionDeskLayout({
    docked: decisionDock.docked && decisionSurfaceFor({ touch: isTouchInput, page: false }) === 'window',
    mobile: isMobile,
    listOpen: decisionListOpen,
    openCount: openDecisions.length,
    tabsPlace: decisionDock.tabsPlace,
  });
  // FR-DEC-010: a ?decision=<id> address opens that request as a full page, read once now that the user is logged in.
  const decisionAddress = useDecisionDeepLink();
  // @req FR-DEC-010 AC-1: the request shown as the page is not drawn again in a window.
  useEffect(() => { showDecisionPage(decisionAddress.id); }, [decisionAddress.id]);
  // FR-DEC-009: the header button, the drawer badge, the tab marks and the tab title read that same feed.
  const decisionHeader = decisionHeaderState(decisions.rows);
  const decisionSessionKeys = useMemo(() => pendingDecisionSessionKeys(decisions.rows), [decisions.rows]);
  // @req FR-DEC-021 AC-6: docked, the header and the drawer show the docked list itself.
  const decisionDocked = decisionDesk.dock;
  const openDecisionListFromFeed = useCallback(() => {
    if (decisionDocked) showDecisionList();
    else openDecisionList(decisions.rows);
  }, [decisions.rows, decisionDocked]);
  // FR-SBOARD-003: the sessions that need the user's hand, for the header button, the drawer and the panel.
  const sessionBoard = useSessionBoard();
  useSessionMetaFeed();
  const sessionBoardDisabled = useSessionBoardDisabled();
  const sessionMetaMenu = useSessionMetaMenu();
  const [decisionNotice, setDecisionNotice] = useState<DecisionNoticeContent | null>(null);
  // @req FR-DEC-009 AC-6
  useDecisionTabTitle(decisionHeader.pending);
  // FR-MEM-022 / FR-MEM-023 AC-8: the memory search state, for the header indicator and the settings card.
  const memorySearch = useMemorySearchFeed();
  // @req FR-MEM-030 AC-1: one window; opening it again brings it to the front, its separate browser window too.
  const [memoryViewerOpen, setMemoryViewerOpen] = useState(false);
  const openMemoryViewer = useCallback(() => {
    setMemoryViewerOpen(true);
    raiseDialogById(MEMORY_VIEWER_DIALOG_ID, 'modeless');
    focusPoppedWindow(MEMORY_VIEWER_DIALOG_ID);
  }, []);
  // FR-AITUI-009 / FR-AITUI-015: the session save button, the restore report and their dialogs.
  const sessionSnapshot = useSessionSnapshot(true);
  const [sessionDialog, setSessionDialog] = useState<'save' | 'restore' | 'report' | null>(null);
  const [dismissedReportId, setDismissedReportId] = useState<string | null>(null);
  const wm = useWorkspaceManager();
  const sessionBoardCount = useHandCount(sessionBoard.sessions, wm.tabs);
  const sessionSaveState = useMemo(
    () => saveButtonState({ candidateCount: sessionSnapshot.candidates.length, tabCount: wm.tabs.length, status: sessionSnapshot.status }),
    [sessionSnapshot.candidates.length, wm.tabs.length, sessionSnapshot.status],
  );
  // FR-AITUI-014: a saved snapshot is resumed on its own at start, so the button always saves.
  const handleSessionSaveClick = useCallback(() => {
    setSessionDialog('save');
  }, []);
  const restoreReport = useMemo(() => sessionSnapshot.status?.report ?? [], [sessionSnapshot.status]);
  const restoreReportId = sessionSnapshot.status?.reportId ?? null;
  // FR-AITUI-018 AC-3: the first client to see a restore's report shows its notice and tells
  // the server so; after that no reload, reconnect or other browser shows it again.
  const [noticeReportId, setNoticeReportId] = useState<string | null>(null);
  const { acknowledgeReport } = sessionSnapshot;
  useEffect(() => {
    const status = sessionSnapshot.status;
    if (!claimsRestoreNotice(status, noticeReportId) || !status?.reportId) return;
    const reportId = status.reportId;
    setNoticeReportId(reportId);
    acknowledgeReport(reportId).catch((error: unknown) => console.warn('[SessionSnapshot] restore notice not recorded', error));
  }, [sessionSnapshot.status, noticeReportId, acknowledgeReport]);
  const dismissRestoreBanner = useCallback(() => {
    setDismissedReportId(restoreReportId);
  }, [restoreReportId]);
  const showRestoreBanner = showsRestoreNotice({
    reportLength: restoreReport.length,
    reportId: restoreReportId,
    claimedReportId: noticeReportId,
    dismissedReportId,
    reportDialogOpen: sessionDialog === 'report',
  });
  // FR-AITUI-015 AC-6: a report with nothing to look at goes away on its own.
  const restoreDismissMs = reportAutoDismissMs(restoreReport);
  useEffect(() => {
    if (!showRestoreBanner || restoreDismissMs === null) return undefined;
    const timer = window.setTimeout(dismissRestoreBanner, restoreDismissMs);
    return () => window.clearTimeout(timer);
  }, [showRestoreBanner, restoreDismissMs, dismissRestoreBanner]);

  // FR-AITUI-009 AC-6: a tab that just became an AI tab is on the save button at
  // once, not on the next 15 s poll.
  const sessionAiTabs = useMemo(() => aiTabSignature(wm.tabs), [wm.tabs]);
  const refreshSessionCandidates = sessionSnapshot.refresh;
  useEffect(() => {
    void refreshSessionCandidates();
  }, [sessionAiTabs, refreshSessionCandidates]);
  // Stable ref to avoid re-creating callbacks on every render
  const wmRef = useRef(wm);
  wmRef.current = wm;

  const tabContextMenu = useContextMenu();
  const terminalRefsMap = useRef<Map<string, { current: TerminalHandle | null }>>(new Map());
  const [registeredPresetSnapshot, setRegisteredPresetSnapshot] = useState<CommandPreset[]>([]);
  const tabContextMenuOpenGuardRef = useRef<{ tabId: string; x: number; y: number; at: number } | null>(null);
  const tabContextMenuOpenSeqRef = useRef(0);
  const tabContextMenuRestoreFocusElementRef = useRef<Element | null>(null);

  useHeartbeat({
    onSessionExpired: () => {
      alert(t('app.alert.loginExpired'));
    }
  });

  // Load available shells once on mount (after auth is already verified by AuthGuard)
  useEffect(() => {
    sessionApi.getShells().then(setAvailableShells).catch(() => { /* ignore */ });
    loopApi.list().then((loops) => setLoopEnabledCount(loops.filter((loop) => loop.enabled).length)).catch(() => { /* ignore */ });
  }, []);

  // ============================================================================
  // Confirm modal state
  // ============================================================================
  // FR-UIDS-006: the delete confirmation and its loading/error states.
  const [workspaceDelete, setWorkspaceDelete] = useState<WorkspaceDeleteState | null>(null);
  const workspaceDeleteRef = useRef<WorkspaceDeleteState | null>(null);
  workspaceDeleteRef.current = workspaceDelete;
  const workspaceDeleteInFlightRef = useRef(false);
  const [pendingCloseTabId, setPendingCloseTabId] = useState<string | null>(null);
  const [pendingWorkspaceMove, setPendingWorkspaceMove] = useState<{
    sourceWorkspaceId: string;
    tabId: string;
  } | null>(null);
  const [workspaceMoveBusy, setWorkspaceMoveBusy] = useState(false);
  const [workspaceMoveError, setWorkspaceMoveError] = useState<string | null>(null);

  // ============================================================================
  // Workspace actions
  // ============================================================================
  const handleSelectWorkspace = useCallback((id: string) => {
    wmRef.current.setActiveWorkspaceId(id);
    if (isMobile) closeSidebar();
  }, [isMobile, closeSidebar]);

  // FR-LOOP-008 AC-9: 「탭 열기」 in a loop's run history shows that tab.
  const handleOpenLoopTab = useCallback((tabId: string) => {
    const tab = wmRef.current.tabs.find(t => t.id === tabId);
    if (!tab) return;
    wmRef.current.setActiveWorkspaceId(tab.workspaceId);
    void wmRef.current.setActiveTab(tab.workspaceId, tabId);
    setShowLoopDialog(false);
  }, []);

  const handleDeleteWorkspace = useCallback((id: string) => {
    const tabCount = wmRef.current.tabs.filter(t => t.workspaceId === id).length;
    if (tabCount > 0) {
      setWorkspaceDelete(openWorkspaceDelete(id, tabCount));
      return;
    }
    // No terminals to close, so no dialog; a failure still has to show.
    if (workspaceDeleteInFlightRef.current) return;
    workspaceDeleteInFlightRef.current = true;
    wmRef.current.deleteWorkspace(id)
      .catch((err: unknown) => setWorkspaceDelete(failWorkspaceDelete(openWorkspaceDelete(id, 0), err)))
      .finally(() => { workspaceDeleteInFlightRef.current = false; });
  }, []);

  const handleConfirmDeleteWorkspace = useCallback(async () => {
    const current = workspaceDeleteRef.current;
    if (!current || workspaceDeleteInFlightRef.current) return;
    const next = startWorkspaceDelete(current);
    if (!next) return;
    workspaceDeleteInFlightRef.current = true;
    workspaceDeleteRef.current = next;
    setWorkspaceDelete(next);
    const hold = new Promise<void>(resolve => window.setTimeout(resolve, WORKSPACE_DELETE_MIN_BUSY_MS));
    const slowTimer = window.setTimeout(
      () => setWorkspaceDelete(state => (state ? markWorkspaceDeleteSlow(state) : state)),
      WORKSPACE_DELETE_SLOW_AFTER_MS,
    );
    try {
      await wmRef.current.deleteWorkspace(next.workspaceId, {
        holdUntil: hold,
        onRemoved: () => setWorkspaceDelete(null),
      });
    } catch (err: unknown) {
      setWorkspaceDelete(state => (state ? failWorkspaceDelete(state, err) : state));
    } finally {
      window.clearTimeout(slowTimer);
      workspaceDeleteInFlightRef.current = false;
    }
  }, []);

  const handleRenameWorkspace = useCallback((id: string, name: string) => {
    wmRef.current.updateWorkspace(id, { name });
  }, []);

  // ============================================================================
  // Tab actions
  // ============================================================================
  const handleAddTab = useCallback((cwd?: string, shell?: string) => {
    const wsId = wmRef.current.activeWorkspaceId;
    if (wsId) {
      wmRef.current.addTab(wsId, shell, undefined, cwd);
    }
  }, []);

  const handleTabBarAddTab = useCallback((shell?: string) => {
    const wsId = wmRef.current.activeWorkspaceId;
    if (!wsId) return;
    const ws = wmRef.current.activeWorkspace;
    const activeTabObj = wmRef.current.activeWorkspaceTabs.find(
      t => t.id === ws?.activeTabId
    );
    // FR-ARCH-018: the + button and the new-tab shortcut create the same tab.
    const request = resolveNewTabRequest({
      activeTab: activeTabObj,
      tabCount: wmRef.current.activeWorkspaceTabs.length,
      maxTabs: wmRef.current.limits.maxTabsPerWorkspace,
      shell,
    });
    if (!request) return;
    wmRef.current.addTab(wsId, request.shell, undefined, request.cwd);
  }, []);

  // FR-ARCH-018 AC-1/AC-2: Alt+Shift+N, from a terminal or from anywhere else in the app.
  // FR-ARCH-018 AC-2: the key reaches here from a terminal and from the window alike. A tab made
  // behind a modal dialog or the settings screen would open out of sight, so neither makes one.
  const newTabKeyBlocked = () => screenRef.current !== 'workspace' || document.querySelector('[aria-modal="true"]') !== null;
  useEffect(() => subscribeNewTabRequests(() => {
    if (newTabKeyBlocked()) return;
    handleTabBarAddTab();
  }), [handleTabBarAddTab]);

  // 탭 모드: 확인 모달을 통해 닫기
  const handleCloseTab = useCallback((tabId: string) => {
    setPendingCloseTabId(tabId);
  }, []);

  const handleConfirmCloseTab = useCallback(() => {
    if (pendingCloseTabId && wmRef.current.activeWorkspaceId) {
      wmRef.current.closeTab(wmRef.current.activeWorkspaceId, pendingCloseTabId);
    }
    setPendingCloseTabId(null);
  }, [pendingCloseTabId]);

  const hasTerminalSelection = useCallback((tabId: string): boolean => {
    return terminalRefsMap.current.get(tabId)?.current?.hasSelection() ?? false;
  }, []);
  // REL-BGSTAB-050 AC-2, REL-BGSTAB-053: the terminal menu's "redraw screen" and its shortcut.
  // In the grid it redraws every pane of the workspace, one after another; in the tab view the one.
  const redrawSchedulerRef = useRef<TerminalRedrawScheduler | null>(null);
  redrawSchedulerRef.current ??= createTerminalRedrawScheduler({
    run: (tabId, nudge) => terminalRefsMap.current.get(tabId)?.current?.requestGridRepair?.('manual', nudge),
  });
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;

  // FR-CMP-003 AC-6: with a session's composer open, a plain click on its terminal puts the caret in
  // the composer. The click has already reached the terminal (and a program that reads the mouse);
  // only the focus moves. Esc in the composer gives the keys back to the terminal.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.xterm')) return;
      const tabId = target.closest<HTMLElement>('[data-tab-id]')?.dataset.tabId;
      if (!tabId) return;
      const focus = decideTerminalClickFocus({
        composerOpen: sessionComposerStore.getSession(tabId).open,
        button: event.button,
        hasSelection: terminalRefsMap.current.get(tabId)?.current?.hasSelection() ?? false,
        mobile: isMobileRef.current,
      });
      // After the terminal's own click handling, which focuses the terminal again in the same click.
      if (focus === 'composer') window.setTimeout(() => sessionComposerStore.requestFocus(tabId), 0);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, []);
  const redrawTargetsFor = useCallback((tabId: string | null): string[] => {
    const workspace = wmRef.current.activeWorkspace;
    return redrawTargetTabIds({
      viewMode: !isMobileRef.current && workspace?.viewMode === 'grid' ? 'grid' : 'tab',
      tabs: wmRef.current.activeWorkspaceTabs,
      tabId: tabId ?? workspace?.activeTabId ?? null,
    });
  }, []);
  const redrawTerminal = useCallback((tabId: string) => {
    redrawSchedulerRef.current?.redraw(redrawTargetsFor(tabId));
  }, [redrawTargetsFor]);
  useEffect(() => () => redrawSchedulerRef.current?.cancel(), []);
  // FR-ARCH-017 AC-5: read once; the dialog keeps this copy and never reads the terminal again.
  const openTerminalText = useCallback((tabId: string) => {
    setTerminalTextDialog(terminalRefsMap.current.get(tabId)?.current?.getText() ?? '');
  }, []);
  // FR-ARCH-013: the file paths near a menu press and on screen, read when the menu is built.
  const getTerminalPathsAt = useCallback((tabId: string, x: number, y: number): TerminalPathsAtPoint => (
    terminalRefsMap.current.get(tabId)?.current?.getPathsAt(x, y) ?? { near: null, screen: [] }
  ), []);
  // Set once the editor exists (below); the menus call it only when an item is chosen.
  const openTerminalPathRef = useRef<(tabId: string, target: TerminalPathTarget) => void>(() => undefined);
  const openTerminalPathFromMenu = useCallback((tabId: string, target: TerminalPathTarget) => {
    openTerminalPathRef.current(tabId, target);
  }, []);
  const isTerminalMouseTracking = useCallback((tabId: string): boolean => {
    return terminalRefsMap.current.get(tabId)?.current?.getMouseTrackingActive() ?? false;
  }, []);

  const sendTerminalInput = useCallback((tabId: string, data: string): void => {
    terminalRefsMap.current.get(tabId)?.current?.sendInput(data);
  }, []);

  const copyTerminalSelection = useCallback((
    tabId: string,
    source: TerminalClipboardSource,
  ): Promise<TerminalClipboardActionResult> => {
    return terminalRefsMap.current.get(tabId)?.current?.copySelection(source) ?? Promise.resolve({
      ok: false,
      action: 'copy',
      source,
      reason: 'context-changed',
    });
  }, []);

  const pasteTerminalClipboard = useCallback((
    tabId: string,
    source: TerminalClipboardSource,
  ): Promise<TerminalClipboardActionResult> => {
    return terminalRefsMap.current.get(tabId)?.current?.pasteClipboard(source)
      ?? Promise.resolve(buildMissingTerminalClipboardResult(source));
  }, []);

  const pasteTerminalText = useCallback((
    tabId: string,
    data: string,
    source: TerminalClipboardSource = 'command-preset',
  ): TerminalClipboardActionResult => {
    return terminalRefsMap.current.get(tabId)?.current?.pasteText(data, source)
      ?? buildMissingTerminalClipboardResult(source);
  }, []);

  // Read synchronously by the focus paths below; set by the special keyboard
  // panel hook (useSpecialKeyboardPanel: its toggle and close).
  const specialKeyboardOpenRef = useRef(false);

  const focusTerminal = useCallback((tabId: string): void => {
    // FR-MKB-008 AC-4: the tab wrapper must not raise the system keyboard over the panel.
    if (specialKeyboardOpenRef.current) return;
    terminalRefsMap.current.get(tabId)?.current?.focus();
  }, []);

  // FR-DEC-007 AC-3 AC-13 AC-15: the one way every decision surface brings a session's terminal forward.
  const goToDecisionTerminal = useMemo(() => createGoToTerminal({
    tabs: () => wmRef.current.tabs,
    focusMainWindow: () => window.focus(),
    showWorkspaceScreen: () => setScreen('workspace'),
    activateWorkspace: (workspaceId) => wmRef.current.setActiveWorkspaceId(workspaceId),
    activateTab: (workspaceId, tabId) => wmRef.current.setActiveTab(workspaceId, tabId),
    focusTerminal: (tabId) => { window.requestAnimationFrame(() => focusTerminal(tabId)); },
  }), [focusTerminal]);
  // @req FR-DEC-019 AC-1 AC-6: Send all of the decision list, whose typed lines go to their terminals the same way.
  const decisionListBatch = useMemo(() => ({ client: decisionBatchApi, onGoToTerminal: goToDecisionTerminal }), [goToDecisionTerminal]);

  const handleRegisteredPresetPaste = useCallback((tabId: string, preset: CommandPreset) => {
    const validation = buildCommandPresetPasteInput(preset);
    if (!validation.ok) {
      console.warn('[CommandPresetContextMenu] Refused command preset paste', {
        presetId: preset.id,
        kind: preset.kind,
        reason: validation.reason,
      });
      return;
    }

    const result = pasteTerminalText(tabId, validation.data, 'command-preset');
    if (!result.ok) {
      console.warn('[CommandPresetContextMenu] Failed to paste command preset', {
        presetId: preset.id,
        kind: preset.kind,
        result,
      });
    }
  }, [pasteTerminalText]);

  // FR-CMP-001 FR-CMP-003: what the session composers use, handed down by context.
  const composerHost = useMemo<SessionComposerHost>(() => ({
    mobile: isMobile,
    shortcutState: terminalShortcuts.state,
    pasteText: (tabId, text) => pasteTerminalText(tabId, text, 'composer'),
    sendInput: (tabId, data) => terminalRefsMap.current.get(tabId)?.current?.sendInput(data) ?? null,
    focusTerminal,
  }), [isMobile, terminalShortcuts.state, pasteTerminalText, focusTerminal]);
  const handleComposerRequest = useCallback((tabId: string) => {
    // The key came from the terminal, so the composer is not the one focused.
    runComposerShortcut(composerHost, tabId, false);
  }, [composerHost]);

  const openTabContextMenu = useCallback((x: number, y: number, tabId: string) => {
    const now = performance.now();
    const previous = tabContextMenuOpenGuardRef.current;
    if (
      previous
      && previous.tabId === tabId
      && previous.x === x
      && previous.y === y
      && now - previous.at < 50
    ) {
      return;
    }

    tabContextMenuOpenGuardRef.current = { tabId, x, y, at: now };
    tabContextMenuRestoreFocusElementRef.current = document.activeElement instanceof Element
      ? document.activeElement
      : null;
    const seq = tabContextMenuOpenSeqRef.current + 1;
    tabContextMenuOpenSeqRef.current = seq;

    void (async () => {
      let presets: CommandPreset[] = [];
      try {
        presets = await commandPresetApi.getAll();
      } catch (error) {
        console.warn('[CommandPresetContextMenu] Failed to load command presets', error);
      }

      if (tabContextMenuOpenSeqRef.current !== seq) {
        return;
      }
      setRegisteredPresetSnapshot(presets);
      requestAnimationFrame(() => {
        if (tabContextMenuOpenSeqRef.current === seq) {
          tabContextMenu.open(x, y, tabId);
        }
      });
    })();
  }, [tabContextMenu]);

  const closeTabContextMenu = useCallback(() => {
    tabContextMenuOpenSeqRef.current += 1;
    tabContextMenu.close();
    tabContextMenuRestoreFocusElementRef.current = null;
    setRegisteredPresetSnapshot([]);
  }, [tabContextMenu]);

  // 그리드 모드: MosaicContainer가 자체 확인 모달을 가지므로 직접 닫기
  const handleCloseTabDirect = useCallback((tabId: string) => {
    if (wmRef.current.activeWorkspaceId) {
      wmRef.current.closeTab(wmRef.current.activeWorkspaceId, tabId);
    }
  }, []);

  const handleRequestWorkspaceMove = useCallback((tabId: string) => {
    const tab = wmRef.current.tabs.find(item => item.id === tabId);
    // FR-ARCH-019 AC-2: any tab moves, whatever its session state.
    if (!tab || !isTabMovable(tab)) {
      return;
    }
    setWorkspaceMoveError(null);
    setPendingWorkspaceMove({
      sourceWorkspaceId: tab.workspaceId,
      tabId,
    });
  }, []);

  const handleMoveTabToWorkspace = useCallback(async (targetWorkspaceId: string) => {
    if (!pendingWorkspaceMove) {
      return;
    }

    try {
      setWorkspaceMoveBusy(true);
      setWorkspaceMoveError(null);
      await wmRef.current.moveTab(
        pendingWorkspaceMove.sourceWorkspaceId,
        pendingWorkspaceMove.tabId,
        targetWorkspaceId,
      );
      setPendingWorkspaceMove(null);
    } catch (error) {
      setWorkspaceMoveError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorkspaceMoveBusy(false);
    }
  }, [pendingWorkspaceMove]);

  // FR-ARCH-019 AC-3: the move dialog's new-workspace entry.
  const handleMoveTabToNewWorkspace = useCallback(async () => {
    if (!pendingWorkspaceMove) {
      return;
    }

    try {
      setWorkspaceMoveBusy(true);
      setWorkspaceMoveError(null);
      await wmRef.current.moveTabToNewWorkspace(
        pendingWorkspaceMove.sourceWorkspaceId,
        pendingWorkspaceMove.tabId,
      );
      setPendingWorkspaceMove(null);
    } catch (error) {
      setWorkspaceMoveError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorkspaceMoveBusy(false);
    }
  }, [pendingWorkspaceMove]);

  // FR-ARCH-019 AC-1: a tab dragged from the tab bar onto a sidebar workspace.
  const canDropTabOnWorkspace = useCallback((workspaceId: string) => {
    const sourceWorkspaceId = wmRef.current.activeWorkspaceId;
    if (!sourceWorkspaceId) return false;
    return resolveWorkspaceDropTarget({
      workspaces: wmRef.current.workspaces,
      tabs: wmRef.current.tabs,
      sourceWorkspaceId,
      maxTabsPerWorkspace: wmRef.current.limits.maxTabsPerWorkspace,
      hoveredWorkspaceId: workspaceId,
    }) !== null;
  }, []);

  const handleDropTabOnWorkspace = useCallback((tabId: string, workspaceId: string) => {
    const tab = wmRef.current.tabs.find(item => item.id === tabId);
    if (!tab || !canDropTabOnWorkspace(workspaceId)) return;
    // A failed move opens the move dialog for this tab with the error, so it is seen and can be retried.
    void wmRef.current.moveTab(tab.workspaceId, tabId, workspaceId).catch((error: unknown) => {
      setPendingWorkspaceMove({ sourceWorkspaceId: tab.workspaceId, tabId });
      setWorkspaceMoveError(error instanceof Error ? error.message : String(error));
    });
  }, [canDropTabOnWorkspace]);

  const handleSelectTab = useCallback((tabId: string) => {
    if (wmRef.current.activeWorkspaceId) {
      wmRef.current.setActiveTab(wmRef.current.activeWorkspaceId, tabId);
    }
  }, []);

  const handleRenameTab = useCallback((tabId: string, name: string) => {
    if (wmRef.current.activeWorkspaceId) {
      wmRef.current.updateTab(wmRef.current.activeWorkspaceId, tabId, { name });
    }
  }, []);

  const handleReorderTabs = useCallback((tabIds: string[]) => {
    if (wmRef.current.activeWorkspaceId) {
      wmRef.current.reorderTabs(wmRef.current.activeWorkspaceId, tabIds);
    }
  }, []);

  const handleToggleViewMode = useCallback(() => {
    if (wmRef.current.activeWorkspace) {
      const next = wmRef.current.activeWorkspace.viewMode === 'tab' ? 'grid' : 'tab';
      wmRef.current.setViewMode(wmRef.current.activeWorkspaceId!, next);
    }
  }, []);

  // FR-2: 모바일에서 그리드 모드 자동 해제
  useEffect(() => {
    if (
      isMobile &&
      wm.activeWorkspace?.viewMode === 'grid' &&
      wm.activeWorkspaceId
    ) {
      wmRef.current.setViewMode(wm.activeWorkspaceId, 'tab');
    }
  }, [isMobile, wm.activeWorkspace?.viewMode, wm.activeWorkspaceId]);

  const handleRestartTab = useCallback((tabId: string) => {
    if (wmRef.current.activeWorkspaceId) {
      wmRef.current.restartTab(wmRef.current.activeWorkspaceId, tabId);
    }
  }, []);

  // 그리드 레이아웃 모드 변경 후 모든 터미널 fit 강제 실행
  // (React 상태 경로의 Mosaic CSS 갱신은 ResizeObserver가 신뢰성 있게 발동하지 않는 경우가 있음)
  const handleFitAllTerminals = useCallback(() => {
    wmRef.current.activeWorkspaceTabs?.forEach(tab => {
      if (tab.status === 'disconnected') return;
      terminalRefsMap.current.get(tab.id)?.current?.fit();
    });
  }, []);

  // ============================================================================
  // Terminal status/CWD updates
  // ============================================================================
  // REL-BGSTAB-035: hold the running badge briefly so bursty agent work does not pulse it.
  const statusHysteresisRef = useRef<ReturnType<typeof createStatusHysteresis> | null>(null);
  if (statusHysteresisRef.current === null) {
    statusHysteresisRef.current = createStatusHysteresis((id, status) => wmRef.current.updateTabStatus(id, status));
  }
  useEffect(() => () => statusHysteresisRef.current?.dispose(), []);
  const handleTerminalStatusChange = useCallback((sessionId: string, status: WorkspaceTabRuntime['status']) => {
    statusHysteresisRef.current?.update(sessionId, status);
  }, []);

  const handleCwdChange = useCallback((sessionId: string, cwd: string) => {
    wmRef.current.updateTabCwd(sessionId, cwd);
  }, []);

  const handleAuthError = useCallback(() => {
    logout();
  }, [logout]);

  // ============================================================================
  // Render helpers
  // ============================================================================
  const activeTab = useMemo(
    () => wm.activeWorkspaceTabs.find(t => t.id === wm.activeWorkspace?.activeTabId) ?? null,
    [wm.activeWorkspaceTabs, wm.activeWorkspace]
  );
  // FR-MKB-006 / FR-MKB-007: the mobile key bar shows while the active tab's
  // terminal input has focus on a touch device (a phone, or a tablet such as an
  // iPad that keeps the desktop layout, FR-MKB-013 AC-5), and the app then follows
  // the visual viewport so the bar sits right above the system keyboard.
  // No focus watch at all on a desktop (FR-MKB-011 AC-4).
  const activeTerminalInputFocused = useTerminalInputFocus(activeTab?.id ?? null, isTouchInput);
  const activeTabId = activeTab?.id ?? null;
  const activeSessionId = activeTab?.sessionId ?? null;
  // FR-MKB-008: the special keyboard panel replaces the system keyboard under
  // the bar. specialKeyboardOpenRef is what the tap handler and the focus paths
  // read, so the switch can act synchronously inside the gesture; the hook's
  // state renders it. The hook also moves the suppression with the active tab.
  const getTerminalHandle = useCallback(
    (tabId: string) => terminalRefsMap.current.get(tabId)?.current ?? null,
    [],
  );
  const measureSpecialKeyboardHeight = useCallback(() => specialPanelHeight(getLastKeyboardInset()), []);
  const specialKeyboard = useSpecialKeyboardPanel({
    activeTabId,
    activeSessionId,
    getHandle: getTerminalHandle,
    measureHeight: measureSpecialKeyboardHeight,
    openRef: specialKeyboardOpenRef,
  });
  const specialKeyboardOpen = specialKeyboard.open;
  const specialKeyboardHeight = specialKeyboard.height;
  const closeSpecialKeyboard = specialKeyboard.close;
  // FR-MKB-013: only while the system keyboard is actually up (or the panel is
  // open). Android's back button closes the keyboard but keeps the focus.
  const systemKeyboardUp = useSystemKeyboardUp(isTouchInput);
  const showMobileKeyBar = useMobileKeyBarVisible(decideMobileKeyBar({
    isMobile: isTouchInput,
    screen,
    hasActiveTab: activeTab !== null,
    inputFocused: activeTerminalInputFocused,
    keyboardUp: systemKeyboardUp,
    panelOpen: specialKeyboardOpen,
  }));
  // FR-MKB-013 AC-6: while the active program tracks the mouse (Claude Code
  // showing choices) and the keyboard is down, the bar docks at the bottom: a
  // tap on a choice only clicks (FR-ARCH-010 AC-8), so the arrows need a place.
  const activeTerminalMouseTracking = useActiveTerminalMouseTracking(activeTabId, isTouchInput, getTerminalHandle);
  const showDockedKeyBar = shouldDockMobileKeyBar({
    isTouchInput,
    screen,
    hasActiveTab: activeTab !== null,
    mouseTracking: activeTerminalMouseTracking,
    keyboardUp: systemKeyboardUp,
    keyBarShown: showMobileKeyBar,
  });
  // The viewport box goes straight onto .app's style, so viewport resize/scroll
  // events do not re-render AppContent (FR-MKB-007).
  const appRootRef = useRef<HTMLDivElement>(null);
  useVisualViewportLock(showMobileKeyBar, appRootRef);
  // FR-MKB-008 AC-6: the panel never survives a switch to a non-touch desktop.
  useEffect(() => {
    if (!isTouchInput) closeSpecialKeyboard();
  }, [isTouchInput, closeSpecialKeyboard]);
  // The panel only lives on the workspace screen with an active tab; leaving
  // either closes it rather than leaving a suppressed terminal behind.
  useEffect(() => {
    if (screen !== 'workspace' || activeTabId === null) closeSpecialKeyboard();
  }, [screen, activeTabId, closeSpecialKeyboard]);
  // A latch left on in mobile mode must not reach a desktop hardware keyboard.
  useResetLatchWhenNotMobile(isTouchInput);

  const runtimeResidency = useTerminalRuntimeResidency({
    tabs: wm.tabs,
    workspaces: wm.workspaces,
    gridLayouts: wm.gridLayouts,
    activeWorkspaceId: wm.activeWorkspaceId,
    isMobile,
  });
  const residentTabIds = useMemo(
    () => new Set(runtimeResidency.residentTabs.map(tab => tab.id)),
    [runtimeResidency.residentTabs],
  );
  const tabModeHostTabs = useMemo(
    () => wm.tabs.filter(tab => residentTabIds.has(tab.id) || tab.status === 'disconnected'),
    [residentTabIds, wm.tabs],
  );
  const resolveTabSession = useMemo(() => createTabSessionLookup(wm.tabs), [wm.tabs]);
  // Where the editor window's file-tree pane starts: the terminal tab's cwd.
  const resolveTabCwd = useCallback(
    (tabId: string) => wm.tabs.find((tab) => tab.id === tabId)?.cwd,
    [wm.tabs],
  );

  // One explorer window per workspace. Every entry point (session path menu,
  // both terminal menus, header button) goes through openTabFileExplorer, so
  // they all make the same open-or-raise decision.
  // @req FR-FEX-010
  const explorer = useFileExplorerWindows({
    workspaces: wm.workspaces,
    tabs: wm.tabs,
    resolveTabSession,
    screen,
    activeWorkspaceId: wm.activeWorkspaceId,
    setActiveWorkspaceId: wm.setActiveWorkspaceId,
    setScreen,
  });
  // File-job events reach the store here, at the app, so a closed or minimized
  // explorer window cannot stop its jobs from being tracked.
  // @req FR-FEX-009
  useFileJobStoreSync(wm.tabs);
  // FR-FEX-024 AC-5/AC-6: the leave warning and the wake lock while an upload runs.
  useFileTransferPageGuards();
  // FR-FEX-024 AC-7: uploads finished while an explorer window was out of sight, by workspace.
  const unseenUploads = useSyncExternalStore(subscribeFileTransfers, () => getFileTransferSnapshot().unseen);
  // The workspace is the tab's own rather than the active one: a terminal menu
  // can be opened on a tab while another workspace's tab strip is not in view,
  // and the window belongs with the tab it was opened from.
  const openTabFileExplorer = useCallback((tabId: string) => {
    const workspaceId = wm.tabs.find(tab => tab.id === tabId)?.workspaceId;
    if (workspaceId === undefined) return;
    explorer.openFileExplorer({ workspaceId, originTabId: tabId });
  }, [explorer.openFileExplorer, wm.tabs]);

  // The status bar's 응답 대기 button is the only way to a question whose window
  // is gone: closed, lost to a reload, or never opened because the job came from
  // the editor's tree pane. Revival switches workspace and screen as a tray row
  // does; with no window left, the window is then opened, and it asks the
  // question on mount.
  // @req FR-FEX-009
  const explorerWindows = explorer.windows;
  const reviveFileExplorerForJob = useCallback((workspaceId: string) => {
    const action = decideReviveFileExplorerAction({
      hasWindow: explorerWindows.some(view => view.workspaceId === workspaceId),
      workspaceActiveTabId: wm.workspaces.find(ws => ws.id === workspaceId)?.activeTabId ?? null,
    });
    explorer.reviveFileExplorer(workspaceId);
    if (action.kind === 'open') explorer.openFileExplorer({ workspaceId, originTabId: action.originTabId });
    // The hook's callbacks are stable; the result object around them is not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [explorerWindows, explorer.reviveFileExplorer, explorer.openFileExplorer, wm.workspaces]);

  // FR-ARCH-013 AC-8: read once per menu, so its screen paths are checked once.
  const tabMenuPaths = useMemo(() => (
    tabContextMenu.targetId
      ? getTerminalPathsAt(tabContextMenu.targetId, tabContextMenu.position.x, tabContextMenu.position.y)
      : null
  ), [tabContextMenu.targetId, tabContextMenu.position, getTerminalPathsAt]);
  const tabMenuSessionId = tabContextMenu.targetId
    ? wm.activeWorkspaceTabs.find(t => t.id === tabContextMenu.targetId)?.sessionId ?? null
    : null;
  const tabMenuScreen = useVerifiedScreenPaths(tabMenuSessionId, tabMenuPaths);

  const tabContextMenuItems = useMemo(() => {
    if (!tabContextMenu.targetId) return [];
    const targetTab = wm.activeWorkspaceTabs.find(t => t.id === tabContextMenu.targetId);
    if (!targetTab) return [];
    const tabRef = terminalRefsMap.current.get(tabContextMenu.targetId);
    const hasSelection = tabRef?.current?.hasSelection() ?? false;
    return buildTerminalContextMenuItems({
      tab: targetTab,
      tabs: wm.activeWorkspaceTabs,
      maxTabs: 8,
      availableShells,
      onAddTab: handleAddTab,
      onCloseTab: () => {
        handleCloseTab(targetTab.id);
        closeTabContextMenu();
      },
      onCopy: async () => {
        await copyTerminalSelection(targetTab.id, 'tab-context-menu');
      },
      onPaste: async () => {
        await pasteTerminalClipboard(targetTab.id, 'tab-context-menu');
      },
      hasSelection,
      moveWorkspace: {
        disabled: !isTabMovable(targetTab),
        onRequest: () => {
          closeTabContextMenu();
          handleRequestWorkspaceMove(targetTab.id);
        },
      },
      onOpenFileExplorer: () => openTabFileExplorer(targetTab.id),
      openPath: {
        near: tabMenuScreen.near,
        nearPending: tabMenuScreen.nearPending,
        screen: tabMenuScreen.screen,
        screenPending: tabMenuScreen.pending,
        onOpen: (target) => openTerminalPathFromMenu(targetTab.id, target),
      },
      onRedrawScreen: () => redrawTerminal(targetTab.id),
      // FR-CMP-001 AC-4: on every screen.
      composer: composerMenuOption(composerHost, targetTab.id),
      // FR-TODO-002 AC-2: on every screen.
      todoPanel: todoPanelMenuOption(),
      // FR-MEM-025 AC-1: the lead and coordinator items at the top.
      roleMenu: sessionRoles.menuFor(targetTab),
      // @req FR-SBOARD-015 AC-1
      sessionMetaItems: sessionMetaMenu.itemsFor(targetTab),
      // FR-ARCH-017 AC-1: a mouse can select on the terminal itself.
      onSelectText: isTouchMenuScreen() ? () => openTerminalText(targetTab.id) : undefined,
      registeredPresetMenu: {
        presets: registeredPresetSnapshot,
        onSelectPreset: (preset) => handleRegisteredPresetPaste(tabContextMenu.targetId!, preset),
      },
    });
  }, [
    tabContextMenu.targetId,
    tabMenuScreen,
    openTerminalPathFromMenu,
    redrawTerminal,
    composerHost,
    openTerminalText,
    wm.activeWorkspaceTabs,
    availableShells,
    handleAddTab,
    handleCloseTab,
    closeTabContextMenu,
    handleRequestWorkspaceMove,
    openTabFileExplorer,
    registeredPresetSnapshot,
    handleRegisteredPresetPaste,
    copyTerminalSelection,
    pasteTerminalClipboard,
    sessionRoles.menuFor,
    sessionMetaMenu.itemsFor,
  ]);

  const renderTerminal = useCallback((
    tab: WorkspaceTabRuntime,
    surface?: {
      className?: string;
      style?: React.CSSProperties;
      onContextMenu?: (x: number, y: number) => void;
      onPointerDown?: () => void;
      clipboardContextKey?: string | null;
    },
  ) => {
    if (tab.status === 'disconnected') {
      // GridCell already renders DisconnectedOverlay — return empty container
      return <div style={{ width: '100%', height: '100%' }} />;
    }
    return (
      <TerminalHostSlot
        tabId={tab.id}
        isVisible={true}
        clipboardContextKey={surface?.clipboardContextKey}
        className={surface?.className}
        style={surface?.style}
        onContextMenu={surface?.onContextMenu}
        onPointerDown={surface?.onPointerDown}
      />
    );
  }, []);

  // ============================================================================
  // Render
  // ============================================================================
  const viewMode = wm.activeWorkspace?.viewMode || 'tab';
  // The mode the workspace is actually rendered in, which the mobile layout
  // overrides. One value, because the tray's visibility rules and the window
  // layer's must agree: computed twice, a change to one leaves a window on
  // screen that the tray says is not there.
  const renderedViewMode = isMobile ? 'tab' : viewMode;

  // @req FR-DEC-009 AC-7 AC-8: a new request raises a notice, and opens without the focus only where it disturbs nobody.
  useDecisionArrivals(decisions.rows, (arrived) => {
    const plan = planDecisionArrivals(arrived, {
      renderedSessionKeys: screen === 'workspace'
        ? renderedSessionKeys({ viewMode: renderedViewMode, activeTab, workspaceTabs: wm.activeWorkspaceTabs })
        : [],
      tabVisible: document.visibilityState === 'visible',
      decisionWindowOpen: openDecisionIds().length > 0 || isDecisionListOpen() || decisionAddress.id !== null,
      // A touch screen shows the window full screen (decisionSurfaceFor), so it opens nothing by itself either.
      mobile: isMobile || isTouchInput,
      // @req FR-DEC-020 AC-2: an open decision window takes every arrival as one more tab.
      tabsOpen: decisionSurfaceFor({ touch: isTouchInput, page: false }) === 'window' && openDecisionIds().length > 0,
      // @req FR-DEC-021 AC-6: an arrival waits in the docked list and opens no window.
      docked: decisionDocked,
    });
    setDecisionNotice((current) => nextDecisionNotice(current, plan));
    for (const id of plan.open) addDecisionTab(id);
  }, decisions.namedBeforeFirstRead);
  const shownDecisionNotice = decisionNoticeToShow(decisionNotice, decisions.rows, decisionAddress.id === null ? openDecisions : [...openDecisions, decisionAddress.id]);

  // REL-BGSTAB-053 AC-3/AC-4: a moment after a workspace switch, or a tab switch in the tab view,
  // redraw what is on screen once more. The redraw when a terminal shows can run before the
  // layout has settled. Switching again before the delay cancels the earlier one.
  const autoRedrawWorkspaceId = wm.activeWorkspaceId;
  const autoRedrawTabId = wm.activeWorkspace?.activeTabId ?? null;
  const autoRedrawTabIds = wm.activeWorkspaceTabs.map((tab) => tab.id).join('\n');
  const previousAutoRedrawRef = useRef({ workspaceId: autoRedrawWorkspaceId, tabId: autoRedrawTabId, tabIds: autoRedrawTabIds });
  useEffect(() => {
    const previous = previousAutoRedrawRef.current;
    previousAutoRedrawRef.current = { workspaceId: autoRedrawWorkspaceId, tabId: autoRedrawTabId, tabIds: autoRedrawTabIds };
    if (!previous.workspaceId || !autoRedrawWorkspaceId) return;
    const settings = readBrowserAutoRedrawSettings();
    const workspaceSwitched = previous.workspaceId !== autoRedrawWorkspaceId;
    const tabSwitched = !workspaceSwitched && renderedViewMode === 'tab' && isTabSwitch({
      previousTabId: previous.tabId,
      tabId: autoRedrawTabId,
      previousTabIds: previous.tabIds.split('\n'),
      tabIds: autoRedrawTabIds.split('\n'),
    });
    // REL-BGSTAB-058 AC-4: after a tab switch the terminal is resized only when another screen
    // or device resized it meanwhile; otherwise the redraw does not move the screen.
    if (workspaceSwitched && settings.onWorkspaceSwitch) {
      redrawSchedulerRef.current?.redrawAfter(settings.delayMs, () => redrawTargetsFor(null));
    } else if (tabSwitched && settings.onTabSwitch) {
      // REL-BGSTAB-058 AC-9: a tab another screen switched to is redrawn by that screen.
      const shownSessionId = wmRef.current.activeWorkspaceTabs.find((tab) => tab.id === autoRedrawTabId)?.sessionId;
      if (shownSessionId && remoteTabActivations.isRemote(shownSessionId)) return;
      redrawSchedulerRef.current?.redrawAfter(settings.delayMs, () => redrawTargetsFor(null), 'if-resized-elsewhere');
    }
  }, [autoRedrawWorkspaceId, autoRedrawTabId, autoRedrawTabIds, renderedViewMode, redrawTargetsFor]);

  // FR-MDE-007 and FR-MDE-008 in one place: the open windows, the path menu
  // that creates them and the tray that lists them. Every rule it applies
  // lives in editorFileMenu and editorTrayModel, which the unit suite judges.
  // The window store, bound to the workspace whose windows it holds. A
  // workspace-less moment binds null, which the store answers with an empty
  // restore and a refused save -- so there is no placeholder id that could
  // become a storage key.
  // @req FR-MDE-009
  const windowState = useWindowState(wm.activeWorkspaceId);
  // The restore filters its stored records against these rather than `wm.tabs`,
  // which spans every workspace.
  // @req FR-MDE-009
  const activeWorkspaceTabIds = useMemo(
    () => wm.activeWorkspaceTabs.map(tab => tab.id),
    [wm.activeWorkspaceTabs],
  );

  // FR-GIT-004: the sessions' Git windows; the chips, the path menu and the tray open them.
  const gitSessionIds = useMemo(() => wm.tabs.map((tab) => tab.sessionId), [wm.tabs]);
  const gitWorkspaceOf = useCallback(
    (sessionId: string) => wm.tabs.find((tab) => tab.sessionId === sessionId)?.workspaceId ?? null,
    [wm.tabs],
  );
  const gitWindows = useGitWindows({ sessionIds: gitSessionIds, workspaceOf: gitWorkspaceOf });
  const openGitWindowForTab = useCallback((tabId: string) => {
    const tab = wm.tabs.find((candidate) => candidate.id === tabId);
    if (tab) gitWindows.open(tab.sessionId);
  }, [wm.tabs, gitWindows]);

  const editor = useEditorWindows({
    setScreen,
    activeWorkspaceId: wm.activeWorkspaceId,
    setActiveWorkspaceId: wm.setActiveWorkspaceId,
    workspaces: wm.workspaces,
    isMobile,
    tabs: wm.tabs,
    resolveTabSession,
    activeWorkspaceTabIds,
    windowState,
    onOpenFileExplorer: openTabFileExplorer,
    onOpenGitWindow: openGitWindowForTab,
  });
  // FR-ARCH-012 AC-8 / FR-ARCH-013 AC-5: a path from the terminal opens only when
  // the server says it is a file the editor can open; otherwise the reason is shown.
  const [terminalPathNotice, setTerminalPathNotice] = useState<{ path: string; reason: string } | null>(null);
  const { openDocument } = editor;
  const activeWorkspaceTabs = wm.activeWorkspaceTabs;
  const openTerminalPath = useCallback((tabId: string, target: TerminalPathTarget) => {
    const tab = activeWorkspaceTabs.find(candidate => candidate.id === tabId);
    if (!tab) return;
    void decideTerminalPathOpen(target, path => fileApi.statPath(tab.sessionId, path)).then((decision) => {
      if (decision.kind === 'open') openDocument(decision.path, tabId);
      else setTerminalPathNotice({ path: decision.path, reason: decision.reason });
    });
  }, [activeWorkspaceTabs, openDocument]);
  useEffect(() => {
    openTerminalPathRef.current = openTerminalPath;
  }, [openTerminalPath]);
  // FR-ARCH-012 AC-6: Ctrl/Cmd+click in a terminal reports its session and the path.
  useEffect(() => subscribeTerminalPathOpen((sessionId, target) => {
    const tab = activeWorkspaceTabs.find(candidate => candidate.sessionId === sessionId);
    if (tab) openTerminalPath(tab.id, target);
  }), [activeWorkspaceTabs, openTerminalPath]);

  // FR-MCP-012 AC-7: the MCP editor tools' `editor:open` broadcasts reach the editor.
  const { setEditorOpenListener } = wm;
  const { requestRemoteOpen } = editor;
  useEffect(() => {
    setEditorOpenListener(requestRemoteOpen);
    return () => setEditorOpenListener(null);
  }, [setEditorOpenListener, requestRemoteOpen]);
  // Files open in the editor, which the explorer and the editor's tree pane draw
  // bold. A new set only when a document opens or closes.
  const openEditorFileKeys = useMemo(
    () => openFileKeys(editor.documents.map((document) => document.filePath)),
    [editor.documents],
  );

  // The header tray lists explorer windows after the editor's documents, one row
  // per window, so a minimized explorer has a way back. The list is keyed on the
  // rows' text rather than on the arrays behind it, for the reason the editor's
  // trayItems gives: those arrays are rebuilt on every render, and a new list
  // each time would re-render the header on every commit.
  // @req FR-FEX-004
  const explorerTrayEntries = listFileExplorerTrayEntries(
    explorer.windows,
    workspaceId => wm.workspaces.find(ws => ws.id === workspaceId)?.name,
  );
  // FR-FEX-024 AC-7: the badge rides in the row's right-hand slot, so the label stays the model's.
  const explorerTrayKey = explorerTrayEntries
    .map(entry => `${entry.workspaceId}\u0000${entry.label}\u0000${(unseenUploads[entry.workspaceId] ?? 0) > 0 ? 1 : 0}`)
    .join('\u0001');
  const headerTrayItems = useMemo<ContextMenuItem[]>(
    () => editor.trayItems.concat(explorerTrayEntries.map(entry => ({
      label: entry.label,
      onClick: () => explorer.reviveFileExplorer(entry.workspaceId),
      ...((unseenUploads[entry.workspaceId] ?? 0) > 0 ? { shortcut: t('fileTransfer.tray.uploaded'), className: 'tray-item-badged' } : {}),
    }))),
    // `explorerTrayEntries` is rebuilt every render; `explorerTrayKey` carries
    // exactly what its rows show.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor.trayItems, explorerTrayKey, explorer.reviveFileExplorer],
  );

  const sidebarContent = (
    <WorkspaceSidebar
      workspaces={wm.workspaces}
      tabs={wm.tabs}
      activeWorkspaceId={wm.activeWorkspaceId}
      maxTabsPerWorkspace={wm.limits.maxTabsPerWorkspace}
      availableShells={availableShells}
      onSelect={handleSelectWorkspace}
      onCreate={() => wm.createWorkspace()}
      onRename={handleRenameWorkspace}
      onDelete={handleDeleteWorkspace}
      onAddTab={(wsId, shell) => wm.addTab(wsId, shell)}
      onReorder={(ids) => wm.reorderWorkspaces(ids)}
      collapsible={!isMobile}
      collapsed={sidebarCollapsed}
      foldedStyle={sidebarFoldedStyle}
      onCollapsedChange={workspaceSidebarStore.setCollapsed}
      // @req FR-UIDS-029 AC-3: a "more" button per drawer row; the desktop sidebar has none.
      rowMenuButtons={isMobile}
      // @req FR-UIDS-023 AC-1: the phone drawer is the app menu; the desktop sidebar never gets it.
      drawerMenu={isMobile ? (
        <MobileDrawerMenu
          closeDrawer={closeSidebar}
          onOpenCommandPresetManager={() => setShowCommandPresetDialog(true)}
          onOpenTerminalShortcutManager={() => setShowTerminalShortcutDialog(true)}
          onOpenAgentCommandManager={() => setShowAgentCommandDialog(true)}
          onOpenMcpControlManager={() => setShowMcpControlDialog(true)}
          // @req FR-DEC-009 AC-4
          onOpenDecisionList={openDecisionListFromFeed}
          decisionPendingCount={decisionHeader.pending}
          onOpenMemoryViewer={openMemoryViewer}
          // @req FR-SBOARD-003 AC-4
          onOpenSessionBoard={sessionBoardDisabled ? undefined : openSessionBoard}
          sessionBoardCount={sessionBoardCount}
          onOpenLoopManager={() => setShowLoopDialog(true)}
          loopEnabledCount={loopEnabledCount}
          onSessionSave={sessionSnapshot.status ? handleSessionSaveClick : undefined}
          sessionSaveDisabled={sessionSaveState.kind === 'save' && sessionSaveState.disabled}
          onSessionRestore={sessionSnapshot.status ? () => setSessionDialog('restore') : undefined}
          onOpenSettings={() => setScreen('settings')}
          onLogout={() => logout()}
        />
      ) : undefined}
    />
  );
  // @req FR-UIDS-023 AC-3
  const workspaceSwitcherItems = isMobile
    ? buildWorkspaceSwitcherItems({
      workspaces: wm.workspaces,
      activeWorkspaceId: wm.activeWorkspaceId,
      onSelect: handleSelectWorkspace,
      onCreate: () => wm.createWorkspace(),
    })
    : undefined;

  return (
    <div
      ref={appRootRef}
      className={showMobileKeyBar ? 'app app--viewport-locked' : 'app'}
    >
      <Header
        onLogout={() => logout()}
        onOpenSettings={() => setScreen('settings')}
        isSettingsActive={screen === 'settings'}
        isMobile={isMobile}
        onMenuClick={toggleSidebar}
        activeWorkspaceName={wm.activeWorkspace?.name}
        activeCwd={activeTab?.cwd}
        viewMode={viewMode}
        onToggleViewMode={wm.activeWorkspace ? handleToggleViewMode : undefined}
        onOpenCommandPresetManager={() => setShowCommandPresetDialog(true)}
        onOpenTerminalShortcutManager={() => setShowTerminalShortcutDialog(true)}
        onOpenAgentCommandManager={() => setShowAgentCommandDialog(true)}
        onOpenMcpControlManager={() => setShowMcpControlDialog(true)}
        // @req FR-DEC-009 AC-3: always offered, also with nothing pending.
        onOpenDecisionList={openDecisionListFromFeed}
        onOpenMemoryViewer={openMemoryViewer}
        onOpenLoopManager={() => setShowLoopDialog(true)}
        loopEnabledCount={loopEnabledCount}
        hasEditorWindows={hasHeaderTrayWindows(editor.openCount, explorer.windows.length)}
        editorTrayItems={headerTrayItems}
        editorTrayOpenCount={editor.openCount}
        onOpenFileExplorer={activeTab ? () => openTabFileExplorer(activeTab.id) : undefined}
        sessionSaveState={sessionSnapshot.status ? sessionSaveState : undefined}
        onSessionSave={handleSessionSaveClick}
        onSessionRestore={() => setSessionDialog('restore')}
        todoButton={<TodoButton />}
        memoryIndexIndicator={<MemoryIndexIndicator store={memorySearch} onOpen={openMemoryViewer} />}
        // @req FR-DEC-009 AC-1
        decisionButton={<DecisionHeaderButton rows={decisions.rows} onOpen={openDecisionListFromFeed} />}
        sessionBoardButton={<SessionBoardButton count={sessionBoardCount} />}
        messengerButton={<MessengerButton state={messenger.state} active={messengerOpen} onClick={() => { if (!returnMessengerToPage()) setMessengerOpen(true); }} />}
        workspaceSwitcherItems={workspaceSwitcherItems}
        // @req FR-UIDS-031 AC-2: the same redraw as the terminal menu and Ctrl+Alt+R, on the tab in front.
        onRedrawScreen={activeTab && screen === 'workspace' ? () => redrawTerminal(activeTab.id) : undefined}
      />
      {showRestoreBanner && (
        <RestoreReportBanner
          report={restoreReport}
          source={sessionSnapshot.status?.reportSource ?? null}
          onOpen={() => setSessionDialog('report')}
          onDismiss={dismissRestoreBanner}
        />
      )}
      <div className="main">
        {/* Desktop sidebar */}
        {!isMobile && (
          <aside className="sidebar" style={{ width: sidebarCollapsed ? workspaceSidebarFoldedWidth(sidebarFoldedStyle) : WORKSPACE_SIDEBAR_WIDTH, flexShrink: 0 }}>
            {sidebarContent}
          </aside>
        )}
        {/* @req FR-UIDS-034 AC-3: the left side panel area, between the workspace sidebar and the terminal area. */}
        <SideDockArea side="left" />

        {/* Mobile drawer */}
        {isMobile && (
          <MobileDrawer isOpen={sidebarOpen} onClose={closeSidebar}>
            {sidebarContent}
          </MobileDrawer>
        )}

        <main className="content">
          <div className="workspace-screen" style={{ display: screen === 'workspace' ? 'flex' : 'none', flexDirection: 'column', flex: 1 }}>
            {wm.activeWorkspace ? (
              <SessionRolesContext.Provider value={sessionRoles.snapshot}>
                {/* Tab Mode only — hide TabBar in Grid Mode */}
                {wm.activeWorkspaceTabs.length > 0 && (viewMode === 'tab' || isMobile) && <WorkspaceTabBar
                  tabs={wm.activeWorkspaceTabs}
                  activeTabId={wm.activeWorkspace.activeTabId}
                  maxTabs={wm.limits.maxTabsPerWorkspace}
                  onSelectTab={handleSelectTab}
                  onCloseTab={handleCloseTab}
                  onRenameTab={handleRenameTab}
                  onAddTab={handleTabBarAddTab}
                  onReorderTabs={handleReorderTabs}
                  availableShells={availableShells}
                  sessionRooms={messenger.state?.sessionRooms}
                  onRequestMoveTab={handleRequestWorkspaceMove}
                  onMoveTabToWorkspace={handleDropTabOnWorkspace}
                  canDropOnWorkspace={canDropTabOnWorkspace}
                  compact={isMobile}
                  // @req FR-DEC-009 AC-5
                  decisionSessionKeys={decisionSessionKeys}
                  sessionMetaItemsFor={sessionMetaMenu.itemsFor}
                />}

                <SessionRoomsContext.Provider value={messenger.state?.sessionRooms}>
                <SessionComposerHostContext.Provider value={composerHost}>
                <TerminalRuntimeProvider>
                  <TerminalWorkspaceStage
                    tabs={runtimeResidency.residentTabs}
                    terminalRefsMap={terminalRefsMap}
                    onStatusChange={handleTerminalStatusChange}
                    onCwdChange={handleCwdChange}
                    onAuthError={handleAuthError}
                    onFitAll={handleFitAllTerminals}
                    onRedrawRequest={redrawTerminal}
                    onComposerRequest={handleComposerRequest}
                    terminalShortcutState={terminalShortcuts.state}
                  >
                    {(handleLayoutChange: () => void) => wm.activeWorkspaceTabs.length > 0 ? (
                      <>
                  {viewMode === 'grid' && !isMobile ? (
                    <MosaicContainer
                      // REL-BGSTAB-040: one instance per workspace. Kept across a grid-to-grid
                      // switch, its first render held the previous workspace's tree with the new
                      // tabs, and the stale-leaf safeguard rebuilt the new layout from the old mode.
                      key={wm.activeWorkspaceId ?? 'none'}
                      tabs={wm.activeWorkspaceTabs}
                      activeTabId={wm.activeWorkspace?.activeTabId ?? null}
                      workspaceId={wm.activeWorkspaceId!}
                      onAddTab={handleAddTab}
                      onCloseTab={handleCloseTabDirect}
                      onRestartTab={handleRestartTab}
                      onSelectTab={handleSelectTab}
                      onRenameTab={handleRenameTab}
                      renderTerminal={renderTerminal}
                      availableShells={availableShells}
                      hasTerminalSelection={hasTerminalSelection}
                      onRedrawTerminal={redrawTerminal}
                      onSelectTerminalText={openTerminalText}
                      isTerminalMouseTracking={isTerminalMouseTracking}
                      copyTerminalSelection={copyTerminalSelection}
                      pasteTerminalClipboard={pasteTerminalClipboard}
                      pasteTerminalText={pasteTerminalText}
                      focusTerminal={focusTerminal}
                      onLayoutChange={handleLayoutChange}
                      onRequestMoveTab={handleRequestWorkspaceMove}
                      onPathContextMenu={editor.openPathMenu}
                      onOpenGitWindow={gitWindows.open}
                      onOpenFileExplorer={openTabFileExplorer}
                      getTerminalPathsAt={getTerminalPathsAt}
                      onOpenTerminalPath={openTerminalPathFromMenu}
                      roleMenuFor={sessionRoles.menuFor}
                      sessionMetaItemsFor={sessionMetaMenu.itemsFor}
                    />
                  ) : null}

                  {/* Tab Mode: render ALL tabs across all workspaces, hide inactive */}
                  {/* This keeps xterm instances alive across workspace switches (FR-004) */}
                  {(viewMode === 'tab' || isMobile) && tabModeHostTabs
                    .map(tab => {
                      const ws = wm.workspaces.find(w => w.id === tab.workspaceId);
                      const isActiveWs = tab.workspaceId === wm.activeWorkspaceId;
                      const isActiveTab = ws?.activeTabId === tab.id;
                      const isVisible = isActiveWs && isActiveTab;

                      return (
                        <div
                          key={`ws-${tab.id}-${tab.sessionId}`}
                          className={isVisible && tab.status === 'running' ? 'terminal-running' : ''}
                          style={{
                            display: isVisible ? 'flex' : 'none',
                            flexDirection: 'column',
                            width: '100%',
                            height: '100%',
                            '--tab-color': TAB_COLORS[tab.colorIndex] || TAB_COLORS[0],
                          } as React.CSSProperties}
                          onContextMenu={isVisible ? (e) => {
                            e.preventDefault();
                            openTabContextMenu(e.clientX, e.clientY, tab.id);
                          } : undefined}
                        >
                          {tab.status === 'disconnected' ? (
                            isVisible ? (
                              <div style={{ position: 'relative', width: '100%', height: '100%' }}>
                                <DisconnectedOverlay onRestart={() => handleRestartTab(tab.id)} />
                              </div>
                            ) : null
                          ) : (
                            <TerminalHostSlot
                              tabId={tab.id}
                              isVisible={isVisible}
                              clipboardContextKey={tab.id}
                              className={isVisible && tab.status === 'running' ? 'terminal-running' : ''}
                              style={{ '--tab-color': TAB_COLORS[tab.colorIndex] || TAB_COLORS[0] } as React.CSSProperties}
                              onContextMenu={(x, y) => openTabContextMenu(x, y, tab.id)}
                              onPointerDown={() => focusTerminal(tab.id)}
                            />
                          )}
                          {/* FR-CMP-001 AC-1: between the terminal and the status row. */}
                          {isVisible && <SessionComposer tab={tab} />}
                          {isVisible && (
                            <MetadataRow
                              tab={tab}
                              onRename={(name) => handleRenameTab(tab.id, name)}
                              onPathContextMenu={(x, y) => editor.openPathMenu(x, y, tab.id)}
                              onOpenGitWindow={gitWindows.open}
                              compact={isMobile}
                            />
                          )}
                        </div>
                      );
                    })
                  }

                      </>
                    ) : (
                      <EmptyState onAddTab={(shell) => handleAddTab(undefined, shell)} availableShells={availableShells} />
                    )}
                  </TerminalWorkspaceStage>
                  {/* Inside the provider because the debug view reads its host
                      registry, and outside the stage's children so no-tabs does
                      not unmount the window. */}
                  <EditorWindowLayer
                    editorWindows={editor.editorWindows}
                    screen={screen}
                    activeWorkspaceId={wm.activeWorkspaceId}
                    activeTabId={wm.activeWorkspace.activeTabId}
                    viewMode={renderedViewMode}
                    resolveTabSession={resolveTabSession}
                    createPrompt={editor.createPrompt}
                    onConfirmCreate={editor.confirmCreate}
                    onCancelCreate={editor.cancelCreate}
                    openError={editor.openError}
                    onDismissOpenError={editor.dismissOpenError}
                    promptOwner={editor.promptOwner}
                    notice={editor.notice}
                    renderWindow={(editorWindow, context) => (
                      // Not self-closing: editorWindowVisibility.test.ts reads the layer element up to its first self-closing tag.
                      <Suspense fallback={<LazyWindowFallback></LazyWindowFallback>}>
                      <EditorWindow
                        workspaceId={editorWindow.workspaceId}
                        tabs={editor.tabsOf(editorWindow.workspaceId)}
                        activeFilePath={editorWindow.activeFilePath}
                        onSelectTab={editor.selectDocument}
                        onCloseTab={editor.closeDocument}
                        onCloseTabs={editor.closeDocuments}
                        onNavigateImage={editor.navigateImage}
                        onReloadDocument={editor.reloadDocument}
                        onNotice={editor.showNotice}
                        onShowInPage={() => editor.showWindowInPage(editorWindow.workspaceId)}
                        rect={context.rect ?? EDITOR_WINDOW_WAITING_RECT}
                        onRectChange={editor.updateWindowRect}
                        boundsElement={EDITOR_WINDOW_BOUNDS_SELECTOR}
                        placeable={!isMobile}
                        hidden={context.hidden}
                        resolveTabSession={context.resolveTabSession}
                        writeFile={editor.writeFile}
                        maximized={editorWindow.placement === 'stage'}
                        onToggleMaximize={editor.toggleMaximizeWindow}
                        onMinimize={editor.minimizeWindow}
                        onDirtyChange={editor.setWindowDirty}
                        resolveTabCwd={resolveTabCwd}
                        onOpenFile={editor.openDocument}
                        openFileKeys={openEditorFileKeys}
                      />
                      </Suspense>
                    )}
                  />
                  {/* Beside the editor layer for the same reason: a workspace
                      with no tabs keeps its explorer window mounted. */}
                  {explorer.windows.map(explorerWindow => (
                    <Suspense key={explorerWindow.workspaceId} fallback={<LazyWindowFallback />}>
                    <FileExplorerWindow
                      key={explorerWindow.workspaceId}
                      workspaceId={explorerWindow.workspaceId}
                      tabs={explorerWindow.tabs}
                      activeTabId={explorerWindow.activeTabId}
                      hidden={explorerWindow.hidden}
                      placement={explorerWindow.placement}
                      actions={explorer.actions}
                      onOpenFile={editor.openDocument}
                      openFileKeys={openEditorFileKeys}
                      terminalKeyboardOpen={showMobileKeyBar}
                    />
                    </Suspense>
                  ))}
                  {/* FR-GIT-004: the active workspace's Git windows and their tray. */}
                  {/* @req FR-GIT-014 AC-2: a window out in a separate browser window stays whatever the workspace. */}
                  {shownGitWindows(gitWindows.state, wm.activeWorkspaceId, gitWindows.detached)
                    .map((w) => (
                      <Suspense key={w.sessionId} fallback={<LazyWindowFallback />}>
                      <GitWindow
                        key={w.sessionId}
                        sessionId={w.sessionId}
                        sessionName={wm.tabs.find((tab) => tab.sessionId === w.sessionId)?.name ?? w.sessionId}
                        cascade={w.cascade}
                        request={w.request}
                        keep={gitWindows.keepOf(w.sessionId)}
                        cwd={wm.tabs.find((tab) => tab.sessionId === w.sessionId)?.cwd ?? null}
                        wsl={wm.tabs.find((tab) => tab.sessionId === w.sessionId)?.shellType === 'wsl'}
                        ended={!wm.tabs.some((tab) => tab.sessionId === w.sessionId)}
                        onOpenEditor={(path) => {
                          const tab = wm.tabs.find((candidate) => candidate.sessionId === w.sessionId);
                          if (tab) editor.openDocument(path, tab.id);
                        }}
                        nameOf={(sessionId) => wm.tabs.find((tab) => tab.sessionId === sessionId)?.name ?? sessionId}
                        onMinimize={() => gitWindows.minimize(w.sessionId)}
                        onClose={() => gitWindows.close(w.sessionId)}
                        onFocus={() => gitWindows.focus(w.sessionId)}
                      />
                      </Suspense>
                    ))}
                  <GitWindowTray
                    windows={gitWindows.state.windows.filter((w) => w.workspaceId === wm.activeWorkspaceId && w.minimized)}
                    nameOf={(sessionId) => wm.tabs.find((tab) => tab.sessionId === sessionId)?.name ?? sessionId}
                    onRestore={(sessionId) => gitWindows.restore(sessionId)}
                  />
                </TerminalRuntimeProvider>
                </SessionComposerHostContext.Provider>
                </SessionRoomsContext.Provider>
              </SessionRolesContext.Provider>
            ) : (
              <EmptyState onAddTab={(shell) => handleAddTab(undefined, shell)} availableShells={availableShells} />
            )}
            {/* FR-MEM-025 AC-18: over the bottom bar, above the phone's key bar. */}
            <SessionRoleNotice notice={sessionRoles.notice} announcement={sessionRoles.announcement} />
            {showMobileKeyBar && (
              <MobileKeyBar
                onSendKey={specialKeyboard.sendKey}
                onToggleKeyboard={specialKeyboard.toggle}
                keyboardOpen={specialKeyboardOpen}
                onRestoreFocus={specialKeyboard.restoreFocus}
              />
            )}
            {/* Right under the bar in the same flex column: the terminal area
                shrinks by the panel height instead of being covered (FR-MKB-008 AC-5). */}
            {showMobileKeyBar && specialKeyboardOpen && (
              <MobileSpecialKeyboard height={specialKeyboardHeight} onSendKey={specialKeyboard.sendKey} />
            )}
            {/* FR-MKB-013 AC-6: keys without raising the keyboard; its button raises it. */}
            {showDockedKeyBar && (
              <MobileKeyBar
                docked
                onSendKey={specialKeyboard.sendKeyWithoutFocus}
                onToggleKeyboard={specialKeyboard.restoreFocus}
                keyboardOpen={false}
              />
            )}
          </div>

          {/* @req PERF-BGSTAB-034 AC-1: mounted from the first visit on, so its draft survives leaving it as before. */}
          {settingsVisited && (
            <Suspense fallback={<LazyWindowFallback />}>
          <SettingsPage
            visible={screen === 'settings'}
            isMobile={isMobile}
            onBack={() => setScreen('workspace')}
            memorySearch={memorySearch}
            onOpenMemoryViewer={openMemoryViewer}
            memoryClient={memoryViewerApi}
            workspaces={wm.workspaces}
          />
            </Suspense>
          )}
        </main>
        {/* @req FR-UIDS-034 AC-1 AC-3: the right side panel area; the to-do panel and the docked decisions draw into it. */}
        <SideDockArea side="right" />
        <TodoPanel isMobile={isMobile} />
        <SessionRolesContext.Provider value={sessionRoles.snapshot}>
          <SessionBoardPanel
            board={sessionBoard}
            count={sessionBoardCount}
            tabs={wm.tabs}
            workspaces={wm.workspaces}
            isMobile={isMobile}
            onGoToTerminal={goToDecisionTerminal}
            onOpenDecision={(id) => {
              // @req FR-SBOARD-003 AC-2: docked, the request opens where the docked list opens one, as its notice does.
              if (decisionDocked) decisionDockStore.setTabsPlace(null);
              openDecision(id);
            }}
          />
        </SessionRolesContext.Provider>
      </div>

      {/* Below .main so it takes a row only while a file job runs (design 4.1). */}
      {/* Hidden while the mobile key bar is up, so nothing sits between the bar
          and the system keyboard (FR-MKB-007 AC-2). */}
      {!showMobileKeyBar && <FileJobStatusBar onRevive={reviveFileExplorerForJob} />}

      {/* Tab mode context menu */}
      {tabContextMenu.isOpen && tabContextMenu.position && (
        <ContextMenu
          position={tabContextMenu.position}
          items={tabContextMenuItems}
          onClose={closeTabContextMenu}
          restoreFocusElement={tabContextMenuRestoreFocusElementRef.current}
        />
      )}

      {terminalPathNotice && (
        <MessageBox
          dialogId="terminal-path-open-notice"
          title={t('terminalPath.openFailedTitle')}
          message={`${terminalPathNotice.path}\n${terminalPathNotice.reason}`}
          okLabel={t('common.confirm')}
          onOk={() => setTerminalPathNotice(null)}
          onCancel={() => setTerminalPathNotice(null)}
        />
      )}

      <SessionMetaMenuDialogs menu={sessionMetaMenu} tabs={wm.tabs} />

      {editor.pathMenu && editor.pathMenuItems.length > 0 && (
        <ContextMenu
          position={{ x: editor.pathMenu.x, y: editor.pathMenu.y }}
          items={editor.pathMenuItems}
          onClose={editor.closePathMenu}
        />
      )}

      {pendingWorkspaceMove && (
        <WorkspaceMoveDialog
          open={true}
          workspaces={wm.workspaces}
          tabs={wm.tabs}
          sourceWorkspaceId={pendingWorkspaceMove.sourceWorkspaceId}
          maxTabsPerWorkspace={wm.limits.maxTabsPerWorkspace}
          moving={workspaceMoveBusy}
          error={workspaceMoveError}
          onMove={handleMoveTabToWorkspace}
          onMoveToNewWorkspace={handleMoveTabToNewWorkspace}
          onClose={() => {
            if (!workspaceMoveBusy) {
              setPendingWorkspaceMove(null);
              setWorkspaceMoveError(null);
            }
          }}
        />
      )}

      {showCommandPresetDialog && (
        <Suspense fallback={<LazyWindowFallback />}>
        <CommandPresetDialog
          open={showCommandPresetDialog}
          activeTabId={activeTab?.id ?? null}
          activeShellType={activeTab?.shellType ?? null}
          onClose={() => setShowCommandPresetDialog(false)}
          onSendTerminalInput={sendTerminalInput}
          onPasteTerminalInput={pasteTerminalText}
        />
        </Suspense>
      )}

      {showTerminalShortcutDialog && (
        <TerminalShortcutDialog
          open={showTerminalShortcutDialog}
          activeTabId={activeTab?.id ?? null}
          activeWorkspaceId={wm.activeWorkspaceId}
          activeSessionId={activeTab?.sessionId ?? null}
          onClose={() => setShowTerminalShortcutDialog(false)}
          onSendTerminalInput={sendTerminalInput}
        />
      )}

      {showAgentCommandDialog && <AgentAliasDialog onClose={() => setShowAgentCommandDialog(false)} />}
      {terminalTextDialog !== null && <TerminalTextDialog text={terminalTextDialog} onClose={() => setTerminalTextDialog(null)} />}

      {/* @req FR-DEC-009 AC-7 */}
      <DecisionNotice
        notice={shownDecisionNotice}
        onOpen={(id) => {
          setDecisionNotice(null);
          // @req FR-DEC-021 AC-6: docked, the request opens where the docked list opens one.
          if (decisionDocked) decisionDockStore.setTabsPlace(null);
          openDecision(id);
        }}
        onLater={() => setDecisionNotice(null)}
      />
      {decisionDesk.listWindow && (
        <Suspense fallback={<LazyWindowFallback />}>
        <DecisionListWindow surface={decisionSurfaceFor({ touch: isTouchInput, page: false })} rows={decisions.rows} workspaceId={wm.activeWorkspaceId} client={decisionListApi} onClose={closeDecisionList} batch={decisionListBatch} />
        </Suspense>
      )}
      {decisionAddress.id !== null && (
        <Suspense fallback={<LazyWindowFallback />}>
        <DecisionWindow key={'page-' + decisionAddress.id} id={decisionAddress.id} surface={decisionSurfaceFor({ touch: isTouchInput, page: true })} client={decisionApi} onClose={decisionAddress.close} onGoToTerminal={goToDecisionTerminal} batchOthers={decisionBatchOthers(decisions.rows, decisionAddress.id)} />
        </Suspense>
      )}
      {/* FR-DEC-010: full-screen phone surfaces share one z-index, so a request opened from the list or the page comes last. */}
      {/* FR-DEC-020 AC-1: on the desktop window surface every open request is a tab of one decision window. */}
      {decisionSurfaceFor({ touch: isTouchInput, page: false }) === 'window'
        ? (decisionDesk.dock || decisionDesk.tabsWindow) && (
          <Suspense fallback={<LazyWindowFallback />}>
          <DecisionTabsWindow rows={decisions.rows} client={decisionApi} onGoToTerminal={goToDecisionTerminal} batchOthers={(id) => decisionBatchOthers(decisions.rows, id)} list={{ workspaceId: wm.activeWorkspaceId, client: decisionListApi, batch: decisionListBatch }} />
          </Suspense>
        )
        : openDecisions.map((id) => (
          <Suspense key={id} fallback={<LazyWindowFallback />}>
          <DecisionWindow key={id} id={id} surface={decisionSurfaceFor({ touch: isTouchInput, page: false })} client={decisionApi} onClose={() => closeDecision(id)} onGoToTerminal={goToDecisionTerminal} batchOthers={decisionBatchOthers(decisions.rows, id)} />
          </Suspense>
        ))}

      {memoryViewerOpen && (
        <Suspense fallback={<LazyWindowFallback />}>
        <MemoryViewerWindow surface={isTouchInput ? 'mobile' : 'window'} client={memoryViewerApi} onClose={() => setMemoryViewerOpen(false)} workspaces={wm.workspaces} tabs={wm.tabs} activeWorkspaceId={wm.activeWorkspaceId} memorySearch={memorySearch} roles={sessionRoles.snapshot} />
        </Suspense>
      )}

      {messengerMounted && (
        <Suspense fallback={messengerOpen ? <LazyWindowFallback /> : null}>
      <MessengerLayer
        open={messengerOpen}
        onOpen={() => setMessengerOpen(true)}
        onClose={() => setMessengerOpen(false)}
        messenger={messenger}
        workspaces={wm.workspaces}
        isMobile={isMobile}
      />
        </Suspense>
      )}

      {showLoopDialog && (
        <Suspense fallback={<LazyWindowFallback />}>
        <LoopDialog onClose={() => setShowLoopDialog(false)} defaultCwd={activeTab?.cwd} onEnabledCountChange={setLoopEnabledCount} onOpenTab={handleOpenLoopTab} />
        </Suspense>
      )}

      {showMcpControlDialog && (
        <Suspense fallback={<LazyWindowFallback />}>
        <McpControlDialog
          open={showMcpControlDialog}
          onClose={() => setShowMcpControlDialog(false)}
        />
        </Suspense>
      )}

      {(sessionDialog === 'save' || sessionDialog === 'restore') && (
        <SessionSaveDialog
          // A fresh window per entry point: the tab it opens on is read once.
          key={sessionDialog}
          initialTab={sessionDialog}
          loadPreview={sessionSnapshot.preview}
          onClose={() => setSessionDialog(null)}
          onSave={sessionSnapshot.saveAll}
          restore={{
            listSnapshots: sessionSnapshot.listSnapshots,
            getSnapshot: sessionSnapshot.getSnapshot,
            deleteSnapshot: sessionSnapshot.deleteSnapshot,
            restoreFrom: (id, items, savedAt) => sessionSnapshot.restoreFrom(id, items, wm.activeWorkspaceId ?? null, savedAt),
            restoreResults: sessionSnapshot.restoreResults,
            autoSave: sessionSnapshot.status?.autoSave,
            onOpenLastReport: restoreReport.length > 0 ? () => setSessionDialog('report') : undefined,
          }}
        />
      )}

      {sessionDialog === 'report' && (
        <RestoreReportDialog
          report={restoreReport}
          source={sessionSnapshot.status?.reportSource ?? null}
          loadPreview={sessionSnapshot.preview}
          onRetry={sessionSnapshot.retry}
          onClose={() => setSessionDialog(null)}
        />
      )}

      {/* Confirm close tab */}
      {pendingCloseTabId && (
        <ConfirmModal
          title={t('common.closeSession')}
          message={t('app.closeSession.message')}
          confirmLabel={t('common.close')}
          cancelLabel={t('common.cancel')}
          destructive
          onConfirm={handleConfirmCloseTab}
          onCancel={() => setPendingCloseTabId(null)}
        />
      )}

      {/* Confirm delete workspace */}
      {workspaceDelete && (
        <ConfirmModal
          {...workspaceDeleteDialogProps(workspaceDelete)}
          destructive
          initialFocus="cancel"
          onConfirm={() => { void handleConfirmDeleteWorkspace(); }}
          onCancel={() => { if (canDismissWorkspaceDelete(workspaceDelete)) setWorkspaceDelete(null); }}
        />
      )}
    </div>
  );
}

function App() {
  return (
    <AuthGuard>
      <WebSocketProvider>
        <TerminalShortcutProvider>
          <AppContent />
        </TerminalShortcutProvider>
      </WebSocketProvider>
    </AuthGuard>
  );
}

export default App;
