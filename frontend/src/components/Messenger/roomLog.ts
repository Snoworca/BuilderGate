// The messages of the open room that this browser holds: the latest page and what was loaded or pushed out before it.
// @req FR-MSG-043
import type { RoomDetail, RoomMessage } from './messengerTypes.ts';

export interface RoomLog {
  detail: RoomDetail | null;
  /** Messages before the latest page, oldest first, with no gap up to it. */
  older: RoomMessage[];
  hasOlder: boolean;
}

export const EMPTY_ROOM_LOG: RoomLog = { detail: null, older: [], hasOlder: false };

const firstSeq = (messages: RoomMessage[]) => messages.find((message) => message.seq !== null)?.seq ?? null;

/** The seq of the first message held, which the next earlier page ends before. */
export function firstHeldSeq(log: RoomLog): number | null {
  return firstSeq(log.older) ?? firstSeq(log.detail?.messages ?? []);
}

// @req FR-MSG-043 AC-4
/** The log after a refetch: messages the new page no longer has stay, unless some between them were never received. */
export function withLatest(log: RoomLog, next: RoomDetail, pageSize: number): RoomLog {
  const full = next.messages.length >= pageSize;
  const held = log.detail?.messages ?? [];
  const start = firstSeq(next.messages);
  const last = held.reduce((max, message) => Math.max(max, message.seq ?? 0), 0);
  if (start === null || held.length === 0 || last + 1 < start) return { detail: next, older: [], hasOlder: full };
  const older = [...log.older, ...held].filter((message) => message.seq !== null && message.seq < start);
  return { detail: next, older, hasOlder: log.hasOlder || (older.length === 0 && full) };
}

/** The log with the page before `before` in front; unchanged when the log no longer starts there. */
export function withOlder(log: RoomLog, before: number, page: RoomMessage[], pageSize: number): RoomLog {
  if (firstHeldSeq(log) !== before) return log;
  return { ...log, older: [...page, ...log.older], hasOlder: page.length >= pageSize };
}
