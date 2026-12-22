import { resolveCwd } from './shell.ts';
import type { WorkspaceTabRuntime } from '../types/workspace';
import type { ContextMenuItem } from '../components/ContextMenu/ContextMenu';
import type { CommandPreset, CommandPresetKind, ShellInfo } from '../types';
import { activeLanguage, t, type MessageKey } from '../i18n/i18n.ts';
import { describeTerminalPath, fileNameOf, shortenFolder, type TerminalPathTarget } from './terminalPathDetection.ts';
import type { RoleMenuAction, RoleMenuEntry } from '../components/SessionRoles/roleModel.ts';

// FR-ARCH-013 AC-7: the folder line under a file in the terminal menu.
const FOLDER_LABEL_MAX = 40;

function folderLabelOf(path: string, cwd: string): string {
  const { folder } = describeTerminalPath(path, cwd);
  return folder === null ? t('terminalPath.currentFolder') : shortenFolder(folder, FOLDER_LABEL_MAX);
}

const REGISTERED_PRESET_CATEGORY_LABELS: ReadonlyArray<{ kind: CommandPresetKind; labelKey: MessageKey }> = [
  { kind: 'command', labelKey: 'contextMenu.preset.command' },
  { kind: 'directory', labelKey: 'contextMenu.preset.directory' },
  { kind: 'prompt', labelKey: 'contextMenu.preset.prompt' },
];

// FR-MEM-025 AC-12 AC-17: the role items' words; lead items wear the crown, coordinator items the hierarchy.
const ROLE_MENU_ITEMS = {
  'set-lead': { labelKey: 'sessionRole.menu.setLead', icon: 'crown', className: 'session-role-menu-lead' },
  'clear-lead': { labelKey: 'sessionRole.menu.clearLead', icon: 'crown', className: 'session-role-menu-lead' },
  'set-coordinator': { labelKey: 'sessionRole.menu.setCoordinator', icon: 'hierarchy', className: 'session-role-menu-coordinator' },
  'clear-coordinator': { labelKey: 'sessionRole.menu.clearCoordinator', icon: 'hierarchy', className: 'session-role-menu-coordinator' },
} as const satisfies Record<RoleMenuAction, { labelKey: MessageKey; icon: string; className: string }>;

export interface RoleMenuOptions {
  /** From roleMenuActions: the items that apply to this session, lead first. */
  actions: readonly RoleMenuEntry[];
  onAction: (action: RoleMenuAction) => void;
}

export interface RegisteredPresetMenuOptions {
  presets: CommandPreset[];
  onSelectPreset: (preset: CommandPreset) => void;
}

export interface MoveWorkspaceMenuOptions {
  disabled: boolean;
  onRequest: () => void;
}

export interface BuildTerminalMenuOptions {
  tab: WorkspaceTabRuntime | undefined;
  tabs: WorkspaceTabRuntime[];
  maxTabs: number;
  availableShells?: ShellInfo[];
  onAddTab: (cwd?: string, shell?: string) => void;
  onCloseTab: () => void;
  onCopy: () => Promise<void>;
  onPaste: () => Promise<void>;
  hasSelection: boolean;
  registeredPresetMenu?: RegisteredPresetMenuOptions;
  moveWorkspace?: MoveWorkspaceMenuOptions;
  /**
   * Opens the file explorer for this session. Optional so that a caller which
   * does not opt in gets exactly the menu it got before -- this builder is under
   * the stable FR-ARCH-004..006 contracts.
   * @req FR-FEX-010
   */
  onOpenFileExplorer?: () => void;
  /**
   * File paths from the terminal output: the one near the press and those on
   * screen. Optional for the same reason as onOpenFileExplorer.
   * @req FR-ARCH-013
   */
  openPath?: TerminalMenuPathOptions;
  /**
   * Shrinks the PTY by a row and restores it so the program redraws at its real
   * size. Optional for the same reason as onOpenFileExplorer.
   * @req REL-BGSTAB-050
   */
  onRedrawScreen?: () => void;
  /**
   * Opens the terminal text as plain text for copying. Offered on a touch screen,
   * where the terminal canvas has no selection handles. Optional for the same
   * reason as onOpenFileExplorer.
   * @req FR-ARCH-017
   */
  onSelectText?: () => void;
  /**
   * Shows or hides the session's composer, on every screen. Optional for the same reason as
   * onOpenFileExplorer.
   * @req FR-CMP-001
   */
  composer?: ComposerMenuOptions;
  /**
   * Opens or closes the to-do panel, on every screen. Optional for the same reason as
   * onOpenFileExplorer.
   * @req FR-TODO-002
   */
  todoPanel?: TodoPanelMenuOptions;
  /**
   * The lead and coordinator items at the very top. Optional for the same reason as
   * onOpenFileExplorer.
   * @req FR-MEM-025
   */
  roleMenu?: RoleMenuOptions;
  /**
   * The duty and progress entries of the session, from useSessionMetaMenu. Optional for the same
   * reason as onOpenFileExplorer.
   * @req FR-SBOARD-015 AC-1
   */
  sessionMetaItems?: ContextMenuItem[];
}

export interface ComposerMenuOptions {
  open: boolean;
  onToggle: () => void;
}

/** FR-TODO-009 AC-4: while the list is in a separate window the entry brings it back. */
export interface TodoPanelMenuOptions extends ComposerMenuOptions {
  poppedOut?: boolean;
}

export interface TerminalMenuPathOptions {
  near: TerminalPathTarget | null;
  screen: TerminalPathTarget[];
  /** FR-ARCH-013 AC-8: the screen paths are still being checked with the server. */
  screenPending?: boolean;
  /** FR-ARCH-013 AC-9: the path near the press is still being checked with the server. */
  nearPending?: boolean;
  onOpen: (target: TerminalPathTarget) => void;
}

export function buildTerminalContextMenuItems(
  options: BuildTerminalMenuOptions
): ContextMenuItem[] {
  const {
    tab,
    tabs,
    maxTabs,
    availableShells,
    onAddTab,
    onCloseTab,
    onCopy,
    onPaste,
    hasSelection,
    registeredPresetMenu,
    moveWorkspace,
    onOpenFileExplorer,
    openPath,
    onRedrawScreen,
    onSelectText,
    composer,
    todoPanel,
    roleMenu,
    sessionMetaItems = [],
  } = options;

  const newSessionItem: ContextMenuItem =
    availableShells && availableShells.length > 1
      ? {
          label: t('contextMenu.newSession'),
          icon: 'plus',
          disabled: tabs.length >= maxTabs,
          children: [
            {
              label: availableShells.find(s => s.id === tab?.shellType)?.label ?? tab?.shellType ?? t('contextMenu.currentShell'),
              icon: availableShells.find(s => s.id === tab?.shellType)?.icon ?? '🖥',
              onClick: () => onAddTab(tab?.cwd, tab?.shellType),
            },
            { separator: true },
            ...availableShells
              .filter(s => s.id !== tab?.shellType)
              .map(shell => ({
                label: shell.label,
                icon: shell.icon,
                onClick: () =>
                  onAddTab(
                    resolveCwd(shell.id, tab?.shellType, tab?.cwd),
                    shell.id,
                  ),
              })),
          ],
        }
      : {
          label: t('contextMenu.newSession'),
          icon: 'plus',
          disabled: tabs.length >= maxTabs,
          onClick: () => onAddTab(tab?.cwd),
        };

  const items: ContextMenuItem[] = [
    newSessionItem,
    {
      label: t('common.closeSession'),
      icon: 'close',
      destructive: true,
      onClick: onCloseTab,
    },
    ...sessionMetaItems,
    ...(moveWorkspace
      ? [
          {
            label: t('contextMenu.moveWorkspace'),
            icon: 'swap',
            disabled: moveWorkspace.disabled,
            onClick: () => {
              if (!moveWorkspace.disabled) {
                moveWorkspace.onRequest();
              }
            },
          } satisfies ContextMenuItem,
        ]
      : []),
    ...(onOpenFileExplorer
      ? [
          {
            label: t('contextMenu.openFileExplorer'),
            icon: 'folder',
            onClick: onOpenFileExplorer,
          } satisfies ContextMenuItem,
        ]
      : []),
    // FR-ARCH-013 AC-3·AC-4: the files on screen, disabled when there are none.
    ...(openPath
      ? [
          {
            label: t('contextMenu.screenFiles'),
            icon: 'document',
            disabled: openPath.screenPending === true || openPath.screen.length === 0,
            // AC-8: shown disabled while the server checks which paths can be opened.
            ...(openPath.screenPending === true ? { description: t('contextMenu.screenFiles.checking') } : {}),
            // AC-4 (FR-ARCH-001 AC-5/AC-6): with no files it is a disabled leaf, which the
            // shared normalization keeps; an empty children list would make it an empty category.
            ...(openPath.screen.length > 0
              ? {
                  children: openPath.screen.map((target) => ({
                    label: describeTerminalPath(target.path, tab?.cwd ?? '').name,
                    description: folderLabelOf(target.path, tab?.cwd ?? ''),
                    onClick: () => openPath.onOpen(target),
                  } satisfies ContextMenuItem)),
                }
              : {}),
          } satisfies ContextMenuItem,
        ]
      : []),
    { separator: true },
    {
      label: t('common.copy'),
      icon: 'copy',
      disabled: !hasSelection,
      onClick: () => {
        void onCopy();
      },
    },
    {
      label: t('common.paste'),
      icon: 'clipboard',
      onClick: () => {
        void onPaste();
      },
    },
    // FR-ARCH-017 AC-1: next to copy and paste, where a phone user looks for copy.
    ...(onSelectText
      ? [
          {
            label: t('contextMenu.selectText'),
            icon: 'document',
            onClick: onSelectText,
          } satisfies ContextMenuItem,
        ]
      : []),
    // FR-CMP-001 AC-4: after text selection, where a phone user finds the ways to write.
    ...(composer
      ? [
          {
            label: composer.open ? t('contextMenu.composer.hide') : t('contextMenu.composer.show'),
            icon: 'edit',
            onClick: composer.onToggle,
          } satisfies ContextMenuItem,
        ]
      : []),
    // FR-TODO-002 AC-2: next to the composer, where a phone user finds the panel.
    ...(todoPanel
      ? [
          {
            label: todoPanel.poppedOut ? t('contextMenu.todo.dock') : todoPanel.open ? t('contextMenu.todo.hide') : t('contextMenu.todo.show'),
            icon: 'clipboard',
            onClick: todoPanel.onToggle,
          } satisfies ContextMenuItem,
        ]
      : []),
    // REL-BGSTAB-050 AC-2: the manual repair, which phones cannot reach by middle click.
    ...(onRedrawScreen
      ? [
          {
            label: t('contextMenu.redrawScreen'),
            icon: 'refresh',
            onClick: onRedrawScreen,
          } satisfies ContextMenuItem,
        ]
      : []),
  ];

  const registeredPresetItem = registeredPresetMenu
    ? buildRegisteredPresetContextMenuItem(registeredPresetMenu)
    : null;
  if (registeredPresetItem) {
    items.push({ separator: true }, registeredPresetItem);
  }

  // FR-ARCH-013 AC-1·AC-2: the path near the press comes first, apart from the rest.
  const near = openPath?.near;
  if (openPath && near) {
    items.unshift(
      {
        label: t('contextMenu.openPath', { name: fileNameOf(near.path) }),
        description: openPath.nearPending === true
          ? t('contextMenu.screenFiles.checking')
          : folderLabelOf(near.path, tab?.cwd ?? ''),
        icon: 'document',
        // AC-9: disabled until the server confirms it opens.
        ...(openPath.nearPending === true ? { disabled: true } : {}),
        onClick: () => openPath.onOpen(near),
      },
      { separator: true },
    );
  }

  // FR-MEM-025 AC-9 AC-15: the role items above everything, the path near the press included.
  // With none, the group and its separator are left out.
  if (roleMenu && roleMenu.actions.length > 0) {
    items.unshift(
      ...roleMenu.actions.map(({ action, endsCoordinator }): ContextMenuItem => {
        const look = ROLE_MENU_ITEMS[action];
        return {
          label: t(look.labelKey),
          icon: look.icon,
          className: look.className,
          // AC-8 AC-16: a coordinator set as lead stops being the coordinator.
          ...(endsCoordinator ? { description: t('sessionRole.menu.endsCoordinator') } : {}),
          onClick: () => roleMenu.onAction(action),
        };
      }),
      { separator: true },
    );
  }

  return items;
}

export function buildRegisteredPresetContextMenuItem(
  options: RegisteredPresetMenuOptions,
): ContextMenuItem | null {
  const categoryItems: ContextMenuItem[] = [];

  for (const category of REGISTERED_PRESET_CATEGORY_LABELS) {
    const presets = options.presets
      .filter(preset => preset.kind === category.kind)
      .sort(compareCommandPresetMenuItems);

    if (presets.length === 0) {
      continue;
    }

    categoryItems.push({
      label: t(category.labelKey),
      children: presets.map(preset => ({
        label: preset.label,
        onClick: () => options.onSelectPreset(preset),
      })),
    });
  }

  if (categoryItems.length === 0) {
    return null;
  }

  return {
    label: t('contextMenu.pastePreset'),
    icon: 'command',
    children: categoryItems,
  };
}

function compareCommandPresetMenuItems(a: CommandPreset, b: CommandPreset): number {
  if (a.sortOrder !== b.sortOrder) {
    return a.sortOrder - b.sortOrder;
  }
  return a.label.localeCompare(b.label, activeLanguage());
}
