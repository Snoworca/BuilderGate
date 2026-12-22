// A history read newest first, a page at a time. Reading the newest again keeps the older pages already on screen.
// @req FR-MEM-032 AC-3
// @req FR-SBOARD-016 AC-3
import { useCallback, useEffect, useRef, useState } from 'react';
import { withoutRepeats } from './memoryViewerModel.ts';

export interface HistoryPage<T> {
  items: T[];
  nextCursor: string | null;
}
type PageAnswer<T> = { ok: true; value: HistoryPage<T> } | { ok: false; refusal: { message: string } };

export interface HistoryPages<T> {
  /** null until the first page came. */
  page: HistoryPage<T> | null;
  failure: string | null;
  readNewest: () => Promise<void>;
  readOlder: () => Promise<void>;
}

/** The newest page in front of what was read before; a page that does not reach it starts over. */
function withNewest<T extends { id: number }>(before: HistoryPage<T> | null, newest: HistoryPage<T>): HistoryPage<T> {
  const known = new Set(before?.items.map(({ id }) => id));
  if (before === null || !newest.items.some(({ id }) => known.has(id))) return newest;
  return { items: withoutRepeats([...newest.items, ...before.items]), nextCursor: before.nextCursor };
}

/** `readPage` must keep its identity: a new one is read at once. */
export function useHistoryPages<T extends { id: number }>(readPage: (cursor?: string) => Promise<PageAnswer<T>>): HistoryPages<T> {
  const [page, setPage] = useState<HistoryPage<T> | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const requestRef = useRef(0);

  const read = useCallback(async (cursor?: string) => {
    const request = ++requestRef.current;
    const answer = await readPage(cursor);
    if (request !== requestRef.current) return;
    setFailure(answer.ok ? null : answer.refusal.message);
    if (!answer.ok) return;
    setPage((before) => (cursor === undefined || before === null
      ? withNewest(before, answer.value)
      : { items: withoutRepeats([...before.items, ...answer.value.items]), nextCursor: answer.value.nextCursor }));
  }, [readPage]);

  useEffect(() => {
    void read();
    return () => { requestRef.current += 1; };
  }, [read]);

  return { page, failure, readNewest: () => read(), readOlder: () => read(page?.nextCursor ?? undefined) };
}
