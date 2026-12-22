import { koCatalog } from './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildMobileDrawerMenuGroups,
  buildWorkspaceSwitcherItems,
} from '../../src/components/Workspace/mobileDrawerMenuModel.ts';
import { resolveContextMenuPages } from '../../src/components/ContextMenu/contextMenuNavigation.ts';
import { isIconName } from '../../src/components/common/iconGlyphs.ts';

// FR-UIDS-023: on a phone the left drawer is the menu, and the header keeps only the frequent buttons.

const read = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');

function fullInput(calls: string[]) {
  return {
    closeDrawer: () => calls.push('close'),
    onOpenCommandPresetManager: () => calls.push('presets'),
    onOpenTerminalShortcutManager: () => calls.push('shortcuts'),
    onOpenAgentCommandManager: () => calls.push('agents'),
    onOpenMcpControlManager: () => calls.push('mcp'),
    onOpenDecisionList: () => calls.push('decisions'),
    decisionPendingCount: 3,
    onOpenLoopManager: () => calls.push('loop'),
    loopEnabledCount: 2,
    onSessionSave: () => calls.push('save'),
    sessionSaveDisabled: false,
    onSessionRestore: () => calls.push('restore'),
    onOpenSettings: () => calls.push('settings'),
    onRequestLogout: () => calls.push('logout-request'),
  };
}

test('FR-UIDS-023 AC-1: the drawer lists a tools group and a session/app group, each with an icon', () => {
  const groups = buildMobileDrawerMenuGroups(fullInput([]));
  assert.deepEqual(groups.map(group => group.id), ['tools', 'session']);
  assert.deepEqual(groups[0].entries.map(entry => entry.id), ['commandPresets', 'terminalShortcuts', 'agentCommands', 'mcp', 'decisions', 'loop']);
  assert.deepEqual(groups[1].entries.map(entry => entry.id), ['sessionSave', 'sessionRestore', 'settings', 'logout']);
  for (const entry of groups.flatMap(group => group.entries)) {
    assert.equal(isIconName(entry.icon), true, entry.id);
    assert.ok(entry.label.length > 0, entry.id);
  }
  // The same words the desktop header uses.
  assert.equal(groups[0].entries[0].label, koCatalog['header.tools.commandPresets']);
  assert.equal(groups[1].entries[0].label, koCatalog['sessionSave.menu.save']);
  assert.equal(groups[1].entries[2].label, koCatalog['header.settings']);
  assert.equal(groups[1].entries[3].label, koCatalog['header.logout']);
  // The loop entry carries how many loops are on.
  const loop = groups[0].entries.find(entry => entry.id === 'loop');
  assert.ok(loop?.badge && loop.badge.includes('2'));
});

test('FR-MEM-030 AC-1: the phone drawer offers the memory window under its Tools name', () => {
  const calls: string[] = [];
  const [tools] = buildMobileDrawerMenuGroups({ closeDrawer: () => calls.push('close'), onOpenMemoryViewer: () => calls.push('memory') });
  assert.equal(tools.entries[0].label, koCatalog['memoryViewer.title']);
  tools.entries[0].onSelect();
  assert.equal(calls.join(), 'close,memory');
});

test('FR-UIDS-023 AC-1: tapping an entry closes the drawer and opens the desktop counterpart', () => {
  const calls: string[] = [];
  const groups = buildMobileDrawerMenuGroups(fullInput(calls));
  const expected: Record<string, string> = {
    commandPresets: 'presets', terminalShortcuts: 'shortcuts', agentCommands: 'agents', mcp: 'mcp', decisions: 'decisions', loop: 'loop',
    sessionSave: 'save', sessionRestore: 'restore', settings: 'settings', logout: 'logout-request',
  };
  for (const entry of groups.flatMap(group => group.entries)) {
    calls.length = 0;
    entry.onSelect();
    assert.deepEqual(calls, ['close', expected[entry.id]], entry.id);
  }
});

test('FR-SBOARD-003 AC-4: the drawer opens the session board and carries the number of waiting sessions', () => {
  const calls: string[] = [];
  const entry = (waiting: number) => buildMobileDrawerMenuGroups({ closeDrawer: () => calls.push('close'), onOpenSessionBoard: () => calls.push('board'), sessionBoardCount: waiting })[0].entries[0];
  assert.deepEqual([entry(2).id, entry(2).badge, entry(0).badge], ['sessionBoard', '2', undefined]);
  entry(2).onSelect();
  assert.deepEqual(calls, ['close', 'board']);
});

test('FR-UIDS-023 AC-1: entries without a handler are left out, and save follows the desktop disabled rule', () => {
  const groups = buildMobileDrawerMenuGroups({ closeDrawer: () => {}, onOpenSettings: () => {}, onRequestLogout: () => {}, onSessionSave: () => {}, sessionSaveDisabled: true });
  assert.deepEqual(groups.map(group => group.id), ['session']);
  const save = groups[0].entries.find(entry => entry.id === 'sessionSave');
  assert.equal(save?.disabled, true);
  // The loop entry shows no count when no loop is on.
  const tools = buildMobileDrawerMenuGroups({ closeDrawer: () => {}, onOpenLoopManager: () => {}, loopEnabledCount: 0 });
  assert.equal(tools[0].entries[0].badge, undefined);
});

test('FR-UIDS-023 AC-1: the drawer component draws ≥48 px rows and the sidebar draws it only when given', () => {
  const menu = read('components/Workspace/MobileDrawerMenu.tsx');
  assert.match(menu, /<Icon name=\{entry\.icon\}/);
  const css = read('components/Workspace/Workspace.css');
  assert.match(css, /\.mobile-drawer-menu-item\s*\{[^}]*min-height:\s*var\(--ctl-touch\)/);
  const sidebar = read('components/Workspace/WorkspaceSidebar.tsx');
  assert.match(sidebar, /\{drawerMenu\}/);
  const app = read('App.tsx');
  // Desktop's sidebar never receives the drawer menu.
  assert.match(app, /drawerMenu=\{isMobile \? /);
});

test('FR-UIDS-023 AC-2 AC-6: the phone header drops save, settings and logout; the desktop keeps them', () => {
  const header = read('components/Header/Header.tsx');
  assert.match(header, /\{!isMobile && sessionSaveState && \(onSessionSave \|\| onSessionRestore\) && \(/);
  assert.match(header, /\{!isMobile && onOpenSettings && \(/);
  assert.match(header, /\{!isMobile && \(\s*<IconButton\s+icon="power"/);
});

test('FR-UIDS-023 AC-3: the workspace switcher lists every workspace, marks the current one and offers a new one', () => {
  const calls: string[] = [];
  const items = buildWorkspaceSwitcherItems({
    workspaces: [
      { id: 'b', name: 'Beta', sortOrder: 1 },
      { id: 'a', name: 'Alpha', sortOrder: 0 },
    ],
    activeWorkspaceId: 'b',
    onSelect: id => calls.push(`select:${id}`),
    onCreate: () => calls.push('create'),
  });
  const actions = items.filter(item => !item.separator);
  assert.deepEqual(actions.map(item => !item.separator && item.label), ['Alpha', 'Beta', koCatalog['workspace.sidebar.add']]);
  const [alpha, beta, add] = actions as Array<{ icon?: string; onClick?: () => void }>;
  assert.equal(beta.icon, 'check');
  assert.notEqual(alpha.icon, 'check');
  assert.equal(add.icon, 'plus');
  alpha.onClick?.();
  add.onClick?.();
  assert.deepEqual(calls, ['select:a', 'create']);
  assert.equal(items.some(item => item.separator), true);
});

test('FR-UIDS-023 AC-3: the workspace name in the phone header is a real button that opens the switcher', () => {
  const header = read('components/Header/Header.tsx');
  assert.match(header, /<button[\s\S]{0,200}className="header-center-title header-workspace-switcher"/);
  assert.match(header, /title=\{t\('header\.workspaceSwitcher\.title'\)\}/);
});

test('FR-UIDS-023 AC-4: logout from the drawer goes through the desktop confirm', () => {
  const menu = read('components/Workspace/MobileDrawerMenu.tsx');
  assert.match(menu, /<ConfirmModal[\s\S]*?t\('header\.logoutConfirm\.title'\)[\s\S]*?t\('header\.logoutConfirm\.message'\)[\s\S]*?initialFocus="cancel"[\s\S]*?onConfirm=\{[\s\S]*?onLogout/);
});

test('FR-UIDS-023 AC-5: the sheet title comes from the caller and the session menu names itself', () => {
  const pages = resolveContextMenuPages([{ label: 'x', onClick: () => {} }], [], koCatalog['sessionSave.menu.title']);
  assert.deepEqual(pages[0].path, ['세션 저장']);
  const menu = read('components/ContextMenu/ContextMenu.tsx');
  assert.match(menu, /resolveContextMenuPages\(items, childLabels, title\)/);
  const header = read('components/Header/Header.tsx');
  assert.match(header, /title=\{t\('sessionSave\.menu\.title'\)\}/);
});

test('FR-DEC-009 AC-4 FR-UIDS-023 AC-8: the drawer shows a Decision requests item with the pending count as its badge', () => {
  const calls: string[] = [];
  const groups = buildMobileDrawerMenuGroups(fullInput(calls));
  const item = groups[0].entries.find(entry => entry.id === 'decisions');
  assert.ok(item, 'the drawer lists Decision requests');
  assert.equal(item.label, koCatalog['header.tools.decisions'], 'the words of the Tools menu item');
  assert.equal(item.badge, '3');
  assert.equal(isIconName(item.icon), true);
  item.onSelect();
  assert.deepEqual(calls, ['close', 'decisions']);
  const quiet = buildMobileDrawerMenuGroups({ closeDrawer: () => {}, onOpenDecisionList: () => {}, decisionPendingCount: 0 });
  assert.equal(quiet[0].entries[0].id, 'decisions', 'the item stays with nothing pending');
  assert.equal(quiet[0].entries[0].badge, undefined, 'no pending request, no badge');
  const app = read('App.tsx');
  assert.match(app, /<MobileDrawerMenu[\s\S]*?onOpenDecisionList=\{openDecisionListFromFeed\}[\s\S]*?decisionPendingCount=\{decisionHeader\.pending\}/);
});

test('FR-SBOARD-024 AC-7 App gives the drawer no session board entry while the board is switched off', () => {
  assert.equal(read('App.tsx').includes('onOpenSessionBoard={sessionBoardDisabled ? undefined : openSessionBoard}'), true);
  assert.equal(buildMobileDrawerMenuGroups({ closeDrawer: () => {}, onOpenSessionBoard: undefined, sessionBoardCount: 2 }).length, 0);
});
