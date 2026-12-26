// FR-DEC-007: the delivery of a decided request as the bar in the bottom row: waiting with its reason, the elapsed wait
// and the action box; delivered with the time, whether its Enter is left, Go to terminal and View typed text; failed with its reason and the box.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { t, tn, type MessageKey } from '../../i18n/i18n.ts';
import { Button, Select } from '../ui';
import {
  DECISION_DELIVERY_ACTIONS,
  preselectedDeliveryAction,
  type DecisionDeliveryAction,
  type DecisionDeliveryFailure,
  type DecisionDeliveryView,
  type DecisionHoldReason,
} from './decisionModel.ts';
import { createDecisionStoredChoice } from './decisionStoredFlag.ts';
import { pickedOrPreselected, type DecisionTargetList } from './decisionTargetModel.ts';
import { DecisionTargetPicker } from './DecisionTargetPicker.tsx';

/** Why a delivery or an explanation question is held, as catalog keys: the one reason-to-key table (FR-DEC-012 AC-14). */
export const REASON_LABEL = {
  AGENT_NOT_FOREGROUND: 'decision.delivery.reason.AGENT_NOT_FOREGROUND',
  AGENT_LOOKED_FOR: 'decision.delivery.reason.AGENT_LOOKED_FOR',
  BRACKETED_PASTE_OFF: 'decision.delivery.reason.BRACKETED_PASTE_OFF',
  AWAITING_INPUT: 'decision.delivery.reason.AWAITING_INPUT',
  SUBAGENT_VIEW: 'decision.delivery.reason.SUBAGENT_VIEW',
  REPLAY_PENDING: 'decision.delivery.reason.REPLAY_PENDING',
} satisfies Record<DecisionHoldReason, MessageKey>;

const FAILURE_LABEL = {
  SESSION_GONE: 'decision.delivery.failure.SESSION_GONE',
  PASTE_NOT_ACCEPTED: 'decision.delivery.failure.PASTE_NOT_ACCEPTED',
  INPUT_BUSY: 'decision.delivery.failure.INPUT_BUSY',
} satisfies Record<DecisionDeliveryFailure, MessageKey>;

const ACTION_LABEL = {
  retry: 'decision.delivery.action.retry',
  'choose-session': 'decision.delivery.action.chooseSession',
  'record-only': 'decision.delivery.action.recordOnly',
  'cancel-and-edit': 'decision.delivery.action.cancelAndEdit',
  'copy-text': 'decision.delivery.action.copyText',
} satisfies Record<DecisionDeliveryAction, MessageKey>;

const ACTION_HELP = {
  retry: 'decision.delivery.actionHelp.retry',
  'choose-session': 'decision.delivery.actionHelp.chooseSession',
  'record-only': 'decision.delivery.actionHelp.recordOnly',
  'cancel-and-edit': 'decision.delivery.actionHelp.cancelAndEdit',
  'copy-text': 'decision.delivery.actionHelp.copyText',
} satisfies Record<DecisionDeliveryAction, MessageKey>;

/** FR-DEC-007 AC-20: the action the user selected last, for the next action box. */
const rememberedAction = createDecisionStoredChoice('buildergate.decision.deliveryAction', DECISION_DELIVERY_ACTIONS);

/** FR-DEC-007 AC-28: how long the bar confirms a Copy text. */
export const COPY_NOTICE_MS = 3_000;

const SHOWN_STATES: readonly string[] = ['waiting', 'delivered', 'failed', 'recorded'];

/** The delivery states the bar shows; any other leaves the Decide row in place. */
export function showsDeliveryBar(delivery: DecisionDeliveryView): boolean {
  return SHOWN_STATES.includes(delivery.state);
}

/** The elapsed wait in whole seconds, as minutes and seconds from a minute on. */
function elapsedLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return t('decision.delivery.elapsedSeconds', { seconds: total });
  return t('decision.delivery.elapsedMinutes', { minutes: Math.floor(total / 60), seconds: total % 60 });
}

export interface DecisionDeliveryBannerProps {
  delivery: DecisionDeliveryView;
  /** The wait so far, counted on from the server's elapsed wait. */
  elapsedMs: number | null;
  /** The delivered time in the UI language. */
  deliveredAtLabel: string | null;
  busy: boolean;
  /** What the last call answered, shown here while the bar holds the bottom row. */
  error: string | null;
  /** The delivery types into a session that is gone. */
  targetGone: boolean;
  /** The name of the session the delivery types into; null where that session is gone. */
  targetAlias: string | null;
  /** The sessions Choose another session offers, ranked; null where the delivery does not offer it. */
  targets: DecisionTargetList | null;
  /** The user decided on this screen, so the title takes the focus as the bar appears. */
  focusTitle: boolean;
  /** Runs a submitted action; resolves true once it was done (for Copy text, once the clipboard took the text). */
  onAction: (action: DecisionDeliveryAction, sessionKey?: string) => Promise<boolean>;
  /** Reads the sessions again as the picker opens. */
  onReadTargets: () => void;
  /** Absent where the window cannot reach the terminal tabs; the button is then shown disabled. */
  onGoToTerminal?: () => void;
  /** FR-DEC-019 AC-7: the other results Send all would send, and the opening of its confirm screen with this request first. */
  sendWithOthers?: { count: number; onOpen: () => void };
  /** FR-DEC-020 AC-4: a tab whose request can no longer be decided closes here while this bar holds the bottom row. */
  onClose?: () => void;
}

// @req FR-DEC-006 AC-4 AC-15
// @req FR-DEC-007 AC-3 AC-4 AC-5 AC-6 AC-16 AC-17 AC-18 AC-19 AC-20 AC-21 AC-22 AC-24 AC-25 AC-26 AC-28
export function DecisionDeliveryBanner({
  delivery, elapsedMs, deliveredAtLabel, busy, error, targetGone, targetAlias, targets, focusTitle, onAction, onReadTargets, onGoToTerminal, sendWithOthers, onClose,
}: DecisionDeliveryBannerProps) {
  const [showTyped, setShowTyped] = useState(false);
  /** What the user selected in the box; it stands while the delivery offers it (AC-21). */
  const [userChoice, setUserChoice] = useState<DecisionDeliveryAction | null>(null);
  const [pickedTarget, setPickedTarget] = useState<string | undefined>(undefined);
  /** AC-28: the outcome of the last Copy text, a new object per copy so the timer starts over. */
  const [copyNotice, setCopyNotice] = useState<{ copied: boolean } | null>(null);
  const { state, actions } = delivery;
  /** AC-20: the remembered action, read as the box appears and again when its actions change, so another window's choice leaves an untouched box alone. */
  const actionsKey = actions.join(' ');
  const [remembered, setRemembered] = useState(() => rememberedAction.read());
  const [rememberedFor, setRememberedFor] = useState(actionsKey);
  if (rememberedFor !== actionsKey) {
    setRememberedFor(actionsKey);
    setRemembered(rememberedAction.read());
  }
  const helpId = useId();
  const barRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const focusOnShow = useRef(focusTitle);

  const kept = userChoice !== null && actions.includes(userChoice) ? userChoice : null;
  if (userChoice !== null && kept === null) setUserChoice(null);
  const selected = kept ?? preselectedDeliveryAction(delivery, { targetGone, remembered });
  const pickerList = selected === 'choose-session' ? targets : null;
  const chosenTarget = pickerList === null ? null : pickedOrPreselected(pickerList, pickedTarget);
  const pickerShown = pickerList !== null;

  useEffect(() => {
    if (focusOnShow.current) titleRef.current?.focus();
  }, []);

  useEffect(() => {
    if (pickerShown) onReadTargets();
  }, [pickerShown, onReadTargets]);

  useEffect(() => {
    if (copyNotice === null) return undefined;
    const timer = setTimeout(() => setCopyNotice(null), COPY_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [copyNotice]);

  // AC-26: what the bar covers at the bottom of the scrolling view is kept clear of scrolled-to and focused content.
  useLayoutEffect(() => {
    const bar = barRef.current;
    const scroller = bar?.closest<HTMLElement>('.decision-view');
    if (bar === null || bar === undefined || scroller === null || scroller === undefined) return undefined;
    const apply = () => scroller.style.setProperty('scroll-padding-bottom', `${bar.getBoundingClientRect().height}px`);
    apply();
    const Observer = bar.ownerDocument.defaultView?.ResizeObserver;
    const observer = Observer === undefined ? null : new Observer(apply);
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      scroller.style.removeProperty('scroll-padding-bottom');
    };
  }, [pickerShown]);

  const choose = (action: DecisionDeliveryAction) => {
    setUserChoice(action);
    rememberedAction.write(action);
  };
  const submit = async () => {
    if (selected === 'choose-session') {
      if (chosenTarget === null || !(await onAction('choose-session', chosenTarget))) return;
      // AC-19: typed into the chosen session, the picker collapses and the box selects again by the AC-18 defaults.
      setUserChoice(null);
      setPickedTarget(undefined);
      setRemembered(null);
    } else if (selected === 'copy-text') {
      setCopyNotice({ copied: await onAction('copy-text') });
    } else if (selected !== null) await onAction(selected);
  };

  let title: string;
  if (state === 'waiting') title = t(delivery.reason === null ? 'decision.delivery.typingSoon' : 'decision.delivery.waiting');
  else if (state === 'failed') title = t('decision.delivery.failed');
  else if (state === 'delivered') title = t(delivery.enterNotPressed ? 'decision.delivery.enterLeft' : 'decision.delivery.delivered');
  else title = t('decision.delivery.recorded');
  const reason = state === 'waiting' && delivery.reason !== null ? t(REASON_LABEL[delivery.reason]) : null;
  const failure = state === 'failed' && delivery.failure !== null ? t(FAILURE_LABEL[delivery.failure] ?? 'decision.delivery.failure.PASTE_NOT_ACCEPTED') : null;
  const elapsed = state === 'waiting' && elapsedMs !== null ? elapsedLabel(elapsedMs) : null;

  return (
    <div ref={barRef} className="decision-delivery-bar" data-delivery-state={state}>
      {pickerList !== null && <DecisionTargetPicker list={pickerList} busy={busy} selected={chosenTarget} onSelect={setPickedTarget} />}
      <div className="ui-banner ui-banner-info decision-delivery-banner" data-delivery-state={state}>
        <span className="ui-banner-text">
          <span className="decision-delivery-status" role="status">
            <span ref={titleRef} className="ui-banner-title decision-delivery-title" tabIndex={-1}>{title}</span>
            {state === 'delivered' && delivery.enterNotPressed && (
              <span className="ui-banner-description decision-delivery-detail">{t('decision.delivery.enterLeftHelp')}</span>
            )}
            {reason !== null && <span className="ui-banner-description decision-delivery-detail">{reason}</span>}
            {targetAlias !== null && (
              <span className="ui-banner-description decision-delivery-target">{t('decision.delivery.targetSession', { session: targetAlias })}</span>
            )}
          </span>
          {failure !== null && <span className="ui-banner-description decision-delivery-detail" role="alert">{failure}</span>}
          {elapsed !== null && <span className="ui-banner-description decision-delivery-elapsed" aria-live="off">{elapsed}</span>}
          {state === 'delivered' && delivery.deliveredAt !== null && (
            <time className="ui-banner-description decision-delivery-time" dateTime={delivery.deliveredAt}>{deliveredAtLabel ?? delivery.deliveredAt}</time>
          )}
          {copyNotice !== null && (
            <span className="ui-banner-description decision-delivery-copied" role="status" data-tone={copyNotice.copied ? undefined : 'warning'}>
              {t(copyNotice.copied ? 'decision.delivery.copied' : 'decision.delivery.copyFailed')}
            </span>
          )}
          {error !== null && <span className="decision-error" role="alert">{error}</span>}
        </span>
        <span className="ui-banner-actions">
          {actions.length === 1 && (
            <Button size="sm" data-delivery-action={actions[0]} disabled={busy} onClick={() => { void onAction(actions[0]); }}>
              {t(ACTION_LABEL[actions[0]])}
            </Button>
          )}
          {actions.length > 1 && (
            <>
              <Select
                className="decision-delivery-select"
                aria-label={t('decision.delivery.actionBox')}
                aria-describedby={helpId}
                value={selected ?? ''}
                disabled={busy}
                onChange={(event) => choose(event.target.value as DecisionDeliveryAction)}
              >
                {selected === null && <option value="" disabled>{t('decision.delivery.actionNone')}</option>}
                {actions.map((action) => <option key={action} value={action}>{t(ACTION_LABEL[action])}</option>)}
              </Select>
              <Button
                variant="primary"
                size="sm"
                className="decision-delivery-submit"
                disabled={busy || selected === null || (selected === 'choose-session' && chosenTarget === null)}
                onClick={() => { void submit(); }}
              >
                {t('decision.delivery.submit')}
              </Button>
            </>
          )}
          {(state === 'delivered' || reason !== null) && (
            <Button size="sm" className="decision-go-to-terminal" disabled={onGoToTerminal === undefined} onClick={onGoToTerminal}>
              {t('decision.delivery.goToTerminal')}
            </Button>
          )}
          {state === 'delivered' && (
            <Button size="sm" className="decision-view-typed" aria-expanded={showTyped} onClick={() => setShowTyped((shown) => !shown)}>
              {t('decision.delivery.viewTyped')}
            </Button>
          )}
        </span>
        {actions.length > 1 && (
          <span id={helpId} className="decision-delivery-help">
            {t(selected === null ? 'decision.delivery.actionHelp.none' : ACTION_HELP[selected])}
          </span>
        )}
        {state === 'delivered' && showTyped && <pre className="decision-typed-text">{delivery.text ?? ''}</pre>}
        {(state === 'waiting' || state === 'failed') && sendWithOthers !== undefined && sendWithOthers.count > 0 && (
          <button type="button" className="decision-batch-link" onClick={sendWithOthers.onOpen}>
            {tn('decisionBatch.link.sendWithOthers', sendWithOthers.count)}
          </button>
        )}
        {onClose !== undefined && (
          <Button size="sm" className="decision-close-request" onClick={onClose}>{t('common.close')}</Button>
        )}
      </div>
    </div>
  );
}
