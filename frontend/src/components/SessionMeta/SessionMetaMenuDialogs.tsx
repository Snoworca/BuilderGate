// What the entries of useSessionMetaMenu open: the session editor, and the reason a progress was not saved.
// @req FR-SBOARD-015 AC-1 AC-2
import { t } from '../../i18n/i18n.ts';
import { MessageBox } from '../dialog/MessageBox';
import { SessionMetaDialog } from './SessionMetaDialog.tsx';
import type { SessionMetaMenu } from './useSessionMetaMenu.ts';

export function SessionMetaMenuDialogs({ menu }: { menu: SessionMetaMenu }) {
  return (
    <>
      {menu.editing !== null && <SessionMetaDialog key={menu.editing.sessionKey} {...menu.editing} onClose={menu.closeEditor} />}
      {menu.refusal !== null && (
        <MessageBox
          dialogId="session-progress-refused"
          title={t('sessionMeta.progress.failed')}
          message={menu.refusal}
          okLabel={t('common.confirm')}
          onOk={menu.dismissRefusal}
          onCancel={menu.dismissRefusal}
        />
      )}
    </>
  );
}
