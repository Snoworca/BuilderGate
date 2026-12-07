// FR-MEM-013, FR-MEM-014: the role icon at the left end of a session's bottom bar (MetadataRow),
// rendered under jsdom. The grid tile and the tab view both draw this one component, so this covers
// both modes. Runs through test:unit:session-roles (tsx + asset stubs).
// @req FR-MEM-013 FR-MEM-014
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
const { MetadataRow } = await import('../../src/components/MetadataBar/MetadataRow.tsx');
const { SessionRolesContext } = await import('../../src/components/SessionRoles/sessionRolesContext.ts');
const { createGitSummaryStore } = await import('../../src/components/Git/gitSummaryStore.ts');
const { ICON_GLYPHS } = await import('../../src/components/common/iconGlyphs.ts');
type RoleSnapshot = import('../../src/components/SessionRoles/roleTypes.ts').RoleSnapshot;

let width = 0;
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return (this as HTMLElement).dataset.gitRow !== undefined ? width : 0; } });

const tab = {
  id: 'tab-1', sessionId: 's1', sessionKey: 'key-lead', name: 'orchestrator', colorIndex: 0, cwd: '/work/project-a', status: 'idle',
  createdAt: new Date().toISOString(), sortOrder: 0, workspaceId: 'w1', shellType: 'bash',
} as never;

const item = (sessionKey: string, role: 'lead' | 'coordinator') => ({
  sessionKey, role, alias: sessionKey, currentSessionId: null, workspaceId: 'w1', workspaceName: 'A', tabOpen: true,
  registeredBy: { kind: 'session' as const, sessionKey: 'r', alias: 'r' }, registeredAt: '2026-11-30T00:00:00.000Z',
});
const roles = (lead: string | null, coordinators: string[] = []): RoleSnapshot => ({
  lead: lead ? item(lead, 'lead') : null,
  coordinators: coordinators.map((k) => item(k, 'coordinator')),
  serverTime: '2026-11-30T00:00:00.000Z',
});

const repoSummary = {
  repo: true, root: '/work/project-a', subdir: '', branch: 'main', detached: false, head: 'a'.repeat(40),
  upstream: null, ahead: 0, behind: 0, base: null, compare: { ref: 'origin/main' },
  operation: null, counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, paths: 0 }, untrackedScan: 'normal', checkedAt: 1,
};

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const c of [...mounted]) await c(); });

async function render(snapshot: RoleSnapshot | null, props: Record<string, unknown> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const element = (value: RoleSnapshot | null) => React.createElement(SessionRolesContext.Provider, { value }, React.createElement(MetadataRow, { tab, ...props }));
  await act(async () => { root.render(element(snapshot)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  const rerender = async (value: RoleSnapshot | null) => { await act(async () => { root.render(element(value)); }); };
  return { container, cleanup, rerender, row: () => container.firstElementChild as HTMLElement };
}

const nameSpan = (row: HTMLElement) => [...row.children].find((el) => el.textContent === 'orchestrator') as HTMLElement;

// @req FR-MEM-013 AC-1 AC-2 AC-5
test('FR-MEM-013 AC-1 AC-2 AC-5: the lead row shows a gold crown right after the colour bar, before the name', async () => {
  const { row } = await render(roles('key-lead'));
  const [bar, icon] = [...row().children] as HTMLElement[];
  assert.equal(bar.style.width, '4px', 'the colour bar stays first');
  assert.equal(icon.getAttribute('role'), 'img');
  assert.equal(icon.getAttribute('aria-label'), 'Lead session');
  assert.equal(icon.getAttribute('title'), 'Lead session');
  assert.ok(icon.classList.contains('session-role-icon-lead'), 'the colour comes from --lead (SessionRoles.css)');
  const svg = icon.querySelector('svg');
  assert.equal(svg?.getAttribute('aria-hidden'), 'true');
  assert.equal(svg?.getAttribute('width'), '14');
  assert.deepEqual([...icon.querySelectorAll('path')].map((p) => p.getAttribute('d')), [...ICON_GLYPHS.crown.paths]);
  assert.equal(icon.tagName, 'SPAN', 'a status mark, not a button');
  assert.equal(icon.getAttribute('tabindex'), null);
  assert.equal(icon.nextElementSibling, nameSpan(row()), 'the name follows the icon');
  assert.equal(nameSpan(row()).style.marginLeft, '6px');
});

// @req FR-MEM-013 AC-3 AC-5 AC-6
test('FR-MEM-013 AC-3 AC-5 AC-6: a coordinator row shows the hierarchy icon in the toggle grey', async () => {
  const { row } = await render(roles('someone-else', ['key-lead']));
  const icon = row().querySelector('[role="img"]') as HTMLElement;
  assert.equal(icon.getAttribute('aria-label'), 'Coordinator session');
  assert.ok(icon.classList.contains('session-role-icon-coordinator'));
  assert.deepEqual([...icon.querySelectorAll('path')].map((p) => p.getAttribute('d')), [...ICON_GLYPHS.hierarchy.paths]);
  assert.notEqual(icon.getAttribute('aria-label'), en['mcp.session.leader'], 'not the MCP dialog\'s Leader chip');
});

// @req FR-MEM-013 AC-4
test('FR-MEM-013 AC-4: a session without a role draws exactly the row it drew before, and one icon at most', async () => {
  const plain = await render(null);
  const before = plain.container.innerHTML.replace(/\d\d:\d\d/g, 'T');
  await plain.cleanup();
  const none = await render(roles('other', ['another']));
  assert.equal(none.container.innerHTML.replace(/\d\d:\d\d/g, 'T'), before);
  await none.cleanup();
  const both = await render({ ...roles('key-lead'), coordinators: [item('key-lead', 'coordinator')] });
  assert.equal(both.row().querySelectorAll('[role="img"]').length, 1);
  assert.equal(both.row().querySelector('[role="img"]')?.getAttribute('aria-label'), 'Lead session');
});

// @req FR-MEM-014 AC-1 AC-2
test('FR-MEM-014 AC-1 AC-2: a new snapshot moves the icon without a reload', async () => {
  const view = await render(roles(null));
  assert.equal(view.row().querySelector('[role="img"]'), null);
  await view.rerender(roles('key-lead'));
  assert.equal(view.row().querySelector('[role="img"]')?.getAttribute('aria-label'), 'Lead session');
  await view.rerender(roles('new-lead', ['key-lead']));
  assert.equal(view.row().querySelector('[role="img"]')?.getAttribute('aria-label'), 'Coordinator session');
  await view.rerender(roles('new-lead'));
  assert.equal(view.row().querySelector('[role="img"]'), null);
});

// @req FR-MEM-013 AC-7
test('FR-MEM-013 AC-7: with the icon the path folds 20px sooner and the name gives up 20px at the last stage', async () => {
  const store = () => createGitSummaryStore({ fetchSummary: async () => repoSummary as never });
  width = 420; // 400px left without the icon (path shown), 380px with it (path folded).
  const plain = await render(roles(null), { gitStore: store() });
  assert.ok(plain.row().querySelector('.metadata-cwd-path'), 'without a role the path is shown');
  await plain.cleanup();
  const lead = await render(roles('key-lead'), { gitStore: store() });
  assert.equal(lead.row().querySelector('.metadata-cwd-path'), null, 'with the icon the path folds first');
  assert.ok(lead.row().querySelector('[role="img"]'), 'the icon stays');
  await lead.cleanup();

  width = 160; // last stage: the name shrinks.
  const narrowPlain = await render(roles(null), { gitStore: store() });
  const plainMax = parseInt(nameSpan(narrowPlain.row()).style.maxWidth, 10);
  await narrowPlain.cleanup();
  const narrowLead = await render(roles('key-lead'), { gitStore: store() });
  assert.equal(parseInt(nameSpan(narrowLead.row()).style.maxWidth, 10), plainMax - 20);
});
