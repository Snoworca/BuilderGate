// Where the conversation log scrolls when messages come in above one the reader is looking at.
// @req FR-MSG-043
import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { LogItem } from './messengerModel.ts';

export interface Reveal {
  /** The top of the message below, from the start of the log's content. */
  anchorTop: number;
  /** How far below the top of the view it was. */
  offset: number;
  /** The message just before it, or null to only keep the place. */
  previous: { top: number } | null;
  viewHeight: number;
}

/** How much of a message kept in view shows at least, at the bottom of the view. */
const PEEK = 48;

// @req FR-MSG-043 AC-1 AC-2
/** Keeps the message below where it was; moves it down only as far as the one before it needs, its end first when it is too tall for the view. */
export function revealScrollTop({ anchorTop, offset, previous, viewHeight }: Reveal): number {
  const kept = anchorTop - offset;
  if (previous === null) return kept;
  return Math.min(kept, Math.max(previous.top, anchorTop - viewHeight + PEEK));
}

export interface Place {
  id: string;
  /** How far below the top of the view it is. */
  offset: number;
}

type Change = 'expand' | 'older' | 'filter';

interface Held {
  /** What to keep in view; null goes to the end of the log once the change came. */
  place: Place | null;
  change: Change;
  /** The log around the place before the change (see markOf). */
  mark: string | undefined;
}

export interface LogAnchor {
  /** The first item reaching into the view, and where it is. */
  firstVisible: () => Place | null;
  placeOf: (id: string) => Place;
  /** Shows what a change puts just before `id`, keeping `id` in view; null: nothing is below, so the end shows. */
  reveal: (id: string | null, change: 'expand' | 'older') => void;
  /** Puts an item back at its place, inside the view, over the next render. */
  keep: (place: Place) => void;
  /** Forgets a change that has not come. */
  release: () => void;
  /** The reader scrolled: the kept item is now elsewhere in the view. */
  scrolled: () => void;
}

export const itemId = (item: LogItem) => (item.kind === 'fold' ? `fold:${item.key}` : item.message.clientMsgId);

/** Messages carry their index among the messages as data-msgr-nav, folds their id as data-msgr-fold. */
export function useLogAnchor(logRef: RefObject<HTMLDivElement | null>, items: LogItem[], onMoved: () => void): LogAnchor {
  const heldRef = useRef<Held | null>(null);
  const ids = items.map(itemId);
  const rects = () => {
    const found = new Map<string, DOMRect>();
    const messageIds = items.flatMap((item) => (item.kind === 'message' ? [itemId(item)] : []));
    for (const row of logRef.current?.querySelectorAll<HTMLElement>('[data-msgr-nav], [data-msgr-fold]') ?? []) {
      const id = row.dataset.msgrFold ?? messageIds[Number(row.dataset.msgrNav)];
      if (id !== undefined) found.set(id, row.getBoundingClientRect());
    }
    return found;
  };
  const viewTop = () => logRef.current?.getBoundingClientRect().top ?? 0;
  const placeOf = (id: string): Place => ({ id, offset: (rects().get(id)?.top ?? viewTop()) - viewTop() });
  const markOf = (id: string | null, change: Change) => {
    if (id !== null) return ids[ids.indexOf(id) - 1];
    return change === 'older' ? ids[0] : ids.join('\n');
  };

  useLayoutEffect(() => {
    const held = heldRef.current;
    const log = logRef.current;
    if (held === null || log === null) return;
    const changed = markOf(held.place?.id ?? null, held.change) !== held.mark;
    // Earlier messages come some renders later; the other changes are in this one or not at all.
    if (held.change === 'older' && !changed) return;
    heldRef.current = null;
    if (held.place === null) {
      if (changed) log.scrollTop = log.scrollHeight;
      return;
    }
    const rows = rects();
    const row = rows.get(held.place.id);
    if (row === undefined) return;
    const origin = viewTop() - log.scrollTop;
    const previous = held.change !== 'filter' && changed ? rows.get(ids[ids.indexOf(held.place.id) - 1]) : undefined;
    log.scrollTop = revealScrollTop({
      anchorTop: row.top - origin,
      offset: held.place.offset,
      previous: previous === undefined ? null : { top: previous.top - origin },
      viewHeight: log.clientHeight,
    });
    onMoved();
  });

  return {
    placeOf,
    firstVisible: () => {
      const rows = rects();
      const id = ids.find((candidate) => (rows.get(candidate)?.bottom ?? viewTop()) > viewTop());
      return id === undefined ? null : placeOf(id);
    },
    reveal: (id, change) => { heldRef.current = { place: id === null ? null : placeOf(id), change, mark: markOf(id, change) }; },
    keep: (place) => {
      const lowest = Math.max(0, (logRef.current?.clientHeight ?? 0) - PEEK);
      heldRef.current = { place: { ...place, offset: Math.min(place.offset, lowest) }, change: 'filter', mark: undefined };
    },
    release: () => { heldRef.current = null; },
    scrolled: () => {
      const held = heldRef.current;
      if (held === null) return;
      if (held.place === null) heldRef.current = null;
      else if (ids.includes(held.place.id)) held.place = placeOf(held.place.id);
    },
  };
}
