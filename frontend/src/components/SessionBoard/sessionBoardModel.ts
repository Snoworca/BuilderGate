// FR-SBOARD-003: the waiting sessions as the server lists them, and the words for a state and a waited time.
import type { MessageKey } from '../../i18n/i18n.ts';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import type { ChipTone } from '../ui/uiClasses.ts';
import type { IconName } from '../common/iconGlyphs.ts';

export type WaitingState = 'waiting_input' | 'decision_pending' | 'limited' | 'failed';

export interface UsageLimit {
  /** Null when the agent did not say. */
  resetsAt: string | null;
  /** The agent waits for the reset and goes on by itself. */
  continues: boolean;
}

export interface WaitingSession {
  sessionKey: string;
  tabId: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  state: WaitingState;
  reason: string | null;
  /** The pending decision requests of the session, oldest first. */
  decisionIds: string[];
  /** For a limited session only. */
  limit: UsageLimit | null;
  issue: number | null;
  since: string;
}

export interface WaitingSessions {
  sessions: WaitingSession[];
  /** The server's clock when it answered. */
  now: string;
}

// @req FR-SBOARD-003 AC-1
export const WAITING_STATE_LOOK = {
  waiting_input: { label: 'sessionBoard.state.waitingInput', tone: 'warn', icon: 'keyboard' },
  decision_pending: { label: 'sessionBoard.state.decisionPending', tone: 'accent', icon: 'check-circle' },
  limited: { label: 'sessionBoard.state.limited', tone: 'warn', icon: 'lock' },
  failed: { label: 'sessionBoard.state.failed', tone: 'danger', icon: 'alert' },
} satisfies Record<WaitingState, { label: MessageKey; tone: ChipTone; icon: IconName }>;

const localDay = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;

// @req FR-SBOARD-004 AC-4
/** What a limited session waits for; null when the agent did not say when the limit resets. */
export function limitText(limit: UsageLimit, now: number): string | null {
  if (limit.resetsAt === null) return null;
  const resets = new Date(limit.resetsAt);
  if (resets.getTime() <= now) return limit.continues ? t('sessionBoard.limit.resetContinues') : t('sessionBoard.limit.reset');
  const time = new Intl.DateTimeFormat(activeLanguage(), {
    hour: 'numeric', minute: '2-digit', ...(localDay(resets) === localDay(new Date(now)) ? {} : { month: 'short', day: 'numeric' }),
  }).format(resets);
  return limit.continues ? t('sessionBoard.limit.continuesAt', { time }) : t('sessionBoard.limit.resetsAt', { time });
}

// @req FR-SBOARD-003 AC-3
export function waitedText(waitedMs: number): string {
  const minutes = Math.floor(waitedMs / 60_000);
  if (minutes < 1) return t('sessionBoard.waited.justNow');
  if (minutes < 60) return t('sessionBoard.waited.minutes', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('sessionBoard.waited.hoursMinutes', { hours, minutes: minutes % 60 });
  return t('sessionBoard.waited.daysHours', { days: Math.floor(hours / 24), hours: hours % 24 });
}
