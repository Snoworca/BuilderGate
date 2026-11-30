// FR-MEM-013: the lead crown or the coordinator hierarchy at the left end of a session's bottom bar.
// A status mark, not a control: it cannot be pressed and does not move.
// @req FR-MEM-013 AC-1 AC-2 AC-3 AC-5
import { t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon';
import type { SessionRole } from './roleTypes.ts';
import './SessionRoles.css';

export function SessionRoleIcon({ role }: { role: SessionRole }) {
  const label = role === 'lead' ? t('sessionRole.lead.label') : t('sessionRole.coordinator.label');
  return (
    <span role="img" aria-label={label} title={label} className={`session-role-icon session-role-icon-${role}`}>
      <Icon name={role === 'lead' ? 'crown' : 'hierarchy'} size={14} />
    </span>
  );
}
