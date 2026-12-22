// Beside the list of the sessions tab, or over it on a phone: the editor of the one selected session with its history, the form
// for several, or a closed session to read.
// @req FR-SBOARD-016 AC-1 AC-2 AC-3 AC-5
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { t, tn, type MessageKey } from '../../i18n/i18n.ts';
import { useLastKnown } from '../../hooks/useLastKnown.ts';
import { Icon } from '../common/Icon.tsx';
import { IconButton } from '../common/IconButton';
import { SessionClosedNote } from '../SessionMeta/SessionClosedNote.tsx';
import { saveSessionMeta } from '../SessionMeta/sessionMetaFeed.ts';
import type { SessionMetaChanges } from '../SessionMeta/sessionMetaTypes.ts';
import { SessionMetaForm } from '../SessionMeta/SessionMetaForm.tsx';
import { progressLabel } from '../SessionMeta/sessionProgress.ts';
import { Button } from '../ui';
import { SessionHistory } from './SessionHistory.tsx';
import type { SessionRow } from './sessionRows.ts';

function PaneFrame({ title, phone, hidden, onClose, children }: { title: string; phone: boolean; hidden: boolean; onClose: () => void; children: ReactNode }) {
  const backRef = useRef<HTMLButtonElement>(null);
  // The button that opened the page is under it now.
  useEffect(() => { if (phone && !hidden) backRef.current?.focus(); }, [phone, hidden]);
  return (
    <section className="sessions-pane" aria-label={title} hidden={hidden}>
      <div className="sessions-pane-head">
        {phone && <button ref={backRef} type="button" className="sessions-back" onClick={onClose}><Icon name="chevron-left" size={14} />{t('sessionsTab.back')}</button>}
        <h2 title={title}>{title}</h2>
        {!phone && <IconButton icon="close" label={t('sessionsTab.closePane')} onClick={onClose} />}
      </div>
      {children}
    </section>
  );
}

interface PaneProps {
  phone: boolean;
  hidden: boolean;
  /** Back to the list; asks about unsaved text. */
  onClose: () => void;
}
interface EditorProps extends PaneProps {
  onDirtyChange: (dirty: boolean) => void;
}

/** `live` is missing once the session closed; `chosen` is the row as it was when it was chosen. */
export function SessionEditorPane({ live, chosen, names, onDirtyChange, ...pane }: EditorProps & { live: SessionRow | undefined; chosen: SessionRow; names: ReadonlyMap<string, string> }) {
  const { sessionKey } = chosen;
  const closedMeanwhile = live === undefined;
  // @req FR-SBOARD-016 AC-7: the fields can be gone before the tab is, or without it when the board turned off.
  const meta = useLastKnown(live?.meta) ?? chosen.meta;
  const name = useLastKnown(live?.name) ?? chosen.name;
  return (
    <PaneFrame title={name} {...pane}>
      <SessionMetaForm
        meta={meta}
        locked={closedMeanwhile}
        saveLabel={t('common.save')}
        cancelLabel={t('common.cancel')}
        onSave={(changes) => saveSessionMeta(sessionKey, changes)}
        onCancel={pane.onClose}
        onDirtyChange={onDirtyChange}
        above={closedMeanwhile && <SessionClosedNote />}
        below={<SessionHistory sessionKey={sessionKey} updatedAt={meta?.updatedAt ?? null} names={names} />}
      />
    </PaneFrame>
  );
}

const CLOSED_FIELDS = [
  ['sessionsTab.column.workspace', ({ workspace }) => workspace],
  ['sessionMeta.field.project', ({ meta }) => meta?.project?.name],
  ['sessionMeta.field.duty', ({ meta }) => meta?.duty],
  ['sessionMeta.field.goal', ({ meta }) => meta?.goal],
  ['sessionMeta.field.progress', ({ meta }) => meta?.progress && [progressLabel(meta.progress.state), meta.progress.summary].filter(Boolean).join(' — ')],
  ['sessionMeta.field.userMemo', ({ meta }) => meta?.userMemo],
] as const satisfies ReadonlyArray<readonly [MessageKey, (row: SessionRow) => string | null | undefined]>;

export function ClosedSessionPane({ row, names, ...pane }: PaneProps & { row: SessionRow; names: ReadonlyMap<string, string> }) {
  return (
    <PaneFrame title={row.name} {...pane}>
      <div className="sessions-closed">
        <p className="sessions-note">{t('sessionsTab.closedNote')}</p>
        <dl>
          {CLOSED_FIELDS.map(([label, value]) => (
            <div key={label}><dt>{t(label)}</dt><dd>{value(row) || <span className="sessions-none">{t('sessionMeta.none')}</span>}</dd></div>
          ))}
        </dl>
        <SessionHistory sessionKey={row.sessionKey} updatedAt={row.meta?.updatedAt ?? null} names={names} />
      </div>
    </PaneFrame>
  );
}

interface Failure {
  name: string;
  reason: string;
}

export function BulkEditorPane({ rows, onDeselect, onSaving, onSaved, onDirtyChange, ...pane }: EditorProps & {
  rows: readonly SessionRow[];
  onDeselect: () => void;
  onSaving: (saving: boolean) => void;
  /** The sessions still to be saved. */
  onSaved: (failed: ReadonlySet<string>) => void;
}) {
  const [last, setLast] = useState<{ total: number; failures: Failure[] }>({ total: 0, failures: [] });
  const again = last.failures.length > 0;

  const save = async (changes: SessionMetaChanges) => {
    onSaving(true);
    const answers = await Promise.all(rows.map(async (row) => ({ row, answer: await saveSessionMeta(row.sessionKey, changes) })));
    onSaving(false);
    const failed = answers.flatMap(({ row, answer }) => (answer.ok ? [] : [{ row, reason: answer.refusal.message }]));
    setLast({ total: rows.length, failures: failed.map(({ row, reason }) => ({ name: row.name, reason })) });
    if (failed.length === 0) return { ok: true as const };
    onSaved(new Set(failed.map(({ row }) => row.sessionKey)));
    return { ok: false as const, refusal: null };
  };
  return (
    <PaneFrame title={again ? tn('sessionsTab.bulk.titleAgain', rows.length) : tn('sessionsTab.bulk.title', rows.length)} {...pane}>
      <SessionMetaForm
        meta={null}
        locked={rows.length === 0}
        saveLabel={again ? tn('sessionsTab.bulk.saveAgain', rows.length) : tn('sessionsTab.bulk.save', rows.length)}
        cancelLabel={t('sessionsTab.selectNone')}
        onSave={save}
        onCancel={onDeselect}
        onDirtyChange={onDirtyChange}
        above={again ? (
          <div className="session-meta-warning" role="alert">
            <Icon name="alert" size={14} />
            <div>
              <strong>{t('sessionsTab.bulk.failed', { total: last.total, failed: last.failures.length })}</strong>
              <ul>{last.failures.map(({ name, reason }, index) => <li key={index}>{`${name}: ${reason}`}</li>)}</ul>
              {last.failures.length < last.total && t('sessionsTab.bulk.othersSaved')}
            </div>
          </div>
        ) : <p className="sessions-note">{t('sessionsTab.bulk.note')}</p>}
      />
    </PaneFrame>
  );
}

export function SelectionBar({ count, onDeselect, onOpen }: { count: number; onDeselect: () => void; onOpen: () => void }) {
  return (
    <div className="sessions-selection-bar">
      <span>{tn('sessionsTab.selected', count)}</span>
      <Button size="md" onClick={onDeselect}>{t('sessionsTab.selectNone')}</Button>
      <Button size="md" variant="primary" onClick={onOpen}>{count === 1 ? t('sessionsTab.edit') : t('sessionsTab.bulk.open')}</Button>
    </div>
  );
}
