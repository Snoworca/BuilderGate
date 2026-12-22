// FR-DEC-008: the list of decision requests, drawn in the decision window (DecisionListWindow). It draws the
// rows it is given, which App reads from the one feed of useDecisions, and opens or closes requests.
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { Button } from '../ui';
import { IconButton } from '../common/IconButton';
import { Chip } from '../ui';
import {
  decisionAppliedTimeText,
  decisionListView,
  decisionWaitText,
  type DecisionAppliedView,
  type DecisionListClient,
  type DecisionListEntry,
  type DecisionListSource,
  isDecisionListOpen,
  subscribeDecisionList,
} from './decisionListModel.ts';
import { DecisionExplanationMark } from './DecisionExplanationMark.tsx';
import { decisionRowMarks } from './decisionModel.ts';
import { openDecision, takeDecisionBatchRequest, useDecisionBatchRequest } from './decisionWindowStore.ts';
import { decisionBatchCount, decisionRowDeliveryMark, type DecisionBatchClient, type DecisionRowDeliveryMark } from './decisionBatchModel.ts';
import { DecisionBatchPanel, FAILURE_SHORT, HOLD_SHORT } from './DecisionBatchPanel.tsx';
import './DecisionWindow.css';

export interface DecisionListProps {
  rows: readonly DecisionListSource[];
  /** The active workspace, which This workspace only keeps; null disables the filter. */
  workspaceId: string | null;
  client: DecisionListClient;
  /** The clock the wait times count from; without it the list reads the time every minute. */
  nowMs?: number;
  /** FR-DEC-019: Send all; without it the list offers no batch. */
  batch?: DecisionListBatch;
  /** FR-DEC-019 AC-1: on a phone Send all sits in a bar at the bottom of the list. */
  phone?: boolean;
  /** FR-DEC-021 AC-6 AC-7: the list is docked: a row opens where the setting says, and its menu offers the other place. */
  docked?: DecisionListDockedOpen;
}

export interface DecisionListDockedOpen {
  open: (id: string) => void;
  openOther: (id: string) => void;
  /** The menu item for the other place. */
  otherLabel: string;
}

export interface DecisionListBatch {
  client: DecisionBatchClient;
  onGoToTerminal?: (sessionKey: string) => void;
  /** How often the progress of a running batch is read. */
  pollMs?: number;
}

const WAIT_TICK_MS = 60_000;

// @req FR-DEC-008 AC-1 AC-6
/** Whether the list window is open; openDecisionList opens it. */
export function useDecisionListOpen(): boolean {
  return useSyncExternalStore(subscribeDecisionList, isDecisionListOpen);
}

interface DecisionListRowViewProps {
  entry: DecisionListEntry;
  /** FR-DEC-019 AC-2: the delivery state of a waiting delivery row. */
  delivery: DecisionRowDeliveryMark | null;
  /** FR-DEC-012 AC-8: an answer not read, and a question waiting for its answer. */
  marks: { unread: boolean; waiting: boolean };
  menuOpen: boolean;
  busy: boolean;
  onToggleMenu: () => void;
  onDismiss: () => void;
  docked?: DecisionListDockedOpen;
}

// @req FR-DEC-008 AC-2 AC-3 AC-4 AC-5
// @req FR-DEC-012 AC-8
const DELIVERY_SYMBOL = { held: '◷', failed: '✕', soon: '↻', sending: '↻' } as const;

// @req FR-DEC-019 AC-2
/** Held with its reason, failed with its failure, or typing soon: a symbol beside the words. */
function deliveryMarkText(mark: DecisionRowDeliveryMark): string {
  if (mark.kind === 'held') return t('decision.batch.mark.held', { reason: mark.reason in HOLD_SHORT ? t(HOLD_SHORT[mark.reason as keyof typeof HOLD_SHORT]) : mark.reason });
  if (mark.kind === 'failed') {
    const failure = mark.failure !== null && mark.failure in FAILURE_SHORT ? t(FAILURE_SHORT[mark.failure as keyof typeof FAILURE_SHORT]) : mark.failure ?? '';
    return t('decision.batch.mark.failed', { failure });
  }
  if (mark.kind === 'sending') return t('decision.batch.mark.sending');
  return t('decision.batch.mark.soon');
}

// @req FR-DEC-025 AC-9
/** Applied, with its time and note on hover or focus, or not applied: the chip at the end of a decided row. */
function DecisionAppliedMark({ mark }: { mark: DecisionAppliedView }) {
  const tipId = useId();
  if (!mark.applied) {
    return <span className="decision-applied is-not-applied" title={t('decision.list.notApplied.title')}>{t('decision.list.notApplied.mark')}</span>;
  }
  return (
    <span className="decision-applied is-applied" tabIndex={0} aria-describedby={tipId}>
      <span aria-hidden="true">✓</span>
      <span className="decision-applied-label">{t('decision.list.applied.mark')}</span>
      <span className="decision-applied-tip" role="tooltip" id={tipId}>
        {mark.at !== null && <time dateTime={mark.at}>{t('decision.list.applied.at', { time: decisionAppliedTimeText(mark.at, activeLanguage()) })}</time>}
        {mark.note !== null && <span className="decision-applied-note">{mark.note}</span>}
      </span>
    </span>
  );
}

function DecisionListRowView({ entry, delivery, marks, menuOpen, busy, onToggleMenu, onDismiss, docked }: DecisionListRowViewProps) {
  // @req FR-DEC-021 AC-6 AC-7
  const open = () => (docked === undefined ? openDecision(entry.id) : docked.open(entry.id));
  return (
    <li className="decision-list-row" data-decision-row={entry.id}>
      <button type="button" className="decision-list-open" onClick={open}>
        {/* @req FR-DEC-008 AC-9 */}
        <span className="decision-list-title">
          <Chip tone="neutral" className="decision-list-id">{entry.id}</Chip>
          {' '}{entry.title}
        </span>
        {marks.waiting && <DecisionExplanationMark kind="waiting" className="decision-list-questions-waiting" titled />}
        {marks.unread && <DecisionExplanationMark kind="unread" className="decision-list-unread" titled />}
        <span className="decision-list-meta">
          <span className="decision-list-progress">{t('decision.list.row.progress', { answered: entry.draftAnswered, total: entry.itemCount })}</span>
          {entry.agentKind !== null && <span className="decision-list-agent">{entry.agentKind}</span>}
          <span className="decision-list-session">{entry.sessionName}</span>
          {entry.workspaceName !== null && <span className="decision-list-workspace">{entry.workspaceName}</span>}
          <span className="decision-list-wait">{decisionWaitText(entry.waitMs, activeLanguage())}</span>
        </span>
        {delivery !== null && (
          <span className="decision-list-delivery" data-delivery-mark={delivery.kind}>
            <span aria-hidden="true">{DELIVERY_SYMBOL[delivery.kind]}</span> {deliveryMarkText(delivery)}
          </span>
        )}
      </button>
      {entry.noSession && <Chip tone="neutral" className="decision-list-no-session">{t('decision.list.row.noSession')}</Chip>}
      {entry.stale && <Chip tone="warn" className="decision-list-stale">{t('decision.list.row.stale')}</Chip>}
      {entry.applied !== null && <DecisionAppliedMark mark={entry.applied} />}
      <IconButton
        icon="more"
        className="decision-list-menu-button"
        label={t('decision.list.row.menu')}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={onToggleMenu}
      />
      {menuOpen && (
        <div role="menu" className="decision-list-menu">
          <button type="button" role="menuitem" onClick={() => { onToggleMenu(); open(); }}>{t('decision.list.row.open')}</button>
          {docked !== undefined && (
            // @req FR-DEC-021 AC-7: the place the setting does not open in.
            <button type="button" role="menuitem" onClick={() => { onToggleMenu(); docked.openOther(entry.id); }}>{docked.otherLabel}</button>
          )}
          {entry.actions.includes('dismiss') && (
            <button type="button" role="menuitem" disabled={busy} onClick={onDismiss}>{t('decision.list.row.closeWithoutDeciding')}</button>
          )}
        </div>
      )}
    </li>
  );
}

// @req FR-DEC-008 AC-1 AC-2 AC-3 AC-4 AC-5 AC-7
export function DecisionList({ rows, workspaceId, client, nowMs, batch, phone = false, docked }: DecisionListProps) {
  const [onlyHere, setOnlyHere] = useState(false);
  // @req FR-DEC-025 AC-9: the rows GET /api/decisions?status=unapplied answered, read again whenever the feed changes.
  const [unappliedOnly, setUnappliedOnly] = useState(false);
  const [unappliedRows, setUnappliedRows] = useState<readonly DecisionListSource[] | null>(null);
  const [unappliedError, setUnappliedError] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(() => Date.now());
  /**
   * FR-DEC-019 AC-3 AC-9: the Send all screen in place of the list, with the request whose session goes first, the
   * requests This workspace only keeps, and whether it opens the running batch (View sending).
   */
  const [batchFrom, setBatchFrom] = useState<{ firstId: string | null; scope: ReadonlySet<string> | null; resume: boolean } | null>(null);
  const batchRequest = useDecisionBatchRequest();

  useEffect(() => {
    if (nowMs !== undefined) return undefined;
    const timer = window.setInterval(() => setTick(Date.now()), WAIT_TICK_MS);
    return () => window.clearInterval(timer);
  }, [nowMs]);

  useEffect(() => {
    const listUnapplied = client.listUnapplied?.bind(client);
    if (!unappliedOnly || listUnapplied === undefined) {
      setUnappliedRows(null);
      setUnappliedError(null);
      return undefined;
    }
    let current = true;
    listUnapplied().then((listed) => {
      if (!current) return;
      setUnappliedRows(listed ?? []);
      setUnappliedError(null);
    }, (failure: unknown) => {
      if (current) setUnappliedError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => { current = false; };
  }, [unappliedOnly, rows, client]);

  const shown = unappliedOnly ? unappliedRows ?? [] : rows;
  const shownError = error ?? (unappliedOnly ? unappliedError : null);
  const view = decisionListView(shown, {
    nowMs: nowMs ?? tick,
    workspaceId: onlyHere ? workspaceId : null,
  });
  // @req FR-DEC-019 AC-3: with This workspace only on, Send all keeps to the results the list shows, the ones n counts.
  const scoped = onlyHere && workspaceId !== null;
  const openBatch = (firstId: string | null, resume = false) => setBatchFrom({
    firstId, resume, scope: scoped ? new Set(view.waitingDelivery.map((entry) => entry.id)) : null,
  });

  // @req FR-DEC-019 AC-7: the delivery bar link opens the list on its confirm screen.
  useEffect(() => {
    if (batchRequest === null || batch === undefined) return;
    openBatch(batchRequest.firstId);
    takeDecisionBatchRequest(batchRequest.n);
    // openBatch reads the list as this render draws it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchRequest, batch]);

  // @req FR-DEC-008 AC-5
  // Close without deciding; the broadcast that follows redraws the list.
  const dismiss = (id: string) => {
    setMenuFor(null);
    setBusy(true);
    setError(null);
    client.dismiss(id).then((result) => {
      if (!result.ok) setError(result.message || result.code);
    }, (failure: unknown) => {
      setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => setBusy(false));
  };

  if (batch !== undefined && batchFrom !== null) {
    return (
      <div className="decision-list">
        <DecisionBatchPanel
          client={batch.client}
          firstId={batchFrom.firstId}
          scope={batchFrom.scope}
          resume={batchFrom.resume}
          knownTitles={new Map(rows.map((row) => [row.id, row.title]))}
          nowMs={nowMs}
          pollMs={batch.pollMs}
          onGoToTerminal={batch.onGoToTerminal}
          onBack={() => setBatchFrom(null)}
        />
      </div>
    );
  }

  // @req FR-DEC-019 AC-1
  const shownRows = shown.filter((row) => view.waitingDelivery.some((entry) => entry.id === row.id));
  const sendable = batch === undefined ? 0 : decisionBatchCount(shownRows);
  // @req FR-DEC-019 AC-9: results a running batch has not typed yet lead back to its progress.
  const sending = batch !== undefined && shownRows.some((row) => row.batchExclusion === 'ALREADY_SENDING');
  const sendAll = sendable > 0 || sending ? (
    <span className="decision-list-batch-actions">
      {sending && (
        <Button size="sm" className="decision-batch-view-running" onClick={() => openBatch(null, true)}>{t('decision.batch.viewSending')}</Button>
      )}
      {sendable > 0 && (
        <Button size="sm" variant={phone ? 'primary' : 'secondary'} className="decision-batch-send-all" onClick={() => openBatch(null)}>
          {t('decision.batch.sendAll', { count: sendable })}
        </Button>
      )}
    </span>
  ) : null;

  const drawRows = (entries: readonly DecisionListEntry[]) => (
    <ul className="decision-list-rows">
      {entries.map((entry) => (
        <DecisionListRowView
          key={entry.id}
          entry={entry}
          delivery={decisionRowDeliveryMark(shown.find((row) => row.id === entry.id) ?? { id: entry.id, title: entry.title, status: 'pending' })}
          marks={decisionRowMarks(shown.find((row) => row.id === entry.id) ?? {})}
          menuOpen={menuFor === entry.id}
          busy={busy}
          onToggleMenu={() => setMenuFor((open) => (open === entry.id ? null : entry.id))}
          onDismiss={() => dismiss(entry.id)}
          docked={docked}
        />
      ))}
    </ul>
  );

  const loadingUnapplied = unappliedOnly && unappliedRows === null;
  const empty = !loadingUnapplied && view.needsDecision.length + view.waitingDelivery.length + view.finished.length === 0;
  return (
    <div className="decision-list">
      <div className="decision-list-filters">
        <label className="decision-list-filter-label">
          <input
            type="checkbox"
            className="decision-list-filter"
            checked={onlyHere}
            disabled={workspaceId === null}
            onChange={(event) => setOnlyHere(event.target.checked)}
          />
          {t('decision.list.thisWorkspaceOnly')}
        </label>
        {client.listUnapplied !== undefined && (
          <label className="decision-list-filter-label">
            <input
              type="checkbox"
              className="decision-list-filter"
              checked={unappliedOnly}
              onChange={(event) => setUnappliedOnly(event.target.checked)}
            />
            {t('decision.list.unappliedOnly')}
          </label>
        )}
      </div>
      {shownError !== null && <p className="decision-list-error" role="alert">{shownError}</p>}
      {empty && <p className="decision-list-empty">{t('decision.list.empty')}</p>}
      {view.needsDecision.length > 0 && (
        <section className="decision-list-group">
          <h3 className="decision-list-group-title">{t('decision.list.group.needsDecision')} ({view.needsDecision.length})</h3>
          {drawRows(view.needsDecision)}
        </section>
      )}
      {view.waitingDelivery.length > 0 && (
        <section className="decision-list-group">
          <div className="decision-list-group-head">
            <h3 className="decision-list-group-title">{t('decision.list.group.waitingDelivery')} ({view.waitingDelivery.length})</h3>
            {!phone && sendAll}
          </div>
          {drawRows(view.waitingDelivery)}
        </section>
      )}
      {view.finished.length > 0 && (
        <details className="decision-list-group decision-list-finished">
          <summary className="decision-list-group-title">{t('decision.list.group.finished')} ({view.finished.length})</summary>
          {drawRows(view.finished)}
        </details>
      )}
      {phone && sendAll !== null && <div className="decision-list-batch-bar">{sendAll}</div>}
    </div>
  );
}
