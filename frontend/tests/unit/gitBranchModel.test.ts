// FR-GIT-015 ~ FR-GIT-018, FR-GIT-022, FR-GIT-023, NFR-GIT-003: the branch area's rows and menus.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installCatalog } from '../../src/i18n/i18n.ts';
import { branchMenu, branchRowLabel, branchRows, filterLocalBranches, treeKeyAction } from '../../src/components/Git/gitBranchModel.ts';
import type { BranchList, LocalBranch, RemoteBranch } from '../../src/components/Git/gitApi.ts';
import type { ContextMenuItem } from '../../src/components/ContextMenu/ContextMenu.tsx';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
installCatalog('en', en);

const sha = (c: string) => c.repeat(40);
const local = (name: string, over: Partial<LocalBranch> = {}): LocalBranch => ({ name, ref: `refs/heads/${name}`, sha: sha('a'), subject: `on ${name}`, time: 1, current: false, upstream: null, worktree: null, ...over });
const remote = (name: string, over: Partial<RemoteBranch> = {}): RemoteBranch => ({ name, ref: `refs/remotes/${name}`, sha: sha('b'), subject: `on ${name}`, time: 1, ...over });
const list: BranchList = {
  head: { branch: 'main', detached: false, sha: sha('a') },
  local: [local('feat/a'), local('feat/b/c'), local('main', { current: true, upstream: { ref: 'refs/remotes/origin/main', name: 'origin/main', gone: false, ahead: 2, behind: 1 } })],
  remote: [remote('origin/feat/a'), remote('origin/main', { remoteDefault: true })],
};
const shape = (rows: ReturnType<typeof branchRows>) => rows.map((r) => `${'  '.repeat(r.depth)}${r.kind}:${'name' in r ? r.name : 'branch' in r ? r.branch.name : r.key}`);
const labels = (items: ContextMenuItem[]) => items.map((i) => ('separator' in i && i.separator ? '---' : `${i.label}${i.disabled ? ` [off: ${i.description}]` : ''}`));

test('FR-GIT-015 AC-1: local and remote groups, with the slashes of a name as folders', () => {
  assert.deepEqual(shape(branchRows(list, '', new Set())), [
    'group:local', '  folder:feat', '    local:feat/a', '    folder:b', '      local:feat/b/c', '  local:main',
    'group:remote', '  folder:origin', '    folder:feat', '      remote:origin/feat/a', '    remote:origin/main',
  ]);
});

test('FR-GIT-015 AC-1: a closed folder or group hides what is under it', () => {
  assert.deepEqual(shape(branchRows(list, '', new Set(['local:feat', 'remote']))), ['group:local', '  folder:feat', '  local:main', 'group:remote']);
  assert.deepEqual(branchRows(list, '', new Set(['local:feat/b'])).map((r) => r.key).slice(0, 5), ['local', 'local:feat', 'local:refs/heads/feat/a', 'local:feat/b', 'local:refs/heads/main']);
});

test('FR-GIT-015 AC-3: the filter keeps names holding the text, inside closed folders too', () => {
  assert.deepEqual(shape(branchRows(list, 'B/C', new Set(['local:feat']))), ['group:local', '  folder:feat', '    folder:b', '      local:feat/b/c', 'group:remote']);
  assert.deepEqual(filterLocalBranches(list.local, 'mai').map((b) => b.name), ['main']);
});

test('FR-GIT-015 AC-2: a detached HEAD is the first row of the local group', () => {
  const rows = branchRows({ ...list, head: { branch: null, detached: true, sha: sha('9') } }, '', new Set());
  assert.deepEqual(shape(rows).slice(0, 2), ['group:local', '  detached:detached']);
});

test('NFR-GIT-003 AC-3, FR-GIT-015 AC-2, AC-5: a row\'s label holds its name and every state', () => {
  const rows = branchRows({ ...list, local: [
    local('main', { current: true, upstream: { ref: 'refs/remotes/origin/main', name: 'origin/main', gone: false, ahead: 2, behind: 1 } }),
    local('old', { upstream: { ref: 'refs/remotes/origin/old', name: 'origin/old', gone: true, ahead: 0, behind: 0 } }),
    local('wt', { worktree: 'D:/w/wt' }),
  ] }, '', new Set());
  const text = rows.filter((r) => r.kind === 'local').map((r) => branchRowLabel(r));
  assert.match(text[0], /^main, current branch, aaaaaaa on main, upstream origin\/main, 2 ahead, 1 behind/);
  assert.match(text[1], /^old, aaaaaaa on old, no upstream/);
  assert.match(text[2], /checked out in another worktree: D:\/w\/wt/);
});

const handlers = { onSwitch: () => {}, onNewBranch: () => {}, onDelete: () => {}, onDeleteRemote: () => {} };
const rowOf = (rows: ReturnType<typeof branchRows>, name: string) => rows.find((r) => 'branch' in r && r.branch.name === name)!;

test('FR-GIT-016 AC-1, FR-GIT-017 AC-1, FR-GIT-018 AC-1: a local branch\'s menu; the current one cannot be switched to or deleted', () => {
  const rows = branchRows(list, '', new Set());
  assert.deepEqual(labels(branchMenu({ row: rowOf(rows, 'feat/a'), readOnly: false, ...handlers })), ['Switch', 'New branch here', '---', 'Delete']);
  assert.deepEqual(labels(branchMenu({ row: rowOf(rows, 'main'), readOnly: false, ...handlers })), [
    'Switch [off: This is the current branch]', 'New branch here', '---', 'Delete [off: This is the current branch]',
  ]);
});

test('FR-GIT-017 AC-9, FR-GIT-018 AC-1: a branch checked out in another worktree says where', () => {
  const rows = branchRows({ ...list, local: [local('wt', { worktree: 'D:/w/wt' })] }, '', new Set());
  assert.deepEqual(labels(branchMenu({ row: rowOf(rows, 'wt'), readOnly: false, ...handlers })), [
    'Switch [off: Checked out in another worktree: D:/w/wt]', 'New branch here', '---', 'Delete [off: Checked out in another worktree: D:/w/wt]',
  ]);
});

test('FR-GIT-022 AC-1, AC-2: a remote branch\'s menu; the remote\'s default branch cannot be deleted', () => {
  const rows = branchRows(list, '', new Set());
  assert.deepEqual(labels(branchMenu({ row: rowOf(rows, 'origin/feat/a'), readOnly: false, ...handlers })), ['Switch', 'New branch here', '---', 'Delete on the remote']);
  assert.deepEqual(labels(branchMenu({ row: rowOf(rows, 'origin/main'), readOnly: false, ...handlers })).at(-1), "Delete on the remote [off: The remote's default branch cannot be deleted]");
});

test('FR-GIT-023 AC-1: a read-only repository turns every write item off and says why', () => {
  const rows = branchRows(list, '', new Set());
  const items = branchMenu({ row: rowOf(rows, 'feat/a'), readOnly: true, ...handlers }).filter((i) => !('separator' in i && i.separator)) as Array<{ disabled?: boolean; description?: string }>;
  assert.ok(items.every((i) => i.disabled && /only reads it/.test(i.description ?? '')));
});

test('FR-GIT-016 AC-1, AC-5: the start points: a branch, a remote branch (tracked), the detached HEAD', () => {
  const starts: unknown[] = [];
  const h = { ...handlers, onNewBranch: (s: unknown) => starts.push(s) };
  const rows = branchRows({ ...list, head: { branch: null, detached: true, sha: sha('9') } }, '', new Set());
  for (const row of [rowOf(rows, 'feat/a'), rowOf(rows, 'origin/feat/a'), rows.find((r) => r.kind === 'detached')!]) {
    const item = branchMenu({ row, readOnly: false, ...h }).find((i) => !('separator' in i && i.separator) && i.label === 'New branch here') as { onClick: () => void };
    item.onClick();
  }
  assert.deepEqual(starts, [
    { start: 'refs/heads/feat/a', startSha: sha('a'), label: 'feat/a', tracks: null },
    { start: 'refs/remotes/origin/feat/a', startSha: sha('b'), label: 'origin/feat/a', tracks: 'origin/feat/a' },
    { start: sha('9'), startSha: sha('9'), label: 'HEAD (9999999)', tracks: null },
  ]);
});

test('NFR-GIT-003 AC-3: the tree keys move, open, close and go up', () => {
  const rows = [
    { key: 'g', depth: 0, expandable: true, open: true }, { key: 'f', depth: 1, expandable: true, open: false },
    { key: 'b', depth: 1, expandable: false }, { key: 'o', depth: 1, expandable: true, open: true }, { key: 'c', depth: 2, expandable: false },
  ];
  assert.deepEqual(treeKeyAction(rows, 'g', 'ArrowDown'), { move: 'f' });
  assert.deepEqual(treeKeyAction(rows, 'f', 'ArrowRight'), { toggle: 'f' });
  assert.deepEqual(treeKeyAction(rows, 'o', 'ArrowRight'), { move: 'c' });
  assert.deepEqual(treeKeyAction(rows, 'c', 'ArrowLeft'), { move: 'o' });
  assert.deepEqual(treeKeyAction(rows, 'o', 'ArrowLeft'), { toggle: 'o' });
  assert.deepEqual(treeKeyAction(rows, 'b', 'Enter'), { activate: 'b' });
  assert.deepEqual(treeKeyAction(rows, 'b', 'End'), { move: 'c' });
  assert.deepEqual(treeKeyAction(rows, null, 'ArrowDown'), { move: 'g' });
  assert.equal(treeKeyAction(rows, 'b', 'x'), null);
});
