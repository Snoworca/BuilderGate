import { useState, useRef, useEffect, useCallback } from 'react';
import { useDoubleTap } from '../../hooks/useDoubleTap';
import { useDragReorder } from '../../hooks/useDragReorder';
import { useContextMenu } from '../../hooks/useContextMenu';
import { useLongPress } from '../../hooks/useLongPress';
import { useTouchHoldMenu } from '../../hooks/useTouchHoldMenu';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu/ContextMenu';
import { Icon, IconButton } from '../common';
import { TAB_COLORS } from '../../types/workspace';
import { workspaceTabClassName } from './workspaceTabClass';
import type { WorkspaceTabRuntime } from '../../types/workspace';
import { getRecoveryIconLabel } from '../../types/recoveryOption';
import type { ShellInfo } from '../../types';
import './WorkspaceTabBar.css';
import { t, tn } from '../../i18n/i18n.ts';
import { roomDotLabelInput } from '../Messenger/messengerWindowModel.ts';
import { TabAwaitingInputBadge } from './AwaitingInputBadge.tsx';
import { findWorkspaceDropId, resolveTabBarDropPoint } from './workspaceMoveTargets.ts';
import { tabDragStore } from './tabDragStore.ts';
import { useSessionRole } from '../SessionRoles/sessionRolesContext.ts';
import { SessionRoleIcon } from '../SessionRoles/SessionRoleIcon.tsx';
import { useSessionMeta } from '../SessionMeta/sessionMetaStore.ts';
import { PROGRESS_LOOK } from '../SessionMeta/sessionProgress.ts';
import { isHandProgress } from '../SessionBoard/sessionBoardModel.ts';
import { mobileTabLabel, revealScrollLeft } from './terminalListModel.ts';
import { useMobileTabLabelMode } from './mobileTabLabelStore.ts';
import { TerminalListSheet } from './TerminalListSheet.tsx';

interface Props {
  tabs: WorkspaceTabRuntime[];
  activeTabId: string | null;
  maxTabs: number;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onRenameTab: (tabId: string, name: string) => void;
  onAddTab: (shell?: string) => void;
  onReorderTabs: (tabIds: string[]) => void;
  availableShells?: ShellInfo[];
  /** FR-MSG-013 AC-3: room names per session key, for the purple dot. */
  sessionRooms?: Record<string, string[]>;
  /** FR-ARCH-019 AC-2: opens the move dialog for a tab, from the tab's own menu. */
  onRequestMoveTab?: (tabId: string) => void;
  /** FR-ARCH-019 AC-1: a tab dragged onto a sidebar workspace moves there. */
  onMoveTabToWorkspace?: (tabId: string, workspaceId: string) => void;
  /** FR-ARCH-019 AC-1: whether a workspace takes the dragged tab (not its own, not full). */
  canDropOnWorkspace?: (workspaceId: string) => boolean;
  /** FR-UIDS-024: the phone layout — short tab names and the terminal list button. */
  compact?: boolean;
  /** FR-DEC-009 AC-5: session keys with a pending decision request. */
  decisionSessionKeys?: ReadonlySet<string>;
  /** FR-SBOARD-015 AC-1: the duty and progress entries of a tab's session. */
  sessionMetaItemsFor?: (tab: WorkspaceTabRuntime) => ContextMenuItem[];
}

/** How far above and below the tab bar releasing still reorders, so a drag need not be exact. */
const TAB_BAR_REORDER_SLACK_PX = 40;

/** FR-UIDS-024 AC-2: room left beside the active tab when the strip scrolls to it. */
const ACTIVE_TAB_REVEAL_MARGIN_PX = 12;

/** Where a tab lies in the strip, as revealScrollLeft takes it, or null when it is not there. */
function placeOfTab(bar: HTMLElement, tabId: string | null) {
  const tabEl = Array.from(bar.querySelectorAll<HTMLElement>('[data-tab-id]')).find(el => el.dataset.tabId === tabId);
  if (!tabEl) return null;
  const tabRect = tabEl.getBoundingClientRect();
  return {
    scrollLeft: bar.scrollLeft,
    // The phone's list button covers the strip's end.
    viewportWidth: bar.clientWidth - (bar.querySelector<HTMLElement>('.workspace-tabbar-list')?.offsetWidth ?? 0),
    itemLeft: tabRect.left - bar.getBoundingClientRect().left + bar.scrollLeft,
    itemWidth: tabRect.width,
  };
}

function getSafeRecoveryIconLabel(recoveryIcon: WorkspaceTabRuntime['recoveryIcon']): string | null {
  if (recoveryIcon?.type === 'builtin') {
    return getRecoveryIconLabel(recoveryIcon);
  }
  if (recoveryIcon?.type === 'text' && typeof recoveryIcon.value === 'string') {
    return getRecoveryIconLabel(recoveryIcon);
  }
  // Unsupported persisted icons are omitted.
  return null;
}

/** FR-MEM-028 AC-1 AC-8: the role icon before a tab's name; keyed by role so a change plays the entry again. */
function TabRoleIcon({ sessionKey }: { sessionKey: string | undefined }) {
  const role = useSessionRole(sessionKey);
  return role === null ? null : <SessionRoleIcon key={role} role={role} size={12} className="workspace-tab-role" />;
}

const progressMarkId = (tabId: string) => `tab-progress-${tabId}`;

// @req FR-SBOARD-014 AC-7
/** A session that is blocked or asks for a review says so after its name; the other states are on the board only. */
function TabProgressMark({ tab }: { tab: WorkspaceTabRuntime }) {
  const state = useSessionMeta().sessions.get(tab.sessionKey ?? '')?.progress?.state;
  if (!isHandProgress(state)) return null;
  const { label, tone } = PROGRESS_LOOK[state];
  return <span id={progressMarkId(tab.id)} className={`workspace-tab-progress workspace-tab-progress--${tone}`}>{t(label)}</span>;
}

export function WorkspaceTabBar({
  tabs, activeTabId,
  maxTabs,
  onSelectTab, onCloseTab, onRenameTab, onAddTab,
  onReorderTabs, availableShells, sessionRooms,
  onRequestMoveTab, onMoveTabToWorkspace, canDropOnWorkspace,
  compact = false,
  decisionSessionKeys,
  sessionMetaItemsFor,
}: Props) {
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [shellMenuOpen, setShellMenuOpen] = useState(false);
  const [shellMenuPosition, setShellMenuPosition] = useState({ x: 0, y: 0 });
  const [listOpen, setListOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const tabBarRef = useRef<HTMLDivElement>(null);
  const ctx = useContextMenu();
  // @req FR-UIDS-024 AC-6
  const tabLabelMode = useMobileTabLabelMode();

  useEffect(() => {
    if (editingTabId) inputRef.current?.focus();
  }, [editingTabId]);

  // The names as drawn: a title that arrives later changes the tab widths.
  const shownLabels = tabs.map(tab => (compact ? mobileTabLabel(tab, tabLabelMode) : tab.name)).join('\n');
  /** A swipe, sideways wheel or scrollbar press since the strip last went to the active tab. */
  const userScrollRef = useRef(false);
  /** The user left the active tab out of view to look at others, so a new title leaves the strip there. */
  const awayRef = useRef(false);
  const lastPickRef = useRef('');

  useEffect(() => {
    const bar = tabBarRef.current;
    if (!bar) return;
    const onUserScroll = () => { userScrollRef.current = true; };
    const onWheel = (event: WheelEvent) => { if (event.deltaX !== 0 || event.shiftKey) onUserScroll(); };
    // Only the scrollbar and the empty strip are the bar itself; a press on a tab is not a move.
    const onPointerDown = (event: Event) => { if (event.target === bar) onUserScroll(); };
    const onScroll = () => {
      if (!userScrollRef.current) return;
      const place = placeOfTab(bar, activeTabId);
      awayRef.current = place !== null && revealScrollLeft({ ...place, margin: 0 }) !== null;
    };
    bar.addEventListener('touchmove', onUserScroll, { passive: true });
    bar.addEventListener('wheel', onWheel, { passive: true });
    bar.addEventListener('pointerdown', onPointerDown);
    bar.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      bar.removeEventListener('touchmove', onUserScroll);
      bar.removeEventListener('wheel', onWheel);
      bar.removeEventListener('pointerdown', onPointerDown);
      bar.removeEventListener('scroll', onScroll);
    };
  }, [activeTabId]);

  const revealActiveTab = useCallback(() => {
    userScrollRef.current = false;
    awayRef.current = false;
    const bar = tabBarRef.current;
    const place = bar && placeOfTab(bar, activeTabId);
    if (!bar || !place) return;
    const next = revealScrollLeft({ ...place, margin: ACTIVE_TAB_REVEAL_MARGIN_PX });
    if (next === null) return;
    if (typeof bar.scrollTo === 'function') bar.scrollTo({ left: next, behavior: 'smooth' });
    else bar.scrollLeft = next;
  }, [activeTabId]);

  // FR-UIDS-024 AC-2: a tab added or picked ends up wholly inside the strip, not under its edge,
  // and stays so when a name changes.
  // @req FR-UIDS-024 AC-2
  useEffect(() => {
    const pick = `${activeTabId} ${tabs.length}`;
    const onlyNamesChanged = lastPickRef.current === pick;
    lastPickRef.current = pick;
    if (onlyNamesChanged) {
      const place = tabBarRef.current && placeOfTab(tabBarRef.current, activeTabId);
      if (awayRef.current || !place || revealScrollLeft({ ...place, margin: 0 }) === null) return;
    }
    revealActiveTab();
  }, [activeTabId, tabs.length, shownLabels, revealActiveTab]);

  // @req FR-UIDS-024 AC-7: picking the tab already in front changes nothing the effect above sees.
  const selectTab = (tabId: string) => {
    if (tabId === activeTabId) revealActiveTab();
    onSelectTab(tabId);
  };

  const sorted = [...tabs].sort((a, b) => a.sortOrder - b.sortOrder);

  const handleReorder = useCallback((fromIndex: number, toIndex: number) => {
    const ids = sorted.map(t => t.id);
    // Tabs closed during the drag can leave fromIndex past the end.
    if (fromIndex < 0 || fromIndex >= ids.length) return;
    const [moved] = ids.splice(fromIndex, 1);
    ids.splice(toIndex, 0, moved);
    onReorderTabs(ids);
  }, [sorted, onReorderTabs]);

  // FR-ARCH-019 AC-1: over a sidebar workspace that takes the tab, releasing moves it there;
  // over the tab bar it reorders; anywhere else it does nothing.
  const externalDrop = onMoveTabToWorkspace ? {
    resolve: (clientX: number, clientY: number) => resolveTabBarDropPoint({
      hoveredWorkspaceId: findWorkspaceDropId(document.elementFromPoint(clientX, clientY)),
      canDrop: workspaceId => canDropOnWorkspace?.(workspaceId) ?? true,
      tabBarRect: tabBarRef.current?.getBoundingClientRect(),
      x: clientX,
      y: clientY,
      slackPx: TAB_BAR_REORDER_SLACK_PX,
    }),
    onStart: (fromIndex: number) => {
      const tab = sorted[fromIndex];
      if (tab) tabDragStore.begin({ tabId: tab.id, sourceWorkspaceId: tab.workspaceId });
    },
    onHover: (workspaceId: string | null) => tabDragStore.hover(workspaceId),
    // The tab picked up, by id: tabs closed during the drag shift the indexes.
    onDrop: (_fromIndex: number, workspaceId: string) => {
      const tabId = tabDragStore.getState().tabId;
      if (tabId !== null) onMoveTabToWorkspace(tabId, workspaceId);
    },
    onEnd: () => tabDragStore.end(),
  } : undefined;

  const drag = useDragReorder({
    onReorder: handleReorder,
    isLocked: () => false,
    longPressMs: 300,
    externalDrop,
  });

  const closeList = useCallback(() => setListOpen(false), []);

  const handleRenameConfirm = (tabId: string) => {
    const trimmed = editName.trim();
    if (trimmed) onRenameTab(tabId, trimmed);
    setEditingTabId(null);
  };

  // FR-BGSTAB-031: only the per-Workspace tab limit applies; there is no total-session cap.
  const isAddDisabled = tabs.length >= maxTabs;
  const addTooltip = isAddDisabled ? tn('workspace.tabBar.tabLimit', maxTabs) : '';

  // FR-UIDS-013: a double tap on a tab opens its menu (the long press is the browser's own,
  // Android only). The second tap raises no dblclick, so it does not start a rename.
  const tabDoubleTap = useDoubleTap(({ clientX, clientY }, target) => {
    const tabId = target instanceof Element ? target.closest<HTMLElement>('[data-tab-id]')?.dataset.tabId : undefined;
    if (tabId !== undefined) ctx.open(clientX, clientY, tabId);
  });
  // @req FR-UIDS-029 AC-1 AC-2: a tab held still opens its menu (iOS raises no contextmenu); the
  // drag the reorder hook armed at 300 ms is put back. A finger that moves first drags as before.
  const tabHold = useTouchHoldMenu(({ clientX, clientY }, target) => {
    const tabId = target instanceof Element ? target.closest<HTMLElement>('[data-tab-id]')?.dataset.tabId : undefined;
    if (tabId === undefined) return;
    drag.cancel();
    ctx.open(clientX, clientY, tabId);
  });
  // @req FR-UIDS-029 AC-4: the list steps aside for the row's menu, so only one sheet is up.
  const menuTab = ctx.targetId ? sorted.find((tab) => tab.id === ctx.targetId) : undefined;
  const openMenuFromList = (tabId: string, anchor: { x: number; y: number }) => {
    setListOpen(false);
    ctx.open(anchor.x, anchor.y, tabId);
  };
  const longPress = useLongPress(
    useCallback((e: { clientX: number; clientY: number }) => {
      if (!availableShells || availableShells.length <= 1) return;
      setShellMenuPosition({ x: e.clientX, y: e.clientY });
      setShellMenuOpen(true);
    }, [availableShells]),
    500,
  );

  return (
    <div
      ref={tabBarRef}
      role="tablist"
      className={compact ? `workspace-tabbar is-compact${tabLabelMode === 'title' ? ' is-title-label' : ''}` : 'workspace-tabbar'}
    >
      {sorted.map((tab, index) => {
        const color = TAB_COLORS[tab.colorIndex] || TAB_COLORS[0];
        const isActive = tab.id === activeTabId;
        const isEditing = editingTabId === tab.id;
        const recoveryIconLabel = getSafeRecoveryIconLabel(tab.recoveryIcon);
        const roomDot = roomDotLabelInput(sessionRooms, tab.sessionKey);

        return (
          <div
            key={tab.id}
            ref={(el) => { drag.tabRefs.current[index] = el; }}
            role="tab"
            aria-selected={isActive}
            aria-controls={`terminal-${tab.sessionId}`}
            // @req FR-UIDS-024 AC-1: the short name shows; the full title stays the name.
            aria-label={compact ? tab.name : undefined}
            aria-describedby={compact ? progressMarkId(tab.id) : undefined}
            title={compact ? tab.name : undefined}
            onClick={() => selectTab(tab.id)}
            onDoubleClick={() => { setEditName(tab.name); setEditingTabId(tab.id); }}
            onContextMenu={(e) => { e.preventDefault(); ctx.open(e.clientX, e.clientY, tab.id); }}
            data-tab-id={tab.id}
            onTouchStart={(event) => { tabHold.onTouchStart(event); tabDoubleTap.onTouchStart(event); }}
            onPointerMove={tabHold.onPointerMove}
            onPointerCancel={tabHold.onPointerCancel}
            onTouchCancel={tabHold.onTouchCancel}
            // @req FR-UIDS-029 AC-1: the release after a hold is the menu's, not a tap.
            onTouchEnd={(event) => { if (!tabHold.onTouchEnd(event)) tabDoubleTap.onTouchEnd(event); }}
            {...drag.getTabHandlers(index)}
            className={workspaceTabClassName({
              isActive,
              isDragging: drag.dragIndex === index,
              isDropTarget: drag.dropTargetIndex === index,
              status: tab.status,
            })}
            // The tab's colour is the tab's own data; the stylesheet decides
            // where it shows (the top rule, the drop outline, the rename edge).
            style={{
              '--tab-color': color,
              '--tab-color-dim': `${color}55`,
            } as React.CSSProperties}
          >
            {recoveryIconLabel && (
              <span
                className="workspace-tab-recovery"
                title={tab.recoveryCommand ? t('workspace.tabBar.recoveryCommand', { command: tab.recoveryCommand }) : t('workspace.tabBar.recoveryOptions')}
              >
                {recoveryIconLabel}
              </span>
            )}
            {roomDot !== null && (
              <span
                className="workspace-tab-room-dot"
                role="img"
                aria-label={tn('messenger.tabDot', roomDot.count, { rooms: roomDot.rooms })}
                title={tn('messenger.tabDot', roomDot.count, { rooms: roomDot.rooms })}
              />
            )}
            {tab.awaitingInput && <TabAwaitingInputBadge />}
            {/* @req FR-DEC-009 AC-5 */}
            {tab.sessionKey !== undefined && decisionSessionKeys?.has(tab.sessionKey) && (
              <span className="workspace-tab-decision" role="img" aria-label={t('workspace.tabBar.decisionPending')} title={t('workspace.tabBar.decisionPending')}>!</span>
            )}
            <TabRoleIcon sessionKey={tab.sessionKey} />
            {isEditing ? (
              <input
                ref={inputRef}
                className="workspace-tab-rename"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                onBlur={() => handleRenameConfirm(tab.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleRenameConfirm(tab.id);
                  if (e.key === 'Escape') setEditingTabId(null);
                }}
                onClick={(e) => e.stopPropagation()}
                maxLength={32}
              />
            ) : (
              <span className="workspace-tab-name">
                {compact ? mobileTabLabel(tab, tabLabelMode) : tab.name}
              </span>
            )}
            <TabProgressMark tab={tab} />
            <IconButton
              icon="close"
              label={t('workspace.tabBar.closeTab')}
              iconSize={14}
              className="workspace-tab-close"
              onClick={(e) => { e.stopPropagation(); onCloseTab(tab.id); }}
            />
          </div>
        );
      })}

      {/* Add Tab Button */}
      <button
        onClick={() => {
          if (isAddDisabled || longPress.wasLongPress()) return;
          onAddTab();
        }}
        onPointerDown={longPress.onPointerDown}
        onPointerUp={longPress.onPointerUp}
        onPointerMove={longPress.onPointerMove}
        disabled={isAddDisabled}
        className="workspace-tabbar-add"
        aria-label={t('common.addTerminal')}
        title={addTooltip || t('common.addTerminal')}
      >
        <Icon name="plus" size={16} />
      </button>

      {/* FR-UIDS-024 AC-3: the phone's terminal list, pinned at the strip's end. */}
      {compact && (
        <button
          type="button"
          className="workspace-tabbar-list"
          aria-haspopup="dialog"
          aria-expanded={listOpen}
          aria-label={tn('workspace.terminalList.open', tabs.length)}
          title={tn('workspace.terminalList.open', tabs.length)}
          onClick={() => setListOpen(true)}
        >
          <Icon name="tabs" size={16} />
          <span className="workspace-tabbar-list-count">{tabs.length}</span>
        </button>
      )}
      {compact && listOpen && (
        <TerminalListSheet
          tabs={sorted}
          activeTabId={activeTabId}
          onSelect={selectTab}
          onClose={closeList}
          onOpenMenu={openMenuFromList}
        />
      )}

      {/* Drag Ghost */}
      {drag.dragIndex !== null && drag.ghostStyle && (
        <div
          className="workspace-tab-ghost"
          style={{
            ...drag.ghostStyle,
            '--tab-color': TAB_COLORS[sorted[drag.dragIndex]?.colorIndex ?? 0],
          } as React.CSSProperties}
        >
          {sorted[drag.dragIndex]?.name}
        </div>
      )}

      {/* Tab Context Menu */}
      {ctx.isOpen && (
        <ContextMenu
          position={ctx.position}
          onClose={ctx.close}
          // @req FR-UIDS-029 AC-7: the phone sheet says whose menu it is.
          title={menuTab && (compact ? mobileTabLabel(menuTab, tabLabelMode) : menuTab.name)}
          items={[
            { label: t('common.rename'), onClick: () => {
              const tab = sorted.find(t => t.id === ctx.targetId);
              if (tab) { setEditName(tab.name); setEditingTabId(tab.id); }
            }},
            ...((menuTab && sessionMetaItemsFor?.(menuTab)) ?? []),
            // FR-ARCH-019 AC-2: a stopped tab shows no terminal menu, so the tab menu offers the move.
            ...(onRequestMoveTab ? [{ label: t('contextMenu.moveWorkspace'), icon: 'swap' as const, onClick: () => {
              if (ctx.targetId) onRequestMoveTab(ctx.targetId);
            }}] : []),
            { label: t('common.close'), destructive: true, onClick: () => { if (ctx.targetId) onCloseTab(ctx.targetId); }},
          ]}
        />
      )}

      {/* Shell Selection Menu (long-press on + button) */}
      {shellMenuOpen && availableShells && (
        <ContextMenu
          position={shellMenuPosition}
          onClose={() => setShellMenuOpen(false)}
          items={availableShells.map(shell => ({
            label: shell.label,
            icon: shell.icon,
            onClick: () => { onAddTab(shell.id); setShellMenuOpen(false); },
          }))}
        />
      )}
    </div>
  );
}
