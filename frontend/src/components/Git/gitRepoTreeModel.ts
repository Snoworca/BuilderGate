/**
 * The repository tree's rows: the session repository as the root, its submodules and nested
 * repositories indented under the node whose folder holds them, each with its badge, HEAD and
 * states; and each node's menu.
 *
 * @req FR-GIT-019 AC-2 AC-3 AC-5
 * @req FR-GIT-020 AC-2 AC-5
 * @req FR-GIT-023 AC-1 AC-2 AC-3 AC-4 AC-5 AC-8
 * @req FR-GIT-024 AC-1 AC-9
 * @req NFR-GIT-003 AC-3
 */
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import type { NodeCondition, RepoNode, RepoNodeState, RepoTree, TreeLimit } from './gitApi.ts';
import { codeText } from './gitWriteModel.ts';
import { t, type MessageKey } from '../../i18n/i18n.ts';

export interface RepoTreeRow {
  /** From the session repository's top folder; '' for the session repository. */
  path: string;
  depth: number;
  /** The path from the node that holds it. */
  label: string;
  kind: 'session' | 'submodule' | 'nested';
  condition: NodeCondition;
  badge: string | null;
  /** Branch, or the short sha of a detached HEAD. */
  head: string;
  flags: string[];
  selectable: boolean;
  /** FR-GIT-019 AC-5: why it cannot be picked. */
  why: string | null;
  readOnly: boolean;
  differs: boolean;
  ariaLabel: string;
}

const CONDITION_FLAG = {
  uninitialized: 'git.tree.state.uninitialized', incomplete: 'git.tree.state.incomplete', unmapped: 'git.tree.state.unmapped', gone: 'git.tree.state.gone',
} as const satisfies Record<Exclude<NodeCondition, 'ready'>, MessageKey>;
const CONDITION_WHY = {
  uninitialized: 'git.tree.why.uninitialized', incomplete: 'git.tree.why.incomplete', unmapped: 'git.tree.why.unmapped', gone: 'git.tree.why.gone',
} as const satisfies Record<Exclude<NodeCondition, 'ready'>, MessageKey>;
const LIMIT_KEYS = {
  depth: 'git.tree.limit.depth', dirs: 'git.tree.limit.dirs', repos: 'git.tree.limit.repos', time: 'git.tree.limit.time', gitlinks: 'git.tree.limit.gitlinks',
} as const satisfies Record<TreeLimit, MessageKey>;

/** FR-GIT-019 AC-5, FR-GIT-020 AC-5: whether a node can be the window's target, and why not. */
export function nodeAvailability(condition: NodeCondition): { selectable: boolean; why: string | null } {
  return condition === 'ready' ? { selectable: true, why: null } : { selectable: false, why: t(CONDITION_WHY[condition]) };
}

/** FR-GIT-019 AC-2, AC-3, FR-GIT-023 AC-3, AC-4: the rows, the session repository first. */
export function repoTreeRows(tree: RepoTree, states: ReadonlyMap<string, RepoNodeState>, session: { name: string; branch: string }): RepoTreeRow[] {
  const rows: RepoTreeRow[] = [{
    path: '', depth: 0, label: session.name, kind: 'session', condition: 'ready', badge: null, head: session.branch, flags: [],
    selectable: true, why: null, readOnly: false, differs: false,
    ariaLabel: [t('git.tree.session', { name: session.name }), session.branch].filter(Boolean).join(', '),
  }];
  // FR-GIT-023 AC-3: each node right under its parent; the server sorts by path, so lib-extra
  // would come between lib and lib/inner.
  const paths = new Set(tree.nodes.map((n) => n.path));
  const children = new Map<string, RepoNode[]>();
  for (const node of tree.nodes) {
    const parent = paths.has(node.parent) ? node.parent : '';
    children.set(parent, [...(children.get(parent) ?? []), node]);
  }
  const visit = (parent: string, depth: number) => {
    for (const node of children.get(parent) ?? []) {
      rows.push(nodeRow(node, states.get(node.path), depth));
      visit(node.path, depth + 1);
    }
  };
  visit('', 1);
  return rows;
}

function nodeRow(node: RepoNode, state: RepoNodeState | undefined, depth: number): RepoTreeRow {
  const condition = state?.condition ?? node.condition;
  const flags: string[] = [];
  if (condition !== 'ready') flags.push(t(CONDITION_FLAG[condition]));
  if (state?.differs) flags.push(t('git.tree.state.differs'));
  if (state?.changes) flags.push(t('git.tree.state.changes'));
  if (state?.untracked) flags.push(t('git.tree.state.untracked'));
  if (state?.conflicted) flags.push(t('git.tree.state.conflicted'));
  if (node.readOnly) flags.push(t('git.tree.state.readOnly'));
  if (state?.error) flags.push(t('git.tree.state.error'));
  const head = state ? (state.branch ?? (state.head ? state.head.slice(0, 7) : '')) : '';
  const badge = t(node.kind === 'submodule' ? 'git.tree.badge.submodule' : 'git.tree.badge.nested');
  return {
    path: node.path, depth, label: node.parent ? node.path.slice(node.parent.length + 1) : node.path, kind: node.kind, condition, badge, head, flags,
    ...nodeAvailability(condition), readOnly: !!node.readOnly, differs: !!state?.differs,
    ariaLabel: [node.path, badge, head, ...flags].filter(Boolean).join(', '),
  };
}

/** FR-GIT-023 AC-2: the limits the search reached, or null when it saw everything. */
export function treeLimitsText(limits: readonly TreeLimit[]): string | null {
  return limits.length ? t('git.tree.limits', { limits: limits.map((l) => t(LIMIT_KEYS[l])).join(', ') }) : null;
}

/** A submodule run (FR-GIT-024): the node it runs in ('' the session repository), all its submodules or only itself. */
export interface SubmoduleRun { repo: string; all: boolean }

export interface RepoNodeMenuInput {
  row: RepoTreeRow;
  tree: RepoTree;
  onOpen: (path: string) => void;
  onSubmodules: (run: SubmoduleRun) => void;
}

/** FR-GIT-024 AC-1, AC-9; FR-GIT-019 AC-5; FR-GIT-023 AC-1, AC-5, AC-8: a node's menu by its kind and state. */
export function repoNodeMenu(input: RepoNodeMenuInput): ContextMenuItem[] {
  const { row } = input;
  const readOnly = row.readOnly ? codeText('REPO_READ_ONLY') : null;
  const write = (label: string, run: SubmoduleRun): ContextMenuItem => (readOnly
    ? { label, disabled: true, description: readOnly }
    : { label, onClick: () => input.onSubmodules(run) });
  const hasSubmodules = input.tree.nodes.some((n) => n.kind === 'submodule' && n.parent === row.path);
  const all = hasSubmodules ? [write(t('git.tree.menu.all'), { repo: row.path, all: true })] : [];
  if (row.kind === 'session') {
    return [{ label: t('git.tree.menu.openSession'), onClick: () => input.onOpen('') }, ...(all.length ? [{ separator: true } as const, ...all] : [])];
  }
  const goLabel = t(row.kind === 'submodule' ? 'git.tree.menu.openSubmodule' : 'git.tree.menu.openNested');
  const go: ContextMenuItem = row.selectable ? { label: goLabel, onClick: () => input.onOpen(row.path) } : { label: goLabel, disabled: true, description: row.why ?? undefined };
  // FR-GIT-023 AC-5: a nested repository has no submodule items.
  if (row.kind === 'nested') return [go];
  if (row.condition === 'uninitialized') return [write(t('git.tree.menu.init'), { repo: row.path, all: false })];
  // FR-GIT-019 AC-5: an incomplete node offers only to be fetched again (FR-GIT-024 AC-9).
  if (row.condition === 'incomplete') return [write(t('git.tree.menu.refetch'), { repo: row.path, all: false })];
  if (row.condition !== 'ready') return [go];
  const runs = [...(row.differs ? [write(t('git.tree.menu.update'), { repo: row.path, all: false })] : []), ...all];
  return runs.length ? [go, { separator: true }, ...runs] : [go];
}
