// FR-DEC-007: the delivery of a decided request as a banner: waiting with its reason, the elapsed wait and the
// actions offered; delivered with the time, Go to terminal and View typed text; failed with its reason and actions.
import { useState } from 'react';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { Button } from '../ui';
import type { DecisionDeliveryAction, DecisionDeliveryFailure, DecisionDeliveryView, DecisionHoldReason } from './decisionModel.ts';

/** Why a delivery or an explanation question is held, as catalog keys: the one reason-to-key table (FR-DEC-012 AC-14). */
export const REASON_LABEL = {
  AGENT_NOT_FOREGROUND: 'decision.delivery.reason.AGENT_NOT_FOREGROUND',
  BRACKETED_PASTE_OFF: 'decision.delivery.reason.BRACKETED_PASTE_OFF',
  AWAITING_INPUT: 'decision.delivery.reason.AWAITING_INPUT',
  REPLAY_PENDING: 'decision.delivery.reason.REPLAY_PENDING',
  SESSION_BUSY: 'decision.delivery.reason.SESSION_BUSY',
  EXPLANATION_UNANSWERED: 'decision.delivery.reason.EXPLANATION_UNANSWERED',
} satisfies Record<DecisionHoldReason, MessageKey>;

const FAILURE_LABEL = {
  SESSION_GONE: 'decision.delivery.failure.SESSION_GONE',
  PASTE_NOT_ACCEPTED: 'decision.delivery.failure.PASTE_NOT_ACCEPTED',
  INPUT_BUSY: 'decision.delivery.failure.INPUT_BUSY',
} satisfies Record<DecisionDeliveryFailure, MessageKey>;

const ACTION_LABEL = {
  'insert-now': 'decision.delivery.action.insertNow',
  retry: 'decision.delivery.action.retry',
  'choose-session': 'decision.delivery.action.chooseSession',
  'record-only': 'decision.delivery.action.recordOnly',
  'cancel-and-edit': 'decision.delivery.action.cancelAndEdit',
  'copy-text': 'decision.delivery.action.copyText',
} satisfies Record<DecisionDeliveryAction, MessageKey>;

/** Insert now is emphasised once a held delivery has waited this long (FR-DEC-006 AC-4). */
const INSERT_NOW_EMPHASIS_MS = 60_000;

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
  onAction: (action: DecisionDeliveryAction) => void;
  /** Absent where the window cannot reach the terminal tabs; the button is then shown disabled. */
  onGoToTerminal?: () => void;
}

// @req FR-DEC-007 AC-3 AC-6
export function DecisionDeliveryBanner({ delivery, elapsedMs, deliveredAtLabel, busy, onAction, onGoToTerminal }: DecisionDeliveryBannerProps) {
  const [showTyped, setShowTyped] = useState(false);
  const { state } = delivery;
  if (state !== 'waiting' && state !== 'delivered' && state !== 'failed' && state !== 'recorded') return null;

  let title: string;
  let detail: string | null = null;
  if (state === 'waiting') {
    title = t(delivery.reason === null ? 'decision.delivery.typingSoon' : 'decision.delivery.waiting');
    detail = [delivery.reason === null ? null : t(REASON_LABEL[delivery.reason]), elapsedMs === null ? null : elapsedLabel(elapsedMs)]
      .filter((part) => part !== null).join(' · ');
  } else if (state === 'failed') {
    title = t('decision.delivery.failed');
    detail = delivery.failure === null ? null : t(FAILURE_LABEL[delivery.failure] ?? 'decision.delivery.failure.PASTE_NOT_ACCEPTED');
  } else if (state === 'delivered') {
    title = t('decision.delivery.delivered');
  } else {
    title = t('decision.delivery.recorded');
  }
  const emphasised = delivery.insertNowEmphasised || (elapsedMs !== null && elapsedMs >= INSERT_NOW_EMPHASIS_MS);

  return (
    <div className="ui-banner ui-banner-info decision-delivery-banner" role="status" data-delivery-state={state}>
      <span className="ui-banner-text">
        <span className="ui-banner-title">{title}</span>
        {detail !== null && detail !== '' && <span className="ui-banner-description decision-delivery-detail">{detail}</span>}
        {state === 'delivered' && delivery.deliveredAt !== null && (
          <time className="ui-banner-description decision-delivery-time" dateTime={delivery.deliveredAt}>{deliveredAtLabel ?? delivery.deliveredAt}</time>
        )}
      </span>
      <span className="ui-banner-actions">
        {delivery.actions.map((action) => (
          <Button
            key={action}
            size="sm"
            variant={action === 'insert-now' && emphasised ? 'primary' : 'secondary'}
            data-delivery-action={action}
            data-emphasised={action === 'insert-now' ? String(emphasised) : undefined}
            disabled={busy}
            onClick={() => onAction(action)}
          >
            {t(ACTION_LABEL[action])}
          </Button>
        ))}
        {state === 'delivered' && (
          <>
            <Button size="sm" className="decision-go-to-terminal" disabled={onGoToTerminal === undefined} onClick={onGoToTerminal}>
              {t('decision.delivery.goToTerminal')}
            </Button>
            <Button size="sm" className="decision-view-typed" aria-expanded={showTyped} onClick={() => setShowTyped((shown) => !shown)}>
              {t('decision.delivery.viewTyped')}
            </Button>
          </>
        )}
      </span>
      {state === 'delivered' && showTyped && <pre className="decision-typed-text">{delivery.text ?? ''}</pre>}
    </div>
  );
}
