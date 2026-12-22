// FR-SBOARD-003, FR-SBOARD-014, FR-SBOARD-023: every open session, those that wait for the user's hand on top and the rest
// by project, and the timeline of the work. A side panel on a PC, a full page on a phone.
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { t, tn, type MessageKey } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { useSideDockPanel } from '../sideDock/sideDockPanels.ts';
import { todoPanelBackClose } from '../Todo/todoPanelBack.ts';
import { reloadSessionMeta } from '../SessionMeta/sessionMetaFeed.ts';
import { useSessionBoardDisabled, useSessionMeta } from '../SessionMeta/sessionMetaStore.ts';
import { Banner, Button } from '../ui/index.ts';
import { SessionBoardList } from './SessionBoardList.tsx';
import { boardSessions, type BoardSources } from './sessionBoardModel.ts';
import { openSessionBoard, SESSION_BOARD_PANEL_ID, sessionBoardPanelStore, useSessionBoardOpen } from './sessionBoardPanelStore.ts';
import type { SessionBoardState } from './useSessionBoard.ts';
import { raiseDialogById } from '../dialog/dialogStack.ts';
import { useWorkTimeline } from './useWorkTimeline.ts';
import { WorkTimeline } from './WorkTimeline.tsx';
import { WORK_TIMELINE_DIALOG_ID, WorkTimelineWindow } from './WorkTimelineWindow.tsx';
import type { TimelineRange } from './workTimelineModel.ts';
import './SessionBoardPanel.css';

const CLOCK_MS = 15_000;

interface BodyProps {
  board: SessionBoardState;
  tabs: BoardSources['tabs'];
  workspaces: BoardSources['workspaces'];
  onGoToTerminal: (sessionKey: string) => void;
  onOpenDecision: (id: string) => void;
}

interface PanelProps extends BodyProps {
  /** How many sessions need the user. */
  count: number;
  isMobile: boolean;
}

// @req FR-SBOARD-003 AC-4
export function SessionBoardButton({ count }: { count: number }) {
  const open = useSessionBoardOpen();
  // @req FR-SBOARD-024 AC-7
  if (useSessionBoardDisabled()) return null;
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

// @req FR-SBOARD-003 AC-1 AC-3 AC-5
function BoardBody({ board, tabs, workspaces, onGoToTerminal, onOpenDecision }: BodyProps) {
  const meta = useSessionMeta();
  const [localNow, setLocalNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setLocalNow(Date.now());
    const timer = window.setInterval(tick, CLOCK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const sessions = useMemo(
    () => boardSessions({ tabs, workspaces, metas: meta.sessions, waiting: board.sessions }),
    [tabs, workspaces, meta.sessions, board.sessions],
  );

  if (board.kind === 'off' || meta.kind === 'off') return <p className="session-board__note">{t('sessionBoard.off')}</p>;
  const failed = board.failed || meta.failed;
  const loading = board.kind === 'loading' || meta.kind === 'loading';
  const retry = () => {
    board.reload();
    void reloadSessionMeta();
  };
  return (
    <>
      {failed && (
        <Banner
          tone="warn"
          icon="alert"
          title={t('sessionBoard.failed')}
          actions={<Button size="sm" variant="secondary" onClick={retry}>{t('sessionBoard.retry')}</Button>}
        />
      )}
      {loading && !failed
        ? <p className="session-board__note">{t('sessionBoard.loading')}</p>
        : <SessionBoardList sessions={sessions} projectCount={meta.projects.length} now={localNow + board.clockOffsetMs} onGo={onGoToTerminal} onOpenDecision={onOpenDecision} />}
    </>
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
  { id: 'sessions', label: 'sessionBoard.view.sessions' },
  { id: 'timeline', label: 'sessionTimeline.title' },
] as const satisfies ReadonlyArray<{ id: string; label: MessageKey }>;

// @req FR-SBOARD-023 AC-1
/** Mounted while the board is open, so it starts with the sessions each time. */
function BoardViews({ onWiden, ...body }: BodyProps & { onWiden?: (range: TimelineRange) => void }) {
  const [view, setView] = useState<(typeof VIEWS)[number]['id']>('sessions');
  return (
    <>
      <div className="session-board__views">
        <div className="session-board-choice" role="tablist" aria-label={t('sessionBoard.title')}>
          {VIEWS.map((one) => (
            <button key={one.id} type="button" role="tab" aria-selected={one.id === view} onClick={() => setView(one.id)}>{t(one.label)}</button>
          ))}
        </div>
      </div>
      {view === 'sessions' ? <BoardBody {...body} /> : <TimelineBody onGo={body.onGoToTerminal} onWiden={onWiden} />}
    </>
  );
}

// @req FR-SBOARD-023 AC-3
/** The board and, beside it, the wide timeline: closing the one leaves the other as it is. */
function BoardAndTimeline(props: PanelProps) {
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

// @req FR-SBOARD-024 AC-7
export function SessionBoardPanel(props: PanelProps) {
  const disabled = useSessionBoardDisabled();
  const { isMobile } = props;
  // A phone does not get the page over the app when the board is switched on again.
  useEffect(() => {
    if (disabled && isMobile) sessionBoardPanelStore.setOpen(false);
  }, [disabled, isMobile]);
  return disabled ? null : <BoardAndTimeline {...props} />;
}

// @req FR-SBOARD-003 AC-4
function Board({ count, isMobile, onWiden, ...body }: PanelProps & { onWiden: (range: TimelineRange) => void }) {
  const open = useSessionBoardOpen();
  const place = useSideDockPanel(SESSION_BOARD_PANEL_ID, open && !isMobile ? { title: t('sessionBoard.title'), icon: 'columns', count: count || null } : null);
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
          <span className="session-board__total">{tn('sessionBoard.total', body.tabs.length)}</span>
        </header>
        <BoardViews {...body} onGoToTerminal={leaveBy(body.onGoToTerminal)} onOpenDecision={leaveBy(body.onOpenDecision)} />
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
          <BoardViews {...body} onWiden={onWiden} />
        </section>,
        place.body,
      )}
    </>
  );
}
