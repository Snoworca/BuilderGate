// The memory search state the server reports (FR-MEM-021) and the rule that decides when the header
// indicator shows (FR-MEM-022). The browser never compares its clock with the server's: the time a
// busy period has run is the server's busyElapsedMs plus the time since this screen received it.
// @req FR-MEM-021 AC-1
// @req FR-MEM-022 AC-2 AC-3 AC-4

export const MEMORY_SEARCH_STATUS_EVENT = 'memory:search-status';
export const INDICATOR_DELAY_MS = 3000;
export const INDICATOR_FADE_MS = 200;

const STATES = ['idle', 'starting', 'loading', 'indexing', 'ready', 'failed', 'unavailable', 'disabled'] as const;
export type MemorySearchState = (typeof STATES)[number];
const BUSY: ReadonlySet<MemorySearchState> = new Set(['starting', 'loading', 'indexing']);

export interface MemorySearchProgress {
  done: number;
  total: number;
}

export interface MemorySearchStatus {
  state: MemorySearchState;
  analyzer: 'kiwi' | 'basic' | null;
  progress: MemorySearchProgress | null;
  since: string;
  busySince: string | null;
  busyElapsedMs: number | null;
  reason: string | null;
}

/** The screen clock and its timers, passed in so tests can move time by hand. */
export interface IndicatorClock {
  now(): number;
  /** Runs `run` after `ms`; the returned function cancels it. */
  after(ms: number, run: () => void): () => void;
}

export const screenClock: IndicatorClock = {
  now: () => performance.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

/** A status and the screen-clock time (performance.now()) it arrived. */
export interface ReceivedSearchStatus {
  status: MemorySearchStatus;
  receivedAt: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isNullable = <T>(value: unknown, check: (v: unknown) => v is T): value is T | null => value === null || check(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isProgress = (value: unknown): value is MemorySearchProgress => isRecord(value) && isNumber(value.done) && isNumber(value.total);

/** The REST body or the broadcast's data as a status, or null when it is not one. */
export function readSearchStatus(data: unknown): MemorySearchStatus | null {
  if (!isRecord(data)) return null;
  const { state, analyzer, progress, since, busySince, busyElapsedMs, reason } = data;
  if (!STATES.includes(state as MemorySearchState)) return null;
  if (analyzer !== null && analyzer !== 'kiwi' && analyzer !== 'basic') return null;
  if (!isNullable(progress, isProgress) || !isString(since) || !isNullable(busySince, isString)) return null;
  if (!isNullable(busyElapsedMs, isNumber) || !isNullable(reason, isString)) return null;
  return {
    state: state as MemorySearchState,
    analyzer,
    progress: progress === null ? null : { done: progress.done, total: progress.total },
    since,
    busySince,
    busyElapsedMs,
    reason,
  };
}

/** Milliseconds until the indicator shows: 0 shows it now, null never (not busy, or nothing read yet). */
export function msUntilShown(received: ReceivedSearchStatus | null, now: number): number | null {
  if (received === null || !BUSY.has(received.status.state)) return null;
  const elapsed = (received.status.busyElapsedMs ?? 0) + (now - received.receivedAt);
  return Math.max(0, INDICATOR_DELAY_MS - elapsed);
}

/** Rounded down, so 100 % never shows before the work ends; null without a total. */
export function progressPercent(progress: MemorySearchProgress | null): number | null {
  if (progress === null || progress.total <= 0) return null;
  return Math.min(100, Math.max(0, Math.floor((progress.done / progress.total) * 100)));
}
