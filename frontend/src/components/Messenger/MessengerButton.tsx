// Mockup ① callout 1: the header's messenger button with its unread badge,
// red when something waits for me, and a yellow mark when a message names me.
// @req FR-MSG-013 FR-MSG-010 FR-MSG-018
import { Icon } from '../common';
import { t, tn } from '../../i18n/i18n.ts';
import { headerBadge, headerMentionMark, messengerPendingCount } from './messengerModel.ts';
import type { MessengerState } from './messengerTypes.ts';

interface MessengerButtonProps {
  state: MessengerState | null;
  active: boolean;
  onClick: () => void;
}

export function MessengerButton({ state, active, onClick }: MessengerButtonProps) {
  // @req FR-MSG-018 AC-15
  const pending = state ? messengerPendingCount(state) : 0;
  const badge = state ? headerBadge(state.unread, pending) : null;
  // @req FR-MSG-013 AC-1
  const mentioned = state !== null && headerMentionMark(state.unread);
  return (
    <button
      type="button"
      className={`icon-button icon-button-md header-action-button header-messenger-button${active ? ' is-active' : ''}`}
      onClick={onClick}
      aria-pressed={active}
      aria-label={t('messenger.title')}
      title={t('messenger.title')}
    >
      <Icon name="chat" size={18} />
      {badge !== null && (
        <span
          className={`ui-badge header-messenger-badge ${badge.tone === 'danger' ? 'header-messenger-badge-danger' : 'ui-badge-accent'}`}
          role="status"
          aria-label={tn('messenger.button.unread', badge.count)}
        >
          {badge.count}
        </span>
      )}
      {mentioned && <span className="header-messenger-mention" role="status" aria-label={t('messenger.button.mention')} />}
    </button>
  );
}
