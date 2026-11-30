// FR-MEM-025: the role items at the top of the terminal menu, which tab mode (App) and grid mode
// (MosaicContainer) both build here. docs/design/session-roles-menu.html ①
// @req FR-MEM-025
import { koCatalog } from './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildTerminalContextMenuItems, type BuildTerminalMenuOptions } from '../../src/utils/contextMenuBuilder.ts';
import type { ContextMenuActionItem, ContextMenuItem } from '../../src/components/ContextMenu/ContextMenu.tsx';
import type { RoleMenuAction, RoleMenuEntry } from '../../src/components/SessionRoles/roleModel.ts';
import type { TerminalPathTarget } from '../../src/utils/terminalPathDetection.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;

function base(overrides: Partial<BuildTerminalMenuOptions> = {}): BuildTerminalMenuOptions {
  return {
    tab: undefined, tabs: [], maxTabs: 8,
    onAddTab: () => undefined, onCloseTab: () => undefined,
    onCopy: async () => undefined, onPaste: async () => undefined,
    hasSelection: true,
    ...overrides,
  };
}

const entry = (action: RoleMenuAction, endsCoordinator = false): RoleMenuEntry => ({ action, endsCoordinator });
const label = (item: ContextMenuItem | undefined) => (item && !item.separator ? item.label : item ? '---' : undefined);
const action = (item: ContextMenuItem | undefined) => item as ContextMenuActionItem;

// @req FR-MEM-025 AC-15
test('FR-MEM-025 AC-15: without role options the menu is the menu it was', () => {
  const plain = buildTerminalContextMenuItems(base()).map(label);
  assert.deepEqual(buildTerminalContextMenuItems(base({ roleMenu: { actions: [], onAction: () => {} } })).map(label), plain,
    'no role items: no group and no separator');
});

// @req FR-MEM-025 AC-9 AC-12 AC-15
test('FR-MEM-025 AC-9 AC-12 AC-15: the role items come first, lead before coordinator, then one separator', () => {
  const plain = buildTerminalContextMenuItems(base()).map(label);
  const items = buildTerminalContextMenuItems(base({ roleMenu: { actions: [entry('set-lead'), entry('set-coordinator')], onAction: () => {} } }));
  assert.deepEqual(items.map(label), ['리드 세션으로 등록', '코디네이터로 등록', '---', ...plain]);
});

// @req FR-MEM-025 AC-12
test('FR-MEM-025 AC-12: the four items read as the catalog says, in Korean and English', () => {
  const pick = (a: RoleMenuAction) => label(buildTerminalContextMenuItems(base({ roleMenu: { actions: [entry(a)], onAction: () => {} } }))[0]);
  assert.equal(pick('set-lead'), '리드 세션으로 등록');
  assert.equal(pick('clear-lead'), '리드 세션 해제');
  assert.equal(pick('set-coordinator'), '코디네이터로 등록');
  assert.equal(pick('clear-coordinator'), '코디네이터 해제');
  assert.equal(koCatalog['sessionRole.lead.label'], '리드 세션', 'the lead is called the lead on the screen too');
  assert.equal(en['sessionRole.menu.setLead'], 'Set as lead session');
  assert.equal(en['sessionRole.menu.clearLead'], 'Remove lead role');
  assert.equal(en['sessionRole.menu.setCoordinator'], 'Set as coordinator');
  assert.equal(en['sessionRole.menu.clearCoordinator'], 'Remove coordinator role');
});

// @req FR-MEM-025 AC-15 AC-17
test('FR-MEM-025 AC-15 AC-17: each item runs its own action; lead items wear the crown, coordinator items the hierarchy', () => {
  const picked: RoleMenuAction[] = [];
  const all: RoleMenuAction[] = ['set-lead', 'clear-lead', 'set-coordinator', 'clear-coordinator'];
  for (const a of all) {
    const item = action(buildTerminalContextMenuItems(base({ roleMenu: { actions: [entry(a)], onAction: (x) => picked.push(x) } }))[0]);
    item.onClick?.();
    const lead = a.endsWith('lead');
    assert.equal(item.icon, lead ? 'crown' : 'hierarchy', a);
    assert.equal(item.className, lead ? 'session-role-menu-lead' : 'session-role-menu-coordinator', a);
    assert.equal(item.destructive, undefined, `${a}: releasing is not shown as dangerous`);
    assert.equal(item.disabled, undefined, `${a}: an item that cannot apply is left out, never disabled`);
  }
  assert.deepEqual(picked, all);
});

// @req FR-MEM-025 AC-8 AC-16
test('FR-MEM-025 AC-8 AC-16: set as lead on a coordinator says its coordinator role ends, and only there', () => {
  const items = buildTerminalContextMenuItems(base({ roleMenu: { actions: [entry('set-lead', true), entry('clear-coordinator')], onAction: () => {} } }));
  assert.equal(action(items[0]).description, '코디네이터 역할은 해제됩니다');
  assert.equal(action(items[1]).description, undefined);
  const plain = buildTerminalContextMenuItems(base({ roleMenu: { actions: [entry('set-lead')], onAction: () => {} } }));
  assert.equal(action(plain[0]).description, undefined);
});

// @req FR-MEM-025 AC-15
test('FR-MEM-025 AC-15: the file near the press comes right under the role group', () => {
  const near: TerminalPathTarget = { path: 'README.md' } as TerminalPathTarget;
  const items = buildTerminalContextMenuItems(base({
    roleMenu: { actions: [entry('clear-lead')], onAction: () => {} },
    openPath: { near, screen: [], onOpen: () => {} },
  }));
  assert.equal(label(items[0]), '리드 세션 해제');
  assert.equal(label(items[1]), '---');
  assert.match(label(items[2]) ?? '', /README\.md/);
  assert.equal(label(items[3]), '---');
});
