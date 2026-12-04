// FR-DEC-008: the list of decision requests, drawn in the decision window (DecisionListWindow). It draws the
// rows it is given, which App reads from the one feed of useDecisions, and opens or closes requests.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { IconButton } from '../common/IconButton';
import { Chip } from '../ui';
import {
  decisionListView,
  decisionWaitText,
  type DecisionListClient,
  type DecisionListEntry,
  type DecisionListSource,
  isDecisionListOpen,
  subscribeDecisionList,
} from './decisionListModel.ts';
import { decisionRowMarks } from './decisionModel.ts';
import { openDecision } from './decisionWindowStore.ts';
import './DecisionWindow.css';

export interface DecisionListProps {
  rows: readonly DecisionListSource[];
  /** The active workspace, which This workspace only keeps; null disables the filter. */
  workspaceId: string | null;
  client: DecisionListClient;
  /** The clock the wait times count from; without it the list reads the time every minute. */
  nowMs?: number;
}

const WAIT_TICK_MS = 60_000;

// @req FR-DEC-008 AC-1 AC-6
/** Whether the list window is open; openDecisionList opens it. */
export function useDecisionListOpen(): boolean {
  return useSyncExternalStore(subscribeDecisionList, isDecisionListOpen);
}

interface DecisionListRowViewProps {
  entry: DecisionListEntry;
  /** FR-DEC-012 AC-8: an answer not read, and a question waiting for its answer. */
  marks: { unread: boolean; waiting: boolean };
  menuOpen: boolean;
  busy: boolean;
  onToggleMenu: () => void;
  onDismiss: () => void;
}

// @req FR-DEC-008 AC-2 AC-3 AC-4 AC-5
// @req FR-DEC-012 AC-8
function DecisionListRowView({ entry, marks, menuOpen, busy, onToggleMenu, onDismiss }: DecisionListRowViewProps) {
  return (
    <li className="decision-list-row" data-decision-row={entry.id}>
      <button type="button" className="decision-list-open" onClick={() => openDecision(entry.id)}>
        <span className="decision-list-title">{entry.title}</span>
        {marks.waiting && (
          <span className="decision-list-questions-waiting" title={t('decision.explain.waitingMark')}>
            <span aria-hidden="true">{'\u25f7'}</span>
            <span className="ui-visually-hidden">{t('decision.explain.waitingMark')}</span>
          </span>
        )}
        {marks.unread && (
          <span className="decision-list-unread" title={t('decision.explain.unreadMark')}>
            <span aria-hidden="true">{'\u25cf'}</span>
            <span className="ui-visually-hidden">{t('decision.explain.unreadMark')}</span>
          </span>
        )}
        <span className="decision-list-meta">
          <span className="decision-list-progress">{t('decision.list.row.progress', { answered: entry.draftAnswered, total: entry.itemCount })}</span>
          {entry.agentKind !== null && <span className="decision-list-agent">{entry.agentKind}</span>}
          <span className="decision-list-session">{entry.sessionName}</span>
          {entry.workspaceName !== null && <span className="decision-list-workspace">{entry.workspaceName}</span>}
          <span className="decision-list-wait">{decisionWaitText(entry.waitMs, activeLanguage())}</span>
        </span>
      </button>
      {entry.noSession && <Chip tone="neutral" className="decision-list-no-session">{t('decision.list.row.noSession')}</Chip>}
      {entry.stale && <Chip tone="warn" className="decision-list-stale">{t('decision.list.row.stale')}</Chip>}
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
          <button type="button" role="menuitem" onClick={() => { onToggleMenu(); openDecision(entry.id); }}>{t('decision.list.row.open')}</button>
          {entry.actions.includes('dismiss') && (
            <button type="button" role="menuitem" disabled={busy} onClick={onDismiss}>{t('decision.list.row.closeWithoutDeciding')}</button>
          )}
        </div>
      )}
    </li>
  );
}

// @req FR-DEC-008 AC-1 AC-2 AC-3 AC-4 AC-5 AC-7
export function DecisionList({ rows, workspaceId, client, nowMs }: DecisionListProps) {
  const [onlyHere, setOnlyHere] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(() => Date.now());

  useEffect(() => {
    if (nowMs !== undefined) return undefined;
    const timer = window.setInterval(() => setTick(Date.now()), WAIT_TICK_MS);
    return () => window.clearInterval(timer);
  }, [nowMs]);

  const view = decisionListView(rows, {
    nowMs: nowMs ?? tick,
    workspaceId: onlyHere ? workspaceId : null,
  });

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

  const drawRows = (entries: readonly DecisionListEntry[]) => (
    <ul className="decision-list-rows">
      {entries.map((entry) => (
        <DecisionListRowView
          key={entry.id}
          entry={entry}
          marks={decisionRowMarks(rows.find((row) => row.id === entry.id) ?? {})}
          menuOpen={menuFor === entry.id}
          busy={busy}
          onToggleMenu={() => setMenuFor((open) => (open === entry.id ? null : entry.id))}
          onDismiss={() => dismiss(entry.id)}
        />
      ))}
    </ul>
  );

  const empty = view.needsDecision.length + view.waitingDelivery.length + view.finished.length === 0;
  return (
    <div className="decision-list">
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
      {error !== null && <p className="decision-list-error" role="alert">{error}</p>}
      {empty && <p className="decision-list-empty">{t('decision.list.empty')}</p>}
      {view.needsDecision.length > 0 && (
        <section className="decision-list-group">
          <h3 className="decision-list-group-title">{t('decision.list.group.needsDecision')} ({view.needsDecision.length})</h3>
          {drawRows(view.needsDecision)}
        </section>
      )}
      {view.waitingDelivery.length > 0 && (
        <section className="decision-list-group">
          <h3 className="decision-list-group-title">{t('decision.list.group.waitingDelivery')} ({view.waitingDelivery.length})</h3>
          {drawRows(view.waitingDelivery)}
        </section>
      )}
      {view.finished.length > 0 && (
        <details className="decision-list-group decision-list-finished">
          <summary className="decision-list-group-title">{t('decision.list.group.finished')} ({view.finished.length})</summary>
          {drawRows(view.finished)}
        </details>
      )}
    </div>
  );
}
