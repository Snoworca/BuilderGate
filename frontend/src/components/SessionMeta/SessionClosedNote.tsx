import { t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';

/** Above the locked form of a session that closed while it was being edited. */
export function SessionClosedNote() {
  return <p className="session-meta-warning" role="alert"><Icon name="alert" size={14} />{t('sessionsTab.closedMeanwhile')}</p>;
}
