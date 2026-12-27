// FR-DEC-012: the questions and answers under one item of the decision window. The user asks the agent to explain the
// item (the question goes into the agent terminal with Enter); the agent's answers come back live and are drawn with the
// same markdown and reference rendering as the request body (FR-DEC-004, SEC-DEC-002).
import { memo, useEffect, useState } from 'react';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { Button } from '../ui';
import { REASON_LABEL } from './DecisionDeliveryBanner.tsx';
import { DecisionMarkdown } from './DecisionMarkdown.tsx';
import type { DecisionReference } from './decisionReferences.ts';
import { DecisionTargetPicker } from './DecisionTargetPicker.tsx';
import type { DecisionTargetList } from './decisionTargetModel.ts';
import {
  DECISION_QUESTION_MAX_CHARS,
  explanationThread,
  isQuestionTooLong,
  questionKeyIntent,
  type DecisionExplanationAction,
  type DecisionExplanationPost,
  type DecisionExplanationsResult,
  type DecisionExplanationView,
  type DecisionHoldReason,
} from './decisionModel.ts';

/** What the window does for every thread; one object for the request, so a card is drawn again only when it changes. */
export interface DecisionExplainActions {
  ask(itemNo: number, question: string, sessionKey?: string): Promise<DecisionExplanationsResult>;
  withdraw(questionId: string): Promise<DecisionExplanationsResult>;
  act(questionId: string, action: DecisionExplanationPost, sessionKey?: string): Promise<DecisionExplanationsResult>;
  /** Absent where the window cannot reach the terminal tabs. */
  goToTerminal?: (sessionKey: string) => void;
  /** The requester session is gone: a question needs a session chosen first (AC-12). */
  requesterGone: boolean;
  /** The sessions the target picker offers, ranked; current is the session the question goes to now. */
  targetList(current: string | null): DecisionTargetList;
  /** Reads the open sessions again, for the picker. */
  readTargets(): void;
}

export interface DecisionExplanationThreadProps {
  itemNo: number;
  references: readonly DecisionReference[];
  /** This item's questions, oldest first. */
  entries: readonly DecisionExplanationView[];
  /** The request still takes questions (AC-13); its record stays shown either way. */
  canAsk: boolean;
  actions: DecisionExplainActions;
}

const ACTION_LABEL = {
  'ask-again': 'decision.explain.action.askAgain',
  'choose-session': 'decision.explain.action.askAnotherSession',
  'copy-text': 'decision.delivery.action.copyText',
  withdraw: 'decision.explain.action.withdraw',
} satisfies Record<DecisionExplanationAction, MessageKey>;

/** How often a delivered question is looked at again, so it turns late without a reread. */
const LATE_TICK_MS = 15_000;

// @req FR-DEC-006 AC-15
// @req FR-DEC-012 AC-7 AC-9 AC-12
/** Where one question stands, in words. */
function statusKey(entry: DecisionExplanationView): MessageKey | null {
  if (entry.state === 'withdrawn') return 'decision.explain.status.withdrawn';
  if (entry.state === 'superseded') return 'decision.explain.status.superseded';
  if (entry.state !== 'asked') return null;
  if (entry.deliveryState === 'failed') return 'decision.explain.status.failed';
  if (entry.deliveryState === 'delivered') return entry.enterNotPressed ? 'decision.delivery.enterLeft' : 'decision.explain.status.writing';
  return entry.reasons.length > 0 ? 'decision.explain.status.notDelivered' : 'decision.explain.status.delivering';
}

// @req FR-DEC-012 AC-14
/** Why a question is held, the first reason only; null once it is delivered, answered, failed or closed. */
function holdReason(entry: DecisionExplanationView): DecisionHoldReason | null {
  return statusKey(entry) === 'decision.explain.status.notDelivered' ? entry.reasons[0] ?? null : null;
}

type PickerFor = { kind: 'ask'; question: string } | { kind: 'move'; questionId: string; current: string | null };

const failure = (error: unknown): DecisionExplanationsResult => ({ ok: false, code: 'NETWORK', message: error instanceof Error ? error.message : String(error) });

// @req FR-DEC-012 AC-1 AC-2 AC-4 AC-6 AC-7 AC-9 AC-10 AC-12 AC-13
// @req FR-DEC-004 AC-1
/** Memoized: typing in another field of the card does not draw the answers again. */
export const DecisionExplanationThread = memo(function DecisionExplanationThread({ itemNo, references, entries, canAsk, actions }: DecisionExplanationThreadProps) {
  const [question, setQuestion] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState<PickerFor | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const thread = explanationThread(entries, itemNo, nowMs);
  const waitingDelivered = thread.waiting?.deliveryState === 'delivered';

  // @req FR-DEC-012 AC-9: a delivered question turns late on its own, without a reread.
  useEffect(() => {
    if (!waitingDelivered) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), LATE_TICK_MS);
    return () => clearInterval(timer);
  }, [waitingDelivered]);

  const openPicker = (next: PickerFor) => {
    setPicker(next);
    actions.readTargets();
  };

  const finish = (result: DecisionExplanationsResult, onTargetGone: () => void): boolean => {
    if (result.ok) return true;
    if (result.code === 'DECISION_TARGET_GONE') onTargetGone();
    else setError(result.message || result.code);
    return false;
  };

  // @req FR-DEC-012 AC-2 AC-12
  const ask = async (text: string, sessionKey?: string) => {
    setBusy(true);
    setError(null);
    const result = await actions.ask(itemNo, text, sessionKey).catch(failure);
    setBusy(false);
    if (!finish(result, () => openPicker({ kind: 'ask', question: text }))) return;
    setQuestion('');
    setPicker(null);
  };

  // @req FR-DEC-012 AC-1 AC-4 AC-12
  const send = () => {
    if (busy) return;
    if (isQuestionTooLong(question)) {
      setError(t('decision.explain.tooLong', { max: DECISION_QUESTION_MAX_CHARS }));
      return;
    }
    if (actions.requesterGone) {
      openPicker({ kind: 'ask', question });
      return;
    }
    void ask(question);
  };

  // @req FR-DEC-012 AC-5 AC-6 AC-9 AC-10 AC-12
  const runAction = async (entry: DecisionExplanationView, action: DecisionExplanationAction) => {
    if (action === 'copy-text') {
      if (entry.text) void navigator.clipboard?.writeText(entry.text).catch(() => undefined);
      return;
    }
    if (action === 'choose-session') {
      openPicker({ kind: 'move', questionId: entry.id, current: entry.targetSessionKey });
      return;
    }
    setBusy(true);
    setError(null);
    const result = await (action === 'withdraw' ? actions.withdraw(entry.id) : actions.act(entry.id, action)).catch(failure);
    setBusy(false);
    finish(result, () => openPicker({ kind: 'move', questionId: entry.id, current: entry.targetSessionKey }));
  };

  const choose = async (sessionKey: string) => {
    if (picker === null) return;
    if (picker.kind === 'ask') {
      await ask(picker.question, sessionKey);
      return;
    }
    setBusy(true);
    const result = await actions.act(picker.questionId, 'choose-session', sessionKey).catch(failure);
    setBusy(false);
    if (finish(result, () => undefined)) setPicker(null);
  };

  const { waiting } = thread;
  const goTo = actions.goToTerminal;
  const waitingTarget = waiting?.targetSessionKey ?? null;
  return (
    <section className="decision-explain" data-explain-item={itemNo}>
      <div className="decision-explain-log" role="log" aria-live="polite" aria-label={t('decision.explain.logLabel', { item: itemNo })}>
        {thread.entries.map((entry) => {
          const status = statusKey(entry);
          const reason = holdReason(entry);
          return (
            <div key={entry.id} className="decision-explain-entry" data-explain-question={entry.id} data-explain-state={entry.state}>
              {entry.askedAt !== null && (
                <p className="decision-explain-asked">
                  <span className="decision-explain-who">{t('decision.explain.me')}</span>
                  {' '}
                  <span className="decision-explain-question-text">{entry.question.trim() === '' ? t('decision.explain.wholeItem') : entry.question}</span>
                </p>
              )}
              {entry.answers.map((answer) => (
                // @req FR-DEC-026 AC-16
                <div key={answer.seq} className="decision-explain-answer" data-unread={entry.readAt === null ? 'true' : undefined}>
                  <div className="decision-explain-answer-head">
                    <span className="decision-explain-who">{answer.answeredByAlias ?? t('decision.explain.agent')}</span>
                    {entry.readAt === null && <span className="decision-change-mark" data-kind="unread">{t('decision.explain.unreadMark')}</span>}
                  </div>
                  <div className="decision-explain-answer-text"><DecisionMarkdown text={answer.body} references={references} /></div>
                </div>
              ))}
              {status !== null && (
                <p className="decision-explain-status">
                  {t(status)}
                  {reason !== null && (
                    <>
                      {' · '}
                      <span className="decision-explain-reason">{t(REASON_LABEL[reason])}</span>
                    </>
                  )}
                </p>
              )}
            </div>
          );
        })}
      </div>
      {waiting !== null && waiting.actions.some((action) => action !== 'ask-again') && (
        <div className="decision-explain-actions">
          {waiting.actions.filter((action) => action !== 'ask-again').map((action) => (
            <Button key={action} size="sm" data-explain-action={action} disabled={busy} onClick={() => { void runAction(waiting, action); }}>
              {t(ACTION_LABEL[action])}
            </Button>
          ))}
        </div>
      )}
      {waiting !== null && (thread.late || waiting.enterNotPressed) && (
        <p className="decision-explain-late">
          {t(waiting.enterNotPressed ? 'decision.delivery.enterLeftHelp' : 'decision.explain.late')}
          {' '}
          <Button size="sm" className="decision-explain-go-to-terminal" disabled={goTo === undefined || waitingTarget === null} onClick={() => { if (waitingTarget !== null) goTo?.(waitingTarget); }}>
            {t('decision.delivery.goToTerminal')}
          </Button>
          {waiting.actions.includes('ask-again') && (
            <Button size="sm" className="decision-explain-ask-again" disabled={busy} onClick={() => { void runAction(waiting, 'ask-again'); }}>
              {t('decision.explain.action.askAgain')}
            </Button>
          )}
        </p>
      )}
      {picker !== null && (
        <DecisionTargetPicker
          list={actions.targetList(picker.kind === 'move' ? picker.current : null)}
          busy={busy}
          onChoose={(sessionKey) => { void choose(sessionKey); }}
          onClose={() => setPicker(null)}
        />
      )}
      {canAsk && thread.canAsk && (
        <div className="decision-explain-ask">
          <textarea
            className="decision-explain-question"
            aria-label={t('decision.explain.questionLabel', { item: itemNo })}
            placeholder={t('decision.explain.placeholder')}
            value={question}
            rows={3}
            onChange={(event) => { setQuestion(event.target.value); setError(null); }}
            onKeyDown={(event) => {
              const intent = questionKeyIntent({
                key: event.key, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, isComposing: event.nativeEvent.isComposing,
              });
              if (intent !== 'send') return;
              event.preventDefault();
              send();
            }}
          />
          <Button size="sm" className="decision-explain-more" disabled={busy} onClick={send}>{t('decision.explain.button')}</Button>
        </div>
      )}
      {error !== null && <p className="decision-explain-error" role="alert">{error}</p>}
    </section>
  );
});
