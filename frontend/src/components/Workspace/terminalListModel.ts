/**
 * FR-UIDS-024: the terminal list's search and status, and the scroll that keeps the active tab
 * in view. Pure so render-free tests can import it.
 */

// @req FR-UIDS-024 AC-4
export function filterTerminalList<T extends { name: string; cwd?: string }>(tabs: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...tabs];
  return tabs.filter(tab => [tab.cwd ?? '', tab.name]
    .some(field => field.toLowerCase().includes(needle)));
}

export type TerminalListStatus = 'awaiting' | 'running' | 'idle' | 'disconnected';

// @req FR-UIDS-024 AC-3
export function terminalListStatus(tab: { status: 'running' | 'idle' | 'disconnected'; awaitingInput?: boolean }): TerminalListStatus {
  if (tab.awaitingInput === true) return 'awaiting';
  return tab.status;
}

/** The scrollLeft that shows the whole item with `margin` on each side, or null when it already shows. */
// @req FR-UIDS-024 AC-2
export function revealScrollLeft(input: {
  scrollLeft: number;
  viewportWidth: number;
  itemLeft: number;
  itemWidth: number;
  margin: number;
}): number | null {
  const { scrollLeft, viewportWidth, itemLeft, itemWidth, margin } = input;
  const start = itemLeft - margin;
  const end = itemLeft + itemWidth + margin;
  if (start >= scrollLeft && end <= scrollLeft + viewportWidth) return null;
  if (start < scrollLeft || end - start > viewportWidth) return Math.max(0, start);
  return end - viewportWidth;
}
