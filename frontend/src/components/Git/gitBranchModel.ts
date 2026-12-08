/**
 * The branch area's rows: local and remote groups, the slashes of a name as folders that
 * fold, the name filter, and each row's menu, whose disabled items say why.
 *
 * @req FR-GIT-015 AC-1 AC-2 AC-3 AC-4 AC-5
 * @req FR-GIT-016 AC-1 AC-5
 * @req FR-GIT-017 AC-1 AC-9
 * @req FR-GIT-018 AC-1
 * @req FR-GIT-022 AC-1 AC-2
 * @req FR-GIT-023 AC-1
 * @req NFR-GIT-003 AC-3
 */
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import type { BranchList, LocalBranch, RemoteBranch } from './gitApi.ts';
import { codeText } from './gitWriteModel.ts';
import { t } from '../../i18n/i18n.ts';

export type BranchGroup = 'local' | 'remote';
export type BranchRowModel =
  | { kind: 'group'; key: BranchGroup; depth: number; open: boolean }
  | { kind: 'folder'; key: string; depth: number; open: boolean; name: string }
  | { kind: 'detached'; key: string; depth: number; sha: string }
  | { kind: 'local'; key: string; depth: number; leaf: string; branch: LocalBranch }
  | { kind: 'remote'; key: string; depth: number; leaf: string; branch: RemoteBranch };

/** Where a new branch starts (FR-GIT-016 AC-1); tracks: the remote branch it will track (AC-5). */
export interface CreateStart { start: string; startSha: string; label: string; tracks: string | null }

interface Folder<T> { name: string; key: string; folders: Map<string, Folder<T>>; items: Array<{ leaf: string; branch: T }>; order: Array<string> }

const matches = (name: string, filter: string) => !filter || name.toLowerCase().includes(filter.toLowerCase());

/** FR-GIT-017 AC-1: the picker's local branches, filtered by name. */
export function filterLocalBranches(local: LocalBranch[], filter: string): LocalBranch[] {
  return local.filter((b) => matches(b.name, filter.trim()));
}

function folderTree<T extends { name: string }>(group: BranchGroup, branches: T[]): Folder<T> {
  const root: Folder<T> = { name: '', key: group, folders: new Map(), items: [], order: [] };
  for (const branch of branches) {
    const parts = branch.name.split('/');
    let at = root;
    for (const [i, part] of parts.slice(0, -1).entries()) {
      let next = at.folders.get(part);
      if (!next) {
        next = { name: part, key: `${group}:${parts.slice(0, i + 1).join('/')}`, folders: new Map(), items: [], order: [] };
        at.folders.set(part, next);
        at.order.push(`f:${part}`);
      }
      at = next;
    }
    at.items.push({ leaf: parts[parts.length - 1], branch });
    at.order.push(`i:${at.items.length - 1}`);
  }
  return root;
}

/**
 * FR-GIT-015 AC-1 ~ AC-3: the rows on screen. A folder stays closed while its key is in
 * `closed`; a filter shows every match, closed folders or not.
 */
export function branchRows(list: BranchList, filter: string, closed: ReadonlySet<string>): BranchRowModel[] {
  const text = filter.trim();
  const rows: BranchRowModel[] = [];
  const isOpen = (key: string) => Boolean(text) || !closed.has(key);
  const walk = <T extends LocalBranch | RemoteBranch>(group: BranchGroup, folder: Folder<T>, depth: number) => {
    for (const entry of folder.order) {
      if (entry.startsWith('f:')) {
        const sub = folder.folders.get(entry.slice(2))!;
        const open = isOpen(sub.key);
        rows.push({ kind: 'folder', key: sub.key, depth, open, name: sub.name });
        if (open) walk(group, sub, depth + 1);
      } else {
        const item = folder.items[Number(entry.slice(2))];
        rows.push(group === 'local'
          ? { kind: 'local', key: `local:${item.branch.ref}`, depth, leaf: item.leaf, branch: item.branch as LocalBranch }
          : { kind: 'remote', key: `remote:${item.branch.ref}`, depth, leaf: item.leaf, branch: item.branch as RemoteBranch });
      }
    }
  };
  const localOpen = isOpen('local');
  rows.push({ kind: 'group', key: 'local', depth: 0, open: localOpen });
  if (localOpen) {
    // AC-2: a detached HEAD is the first row of the local group.
    if (list.head.detached && list.head.sha) rows.push({ kind: 'detached', key: 'detached', depth: 1, sha: list.head.sha });
    walk('local', folderTree('local', list.local.filter((b) => matches(b.name, text))), 1);
  }
  const remoteOpen = isOpen('remote');
  rows.push({ kind: 'group', key: 'remote', depth: 0, open: remoteOpen });
  if (remoteOpen) walk('remote', folderTree('remote', list.remote.filter((b) => matches(b.name, text))), 1);
  return rows;
}

/** NFR-GIT-003 AC-3: a row's name and every state it shows. */
export function branchRowLabel(row: BranchRowModel): string {
  if (row.kind === 'group') return t(row.key === 'local' ? 'git.branches.local' : 'git.branches.remote');
  if (row.kind === 'folder') return t('git.branches.folder', { name: row.name });
  if (row.kind === 'detached') return t('git.branches.detached', { sha: row.sha.slice(0, 7) });
  const b = row.branch;
  const parts = [b.name];
  if (row.kind === 'local' && row.branch.current) parts.push(t('git.branches.current'));
  parts.push(`${b.sha.slice(0, 7)} ${b.subject}`);
  if (row.kind === 'local') {
    const local = row.branch;
    if (local.upstream && !local.upstream.gone) parts.push(t('git.branches.track', { upstream: local.upstream.name, ahead: local.upstream.ahead, behind: local.upstream.behind }));
    else parts.push(t('git.branches.noUpstream'));
    if (local.worktree) parts.push(t('git.branches.worktree', { path: local.worktree }));
  }
  return parts.join(', ');
}

export interface BranchMenuInput {
  row: BranchRowModel;
  /** FR-GIT-023 AC-1: the target repository is only read. */
  readOnly: boolean;
  onSwitch: (ref: string) => void;
  onNewBranch: (start: CreateStart) => void;
  onDelete: (branch: LocalBranch) => void;
  onDeleteRemote: (branch: RemoteBranch) => void;
}

/** FR-GIT-016 AC-1, FR-GIT-017 AC-1, FR-GIT-018 AC-1, FR-GIT-022 AC-1, AC-2: a row's menu; an item that cannot run says why. */
export function branchMenu(input: BranchMenuInput): ContextMenuItem[] {
  const { row } = input;
  const readOnly = input.readOnly ? codeText('REPO_READ_ONLY') : null;
  const item = (label: string, why: string | null, run: () => void): ContextMenuItem => (why
    ? { label, disabled: true, description: why }
    : { label, onClick: run });
  if (row.kind === 'detached') {
    return [item(t('git.branch.menu.newHere'), readOnly, () => input.onNewBranch({ start: row.sha, startSha: row.sha, label: t('git.create.startHead', { sha: row.sha.slice(0, 7) }), tracks: null }))];
  }
  if (row.kind === 'local') {
    const b = row.branch;
    const busy = readOnly ?? (b.current ? t('git.why.currentBranch') : b.worktree ? t('git.why.worktree', { path: b.worktree }) : null);
    return [
      item(t('git.branch.menu.switch'), busy, () => input.onSwitch(b.ref)),
      item(t('git.branch.menu.newHere'), readOnly, () => input.onNewBranch({ start: b.ref, startSha: b.sha, label: b.name, tracks: null })),
      { separator: true },
      item(t('git.branch.menu.delete'), busy, () => input.onDelete(b)),
    ];
  }
  if (row.kind === 'remote') {
    const b = row.branch;
    return [
      item(t('git.branch.menu.switch'), readOnly, () => input.onSwitch(b.ref)),
      item(t('git.branch.menu.newHere'), readOnly, () => input.onNewBranch({ start: b.ref, startSha: b.sha, label: b.name, tracks: b.name })),
      { separator: true },
      item(t('git.branch.menu.deleteRemote'), readOnly ?? (b.remoteDefault ? t('git.why.remoteDefault') : null), () => input.onDeleteRemote(b)),
    ];
  }
  return [];
}

export interface TreeKeyRow { key: string; depth: number; expandable: boolean; open?: boolean }
export type TreeKeyAction = { move: string } | { toggle: string } | { activate: string } | null;

/** NFR-GIT-003 AC-3: the keys of a tree (WAI-ARIA tree view): move, open, close, go up, act. */
export function treeKeyAction(rows: readonly TreeKeyRow[], active: string | null, key: string): TreeKeyAction {
  if (!rows.length) return null;
  const i = rows.findIndex((r) => r.key === active);
  const row = i >= 0 ? rows[i] : null;
  const at = (n: number) => ({ move: rows[Math.max(0, Math.min(rows.length - 1, n))].key });
  switch (key) {
    case 'ArrowDown': return row ? at(i + 1) : at(0);
    case 'ArrowUp': return row ? at(i - 1) : at(0);
    case 'Home': return at(0);
    case 'End': return at(rows.length - 1);
    case 'ArrowRight':
      if (!row?.expandable) return null;
      return row.open ? (rows[i + 1] && rows[i + 1].depth > row.depth ? { move: rows[i + 1].key } : null) : { toggle: row.key };
    case 'ArrowLeft': {
      if (!row) return null;
      if (row.expandable && row.open) return { toggle: row.key };
      for (let j = i - 1; j >= 0; j -= 1) if (rows[j].depth < row.depth) return { move: rows[j].key };
      return null;
    }
    case 'Enter':
    case ' ':
      return row ? { activate: row.key } : null;
    default:
      return null;
  }
}
