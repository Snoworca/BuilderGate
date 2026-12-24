// FR-DEC-019: Send all. The confirm screen, the progress and the result of one batch, drawn in place of the decision
// list in the same window. The server runs the batch (IR-DEC-008); this screen reads its progress until it ends.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { t, tn, type MessageKey } from '../../i18n/i18n.ts';
import { Button } from '../ui';
import {
  decisionBatchGroups,
  decisionBatchResultGroups,
  decisionBatchStartInput,
  decisionBatchSummary,
  type DecisionBatchAction,
  type DecisionBatchClient,
  type DecisionBatchExclusion,
  type DecisionBatchItemStatus,
  type DecisionBatchItemView,
  type DecisionBatchMode,
  type DecisionBatchNote,
  type DecisionBatchPlanItem,
  type DecisionBatchView,
} from './decisionBatchModel.ts';
import type { DecisionHoldReason, DecisionTargetCandidate } from './decisionModel.ts';
import { openDecision } from './decisionWindowStore.ts';

/** How often the progress of a running batch is read. */
const DEFAULT_POLL_MS = 1_000;
/** A failed read is tried again after twice the wait of the one before, up to this many times the usual wait. */
const MAX_READ_BACKOFF = 8;
/** The server no longer knows the batch: it restarted (IR-DEC-008 AC-6). */
const BATCH_NOT_FOUND = 'DECISION_BATCH_NOT_FOUND';

const ACTION_LABEL = {
  'insert-now': 'decision.delivery.action.insertNow',
  retry: 'decision.delivery.action.retry',
} satisfies Record<DecisionBatchAction, MessageKey>;

export const HOLD_SHORT = {
  AGENT_NOT_FOREGROUND: 'decision.batch.holdShort.AGENT_NOT_FOREGROUND',
  AGENT_LOOKED_FOR: 'decision.batch.holdShort.AGENT_LOOKED_FOR',
  BRACKETED_PASTE_OFF: 'decision.batch.holdShort.BRACKETED_PASTE_OFF',
  AWAITING_INPUT: 'decision.batch.holdShort.AWAITING_INPUT',
  REPLAY_PENDING: 'decision.batch.holdShort.REPLAY_PENDING',
  SESSION_BUSY: 'decision.batch.holdShort.SESSION_BUSY',
  EXPLANATION_UNANSWERED: 'decision.batch.holdShort.EXPLANATION_UNANSWERED',
} satisfies Record<DecisionHoldReason, MessageKey>;

export const FAILURE_SHORT = {
  SESSION_GONE: 'decision.batch.failureShort.SESSION_GONE',
  PASTE_NOT_ACCEPTED: 'decision.batch.failureShort.PASTE_NOT_ACCEPTED',
  INPUT_BUSY: 'decision.batch.failureShort.INPUT_BUSY',
} satisfies Record<string, MessageKey>;

const EXCLUSION_LABEL = {
  TYPING_SOON: 'decision.batch.exclusion.TYPING_SOON',
  BRACKETED_PASTE_OFF: 'decision.batch.exclusion.BRACKETED_PASTE_OFF',
  AGENT_NOT_FOREGROUND: 'decision.batch.exclusion.AGENT_NOT_FOREGROUND',
  SESSION_GONE: 'decision.batch.exclusion.SESSION_GONE',
  ALREADY_SENDING: 'decision.batch.exclusion.ALREADY_SENDING',
  NOT_WAITING: 'decision.batch.exclusion.NOT_WAITING',
} satisfies Record<DecisionBatchExclusion, MessageKey>;

const STATUS_LABEL = {
  queued: 'decision.batch.status.queued',
  typing: 'decision.batch.status.typing',
  delivered: 'decision.batch.status.delivered',
  failed: 'decision.batch.status.failed',
  'other-screen': 'decision.batch.status.otherScreen',
  'left-waiting': 'decision.batch.status.leftWaiting',
} satisfies Record<DecisionBatchItemStatus, MessageKey>;

/** FR-DEC-019 AC-5: a symbol beside the words, never color alone. */
const STATUS_SYMBOL: Record<DecisionBatchItemStatus, string> = {
  queued: '◷', typing: '↻', delivered: '✓', failed: '✕', 'other-screen': '·', 'left-waiting': '◷',
};

const NOTE_LABEL = {
  STOPPED: 'decision.batch.note.STOPPED',
  WAIT_LIMIT: 'decision.batch.note.WAIT_LIMIT',
  AFTER_EARLIER: 'decision.batch.note.AFTER_EARLIER',
  HELD: 'decision.batch.note.HELD',
  AGENT_AWAY: 'decision.batch.note.AGENT_AWAY',
  NO_ENTER: 'decision.batch.note.NO_ENTER',
  READ_FAILED: 'decision.batch.note.READ_FAILED',
} satisfies Record<DecisionBatchNote, MessageKey>;

const SUMMARY_LABEL = {
  delivered: 'decision.batch.summary.delivered',
  failed: 'decision.batch.summary.failed',
  waiting: 'decision.batch.summary.waiting',
  otherScreen: 'decision.batch.summary.otherScreen',
} satisfies Record<string, MessageKey>;

const label = (table: Record<string, MessageKey>, code: string | null): string | null => (code !== null && code in table ? t(table[code]) : code);

/** The held or failed state of a plan line, in the words of the list row marks. */
function planState(item: DecisionBatchPlanItem): string {
  if (item.state === 'failed') return t('decision.batch.mark.failed', { failure: label(FAILURE_SHORT, item.failure) ?? '' });
  if (item.reason !== null) return t('decision.batch.mark.held', { reason: label(HOLD_SHORT, item.reason) ?? '' });
  return t('decision.batch.mark.soon');
}

export interface DecisionBatchPanelProps {
  client: DecisionBatchClient;
  /** The request the delivery bar link came from, whose session goes first; null from the list button. */
  firstId: string | null;
  /** Back to the list. */
  onBack: () => void;
  onGoToTerminal?: (sessionKey: string) => void;
  nowMs?: number;
  pollMs?: number;
  /** FR-DEC-019 AC-3: with This workspace only on, the requests the list shows; the confirm screen keeps to them. */
  scope?: ReadonlySet<string> | null;
  /** FR-DEC-019 AC-9: View sending; the one running batch opens at once. */
  resume?: boolean;
  /** The titles of the list rows, for a result of a running batch the plan no longer holds. */
  knownTitles?: ReadonlyMap<string, string>;
}

type Stage =
  | { kind: 'loading' }
  | { kind: 'load-failed'; message: string }
  | { kind: 'confirm'; plan: DecisionBatchPlanItem[]; running: DecisionBatchView[] }
  | { kind: 'batch'; view: DecisionBatchView }
  | { kind: 'lost' };

/** The name, agent and folder of a session, or its key when no open session has it. */
function SessionHead({ sessionKey, session, extra }: { sessionKey: string; session: DecisionTargetCandidate | undefined; extra?: string }) {
  return (
    <header className="decision-batch-session">
      <strong className="decision-batch-session-name">{session?.alias ?? sessionKey}</strong>
      {session?.agentKind ? <span className="decision-batch-session-agent">{session.agentKind}</span> : null}
      {session?.cwd ? <span className="decision-batch-session-cwd">{session.cwd}</span> : null}
      {extra !== undefined && <span className="decision-batch-session-count">{extra}</span>}
    </header>
  );
}

// @req FR-DEC-019 AC-3 AC-4 AC-5 AC-6 AC-8 AC-9
export function DecisionBatchPanel({ client, firstId, onBack, onGoToTerminal, nowMs, pollMs = DEFAULT_POLL_MS, scope = null, resume = false, knownTitles }: DecisionBatchPanelProps) {
  const [stage, setStage] = useState<Stage>({ kind: 'loading' });
  const [sessions, setSessions] = useState<ReadonlyMap<string, DecisionTargetCandidate>>(new Map());
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set());
  const [modes, setModes] = useState<Record<string, DecisionBatchMode>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lineNotes, setLineNotes] = useState<Record<string, string>>({});
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  /** Progress reads in a row that failed; each one doubles the wait before the next. */
  const [misses, setMisses] = useState(0);
  const alive = useRef(true);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    alive.current = true;
    client.plan().then((answer) => {
      if (!alive.current) return;
      if (!answer.ok) {
        setStage({ kind: 'load-failed', message: answer.message || answer.code });
        return;
      }
      setTitles(new Map(answer.plan.map((item) => [item.id, item.title])));
      if (resume && answer.running.length === 1) {
        setStage({ kind: 'batch', view: answer.running[0] });
        return;
      }
      setStage({ kind: 'confirm', plan: scope === null ? answer.plan : answer.plan.filter((item) => scope.has(item.id)), running: answer.running });
    }, (failure: unknown) => {
      if (alive.current) setStage({ kind: 'load-failed', message: failure instanceof Error ? failure.message : String(failure) });
    });
    client.targets().then((listed) => {
      if (alive.current) setSessions(new Map(listed.map((session) => [session.sessionKey, session])));
    }, () => undefined);
    return () => { alive.current = false; };
  }, [client, scope, resume]);

  const confirming = stage.kind === 'confirm';
  useEffect(() => {
    if (confirming) titleRef.current?.focus();
  }, [confirming]);

  // AC-5: the progress is read until the batch ends, a failed read again after a longer wait; a batch the server no
  // longer knows ends the reading. A closed screen stops reading, the batch runs on.
  const running = stage.kind === 'batch' && !stage.view.done ? stage.view.id : null;
  const runningView = stage.kind === 'batch' ? stage.view : null;
  useEffect(() => {
    if (running === null) return undefined;
    const missed = () => { if (alive.current) setMisses((count) => count + 1); };
    const timer = setTimeout(() => {
      client.get(running).then((answer) => {
        if (!alive.current) return;
        if (answer.ok) {
          setMisses(0);
          setStage({ kind: 'batch', view: answer.batch });
        } else if (answer.code === BATCH_NOT_FOUND) setStage({ kind: 'lost' });
        else missed();
      }, missed);
    }, pollMs * Math.min(2 ** misses, MAX_READ_BACKOFF));
    return () => clearTimeout(timer);
  }, [client, running, runningView, pollMs, misses]);

  // AC-6: a failure puts the focus on the summary, announced once; else on Done.
  const finished = stage.kind === 'batch' && stage.view.done;
  const failedCount = stage.kind === 'batch' ? decisionBatchSummary(stage.view).failed : 0;
  useEffect(() => {
    if (!finished) return;
    if (failedCount > 0) summaryRef.current?.focus();
    else rootRef.current?.querySelector<HTMLButtonElement>('.decision-batch-done')?.focus();
  }, [finished, failedCount]);

  const grouped = useMemo(
    () => (stage.kind === 'confirm' ? decisionBatchGroups(stage.plan, { nowMs: nowMs ?? Date.now(), firstId }) : null),
    [stage, nowMs, firstId],
  );

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== 'Escape' || stage.kind === 'batch') return;
    event.preventDefault();
    event.stopPropagation();
    onBack();
  };

  const copyText = async (id: string) => {
    const text = await client.text(id).catch(() => null);
    const clipboard = navigator.clipboard as Clipboard | undefined;
    const copied = text !== null && clipboard !== undefined && await clipboard.writeText(text).then(() => true, () => false);
    setLineNotes((notes) => ({ ...notes, [id]: t(copied ? 'decision.delivery.copied' : 'decision.delivery.copyFailed') }));
  };

  const back = <button type="button" className="decision-batch-back" onClick={onBack}>{t('decision.batch.back')}</button>;

  if (stage.kind === 'lost') {
    return (
      <div className="decision-batch" data-batch-stage="lost" onKeyDown={onKeyDown}>
        {back}
        <p className="decision-batch-lost" role="alert">{t('apiError.DECISION_BATCH_NOT_FOUND')}</p>
      </div>
    );
  }

  if (stage.kind === 'loading' || stage.kind === 'load-failed') {
    return (
      <div className="decision-batch" onKeyDown={onKeyDown}>
        {back}
        <p className="decision-batch-loading" role={stage.kind === 'loading' ? 'status' : 'alert'}>
          {stage.kind === 'loading' ? t('decision.batch.loading') : t('decision.batch.loadFailed') + ' ' + stage.message}
        </p>
      </div>
    );
  }

  if (stage.kind === 'confirm' && grouped !== null) {
    const { groups, excluded } = grouped;
    const input = decisionBatchStartInput(groups, unchecked, modes);
    const sessionCount = groups.filter((group) => group.items.some((item) => !unchecked.has(item.id))).length;
    const toggle = (id: string) => setUnchecked((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
    const send = () => {
      setBusy(true);
      setError(null);
      client.start(input.ids, input.modes).then((answer) => {
        if (!alive.current) return;
        if (answer.ok) setStage({ kind: 'batch', view: answer.batch });
        else setError(answer.message || answer.code);
      }, (failure: unknown) => {
        if (alive.current) setError(failure instanceof Error ? failure.message : String(failure));
      }).finally(() => { if (alive.current) setBusy(false); });
    };
    return (
      <div className="decision-batch" data-batch-stage="confirm" onKeyDown={onKeyDown}>
        {back}
        <h3 ref={titleRef} className="decision-batch-title" tabIndex={-1}>
          {t('decision.batch.confirmTitle', { results: tn('decisionBatch.count.results', input.ids.length), sessions: tn('decisionBatch.count.sessions', sessionCount) })}
        </h3>
        <p className="decision-batch-note">{t('decision.batch.confirmNote')}</p>
        {stage.running.map((runningBatch) => (
          <div key={runningBatch.id} className="decision-batch-running" role="status">
            <span>{t('decision.batch.runningNotice', { done: decisionBatchSummary(runningBatch).delivered, total: runningBatch.items.length })}</span>
            <Button size="sm" className="decision-batch-view" onClick={() => setStage({ kind: 'batch', view: runningBatch })}>{t('decision.batch.view')}</Button>
          </div>
        ))}
        {groups.map((group) => (
          <section key={group.sessionKey} className="decision-batch-group" data-session-key={group.sessionKey}>
            <SessionHead
              sessionKey={group.sessionKey}
              session={sessions.get(group.sessionKey)}
              extra={tn('decisionBatch.count.group', group.items.length) + (group.items.length >= 2 ? ' · ' + t('decision.batch.inOrder') : '')}
            />
            <ol className="decision-batch-rows">
              {group.items.map((item) => (
                <li key={item.id} className="decision-batch-row" data-batch-item={item.id}>
                  <label className="decision-batch-check">
                    <input type="checkbox" checked={!unchecked.has(item.id)} disabled={busy} onChange={() => toggle(item.id)} />
                    <span className="decision-batch-order">{item.order}</span>
                    <span className="decision-batch-line-title">{item.title}</span>
                  </label>
                  <span className="decision-batch-state">{planState(item)}</span>
                  {item.justHeld && <span className="decision-batch-just-held">{t('decision.batch.justHeld')}</span>}
                  {item.action !== null && <span className="decision-batch-action">{'→ ' + t(ACTION_LABEL[item.action])}</span>}
                  <span className="decision-batch-first-line">{item.firstLine}</span>
                </li>
              ))}
            </ol>
            {group.items.length >= 2 && (
              <fieldset className="decision-batch-modes">
                <legend>{t('decision.batch.mode.label')}</legend>
                {(['after-previous', 'right-away'] as const).map((mode) => (
                  <label key={mode} className="decision-batch-mode">
                    <input
                      type="radio"
                      name={'decision-batch-mode-' + group.sessionKey}
                      value={mode}
                      checked={(modes[group.sessionKey] ?? 'after-previous') === mode}
                      disabled={busy}
                      onChange={() => setModes((current) => ({ ...current, [group.sessionKey]: mode }))}
                    />
                    {t(mode === 'after-previous' ? 'decision.batch.mode.afterPrevious' : 'decision.batch.mode.rightAway')}
                  </label>
                ))}
              </fieldset>
            )}
          </section>
        ))}
        {excluded.length > 0 && (
          <details className="decision-batch-excluded">
            <summary>{tn('decisionBatch.count.excluded', excluded.length)}</summary>
            <ul className="decision-batch-excluded-rows">
              {excluded.map((item) => (
                <li key={item.id} className="decision-batch-excluded-row" data-batch-item={item.id}>
                  <span className="decision-batch-line-title">{item.title}</span>
                  {item.targetSessionKey !== null && <span className="decision-batch-session-name">{sessions.get(item.targetSessionKey)?.alias ?? item.targetSessionKey}</span>}
                  <span className="decision-batch-exclusion">{t(EXCLUSION_LABEL[item.exclusion ?? 'NOT_WAITING'])}</span>
                  {item.exclusion === 'AGENT_NOT_FOREGROUND' && (
                    <Button size="sm" className="decision-batch-open" onClick={() => openDecision(item.id)}>{t('decision.batch.open')}</Button>
                  )}
                  {item.exclusion === 'SESSION_GONE' && (
                    <Button size="sm" className="decision-batch-open" onClick={() => openDecision(item.id)}>{t('decision.batch.openToChoose')}</Button>
                  )}
                  {item.exclusion === 'BRACKETED_PASTE_OFF' && (
                    <Button size="sm" className="decision-batch-copy" onClick={() => { void copyText(item.id); }}>{t('decision.delivery.action.copyText')}</Button>
                  )}
                  {lineNotes[item.id] !== undefined && <span className="decision-batch-line-note" role="status">{lineNotes[item.id]}</span>}
                </li>
              ))}
            </ul>
          </details>
        )}
        {error !== null && <p className="decision-error" role="alert">{error}</p>}
        <footer className="decision-batch-footer">
          <span className="decision-batch-selected">{t('decision.batch.selected', { count: input.ids.length })}</span>
          <Button size="sm" onClick={onBack}>{t('decision.batch.cancel')}</Button>
          <Button variant="primary" size="sm" className="decision-batch-send" disabled={busy || input.ids.length === 0} onClick={send}>
            {t('decision.batch.send', { count: input.ids.length })}
          </Button>
        </footer>
      </div>
    );
  }

  const view = (stage as Extract<Stage, { kind: 'batch' }>).view;
  const counts = decisionBatchSummary(view);
  const stop = () => {
    client.stop(view.id).then((answer) => {
      if (!alive.current) return;
      if (answer.ok) setStage({ kind: 'batch', view: answer.batch });
      else if (answer.code === BATCH_NOT_FOUND) setStage({ kind: 'lost' });
    }, () => undefined);
  };
  const retry = (id: string) => {
    client.retry(id).then((answer) => {
      if (alive.current) setLineNotes((notes) => ({ ...notes, [id]: answer.ok ? t('decision.batch.retried') : answer.message || answer.code }));
    }, () => undefined);
  };
  const summaryParts = ([
    ['delivered', counts.delivered], ['failed', counts.failed], ['waiting', counts.waiting], ['otherScreen', counts.otherScreen],
  ] as const).filter(([, count]) => count > 0).map(([part, count]) => t(SUMMARY_LABEL[part], { count }));
  const line = (item: DecisionBatchItemView) => {
    const detail = item.status === 'failed' ? label(FAILURE_SHORT, item.failure)
      : item.note !== null ? t(NOTE_LABEL[item.note]) : null;
    return (
      <li key={item.id} className="decision-batch-row" data-batch-item={item.id} data-batch-status={item.status}>
        <span className="decision-batch-symbol" aria-hidden="true">{STATUS_SYMBOL[item.status]}</span>
        <span className="decision-batch-line-title">{titles.get(item.id) ?? knownTitles?.get(item.id) ?? item.id}</span>
        <span className="decision-batch-status-text">{t(STATUS_LABEL[item.status]) + (detail ? ' · ' + detail : '')}</span>
        {view.done && item.status === 'failed' && (
          <span className="decision-batch-line-actions">
            <Button size="sm" className="decision-batch-retry" onClick={() => retry(item.id)}>{t('decision.delivery.action.retry')}</Button>
            <Button size="sm" className="decision-batch-choose" onClick={() => openDecision(item.id)}>{t('decision.delivery.action.chooseSession')}</Button>
            <Button size="sm" className="decision-batch-copy" onClick={() => { void copyText(item.id); }}>{t('decision.delivery.action.copyText')}</Button>
          </span>
        )}
        {view.done && item.status === 'delivered' && (
          <Button size="sm" className="decision-batch-go" disabled={onGoToTerminal === undefined} onClick={() => onGoToTerminal?.(item.sessionKey)}>
            {t('decision.delivery.goToTerminal')}
          </Button>
        )}
        {lineNotes[item.id] !== undefined && <span className="decision-batch-line-note" role="status">{lineNotes[item.id]}</span>}
      </li>
    );
  };
  const groups = decisionBatchResultGroups(view);
  return (
    <div ref={rootRef} className="decision-batch" data-batch-stage={view.done ? 'done' : 'running'} onKeyDown={onKeyDown}>
      {view.done ? (
        <div ref={summaryRef} className="decision-batch-summary" role={counts.failed > 0 ? 'alert' : 'status'} tabIndex={-1} data-tone={counts.failed > 0 ? 'warning' : 'ok'}>
          <span className="decision-batch-summary-line">{summaryParts.join(' · ')}</span>
          {counts.waiting > 0 && <span className="decision-batch-summary-note">{t('decision.batch.waitingNote')}</span>}
        </div>
      ) : (
        <>
          {back}
          <p className="decision-batch-progress" role="status">{t('decision.batch.progress', { done: counts.delivered, total: view.items.length })}</p>
          <p className="decision-batch-note">{t('decision.batch.progressNote')}</p>
          {misses > 0 && <p className="decision-batch-read-retry" role="status">{t('decision.batch.readRetrying')}</p>}
        </>
      )}
      {groups.map((group) => (
        <section key={group.sessionKey} className="decision-batch-group" data-session-key={group.sessionKey}>
          <SessionHead sessionKey={group.sessionKey} session={sessions.get(group.sessionKey)} />
          <ul className="decision-batch-rows">{group.items.map(line)}</ul>
        </section>
      ))}
      <footer className="decision-batch-footer">
        {view.done ? (
          <Button variant="primary" size="sm" className="decision-batch-done" onClick={onBack}>{t('decision.batch.done')}</Button>
        ) : (
          <>
            <span className="decision-batch-stop-note">{t('decision.batch.stopNote')}</span>
            <Button size="sm" className="decision-batch-stop" disabled={view.stopped} onClick={stop}>{t('decision.batch.stopRest')}</Button>
          </>
        )}
      </footer>
    </div>
  );
}
