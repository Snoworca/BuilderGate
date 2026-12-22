// The fields with what is being typed into them, their reasons for a refusal and the buttons below.
// @req FR-SBOARD-015 AC-2 AC-5
import { useEffect, useState, type ReactNode } from 'react';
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

function lengthErrors(edits: SessionMetaEdits): Errors {
  return Object.fromEntries(TEXT_FIELDS.flatMap((field) => {
    const count = textLength(field, edits[field] ?? '');
    return count > TEXT_LIMITS[field] ? [[field, t('sessionMeta.tooLong', { max: TEXT_LIMITS[field], count })]] : [];
  }));
}

export function SessionMetaForm({ meta, saveLabel, cancelLabel, locked = false, onSave, onCancel, onDirtyChange, above, below }: SessionMetaFormProps) {
  const { projects } = useSessionMeta();
  const [edits, setEdits] = useState<SessionMetaEdits>({});
  const [phase, setPhase] = useState<'editing' | 'saving' | 'saved'>('editing');
  const [refusal, setRefusal] = useState<SessionMetaRefusal | null>(null);

  const changes = changesOf(edits, meta === null ? null : valuesOf(meta));
  const dirty = Object.keys(changes).length > 0;
  const tooLong = lengthErrors(edits);
  const canSave = dirty && !locked && phase !== 'saving' && Object.keys(tooLong).length === 0;
  const refusedField = refusal?.field && FORM_FIELDS.includes(refusal.field) ? refusal.field : null;
  const errors: Errors = refusal !== null && refusedField !== null ? { [refusedField]: refusal.message, ...tooLong } : tooLong;

  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const edit = (next: SessionMetaEdits) => {
    setEdits((current) => ({ ...current, ...next }));
    setPhase('editing');
    setRefusal((current) => (current?.field && current.field in next ? null : current));
  };
  const save = async () => {
    setPhase('saving');
    setRefusal(null);
    const answer = await onSave(changes);
    if (answer.ok) setEdits({});
    else setRefusal(answer.refusal);
    setPhase(answer.ok ? 'saved' : 'editing');
  };

  return (
    <div
      className="session-meta-form"
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && canSave) void save();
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
        <Button size="md" variant="primary" disabled={!canSave} onClick={() => { void save(); }}>{saveLabel}</Button>
      </div>
    </div>
  );
}
