// FR-GIT-015 ~ FR-GIT-017, NFR-GIT-003: the branch area, rendered under jsdom (test:unit:git-viewer).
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
const { GitBranchPanel } = await import('../../src/components/Git/GitBranchPanel.tsx');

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
const key = (el: Element, k: string, shiftKey = false) => act(async () => { el.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true })); });
const mouse = (el: Element, type: string) => act(async () => { el.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
const typeInto = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
});
const menuItems = () => [...document.querySelectorAll('.context-menu-item')] as HTMLElement[];
const menuItem = (label: string) => menuItems().find((e) => (e.textContent ?? '').includes(label));

const sha = (c: string) => c.repeat(40);
const local = (name: string, over: Record<string, unknown> = {}) => ({ name, ref: `refs/heads/${name}`, sha: sha('a'), subject: `on ${name}`, time: 1_700_000_000, current: false, upstream: null, worktree: null, ...over });
const remote = (name: string, over: Record<string, unknown> = {}) => ({ name, ref: `refs/remotes/${name}`, sha: sha('b'), subject: `on ${name}`, time: 1_700_000_000, ...over });
const LIST = {
  head: { branch: 'main', detached: false, sha: sha('a') },
  local: [
    local('feat/a'), local('feat/b/c'),
    local('main', { current: true, upstream: { ref: 'refs/remotes/origin/main', name: 'origin/main', gone: false, ahead: 2, behind: 1 } }),
    local('old', { upstream: { ref: 'refs/remotes/origin/old', name: 'origin/old', gone: true, ahead: 0, behind: 0 } }),
    local('wt', { worktree: 'D:/w/wt' }),
  ],
  remote: [remote('origin/feat/a'), remote('origin/main', { remoteDefault: true })],
};
function handlers() {
  const calls: string[] = [];
  return {
    calls,
    onSwitch: (ref: string) => calls.push(`switch:${ref}`),
    onNewBranch: (s: { start: string; label: string; tracks: string | null }) => calls.push(`new:${s.start}:${s.label}:${s.tracks}`),
    onDelete: (b: { name: string }) => calls.push(`delete:${b.name}`),
    onDeleteRemote: (b: { name: string }) => calls.push(`deleteRemote:${b.name}`),
  };
}
const props = (h: ReturnType<typeof handlers>, over: Record<string, unknown> = {}) => ({ sessionId: 's1', list: LIST, error: null, readOnly: false, ...h, ...over });
const row = (k: string) => document.querySelector(`[role="treeitem"][data-key="${k}"]`) as HTMLElement;

// @req FR-GIT-015
test('FR-GIT-015 AC-2: a row shows its upstream with the ahead and behind counts, even when both are 0', async () => {
  const h = handlers();
  const list = { ...LIST, local: [
    local('main', { current: true, upstream: { ref: 'refs/remotes/origin/main', name: 'origin/main', gone: false, ahead: 0, behind: 0 } }),
    local('dev', { upstream: { ref: 'refs/remotes/origin/dev', name: 'origin/dev', gone: false, ahead: 2, behind: 1 } }),
  ] };
  await render(React.createElement(GitBranchPanel, props(h, { list })));
  assert.match(row('local:refs/heads/main').textContent ?? '', /origin\/main ↑0 ↓0/);
  assert.match(row('local:refs/heads/dev').textContent ?? '', /origin\/dev ↑2 ↓1/);
});

// @req FR-GIT-015
test('FR-GIT-015 AC-1 ~ AC-5: local and remote groups, folders, the fetch note and each row\'s states', async () => {
  const h = handlers();
  await render(React.createElement(GitBranchPanel, props(h)));
  const tree = document.querySelector('[role="tree"]') as HTMLElement;
  assert.equal(tree.getAttribute('aria-label'), 'Branches');
  const labels = [...tree.querySelectorAll('[role="treeitem"]')].map((e) => e.getAttribute('aria-label'));
  assert.deepEqual(labels.slice(0, 2), ['Local', 'feat, folder']);
  assert.ok(labels.includes('Remote'));
  assert.match(row('local:refs/heads/main').getAttribute('aria-label') ?? '', /^main, current branch, aaaaaaa on main, upstream origin\/main, 2 ahead, 1 behind/);
  assert.match(row('local:refs/heads/main').textContent ?? '', /on main/, 'the last commit\'s subject');
  const old = row('local:refs/heads/old');
  assert.match(old.textContent ?? '', /no upstream/);
  assert.match((old.querySelector('[data-no-upstream]') as HTMLElement).title, /fetch with prune/, 'AC-2: the tooltip says a prune shows a remote delete');
  assert.match(row('local:refs/heads/wt').textContent ?? '', /D:\/w\/wt/, 'AC-5: the worktree path');
  assert.match(tree.textContent ?? '', /as of the last fetch/, 'AC-4');
  assert.equal(row('local:refs/heads/main').getAttribute('aria-level'), '2');
  // AC-1: a folder folds.
  await mouse(row('local:feat'), 'click');
  assert.equal(row('local:refs/heads/feat/a'), null, 'the folder is closed');
  assert.equal(row('local:feat').getAttribute('aria-expanded'), 'false');
  // AC-3: the filter keeps the names holding the text, closed folders or not.
  await typeInto(document.querySelector('input[aria-label="Filter branches by name"]') as HTMLInputElement, 'B/C');
  const shown = [...tree.querySelectorAll('[role="treeitem"]')].map((e) => e.getAttribute('data-key'));
  assert.deepEqual(shown, ['local', 'local:feat', 'local:feat/b', 'local:refs/heads/feat/b/c', 'remote']);
  await typeInto(document.querySelector('input[aria-label="Filter branches by name"]') as HTMLInputElement, 'zzz');
  assert.match(document.body.textContent ?? '', /No branch matches/);
});

// @req FR-GIT-017
test('FR-GIT-017 AC-1, NFR-GIT-003 AC-3: a double click or Enter switches; the keys move, fold and open the row menu', async () => {
  const h = handlers();
  await render(React.createElement(GitBranchPanel, props(h)));
  await mouse(row('local:refs/heads/feat/a'), 'dblclick');
  await mouse(row('local:refs/heads/main'), 'dblclick');
  await mouse(row('remote:refs/remotes/origin/feat/a'), 'dblclick');
  assert.deepEqual(h.calls.splice(0), ['switch:refs/heads/feat/a', 'switch:refs/remotes/origin/feat/a'], 'the current branch is not switched to');
  const tree = document.querySelector('[role="tree"]') as HTMLElement;
  await key(tree, 'ArrowDown');
  assert.equal(tree.getAttribute('aria-activedescendant'), row('local').id);
  await key(tree, 'ArrowDown');
  await key(tree, 'ArrowLeft');
  assert.equal(row('local:feat').getAttribute('aria-expanded'), 'false', 'ArrowLeft closes the open folder');
  await key(tree, 'ArrowRight');
  await key(tree, 'ArrowRight');
  assert.equal(tree.getAttribute('aria-activedescendant'), row('local:refs/heads/feat/a').id, 'ArrowRight opens, then goes in');
  await key(tree, 'Enter');
  assert.deepEqual(h.calls.splice(0), ['switch:refs/heads/feat/a']);
  await key(tree, 'F10', true);
  assert.deepEqual(menuItems().map((e) => e.textContent), ['Switch', 'New branch here', 'Delete']);
  await act(async () => { menuItem('Delete')!.click(); });
  assert.deepEqual(h.calls.splice(0), ['delete:feat/a']);
});

// @req FR-GIT-022
test('FR-GIT-016 AC-1, FR-GIT-022 AC-1, AC-2: right click opens a remote row\'s menu; the default branch says why it cannot be deleted', async () => {
  const h = handlers();
  await render(React.createElement(GitBranchPanel, props(h)));
  await mouse(row('remote:refs/remotes/origin/main'), 'contextmenu');
  const del = menuItem('Delete on the remote') as HTMLElement;
  assert.match(del.textContent ?? '', /Delete on the remote/);
  assert.ok(del.getAttribute('aria-disabled') === 'true' || del.hasAttribute('disabled'), 'off');
  assert.match(document.body.textContent ?? '', /The remote's default branch cannot be deleted/);
  await act(async () => { menuItem('New branch here')!.click(); });
  assert.deepEqual(h.calls.splice(0), ['new:refs/remotes/origin/main:origin/main:origin/main']);
});

// @req FR-GIT-016
test('FR-GIT-016 AC-1, FR-GIT-023 AC-1: New branch starts at HEAD; a read-only repository turns it off and says why', async () => {
  const h = handlers();
  const r = await render(React.createElement(GitBranchPanel, props(h)));
  const btn = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'New branch') as HTMLButtonElement;
  await act(async () => { btn().click(); });
  assert.deepEqual(h.calls.splice(0), [`new:${sha('a')}:HEAD (aaaaaaa):null`]);
  await act(async () => { r.root.render(React.createElement(GitBranchPanel, props(h, { readOnly: true }))); });
  assert.equal(btn().disabled, true);
  assert.match(btn().title, /only reads it/);
});

// @req NFR-GIT-003
test('NFR-GIT-003 AC-4: a 500 ms long press opens the row menu; a short tap does not', async () => {
  const h = handlers();
  await render(React.createElement(GitBranchPanel, props(h)));
  const target = row('local:refs/heads/feat/a');
  const touch = (type: string) => act(async () => {
    const e = new win.Event(type, { bubbles: true, cancelable: true }) as Event & { touches: unknown };
    Object.defineProperty(e, 'touches', { value: [{ clientX: 5, clientY: 5 }] });
    target.dispatchEvent(e);
  });
  await touch('touchstart');
  await wait(100);
  await touch('touchend');
  await wait(500);
  assert.equal(menuItems().length, 0, 'a short tap');
  await touch('touchstart');
  await wait(560);
  assert.deepEqual(menuItems().map((e) => e.textContent), ['Switch', 'New branch here', 'Delete']);
});
