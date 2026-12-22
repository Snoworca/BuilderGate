// The memory tab: filter and search, the list, the chosen memory or its editor, and what is done to the
// checked ones.
// @req FR-MEM-030 AC-2 AC-4 AC-5 AC-6 AC-7
// @req FR-MEM-031 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6
// @req FR-MEM-033 AC-1 AC-3
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Banner, Button, Select } from '../ui';
import { ConfirmModal } from '../Modal';
import { t, tn } from '../../i18n/i18n.ts';
import { clipboardDepsOf, copyTextToClipboard } from '../../utils/clipboardCopy.ts';
import { downloadBlob } from '../../utils/downloadBlob.ts';
import { useMemorySearchView } from '../MemoryIndex/memorySearchStore.ts';
import { MemoryDetail } from './MemoryDetail.tsx';
import { MemoryEditor, type MemoryDraft } from './MemoryEditor.tsx';
import { MemoryList } from './MemoryList.tsx';
import { ScopeChoice } from './ScopeChoice.tsx';
import {
  deletedWorkspaceIds, exportFile, newestTheirs, readFilter, readPages, REMOVE_IDS_MAX, writeFilter,
  type MemoryFilter, type MemoryItem, type MemoryRefusal, type MemoryUsage,
} from './memoryViewerModel.ts';
import type { MemoryViewerTabProps } from './memoryViewerTabs.tsx';
import { deletedWorkspaceName, formatCount } from './memoryViewerText.ts';
import { useMemoryList, type MemoryChange } from './useMemoryList.ts';

const SEARCH_DELAY_MS = 250;
const FRESH_MS = 2000;
const SCOPES: ReadonlyArray<MemoryFilter['scope']> = ['all', 'global', 'workspace'];
const NONE: ReadonlyMap<number, MemoryItem> = new Map();
/** A scope this full is pointed out. */
const NEARLY_FULL = 0.9;

function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

// @req FR-MEM-030 AC-5
/** The ids added in the last seconds, for the mark on their rows. */
function useFreshIds(): [ReadonlySet<number>, (ids: number[]) => void] {
  const [fresh, setFresh] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => {
    if (fresh.size === 0) return undefined;
    const timer = setTimeout(() => setFresh(new Set()), FRESH_MS);
    return () => clearTimeout(timer);
  }, [fresh]);
  const add = useCallback((ids: number[]) => setFresh((current) => new Set([...current, ...ids])), []);
  return [fresh, add];
}

function UsageMeter({ usage, workspaceId, label }: { usage: MemoryUsage; workspaceId: string | null; label: string }) {
  const used = usage.scopes.find((entry) => entry.workspaceId === workspaceId)?.usedChars ?? 0;
  return (
    <span className={`memory-usage${used > usage.limitChars * NEARLY_FULL ? ' is-nearly-full' : ''}`}>
      {label} {t('memoryViewer.usage', { used: formatCount(used), limit: formatCount(usage.limitChars) })}
    </span>
  );
}

export function MemoryTab({ client, workspaces, activeWorkspaceId, memorySearch, phone, askLeave, onDirtyChange, backRef }: MemoryViewerTabProps) {
  const [filter, setFilter] = useState<MemoryFilter>(() => readFilter(localStorage));
  const [typed, setTyped] = useState('');
  const query = useSettled(typed.trim(), SEARCH_DELAY_MS);
  const [selected, setSelected] = useState<MemoryItem | null>(null);
  const [gone, setGone] = useState(false);
  const [draft, setDraft] = useState<MemoryDraft | null>(null);
  const [checked, setChecked] = useState(NONE);
  const [deleting, setDeleting] = useState<{ items: MemoryItem[]; busy: boolean; refusal: MemoryRefusal | null } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState('');
  const [freshIds, addFresh] = useFreshIds();
  const searchRef = useRef<HTMLInputElement>(null);
  const searchState = useMemorySearchView(memorySearch).received?.status ?? null;
  const workspaceNames = useMemo(() => new Map(workspaces.map(({ id, name }) => [id, name])), [workspaces]);
  const selectedId = selected?.id ?? null;

  const uncheck = useCallback((ids: readonly number[]) => {
    setChecked((current) => new Map([...current].filter(([id]) => !ids.includes(id))));
  }, []);
  const onChange = (change: MemoryChange) => {
    if (change.kind === 'added') addFresh(change.ids);
    if (change.kind !== 'removed') return;
    uncheck(change.ids);
    if (selectedId !== null && change.ids.includes(selectedId)) setGone(true);
  };
  const { page, failure, reload, loadMore } = useMemoryList(client, { ...filter, query }, onChange);

  // The chosen memory follows the list; a memory the list does not hold stays as it was last seen.
  useEffect(() => {
    if (page === null) return;
    setSelected((current) => (current === null
      ? (phone ? null : page.items[0] ?? null)
      : page.items.find(({ id }) => id === current.id) ?? current));
  }, [page, phone]);

  const dirty = draft !== null && draft.text !== (draft.edited?.content ?? '');
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => { if (!phone) searchRef.current?.focus(); }, [phone]);

  const changeFilter = (next: MemoryFilter) => {
    setFilter(next);
    setChecked(NONE);
    writeFilter(localStorage, next);
  };
  const open = (item: MemoryItem | null) => askLeave(() => {
    setDraft(null);
    setGone(false);
    setSelected(item);
  });
  const startNew = () => askLeave(() => setDraft({
    edited: null, scope: 'workspace', workspaceId: activeWorkspaceId ?? workspaces[0]?.id ?? '', text: '', saving: false, refusal: null,
  }));
  const startEdit = () => {
    if (selected) setDraft({ edited: selected, scope: selected.scope, workspaceId: selected.workspaceId ?? '', text: selected.content, saving: false, refusal: null });
  };

  const edited = draft?.edited ?? null;
  const theirs = draft === null || draft.saving || edited === null ? null : newestTheirs(edited, selected, draft.refusal?.current ?? null);

  const save = async () => {
    if (draft === null) return;
    setDraft({ ...draft, saving: true, refusal: null });
    const { text: content, scope } = draft;
    const answer = edited === null || gone
      ? await client.add({ content, scope, ...(scope === 'workspace' ? { workspaceId: draft.workspaceId } : {}) })
      : await client.replace(edited.id, { content, expectedUpdatedAt: (theirs ?? edited).updatedAt });
    if (answer.ok) {
      setDraft(null);
      setGone(false);
      setSelected(answer.value);
      void reload();
      return;
    }
    const { refusal } = answer;
    // The edited memory was deleted: the editor says so itself and offers to keep the text as a new one.
    const deleted = edited !== null && !gone && refusal.code === 'TARGET_NOT_FOUND';
    if (deleted) setGone(true);
    setDraft((current) => current && { ...current, saving: false, refusal: deleted ? null : refusal });
  };

  // @req FR-MEM-033 AC-4
  /** The items as the list shows them now; one it does not hold stays as it was checked. */
  const asShown = (items: Iterable<MemoryItem>) => [...items].map((item) => page?.items.find(({ id }) => id === item.id) ?? item);
  const exportItems = (items: readonly MemoryItem[]) => {
    const file = exportFile(items, workspaceNames, new Date());
    downloadBlob(new Blob([file.text], { type: 'application/json' }), file.fileName);
    setNotice(tn('memoryViewer.exported', items.length));
  };
  const exportShown = async () => {
    if (checked.size > 0) {
      exportItems(asShown(checked.values()));
      return;
    }
    setExporting(true);
    const all = await readPages(client, { ...filter, query: typed.trim() }, Infinity);
    setExporting(false);
    if (all.ok) exportItems(all.value.items);
    else setNotice(all.refusal.message);
  };

  const remove = async () => {
    if (deleting === null) return;
    setDeleting({ ...deleting, busy: true, refusal: null });
    const ids = deleting.items.map(({ id }) => id);
    const answer = await client.remove(ids);
    if (!answer.ok) {
      setDeleting({ ...deleting, busy: false, refusal: answer.refusal });
      return;
    }
    setDeleting(null);
    uncheck(ids);
    if (selectedId !== null && ids.includes(selectedId)) {
      // Text being written for it stays, to be saved as a new one.
      setGone(edited !== null);
      if (edited === null) setSelected(null);
    }
    setNotice(tn('memoryViewer.deleted', answer.value.length));
    void reload();
  };
  const askDelete = (items: MemoryItem[]) => setDeleting({ items, busy: false, refusal: null });

  const toggle = (item: MemoryItem) => setChecked((current) => {
    const next = new Map(current);
    if (!next.delete(item.id)) next.set(item.id, item);
    return next;
  });

  // @req FR-MEM-030 AC-6
  const detailOpen = selected !== null || draft !== null;
  useEffect(() => {
    backRef.current = () => {
      if (!phone || !detailOpen) return false;
      open(null);
      return true;
    };
  });

  if (failure?.code === 'MEMORY_STORE_UNAVAILABLE' || searchState?.state === 'unavailable') {
    return (
      <div className="memory-unavailable" role="alert">
        {t('settings.memory.unavailable', { reason: failure?.reason ?? searchState?.reason ?? t('settings.error.unknownCause') })}
      </div>
    );
  }

  const deletedIds = deletedWorkspaceIds(page?.usage ?? null, workspaces);
  const usageWorkspaceId = filter.workspaceId || activeWorkspaceId;
  return (
    <div
      className={`memory-tab${phone ? ' is-phone' : ''}`}
      onKeyDown={(event) => {
        if (event.key.toLowerCase() !== 'f' || !(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        searchRef.current?.focus();
      }}
    >
      {searchState?.state === 'disabled' && (
        <Banner className="memory-off" tone="info" icon="info" title={t('memoryViewer.off.title')} description={t('memoryViewer.off.description')} />
      )}
      <div className="memory-panes">
        <div className="memory-list-pane" hidden={phone && detailOpen}>
          <div className="memory-toolbar">
            <input
              ref={searchRef}
              type="search"
              className="ui-input memory-search"
              value={typed}
              placeholder={t('memoryViewer.search')}
              aria-label={t('memoryViewer.search')}
              maxLength={200}
              onChange={(event) => { setTyped(event.target.value); setChecked(NONE); }}
              onKeyDown={(event) => { if (event.key === 'Escape') setTyped(''); }}
            />
            <Button size="md" variant="primary" icon="plus" onClick={startNew}>{t('memoryViewer.add')}</Button>
            <ScopeChoice scopes={SCOPES} value={filter.scope} onChange={(scope) => changeFilter({ scope, workspaceId: '' })} />
            {filter.scope === 'workspace' && (
              <Select className="memory-workspace-filter" value={filter.workspaceId} aria-label={t('memoryViewer.scope.workspace')} onChange={(event) => changeFilter({ scope: 'workspace', workspaceId: event.target.value })}>
                <option value="">{t('memoryViewer.workspace.all')}</option>
                {workspaces.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                {deletedIds.map((id) => <option key={id} value={id}>{deletedWorkspaceName(id)}</option>)}
                {filter.workspaceId && !workspaceNames.has(filter.workspaceId) && !deletedIds.includes(filter.workspaceId) && (
                  <option value={filter.workspaceId}>{deletedWorkspaceName(filter.workspaceId)}</option>
                )}
              </Select>
            )}
          </div>
          {checked.size > 0 ? (
            <div className="memory-selection">
              <span>{tn('memoryViewer.selected', checked.size)}</span>
              <Button size="sm" onClick={() => setChecked(new Map((page?.items ?? []).map((item) => [item.id, item])))}>{t('memoryViewer.selectShown')}</Button>
              <Button size="sm" icon="download" onClick={() => { void exportShown(); }}>{t('memoryViewer.export')}</Button>
              <Button size="sm" icon="trash" variant="danger-text" disabled={checked.size > REMOVE_IDS_MAX} title={checked.size > REMOVE_IDS_MAX ? t('memoryViewer.delete.tooMany', { max: REMOVE_IDS_MAX }) : undefined} onClick={() => askDelete([...checked.values()])}>{t('memoryViewer.delete')}</Button>
              <Button size="sm" onClick={() => setChecked(NONE)}>{t('memoryViewer.clearSelection')}</Button>
            </div>
          ) : (
            <div className="memory-list-head">
              <span>{tn('memoryViewer.count', page?.total ?? 0)} · {page?.search ? t('memoryViewer.order.relevance') : t('memoryViewer.order.recent')}</span>
              <Button size="sm" icon="download" disabled={exporting || !page?.total} onClick={() => { void exportShown(); }}>{t('memoryViewer.export')}</Button>
            </div>
          )}
          {page?.search?.mode === 'substring' && <p className="memory-substring" role="status">{t('memoryViewer.substring')}</p>}
          {failure !== null && (
            <div className="ui-inline-alert" role="alert">
              <span className="ui-inline-alert-text">{failure.message}</span>
              <Button size="sm" onClick={() => { void reload(); }}>{t('memoryViewer.retry')}</Button>
            </div>
          )}
          {page !== null && page.items.length === 0 && <p className="memory-empty">{query ? t('memoryViewer.empty.search') : t('memoryViewer.empty.list')}</p>}
          <MemoryList
            items={page?.items ?? []}
            workspaceNames={workspaceNames}
            selectedId={selectedId}
            checked={checked}
            freshIds={freshIds}
            onOpen={open}
            onCheck={toggle}
            onDelete={(item) => askDelete([item])}
            onNearEnd={() => { void loadMore(); }}
          />
        </div>
        <section className="memory-detail" hidden={phone && !detailOpen} aria-label={t('memoryViewer.content')}>
          {phone && <Button size="md" icon="chevron-left" className="memory-back" onClick={() => open(null)}>{t('memoryViewer.backToList')}</Button>}
          {gone && (draft === null || edited !== null) && <p className="memory-gone" role="status">{t('memoryViewer.gone')}</p>}
          {draft !== null && (
            <MemoryEditor
              key={edited?.id ?? 'new'}
              draft={draft}
              workspaces={workspaces}
              theirs={theirs}
              gone={gone && edited !== null}
              onChange={(change) => setDraft((current) => current && { ...current, ...change })}
              onSave={() => { void save(); }}
              onCancel={() => askLeave(() => setDraft(null))}
              onGoTo={open}
            />
          )}
          {draft === null && selected !== null && (
            <MemoryDetail
              item={selected}
              gone={gone}
              workspaceNames={workspaceNames}
              onCopy={(view) => {
                copyTextToClipboard(selected.content, clipboardDepsOf(view)).then(() => setNotice(t('memoryViewer.copied')), () => setNotice(t('memoryViewer.copyFailed')));
              }}
              onEdit={startEdit}
              onDelete={() => askDelete([selected])}
            />
          )}
        </section>
      </div>
      <div className="memory-foot">
        {page !== null && <UsageMeter usage={page.usage} workspaceId={null} label={t('memoryViewer.scope.global')} />}
        {page !== null && usageWorkspaceId && <UsageMeter usage={page.usage} workspaceId={usageWorkspaceId} label={workspaceNames.get(usageWorkspaceId) ?? t('memoryViewer.workspace.deleted')} />}
        <span className="memory-notice" role="status">{notice}</span>
      </div>
      {deleting !== null && (
        <ConfirmModal
          title={tn('memoryViewer.delete.title', deleting.items.length)}
          message={t('memoryViewer.delete.message')}
          confirmLabel={t('memoryViewer.delete.confirm')}
          destructive
          initialFocus="cancel"
          busy={deleting.busy}
          error={deleting.refusal}
          onConfirm={() => { void remove(); }}
          onCancel={() => setDeleting(null)}
        >
          <ul className="memory-delete-list">
            {deleting.items.map((item) => <li key={item.id}>#{item.id} {item.content.split('\n', 1)[0]}</li>)}
          </ul>
          <Button size="sm" icon="download" onClick={() => exportItems(asShown(deleting.items))}>{t('memoryViewer.delete.exportFirst')}</Button>
        </ConfirmModal>
      )}
    </div>
  );
}
