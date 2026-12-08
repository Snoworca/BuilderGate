// FR-GIT-019, FR-GIT-020, FR-GIT-023, NFR-GIT-003: the repository tree, rendered under jsdom (test:unit:git-viewer).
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
const { GitRepoTree } = await import('../../src/components/Git/GitRepoTree.tsx');
const { repoTreeRows, treeLimitsText, repoNodeMenu } = await import('../../src/components/Git/gitRepoTreeModel.ts');

const win = document.defaultView as Window & typeof globalThis;
const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const c of [...mounted]) await c(); });
async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return { container, root, cleanup };
}
const key = (el: Element, k: string, shiftKey = false) => act(async () => { el.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true })); });
const mouse = (el: Element, type: string) => act(async () => { el.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
const menuItems = () => [...document.querySelectorAll('.context-menu-item')] as HTMLElement[];
const menuItem = (label: string) => menuItems().find((e) => (e.textContent ?? '').includes(label));

const TREE = {
  root: 'D:/work/app', limits: ['time'], checkedAt: 1,
  nodes: [
    { path: 'libs/a', kind: 'submodule', parent: '', name: 'a', condition: 'ready' },
    { path: 'libs/b', kind: 'submodule', parent: '', name: 'b', condition: 'uninitialized' },
    { path: 'tools/x', kind: 'nested', parent: '', condition: 'ready' },
  ],
} as const;
const STATES = new Map([['libs/a', { path: 'libs/a', condition: 'ready', branch: null, detached: true, head: 'c'.repeat(40), recorded: 'd'.repeat(40), differs: true, changes: true, untracked: false, conflicted: false }]]);
function setup(target = '') {
  const calls: unknown[] = [];
  const rows = repoTreeRows(TREE as never, STATES as never, { name: 'app', branch: 'main' });
  const p = {
    sessionId: 's1', rows, target, limits: treeLimitsText([...TREE.limits]),
    onPick: (path: string) => calls.push(['pick', path]),
    onRescan: () => calls.push('rescan'),
    menuFor: (row: (typeof rows)[number]) => repoNodeMenu({ row, tree: TREE as never, onOpen: (p2) => calls.push(['open', p2]), onSubmodules: (s) => calls.push(s) }),
  };
  return { calls, p };
}
const node = (path: string) => document.querySelector(`[role="treeitem"][data-path="${path}"]`) as HTMLElement;

// @req FR-GIT-019
test('FR-GIT-019 AC-2, AC-3, AC-5, FR-GIT-023 AC-2, AC-3: the session repository and its nodes with badges, HEAD and states; what cannot be picked says why', async () => {
  const { calls, p } = setup();
  await render(React.createElement(GitRepoTree, p));
  const tree = document.querySelector('[role="tree"]') as HTMLElement;
  assert.equal(tree.getAttribute('aria-label'), 'Repository tree');
  assert.deepEqual([...tree.querySelectorAll('[role="treeitem"]')].map((e) => e.getAttribute('aria-level')), ['1', '2', '2', '2']);
  assert.equal(node('').getAttribute('aria-selected'), 'true', 'the target');
  assert.equal(node('libs/a').getAttribute('aria-label'), 'libs/a, Submodule, ccccccc, not at the recorded commit, changes');
  assert.match(node('libs/a').textContent ?? '', /Submodule/);
  assert.match(node('tools/x').textContent ?? '', /Nested repository/);
  assert.equal(node('libs/b').getAttribute('aria-disabled'), 'true');
  assert.match(node('libs/b').title, /Initialize it from the node menu/, 'AC-5: the tooltip');
  assert.match(document.body.textContent ?? '', /Found only part\. Limits reached: 2 seconds/, 'FR-GIT-023 AC-2');
  await mouse(node('libs/b'), 'click');
  await mouse(node('libs/a'), 'click');
  const rescan = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Find again') as HTMLButtonElement;
  await act(async () => { rescan.click(); });
  assert.deepEqual(calls, [['pick', 'libs/a'], 'rescan']);
});

// @req NFR-GIT-003
test('NFR-GIT-003 AC-3: a node path with a space still gives the active row a single id', async () => {
  const tree = { ...TREE, nodes: [{ path: 'my libs/a', kind: 'submodule', parent: '', name: 'a', condition: 'ready' }] };
  const rows = repoTreeRows(tree as never, new Map() as never, { name: 'app', branch: 'main' });
  await render(React.createElement(GitRepoTree, { ...setup().p, rows, target: 'my libs/a' }));
  const t = document.querySelector('[role="tree"]') as HTMLElement;
  const id = node('my libs/a').id;
  assert.doesNotMatch(id, /\s/);
  await key(t, 'End');
  assert.equal(t.getAttribute('aria-activedescendant'), id);
});

// @req NFR-GIT-003
test('NFR-GIT-003 AC-3, FR-GIT-024 AC-1: the keys move and pick; Shift+F10 opens the node menu', async () => {
  const { calls, p } = setup('libs/a');
  await render(React.createElement(GitRepoTree, p));
  const tree = document.querySelector('[role="tree"]') as HTMLElement;
  await key(tree, 'ArrowDown');
  assert.equal(tree.getAttribute('aria-activedescendant'), node('').id);
  await key(tree, 'End');
  assert.equal(tree.getAttribute('aria-activedescendant'), node('tools/x').id);
  await key(tree, 'Enter');
  assert.deepEqual(calls.splice(0), [['pick', 'tools/x']]);
  await key(tree, 'Home');
  await key(tree, 'F10', true);
  assert.deepEqual(menuItems().map((e) => e.textContent), ['Go to the session repository', 'Initialize and update all submodules']);
  await act(async () => { menuItem('Initialize and update all submodules')!.click(); });
  assert.deepEqual(calls.splice(0), [{ repo: '', all: true }]);
  await mouse(node('libs/b'), 'contextmenu');
  assert.deepEqual(menuItems().map((e) => e.textContent), ['Initialize and fetch']);
});
