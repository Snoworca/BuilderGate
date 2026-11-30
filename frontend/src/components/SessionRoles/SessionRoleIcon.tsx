// FR-MEM-013, FR-MEM-028: the lead crown or the coordinator hierarchy - at the left end of a session's
// bottom bar (14px) and before a tab's name (12px). A status mark, not a control: it cannot be pressed
// and a press goes to what it sits on.
// @req FR-MEM-013 AC-1 AC-2 AC-3 AC-5
// @req FR-MEM-028 AC-2 AC-3 AC-4 AC-8
import { t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon';
import type { SessionRole } from './roleTypes.ts';
import './SessionRoles.css';

interface Props {
  role: SessionRole;
  /** The bottom bar's 14px unless given. */
  size?: number;
  /** The box's own class; the bottom bar's, with its left margin, unless given. */
  className?: string;
}

export function SessionRoleIcon({ role, size = 14, className = 'session-role-icon' }: Props) {
  const label = role === 'lead' ? t('sessionRole.lead.label') : t('sessionRole.coordinator.label');
  return (
    <span role="img" aria-label={label} title={label} className={`${className} session-role-icon-${role}`}>
      <Icon name={role === 'lead' ? 'crown' : 'hierarchy'} size={size} />
    </span>
  );
}
