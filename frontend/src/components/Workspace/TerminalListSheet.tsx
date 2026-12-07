// FR-UIDS-024 AC-3 AC-4: the phone's list of every terminal in the workspace, as a bottom sheet.
// The title and search stay put while the list scrolls; tapping a row switches to that tab.
// @req FR-UIDS-024 AC-3 AC-4

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { WorkspaceTabRuntime } from '../../types/workspace';
import { TAB_COLORS } from '../../types/workspace';
import { t } from '../../i18n/i18n.ts';
import type { MessageKey } from '../../i18n/i18n.ts';
import { IconButton } from '../common';
import { filterTerminalList, mobileTabLabel, terminalListStatus } from './terminalListModel.ts';
import { useMobileTabLabelMode } from './mobileTabLabelStore.ts';
import type { TerminalListStatus } from './terminalListModel.ts';
import './TerminalListSheet.css';

const STATUS_KEYS = {
  awaiting: 'workspace.terminalList.status.awaiting',
  running: 'workspace.terminalList.status.running',
  idle: 'workspace.terminalList.status.idle',
  disconnected: 'workspace.terminalList.status.disconnected',
} satisfies Record<TerminalListStatus, MessageKey>;

interface Props {
  tabs: WorkspaceTabRuntime[];
  activeTabId: string | null;
  onSelect: (tabId: string) => void;
  onClose: () => void;
  /** FR-UIDS-029 AC-4: opens a row's tab menu (rename, move, close) from its "more" button. */
  onOpenMenu?: (tabId: string, anchor: { x: number; y: number }) => void;
}

export function TerminalListSheet({ tabs, activeTabId, onSelect, onClose, onOpenMenu }: Props) {
  const [query, setQuery] = useState('');
  // @req FR-UIDS-024 AC-6
  const tabLabelMode = useMobileTabLabelMode();
  const sheetRef = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => filterTerminalList(tabs, query), [tabs, query]);

  useEffect(() => {
    sheetRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className="terminal-list-sheet-backdrop" onClick={onClose}>
      <div
        ref={sheetRef}
        className="terminal-list-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="terminal-list-sheet-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="terminal-list-sheet-header">
          <h2 id="terminal-list-sheet-title" className="terminal-list-sheet-title">{t('workspace.terminalList.title')}</h2>
          <IconButton icon="close" label={t('common.close')} className="terminal-list-sheet-close" onClick={onClose} />
        </div>
        <input
          type="search"
          className="terminal-list-sheet-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label={t('workspace.terminalList.search')}
          placeholder={t('workspace.terminalList.searchPlaceholder')}
          autoComplete="off"
          spellCheck={false}
        />
        <ul className="terminal-list-sheet-items">
          {shown.length === 0 && (
            <li className="terminal-list-sheet-empty" role="status">{t('workspace.terminalList.empty')}</li>
          )}
          {shown.map(tab => {
            const status = terminalListStatus(tab);
            const isActive = tab.id === activeTabId;
            return (
              <li key={tab.id} className="terminal-list-sheet-row">
                <button
                  type="button"
                  className={`terminal-list-sheet-item${isActive ? ' is-active' : ''}`}
                  aria-current={isActive ? 'true' : undefined}
                  title={tab.name}
                  style={{ '--tab-color': TAB_COLORS[tab.colorIndex] || TAB_COLORS[0] } as React.CSSProperties}
                  onClick={() => { onSelect(tab.id); onClose(); }}
                >
                  <span className="terminal-list-sheet-item-main">
                    <span className="terminal-list-sheet-item-name">{mobileTabLabel(tab, tabLabelMode)}</span>
                    <span className="terminal-list-sheet-item-folder">{tab.cwd || t('workspace.terminalList.noFolder')}</span>
                  </span>
                  <span className={`terminal-list-sheet-status is-${status}`}>{t(STATUS_KEYS[status])}</span>
                </button>
                {/* @req FR-UIDS-029 AC-4 */}
                {onOpenMenu && (
                  <IconButton
                    icon="more"
                    label={t('workspace.terminalList.moreActions', { name: mobileTabLabel(tab, tabLabelMode) })}
                    className="terminal-list-sheet-more"
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      onOpenMenu(tab.id, { x: rect.left, y: rect.bottom });
                    }}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>,
    document.body,
  );
}
