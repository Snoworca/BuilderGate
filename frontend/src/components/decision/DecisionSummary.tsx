// FR-DEC-003: the summary at the end of the decision window, with Decide. Decide is never
// disabled: on an unanswered item it moves there instead (AC-8).
import { t } from '../../i18n/i18n.ts';
import { Button } from '../ui';

export interface DecisionSummaryProps {
  answered: number;
  total: number;
  readOnly: boolean;
  busy: boolean;
  error: string | null;
  onDecide: () => void;
}

// @req FR-DEC-003 AC-2 AC-8
export function DecisionSummary({ answered, total, readOnly, busy, error, onDecide }: DecisionSummaryProps) {
  return (
    <footer className="decision-summary">
      <span className="decision-progress">{t('decision.summary.progress', { decided: answered, total })}</span>
      {error !== null && <span className="decision-error" role="alert">{error}</span>}
      {!readOnly && (
        <Button variant="primary" size="md" className="decision-decide" aria-busy={busy} onClick={onDecide}>
          {t('decision.summary.decide')}
        </Button>
      )}
    </footer>
  );
}
