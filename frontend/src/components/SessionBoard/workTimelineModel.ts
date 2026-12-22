// FR-SBOARD-023: the timeline as the server puts it together, and what a view of it needs: the range, the axis, the words.
import type { MessageKey } from '../../i18n/i18n.ts';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import type { IconName } from '../common/iconGlyphs.ts';
import type { ChipTone } from '../ui/uiClasses.ts';
import type { WaitingState } from './sessionBoardModel.ts';

export interface TimelineSegment {
  kind: 'work' | 'wait' | 'idle';
  from: string;
  to: string;
  /** For a wait only. */
  state?: WaitingState;
  reason?: string | null;
}

export interface TimelineSession {
  sessionKey: string;
  name: string;
  open: boolean;
  workedMs: number;
  waitedMs: number;
  /** Empty for the only session of a work. */
  segments: TimelineSegment[];
}

export type TimelineWorkState = 'active' | 'waiting' | 'resting' | 'merged' | 'closed';

export interface TimelineWork {
  key: string;
  repo: string | null;
  issue: number | null;
  branch: string | null;
  name: string;
  state: TimelineWorkState;
  start: string;
  end: string;
  workedMs: number;
  waitedMs: number;
  segments: TimelineSegment[];
  merges: Array<{ pr: number; at: string }>;
  sessions: TimelineSession[];
}

export interface TimelineGroup {
  key: string;
  kind: 'session' | 'workspace';
  name: string;
  sessionKey: string | null;
  works: TimelineWork[];
}

export interface WorkTimeline {
  from: string;
  now: string;
  groups: TimelineGroup[];
}

export const TIMELINE_RANGES = ['today', 'week'] as const;
export type TimelineRange = (typeof TIMELINE_RANGES)[number];
export const TIMELINE_RANGE_LABEL = { today: 'sessionTimeline.range.today', week: 'sessionTimeline.range.week' } satisfies Record<TimelineRange, MessageKey>;

// @req FR-SBOARD-023 AC-2
export const WORK_STATE_LOOK = {
  active: { label: 'sessionTimeline.state.active', tone: 'accent', icon: undefined },
  waiting: { label: 'sessionTimeline.state.waiting', tone: 'warn', icon: undefined },
  resting: { label: 'sessionTimeline.state.resting', tone: 'neutral', icon: undefined },
  merged: { label: 'sessionTimeline.state.merged', tone: 'ok', icon: 'check-circle' },
  closed: { label: 'sessionTimeline.state.closed', tone: 'neutral', icon: undefined },
} satisfies Record<TimelineWorkState, { label: MessageKey; tone: ChipTone; icon: IconName | undefined }>;

// @req FR-SBOARD-023 AC-1
/** Today, or today and the six days before it, by this computer's calendar. */
export function rangeStart(range: TimelineRange, now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (range === 'week' ? 6 : 0));
}

export function durationText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return t('sessionTimeline.underMinute');
  if (minutes < 60) return t('sessionBoard.waited.minutes', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('sessionBoard.waited.hoursMinutes', { hours, minutes: minutes % 60 });
  return t('sessionBoard.waited.daysHours', { days: Math.floor(hours / 24), hours: hours % 24 });
}

const HOUR = 60;
const TICK_MINUTES = [10, 15, 30, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR];
const MOST_TICKS = 9;

export interface AxisTick {
  at: number;
  label: string;
}

const timeFormat = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(activeLanguage(), options);

// @req FR-SBOARD-023 AC-3
/** Round local times inside the drawn part, at most nine; midnight is named by its day. */
export function axisTicks(fromMs: number, toMs: number): AxisTick[] {
  const step = TICK_MINUTES.find((minutes) => (toMs - fromMs) / (minutes * 60_000) <= MOST_TICKS) ?? 24 * HOUR;
  const time = timeFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const day = timeFormat({ month: 'numeric', day: 'numeric' });
  const from = new Date(fromMs);
  const ticks: AxisTick[] = [];
  // Counted in local minutes, so a day of 23 or 25 hours keeps its ticks on the round times.
  for (let minutes = 0; ; minutes += step) {
    const tick = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 0, minutes);
    if (tick.getTime() > toMs) return ticks;
    if (tick.getTime() >= fromMs) ticks.push({ at: tick.getTime(), label: (tick.getHours() === 0 && tick.getMinutes() === 0 ? day : time).format(tick) });
  }
}

/** From the first thing drawn, so a morning is not half a page of empty night. */
export function drawnFrom(timeline: WorkTimeline): number {
  const from = Date.parse(timeline.from);
  const first = Math.min(...timeline.groups.flatMap((group) => group.works.flatMap((work) => work.segments.map((segment) => Date.parse(segment.from)))));
  if (!Number.isFinite(first)) return from;
  const hour = new Date(first);
  hour.setMinutes(0, 0, 0);
  return Math.max(from, hour.getTime());
}

/** "09:10 – 10:40", with the days when it does not stay in today. */
export function spanText(from: string, to: string, now: number): string {
  const today = new Date(now).toDateString();
  const inToday = [from, to].every((at) => new Date(at).toDateString() === today);
  const format = timeFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(inToday ? {} : { month: 'numeric', day: 'numeric' }) });
  return `${format.format(new Date(from))} – ${format.format(new Date(to))}`;
}
