// The list of the memory window: read for the filter and the query, read on at its end, and read again,
// as far as it was loaded, when memories change or the socket comes back.
// @req FR-MEM-030 AC-2 AC-4 AC-5
import { useCallback, useEffect, useRef, useState } from 'react';
import { useServerFeed } from '../../hooks/useServerFeed.ts';
import {
  MEMORY_CHANGED_EVENT, readPages, withoutRepeats,
  type MemoryPage, type MemoryQuery, type MemoryRefusal, type MemoryViewerClient,
} from './memoryViewerModel.ts';

export interface MemoryChange {
  kind: 'added' | 'updated' | 'removed';
  ids: number[];
}

export interface MemoryList {
  page: MemoryPage | null;
  /** Why the last read failed; the page read before stays. */
  failure: MemoryRefusal | null;
  reload: () => Promise<void>;
  loadMore: () => Promise<void>;
}

function readChange(data: unknown): MemoryChange | null {
  const change = data as Partial<MemoryChange> | null;
  return Array.isArray(change?.ids) && typeof change.kind === 'string' ? change as MemoryChange : null;
}

export function useMemoryList(client: MemoryViewerClient, { scope, workspaceId, query }: MemoryQuery, onChange: (change: MemoryChange) => void): MemoryList {
  const [page, setPage] = useState<MemoryPage | null>(null);
  const [failure, setFailure] = useState<MemoryRefusal | null>(null);
  const pageRef = useRef<MemoryPage | null>(null);
  /** Only the newest read may answer: a slow one for an older filter is dropped. */
  const requestRef = useRef(0);
  const readRef = useRef(false);
  const loadingMoreRef = useRef(false);

  const show = useCallback((next: MemoryPage) => {
    pageRef.current = next;
    setPage(next);
    setFailure(null);
  }, []);

  const read = useCallback(async (atLeast: number) => {
    const request = ++requestRef.current;
    const answer = await readPages(client, { scope, workspaceId, query }, atLeast);
    if (request !== requestRef.current) return;
    readRef.current = true;
    if (answer.ok) show(answer.value);
    else setFailure(answer.refusal);
  }, [client, scope, workspaceId, query, show]);

  useEffect(() => {
    void read(1);
    return () => { requestRef.current += 1; };
  }, [read]);

  const reload = useCallback(() => read(pageRef.current?.items.length ?? 1), [read]);

  const loadMore = useCallback(async () => {
    const shown = pageRef.current;
    if (!shown?.nextCursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const request = requestRef.current;
    const answer = await client.browse({ scope, workspaceId, query, cursor: shown.nextCursor });
    loadingMoreRef.current = false;
    // A re-read finished meanwhile: this page would be put behind the older list.
    if (request !== requestRef.current || pageRef.current !== shown) return;
    if (answer.ok) show({ ...answer.value, items: withoutRepeats([...shown.items, ...answer.value.items]) });
    else setFailure(answer.refusal);
  }, [client, scope, workspaceId, query, show]);

  useServerFeed<MemoryChange | 'connected'>({
    read: () => Promise.resolve('connected'),
    event: MEMORY_CHANGED_EVENT,
    parse: readChange,
    onValue: (value) => {
      // The first connect comes with the first read, which is on its way.
      if (value === 'connected' && !readRef.current) return;
      if (value !== 'connected') onChange(value);
      void reload();
    },
  });

  return { page, failure, reload, loadMore };
}
