// The fields of a session: one form for the editor window, the editor of the sessions tab and the one for several sessions.
// @req FR-SBOARD-015 AC-2 AC-3 AC-4 AC-5
// @req FR-SBOARD-016 AC-2 AC-3
import { useId, useState, type ReactNode } from 'react';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { TextInput } from '../ui';
import { ProjectCombobox } from './ProjectCombobox.tsx';
import { TEXT_LIMITS, textLength, valuesOf, type SessionMetaEdits, type SessionMetaTextField, type SessionMetaValues } from './sessionMetaEdits.ts';
import { PROGRESS_STATES, progressLabel, reportedAgo } from './sessionProgress.ts';
import type { ProgressState, Project, SessionMeta, SessionMetaSource } from './sessionMetaTypes.ts';

export interface SessionMetaFieldsProps {
  /** null: the form is for several sessions, so it shows no present values and no memo. */
  meta: SessionMeta | undefined | null;
  edits: SessionMetaEdits;
  errors: Partial<Record<keyof SessionMetaValues, string>>;
  projects: readonly Project[];
  readOnly: boolean;
  onEdit: (edit: SessionMetaEdits) => void;
}

const SOURCE_LABEL = {
  user: 'sessionMeta.source.user',
  supervisor: 'sessionMeta.source.supervisor',
  self: 'sessionMeta.source.self',
  system: 'sessionMeta.source.system',
} as const satisfies Record<SessionMetaSource, MessageKey>;

function FieldFrame({ label, htmlFor, aside, below, belowId, error, children }: {
  label: string; htmlFor?: string; aside?: string; below?: ReactNode; belowId?: string; error: string | undefined; children: ReactNode;
}) {
  return (
    <div className="session-meta-field">
      <div className="session-meta-field-head">
        {htmlFor === undefined ? <span className="ui-field-label">{label}</span> : <label className="ui-field-label" htmlFor={htmlFor}>{label}</label>}
        {aside && <span className="session-meta-aside">{aside}</span>}
      </div>
      {children}
      <div id={belowId} className="session-meta-below">
        {error !== undefined && <span className="ui-field-error" role="alert"><Icon name="alert" size={14} />{error}</span>}
        {below}
      </div>
    </div>
  );
}

function ProgressChoice({ value, bulk, readOnly, onChange }: { value: ProgressState | null | undefined; bulk: boolean; readOnly: boolean; onChange: (state: ProgressState | null | undefined) => void }) {
  const name = useId();
  const pill = (state: ProgressState | null | undefined, label: string) => (
    <label key={String(state)} className="session-meta-pill">
      <input type="radio" name={name} checked={value === state} disabled={readOnly} onChange={() => onChange(state)} />
      <span>{label}</span>
    </label>
  );
  return (
    <div role="radiogroup" aria-label={t('sessionMeta.field.progress')} className="session-meta-pills">
      {bulk && pill(undefined, t('sessionMeta.unchanged'))}
      {PROGRESS_STATES.map((state) => pill(state, progressLabel(state)))}
      {pill(null, bulk ? t('sessionMeta.progress.clear') : t('sessionMeta.none'))}
    </div>
  );
}

export function SessionMetaFields({ meta, edits, errors, projects, readOnly, onEdit }: SessionMetaFieldsProps) {
  const id = useId();
  const [now] = useState(() => Date.now());
  const bulk = meta === null;
  const present = valuesOf(meta ?? undefined);
  const text = (field: SessionMetaTextField, placeholder: MessageKey) => ({
    id: `${id}-${field}`,
    value: edits[field] ?? present[field],
    placeholder: t(bulk ? 'sessionMeta.unchanged' : placeholder),
    readOnly,
    'aria-describedby': `${id}-${field}-below`,
    'aria-invalid': errors[field] !== undefined || undefined,
  });
  const frame = (field: SessionMetaTextField) => ({ htmlFor: `${id}-${field}`, belowId: `${id}-${field}-below`, error: errors[field] });
  const length = (field: SessionMetaTextField) => (bulk ? undefined : `${textLength(field, edits[field] ?? present[field])} / ${TEXT_LIMITS[field]}`);
  const projectText = text('project', 'sessionMeta.placeholder.project');
  const projectSource = edits.project === undefined && present.project !== '' ? meta?.sources.project : null;
  const report = edits.progress === undefined ? meta?.progress : null;

  return (
    <div className="session-meta-fields">
      <FieldFrame {...frame('project')} label={t('sessionMeta.field.project')} aside={projectSource ? t(SOURCE_LABEL[projectSource]) : undefined}>
        <ProjectCombobox
          id={projectText.id}
          value={projectText.value}
          projects={projects}
          placeholder={projectText.placeholder}
          readOnly={readOnly}
          invalid={errors.project !== undefined}
          describedBy={projectText['aria-describedby']}
          onChange={(project) => onEdit({ project })}
        />
      </FieldFrame>
      <FieldFrame {...frame('duty')} label={t('sessionMeta.field.duty')} aside={length('duty')}>
        <TextInput {...text('duty', 'sessionMeta.placeholder.duty')} autoComplete="off" onChange={(event) => onEdit({ duty: event.target.value })} />
      </FieldFrame>
      <FieldFrame {...frame('goal')} label={t('sessionMeta.field.goal')} aside={length('goal')}>
        <textarea {...text('goal', 'sessionMeta.placeholder.goal')} className="ui-input session-meta-text" rows={2} onChange={(event) => onEdit({ goal: event.target.value })} />
      </FieldFrame>
      <FieldFrame label={t('sessionMeta.field.progress')} aside={report ? t('sessionMeta.reported', { ago: reportedAgo(report.reportedAt, now) }) : undefined} error={errors.progress}>
        <ProgressChoice
          value={'progress' in edits || bulk ? edits.progress : present.progress}
          bulk={bulk}
          readOnly={readOnly}
          onChange={(progress) => onEdit({ progress })}
        />
      </FieldFrame>
      {!bulk && (
        <FieldFrame
          {...frame('userMemo')}
          label={t('sessionMeta.field.userMemo')}
          aside={length('userMemo')}
          below={<span className="session-meta-notice"><Icon name="lock" size={14} />{t('sessionMeta.memoNotice')}</span>}
        >
          <textarea {...text('userMemo', 'sessionMeta.placeholder.userMemo')} className="ui-input session-meta-text" rows={2} onChange={(event) => onEdit({ userMemo: event.target.value })} />
        </FieldFrame>
      )}
    </div>
  );
}
