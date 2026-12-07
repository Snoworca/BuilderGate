import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import { WorkspaceItem } from './WorkspaceItem';
import { countAwaitingInputTabs } from './awaitingInputTabs.ts';
import { useDragReorder } from '../../hooks/useDragReorder';
import { ContextMenu } from '../ContextMenu/ContextMenu';
import type { ContextMenuItem } from '../ContextMenu/ContextMenu';
import { Icon } from '../common';
import type { Workspace, WorkspaceTabRuntime } from '../../types/workspace';
import type { ShellInfo } from '../../types';
import type { WorkspaceSidebarFoldedStyle } from './workspaceSidebarStore.ts';
import './Workspace.css';
import { t } from '../../i18n/i18n.ts';
import { APP_COMMIT, APP_VERSION, formatBuildLabel } from '../../utils/appVersion.ts';
import { UsageLimitsPanel } from '../UsageLimits/UsageLimitsPanel';

const BUILD_LABEL = formatBuildLabel(APP_VERSION, APP_COMMIT);

interface Props {
  workspaces: Workspace[];
  tabs: WorkspaceTabRuntime[];
  activeWorkspaceId: string | null;
  maxTabsPerWorkspace: number;
  availableShells?: ShellInfo[];
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onAddTab: (id: string, shell?: string) => void;
  onReorder: (workspaceIds: string[]) => void;
  /** FR-UIDS-016 AC-7: the desktop column may fold; the phone drawer leaves this off and always lists in full. */
  collapsible?: boolean;
  /** FR-UIDS-016 AC-2: folded to one circle per workspace. Honoured only while collapsible. */
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  /** FR-UIDS-016 AC-9: how the folded rows look; circles unless names. */
  foldedStyle?: WorkspaceSidebarFoldedStyle;
  /** Phone drawer only: the app menu under the workspace list. @req FR-UIDS-023 AC-1 */
  drawerMenu?: ReactNode;
  /** FR-UIDS-029 AC-3: the phone drawer gives each row a "more" button for its menu. */
  rowMenuButtons?: boolean;
}

export function WorkspaceSidebar({
  workspaces, tabs, activeWorkspaceId, maxTabsPerWorkspace,
  availableShells,
  onSelect, onCreate, onRename, onDelete, onAddTab, onReorder,
  collapsible = false, collapsed: collapsedProp = false, onCollapsedChange, foldedStyle = 'initial',
  drawerMenu, rowMenuButtons = false,
}: Props) {
  const sorted = [...workspaces].sort((a, b) => a.sortOrder - b.sortOrder);
  // @req FR-UIDS-016 AC-1 AC-4 AC-7
  const collapsed = collapsible && collapsedProp;
  const toggleLabel = t(collapsed ? 'workspace.sidebar.expand' : 'workspace.sidebar.collapse');

  const [shellMenuOpen, setShellMenuOpen] = useState(false);
  const [shellMenuPosition, setShellMenuPosition] = useState({ x: 0, y: 0 });
  const [pendingAddTabWsId, setPendingAddTabWsId] = useState<string | null>(null);

  const handleReorder = useCallback((fromIndex: number, toIndex: number) => {
    const ids = sorted.map(w => w.id);
    const [moved] = ids.splice(fromIndex, 1);
    ids.splice(toIndex, 0, moved);
    onReorder(ids);
  }, [sorted, onReorder]);

  const drag = useDragReorder({
    onReorder: handleReorder,
    isLocked: () => false,
    longPressMs: 300,
    axis: 'y',
  });

  const getRunningCount = (wsId: string) =>
    tabs.filter(t => t.workspaceId === wsId && t.status === 'running').length;

  const handleAddTabWithShell = useCallback((wsId: string, anchorPosition?: { x: number; y: number }) => {
    if (!availableShells || availableShells.length <= 1) {
      onAddTab(wsId, availableShells?.[0]?.id);
      return;
    }
    // Show shell selection context menu at anchor position
    const pos = anchorPosition ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    setShellMenuPosition({ x: pos.x + 16, y: pos.y });
    setPendingAddTabWsId(wsId);
    setShellMenuOpen(true);
  }, [availableShells, onAddTab]);

  const shellMenuItems: ContextMenuItem[] = (availableShells || []).map((shell) => ({
    label: shell.label,
    icon: shell.icon,
    onClick: () => {
      if (pendingAddTabWsId) {
        onAddTab(pendingAddTabWsId, shell.id);
      }
      setShellMenuOpen(false);
      setPendingAddTabWsId(null);
    },
  }));

  return (
    <div className={`workspace-sidebar${collapsed ? ' is-collapsed' : ''}${drawerMenu ? ' has-drawer-menu' : ''}`}>
      <div className="workspace-sidebar-header">
        {/* FR-UIDS-016 AC-4: folded, the header holds the hamburger alone. */}
        {!collapsed && <span className="workspace-sidebar-title">Workspaces</span>}
        {/* FR-UIDS-016 AC-1: right of the title, beside the add button. The drawer has none (AC-7). */}
        {collapsible && (
          <button
            type="button"
            className="workspace-sidebar-toggle"
            onClick={() => onCollapsedChange?.(!collapsed)}
            aria-expanded={!collapsed}
            aria-label={toggleLabel}
            title={toggleLabel}
          >
            <Icon name="menu" size={16} />
          </button>
        )}
        {!collapsed && (
          <button
            type="button"
            className="workspace-sidebar-add"
            onClick={onCreate}
            aria-label={t('workspace.sidebar.add')}
            title={t('workspace.sidebar.add')}
          >
            <Icon name="plus" size={16} />
          </button>
        )}
      </div>

      <div role="listbox" className="workspace-sidebar-list">
        {sorted.map((ws, index) => (
          <div key={ws.id} ref={(el) => { drag.tabRefs.current[index] = el; }}>
            <WorkspaceItem
              workspace={ws}
              isActive={ws.id === activeWorkspaceId}
              runningCount={getRunningCount(ws.id)}
              awaitingCount={countAwaitingInputTabs(tabs, ws.id)}
              isLast={workspaces.length <= 1}
              onClick={() => onSelect(ws.id)}
              onRename={onRename}
              onDelete={onDelete}
              onAddTab={(wsId, anchorPosition) => handleAddTabWithShell(wsId, anchorPosition)}
              tabCount={tabs.filter(t => t.workspaceId === ws.id).length}
              maxTabs={maxTabsPerWorkspace}
              dragHandlers={drag.getTabHandlers(index)}
              onCancelDrag={drag.cancel}
              moreButton={rowMenuButtons && !collapsed}
              isDragTarget={drag.dropTargetIndex === index}
              collapsed={collapsed}
              foldedStyle={foldedStyle}
              onRequestExpand={collapsed ? () => onCollapsedChange?.(false) : undefined}
            />
          </div>
        ))}
      </div>

      {/* @req FR-UIDS-023 AC-1 */}
      {drawerMenu}

      {/* FR-USAGE-007: Claude and Codex usage limits, above the version line.
          @req FR-UIDS-016 AC-4: folded, the limits stay as the rail and the version line goes. */}
      <UsageLimitsPanel variant={collapsed ? 'rail' : 'grid'} />

      {/* FR-UIDS-012: which build this is, so an old dist left on a server shows. */}
      {!collapsed && (
        <div
          className="workspace-sidebar-version"
          title={t('workspace.sidebar.version', { label: BUILD_LABEL })}
          aria-label={t('workspace.sidebar.version', { label: BUILD_LABEL })}
        >
          {BUILD_LABEL}
        </div>
      )}

      {drag.dragIndex !== null && drag.ghostStyle && (
        <div className="workspace-item-ghost" style={drag.ghostStyle}>
          {sorted[drag.dragIndex]?.name}
        </div>
      )}

      {shellMenuOpen && shellMenuItems.length > 0 && (
        <ContextMenu
          position={shellMenuPosition}
          onClose={() => { setShellMenuOpen(false); setPendingAddTabWsId(null); }}
          items={shellMenuItems}
        />
      )}
    </div>
  );
}
