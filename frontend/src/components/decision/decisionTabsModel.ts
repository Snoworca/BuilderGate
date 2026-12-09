// FR-DEC-020: values of the tab strip of the decision window.
import { t } from '../../i18n/i18n.ts';
import type { DecisionListSource } from './decisionListModel.ts';

// @req FR-DEC-020 AC-3
/** The tab the focus moves to for a key on the tab at index, wrapping; null for a key that moves nothing. */
export function decisionTabKeyTarget(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowRight') return (index + 1) % count;
  if (key === 'ArrowLeft') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

export interface DecisionTabLabel {
  title: string;
  requester: string;
}

// @req FR-DEC-020 AC-1
/** What a tab shows: the request title and its requester, from the feed; the window title until the feed has the row. */
export function decisionTabLabel(id: string, rows: readonly DecisionListSource[]): DecisionTabLabel {
  const row = rows.find((candidate) => candidate.id === id);
  const title = typeof row?.title === 'string' && row.title !== '' ? row.title : t('decision.window.titleWithId', { id });
  return { title, requester: row?.requesterAlias ?? '' };
}
