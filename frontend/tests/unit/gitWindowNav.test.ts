// FR-GIT-015, FR-GIT-017, FR-GIT-019, FR-GIT-020, NFR-GIT-003: the Git window's branch area, repository tree and target repository (test:unit:git-viewer).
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
const { GitWindow } = await import('../../src/components/Git/GitWindow.tsx');
const { createGitSummaryStore, gitSummaryKey } = await import('../../src/components/Git/gitSummaryStore.ts');
const { useGitSummary } = await import('../../src/components/Git/useGitSummary.ts');
const { createGitWindowKeep, disposeGitWindowKeep } = await import('../../src/components/Git/gitWindowKeep.ts');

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
const wait = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const mouse = (el: Element, type: string) => act(async () => { el.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });

const repoSummary = (root: string, branch: string) => ({
  repo: true, root, subdir: '', branch, detached: false, head: 'a'.repeat(40), upstream: null, ahead: 0, behind: 0,
  base: null, compare: { ref: 'origin/main' }, operation: null, counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, paths: 0 }, untrackedScan: 'normal', checkedAt: 1,
});
const NODE_KEY = gitSummaryKey('s1', 'libs/a');
function setup(nodes: unknown[] = [{ path: 'libs/a', kind: 'submodule', parent: '', name: 'a', condition: 'ready' }]) {
  const keys: string[] = [];
  const store = createGitSummaryStore({ fetchSummary: async (key: string) => { keys.push(key); return (key === NODE_KEY ? repoSummary('C:/work/app/libs/a', 'sub-main') : repoSummary('C:/work/app', 'main')) as never; } });
  const calls: string[] = [];
  const state = { condition: 'ready' };
  const c = {
    calls,
    log: async (_s: string, _q: unknown, _sig: unknown, repo?: string) => { calls.push(`log:${repo ?? ''}`); return { commits: [], hasMore: false, shallow: false, noCommits: true, sessions: [] }; },
    status: async (_s: string, _sig: unknown, repo?: string) => { calls.push(`status:${repo ?? ''}`); return { summary: {}, files: [], truncated: false }; },
    commit: async () => ({ sha: 'x', parents: [], author: 'a', email: '', time: 1, committer: 'a', refs: [], message: 'm', files: [], truncated: false }),
    compare: async () => ({ base: { ref: 'b', sha: 'b' }, mergeBase: 'm', commits: [], files: [], add: 0, del: 0, fetchedAt: null, truncated: false }),
    diff: async () => ({ inputs: { old: { id: null }, new: { id: null } }, hunks: [], truncated: false }),
    summary: async () => repoSummary('C:/work/app', 'main'),
    branches: async (_s: string, _sig: unknown, repo?: string) => {
      calls.push(`branches:${repo ?? ''}`);
      return { head: { branch: 'main', detached: false, sha: 'a'.repeat(40) }, local: [
        { name: 'main', ref: 'refs/heads/main', sha: 'a'.repeat(40), subject: 'm', time: 1, current: true, upstream: null, worktree: null },
        { name: 'feat', ref: 'refs/heads/feat', sha: 'f'.repeat(40), subject: 'f', time: 1, current: false, upstream: null, worktree: null },
      ], remote: [] };
    },
    repos: async (_s: string, rescan: boolean) => { calls.push(`repos:${rescan}`); return { root: 'C:/work/app', nodes, limits: [], checkedAt: 1 }; },
    repoStates: async () => { calls.push('states'); return { nodes: (nodes as Array<{ path: string }>).map((n) => ({ path: n.path, condition: state.condition, branch: 'sub-main', detached: false, head: 'b'.repeat(40), changes: false, untracked: false, conflicted: false })), checkedAt: 1 }; },
    switchCheck: async (_s: string, ref: string | null) => { calls.push(`switchCheck:${ref}`); return { head: { ref: 'refs/heads/main', sha: 'a'.repeat(40) }, target: null, changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, total: 0 }, submodules: [], operation: 'merge', detachedUnreachable: false, agents: [], token: 't' }; },
  };
  return { store, c, keys, calls, state };
}
const props = (s: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) => ({
  sessionId: 's1', sessionName: 'claude', store: s.store, client: s.c as never, cascade: 0, onMinimize: () => {}, onClose: () => {}, onFocus: () => {},
  readOutsideSetting: async () => null, ...extra,
});
const title = () => (document.querySelector('.window-dialog-title, [role="dialog"] h2, [role="dialog"]') as HTMLElement).textContent ?? '';
const treeNode = (path: string) => document.querySelector(`[role="treeitem"][data-path="${path}"]`) as HTMLElement;

// @req FR-GIT-015
// @req FR-GIT-019
test('FR-GIT-015 AC-1, FR-GIT-019 AC-2, AC-4: the branch area is on the left; the repository tree only when there are nodes, its states read while it shows', async () => {
  const none = setup([]);
  const r = await render(React.createElement(GitWindow, props(none)));
  await wait(20);
  assert.ok(document.querySelector('[role="tree"][aria-label="Branches"]'), 'the branch area');
  assert.equal(document.querySelector('[role="tree"][aria-label="Repository tree"]'), null, 'no tree without nodes');
  assert.ok(none.calls.includes('repos:true'), 'FR-GIT-023 AC-7: found when the window opens');
  assert.ok(!none.calls.includes('states'), 'no states without a tree');
  await r.cleanup();
  const some = setup();
  await render(React.createElement(GitWindow, props(some)));
  await wait(20);
  assert.ok(document.querySelector('[role="tree"][aria-label="Repository tree"]'));
  assert.ok(some.calls.includes('states'));
  const n = some.calls.filter((x) => x === 'states').length;
  await act(async () => { ([...document.querySelectorAll('button')].find((b) => b.textContent === 'Find again') as HTMLButtonElement).click(); });
  await wait(20);
  assert.ok(some.calls.filter((x) => x === 'repos:true').length >= 2, 'Find again searches again');
  assert.ok(some.calls.filter((x) => x === 'states').length > n, 'and reads the states');
});

// @req FR-GIT-020
test('FR-GIT-020 AC-1, AC-3, AC-4: a picked node is the target of the title, the reads and the branches, with its own summary; a new open request returns to the session repository', async () => {
  const s = setup();
  const r = await render(React.createElement(GitWindow, props(s, { request: { target: 'auto', nonce: 1 } })));
  await wait(20);
  assert.match(title(), /Git · app/);
  await mouse(treeNode('libs/a'), 'click');
  await wait(30);
  assert.match(document.body.textContent ?? '', /Git · app\/libs\/a/, 'AC-1: the title holds the path');
  assert.match(document.body.textContent ?? '', /claude · sub-main/);
  assert.ok(s.keys.includes(NODE_KEY), 'AC-4: a summary per (session, node)');
  assert.ok(s.calls.includes('log:libs/a'), 'the graph reads the node');
  assert.ok(s.calls.includes('branches:libs/a'), 'FR-GIT-020 AC-7: the branches of the node');
  assert.equal(treeNode('libs/a').getAttribute('aria-selected'), 'true');
  await act(async () => { r.root.render(React.createElement(GitWindow, props(s, { request: { target: 'auto', nonce: 2 } }))); });
  await wait(30);
  assert.doesNotMatch(document.body.textContent ?? '', /Git · app\/libs\/a/, 'AC-3: back to the session repository');
  assert.equal(treeNode('').getAttribute('aria-selected'), 'true');
});

// @req FR-GIT-020
test('FR-GIT-020 AC-5: a node that is gone returns the window to the session repository and says so', async () => {
  const s = setup();
  await render(React.createElement(GitWindow, props(s)));
  await wait(20);
  await mouse(treeNode('libs/a'), 'click');
  await wait(30);
  assert.match(document.body.textContent ?? '', /Git · app\/libs\/a/);
  s.state.condition = 'gone';
  await act(async () => { ([...document.querySelectorAll('button')].find((b) => b.textContent === 'Find again') as HTMLButtonElement).click(); });
  await wait(30);
  assert.doesNotMatch(document.body.textContent ?? '', /Git · app\/libs\/a/);
  assert.match(document.body.textContent ?? '', /libs\/a can no longer be opened, so the window shows the session repository again/);
});

// @req FR-GIT-017
test('FR-GIT-017 AC-1: Switch branch from the chip menu opens a picker of the local branches with a filter', async () => {
  const s = setup([]);
  await render(React.createElement(GitWindow, props(s, { request: { target: 'switch', nonce: 1 } })));
  await wait(40);
  const picker = document.querySelector('.git-ask') as HTMLElement;
  assert.ok(picker, 'the picker is open');
  assert.ok(picker.querySelector('input[aria-label="Filter branches"]'));
  const options = [...picker.querySelectorAll('[role="option"]')].map((e) => e.textContent);
  assert.deepEqual(options, ['feat'], 'the other local branches');
  await act(async () => { (picker.querySelector('[role="option"]') as HTMLElement).click(); });
  await act(async () => { ([...picker.querySelectorAll('button')].find((b) => b.textContent === 'Switch') as HTMLButtonElement).click(); });
  await wait(30);
  assert.ok(s.calls.includes('switchCheck:refs/heads/feat'));
  assert.match((document.querySelector('.git-ask') as HTMLElement).textContent ?? '', /merge is in progress/, 'the check answers in the window');
});

// @req FR-GIT-020
test('FR-GIT-020 AC-4: a summary hook given a new key never shows the previous key\'s summary', async () => {
  const store = createGitSummaryStore({ fetchSummary: async (key: string) => repoSummary(key === NODE_KEY ? 'C:/node' : 'C:/session', 'b') as never });
  const seen: string[] = [];
  function Probe({ id }: { id: string }) {
    const s = useGitSummary(id, { visible: true, running: false, mode: 'window', store });
    seen.push(`${id === NODE_KEY ? 'node' : 'session'}=${s.summary?.repo ? s.summary.root : '-'}`);
    return null;
  }
  const r = await render(React.createElement(Probe, { id: 's1' }));
  await wait(10);
  assert.ok(seen.includes('session=C:/session'));
  await act(async () => { r.root.render(React.createElement(Probe, { id: NODE_KEY })); });
  await wait(10);
  assert.ok(!seen.includes('node=C:/session'), seen.join(' '));
  assert.ok(seen.includes('node=C:/node'));
});

// @req NFR-GIT-003
test('NFR-GIT-003 AC-4: on a phone the branches and the tree open as their own step, and back returns', async () => {
  const s = setup();
  await render(React.createElement(GitWindow, props(s, { mobile: true })));
  await wait(20);
  const shell = () => document.querySelector('.git-mobile') as HTMLElement;
  const nav = () => shell().querySelector('[data-pane="nav"]') as HTMLElement;
  assert.equal(nav().hidden, true);
  await act(async () => { (shell().querySelector('button[data-nav]') as HTMLButtonElement).click(); });
  assert.equal(shell().getAttribute('data-step'), '1');
  assert.equal(nav().hidden, false);
  assert.ok(nav().querySelector('[role="tree"][aria-label="Repository tree"]'));
  await act(async () => { win.history.back(); await new Promise((res) => setTimeout(res, 30)); });
  assert.equal(shell().getAttribute('data-step'), '0');
  assert.equal(nav().hidden, true);
});

// @req NFR-GIT-003
test('NFR-GIT-003 AC-4: on a phone the branch button also works from the diff step, and back then returns to the graph', async () => {
  const s = setup();
  const store = createGitSummaryStore({ fetchSummary: async () => ({ ...repoSummary('C:/work/app', 'main'), counts: { staged: 0, unstaged: 1, untracked: 0, conflicted: 0, paths: 1 } }) as never });
  (s.c as Record<string, unknown>).status = async () => ({ summary: {}, truncated: false, files: [{ path: 'a.txt', kind: 'M', area: 'unstaged', add: 1, del: 0, binary: false, inputs: { old: { id: 'o' }, new: { id: 'n' } } }] });
  await render(React.createElement(GitWindow, props(s, { mobile: true, store })));
  await wait(30);
  const shell = () => document.querySelector('.git-mobile') as HTMLElement;
  const nav = () => shell().querySelector('[data-pane="nav"]') as HTMLElement;
  const navButton = () => shell().querySelector('button[data-nav]') as HTMLButtonElement;
  await act(async () => { (shell().querySelector('.git-file') as HTMLElement).click(); });
  assert.equal(shell().getAttribute('data-step'), '2', 'the diff step');
  await act(async () => { navButton().click(); await new Promise((res) => setTimeout(res, 30)); });
  assert.equal(shell().getAttribute('data-step'), '1');
  assert.equal(nav().hidden, false, 'the branches and the tree show');
  assert.equal(navButton().getAttribute('aria-pressed'), 'true');
  await act(async () => { win.history.back(); await new Promise((res) => setTimeout(res, 30)); });
  assert.equal(shell().getAttribute('data-step'), '0');
  assert.equal(nav().hidden, true);
});

// @req FR-GIT-014
// @req FR-GIT-015
// @req FR-GIT-019
test('FR-GIT-014 AC-5, FR-GIT-015 AC-6, FR-GIT-019 AC-4: with the main tab hidden the window reads no branches and no tree states; back in view it reads at once', async () => {
  const s = setup();
  await render(React.createElement(GitWindow, props(s)));
  await wait(20);
  const count = (p: string) => s.calls.filter((x) => x.startsWith(p)).length;
  const setHidden = async (hidden: boolean) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    await act(async () => { document.dispatchEvent(new win.Event('visibilitychange')); });
  };
  try {
    await setHidden(true);
    const branches = count('branches');
    const states = count('states');
    await wait(3300);
    assert.equal(count('branches'), branches, 'no branch reads while hidden');
    assert.equal(count('states'), states, 'no state reads while hidden');
    await setHidden(false);
    await wait(20);
    assert.ok(count('branches') > branches, 'the branches are read at once when shown');
    assert.ok(count('states') > states, 'and the tree states');
  } finally {
    delete (document as { visibilityState?: unknown }).visibilityState;
  }
});

// @req FR-GIT-019
test('FR-GIT-019 AC-3: the session repository row follows the session branch', async () => {
  const s = setup();
  let branch = 'main';
  const store = createGitSummaryStore({ fetchSummary: async (key: string) => (key === NODE_KEY ? repoSummary('C:/work/app/libs/a', 'sub-main') : repoSummary('C:/work/app', branch)) as never });
  await render(React.createElement(GitWindow, props(s, { store })));
  await wait(20);
  assert.match(treeNode('').textContent ?? '', /main/);
  branch = 'feat';
  await act(async () => { store.refresh('s1'); });
  await wait(20);
  assert.match(treeNode('').textContent ?? '', /feat/);
  assert.match(treeNode('').getAttribute('aria-label') ?? '', /feat/);
});

// @req FR-GIT-017
test('FR-GIT-017 AC-1: a Switch branch request opens the picker once, even when the window is drawn again', async () => {
  const s = setup([]);
  const request = { target: 'switch', nonce: 9 };
  const first = await render(React.createElement(GitWindow, props(s, { request })));
  await wait(40);
  const picker = document.querySelector('.git-ask') as HTMLElement;
  assert.ok(picker, 'the picker opens');
  await act(async () => { ([...picker.querySelectorAll('button')].find((b) => b.textContent === 'Cancel') as HTMLButtonElement).click(); });
  await wait(10);
  assert.ok(!document.querySelector('.git-ask'), 'Cancel closed it');
  await first.cleanup();
  await render(React.createElement(GitWindow, props(s, { request })));
  await wait(40);
  assert.ok(!document.querySelector('.git-ask'), 'not again for the same request');
});

// @req FR-GIT-020
test('FR-GIT-020 AC-3: the picked node stays while the window is open, though it is drawn again (minimized, another workspace, the tray); a new open request returns to the session repository', async () => {
  const s = setup();
  const keep = createGitWindowKeep();
  try {
    const request = { target: 'auto', nonce: 1 };
    const first = await render(React.createElement(GitWindow, props(s, { request, keep })));
    await wait(20);
    await mouse(treeNode('libs/a'), 'click');
    await wait(30);
    assert.match(document.body.textContent ?? '', /Git · app\/libs\/a/);
    await first.cleanup();
    const again = await render(React.createElement(GitWindow, props(s, { request, keep })));
    await wait(30);
    assert.match(document.body.textContent ?? '', /Git · app\/libs\/a/, 'the node is still the target');
    assert.equal(treeNode('libs/a').getAttribute('aria-selected'), 'true');
    await again.cleanup();
    await render(React.createElement(GitWindow, props(s, { request: { target: 'auto', nonce: 2 }, keep })));
    await wait(30);
    assert.doesNotMatch(document.body.textContent ?? '', /Git · app\/libs\/a/, 'a chip request returns to the session repository');
  } finally {
    disposeGitWindowKeep(keep);
  }
});

// @req FR-GIT-023
test('FR-GIT-023 AC-7: Follow after the session moved to another repository finds the tree again and returns to the session repository', async () => {
  const s = setup();
  let moved = false;
  const store = createGitSummaryStore({ fetchSummary: async (key: string) => (moved ? repoSummary('C:/work/other', 'dev') : key === NODE_KEY ? repoSummary('C:/work/app/libs/a', 'sub-main') : repoSummary('C:/work/app', 'main')) as never });
  await render(React.createElement(GitWindow, props(s, { store, cwd: 'C:/work/other' })));
  await wait(20);
  await mouse(treeNode('libs/a'), 'click');
  await wait(30);
  assert.match(document.body.textContent ?? '', /Git · app\/libs\/a/);
  const scans = s.calls.filter((x) => x === 'repos:true').length;
  moved = true;
  await act(async () => { store.refresh(NODE_KEY); });
  await wait(20);
  const follow = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Follow') as HTMLButtonElement;
  assert.ok(follow, 'the moved banner offers Follow');
  await act(async () => { follow.click(); });
  await wait(30);
  assert.ok(s.calls.filter((x) => x === 'repos:true').length > scans, 'the tree is found again');
  assert.doesNotMatch(document.body.textContent ?? '', /Git · app\/libs\/a/, 'back to the session repository');
});

// @req FR-GIT-020
test('FR-GIT-020 AC-3: the request a window was opened with is not applied again when the window is drawn again with the same request (the tray)', async () => {
  const s = setup([]);
  let compares = 0;
  (s.c as Record<string, unknown>).compare = async () => { compares += 1; return { base: { ref: 'b', sha: 'b' }, mergeBase: 'm', commits: [], files: [], add: 0, del: 0, fetchedAt: null, truncated: false }; };
  const keep = createGitWindowKeep();
  try {
    const request = { target: 'compare', nonce: 1 };
    const first = await render(React.createElement(GitWindow, props(s, { request, keep })));
    await wait(30);
    assert.ok(compares > 0, 'the chip request opened the comparison');
    await first.cleanup();
    const seen = compares;
    await render(React.createElement(GitWindow, props(s, { request, keep })));
    await wait(30);
    assert.equal(compares, seen, 'restored, the window does not compare again on its own');
  } finally {
    disposeGitWindowKeep(keep);
  }
});

// @req FR-GIT-015
test('FR-GIT-015 AC-1: the left column has a splitter to the body that resizes it by drag and arrow keys, within bounds, and a double click restores 220 px', async () => {
  const s = setup([]);
  await render(React.createElement(GitWindow, props(s)));
  await wait(20);
  const nav = document.querySelector('nav.git-nav') as HTMLElement;
  const handle = document.querySelector(`[role="separator"][aria-label="${en['git.window.navSplitter']}"]`) as HTMLElement;
  assert.ok(handle, 'FR-GIT-015 AC-1: the left column has a splitter');
  assert.equal(handle.getAttribute('aria-orientation'), 'vertical');
  assert.equal(handle.previousElementSibling, nav, 'FR-GIT-015 AC-1: between the left column and the body');
  assert.equal(handle.getAttribute('aria-valuenow'), '220');
  assert.equal(nav.style.width, '220px');
  const key = (k: string) => act(async () => { handle.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); });
  await key('ArrowRight');
  assert.equal(nav.style.width, '236px', 'FR-GIT-015 AC-1: ArrowRight widens by 16 px');
  await key('ArrowLeft');
  await key('ArrowLeft');
  assert.equal(nav.style.width, '204px');
  for (let i = 0; i < 10; i += 1) await key('ArrowLeft');
  assert.equal(nav.style.width, '160px', 'FR-GIT-015 AC-1: not narrower than 160 px');
  assert.equal(handle.getAttribute('aria-valuenow'), '160');
  const pointer = (type: string, clientX = 0) => act(async () => { handle.dispatchEvent(new win.MouseEvent(type, { bubbles: true, clientX })); });
  await pointer('pointerdown', 160);
  await pointer('pointermove', 300);
  assert.equal(nav.style.width, '300px', 'FR-GIT-015 AC-1: a drag follows the pointer');
  // jsdom lays nothing out: the row counts as 1000 px, so the body keeps 250 + 6 + 270 px and the splitter 6 px.
  await pointer('pointermove', 10_000);
  assert.equal(nav.style.width, '468px', 'FR-GIT-015 AC-1: the body keeps its minimum width');
  await pointer('pointerup');
  await pointer('pointermove', 200);
  assert.equal(nav.style.width, '468px', 'a released drag no longer follows the pointer');
  await act(async () => { handle.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true })); });
  assert.equal(nav.style.width, '220px', 'FR-GIT-015 AC-1: a double click restores the default width');
});

// @req FR-GIT-015
test('FR-GIT-015 AC-1: with the repository tree, a splitter between the tree and the branch area resizes the tree by drag and arrow keys; a double click restores it', async () => {
  const none = setup([]);
  const r = await render(React.createElement(GitWindow, props(none)));
  await wait(20);
  assert.equal(document.querySelector(`[role="separator"][aria-label="${en['git.tree.splitter']}"]`), null, 'FR-GIT-015 AC-1: no tree, no splitter');
  await r.cleanup();
  const s = setup();
  await render(React.createElement(GitWindow, props(s)));
  await wait(20);
  const repos = document.querySelector('section.git-repos') as HTMLElement;
  const handle = document.querySelector(`[role="separator"][aria-label="${en['git.tree.splitter']}"]`) as HTMLElement;
  assert.ok(handle, 'FR-GIT-015 AC-1: the tree has a splitter');
  assert.equal(handle.getAttribute('aria-orientation'), 'horizontal');
  assert.equal(handle.previousElementSibling, repos, 'FR-GIT-015 AC-1: between the tree and the branch area');
  assert.equal(handle.nextElementSibling?.classList.contains('git-branches'), true);
  assert.equal(repos.style.height, '', 'the default height is the stylesheet\'s');
  const key = (k: string) => act(async () => { handle.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); });
  // jsdom lays nothing out: the tree starts at its 60 px floor.
  await key('ArrowDown');
  assert.equal(repos.style.height, '76px', 'FR-GIT-015 AC-1: ArrowDown grows the tree by 16 px');
  await key('ArrowUp');
  await key('ArrowUp');
  assert.equal(repos.style.height, '60px', 'FR-GIT-015 AC-1: not lower than 60 px');
  const pointer = (type: string, clientY = 0) => act(async () => { handle.dispatchEvent(new win.MouseEvent(type, { bubbles: true, clientY })); });
  await pointer('pointerdown', 100);
  await pointer('pointermove', 200);
  assert.equal(repos.style.height, '160px', 'FR-GIT-015 AC-1: a drag follows the pointer');
  // The column counts as 600 px: the branch area keeps 120 px and the splitter 6 px.
  await pointer('pointermove', 10_000);
  assert.equal(repos.style.height, '474px', 'FR-GIT-015 AC-1: the branch area keeps its minimum height');
  await pointer('pointerup');
  await act(async () => { handle.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true })); });
  assert.equal(repos.style.height, '', 'FR-GIT-015 AC-1: a double click restores the default height');
});

// @req FR-GIT-015
test('FR-GIT-015 AC-1: the phone layout has no splitter in the left column', async () => {
  const s = setup();
  await render(React.createElement(GitWindow, props(s, { mobile: true })));
  await wait(20);
  assert.equal(document.querySelector(`[role="separator"][aria-label="${en['git.window.navSplitter']}"]`), null);
  assert.equal(document.querySelector(`[role="separator"][aria-label="${en['git.tree.splitter']}"]`), null);
  assert.equal((document.querySelector('section.git-repos') as HTMLElement | null)?.style.height ?? '', '');
});

/** Stands in for the ResizeObserver of jsdom, which lays nothing out: `fire` reports a new size. */
function observeSizes() {
  const g = globalThis as unknown as Record<string, unknown>;
  const before = g.ResizeObserver;
  const callbacks = new Set<() => void>();
  g.ResizeObserver = class {
    private cb: () => void;
    constructor(cb: () => void) { this.cb = cb; }
    observe() { callbacks.add(this.cb); }
    unobserve() {}
    disconnect() { callbacks.delete(this.cb); }
  };
  return {
    fire: () => act(async () => { for (const cb of [...callbacks]) cb(); }),
    restore: () => { g.ResizeObserver = before; },
  };
}
const sized = (el: Element, prop: 'clientWidth' | 'clientHeight', value: number) => Object.defineProperty(el, prop, { configurable: true, value });

// @req FR-GIT-015
test('FR-GIT-015 AC-1: a narrower window narrows the left column again so the body keeps its minimum width; aria-valuemax is the current ceiling', async () => {
  const sizes = observeSizes();
  try {
    const s = setup([]);
    await render(React.createElement(GitWindow, props(s)));
    await wait(20);
    const main = document.querySelector('.git-window-main') as HTMLElement;
    const nav = document.querySelector('nav.git-nav') as HTMLElement;
    const handle = document.querySelector(`[role="separator"][aria-label="${en['git.window.navSplitter']}"]`) as HTMLElement;
    sized(main, 'clientWidth', 1400);
    await sizes.fire();
    assert.equal(handle.getAttribute('aria-valuemax'), '868', 'FR-GIT-015 AC-1: 1400 - 526 - 6');
    await act(async () => { handle.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, clientX: 220 })); });
    await act(async () => { handle.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, clientX: 700 })); });
    await act(async () => { handle.dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true })); });
    assert.equal(nav.style.width, '700px');
    sized(main, 'clientWidth', 900);
    await sizes.fire();
    assert.equal(nav.style.width, '368px', 'FR-GIT-015 AC-1: the body keeps 526 px in a narrower window');
    assert.equal(handle.getAttribute('aria-valuenow'), '368');
    assert.equal(handle.getAttribute('aria-valuemax'), '368');
    sized(main, 'clientWidth', 1400);
    await sizes.fire();
    assert.equal(nav.style.width, '700px', 'the width set by hand comes back in a wider window');
  } finally {
    sizes.restore();
  }
});

// @req FR-GIT-015
test('FR-GIT-015 AC-1: a lower window lowers the repository tree again so its splitter and the branch area stay', async () => {
  const sizes = observeSizes();
  try {
    const s = setup();
    await render(React.createElement(GitWindow, props(s)));
    await wait(20);
    const nav = document.querySelector('nav.git-nav') as HTMLElement;
    const repos = document.querySelector('section.git-repos') as HTMLElement;
    const handle = document.querySelector(`[role="separator"][aria-label="${en['git.tree.splitter']}"]`) as HTMLElement;
    sized(nav, 'clientHeight', 800);
    await sizes.fire();
    await act(async () => { handle.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, clientY: 60 })); });
    await act(async () => { handle.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, clientY: 500 })); });
    await act(async () => { handle.dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true })); });
    assert.equal(repos.style.height, '500px');
    sized(nav, 'clientHeight', 400);
    await sizes.fire();
    assert.equal(repos.style.height, '274px', 'FR-GIT-015 AC-1: 400 - branch area 120 - splitter 6');
    assert.equal(handle.getAttribute('aria-valuenow'), '274');
    sized(nav, 'clientHeight', 800);
    await sizes.fire();
    assert.equal(repos.style.height, '500px', 'the height set by hand comes back in a higher window');
  } finally {
    sizes.restore();
  }
});

// @req FR-GIT-015
test('FR-GIT-015 AC-1: in the window the tree draws no border of its own under it; its splitter is the line', () => {
  const css = readFileSync(new URL('../../src/components/Git/gitViewer.css', import.meta.url), 'utf8');
  assert.match(css, /\.git-window-main \.git-repos\s*\{[^}]*border-bottom:\s*0/);
});
