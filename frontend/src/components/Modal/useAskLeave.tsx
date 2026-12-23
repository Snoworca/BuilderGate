// Unsaved text is asked about before it is dropped.
// @req FR-MEM-031 AC-6
// @req FR-SBOARD-015 AC-5
import { useCallback, useState, type ReactNode } from 'react';
import { t } from '../../i18n/i18n.ts';
import { ConfirmModal } from './ConfirmModal';

export interface AskLeave {
  /** Runs `leave` at once, or after the user agreed to drop unsaved text. */
  askLeave: (dirty: boolean, leave: () => void) => void;
  /** To draw inside the window that holds the text. */
  question: ReactNode;
}

export function useAskLeave(): AskLeave {
  const [leaving, setLeaving] = useState<{ leave: () => void } | null>(null);
  const askLeave = useCallback((dirty: boolean, leave: () => void) => {
    if (dirty) setLeaving({ leave });
    else leave();
  }, []);
  const question = leaving !== null && (
    <ConfirmModal
      title={t('memoryViewer.discard.title')}
      message={t('memoryViewer.discard.message')}
      confirmLabel={t('memoryViewer.discard.confirm')}
      cancelLabel={t('memoryViewer.discard.keep')}
      destructive
      initialFocus="cancel"
      onConfirm={() => { setLeaving(null); leaving.leave(); }}
      onCancel={() => setLeaving(null)}
    />
  );
  return { askLeave, question };
}
