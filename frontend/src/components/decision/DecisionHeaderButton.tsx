// FR-DEC-009 AC-1: the desktop header button of the decision requests. It shows while a request is pending or a
// delivery waits or failed; its badge counts the pending requests and a dot says an answer is unread.
import { Icon } from '../common';
import { t, tn } from '../../i18n/i18n.ts';
import { decisionHeaderState, type DecisionListSource } from './decisionListModel.ts';
import './DecisionWindow.css';

interface Props {
  rows: readonly DecisionListSource[];
  onOpen: () => void;
}

// @req FR-DEC-009 AC-1
export function DecisionHeaderButton({ rows, onOpen }: Props) {
  const state = decisionHeaderState(rows);
  if (!state.visible) return null;
  return (
    <button
      type="button"
      className="icon-button icon-button-md header-action-button decision-header-button"
      onClick={onOpen}
      aria-label={t('header.tools.decisions')}
      title={t('header.tools.decisions')}
    >
      <Icon name="check-circle" size={18} />
      {state.pending > 0 && (
        <span className="ui-badge ui-badge-accent decision-header-badge" role="status" aria-label={tn('header.decisions.pendingCount', state.pending)}>
          {state.pending}
        </span>
      )}
      {state.unread && <span className="decision-header-dot" role="img" aria-label={t('decision.headerButton.unread')} />}
    </button>
  );
}
