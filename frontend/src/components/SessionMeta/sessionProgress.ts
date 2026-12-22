// The four progress states in one place: their words, tones and menu, and how old a report is.
import { activeLanguage, t, type MessageKey } from '../../i18n/i18n.ts';
import { formatRelativeTime } from '../../utils/relativeTime.ts';
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import type { ChipTone } from '../ui/uiClasses.ts';
import type { ProgressReport, ProgressState } from './sessionMetaTypes.ts';

export const PROGRESS_STATES = ['in_progress', 'blocked', 'review', 'done'] as const satisfies readonly ProgressState[];

export const PROGRESS_LOOK = {
  in_progress: { label: 'sessionMeta.progress.in_progress', tone: 'neutral' },
  blocked: { label: 'sessionMeta.progress.blocked', tone: 'danger' },
  review: { label: 'sessionMeta.progress.review', tone: 'accent' },
  done: { label: 'sessionMeta.progress.done', tone: 'ok' },
} satisfies Record<ProgressState, { label: MessageKey; tone: ChipTone }>;

const STALE_AFTER_MS = 2 * 60 * 60_000;

export function progressLabel(state: ProgressState | null): string {
  return t(state === null ? 'sessionMeta.progress.none' : PROGRESS_LOOK[state].label);
}

// @req FR-SBOARD-014 AC-6
/** `onChoose` gets null for clear. */
export function progressMenuItems(current: ProgressState | null, onChoose: (state: ProgressState | null) => void): ContextMenuItem[] {
  return [
    ...PROGRESS_STATES.map((state) => ({ label: progressLabel(state), checked: state === current, onClick: () => onChoose(state) })),
    { separator: true },
    { label: t('sessionMeta.progress.clear'), onClick: () => onChoose(null) },
  ];
}

// @req FR-SBOARD-014 AC-3
export function isStaleReport(report: ProgressReport | null, now: number): boolean {
  return report !== null && report.state !== 'done' && now - Date.parse(report.reportedAt) > STALE_AFTER_MS;
}

// @req FR-SBOARD-014 AC-3
export function reportedAgo(reportedAt: string, now: number): string {
  return formatRelativeTime(Math.min(Date.parse(reportedAt), now), now, activeLanguage(), t('sessionMeta.justNow'));
}
