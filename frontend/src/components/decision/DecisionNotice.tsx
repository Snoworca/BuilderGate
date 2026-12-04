// FR-DEC-009 AC-7: the in-app notice of a new decision request, naming the session and the title, with Open and Later.
import { Button } from '../ui';
import { t } from '../../i18n/i18n.ts';
import type { DecisionNoticeContent } from './decisionAutoOpen.ts';
import './DecisionWindow.css';

interface Props {
  notice: DecisionNoticeContent | null;
  onOpen: (id: string) => void;
  onLater: () => void;
}

// @req FR-DEC-009 AC-7
export function DecisionNotice({ notice, onOpen, onLater }: Props) {
  if (notice === null) return null;
  return (
    <div key={notice.id} className="decision-notice" role="status">
      <span className="decision-notice-text">{t('decision.notice.text', { session: notice.session, title: notice.title })}</span>
      <span className="decision-notice-actions">
        <Button variant="primary" size="sm" className="decision-notice-open" onClick={() => onOpen(notice.id)}>{t('decision.notice.open')}</Button>
        <Button variant="secondary" size="sm" className="decision-notice-later" onClick={onLater}>{t('decision.notice.later')}</Button>
      </span>
    </div>
  );
}
