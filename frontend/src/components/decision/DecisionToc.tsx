// FR-DEC-014: the table of contents of a long request — progress, and one entry per item that moves to its card.
// Each entry says its state with a mark as well as words, so it is not told by colour alone.
import { t, type MessageKey } from '../../i18n/i18n.ts';

export type DecisionTocState = 'done' | 'current' | 'open';

export interface DecisionTocEntry {
  no: number;
  title: string;
  state: DecisionTocState;
  /** FR-DEC-012 AC-8: the item has an answer the user has not read. */
  unread?: boolean;
  /** FR-DEC-012 AC-8: the item has a question waiting for its answer. */
  waiting?: boolean;
}

export interface DecisionTocProps {
  entries: readonly DecisionTocEntry[];
  answered: number;
  onGo: (no: number) => void;
}

const STATE_MARK = { done: '\u2713', current: '\u25cf', open: '\u25cb' } satisfies Record<DecisionTocState, string>;

const STATE_LABEL = {
  done: 'decision.toc.stateDone',
  current: 'decision.toc.stateCurrent',
  open: 'decision.toc.stateOpen',
} satisfies Record<DecisionTocState, MessageKey>;

// @req FR-DEC-014 AC-3
// @req FR-DEC-012 AC-8
export function DecisionToc({ entries, answered, onGo }: DecisionTocProps) {
  const total = entries.length;
  return (
    <nav className="decision-toc" aria-label={t('decision.toc.label')}>
      <p className="decision-toc-progress">{t('decision.summary.progress', { decided: answered, total })}</p>
      <progress
        className="decision-toc-bar"
        role="progressbar"
        value={answered}
        max={total}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={answered}
        aria-label={t('decision.toc.label')}
      />
      <ol className="decision-toc-list">
        {entries.map((entry) => (
          <li key={entry.no}>
            <button
              type="button"
              className="decision-toc-entry"
              data-toc-item={entry.no}
              data-toc-state={entry.state}
              aria-current={entry.state === 'current' ? 'step' : undefined}
              onClick={() => onGo(entry.no)}
            >
              <span className="decision-toc-mark" aria-hidden="true">{STATE_MARK[entry.state]}</span>
              <span className="decision-toc-no">{entry.no}</span>
              {' '}
              <span className="decision-toc-title">{entry.title}</span>
              <span className="ui-visually-hidden">{t(STATE_LABEL[entry.state])}</span>
              {entry.waiting === true && (
                <span className="decision-toc-waiting"><span aria-hidden="true">{'\u25f7'}</span><span className="ui-visually-hidden">{t('decision.explain.waitingMark')}</span></span>
              )}
              {entry.unread === true && (
                <span className="decision-toc-unread"><span aria-hidden="true">{'\u25cf'}</span><span className="ui-visually-hidden">{t('decision.explain.unreadMark')}</span></span>
              )}
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}
