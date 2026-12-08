// FR-GIT-019, FR-GIT-020, FR-GIT-023, FR-GIT-024, NFR-GIT-003: the repository tree's rows and node menus.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installCatalog } from '../../src/i18n/i18n.ts';
import { repoNodeMenu, repoTreeRows, treeLimitsText } from '../../src/components/Git/gitRepoTreeModel.ts';
import type { RepoNodeState, RepoTree } from '../../src/components/Git/gitApi.ts';
import type { ContextMenuItem } from '../../src/components/ContextMenu/ContextMenu.tsx';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
installCatalog('en', en);

const tree: RepoTree = {
  root: 'D:/work/app', limits: [], checkedAt: 1,
  nodes: [
    { path: 'libs/a', kind: 'submodule', parent: '', name: 'a', condition: 'ready' },
    { path: 'libs/a/deep', kind: 'submodule', parent: 'libs/a', name: 'deep', condition: 'uninitialized' },
    { path: 'libs/b', kind: 'submodule', parent: '', name: 'b', condition: 'incomplete' },
    { path: 'libs/c', kind: 'submodule', parent: '', name: null, condition: 'unmapped' },
    { path: 'tools/x', kind: 'nested', parent: '', condition: 'ready', readOnly: true },
  ],
};
const state = (path: string, over: Partial<RepoNodeState> = {}): RepoNodeState => ({ path, condition: 'ready', branch: null, detached: true, head: 'c'.repeat(40), changes: false, untracked: false, conflicted: false, ...over });
const states = new Map([
  ['libs/a', state('libs/a', { recorded: 'd'.repeat(40), differs: true, changes: true, untracked: true })],
  ['tools/x', state('tools/x', { branch: 'dev', detached: false, conflicted: true })],
]);
const labels = (items: ContextMenuItem[]) => items.map((i) => ('separator' in i && i.separator ? '---' : `${i.label}${i.disabled ? ` [off: ${i.description}]` : ''}`));

test('FR-GIT-019 AC-2, AC-3, FR-GIT-023 AC-3: the session repository is the root; nodes are indented by path with their badge, HEAD and states', () => {
  const rows = repoTreeRows(tree, states, { name: 'app', branch: 'main' });
  assert.deepEqual(rows.map((r) => [r.depth, r.label, r.badge, r.head]), [
    [0, 'app', null, 'main'], [1, 'libs/a', 'Submodule', 'ccccccc'], [2, 'deep', 'Submodule', ''],
    [1, 'libs/b', 'Submodule', ''], [1, 'libs/c', 'Submodule', ''], [1, 'tools/x', 'Nested repository', 'dev'],
  ]);
  assert.deepEqual(rows[1].flags, ['not at the recorded commit', 'changes', 'untracked files']);
  assert.deepEqual(rows[5].flags, ['conflicts', 'read only']);
  assert.deepEqual([rows[2].flags, rows[3].flags, rows[4].flags], [['not initialized'], ['not fully fetched'], ['not mapped']]);
});

test('FR-GIT-023 AC-3: a node is drawn right under its parent even when the paths sort another way', () => {
  const t2: RepoTree = { root: 'D:/work/app', limits: [], checkedAt: 1, nodes: [
    { path: 'lib', kind: 'submodule', parent: '', name: 'lib', condition: 'ready' },
    { path: 'lib-extra', kind: 'submodule', parent: '', name: 'lib-extra', condition: 'ready' },
    { path: 'lib/inner', kind: 'submodule', parent: 'lib', name: 'inner', condition: 'ready' },
  ] };
  const rows = repoTreeRows(t2, new Map(), { name: 'app', branch: 'main' });
  assert.deepEqual(rows.map((r) => [r.depth, r.path]), [[0, ''], [1, 'lib'], [2, 'lib/inner'], [1, 'lib-extra']]);
});

test('FR-GIT-019 AC-5: uninitialized, incomplete and unmapped nodes cannot be picked and say why', () => {
  const rows = repoTreeRows(tree, states, { name: 'app', branch: 'main' });
  assert.deepEqual(rows.map((r) => r.selectable), [true, true, false, false, false, true]);
  assert.match(rows[2].why ?? '', /Initialize it from the node menu/);
  assert.match(rows[3].why ?? '', /every file as deleted/);
  assert.match(rows[4].why ?? '', /\.gitmodules has no entry/);
});

test('FR-GIT-020 AC-5: a node the states read as gone cannot be picked', () => {
  const rows = repoTreeRows(tree, new Map([['tools/x', state('tools/x', { condition: 'gone' })]]), { name: 'app', branch: 'main' });
  assert.equal(rows[5].selectable, false);
  assert.deepEqual(rows[5].flags, ['gone', 'read only']);
});

test('NFR-GIT-003 AC-3: a node\'s label holds its path, badge, HEAD and states', () => {
  const rows = repoTreeRows(tree, states, { name: 'app', branch: 'main' });
  assert.equal(rows[1].ariaLabel, 'libs/a, Submodule, ccccccc, not at the recorded commit, changes, untracked files');
  assert.equal(rows[0].ariaLabel, 'app (session repository), main');
});

test('FR-GIT-023 AC-2: the limits reached are named', () => {
  assert.equal(treeLimitsText([]), null);
  assert.equal(treeLimitsText(['dirs', 'gitlinks']), 'Found only part. Limits reached: 10,000 folders, the submodule list could not be read to the end');
});

const calls: unknown[] = [];
const h = { onOpen: (p: string) => calls.push(['open', p]), onSubmodules: (r: unknown) => calls.push(r) };
const menuOf = (i: number) => {
  const rows = repoTreeRows(tree, states, { name: 'app', branch: 'main' });
  return repoNodeMenu({ row: rows[i], tree, ...h });
};

test('FR-GIT-024 AC-1, FR-GIT-020 AC-2: a submodule\'s menu by its state', () => {
  assert.deepEqual(labels(menuOf(0)), ['Go to the session repository', '---', 'Initialize and update all submodules']);
  assert.deepEqual(labels(menuOf(1)), ['Go to this submodule', '---', 'Update to the recorded commit', 'Initialize and update all submodules']);
  assert.deepEqual(labels(menuOf(2)), ['Initialize and fetch']);
  assert.deepEqual(labels(menuOf(3)), ['Fetch again']);
  assert.match(labels(menuOf(4))[0], /^Go to this submodule \[off: The parent's \.gitmodules/);
});

test('FR-GIT-023 AC-5, AC-8, AC-1: a nested repository has only its go-to item, and nothing writes into a read-only one', () => {
  assert.deepEqual(labels(menuOf(5)), ['Go to this repository']);
  const ro = repoNodeMenu({ row: { ...repoTreeRows(tree, states, { name: 'app', branch: 'main' })[1], readOnly: true }, tree, ...h });
  assert.ok(labels(ro).slice(2).every((l) => /only reads it/.test(l)), labels(ro).join('\n'));
});

test('FR-GIT-024 AC-1, AC-9: the menu items ask for the right submodule run', () => {
  calls.length = 0;
  for (const [i, label] of [[0, 'Initialize and update all submodules'], [1, 'Update to the recorded commit'], [1, 'Initialize and update all submodules'], [2, 'Initialize and fetch'], [3, 'Fetch again'], [1, 'Go to this submodule']] as const) {
    (menuOf(i).find((x) => !('separator' in x && x.separator) && x.label === label) as { onClick: () => void }).onClick();
  }
  assert.deepEqual(calls, [
    { repo: '', all: true }, { repo: 'libs/a', all: false }, { repo: 'libs/a', all: true }, { repo: 'libs/a/deep', all: false }, { repo: 'libs/b', all: false }, ['open', 'libs/a'],
  ]);
});
