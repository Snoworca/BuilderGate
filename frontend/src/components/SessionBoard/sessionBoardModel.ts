// FR-SBOARD-003: the waiting sessions as the server lists them, and the words for a state and a waited time.
import type { MessageKey } from '../../i18n/i18n.ts';
import { t } from '../../i18n/i18n.ts';
import type { ChipTone } from '../ui/uiClasses.ts';
import type { IconName } from '../common/iconGlyphs.ts';

export type WaitingState = 'waiting_input' | 'decision_pending' | 'failed';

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
  failed: { label: 'sessionBoard.state.failed', tone: 'danger', icon: 'alert' },
} satisfies Record<WaitingState, { label: MessageKey; tone: ChipTone; icon: IconName }>;

// @req FR-SBOARD-003 AC-3
export function waitedText(waitedMs: number): string {
  const minutes = Math.floor(waitedMs / 60_000);
  if (minutes < 1) return t('sessionBoard.waited.justNow');
  if (minutes < 60) return t('sessionBoard.waited.minutes', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('sessionBoard.waited.hoursMinutes', { hours, minutes: minutes % 60 });
  return t('sessionBoard.waited.daysHours', { days: Math.floor(hours / 24), hours: hours % 24 });
}
