/**
 * The branch area of the Git window: local and remote branches as a tree whose folders are the
 * slashes of a name, a name filter, the New branch button and each row's menu. A double click
 * or Enter on a branch switches to it.
 *
 * @req FR-GIT-015 AC-1 AC-2 AC-3 AC-4 AC-5
 * @req FR-GIT-016 AC-1
 * @req FR-GIT-017 AC-1
 * @req FR-GIT-023 AC-1
 * @req NFR-GIT-003 AC-3 AC-4
 */
import { useMemo, useRef, useState } from 'react';
import type { BranchList, LocalBranch, RemoteBranch } from './gitApi.ts';
import { branchMenu, branchRowLabel, branchRows, treeKeyAction, type BranchRowModel, type CreateStart } from './gitBranchModel.ts';
import { codeText } from './gitWriteModel.ts';
import { useGitRowMenu } from './useGitRowMenu.tsx';
import { Icon } from '../common';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { formatRelativeTime } from '../../utils/relativeTime.ts';
import './gitViewer.css';

export interface GitBranchPanelProps {
  sessionId: string;
  list: BranchList | null;
  /** The code of the last failed read, shown while there is no list. */
  error: string | null;
  readOnly: boolean;
  onSwitch: (ref: string) => void;
  onNewBranch: (start: CreateStart) => void;
  onDelete: (branch: LocalBranch) => void;
  onDeleteRemote: (branch: RemoteBranch) => void;
}

export function GitBranchPanel({ sessionId, list, error, readOnly, onSwitch, onNewBranch, onDelete, onDeleteRemote }: GitBranchPanelProps) {
  const [filter, setFilter] = useState('');
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const [active, setActive] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const menu = useGitRowMenu();
  const rows = useMemo(() => (list ? branchRows(list, filter, closed) : []), [list, filter, closed]);
  const current = rows.find((r) => r.key === active) ?? null;
  const rowId = (key: string) => `git-br-${sessionId}-${key}`;
  const toggle = (key: string) => setClosed((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const switchTo = (row: BranchRowModel) => {
    if (row.kind === 'local' && !row.branch.current) onSwitch(row.branch.ref);
    else if (row.kind === 'remote') onSwitch(row.branch.ref);
  };
  const activate = (row: BranchRowModel) => {
    if (row.kind === 'group' || row.kind === 'folder') toggle(row.key);
    else switchTo(row);
  };
  const itemsFor = (row: BranchRowModel | null) => (row && row.kind !== 'group' && row.kind !== 'folder'
    ? branchMenu({ row, readOnly, onSwitch, onNewBranch, onDelete, onDeleteRemote })
    : null);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (menu.onKey(e, () => itemsFor(current), current ? treeRef.current?.ownerDocument.getElementById(rowId(current.key)) ?? null : null)) return;
    const action = treeKeyAction(rows.map((r) => ({ key: r.key, depth: r.depth, expandable: r.kind === 'group' || r.kind === 'folder', open: 'open' in r ? r.open : undefined })), active, e.key);
    if (!action) return;
    e.preventDefault();
    if ('move' in action) setActive(action.move);
    else if ('toggle' in action) toggle(action.toggle);
    else { const row = rows.find((r) => r.key === action.activate); if (row) activate(row); }
  };

  const head = list?.head;
  const newWhy = readOnly ? codeText('REPO_READ_ONLY') : !head?.sha ? t('git.why.noHead') : null;
  const now = Date.now();
  const lang = activeLanguage();
  const branchCount = rows.filter((r) => r.kind === 'local' || r.kind === 'remote' || r.kind === 'detached').length;

  return (
    <section className="git-branches" aria-label={t('git.branches.title')}>
      <div className="git-nav-head">
        <span className="git-nav-title">{t('git.branches.title')}</span>
        <button
          type="button"
          className="git-btn"
          disabled={!!newWhy}
          title={newWhy ?? undefined}
          onClick={() => head?.sha && onNewBranch({ start: head.sha, startSha: head.sha, label: t('git.create.startHead', { sha: head.sha.slice(0, 7) }), tracks: null })}
        >
          {t('git.branches.new')}
        </button>
      </div>
      <input
        type="search"
        className="git-nav-filter"
        aria-label={t('git.branches.filter')}
        placeholder={t('git.branches.filter')}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      {!list && error && <div className="git-nav-note" role="status">{codeText(error)}</div>}
      <div
        ref={treeRef}
        className="git-nav-tree"
        role="tree"
        tabIndex={0}
        aria-label={t('git.branches.list')}
        aria-activedescendant={current ? rowId(current.key) : undefined}
        onKeyDown={onKeyDown}
      >
        {rows.map((row) => {
          const expandable = row.kind === 'group' || row.kind === 'folder';
          const bound = menu.bind(() => itemsFor(row), () => treeRef.current);
          return (
            <div
              key={row.key}
              id={rowId(row.key)}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={expandable ? row.open : undefined}
              aria-selected={row.key === active}
              aria-label={branchRowLabel(row)}
              data-key={row.key}
              data-kind={row.kind}
              data-current={row.kind === 'local' && row.branch.current ? '' : undefined}
              className="git-branch-row"
              style={{ paddingLeft: 6 + row.depth * 12 }}
              onClick={() => { setActive(row.key); if (expandable) toggle(row.key); }}
              onDoubleClick={() => switchTo(row)}
              {...bound}
              onContextMenu={(e) => { setActive(row.key); bound.onContextMenu(e); }}
            >
              {expandable
                ? <Icon name={row.open ? 'chevron-down' : 'chevron-right'} size={12} className="git-branch-chev" />
                : <span className="git-branch-mark" aria-hidden="true">{row.kind === 'local' && row.branch.current ? '●' : ''}</span>}
              <span className="git-branch-main">
                <span className="git-branch-name">
                  {row.kind === 'group' && t(row.key === 'local' ? 'git.branches.local' : 'git.branches.remote')}
                  {row.kind === 'folder' && row.name}
                  {row.kind === 'detached' && t('git.branches.detached', { sha: row.sha.slice(0, 7) })}
                  {(row.kind === 'local' || row.kind === 'remote') && row.leaf}
                  {row.kind === 'group' && row.key === 'remote' && <span className="git-muted git-branch-fetch">{t('git.branches.asOfFetch')}</span>}
                  {row.kind === 'local' && row.branch.upstream && !row.branch.upstream.gone && (
                    <span className="git-branch-ab" title={t('git.branches.track', { upstream: row.branch.upstream.name, ahead: row.branch.upstream.ahead, behind: row.branch.upstream.behind })}>
                      {`${row.branch.upstream.name} ↑${row.branch.upstream.ahead} ↓${row.branch.upstream.behind}`}
                    </span>
                  )}
                  {row.kind === 'local' && row.branch.upstream?.gone && (
                    <span className="git-branch-tag" data-no-upstream="" title={t('git.branches.noUpstreamTip', { ref: row.branch.upstream.name })}>{t('git.branches.noUpstream')}</span>
                  )}
                </span>
                {(row.kind === 'local' || row.kind === 'remote') && (
                  <span className="git-branch-sub">
                    {row.branch.sha.slice(0, 7)} {row.branch.subject} · {formatRelativeTime(row.branch.time * 1000, now, lang, t('git.time.justNow'))}
                  </span>
                )}
                {row.kind === 'local' && row.branch.worktree && (
                  <span className="git-branch-sub" title={row.branch.worktree}>{t('git.branches.worktree', { path: row.branch.worktree })}</span>
                )}
              </span>
            </div>
          );
        })}
        {list && filter.trim() && branchCount === 0 && <div className="git-nav-note">{t('git.branches.empty')}</div>}
      </div>
      {menu.element}
    </section>
  );
}
