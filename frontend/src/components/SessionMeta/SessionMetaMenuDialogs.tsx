// What the entries of useSessionMetaMenu open: the session editor, and the reason a progress was not saved.
// @req FR-SBOARD-015 AC-1 AC-2
import { useEffect } from 'react';
import { t } from '../../i18n/i18n.ts';
import { MessageBox } from '../dialog/MessageBox';
import { SessionMetaDialog } from './SessionMetaDialog.tsx';
import { useSessionBoardDisabled } from './sessionMetaStore.ts';
import type { SessionMetaMenu } from './useSessionMetaMenu.ts';

export function SessionMetaMenuDialogs({ menu, tabs }: { menu: SessionMetaMenu; tabs: ReadonlyArray<{ sessionKey?: string }> }) {
  const { editing, closeEditor } = menu;
  const disabled = useSessionBoardDisabled();
  // @req FR-SBOARD-024 AC-7
  useEffect(() => {
    if (disabled) closeEditor();
  }, [disabled, closeEditor]);
  return (
    <>
      {editing !== null && <SessionMetaDialog key={editing.sessionKey} {...editing} closed={!tabs.some(({ sessionKey }) => sessionKey === editing.sessionKey)} onClose={closeEditor} />}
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
