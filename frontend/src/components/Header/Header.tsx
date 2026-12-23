/**
 * Header Component
 * Phase 7: Frontend Security - Logout button added
 * Phase 1-Step3: Mobile responsive - Hamburger menu added
 */

import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon, IconButton } from '../common';
import { ContextMenu } from '../ContextMenu';
import { ConfirmModal } from '../Modal';
import type { ContextMenuItem } from '../ContextMenu/ContextMenu';
import { truncatePathLeft } from '../../utils/pathUtils';
import { SessionSaveButton, type SaveButtonState } from '../SessionSave';
import { buildSessionMenuItems } from '../SessionSave/sessionMenuModel';
import './Header.css';
import { t, tn } from '../../i18n/i18n.ts';

interface HeaderProps {
  onLogout?: () => void;
  onOpenSettings?: () => void;
  isSettingsActive?: boolean;
  isMobile?: boolean;
  onMenuClick?: () => void;
  activeWorkspaceName?: string | null;
  activeCwd?: string | null;
  viewMode?: 'tab' | 'grid';
  onToggleViewMode?: () => void;
  onOpenCommandPresetManager?: () => void;
  onOpenTerminalShortcutManager?: () => void;
  onOpenAgentCommandManager?: () => void;
  onOpenMcpControlManager?: () => void;
  /** Tools › Loop. @req FR-LOOP-006 AC-1 */
  onOpenLoopManager?: () => void;
  /** How many loops are on; shown beside the Loop entry. @req FR-LOOP-006 AC-1 */
  loopEnabledCount?: number;
  /** The current workspace holds at least one editor window. @req FR-MDE-008 */
  hasEditorWindows?: boolean;
  /** One entry per editor window of the current workspace. @req FR-MDE-008 */
  editorTrayItems?: ContextMenuItem[];
  /**
   * How many of those windows are minimized.
   *
   * Drawn on the icon as a badge. A minimized window leaves no other trace on
   * screen, so without the count the tray says only "something is folded away"
   * and the user has to open the list to learn how much.
   * @req FR-MDE-008
   */
  /** How many documents are open, across every workspace. */
  editorTrayOpenCount?: number;
  /**
   * Opens the file explorer for the active tab, or raises it when it is
   * already open. Absent when there is no active tab, and then the button is
   * not drawn.
   * @req FR-FEX-010
   */
  onOpenFileExplorer?: () => void;
  /**
   * The session save button's face: save, saved, or resume. Absent until the
   * first status read, and then the button is not drawn.
   * @req FR-AITUI-009
   */
  sessionSaveState?: SaveButtonState;
  onSessionSave?: () => void;
  /**
   * Opens the session save window on its restore tab. Drawn whenever there is a status to show,
   * even when the save button is disabled for want of an AI session -- right after a reboot.
   * @req FR-AITUI-018
   */
  onSessionRestore?: () => void;
  /** The messenger button, drawn beside the editor tray. @req FR-MSG-013 */
  messengerButton?: ReactNode;
  /** The to-do panel button, beside the messenger. @req FR-TODO-002 */
  todoButton?: ReactNode;
  /** The decision requests button, beside the messenger; left out in the mobile layout. @req FR-DEC-009 AC-1 AC-2 */
  decisionButton?: ReactNode;
  /** The session board button, beside the messenger; left out in the mobile layout. @req FR-SBOARD-003 AC-4 */
  sessionBoardButton?: ReactNode;
  /** Tools › Agent memory. @req FR-MEM-030 AC-1 */
  onOpenMemoryViewer?: () => void;
  /** Tools › Decision requests. @req FR-DEC-009 AC-3 */
  onOpenDecisionList?: () => void;
  /** The memory index indicator, first in the right-hand group; left out in the mobile layout. @req FR-MEM-022 AC-7 */
  memoryIndexIndicator?: ReactNode;
  /** Phone only: the workspace name opens this list as a sheet. @req FR-UIDS-023 AC-3 */
  workspaceSwitcherItems?: ContextMenuItem[];
  /**
   * Phone only: redraws the terminal in front. Absent when no terminal is showing, and then the
   * button is not drawn.
   * @req FR-UIDS-031 AC-1 AC-2
   */
  onRedrawScreen?: () => void;
}

function truncateText(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  if (maxLen <= 3) return value.slice(0, maxLen);
  return `${value.slice(0, maxLen - 3)}...`;
}

/**
 * The phone's redraw button. It counts its own presses, so a button drawn again -- after the
 * settings screen, a workspace with no tab, or a turn to the desktop layout -- starts still; each
 * press mounts a fresh glyph, so the turn starts again.
 * A plain button rather than IconButton, because of that remount.
 * @req FR-UIDS-031 AC-1 AC-2 AC-3
 */
function RedrawScreenButton({ onRedraw }: { onRedraw: () => void }) {
  const [presses, setPresses] = useState(0);
  return (
    <button
      type="button"
      className="icon-button icon-button-md header-action-button header-redraw-button"
      aria-label={t('header.redrawScreen')}
      title={t('header.redrawScreen')}
      onClick={() => {
        setPresses((count) => count + 1);
        onRedraw();
      }}
    >
      <Icon key={presses} name="refresh" size={18} className={presses > 0 ? 'is-spinning' : undefined} />
    </button>
  );
}

export function Header({
  onLogout,
  onOpenSettings,
  isSettingsActive,
  isMobile,
  onMenuClick,
  activeWorkspaceName,
  activeCwd,
  viewMode,
  onToggleViewMode,
  onOpenCommandPresetManager,
  onOpenTerminalShortcutManager,
  onOpenAgentCommandManager,
  onOpenMcpControlManager,
  onOpenLoopManager,
  loopEnabledCount = 0,
  hasEditorWindows,
  editorTrayItems,
  editorTrayOpenCount = 0,
  onOpenFileExplorer,
  sessionSaveState,
  onSessionSave,
  onSessionRestore,
  messengerButton,
  todoButton,
  decisionButton,
  sessionBoardButton,
  onOpenDecisionList,
  onOpenMemoryViewer,
  memoryIndexIndicator,
  workspaceSwitcherItems,
  onRedrawScreen,
}: HeaderProps) {
  const [toolsMenuPosition, setToolsMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const [sessionMenuPosition, setSessionMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [editorTrayPosition, setEditorTrayPosition] = useState<{ x: number; y: number } | null>(null);
  const [workspaceSwitcherPosition, setWorkspaceSwitcherPosition] = useState<{ x: number; y: number } | null>(null);
  const canSwitchWorkspace = isMobile && (workspaceSwitcherItems?.length ?? 0) > 0;
  const displayWorkspaceName = activeWorkspaceName
    ? truncateText(activeWorkspaceName, isMobile ? 22 : 38)
    : null;
  const displayCwd = activeCwd
    ? truncatePathLeft(activeCwd, isMobile ? 24 : 48)
    : null;
  const toolsMenuItems = useMemo((): ContextMenuItem[] => [
    ...(onOpenCommandPresetManager ? [{
      label: t('header.tools.commandPresets'),
      onClick: () => onOpenCommandPresetManager?.(),
    }] : []),
    ...(onOpenTerminalShortcutManager ? [{
      label: t('header.tools.terminalKeyboard'),
      onClick: () => onOpenTerminalShortcutManager?.(),
    }] : []),
    ...(onOpenAgentCommandManager ? [{
      label: t('header.tools.agentCommands'),
      onClick: () => onOpenAgentCommandManager?.(),
    }] : []),
    ...(onOpenMcpControlManager ? [{
      label: t('header.tools.mcp'),
      onClick: () => onOpenMcpControlManager?.(),
    }] : []),
    // @req FR-DEC-009 AC-3
    ...(onOpenDecisionList ? [{
      label: t('header.tools.decisions'),
      onClick: () => onOpenDecisionList?.(),
    }] : []),
    // @req FR-MEM-030 AC-1
    ...(onOpenMemoryViewer ? [{
      label: t('memoryViewer.title'),
      onClick: () => onOpenMemoryViewer?.(),
    }] : []),
    // FR-LOOP-006 AC-1: below a separator, with the number of loops that are on.
    ...(onOpenLoopManager ? [{ separator: true as const }, {
      label: t('header.tools.loop'),
      shortcut: loopEnabledCount > 0 ? tn('header.tools.loop.enabledCount', loopEnabledCount) : undefined,
      onClick: () => onOpenLoopManager?.(),
    }] : []),
  ], [onOpenCommandPresetManager, onOpenMcpControlManager, onOpenAgentCommandManager, onOpenTerminalShortcutManager, onOpenDecisionList, onOpenMemoryViewer, onOpenLoopManager, loopEnabledCount]);

  return (
    <header className="header">
      <div className="header-left">
        {isMobile && (
          <IconButton
            icon="menu"
            label={t('header.menu.open')}
            iconSize={20}
            className="icon-button-md hamburger-button"
            onClick={onMenuClick}
          />
        )}
        <img src="/logo.svg" alt="BuilderGate" className="header-logo" width="28" height="28" />
        <span className="header-title">BuilderGate</span>
      </div>

      {(displayWorkspaceName || displayCwd) && (
        <div className="header-center">
          {displayWorkspaceName && canSwitchWorkspace && (
            // @req FR-UIDS-023 AC-3: on a phone the name is the workspace switcher.
            <button
              type="button"
              className="header-center-title header-workspace-switcher"
              aria-haspopup="menu"
              aria-expanded={workspaceSwitcherPosition !== null}
              aria-label={`${t('header.workspaceSwitcher.open')}: ${activeWorkspaceName ?? ''}`}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setWorkspaceSwitcherPosition({ x: rect.left, y: rect.bottom + 4 });
              }}
            >
              <span className="header-workspace-switcher-name">{displayWorkspaceName}</span>
              <Icon name="chevron-down" size={14} className="header-workspace-switcher-chevron" />
            </button>
          )}
          {displayWorkspaceName && !canSwitchWorkspace && (
            <span className="header-center-title" title={activeWorkspaceName ?? undefined}>
              {displayWorkspaceName}
            </span>
          )}
          {displayCwd && (
            <span className="header-center-subtitle" title={activeCwd ?? undefined}>
              {displayCwd}
            </span>
          )}
        </div>
      )}

      {(onOpenSettings || onLogout || onSessionSave || onSessionRestore || onOpenCommandPresetManager || onOpenTerminalShortcutManager || onOpenAgentCommandManager || onOpenMcpControlManager) && (
        // Every button here is a design-system icon button (FR-UIDS-001):
        // `icon-button-md` gives the face, and `header-action-button` stays
        // because selectors outside this file find the header's buttons by it.
        <div className="header-right">
          {/* @req FR-UIDS-031 AC-1 AC-2: first in the group, beside the workspace name. */}
          {isMobile && onRedrawScreen && <RedrawScreenButton onRedraw={onRedrawScreen} />}
          {/* FR-UIDS-011: a phone header has no room for it. */}
          {!isMobile && memoryIndexIndicator}
          {onOpenFileExplorer && (
            // Open or raise only. A toggle would make a second press close a
            // window the user may have just lost behind another one.
            <IconButton
              icon="folder"
              label={t('header.fileExplorer')}
              iconSize={18}
              className="icon-button-md header-action-button"
              onClick={onOpenFileExplorer}
            />
          )}
          {hasEditorWindows && (
            // A plain button rather than IconButton: the badge is a second
            // child, and IconButton's face is the glyph alone.
            <button
              type="button"
              className="icon-button icon-button-md header-action-button header-editor-tray-button"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setEditorTrayPosition({ x: rect.left, y: rect.bottom + 4 });
              }}
              aria-haspopup="menu"
              aria-expanded={editorTrayPosition !== null}
              // The name stays put whatever the badge says. Folding the count
              // into it would make the button a different element to anything
              // selecting it by name, and the count is already announced by the
              // badge below.
              aria-label={t('header.editorWindows')}
              title={t('header.editorWindows')}
            >
              <Icon name="document" size={18} className="header-editor-tray-icon" />
              {editorTrayOpenCount > 0 && (
                <span
                  className="ui-badge ui-badge-accent header-editor-tray-badge"
                  role="status"
                  aria-label={tn('header.editorWindows.openCount', editorTrayOpenCount)}
                >
                  {editorTrayOpenCount}
                </span>
              )}
            </button>
          )}
          {todoButton}
          {messengerButton}
          {/* @req FR-DEC-009 AC-1 AC-2: a phone header has no room for it; the drawer carries it. */}
          {!isMobile && decisionButton}
          {/* @req FR-SBOARD-003 AC-4 */}
          {!isMobile && sessionBoardButton}
          {onToggleViewMode && !isMobile && (
            // The drawing and the name say where the press goes, not where the
            // view is now.
            <IconButton
              icon={viewMode === 'tab' ? 'grid' : 'tabs'}
              label={viewMode === 'tab' ? t('header.view.toGrid') : t('header.view.toTab')}
              iconSize={18}
              className="icon-button-md header-action-button header-view-toggle-button"
              onClick={onToggleViewMode}
            />
          )}
          {/* @req FR-UIDS-023 AC-2: on a phone, save/restore, settings and logout live in the drawer. */}
          {!isMobile && sessionSaveState && (onSessionSave || onSessionRestore) && (
            // Between the view toggle and the tools: it acts on every AI tab,
            // not on the tab in front (FR-AITUI-009 AC-1).
            // @req FR-UIDS-022 AC-1 AC-2: one button for save and restore.
            <SessionSaveButton
              state={sessionSaveState}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setSessionMenuPosition({ x: rect.left, y: rect.bottom + 4 });
              }}
            />
          )}
          {(onOpenCommandPresetManager || onOpenTerminalShortcutManager || onOpenAgentCommandManager || onOpenMcpControlManager || onOpenMemoryViewer) && !isMobile && (
            <IconButton
              icon="toolbox"
              label={t('header.tools')}
              iconSize={18}
              className="icon-button-md header-action-button header-tools-button"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setToolsMenuPosition({ x: rect.left, y: rect.bottom + 4 });
              }}
              aria-haspopup="menu"
              aria-expanded={toolsMenuPosition !== null}
            />
          )}
          {!isMobile && onOpenSettings && (
            <IconButton
              icon="settings"
              label={t('header.settings')}
              iconSize={18}
              className={`icon-button-md header-action-button header-settings-button${isSettingsActive ? ' is-active' : ''}`}
              onClick={onOpenSettings}
              aria-pressed={isSettingsActive}
            />
          )}
          {!isMobile && (
            <IconButton
              icon="power"
              label={t('header.logout')}
              iconSize={18}
              className="icon-button-md header-action-button logout-button"
              onClick={() => setLogoutConfirmOpen(true)}
            />
          )}
          {logoutConfirmOpen && (
            // @req FR-UIDS-022 AC-7: a stray press on the power button no longer signs you out.
            <ConfirmModal
              title={t('header.logoutConfirm.title')}
              message={t('header.logoutConfirm.message')}
              confirmLabel={t('header.logout')}
              initialFocus="cancel"
              onConfirm={() => {
                setLogoutConfirmOpen(false);
                onLogout?.();
              }}
              onCancel={() => setLogoutConfirmOpen(false)}
            />
          )}
          {sessionMenuPosition && sessionSaveState && (
            <ContextMenu
              position={sessionMenuPosition}
              // @req FR-UIDS-023 AC-5
              title={t('sessionSave.menu.title')}
              items={buildSessionMenuItems({
                saveDisabled: !onSessionSave || (sessionSaveState.kind === 'save' && sessionSaveState.disabled),
                onSave: () => onSessionSave?.(),
                onRestore: () => onSessionRestore?.(),
              })}
              onClose={() => setSessionMenuPosition(null)}
            />
          )}
          {toolsMenuPosition && (
            <ContextMenu
              position={toolsMenuPosition}
              items={toolsMenuItems}
              onClose={() => setToolsMenuPosition(null)}
            />
          )}
          {workspaceSwitcherPosition && canSwitchWorkspace && (
            <ContextMenu
              position={workspaceSwitcherPosition}
              title={t('header.workspaceSwitcher.title')}
              items={workspaceSwitcherItems ?? []}
              onClose={() => setWorkspaceSwitcherPosition(null)}
            />
          )}
          {editorTrayPosition && (editorTrayItems?.length ?? 0) > 0 && (
            <ContextMenu
              position={editorTrayPosition}
              items={editorTrayItems ?? []}
              onClose={() => setEditorTrayPosition(null)}
            />
          )}
        </div>
      )}
    </header>
  );
}
