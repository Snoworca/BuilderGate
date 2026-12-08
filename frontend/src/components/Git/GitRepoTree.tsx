/**
 * The repository tree at the top left of the Git window: the session repository, its submodules
 * and nested repositories with badge, HEAD and states. A node that cannot be picked says why in
 * its tooltip; Find again searches the folders again.
 *
 * @req FR-GIT-019 AC-2 AC-3 AC-5
 * @req FR-GIT-020 AC-1 AC-2
 * @req FR-GIT-023 AC-2 AC-3 AC-7
 * @req NFR-GIT-003 AC-3 AC-4
 */
import { useRef, useState } from 'react';
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import type { RepoTreeRow } from './gitRepoTreeModel.ts';
import { treeKeyAction } from './gitBranchModel.ts';
import { useGitRowMenu } from './useGitRowMenu.tsx';
import { Icon } from '../common';
import { t } from '../../i18n/i18n.ts';
import './gitViewer.css';

export interface GitRepoTreeProps {
  sessionId: string;
  rows: RepoTreeRow[];
  /** The window's target ('' the session repository). */
  target: string;
  /** FR-GIT-023 AC-2: the limits the search reached, as text. */
  limits: string | null;
  onPick: (path: string) => void;
  onRescan: () => void;
  menuFor: (row: RepoTreeRow) => ContextMenuItem[];
  /** FR-GIT-015 AC-1: the height set by the splitter below; null keeps the stylesheet's. */
  height?: number | null;
}

export function GitRepoTree({ sessionId, rows, target, limits, onPick, onRescan, menuFor, height = null }: GitRepoTreeProps) {
  const [active, setActive] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const menu = useGitRowMenu();
  // NFR-GIT-003 AC-3: an id holds no space, so a path with one still names its row.
  const rowId = (path: string) => `git-repo-${sessionId}-${encodeURIComponent(path || '.')}`;
  const current = rows.find((r) => r.path === active) ?? null;
  const pick = (row: RepoTreeRow) => { if (row.selectable) onPick(row.path); };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (menu.onKey(e, () => (current ? menuFor(current) : null), current ? treeRef.current?.ownerDocument.getElementById(rowId(current.path)) ?? null : null)) return;
    const action = treeKeyAction(rows.map((r) => ({ key: r.path, depth: r.depth, expandable: false })), active, e.key);
    if (!action) return;
    e.preventDefault();
    if ('move' in action) setActive(action.move);
    else if ('activate' in action) { const row = rows.find((r) => r.path === action.activate); if (row) pick(row); }
  };
  return (
    <section className="git-repos" aria-label={t('git.tree.title')} style={height === null ? undefined : { height, maxHeight: 'none' }}>
      <div className="git-nav-head">
        <span className="git-nav-title">{t('git.tree.title')}</span>
        <button type="button" className="git-btn" onClick={onRescan}>{t('git.tree.rescan')}</button>
      </div>
      {limits && <div className="git-nav-note" role="note">{limits}</div>}
      <div
        ref={treeRef}
        className="git-nav-tree"
        role="tree"
        tabIndex={0}
        aria-label={t('git.tree.list')}
        aria-activedescendant={current ? rowId(current.path) : undefined}
        onKeyDown={onKeyDown}
      >
        {rows.map((row) => {
          const bound = menu.bind(() => menuFor(row), () => treeRef.current);
          return (
            <div
              key={row.path || '.'}
              id={rowId(row.path)}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-selected={row.path === target}
              aria-disabled={row.selectable ? undefined : true}
              aria-label={row.ariaLabel}
              data-path={row.path}
              data-active={row.path === active ? '' : undefined}
              className="git-repo-row"
              title={row.why ?? undefined}
              style={{ paddingLeft: 6 + row.depth * 12 }}
              onClick={() => { setActive(row.path); pick(row); }}
              {...bound}
              onContextMenu={(e) => { setActive(row.path); bound.onContextMenu(e); }}
            >
              <Icon name={row.kind === 'session' ? 'folder' : 'hierarchy'} size={12} className="git-repo-icon" />
              <span className="git-branch-main">
                <span className="git-branch-name">
                  {row.label}
                  {row.badge && <span className="git-branch-tag">{row.badge}</span>}
                  {row.head && <span className="git-muted git-repo-head">{row.head}</span>}
                </span>
                {row.flags.length > 0 && <span className="git-branch-sub" data-flags="">{row.flags.join(' · ')}</span>}
              </span>
            </div>
          );
        })}
      </div>
      {menu.element}
    </section>
  );
}
