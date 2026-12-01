// The explorer's tree mode: every visible node, drawn in the order
// selectVisibleRows gives, with no row cap and no windowing (FR-FEX-002 AC-8) —
// scroll restore finds its anchor by name, so every row has to be in the DOM.
//
// Every decision is made elsewhere: selection in decideRowPointer, the expander
// in decideRowClick, double click in decideDoubleClick, dimming in
// rowRenderClass, the right-click target in resolveContextMenuTarget and its
// selection in decideContextMenuSelection. This component only turns events
// into their inputs.
import { HighlightedName } from './HighlightedName.tsx';
import { t } from '../../i18n/i18n.ts';
import { useMemo, type MouseEvent } from 'react';
import { Icon } from '../common';
import type { DirectoryEntry } from '../../types/index.ts';
import type { UseFileTreeResult } from '../../hooks/useFileTree.ts';
import type { UseInlineRenameReturn } from '../../hooks/useInlineRename.ts';
import { isInputElementNode } from '../popout/ownerDocument.ts';
import { decideContextMenuSelection } from './fileExplorerContextMenu.ts';
import {
  decideDoubleClick,
  decideRowClick,
  decideRowPointer,
  resolveContextMenuTarget,
  rowRenderClass,
  openRowClass,
  type ExplorerClipboard,
  type NodeRow,
} from './fileRowInteraction.ts';
import { canGoUp, indexEntriesByPath, selectVisibleRows } from './fileTreeState.ts';
import {
  COLUMN_LABELS,
  LIST_COLUMNS,
  entryIcon,
  formatEntryMetaLine,
  formatEntryModified,
  formatEntrySize,
  nextSort,
  sortDirectionOf,
  sortEntries,
  type ListSort,
  type ListSortDir,
} from './fileListView.ts';

/**
 * A column header's sort arrow: the chevron points down for descending and is
 * turned over for ascending. aria-sort on the header already says the same to
 * assistive technology, so the drawing is decoration. Shared with list mode.
 */
export function SortGlyph({ dir }: { dir: ListSortDir | null }) {
  if (dir === null) return null;
  return <Icon name="chevron-down" className={dir === 'asc' ? 'fx-sort-glyph fx-sort-asc' : 'fx-sort-glyph'} />;
}

/** Where a right click (or a long press) asked for the menu, after the selection settled. */
export interface FileExplorerMenuRequest {
  x: number;
  y: number;
  /** A row, or blank space standing for the folder being shown. */
  target: 'item' | 'empty';
  path: string | null;
  isDir: boolean;
}

/** The row being renamed and the inline editor's controls, owned by the window. */
export type FileRowRename = Pick<UseInlineRenameReturn, 'editName' | 'inputRef' | 'handleChange' | 'handleKeyDown' | 'handleBlur'> & {
  path: string;
};

export interface FileTreeViewProps {
  tree: UseFileTreeResult;
  clipboard?: ExplorerClipboard | null;
  /** A double click on an openable file. Opening is the editor's, never the explorer's. */
  onOpenFile: (filePath: string) => void;
  onOpenMenu?: (request: FileExplorerMenuRequest) => void;
  renaming?: FileRowRename | null;
  /** The header sort, shared with list mode through the tab; null keeps the server's order. */
  sort?: ListSort | null;
  onSortChange?: (sort: ListSort) => void;
  /** Files open in the editor (openFileKeys), drawn bold. */
  openFileKeys?: ReadonlySet<string>;
  /** FR-FEX-026 AC-2: the phone's 여러 개 선택 mode — a tap toggles a row instead of replacing. */
  multiSelect?: boolean;
  /** FR-FEX-014: only matching rows (and their visible ancestors) are drawn. */
  filterText?: string;
  /** FR-FEX-030: rows can be dragged onto a folder (off on a touch screen). */
  rowsDraggable?: boolean;
  /** FR-UIDS-025 AC-2: a phone draws each row as the name over a size · time line, no columns. */
  mobile?: boolean;
}

// @req FR-FEX-002
// @req FR-FEX-011
export function FileTreeView({
  tree, clipboard = null, onOpenFile, onOpenMenu, renaming = null, sort = null, onSortChange, openFileKeys, filterText = '', multiSelect = false, rowsDraggable = false, mobile = false,
}: FileTreeViewProps) {
  // Each directory's listing is sorted once per sort, not on every selection
  // click: a listing is replaced on reload, never mutated, so it keys the cache.
  const sortedListings = useMemo(() => new WeakMap<readonly DirectoryEntry[], readonly DirectoryEntry[]>(), [sort]);
  const orderEntries = (entries: readonly DirectoryEntry[]): readonly DirectoryEntry[] => {
    if (sort === null) return entries;
    const cached = sortedListings.get(entries);
    if (cached !== undefined) return cached;
    const sorted = sortEntries(entries, sort);
    sortedListings.set(entries, sorted);
    return sorted;
  };
  // The header sort orders every expanded level; without one the server's order stands.
  const rows = selectVisibleRows(tree.state, sort === null ? undefined : (entries) => orderEntries(entries), filterText);
  // Dates and sizes for the Finder-style columns. The index changes only when a
  // listing loads, not on each selection click.
  const entriesByPath = useMemo(() => indexEntriesByPath(tree.state), [tree.state.childrenByPath]); // eslint-disable-line react-hooks/exhaustive-deps
  // Shift-range selection walks exactly the rows drawn here, in this order.
  const nodePaths = rows.flatMap((row) => (row.kind === 'node' ? [row.path] : []));

  const toggle = (path: string) => {
    if (tree.state.expandedPaths.has(path)) tree.collapse(path);
    else void tree.expandChain(path);
  };

  const handleRowClick = (event: MouseEvent<HTMLDivElement>, row: NodeRow) => {
    const decision = decideRowPointer({
      button: event.button,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
      isSelected: tree.state.selectedPaths.has(row.path),
      toggleMode: multiSelect,
    });
    if (decision.type !== 'select') return;
    tree.dispatch({ type: 'CLICK_ROW', path: row.path, mods: decision.mods, orderedPaths: nodePaths });
  };

  // The expander only toggles; it must not also select the row it sits on.
  const handleExpanderClick = (event: MouseEvent<HTMLSpanElement>, row: NodeRow) => {
    event.stopPropagation();
    const decision = decideRowClick({
      targetPart: 'expander',
      mode: tree.state.mode,
      isDir: row.type === 'directory',
      mods: { ctrl: event.ctrlKey || event.metaKey, shift: event.shiftKey },
    });
    if (decision.type === 'toggle-expand') toggle(row.path);
  };

  // One delegated handler for the whole list, because '..' is not a node and has
  // no NodeRow to decide on; every other row goes through decideDoubleClick.
  const handleDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    // Double clicking a word in the rename box selects it; it must not open the file.
    if (isInputElementNode(target)) return;
    if (target.closest('[data-up]') !== null) {
      void tree.goUp();
      return;
    }
    const path = target.closest('[data-path]')?.getAttribute('data-path');
    const row = rows.find((candidate): candidate is NodeRow => candidate.kind === 'node' && candidate.path === path);
    if (row === undefined) return;
    const decision = decideDoubleClick(row, tree.state.mode);
    if (decision.type === 'open-editor') onOpenFile(decision.path);
    else if (decision.type === 'toggle-expand') toggle(decision.path);
    else if (decision.type === 'enter') void tree.enterChain(decision.path);
  };

  // The selection is settled before the menu opens, so every menu action reads
  // the selection it was opened for.
  const presentMenu = (clickedPath: string | null, x: number, y: number) => {
    const decision = decideContextMenuSelection(tree.state.selectedPaths, clickedPath);
    if (decision.targets.length === 0) tree.dispatch({ type: 'CLEAR_SELECTION' });
    else if (clickedPath !== null && !tree.state.selectedPaths.has(clickedPath)) {
      tree.dispatch({ type: 'CLICK_ROW', path: clickedPath, mods: { ctrl: false, shift: false }, orderedPaths: nodePaths });
    }
    const row = rows.find((candidate): candidate is NodeRow => candidate.kind === 'node' && candidate.path === clickedPath);
    onOpenMenu?.({
      x,
      y,
      target: clickedPath === null ? 'empty' : 'item',
      path: clickedPath,
      // Blank space stands for the folder being shown.
      isDir: row === undefined || row.type === 'directory',
    });
  };

  // One handler on the container: a row resolves by data-path, blank space is
  // the folder, and '..' gets no menu at all.
  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    const target = resolveContextMenuTarget(event.target as Element);
    if (target.kind === 'none') {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    presentMenu(target.kind === 'item' ? target.path : null, event.clientX, event.clientY);
  };

  return (
    <div className={`fx-rows fx-tree${mobile ? ' fx-mobile' : ''}`} role="tree" onDoubleClick={handleDoubleClick} onContextMenu={handleContextMenu}>
      {/* Column headings as in Finder's list view. Not a row: no data-path, so
          right-clicking it is blank space. */}
      <div className="fx-tree-head" role="presentation">
        {LIST_COLUMNS.map((column) => (
          <button
            key={column}
            type="button"
            className={`fx-tree-head-cell ${column === 'name' ? 'fx-tree-head-name' : `fx-col-${column}`}`}
            aria-sort={sort?.key === column ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            onClick={() => onSortChange?.(nextSort(sort, column))}
          >
            {t(COLUMN_LABELS[column])}
            <SortGlyph dir={sortDirectionOf(sort, column)} />
          </button>
        ))}
      </div>
      {canGoUp(tree.state) && filterText === '' && (
        <div className="fx-row fx-up-row" data-up="true">
          <span className="fx-expander fx-leaf" />
          <span className="fx-name">..</span>
        </div>
      )}
      {rows.map((row) => {
        // '..' is drawn above, outside the node list, and never as a node.
        if (row.kind !== 'node') return null;
        const isDir = row.type === 'directory';
        const expanded = isDir && tree.state.expandedPaths.has(row.path);
        const child = tree.state.childrenByPath.get(row.path);
        return (
          <div
            key={row.path}
            className={`fx-row ${isDir ? 'fx-dir' : 'fx-file'} ${rowRenderClass(row, clipboard)}${openRowClass(row, openFileKeys)}`}
            role="treeitem"
            aria-selected={tree.state.selectedPaths.has(row.path)}
            aria-expanded={isDir ? expanded : undefined}
            draggable={rowsDraggable}
            data-path={row.path}
            data-name={row.name}
            data-depth={row.depth}
            onClick={(event) => handleRowClick(event, row)}
          >
            {/* One 16px cell per ancestor with a line down its middle, under that
                ancestor's expander: the cells are the indent, and an opened folder's
                children hang from a visible line (as in Obsidian). */}
            {Array.from({ length: row.depth }, (_, level) => (
              <span key={level} className="fx-guide" aria-hidden="true" />
            ))}
            <span
              className={`fx-expander${isDir ? '' : ' fx-leaf'}${expanded ? ' fx-open' : ''}`}
              onClick={(event) => handleExpanderClick(event, row)}
            >
              {isDir && <Icon name="chevron-right" />}
            </span>
            <span className="fx-icon">{entryIcon({ name: row.name, isDirectory: isDir, expanded })}</span>
            {renaming?.path === row.path ? (
              <input
                className="fx-rename-input"
                aria-label={t('fileExplorer.rename.label')}
                ref={renaming.inputRef}
                value={renaming.editName}
                onChange={renaming.handleChange}
                onKeyDown={renaming.handleKeyDown}
                onBlur={renaming.handleBlur}
                onClick={(event) => event.stopPropagation()}
              />
            ) : mobile ? (
              // @req FR-UIDS-025 AC-2
              <span className="fx-name-stack">
                <span className="fx-name"><HighlightedName name={row.name} text={filterText} /></span>
                <span className="fx-meta-line">{formatEntryMetaLine(entriesByPath.get(row.path) ?? { type: row.type, size: 0, modified: '' })}</span>
              </span>
            ) : (
              <span className="fx-name"><HighlightedName name={row.name} text={filterText} /></span>
            )}
            {child?.status === 'loading' && <span className="fx-meta">…</span>}
            {child?.status === 'error' && <span className="fx-meta fx-error-text">{child.error}</span>}
            {!mobile && <span className="fx-meta fx-col-modified">{formatEntryModified(entriesByPath.get(row.path)?.modified ?? '')}</span>}
            {!mobile && <span className="fx-meta fx-col-size">{formatEntrySize(entriesByPath.get(row.path) ?? { type: row.type, size: 0 })}</span>}
          </div>
        );
      })}
    </div>
  );
}
