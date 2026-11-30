import { useState } from 'react';
import { Icon } from '../common';
import { ConfirmModal } from '../Modal';
import { buildMobileDrawerMenuGroups, type DrawerMenuInput } from './mobileDrawerMenuModel.ts';
import './Workspace.css';
import { t } from '../../i18n/i18n.ts';

interface Props extends Omit<DrawerMenuInput, 'onRequestLogout'> {
  onLogout?: () => void;
}

// @req FR-UIDS-023 AC-1: the phone drawer's tools and session/app groups, below the workspace list.
export function MobileDrawerMenu({ onLogout, ...input }: Props) {
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const groups = buildMobileDrawerMenuGroups({
    ...input,
    onRequestLogout: onLogout ? () => setLogoutConfirmOpen(true) : undefined,
  });

  return (
    <nav className="mobile-drawer-menu">
      {groups.map(group => (
        <section key={group.id} className="mobile-drawer-menu-group" aria-label={group.label}>
          <div className="mobile-drawer-menu-group-label" aria-hidden="true">{group.label}</div>
          {group.entries.map(entry => (
            <button
              key={entry.id}
              type="button"
              className={`mobile-drawer-menu-item${entry.destructive ? ' is-destructive' : ''}`}
              data-entry={entry.id}
              disabled={entry.disabled}
              title={entry.disabled && entry.id === 'sessionSave' ? t('sessionSave.button.noSessions') : undefined}
              onClick={entry.onSelect}
            >
              <Icon name={entry.icon} size={18} className="mobile-drawer-menu-icon" />
              <span className="mobile-drawer-menu-label">{entry.label}</span>
              {entry.badge && <span className="ui-badge ui-badge-accent mobile-drawer-menu-badge">{entry.badge}</span>}
            </button>
          ))}
        </section>
      ))}
      {logoutConfirmOpen && (
        // @req FR-UIDS-023 AC-4: the same confirmation as the desktop power button.
        <ConfirmModal
          title={t('header.logoutConfirm.title')}
          message={t('header.logoutConfirm.message')}
          confirmLabel={t('header.logout')}
          initialFocus="cancel"
          onConfirm={() => {
            setLogoutConfirmOpen(false);
            onLogout?.();
          }}
          onCancel={() => setLogoutConfirmOpen(false)}
        />
      )}
    </nav>
  );
}
