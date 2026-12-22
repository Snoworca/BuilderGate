// Deletes every agent memory after a question. It acts at once: it is no part of the settings draft or Save.
// @req FR-MEM-034 AC-1 AC-2 AC-3 AC-6
import { useCallback, useEffect, useRef, useState } from 'react';
import { useServerFeed } from '../../hooks/useServerFeed.ts';
import { t, tn } from '../../i18n/i18n.ts';
import { downloadMemories } from '../MemoryViewer/downloadMemories.ts';
import {
  EVERY_SCOPE, MEMORY_CHANGED_EVENT, readAll,
  type MemoryRefusal, type MemoryViewerClient, type MemoryWorkspace,
} from '../MemoryViewer/memoryViewerModel.ts';
import { ConfirmModal } from '../Modal';
import { Button } from '../ui';

type Client = Pick<MemoryViewerClient, 'browse' | 'removeAll'>;
const EVERY_MEMORY = { ...EVERY_SCOPE, query: '' };

const RECOUNT_WAIT_MS = 1000;
const RECOUNT_TRIES = 3;

/** How many memories are stored: null until that is known, and while the store cannot be used. */
function useMemoryCount(client: Client): [number | null, () => Promise<void>] {
  const [count, setCount] = useState<number | null>(null);
  const requestRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const recount = useCallback(async function read(triesLeft = RECOUNT_TRIES): Promise<void> {
    clearTimeout(timerRef.current);
    const request = ++requestRef.current;
    const answer = await client.browse(EVERY_MEMORY);
    if (request !== requestRef.current) return;
    if (answer.ok) setCount(answer.value.usage.scopes.reduce((sum, { items }) => sum + items, 0));
    else if (answer.refusal.code === 'MEMORY_STORE_UNAVAILABLE') setCount(null);
    else if (triesLeft > 0) timerRef.current = setTimeout(() => { void read(triesLeft - 1); }, RECOUNT_WAIT_MS);
  }, [client]);
  // An answer still on its way after this is dropped, so it starts no new wait.
  useEffect(() => () => {
    requestRef.current += 1;
    clearTimeout(timerRef.current);
  }, []);
  useServerFeed<true>({ read: () => Promise.resolve(true), event: MEMORY_CHANGED_EVENT, parse: () => true, onValue: () => { void recount(); } });
  return [count, recount];
}

export function DeleteAllMemories({ client, workspaces }: { client: Client; workspaces: readonly MemoryWorkspace[] }) {
  const [count, recount] = useMemoryCount(client);
  const [asking, setAsking] = useState<{ busy: boolean; refusal: MemoryRefusal | null } | null>(null);
  const [deletedCount, setDeletedCount] = useState<number | null>(null);

  // Nothing is left to delete, or that is no longer known: the question has no answer to give.
  if (asking !== null && !asking.busy && !count) setAsking(null);

  const ask = () => {
    setDeletedCount(null);
    setAsking({ busy: false, refusal: null });
  };
  // The question is busy while the export reads, so nothing is deleted before the file is complete.
  const exportFirst = async () => {
    if (asking?.busy) return;
    setAsking({ busy: true, refusal: null });
    const all = await readAll(client, EVERY_MEMORY);
    if (all.ok) downloadMemories(all.value, new Map(workspaces.map(({ id, name }) => [id, name])));
    setAsking({ busy: false, refusal: all.ok ? null : all.refusal });
  };
  const deleteAll = async () => {
    setAsking({ busy: true, refusal: null });
    const answer = await client.removeAll();
    if (!answer.ok) {
      setAsking({ busy: false, refusal: answer.refusal });
      return;
    }
    setAsking(null);
    setDeletedCount(answer.value);
    void recount();
  };

  return (
    <>
      <Button size="md" variant="danger-text" icon="trash" disabled={!count} onClick={ask}>{t('settings.memory.deleteAll')}</Button>
      <span className="settings-memory-deleted" role="status">{deletedCount !== null && tn('settings.memory.deleteAll.done', deletedCount)}</span>
      {asking !== null && (
        <ConfirmModal
          title={t('settings.memory.deleteAll.title')}
          message={tn('settings.memory.deleteAll.message', count ?? 0)}
          confirmLabel={t('settings.memory.deleteAll.confirm')}
          destructive
          initialFocus="cancel"
          busy={asking.busy}
          error={asking.refusal}
          onConfirm={() => { void deleteAll(); }}
          onCancel={() => setAsking(null)}
        >
          <Button size="sm" icon="download" onClick={() => { void exportFirst(); }}>{t('settings.memory.deleteAll.exportFirst')}</Button>
        </ConfirmModal>
      )}
    </>
  );
}
