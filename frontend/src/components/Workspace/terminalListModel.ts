/**
 * FR-UIDS-024: the mobile tab strip's short names, the terminal list's search and status, and
 * the scroll that keeps the active tab in view. Pure so render-free tests can import it.
 */

const SEPARATORS = /[\\/:]/;

function lastSegment(text: string): string {
  const trimmed = text.replace(/[\\/]+$/, '');
  if (trimmed === '') return text.length > 0 ? text.charAt(0) : '';
  const parts = trimmed.split(SEPARATORS).filter(part => part !== '');
  return parts.length > 0 ? parts[parts.length - 1] : trimmed;
}

// @req FR-UIDS-024 AC-1
export function tabShortName(tab: { name: string; cwd?: string }): string {
  const cwd = tab.cwd?.trim() ?? '';
  if (cwd !== '') return lastSegment(cwd);
  return lastSegment(tab.name) || tab.name;
}

/** What a mobile tab shows: the folder name (the default) or the session title. */
export type MobileTabLabelMode = 'folder' | 'title';

// @req FR-UIDS-024 AC-1 AC-6
export function mobileTabLabel(tab: { name: string; cwd?: string }, mode: MobileTabLabelMode): string {
  return mode === 'title' ? tab.name : tabShortName(tab);
}

// @req FR-UIDS-024 AC-4
export function filterTerminalList<T extends { name: string; cwd?: string }>(tabs: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...tabs];
  return tabs.filter(tab => [tabShortName(tab), tab.cwd ?? '', tab.name]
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
