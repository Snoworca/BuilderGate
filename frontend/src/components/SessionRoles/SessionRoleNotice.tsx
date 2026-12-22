// FR-MEM-025 AC-18: a short notice over the bottom bar when the lead was taken first or could not be
// changed, and the sentence a screen reader hears after every choice. One live region stands from the
// start and is reused, so a reader hears each new sentence; the visible notice is not a second one.
// A change that worked shows nothing else, the icon is the confirmation. docs/design/session-roles-menu.html ②
// @req FR-MEM-025 AC-18
import { t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon';
import { roleAnnouncementKey, roleNoticeLines } from './roleModel.ts';
import type { RoleNoticeLines } from './roleModel.ts';
import type { RoleAnnouncement, SessionRoles } from './useSessionRoles.ts';
import './SessionRoles.css';

interface Props {
  notice: SessionRoles['notice'];
  announcement: RoleAnnouncement | null;
}

function sentenceOf(lines: RoleNoticeLines): string {
  return lines.detail === null ? t(lines.title) : `${t(lines.title)} ${t(lines.detail.key, lines.detail.params)}`;
}

/** The last child of the workspace screen: the notice stands on its bottom edge. */
export function SessionRoleNotice({ notice, announcement }: Props) {
  const lines = notice === null ? null : roleNoticeLines(notice.notice);
  // The newer of the two is what was said last.
  const spoken = lines !== null && notice !== null && (announcement === null || notice.id > announcement.id)
    ? { id: notice.id, text: sentenceOf(lines) }
    : announcement && { id: announcement.id, text: t(roleAnnouncementKey(announcement.action), { name: announcement.name }) };
  return (
    <div className="session-role-notice-anchor">
      <span className="session-role-live" role="status">
        {spoken && <span key={spoken.id}>{spoken.text}</span>}
      </span>
      {notice && lines && (
        <div key={notice.id} className="session-role-notice" aria-hidden="true">
          <Icon name={notice.notice.kind === 'failed' ? 'alert' : 'info'} size={16} />
          <span className="session-role-notice-text">
            <strong>{t(lines.title)}</strong>
            {lines.detail && <span className="session-role-notice-detail">{t(lines.detail.key, lines.detail.params)}</span>}
          </span>
        </div>
      )}
    </div>
  );
}
