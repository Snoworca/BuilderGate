// The fields with what is being typed into them, their reasons for a refusal and the buttons below.
// @req FR-SBOARD-015 AC-2 AC-5
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { Button } from '../ui';
import { changesOf, TEXT_LIMITS, textLength, valuesOf, type SessionMetaEdits, type SessionMetaTextField, type SessionMetaValues } from './sessionMetaEdits.ts';
import { SessionMetaFields } from './SessionMetaFields.tsx';
import type { SessionMeta, SessionMetaChanges, SessionMetaRefusal } from './sessionMetaTypes.ts';
import { useSessionMeta } from './sessionMetaStore.ts';
import './SessionMetaForm.css';

export interface SessionMetaFormProps {
  /** null: the form is for several sessions. */
  meta: SessionMeta | undefined | null;
  saveLabel: string;
  cancelLabel: string;
  /** The session is gone: what was typed stays to be read, but there is nothing to save it to. */
  locked?: boolean;
  /** A refusal of null keeps the text too; the host shows the reasons itself. */
  onSave: (changes: SessionMetaChanges) => Promise<{ ok: true } | { ok: false; refusal: SessionMetaRefusal | null }>;
  onCancel: () => void;
  onDirtyChange: (dirty: boolean) => void;
  above?: ReactNode;
  below?: ReactNode;
}

const TEXT_FIELDS = Object.keys(TEXT_LIMITS) as SessionMetaTextField[];
const FORM_FIELDS: readonly string[] = [...TEXT_FIELDS, 'progress'];

type Errors = Partial<Record<keyof SessionMetaValues, string>>;

const isEmpty = (record: object) => Object.keys(record).length === 0;

function lengthErrors(edits: SessionMetaEdits): Errors {
  return Object.fromEntries(TEXT_FIELDS.flatMap((field) => {
    const count = textLength(field, edits[field] ?? '');
    return count > TEXT_LIMITS[field] ? [[field, t('sessionMeta.tooLong', { max: TEXT_LIMITS[field], count })]] : [];
  }));
}

export function SessionMetaForm({ meta, saveLabel, cancelLabel, locked = false, onSave, onCancel, onDirtyChange, above, below }: SessionMetaFormProps) {
  const { projects } = useSessionMeta();
  const [edits, setEdits] = useState<SessionMetaEdits>({});
  /** Also what the key press being handled just edited: Ctrl+Enter in the project list chooses and saves in one. */
  const latestRef = useRef(edits);
  const [phase, setPhase] = useState<'editing' | 'saving' | 'saved'>('editing');
  const [refusal, setRefusal] = useState<SessionMetaRefusal | null>(null);

  const changesFor = (current: SessionMetaEdits) => changesOf(current, meta === null ? null : valuesOf(meta));
  const sendable = (current: SessionMetaEdits) => !locked && phase !== 'saving' && !isEmpty(changesFor(current)) && isEmpty(lengthErrors(current));
  const dirty = !isEmpty(changesFor(edits));
  const tooLong = lengthErrors(edits);
  const refusedField = refusal?.field && FORM_FIELDS.includes(refusal.field) ? refusal.field : null;
  const errors: Errors = refusal !== null && refusedField !== null ? { [refusedField]: refusal.message, ...tooLong } : tooLong;

  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const replaceEdits = (next: SessionMetaEdits) => {
    latestRef.current = next;
    setEdits(next);
  };
  const edit = (next: SessionMetaEdits) => {
    replaceEdits({ ...latestRef.current, ...next });
    setPhase('editing');
    setRefusal((current) => (current?.field && current.field in next ? null : current));
  };
  // @req FR-SBOARD-015 AC-6
  const save = async () => {
    if (!sendable(latestRef.current)) return;
    setPhase('saving');
    setRefusal(null);
    const answer = await onSave(changesFor(latestRef.current));
    if (answer.ok) replaceEdits({});
    else setRefusal(answer.refusal);
    setPhase(answer.ok ? 'saved' : 'editing');
  };

  return (
    <div
      className="session-meta-form"
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) void save();
      }}
    >
      <div className="session-meta-form-body">
        {above}
        {refusal !== null && refusedField === null && (
          <div className="ui-inline-alert" role="alert">
            <span className="ui-inline-alert-icon"><Icon name="alert" /></span>
            <span className="ui-inline-alert-text">{refusal.message}</span>
          </div>
        )}
        <SessionMetaFields meta={meta} edits={edits} errors={errors} projects={projects} readOnly={phase === 'saving'} onEdit={edit} />
        {below}
      </div>
      <div className="session-meta-form-foot">
        <span className="session-meta-saved" role="status">{phase === 'saved' ? t('sessionMeta.saved') : ''}</span>
        <Button size="md" onClick={onCancel}>{cancelLabel}</Button>
        <Button size="md" variant="primary" disabled={!sendable(edits)} onClick={() => { void save(); }}>{saveLabel}</Button>
      </div>
    </div>
  );
}
