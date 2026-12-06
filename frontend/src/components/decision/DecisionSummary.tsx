// FR-DEC-003: the summary at the end of the decision window, and the line with Decide fixed below it. Decide is
// never disabled: on an unanswered item it moves there instead (AC-8).
// FR-DEC-007: before deciding it shows what will be typed and where: the chosen answers, the target
// session, Press Enter too and the preview the server built, which the browser never formats itself.
// FR-DEC-014: Fill with recommendations fills the unanswered items that have a recommended option.
import { t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { Button, Switch } from '../ui';
import { createDecisionStoredFlag, useDecisionStoredFlag } from './decisionStoredFlag.ts';
import type { DecisionChosenAnswer } from './decisionModel.ts';

export interface DecisionSummaryProps {
  readOnly: boolean;
  busy: boolean;
  answers: readonly DecisionChosenAnswer[];
  /** The alias of the session the result is typed into; null when that session is gone. */
  targetAlias: string | null;
  pressEnter: boolean;
  onPressEnterChange: (on: boolean) => void;
  /** The server-built text delivery types; null while the server has none. */
  preview: string | null;
  /** The decision was recorded without typing, so there is nothing to preview. */
  recorded: boolean;
  /** The one-time warning before the first insert with Press Enter too is shown. */
  enterWarning: boolean;
  onEnterConfirm: () => void;
  onEnterBack: () => void;
  /** FR-DEC-013 AC-1: Decide again is offered, or the correction it opened is being made; null otherwise. */
  correction?: 'offered' | 'correcting' | null;
  onDecideAgain?: () => void;
  onKeepEarlier?: () => void;
  /** FR-DEC-014 AC-1: how many unanswered items Fill with recommendations would fill; the button shows only above zero. */
  fillable?: number;
  onFillRecommended?: () => void;
  /** FR-DEC-012 AC-11: the items whose explanation question still waits for its answer. */
  waitingQuestions?: readonly number[];
}

const NO_ITEMS: readonly number[] = Object.freeze([]);

/** FR-DEC-007 AC-11: whether the chosen answers are folded, one value for the whole browser. */
export const decisionSummaryCollapsed = createDecisionStoredFlag('buildergate.decision.summaryCollapsed');

// @req FR-DEC-003 AC-2 AC-8
// @req FR-DEC-007 AC-1 AC-2
// @req FR-DEC-007 AC-8
// @req FR-DEC-013 AC-1
// @req FR-DEC-014 AC-1
// @req FR-DEC-012 AC-11
// @req FR-DEC-007 AC-10 AC-11 AC-12
export function DecisionSummary({
  readOnly, busy, answers, targetAlias, pressEnter, onPressEnterChange, preview, recorded, enterWarning, onEnterConfirm, onEnterBack,
  correction = null, onDecideAgain, onKeepEarlier, fillable = 0, onFillRecommended, waitingQuestions = NO_ITEMS,
}: DecisionSummaryProps) {
  const [collapsed, setCollapsed] = useDecisionStoredFlag(decisionSummaryCollapsed);
  const unanswered = answers.filter((answer) => !answer.later && answer.parts.length === 0).map((answer) => answer.no);
  return (
    <section className="decision-summary">
      <div className="decision-summary-details">
        <section className="decision-summary-answers">
          <h3 className="decision-section-title decision-summary-answers-title">
            <button
              type="button"
              className="decision-summary-fold"
              aria-expanded={!collapsed}
              title={t(collapsed ? 'decision.summary.expandAnswers' : 'decision.summary.collapseAnswers')}
              onClick={() => setCollapsed(!collapsed)}
            >
              <Icon name="chevron" className="decision-summary-fold-chevron" />
              {t('decision.summary.answersTitle')}
            </button>
            {collapsed && (
              <span className="decision-summary-unanswered">
                {unanswered.length > 0 ? t('decision.summary.unansweredItems', { items: unanswered.join(', ') }) : t('decision.summary.allAnswered')}
              </span>
            )}
          </h3>
          <ol className="decision-summary-answer-list" hidden={collapsed}>
            {answers.map((answer) => (
              <li key={answer.no} className="decision-summary-answer">
                <span className="decision-summary-question">{answer.title}</span>
                {' '}
                <span className="decision-summary-choice">
                  {answer.later ? t('decision.option.decideLater') : answer.parts.length > 0 ? answer.parts.join(', ') : t('decision.summary.unanswered')}
                </span>
              </li>
            ))}
          </ol>
        </section>
        <div className="decision-summary-target">
          <span className="decision-meta-label">{t('decision.summary.target')}</span>
          {' '}
          <span className="decision-summary-target-name">{targetAlias ?? t('decision.summary.targetGone')}</span>
        </div>
        <Switch className="decision-summary-enter" checked={pressEnter} disabled={readOnly || busy} onChange={(event) => onPressEnterChange(event.currentTarget.checked)}>
          {t('decision.summary.pressEnter')}
        </Switch>
      </div>
      {/* FR-DEC-007 AC-8: outside the scrolling details, so its first lines show without scrolling the summary. */}
      <section className="decision-summary-preview">
        <h3 className="decision-section-title">{t('decision.summary.previewTitle')}</h3>
        {recorded
          ? <p className="decision-preview-recorded">{t('decision.delivery.recorded')}</p>
          : preview === null
            ? <p className="decision-preview-unavailable">{t('decision.summary.previewUnavailable')}</p>
            : <pre className="decision-preview">{preview}</pre>}
      </section>
      {enterWarning && (
        <div className="decision-enter-warning" role="alert">
          <p>{t('decision.summary.enterWarning')}</p>
          <Button variant="primary" size="md" className="decision-enter-confirm" onClick={onEnterConfirm}>{t('decision.summary.enterConfirm')}</Button>
          <Button size="md" className="decision-enter-back" onClick={onEnterBack}>{t('decision.summary.enterBack')}</Button>
        </div>
      )}
      {correction !== null && (
        <div className="decision-correction" role={correction === 'correcting' ? 'status' : undefined}>
          <p className="decision-correction-note">{t('decision.correction.note')}</p>
          {correction === 'offered'
            ? <Button size="md" className="decision-decide-again" disabled={busy} onClick={onDecideAgain}>{t('decision.correction.decideAgain')}</Button>
            : <Button size="md" className="decision-correction-keep" disabled={busy} onClick={onKeepEarlier}>{t('decision.correction.keep')}</Button>}
        </div>
      )}
      {!readOnly && fillable > 0 && (
        <div className="decision-fill">
          <Button size="md" className="decision-fill-recommended" disabled={busy} onClick={onFillRecommended}>{t('decision.summary.fillRecommended')}</Button>
          <span className="decision-fill-hint">{t('decision.summary.fillRecommendedHint', { count: fillable })}</span>
        </div>
      )}
      {!readOnly && waitingQuestions.length > 0 && (
        <p className="decision-summary-questions-waiting">{t('decision.summary.questionsWaiting', { items: waitingQuestions.join(', ') })}</p>
      )}
    </section>
  );
}

export interface DecisionDecideBarProps {
  answered: number;
  total: number;
  busy: boolean;
  error: string | null;
  /** Absent where there is nothing to decide, or where another bar carries Decide (the phone pager). */
  onDecide?: () => void;
}

// @req FR-DEC-007 AC-12
// @req FR-DEC-003 AC-8
/** The one line fixed at the bottom of the window and page surfaces: the answered progress and Decide. */
export function DecisionDecideBar({ answered, total, busy, error, onDecide }: DecisionDecideBarProps) {
  return (
    <div className="decision-decide-bar">
      {error !== null && <span className="decision-error" role="alert">{error}</span>}
      <span className="decision-progress">{t('decision.summary.progress', { decided: answered, total })}</span>
      {onDecide !== undefined && (
        <Button variant="primary" size="md" className="decision-decide" aria-busy={busy} onClick={onDecide}>
          {t('decision.summary.decide')}
        </Button>
      )}
    </div>
  );
}
