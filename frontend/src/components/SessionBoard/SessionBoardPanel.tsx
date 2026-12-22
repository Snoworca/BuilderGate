// FR-SBOARD-003, FR-SBOARD-023: the sessions that wait, longest wait first, each with a way to it, and the timeline of
// the work. A side panel on a PC, a full page on a phone.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { t, tn, type MessageKey } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { useSideDockPanel } from '../sideDock/sideDockPanels.ts';
import { todoPanelBackClose } from '../Todo/todoPanelBack.ts';
import { Banner, Button, Chip } from '../ui/index.ts';
import { limitText, WAITING_STATE_LOOK, waitedText, type WaitingSession } from './sessionBoardModel.ts';
import { openSessionBoard, SESSION_BOARD_PANEL_ID, sessionBoardPanelStore, useSessionBoardOpen } from './sessionBoardPanelStore.ts';
import type { SessionBoardState } from './useSessionBoard.ts';
import { raiseDialogById } from '../dialog/dialogStack.ts';
import { useWorkTimeline } from './useWorkTimeline.ts';
import { WorkTimeline } from './WorkTimeline.tsx';
import { WORK_TIMELINE_DIALOG_ID, WorkTimelineWindow } from './WorkTimelineWindow.tsx';
import type { TimelineRange } from './workTimelineModel.ts';
import './SessionBoardPanel.css';

const CLOCK_MS = 15_000;

interface PanelProps {
  board: SessionBoardState;
  isMobile: boolean;
  onGoToTerminal: (sessionKey: string) => void;
  onOpenDecision: (id: string) => void;
}

// @req FR-SBOARD-003 AC-4
export function SessionBoardButton({ board }: { board: SessionBoardState }) {
  const open = useSessionBoardOpen();
  const count = board.sessions.length;
  return (
    <button
      type="button"
      data-session-board-button
      className={`icon-button icon-button-md header-action-button session-board-button${open ? ' is-active' : ''}`}
      onClick={() => { if (open) sessionBoardPanelStore.setOpen(false); else openSessionBoard(); }}
      aria-pressed={open}
      aria-label={t('sessionBoard.title')}
      title={t('sessionBoard.title')}
    >
      <Icon name="columns" size={18} />
      {count > 0 && (
        <span className="ui-badge ui-badge-accent session-board-button__badge" role="status" aria-label={tn('sessionBoard.count', count)}>{count}</span>
      )}
    </button>
  );
}

// @req FR-SBOARD-003 AC-1 AC-2
// @req FR-SBOARD-004 AC-4
function WaitingRow({ session, now, onGo, onOpenDecision }: { session: WaitingSession; now: number; onGo: () => void; onOpenDecision: (id: string) => void }) {
  const look = WAITING_STATE_LOOK[session.state];
  const reason = (session.limit && limitText(session.limit, now)) ?? session.reason;
  const [decisionId, ...moreDecisions] = session.decisionIds;
  return (
    <li className="session-board__row">
      <button type="button" className="session-board__go" title={t('sessionBoard.goToTab')} onClick={onGo}>
        <span className="session-board__line">
          <span className="session-board__name">{session.name}</span>
          {session.issue !== null && <span className="session-board__issue">#{session.issue}</span>}
        </span>
        <span className="session-board__workspace">{session.workspaceName}</span>
        <span className="session-board__line">
          <Chip tone={look.tone} icon={look.icon}>{t(look.label)}</Chip>
          <span className="session-board__waited">{waitedText(now - Date.parse(session.since))}</span>
        </span>
        {reason !== null && (
          <span className="session-board__reason">
            {reason}
            {moreDecisions.length > 0 && ` ${t('sessionBoard.moreDecisions', { count: moreDecisions.length })}`}
          </span>
        )}
      </button>
      {decisionId !== undefined && (
        <Button size="sm" variant="secondary" className="session-board__decision" onClick={() => onOpenDecision(decisionId)}>
          {t('sessionBoard.openDecision')}
        </Button>
      )}
    </li>
  );
}

// @req FR-SBOARD-003 AC-1 AC-3 AC-5
function BoardBody({ board, onGo, onOpenDecision }: { board: SessionBoardState; onGo: (sessionKey: string) => void; onOpenDecision: (id: string) => void }) {
  const [localNow, setLocalNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setLocalNow(Date.now());
    const timer = window.setInterval(tick, CLOCK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const now = localNow + board.clockOffsetMs;
  return (
    <div className="session-board__body">
      {board.kind === 'off' && <p className="session-board__note">{t('sessionBoard.off')}</p>}
      {board.failed && (
        <Banner
          tone="warn"
          icon="alert"
          title={t('sessionBoard.failed')}
          actions={<Button size="sm" variant="secondary" onClick={board.reload}>{t('sessionBoard.retry')}</Button>}
        />
      )}
      {board.kind === 'loading' && !board.failed && <p className="session-board__note">{t('sessionBoard.loading')}</p>}
      {board.kind === 'ready' && board.sessions.length === 0 && !board.failed && <p className="session-board__note">{t('sessionBoard.empty')}</p>}
      {board.sessions.length > 0 && (
        <ul className="session-board__list">
          {board.sessions.map((session) => (
            <WaitingRow key={session.sessionKey} session={session} now={now} onGo={() => onGo(session.sessionKey)} onOpenDecision={onOpenDecision} />
          ))}
        </ul>
      )}
    </div>
  );
}

function TimelineBody({ onGo, onWiden }: { onGo: (sessionKey: string) => void; onWiden?: (range: TimelineRange) => void }) {
  const [range, setRange] = useState<TimelineRange>('today');
  const state = useWorkTimeline(range);
  return (
    <WorkTimeline
      state={state}
      range={range}
      onRange={setRange}
      onGo={onGo}
      actions={onWiden && <Button size="sm" variant="secondary" onClick={() => onWiden(range)}>{t('sessionTimeline.widen')}</Button>}
    />
  );
}

const VIEWS = [
  { id: 'waiting', label: 'sessionBoard.view.waiting' },
  { id: 'timeline', label: 'sessionTimeline.title' },
] as const satisfies ReadonlyArray<{ id: string; label: MessageKey }>;

// @req FR-SBOARD-023 AC-1
/** Mounted while the board is open, so it starts with the sessions that wait each time. */
function BoardViews({ board, onGo, onOpenDecision, onWiden }: { board: SessionBoardState; onGo: (sessionKey: string) => void; onOpenDecision: (id: string) => void; onWiden?: (range: TimelineRange) => void }) {
  const [view, setView] = useState<(typeof VIEWS)[number]['id']>('waiting');
  return (
    <>
      <div className="session-board__views">
        <div className="session-board-choice" role="tablist" aria-label={t('sessionBoard.title')}>
          {VIEWS.map((one) => (
            <button key={one.id} type="button" role="tab" aria-selected={one.id === view} onClick={() => setView(one.id)}>{t(one.label)}</button>
          ))}
        </div>
      </div>
      {view === 'waiting' ? <BoardBody board={board} onGo={onGo} onOpenDecision={onOpenDecision} /> : <TimelineBody onGo={onGo} onWiden={onWiden} />}
    </>
  );
}

// @req FR-SBOARD-023 AC-3
/** The board and, beside it, the wide timeline: closing the one leaves the other as it is. */
export function SessionBoardPanel(props: PanelProps) {
  const [wideRange, setWideRange] = useState<TimelineRange | null>(null);
  const widen = (range: TimelineRange) => {
    setWideRange(range);
    raiseDialogById(WORK_TIMELINE_DIALOG_ID, 'modeless');
  };
  return (
    <>
      <Board {...props} onWiden={widen} />
      {wideRange !== null && !props.isMobile && <WorkTimelineWindow range={wideRange} onRange={setWideRange} onGo={props.onGoToTerminal} onClose={() => setWideRange(null)} />}
    </>
  );
}

// @req FR-SBOARD-003 AC-4
function Board({ board, isMobile, onGoToTerminal, onOpenDecision, onWiden }: PanelProps & { onWiden: (range: TimelineRange) => void }) {
  const open = useSessionBoardOpen();
  const place = useSideDockPanel(SESSION_BOARD_PANEL_ID, open && !isMobile ? { title: t('sessionBoard.title'), icon: 'columns', count: board.sessions.length || null } : null);
  // The one instance the to-do page uses: only one of the two pages is ever open, and its entries stay apart.
  useEffect(() => {
    if (!isMobile || !open) return undefined;
    return todoPanelBackClose.attach(() => sessionBoardPanelStore.setOpen(false));
  }, [isMobile, open]);
  if (!open) return null;

  const close = () => sessionBoardPanelStore.setOpen(false);
  if (isMobile) {
    const leaveBy = <A,>(action: (value: A) => void) => (value: A) => {
      close();
      action(value);
    };
    return (
      <section className="session-board session-board--mobile" aria-label={t('sessionBoard.title')}>
        <header className="session-board__header">
          <button type="button" className="session-board__back" onClick={close}>
            <Icon name="chevron-left" size={18} />
            <span>{t('sessionBoard.back')}</span>
          </button>
          <span className="session-board__title">{t('sessionBoard.title')}</span>
        </header>
        <BoardViews board={board} onGo={leaveBy(onGoToTerminal)} onOpenDecision={leaveBy(onOpenDecision)} />
      </section>
    );
  }
  return (
    <>
      {place.actions !== null && createPortal(
        <button type="button" className="icon-button" title={t('sessionBoard.close')} aria-label={t('sessionBoard.close')} onClick={close}>
          <Icon name="close" size={16} />
        </button>,
        place.actions,
      )}
      {place.body !== null && createPortal(
        <section className="session-board" aria-label={t('sessionBoard.title')}>
          <BoardViews board={board} onGo={onGoToTerminal} onOpenDecision={onOpenDecision} onWiden={onWiden} />
        </section>,
        place.body,
      )}
    </>
  );
}
