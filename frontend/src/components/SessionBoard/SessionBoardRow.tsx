// FR-SBOARD-014: one open session on the board. The whole row goes to its tab; the progress chip and the decision button lie above that.
// @req FR-SBOARD-003 AC-1 AC-2
// @req FR-SBOARD-004 AC-4
// @req FR-SBOARD-014 AC-3 AC-5 AC-8
import { t } from '../../i18n/i18n.ts';
import { SessionProgressChip } from '../SessionMeta/SessionProgressChip.tsx';
import { isStaleReport, reportedAgo } from '../SessionMeta/sessionProgress.ts';
import { useSessionRole } from '../SessionRoles/sessionRolesContext.ts';
import { SessionRoleIcon } from '../SessionRoles/SessionRoleIcon.tsx';
import { Button, Chip, joinClassNames } from '../ui/index.ts';
import { isHandProgress, limitText, waitedText, WAITING_STATE_LOOK, type BoardSession, type WaitingSession } from './sessionBoardModel.ts';

interface RowProps {
  session: BoardSession;
  now: number;
  /** In the group of the sessions that need the user. */
  inHand: boolean;
  /** Its progress was just changed here. */
  moved: boolean;
  onMovedShown: () => void;
  onGo: () => void;
  onOpenDecision: (id: string) => void;
  onOpenProgress: (button: HTMLElement) => void;
}

function waitingLine({ since }: WaitingSession, now: number): string {
  const time = waitedText(now - Date.parse(since));
  return now - Date.parse(since) < 60_000 ? time : t('sessionBoard.waitedFor', { time });
}

/** Why the session needs the user, in its own words. */
function reasonOf({ waiting, progress }: BoardSession, now: number): string {
  const limit = waiting?.limit && limitText(waiting.limit, now);
  if (limit) return limit;
  if (waiting?.reason) {
    const more = waiting.decisionIds.length - 1;
    return more > 0 ? `${waiting.reason} ${t('sessionBoard.moreDecisions', { count: more })}` : waiting.reason;
  }
  return isHandProgress(progress?.state) ? progress?.summary ?? '' : '';
}

export function SessionBoardRow({ session, now, inHand, moved, onMovedShown, onGo, onOpenDecision, onOpenProgress }: RowProps) {
  const { waiting, progress, duty, goal } = session;
  const role = useSessionRole(session.sessionKey);
  const look = waiting && WAITING_STATE_LOOK[waiting.state];
  const reason = inHand ? reasonOf(session, now) : '';
  const decisionId = waiting?.decisionIds[0];
  const className = joinClassNames('session-board__row', !inHand && isStaleReport(progress, now) && 'session-board__row--stale', moved && 'session-board__row--moved');
  return (
    <li className={className} data-session-key={session.sessionKey} onAnimationEnd={onMovedShown}>
      <button type="button" className="session-board__go" title={t('sessionBoard.goToTab')} onClick={onGo}>
        <span className="session-board__line">
          <span className="session-board__name">{session.name}</span>
          {role !== null && <SessionRoleIcon role={role} size={12} className="session-board__role" />}
          {waiting !== null && waiting.issue !== null && <span className="session-board__issue">#{waiting.issue}</span>}
          {waiting !== null && <span className="session-board__waited">{waitingLine(waiting, now)}</span>}
        </span>
        {(duty !== null || goal !== null) && (
          <span className="session-board__task">
            {duty}
            {duty !== null && goal !== null && ' · '}
            {goal !== null && <span className="session-board__goal">{goal}</span>}
          </span>
        )}
        {reason !== '' && <span className="session-board__reason">{reason}</span>}
      </button>
      <div className="session-board__states">
        {look !== null && <Chip tone={look.tone} icon={look.icon} className={`session-board__waiting session-board__waiting--${look.tone}`}>{t(look.label)}</Chip>}
        <SessionProgressChip state={progress?.state ?? null} onOpenMenu={onOpenProgress} />
        {progress !== null && <span className="session-board__age">{reportedAgo(progress.reportedAt, now)}</span>}
        <span className="session-board__place">
          {inHand && `${session.project?.name ?? t('sessionBoard.noProject')} · `}
          {session.workspaceName}
        </span>
      </div>
      {decisionId !== undefined && (
        <Button size="sm" variant="secondary" className="session-board__decision" onClick={() => onOpenDecision(decisionId)}>
          {t('sessionBoard.openDecision')}
        </Button>
      )}
    </li>
  );
}
