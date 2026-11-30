// FR-MEM-015 / FR-MEM-016: the dialog that asks the user to approve a forced change of the lead
// session. Modal, like MessageBox: no close button, no resizing, Reject first and focused, Esc rejects.
// The result of a request that timed out stays until the user confirms it, because nobody was there
// to see it happen. docs/design/lead-session-crown.html ④
import { useEffect, useMemo, useState } from 'react';
import { t, tn } from '../../i18n/i18n.ts';
import type { MessageKey } from '../../i18n/i18n.ts';
import { readSafeViewportSize } from '../../utils/standaloneViewport.ts';
import { MOBILE_LAYOUT_QUERY } from '../../utils/layoutMode.ts';
import { Icon } from '../common/Icon';
import { WindowDialog } from '../dialog/WindowDialog';
import { Button, DialogFooter } from '../ui';
import { isLowTime, remainingRatio, remainingSeconds, shortSessionKey, shouldAnnounce, takeoverDialogRect } from './roleModel.ts';
import type { TakeoverView } from './roleModel.ts';
import type { ReplacedLeadHandling, SessionRef, StaleReason } from './roleTypes.ts';
import './SessionRoles.css';

export interface LeadTakeoverDialogProps {
  takeover: TakeoverView;
  /** The tab colour of a session, or null when no open tab has that key. */
  colorOf: (sessionKey: string) => string | null;
  onApprove: () => void;
  onReject: () => void;
  /** OK on a stale or timed-out request. */
  onAcknowledge: () => void;
  /** The screen clock the deadline was counted on. Tests pass their own. */
  clock?: () => number;
}

const AFTER_KEYS = {
  regular: 'sessionRole.takeover.previousBecomesRegular',
  coordinator: 'sessionRole.takeover.previousBecomesCoordinator',
} as const satisfies Record<ReplacedLeadHandling, MessageKey>;

const STALE_KEYS = {
  'candidate-closed': 'sessionRole.takeover.stale.candidateClosed',
  'lead-changed': 'sessionRole.takeover.stale.leadChanged',
} as const satisfies Record<StaleReason, MessageKey>;

const DIALOG_ID = 'lead-takeover';
const MIN_SIZE = { width: 300, height: 200 };
const defaultClock = () => performance.now();

// @req FR-MEM-015 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8 AC-9
// @req FR-MEM-016 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6
export function LeadTakeoverDialog({ takeover, colorOf, onApprove, onReject, onAcknowledge, clock = defaultClock }: LeadTakeoverDialogProps) {
  const { approval, phase, staleReason, busy, error, queuedCount } = takeover;
  const open = phase === 'open';
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!open) return undefined;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [open]);
  const [rect] = useState(() => takeoverDialogRect(readSafeViewportSize(), window.matchMedia(MOBILE_LAYOUT_QUERY).matches));

  const now = clock();
  const seconds = remainingSeconds(takeover.deadline, now);
  const low = isLowTime(seconds);
  const countdown = tn('sessionRole.takeover.autoReject', seconds, { count: seconds });
  const messageId = `${DIALOG_ID}-message`;
  const candidateClosed = staleReason === 'candidate-closed';

  const dismiss = open ? onReject : onAcknowledge;
  // Kept stable across the countdown's ticks: WindowDialog re-attaches its key listeners when it changes.
  const keyboardCapture = useMemo(() => ({
    active: true,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return false;
      if (!busy) dismiss();
      return true;
    },
  }), [busy, dismiss]);

  return (
    <WindowDialog
      dialogId={DIALOG_ID}
      title={t('sessionRole.takeover.title')}
      mode="modal"
      defaultRect={rect}
      minSize={MIN_SIZE}
      onClose={dismiss}
      role="alertdialog"
      ariaDescribedBy={messageId}
      showCloseButton={false}
      resizable={false}
      persistGeometry={false}
      surfaceClassName="lead-takeover-dialog"
      keyboardCapture={keyboardCapture}
      titlebarActions={queuedCount > 0
        ? <span className="lead-takeover-queued">{tn('sessionRole.takeover.queued', queuedCount, { count: queuedCount })}</span>
        : undefined}
    >
      <div className="lead-takeover-content">
        {open ? (
          <div className="lead-takeover-main">
            <span className="lead-takeover-main-icon"><Icon name="crown" size={20} /></span>
            <p id={messageId} className="lead-takeover-message">{t('sessionRole.takeover.message')}</p>
          </div>
        ) : (
          <div id={messageId} className="lead-takeover-banner">
            <Icon name="alert" size={14} />
            <span>{phase === 'stale' && staleReason ? t(STALE_KEYS[staleReason]) : t('sessionRole.takeover.timedOut')}</span>
          </div>
        )}
        <dl className="lead-takeover-who">
          <dt>{t('sessionRole.takeover.requester')}</dt>
          <dd><SessionCard session={approval.requestedBy} color={colorOf(approval.requestedBy.sessionKey)} verified={open} /></dd>
          <dt>{t('sessionRole.takeover.current')}</dt>
          <dd><SessionCard session={approval.currentLead} color={colorOf(approval.currentLead.sessionKey)} crown /></dd>
          {phase !== 'expired' && (
            <>
              <dt>{t('sessionRole.takeover.candidate')}</dt>
              <dd>
                <SessionCard session={approval.candidate} color={colorOf(approval.candidate.sessionKey)} candidate closed={candidateClosed} />
              </dd>
            </>
          )}
        </dl>
        {open && (
          <p className="lead-takeover-after">{t(AFTER_KEYS[approval.replacedLead], { previous: approval.currentLead.alias })}</p>
        )}
        {open && approval.reason !== null && approval.reason !== '' && (
          <p className="lead-takeover-reason">
            <span className="lead-takeover-reason-label">{t('sessionRole.takeover.reason')}</span>
            <span className="lead-takeover-reason-text">{approval.reason}</span>
          </p>
        )}
        {error && <div className="lead-takeover-error" role="alert">{error}</div>}
        {open && <span className="lead-takeover-live" aria-live="polite">{shouldAnnounce(seconds) ? countdown : ''}</span>}
      </div>
      <DialogFooter
        className="lead-takeover-footer"
        note={(
          <span className={`lead-takeover-left${open && low ? ' lead-takeover-left-low' : ''}`}>
            {open ? countdown : phase === 'stale' ? t('sessionRole.takeover.staleNote') : t('sessionRole.takeover.unchanged')}
          </span>
        )}
      >
        {open && (
          <div className="lead-takeover-track" aria-hidden="true">
            <div
              className={`lead-takeover-fill${low ? ' lead-takeover-fill-low' : ''}`}
              style={{ width: `${Math.round(remainingRatio(takeover, now) * 100)}%` }}
            />
          </div>
        )}
        {open ? (
          <>
            <Button variant="secondary" className="lead-takeover-button" onClick={onReject} disabled={busy} autoFocus>
              {t('sessionRole.takeover.reject')}
            </Button>
            <Button variant="primary" className="lead-takeover-button" onClick={onApprove} disabled={busy}>
              {t('sessionRole.takeover.approve')}
            </Button>
          </>
        ) : (
          <Button variant="primary" className="lead-takeover-button" onClick={onAcknowledge} autoFocus>
            {t('common.confirm')}
          </Button>
        )}
      </DialogFooter>
    </WindowDialog>
  );
}

function SessionCard({ session, color, crown, verified, candidate, closed }: {
  session: SessionRef;
  color: string | null;
  crown?: boolean;
  verified?: boolean;
  candidate?: boolean;
  closed?: boolean;
}) {
  const gone = closed || !session.tabOpen;
  const className = ['lead-takeover-card', candidate && 'lead-takeover-card-candidate', gone && 'lead-takeover-card-closed'].filter(Boolean).join(' ');
  return (
    <div className={className}>
      <span className="lead-takeover-card-color" style={color ? { backgroundColor: color } : undefined} />
      {crown && <span className="lead-takeover-card-crown"><Icon name="crown" size={13} /></span>}
      <span className="lead-takeover-card-name">{session.alias}</span>
      {gone
        ? <span className="lead-takeover-card-gone">{t('sessionRole.takeover.closedSession')}</span>
        : session.workspaceName && <span className="lead-takeover-card-workspace">{session.workspaceName}</span>}
      {verified && (
        <span className="lead-takeover-card-verified" title={t('sessionRole.takeover.verifiedHint')}>
          <Icon name="check" size={11} />
          {t('sessionRole.takeover.verified')}
        </span>
      )}
      <span className="lead-takeover-card-key" title={session.sessionKey}>{shortSessionKey(session.sessionKey)}</span>
    </div>
  );
}
