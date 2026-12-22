// Every session with its project, duty, goal and progress; one is edited beside the list, several at once.
// @req FR-SBOARD-016
import { useEffect, useState } from 'react';
import { t, tn } from '../../i18n/i18n.ts';
import { reloadSessionMeta } from '../SessionMeta/sessionMetaFeed.ts';
import { useSessionMeta } from '../SessionMeta/sessionMetaStore.ts';
import { Icon } from '../common/Icon.tsx';
import { Button, TextInput } from '../ui';
import type { MemoryViewerTabProps } from './memoryViewerTabs.tsx';
import { BulkEditorPane, ClosedSessionPane, SelectionBar, SessionEditorPane } from './SessionPane.tsx';
import { closedRows, matchesSearch, openRows, type SessionRow } from './sessionRows.ts';
import { SessionTable } from './SessionTable.tsx';
import { useClosedSessions } from './useClosedSessions.ts';
import './SessionsTab.css';

interface Selection {
  /** As they were when chosen: a session that closes meanwhile leaves the list, not the editor. */
  rows: readonly SessionRow[];
  /** Kept when a failed save leaves one of several: its form holds what the user filled in. */
  bulk: boolean;
}
const NOTHING: Selection = { rows: [], bulk: false };

const retry = () => { void reloadSessionMeta(); };

// @req FR-SBOARD-016 AC-4
function Unavailable() {
  return (
    <div className="memory-unavailable sessions-off" role="alert">
      <Icon name="alert" />
      <h2>{t('sessionsTab.off.title')}</h2>
      <p>{t('sessionBoard.off')}</p>
      <p>{t('sessionsTab.off.rest')}</p>
      <Button size="md" onClick={retry}>{t('sessionsTab.retry')}</Button>
    </div>
  );
}

export function SessionsTab({ tabs, workspaces, phone, askLeave, onDirtyChange, backRef }: MemoryViewerTabProps) {
  const view = useSessionMeta();
  const [closed, setClosed] = useState(false);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState(NOTHING);
  /** On a phone the editor is a page over the list. */
  const [paged, setPaged] = useState(false);
  // @req FR-SBOARD-016 AC-6
  const [saving, setSaving] = useState(false);
  const closedSessions = useClosedSessions(closed, view);

  const open = openRows(tabs, workspaces, view.sessions);
  const all = closed ? closedRows(closedSessions.sessions ?? [], workspaces) : open;
  const shown = all.filter((row) => matchesSearch(row, query));
  const byKey = new Map(all.map((row) => [row.sessionKey, row]));
  const live = selection.rows.flatMap(({ sessionKey }) => byKey.get(sessionKey) ?? []);
  const selected = new Set(live.map(({ sessionKey }) => sessionKey));
  const names = new Map(open.map(({ sessionKey, name }) => [sessionKey, name]));
  const waiting = closed ? closedSessions.sessions === null : view.kind === 'loading';
  const failure = closed && closedSessions.failure !== null ? closedSessions.failure : view.failed ? t('sessionsTab.readFailed') : null;

  const clear = () => { setSelection(NOTHING); setPaged(false); };
  // @req FR-SBOARD-016 AC-5
  /** From one bulk selection to another the form stays, and its text with it; any other change is asked about. */
  const select = (rows: readonly SessionRow[], page = false) => {
    const bulk = rows.length > 1;
    const apply = () => { setSelection({ rows, bulk }); setPaged(page); };
    if (bulk && selection.bulk) apply();
    else askLeave(apply);
  };
  const toggle = (row: SessionRow) => select(selected.has(row.sessionKey) ? live.filter(({ sessionKey }) => sessionKey !== row.sessionKey) : [...live, row]);
  const toggleAll = () => select(shown.every(({ sessionKey }) => selected.has(sessionKey)) ? [] : [...live, ...shown.filter(({ sessionKey }) => !selected.has(sessionKey))]);
  const deselect = () => { if (!saving) askLeave(clear); };
  /** A form for several keeps its text under the list on a phone; one session is left for good. */
  const leavePage = () => { if (phone && selection.bulk) setPaged(false); else deselect(); };
  useEffect(() => {
    backRef.current = () => {
      if (!paged) return false;
      leavePage();
      return true;
    };
  });

  const pane = { phone, hidden: phone && !paged, onClose: leavePage };
  const [picked] = selection.rows;
  // @req FR-SBOARD-016 AC-7: the editor stays beside it, with what was typed.
  const off = view.kind === 'off';
  return (
    <div className={`sessions-tab${phone ? ' is-phone' : ''}${picked ? ' has-pane' : ''}`}>
      {off && <div className="sessions-list-pane" hidden={phone && paged}><Unavailable /></div>}
      <div className="sessions-list-pane" hidden={off || (phone && paged)}>
        <div className="memory-toolbar">
          <TextInput type="search" className="memory-search" value={query} placeholder={t('sessionsTab.search')} aria-label={t('sessionsTab.search')} onChange={(event) => setQuery(event.target.value)} />
          <div className="memory-scope-choice" role="group" aria-label={t('sessionsTab.which')}>
            {([false, true] as const).map((next) => (
              <button key={String(next)} type="button" aria-pressed={closed === next} disabled={saving} onClick={() => { if (closed !== next) askLeave(() => { clear(); setClosed(next); }); }}>
                {next ? t('sessionsTab.closed') : t('sessionsTab.open')}
              </button>
            ))}
          </div>
        </div>
        {failure !== null && (
          <div className="ui-inline-alert sessions-failed" role="alert">
            <span className="ui-inline-alert-text">{failure}</span>
            <Button size="md" onClick={retry}>{t('sessionsTab.retry')}</Button>
          </div>
        )}
        <div className="memory-list-head sessions-count">
          {live.length > 0 && !closed ? (
            <>
              <span role="status">{tn('sessionsTab.selected', live.length)}</span>
              {!phone && <button type="button" className="sessions-link" disabled={saving} onClick={deselect}>{t('sessionsTab.selectNone')}</button>}
            </>
          ) : <span>{waiting ? '' : tn('sessionsTab.count', shown.length)}</span>}
        </div>
        <div className="sessions-scroll" aria-busy={waiting}>
          {!waiting && shown.length > 0 && <SessionTable rows={shown} closed={closed} phone={phone} selected={selected} locked={saving} onToggle={toggle} onToggleAll={toggleAll} onOpen={(row) => select([row], true)} />}
          {!waiting && shown.length === 0 && (
            <div className="memory-empty sessions-empty">
              {query.trim() === '' ? t('sessionsTab.empty') : <><strong>{t('sessionsTab.noMatch')}</strong><br />{t('sessionsTab.noMatchHint')}</>}
            </div>
          )}
        </div>
        {phone && !closed && live.length > 0 && <SelectionBar count={live.length} onDeselect={deselect} onOpen={() => setPaged(true)} />}
      </div>
      {picked && (selection.bulk ? (
        <BulkEditorPane
          {...pane}
          rows={live}
          onDeselect={deselect}
          onSaving={setSaving}
          onSaved={(failed) => setSelection({ rows: live.filter(({ sessionKey }) => failed.has(sessionKey)), bulk: true })}
          onDirtyChange={onDirtyChange}
        />
      ) : closed ? (
        <ClosedSessionPane key={picked.sessionKey} {...pane} row={live[0] ?? picked} names={names} />
      ) : (
        <SessionEditorPane key={picked.sessionKey} {...pane} live={live[0]} chosen={picked} names={names} onDirtyChange={onDirtyChange} />
      ))}
    </div>
  );
}
