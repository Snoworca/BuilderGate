// The session editor in its own window, opened from the menu of a tab or a terminal. A phone shows it full screen.
// @req FR-SBOARD-015 AC-2 AC-5
import { useEffect, useRef, useState } from 'react';
import { useHistoryBack } from '../../hooks/useHistoryBack.ts';
import { useLastKnown } from '../../hooks/useLastKnown.ts';
import { useResponsive } from '../../hooks/useResponsive';
import { t } from '../../i18n/i18n.ts';
import { centeredX } from '../dialog/dialogGeometry';
import { WindowDialog } from '../dialog/WindowDialog';
import { useAskLeave } from '../Modal/useAskLeave.tsx';
import { SessionClosedNote } from './SessionClosedNote.tsx';
import { saveSessionMeta } from './sessionMetaFeed.ts';
import { SessionMetaForm } from './SessionMetaForm.tsx';
import { useSessionMeta } from './sessionMetaStore.ts';

const WIDTH = 440;
const HEIGHT = 560;

export interface SessionMetaDialogProps {
  sessionKey: string;
  name: string;
  /** Its tab is gone. */
  closed: boolean;
  onClose: () => void;
}

export function SessionMetaDialog({ sessionKey, name, closed, onClose }: SessionMetaDialogProps) {
  // @req FR-SBOARD-015 AC-8
  const meta = useLastKnown(useSessionMeta().sessions.get(sessionKey));
  const { isMobile, isTouchInput } = useResponsive();
  const [dirty, setDirty] = useState(false);
  const { askLeave, question } = useAskLeave();
  const close = () => askLeave(dirty, onClose);
  // @req FR-SBOARD-015 AC-9
  useHistoryBack(isMobile, close);
  // @req FR-SBOARD-015 AC-7: onClose closes whichever editor is open, so a late answer must not call it.
  const openRef = useRef(false);
  useEffect(() => {
    openRef.current = true;
    return () => { openRef.current = false; };
  }, []);
  const { innerWidth, innerHeight } = window;

  return (
    <WindowDialog
      dialogId="session-meta-editor"
      title={t('sessionMeta.dialog.title', { name })}
      mode="modal"
      defaultRect={{ x: centeredX(WIDTH), y: 80, width: WIDTH, height: HEIGHT }}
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
        meta={meta}
        locked={closed}
        above={closed && <SessionClosedNote />}
        saveLabel={t('common.save')}
        cancelLabel={t('common.cancel')}
        onSave={async (changes) => {
          const answer = await saveSessionMeta(sessionKey, changes);
          if (answer.ok && openRef.current) onClose();
          return answer;
        }}
        onCancel={close}
        onDirtyChange={setDirty}
      />
      {question}
    </WindowDialog>
  );
}
