// FR-MEM-028: the lead crown and the coordinator hierarchy before a tab's name in tab mode's tab bar,
// rendered under jsdom. Runs through test:unit:session-roles (tsx + asset stubs).
// docs/design/session-roles-menu.html ③
// @req FR-MEM-028
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { WorkspaceTabBar } = await import('../../src/components/Workspace/WorkspaceTabBar.tsx');
const { SessionRolesContext } = await import('../../src/components/SessionRoles/sessionRolesContext.ts');
const { ICON_GLYPHS } = await import('../../src/components/common/iconGlyphs.ts');
type RoleSnapshot = import('../../src/components/SessionRoles/roleTypes.ts').RoleSnapshot;

const tab = (id: string, name: string, sortOrder: number) => ({
  id, sessionId: `s-${id}`, sessionKey: `key-${id}`, name, colorIndex: 0, cwd: '/work', status: 'idle',
  createdAt: '2026-12-01T00:00:00.000Z', sortOrder, workspaceId: 'w1', shellType: 'bash',
});
const tabs = [tab('lead', 'claude-main', 0), tab('coord', 'codex-api', 1), tab('plain', 'shell', 2)] as never[];

const item = (sessionKey: string, role: 'lead' | 'coordinator') => ({
  sessionKey, role, alias: sessionKey, currentSessionId: null, workspaceId: 'w1', workspaceName: 'A', tabOpen: true,
  registeredBy: { kind: 'user' as const, sessionKey: null, alias: null }, registeredAt: '2026-12-01T00:00:00.000Z',
});
const roles = (lead: string | null, coordinators: string[] = []): RoleSnapshot => ({
  lead: lead ? item(lead, 'lead') : null,
  coordinators: coordinators.map((k) => item(k, 'coordinator')),
  serverTime: '2026-12-01T00:00:00.000Z',
});

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const c of [...mounted]) await c(); });

async function render(snapshot: RoleSnapshot | null) {
  const selected: string[] = [];
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const element = (value: RoleSnapshot | null) => React.createElement(SessionRolesContext.Provider, { value },
    React.createElement(WorkspaceTabBar, {
      tabs, activeTabId: 'lead', maxTabs: 8,
      onSelectTab: (id: string) => selected.push(id), onCloseTab: () => {}, onRenameTab: () => {}, onAddTab: () => {}, onReorderTabs: () => {},
    }));
  await act(async () => { root.render(element(snapshot)); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  const rerender = async (value: RoleSnapshot | null) => { await act(async () => { root.render(element(value)); }); };
  const tabEl = (id: string) => container.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
  const icon = (id: string) => tabEl(id).querySelector<HTMLElement>('.workspace-tab-role');
  return { container, selected, rerender, tabEl, icon };
}

// @req FR-MEM-028 AC-1 AC-2 AC-4
test('FR-MEM-028 AC-1 AC-2 AC-4: the lead tab wears a crown and the coordinator tab a hierarchy, right before the name', async () => {
  const bar = await render(roles('key-lead', ['key-coord']));
  const crown = bar.icon('lead')!;
  assert.ok(crown, 'the lead tab has an icon');
  assert.equal(crown.nextElementSibling?.className, 'workspace-tab-name', 'right before the name');
  assert.equal(crown.getAttribute('role'), 'img');
  assert.equal(crown.getAttribute('aria-label'), en['sessionRole.lead.label']);
  assert.equal(crown.getAttribute('title'), en['sessionRole.lead.label']);
  assert.ok(crown.classList.contains('session-role-icon-lead'), 'the --lead colour');
  assert.equal(crown.querySelector('svg')?.getAttribute('aria-hidden'), 'true');
  assert.deepEqual([...crown.querySelectorAll('path')].map((p) => p.getAttribute('d')), [...ICON_GLYPHS.crown.paths]);

  const hierarchy = bar.icon('coord')!;
  assert.equal(hierarchy.nextElementSibling?.className, 'workspace-tab-name');
  assert.equal(hierarchy.getAttribute('aria-label'), en['sessionRole.coordinator.label']);
  assert.ok(hierarchy.classList.contains('session-role-icon-coordinator'), 'the --meta-toggle-fg colour');
  assert.deepEqual([...hierarchy.querySelectorAll('path')].map((p) => p.getAttribute('d')), [...ICON_GLYPHS.hierarchy.paths]);
});

// @req FR-MEM-028 AC-1
test('FR-MEM-028 AC-1: a tab without a role has no icon and no empty place', async () => {
  const before = await render(null);
  const plainHtml = before.tabEl('plain').outerHTML;
  assert.equal(before.icon('lead'), null);
  assert.equal(before.icon('plain'), null);
  const withRoles = await render(roles('key-lead', ['key-coord']));
  assert.equal(withRoles.tabEl('plain').outerHTML, plainHtml);
});

// @req FR-MEM-028 AC-3 AC-8
test('FR-MEM-028 AC-3 AC-8: the tab icon is 12px, smaller than the 14px of the bottom bar, without the bar\'s margin', async () => {
  const bar = await render(roles('key-lead'));
  const svg = bar.icon('lead')!.querySelector('svg')!;
  assert.equal(svg.getAttribute('width'), '12');
  assert.equal(svg.getAttribute('height'), '12');
  assert.equal(bar.icon('lead')!.classList.contains('session-role-icon'), false, 'not the bottom bar\'s 8px left margin');
});

// @req FR-MEM-028 AC-8
test('FR-MEM-028 AC-8: recovery mark, room dot, waiting badge, role icon, name, close - in that order', async () => {
  const busy = { ...tab('busy', 'claude-main', 0), recoveryIcon: { type: 'text', value: '!' }, awaitingInput: true } as never;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(SessionRolesContext.Provider, { value: roles('key-busy') },
      React.createElement(WorkspaceTabBar, {
        tabs: [busy], activeTabId: 'busy', maxTabs: 8, sessionRooms: { 'key-busy': ['ops'] },
        onSelectTab: () => {}, onCloseTab: () => {}, onRenameTab: () => {}, onAddTab: () => {}, onReorderTabs: () => {},
      })));
  });
  mounted.add(async () => { await act(async () => { root.unmount(); }); container.remove(); });
  const order = [...container.querySelector('[data-tab-id="busy"]')!.children].map((el) => el.classList[0]);
  assert.deepEqual(order, [
    'workspace-tab-recovery', 'workspace-tab-room-dot', 'workspace-tab-awaiting', 'workspace-tab-role', 'workspace-tab-name', order[5],
  ]);
  assert.ok(container.querySelector('[data-tab-id="busy"]')!.children[5].classList.contains('workspace-tab-close'), 'the close button last');
});

// @req FR-MEM-028 AC-4
test('FR-MEM-028 AC-4: pressing the icon selects the tab, as pressing the tab does', async () => {
  const bar = await render(roles('key-lead'));
  await act(async () => { bar.icon('lead')!.click(); });
  assert.deepEqual(bar.selected, ['lead']);
});

// @req FR-MEM-028 AC-7
test('FR-MEM-028 AC-7: a new registry moves the icons without a reload', async () => {
  const bar = await render(roles(null));
  assert.equal(bar.icon('coord'), null);
  await bar.rerender(roles('key-coord'));
  assert.equal(bar.icon('coord')?.getAttribute('aria-label'), en['sessionRole.lead.label']);
  await bar.rerender(roles(null, ['key-coord']));
  assert.equal(bar.icon('coord')?.getAttribute('aria-label'), en['sessionRole.coordinator.label']);
  await bar.rerender(roles(null));
  assert.equal(bar.icon('coord'), null);
});

// A double click under jsdom hangs this tab bar (its rename focus), so the order is read from the source.
// @req FR-MEM-028 AC-8
test('FR-MEM-028 AC-8: while a tab is renamed its icon stays before the field', () => {
  const source = readFileSync(new URL('../../src/components/Workspace/WorkspaceTabBar.tsx', import.meta.url), 'utf8');
  const icon = source.indexOf('<TabRoleIcon');
  assert.ok(icon >= 0, 'the tab bar draws the role icon');
  assert.ok(icon < source.indexOf('{isEditing ? ('), 'before the name and before the rename field alike');
});

const css = readFileSync(new URL('../../src/components/Workspace/WorkspaceTabBar.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (selector: string) => {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, `no rule for ${selector}`);
  return css.slice(at, css.indexOf('}', at));
};

// @req FR-MEM-028 AC-6 AC-8
test('FR-MEM-028 AC-6 AC-8: a 12px box that never shrinks, so a short name gives way and the icon does not', () => {
  const box = rule('.workspace-tab-role');
  assert.match(box, /width:\s*12px/);
  assert.match(box, /height:\s*12px/);
  assert.match(box, /flex:\s*none/);
});

// @req FR-MEM-028 AC-8
test('FR-MEM-028 AC-8: the icon appears over 160ms, and at once for a user who asked for less motion', () => {
  assert.match(rule('.workspace-tab-role'), /animation:\s*workspace-tab-role-in 160ms/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.workspace-tab-role\s*\{\s*animation:\s*none;?\s*\}\s*\}/);
});
