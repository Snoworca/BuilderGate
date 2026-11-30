// A failed person's reason and Retry, shared by the join contacts dialog and the members panel (join contacts mockup ③).
// @req FR-MSG-018
import { useState } from 'react';
import { Button } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { errorText } from './messengerFormat.ts';
import { joinContactReason, joinContactRetryable } from './messengerModel.ts';
import type { JoinContactPerson } from './messengerTypes.ts';

export interface JoinContactRetry {
  retry: (node: string) => void;
  running: (node: string) => boolean;
  refusal: (node: string) => string | null;
}

// @req FR-MSG-018 AC-7
/** A person's Retry is off while its request runs, and a refused Retry stays next to that person while it can be retried. */
export function useJoinContactRetry(onRetry: (node: string) => Promise<void>): JoinContactRetry {
  const [running, setRunning] = useState<ReadonlySet<string>>(() => new Set());
  const [refusals, setRefusals] = useState<ReadonlyMap<string, string>>(() => new Map());
  const setRefusal = (node: string, refusal: string | null) => setRefusals((current) => {
    const next = new Map(current);
    if (refusal === null) next.delete(node); else next.set(node, refusal);
    return next;
  });
  const settle = (node: string, refusal: string | null) => {
    setRunning((current) => new Set([...current].filter((entry) => entry !== node)));
    setRefusal(node, refusal);
  };
  const retry = (node: string) => {
    if (running.has(node)) return;
    setRunning((current) => new Set(current).add(node));
    setRefusal(node, null);
    onRetry(node).then(() => settle(node, null), (reason: unknown) => settle(node, errorText(reason)));
  };
  return { retry, running: (node) => running.has(node), refusal: (node) => refusals.get(node) ?? null };
}

export function JoinContactRetryButton({ person, retry, disabled = false }: { person: JoinContactPerson; retry: JoinContactRetry; disabled?: boolean }) {
  if (!joinContactRetryable(person)) return null;
  return (
    <Button size="sm" variant="secondary" disabled={disabled || retry.running(person.node)} onClick={() => retry.retry(person.node)}>
      {t('messenger.joinContacts.retry')}
    </Button>
  );
}

export function JoinContactReasonLine({ person, retry, className }: { person: JoinContactPerson; retry: JoinContactRetry; className: string }) {
  const reason = joinContactReason(person);
  const refusal = joinContactRetryable(person) ? retry.refusal(person.node) : null;
  return (
    <>
      {reason !== null && <div className={className}>{t(reason.key, reason.params)}</div>}
      {refusal !== null && <div className={`${className} msgr-err`} role="alert">{refusal}</div>}
    </>
  );
}
