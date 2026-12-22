// On a phone the left drawer is the app menu: the tools and session/app actions that the desktop
// header carries move here, and the header keeps only the frequent buttons.
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import type { IconName } from '../common/iconGlyphs.ts';
import { t, tn } from '../../i18n/i18n.ts';

export interface DrawerMenuEntry {
  id: string;
  label: string;
  icon: IconName;
  badge?: string;
  disabled?: boolean;
  destructive?: boolean;
  onSelect: () => void;
}

export interface DrawerMenuGroup {
  id: 'tools' | 'session';
  label: string;
  entries: DrawerMenuEntry[];
}

export interface DrawerMenuInput {
  closeDrawer: () => void;
  onOpenCommandPresetManager?: () => void;
  onOpenTerminalShortcutManager?: () => void;
  onOpenAgentCommandManager?: () => void;
  onOpenMcpControlManager?: () => void;
  /** @req FR-DEC-009 AC-4 */
  onOpenDecisionList?: () => void;
  /** Pending decision requests, the badge of that entry. */
  decisionPendingCount?: number;
  /** @req FR-MEM-030 AC-1 */
  onOpenMemoryViewer?: () => void;
  /** @req FR-SBOARD-003 AC-4 */
  onOpenSessionBoard?: () => void;
  /** Sessions that need the user's hand, the badge of that entry. */
  sessionBoardCount?: number;
  onOpenLoopManager?: () => void;
  loopEnabledCount?: number;
  onSessionSave?: () => void;
  sessionSaveDisabled?: boolean;
  onSessionRestore?: () => void;
  onOpenSettings?: () => void;
  /** Asks for the logout confirmation; never logs out by itself (AC-4). */
  onRequestLogout?: () => void;
}

// @req FR-UIDS-023 AC-1
export function buildMobileDrawerMenuGroups(input: DrawerMenuInput): DrawerMenuGroup[] {
  const entries: Array<DrawerMenuEntry & { group: DrawerMenuGroup['id'] }> = [];
  const add = (
    group: DrawerMenuGroup['id'],
    action: (() => void) | undefined,
    entry: Omit<DrawerMenuEntry, 'onSelect'>,
  ) => {
    if (!action) return;
    entries.push({
      ...entry,
      group,
      onSelect: () => {
        input.closeDrawer();
        action();
      },
    });
  };

  const loopCount = input.loopEnabledCount ?? 0;
  add('tools', input.onOpenCommandPresetManager, { id: 'commandPresets', label: t('header.tools.commandPresets'), icon: 'command' });
  add('tools', input.onOpenTerminalShortcutManager, { id: 'terminalShortcuts', label: t('header.tools.terminalKeyboard'), icon: 'keyboard' });
  add('tools', input.onOpenAgentCommandManager, { id: 'agentCommands', label: t('header.tools.agentCommands'), icon: 'chat' });
  add('tools', input.onOpenMcpControlManager, { id: 'mcp', label: t('header.tools.mcp'), icon: 'plug' });
  // @req FR-DEC-009 AC-4
  const decisionCount = input.decisionPendingCount ?? 0;
  add('tools', input.onOpenDecisionList, {
    id: 'decisions',
    label: t('header.tools.decisions'),
    icon: 'check-circle',
    badge: decisionCount > 0 ? String(decisionCount) : undefined,
  });
  // @req FR-MEM-030 AC-1
  add('tools', input.onOpenMemoryViewer, { id: 'memory', label: t('memoryViewer.title'), icon: 'bookmark' });
  // @req FR-SBOARD-003 AC-4
  const waitingCount = input.sessionBoardCount ?? 0;
  add('tools', input.onOpenSessionBoard, {
    id: 'sessionBoard',
    label: t('sessionBoard.title'),
    icon: 'columns',
    badge: waitingCount > 0 ? String(waitingCount) : undefined,
  });
  add('tools', input.onOpenLoopManager, {
    id: 'loop',
    label: t('header.tools.loop'),
    icon: 'refresh',
    badge: loopCount > 0 ? tn('header.tools.loop.enabledCount', loopCount) : undefined,
  });
  add('session', input.onSessionSave, {
    id: 'sessionSave',
    label: t('sessionSave.menu.save'),
    icon: 'save',
    disabled: input.sessionSaveDisabled === true,
  });
  add('session', input.onSessionRestore, { id: 'sessionRestore', label: t('sessionSave.menu.restore'), icon: 'history' });
  add('session', input.onOpenSettings, { id: 'settings', label: t('header.settings'), icon: 'settings' });
  // @req FR-UIDS-023 AC-4
  add('session', input.onRequestLogout, { id: 'logout', label: t('header.logout'), icon: 'power', destructive: true });

  const groups: DrawerMenuGroup[] = [
    { id: 'tools', label: t('header.tools'), entries: [] },
    { id: 'session', label: t('mobileDrawer.group.session'), entries: [] },
  ];
  for (const { group, ...entry } of entries) {
    groups.find(candidate => candidate.id === group)?.entries.push(entry);
  }
  return groups.filter(group => group.entries.length > 0);
}

// @req FR-UIDS-023 AC-3
export function buildWorkspaceSwitcherItems(input: {
  workspaces: ReadonlyArray<{ id: string; name: string; sortOrder: number }>;
  activeWorkspaceId: string | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
}): ContextMenuItem[] {
  const sorted = [...input.workspaces].sort((a, b) => a.sortOrder - b.sortOrder);
  return [
    ...sorted.map((workspace): ContextMenuItem => ({
      label: workspace.name,
      icon: workspace.id === input.activeWorkspaceId ? 'check' : undefined,
      shortcut: workspace.id === input.activeWorkspaceId ? t('workspace.move.reason.current') : undefined,
      onClick: () => input.onSelect(workspace.id),
    })),
    { separator: true },
    { label: t('workspace.sidebar.add'), icon: 'plus', onClick: input.onCreate },
  ];
}
