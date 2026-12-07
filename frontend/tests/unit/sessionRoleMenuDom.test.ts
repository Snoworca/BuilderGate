// FR-MEM-025: the role items in the shared ContextMenu, on a desktop and on a phone's bottom sheet,
// rendered under jsdom. The icon wears the role colour (crown --lead, hierarchy --meta-toggle-fg);
// the words stay the menu's own colour. Runs through test:unit:session-roles (tsx + module mocks).
// docs/design/session-roles-menu.html ①
// @req FR-MEM-025
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

let phone = false;
mock.module('../../src/hooks/useResponsive.ts', {
  namedExports: {
    useResponsive: () => ({ isMobile: phone, isTouchInput: phone, sidebarOpen: false, toggleSidebar: () => {}, closeSidebar: () => {} }),
  },
});

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { ContextMenu } = await import('../../src/components/ContextMenu/ContextMenu.tsx');
const { buildTerminalContextMenuItems } = await import('../../src/utils/contextMenuBuilder.ts');

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const cleanup of [...mounted]) await cleanup(); phone = false; });

async function openMenu(picked: string[]) {
  const items = buildTerminalContextMenuItems({
    tab: undefined, tabs: [], maxTabs: 8,
    onAddTab: () => {}, onCloseTab: () => {}, onCopy: async () => {}, onPaste: async () => {}, hasSelection: false,
    roleMenu: {
      actions: [{ action: 'set-lead', endsCoordinator: false }, { action: 'set-coordinator', endsCoordinator: false }],
      onAction: (action) => picked.push(action),
    },
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(ContextMenu, { position: { x: 20, y: 20 }, items, onClose: () => picked.push('closed') })); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
}

const row = (label: string, selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.includes(label));

// @req FR-MEM-025 AC-1 AC-4
test('FR-MEM-025 AC-1 AC-4: on a desktop the role rows carry their role class and choosing one runs it and closes the menu', async () => {
  const picked: string[] = [];
  await openMenu(picked);
  const lead = row(en['sessionRole.menu.setLead'], '.context-menu-item');
  const coordinator = row(en['sessionRole.menu.setCoordinator'], '.context-menu-item');
  assert.ok(lead?.classList.contains('session-role-menu-lead'));
  assert.ok(coordinator?.classList.contains('session-role-menu-coordinator'));
  await act(async () => { lead!.click(); });
  assert.deepEqual(picked, ['set-lead', 'closed']);
});

// @req FR-MEM-025 AC-15 AC-17
test('FR-MEM-025 AC-15 AC-17: on a phone the bottom sheet rows carry the same role class', async () => {
  phone = true;
  const picked: string[] = [];
  await openMenu(picked);
  const lead = row(en['sessionRole.menu.setLead'], '.context-menu-dialog-item');
  const coordinator = row(en['sessionRole.menu.setCoordinator'], '.context-menu-dialog-item');
  assert.ok(lead, 'the sheet lists the lead item');
  assert.ok(lead.classList.contains('session-role-menu-lead'), lead.className);
  assert.ok(coordinator?.classList.contains('session-role-menu-coordinator'), coordinator?.className);
});

const css = readFileSync(new URL('../../src/components/SessionRoles/SessionRoles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (selector: string) => {
  const at = css.indexOf(selector);
  assert.ok(at >= 0, `no rule for ${selector}`);
  return css.slice(at, css.indexOf('}', at));
};

// @req FR-MEM-025 AC-17
test('FR-MEM-025 AC-17: only the icon wears the role colour, on the desktop menu and on the phone sheet', () => {
  for (const host of ['.context-menu-item', '.context-menu-dialog-item']) {
    assert.match(rule(`${host}.session-role-menu-lead .context-menu-icon`), /color:\s*var\(--lead\)/, host);
    assert.match(rule(`${host}.session-role-menu-coordinator .context-menu-icon`), /color:\s*var\(--meta-toggle-fg\)/, host);
  }
});
