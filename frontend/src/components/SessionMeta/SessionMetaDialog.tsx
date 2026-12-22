// The session editor in its own window, opened from the menu of a tab or a terminal. A phone shows it full screen.
// @req FR-SBOARD-015 AC-2 AC-5
import { useState } from 'react';
import { useResponsive } from '../../hooks/useResponsive';
import { t } from '../../i18n/i18n.ts';
import { WindowDialog } from '../dialog/WindowDialog';
import { useAskLeave } from '../Modal/useAskLeave.tsx';
import { saveSessionMeta } from './sessionMetaFeed.ts';
import { SessionMetaForm } from './SessionMetaForm.tsx';
import { useSessionMeta } from './sessionMetaStore.ts';

const WIDTH = 440;
const HEIGHT = 560;

export interface SessionMetaDialogProps {
  sessionKey: string;
  name: string;
  onClose: () => void;
}

export function SessionMetaDialog({ sessionKey, name, onClose }: SessionMetaDialogProps) {
  const { sessions } = useSessionMeta();
  const { isMobile, isTouchInput } = useResponsive();
  const [dirty, setDirty] = useState(false);
  const { askLeave, question } = useAskLeave();
  const close = () => askLeave(dirty, onClose);
  const { innerWidth, innerHeight } = window;

  return (
    <WindowDialog
      dialogId="session-meta-editor"
      title={t('sessionMeta.dialog.title', { name })}
      mode="modal"
      defaultRect={{ x: Math.max(0, (innerWidth - WIDTH) / 2), y: 80, width: WIDTH, height: HEIGHT }}
      rect={isMobile ? { x: 0, y: 0, width: innerWidth, height: innerHeight } : undefined}
      minSize={{ width: 320, height: 320 }}
      movable={!isMobile}
      resizable={false}
      persistGeometry={false}
      fitContent
      dirty={dirty}
      onClose={close}
      surfaceClassName={`session-meta-dialog${isTouchInput ? ' is-touch' : ''}`}
    >
      <SessionMetaForm
        meta={sessions.get(sessionKey)}
        saveLabel={t('common.save')}
        cancelLabel={t('common.cancel')}
        onSave={async (changes) => {
          const answer = await saveSessionMeta(sessionKey, changes);
          if (answer.ok) onClose();
          return answer;
        }}
        onCancel={close}
        onDirtyChange={setDirty}
      />
      {question}
    </WindowDialog>
  );
}
