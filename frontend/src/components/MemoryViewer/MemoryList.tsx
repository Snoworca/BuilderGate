// The rows of the memory window: a check box and the memory itself, the scroll place kept across re-reads.
// @req FR-MEM-030 AC-2 AC-3 AC-5 AC-8
import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { Chip } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { MemoryScopeChip } from './MemoryScopeChip.tsx';
import type { MemoryItem } from './memoryViewerModel.ts';
import { absoluteTime, relativeTime, workspaceName, writerName } from './memoryViewerText.ts';

/** This close to the end of the list, the next page is read. */
const LOAD_MORE_WITHIN_PX = 400;

export interface MemoryListProps {
  items: readonly MemoryItem[];
  workspaceNames: ReadonlyMap<string, string>;
  selectedId: number | null;
  checked: ReadonlyMap<number, MemoryItem>;
  freshIds: ReadonlySet<number>;
  onOpen: (item: MemoryItem) => void;
  onCheck: (item: MemoryItem) => void;
  onDelete: (item: MemoryItem) => void;
  onNearEnd: () => void;
}

const rowsOf = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>('[data-memory-id]')];

export function MemoryList({ items, workspaceNames, selectedId, checked, freshIds, onOpen, onCheck, onDelete, onNearEnd }: MemoryListProps) {
  const listRef = useRef<HTMLUListElement>(null);
  /** The first row in view and where it stood, while the list is scrolled down. */
  const anchorRef = useRef<{ id: string; top: number } | null>(null);

  const rememberPlace = (list: HTMLElement) => {
    const first = list.scrollTop > 0 ? rowsOf(list).find((row) => row.offsetTop + row.offsetHeight >= list.scrollTop) : undefined;
    anchorRef.current = first?.dataset.memoryId === undefined ? null : { id: first.dataset.memoryId, top: first.offsetTop };
  };

  useLayoutEffect(() => {
    const list = listRef.current;
    const anchor = anchorRef.current;
    if (list === null || anchor === null) return;
    const row = rowsOf(list).find((one) => one.dataset.memoryId === anchor.id);
    if (row === undefined || row.offsetTop === anchor.top) return;
    list.scrollTop += row.offsetTop - anchor.top;
    anchorRef.current = { id: anchor.id, top: row.offsetTop };
  }, [items]);

  const moveFocus = (event: KeyboardEvent<HTMLElement>, item: MemoryItem) => {
    if (event.key === 'Delete') {
      onDelete(item);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const row = event.currentTarget.closest('li');
    const next = event.key === 'ArrowDown' ? row?.nextElementSibling : row?.previousElementSibling;
    next?.querySelector<HTMLElement>('.memory-row-open')?.focus();
  };

  return (
    <ul
      ref={listRef}
      className="memory-list"
      aria-label={t('memoryViewer.tab.memory')}
      onScroll={(event) => {
        const list = event.currentTarget;
        rememberPlace(list);
        if (list.scrollHeight - list.scrollTop - list.clientHeight < LOAD_MORE_WITHIN_PX) onNearEnd();
      }}
    >
      {items.map((item) => (
        <li key={item.id} data-memory-id={item.id} className={`memory-row${item.id === selectedId ? ' is-current' : ''}`}>
          <label className="memory-row-check">
            <input type="checkbox" checked={checked.has(item.id)} aria-label={t('memoryViewer.selectOne', { id: item.id })} onChange={() => onCheck(item)} />
          </label>
          <button type="button" className="memory-row-open" aria-current={item.id === selectedId ? 'true' : undefined} onClick={() => onOpen(item)} onKeyDown={(event) => moveFocus(event, item)}>
            <span className="memory-row-top">
              <MemoryScopeChip scope={item.scope} />
              <span className="memory-row-workspace">{workspaceName(item, workspaceNames)}</span>
              {freshIds.has(item.id) && <Chip tone="ok">{t('memoryViewer.new')}</Chip>}
              <time dateTime={item.updatedAt} title={absoluteTime(item.updatedAt)}>{relativeTime(item.updatedAt)}</time>
            </span>
            <span className="memory-row-preview">{item.content}</span>
            <span className="memory-row-author">{writerName(item.author)} · #{item.id}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
