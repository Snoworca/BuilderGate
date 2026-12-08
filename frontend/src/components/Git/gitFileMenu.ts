/**
 * The menu of a changed file's row: open it in the editor, show its diff, copy its path;
 * for a submodule or a nested repository, go to that node instead. Nothing here writes.
 *
 * @req FR-GIT-021 AC-2 AC-3 AC-4 AC-5 AC-7
 * @req FR-GIT-020 AC-2
 * @req FR-GIT-023 AC-8
 */
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import type { FileKind } from './gitApi.ts';
import { t } from '../../i18n/i18n.ts';

export interface GitFileMenuInput {
  file: { path: string; kind: FileKind; binary: boolean; node?: 'submodule' | 'nested' };
  /** The list shows the working tree; otherwise a commit's files (AC-5). */
  worktree: boolean;
  /** The file in the working tree; null while the repository's root is unknown. */
  absPath: string | null;
  /** FR-MDE-035: the file is outside the session folder, and whether Settings allow reading such files (null: not known). */
  outside: boolean;
  outsideAllowed: boolean | null;
  /** The node a submodule or nested repository row leads to, and why it cannot be opened. */
  move: { path: string; why: string | null } | null;
  onOpenEditor?: (path: string) => void;
  onShowDiff: () => void;
  onCopy: (text: string) => void;
  onMove: (path: string) => void;
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** FR-GIT-021 AC-4: not under the session folder. A Windows path compares without case. */
export function isOutsideFolder(path: string, folder: string | null): boolean {
  if (!folder) return false;
  const win = /^[a-z]:\//i.test(norm(folder));
  const a = win ? norm(path).toLowerCase() : norm(path);
  const f = win ? norm(folder).toLowerCase() : norm(folder);
  return !(a === f || a.startsWith(`${f}/`));
}

/** FR-GIT-020 AC-2, FR-GIT-023 AC-8: the node of a submodule or nested repository row; git lists an untracked one with a trailing slash. */
export function nodePathOf(target: string, path: string): string {
  const rel = path.replace(/\/+$/, '');
  return target ? `${target}/${rel}` : rel;
}

/** FR-GIT-021 AC-4: why the editor cannot open it (FR-GIT-007 AC-5, AC-6), or null. */
function editorBlock(input: GitFileMenuInput): string | null {
  const { file } = input;
  if (file.path.endsWith('/')) return t('git.why.folder');
  if (file.kind === 'D') return t('git.why.deleted');
  if (file.binary) return t('git.why.binary');
  if (file.kind === 'T' || file.kind === 'X') return t('git.why.special');
  if (input.outside && input.outsideAllowed === false) return t('git.why.outsideOff');
  return null;
}

export function buildGitFileMenu(input: GitFileMenuInput): ContextMenuItem[] {
  const { file, absPath } = input;
  const items: ContextMenuItem[] = [];
  if (file.node) {
    const label = t(file.node === 'submodule' ? 'git.tree.menu.openSubmodule' : 'git.tree.menu.openNested');
    const move = input.move;
    items.push(move && !move.why ? { label, onClick: () => input.onMove(move.path) } : { label, disabled: true, description: move?.why ?? undefined });
  } else if (input.onOpenEditor && absPath) {
    const readOnly = input.outside && input.outsideAllowed === true;
    // AC-5: a commit's row opens the file as it is in the working tree now, and says so.
    const label = input.worktree ? t(readOnly ? 'git.fileMenu.openReadOnly' : 'git.diff.openEditor') : t('git.fileMenu.openWorktree');
    const why = editorBlock(input);
    const open = input.onOpenEditor;
    items.push(why ? { label, disabled: true, description: why } : { label, onClick: () => open(absPath), ...(readOnly && !input.worktree ? { description: t('git.fileMenu.openReadOnly') } : {}) });
  }
  items.push(
    { label: t('git.fileMenu.diff'), onClick: input.onShowDiff },
    { separator: true },
    { label: t('git.fileMenu.copyRel'), onClick: () => input.onCopy(file.path) },
    absPath ? { label: t('git.fileMenu.copyAbs'), onClick: () => input.onCopy(absPath) } : { label: t('git.fileMenu.copyAbs'), disabled: true },
  );
  return items;
}
