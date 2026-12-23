// The "Agent memory" window: a modeless window that can go out into its own browser window, or a full
// screen on a phone, around the tabs of memoryViewerTabs.tsx.
// @req FR-MEM-030 AC-1 AC-6
// @req FR-MEM-031 AC-6
import { useCallback, useState, type ReactNode } from 'react';
import { useHistoryBack } from '../../hooks/useHistoryBack.ts';
import { IconButton } from '../common/IconButton';
import type { DecisionSurface } from '../decision/decisionSurface.ts';
import { WindowDialog } from '../dialog/WindowDialog';
import { useAskLeave, type AskLeave } from '../Modal/useAskLeave.tsx';
import { t } from '../../i18n/i18n.ts';
import { useSessionBoardDisabled } from '../SessionMeta/sessionMetaStore.ts';
import { MEMORY_VIEWER_TABS, SESSIONS_TAB_ID, type MemoryViewerTabProps } from './memoryViewerTabs.tsx';
import { MEMORY_VIEWER_DIALOG_ID } from './memoryViewerWindowId.ts';
import './MemoryViewer.css';

const DEFAULT_RECT = { x: 120, y: 80, width: 940, height: 620 };
const MIN_SIZE = { width: 640, height: 420 };

export interface MemoryViewerWindowProps extends Omit<MemoryViewerTabProps, 'phone' | 'askLeave' | 'onDirtyChange' | 'backRef'> {
  surface: Exclude<DecisionSurface, 'page'>;
  onClose: () => void;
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

type BackRef = MemoryViewerTabProps['backRef'];

interface TabPanelProps extends Omit<MemoryViewerTabProps, 'askLeave' | 'onDirtyChange'> {
  tab: (typeof MEMORY_VIEWER_TABS)[number];
  hidden: boolean;
  dirty: boolean;
  askLeave: AskLeave['askLeave'];
  onDirtyChange: (id: string, dirty: boolean) => void;
}

/** One tab, which knows only of its own unsaved text. */
function TabPanel({ tab: { id, titleKey, Panel }, hidden, dirty, askLeave, onDirtyChange, ...props }: TabPanelProps) {
  const ask = useCallback((leave: () => void) => askLeave(dirty, leave), [askLeave, dirty]);
  const changeDirty = useCallback((next: boolean) => onDirtyChange(id, next), [onDirtyChange, id]);
  return (
    <div className="memory-tabpanel" role="tabpanel" aria-label={t(titleKey)} hidden={hidden}>
      <Panel {...props} askLeave={ask} onDirtyChange={changeDirty} />
    </div>
  );
}

function withMember(ids: ReadonlySet<string>, id: string, member: boolean): ReadonlySet<string> {
  if (ids.has(id) === member) return ids;
  return new Set(member ? [...ids, id] : [...ids].filter((one) => one !== id));
}

export function MemoryViewerWindow({ surface: surfaceNow, onClose, ...tabProps }: MemoryViewerWindowProps) {
  // @req FR-MEM-031 AC-7
  // Another frame would mount the tabs again and lose what is being written.
  const [surface] = useState(surfaceNow);
  const phone = surface === 'mobile';
  const [tab, setTab] = useState(MEMORY_VIEWER_TABS[0].id);
  /** A tab is drawn from its first visit on, so what was typed in it survives a look at another. */
  const [visited, setVisited] = useState<ReadonlySet<string>>(new Set([tab]));
  const [dirtyTabs, setDirtyTabs] = useState<ReadonlySet<string>>(new Set());
  const [backRefs] = useState(() => new Map<string, BackRef>(MEMORY_VIEWER_TABS.map(({ id }) => [id, { current: () => false }])));
  const { askLeave, question } = useAskLeave();
  // @req FR-SBOARD-024 AC-7
  const boardDisabled = useSessionBoardDisabled();
  if (boardDisabled && visited.has(SESSIONS_TAB_ID)) {
    // Nothing can be saved there any more, so what was typed goes with the tab.
    if (tab === SESSIONS_TAB_ID) setTab(MEMORY_VIEWER_TABS[0].id);
    setVisited(withMember(visited, SESSIONS_TAB_ID, false));
    setDirtyTabs(withMember(dirtyTabs, SESSIONS_TAB_ID, false));
  }
  const shownTabs = MEMORY_VIEWER_TABS.filter(({ id }) => !(boardDisabled && id === SESSIONS_TAB_ID));

  const onDirtyChange = useCallback((id: string, dirty: boolean) => setDirtyTabs((ids) => withMember(ids, id, dirty)), []);
  const dirty = dirtyTabs.size > 0;
  const close = () => askLeave(dirty, onClose);
  useHistoryBack(phone, () => { if (!backRefs.get(tab)?.current()) close(); });

  return (
    <MemoryViewerFrame surface={surface} dirty={dirty} onClose={close}>
      <div className="memory-tabs" role="tablist" aria-label={t('memoryViewer.title')}>
        {shownTabs.map(({ id, titleKey }) => (
          <button key={id} type="button" role="tab" aria-selected={id === tab} onClick={() => { setTab(id); setVisited((seen) => withMember(seen, id, true)); }}>{t(titleKey)}</button>
        ))}
      </div>
      {shownTabs.filter(({ id }) => visited.has(id)).map((one) => (
        <TabPanel
          key={one.id}
          {...tabProps}
          tab={one}
          phone={phone}
          hidden={one.id !== tab}
          dirty={dirtyTabs.has(one.id)}
          askLeave={askLeave}
          onDirtyChange={onDirtyChange}
          backRef={backRefs.get(one.id)!}
        />
      ))}
      {question}
    </MemoryViewerFrame>
  );
}
