// The "Agent memory" window: a modeless window that can go out into its own browser window, or a full
// screen on a phone, around the tabs of memoryViewerTabs.tsx.
// @req FR-MEM-030 AC-1 AC-6
// @req FR-MEM-031 AC-6
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from '../common/IconButton';
import type { DecisionSurface } from '../decision/decisionSurface.ts';
import { WindowDialog } from '../dialog/WindowDialog';
import { ConfirmModal } from '../Modal';
import { createHistoryBackClose, windowHistoryEnv } from '../Todo/todoPanelBack.ts';
import { t } from '../../i18n/i18n.ts';
import { MEMORY_VIEWER_TABS, type MemoryViewerTabProps } from './memoryViewerTabs.tsx';
import { MEMORY_VIEWER_DIALOG_ID } from './memoryViewerWindowId.ts';
import './MemoryViewer.css';

const DEFAULT_RECT = { x: 120, y: 80, width: 940, height: 620 };
const MIN_SIZE = { width: 640, height: 420 };
const historyBack = createHistoryBackClose(windowHistoryEnv);

export interface MemoryViewerWindowProps extends Omit<MemoryViewerTabProps, 'phone' | 'askLeave' | 'onDirtyChange' | 'backRef'> {
  surface: Exclude<DecisionSurface, 'page'>;
  onClose: () => void;
}

/** The browser's back gesture runs `onBack` instead of leaving the app, as often as it is made. */
function useHistoryBack(active: boolean, onBack: () => void): void {
  const backRef = useRef(onBack);
  useEffect(() => { backRef.current = onBack; });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    return historyBack.attach(() => {
      setRound((count) => count + 1);
      backRef.current();
    });
  }, [active, round]);
}

function MemoryViewerFrame({ surface, dirty, onClose, children }: { surface: MemoryViewerWindowProps['surface']; dirty: boolean; onClose: () => void; children: ReactNode }) {
  const title = t('memoryViewer.title');
  if (surface === 'window') {
    return (
      <WindowDialog
        dialogId={MEMORY_VIEWER_DIALOG_ID}
        title={title}
        mode="modeless"
        defaultRect={DEFAULT_RECT}
        minSize={MIN_SIZE}
        onClose={onClose}
        showCloseButton
        dirty={dirty}
        popout={{ id: MEMORY_VIEWER_DIALOG_ID, titleKey: 'memoryViewer.title' }}
      >
        <div className="memory-viewer" data-memory-surface="window">{children}</div>
      </WindowDialog>
    );
  }
  return (
    <section className="memory-viewer memory-viewer--mobile" data-memory-surface="mobile" role="dialog" aria-modal="false" aria-label={title}>
      <div className="memory-viewer-bar">
        <span className="memory-viewer-title">{title}</span>
        <IconButton icon="close" label={t('common.close')} onClick={onClose} />
      </div>
      {children}
    </section>
  );
}

export function MemoryViewerWindow({ surface: surfaceNow, onClose, ...tabProps }: MemoryViewerWindowProps) {
  // @req FR-MEM-031 AC-7
  // Another frame would mount the tabs again and lose what is being written.
  const [surface] = useState(surfaceNow);
  const phone = surface === 'mobile';
  const [tab, setTab] = useState(MEMORY_VIEWER_TABS[0].id);
  /** A tab is drawn from its first visit on, so what was typed in it survives a look at another. */
  const [visited, setVisited] = useState<ReadonlySet<string>>(new Set([tab]));
  const [dirty, setDirty] = useState(false);
  const [leaving, setLeaving] = useState<{ leave: () => void } | null>(null);
  const memoryBackRef = useRef<() => boolean>(() => false);

  const askLeave = useCallback((leave: () => void) => {
    if (dirty) setLeaving({ leave });
    else leave();
  }, [dirty]);
  const close = () => askLeave(onClose);
  useHistoryBack(phone, () => { if (tab !== MEMORY_VIEWER_TABS[0].id || !memoryBackRef.current()) close(); });

  return (
    <MemoryViewerFrame surface={surface} dirty={dirty} onClose={close}>
      <div className="memory-tabs" role="tablist" aria-label={t('memoryViewer.title')}>
        {MEMORY_VIEWER_TABS.map(({ id, titleKey }) => (
          <button key={id} type="button" role="tab" aria-selected={id === tab} onClick={() => { setTab(id); setVisited((seen) => new Set([...seen, id])); }}>{t(titleKey)}</button>
        ))}
      </div>
      {MEMORY_VIEWER_TABS.filter(({ id }) => visited.has(id)).map(({ id, titleKey, Panel }) => (
        <div key={id} className="memory-tabpanel" role="tabpanel" aria-label={t(titleKey)} hidden={id !== tab}>
          <Panel {...tabProps} phone={phone} askLeave={askLeave} onDirtyChange={setDirty} backRef={memoryBackRef} />
        </div>
      ))}
      {leaving !== null && (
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
      )}
    </MemoryViewerFrame>
  );
}
