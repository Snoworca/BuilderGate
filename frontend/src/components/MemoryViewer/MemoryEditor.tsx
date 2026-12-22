// Writing a memory: a new one or the whole content of an existing one. What was typed is never lost to a refusal,
// to someone else's change or to a deletion.
// @req FR-MEM-031 AC-1 AC-2 AC-3 AC-4
import { useEffect, useId, useRef, useState } from 'react';
import { Banner, Button, Select } from '../ui';
import { Icon } from '../common/Icon.tsx';
import { t } from '../../i18n/i18n.ts';
import { ScopeChoice } from './ScopeChoice.tsx';
import { MEMORY_CONTENT_MAX, type MemoryItem, type MemoryRefusal, type MemoryScope, type MemoryWorkspace } from './memoryViewerModel.ts';
import { formatCount } from './memoryViewerText.ts';

export interface MemoryDraft {
  /** The memory as it was when the edit began; null for a new one. */
  edited: MemoryItem | null;
  scope: MemoryScope;
  workspaceId: string;
  text: string;
  saving: boolean;
  refusal: MemoryRefusal | null;
}

export interface MemoryEditorProps {
  draft: MemoryDraft;
  workspaces: readonly MemoryWorkspace[];
  /** The edited memory as someone else left it meanwhile. */
  theirs: MemoryItem | null;
  /** The edited memory is gone: the text can only become a new one. */
  gone: boolean;
  onChange: (change: Partial<Pick<MemoryDraft, 'text' | 'scope' | 'workspaceId'>>) => void;
  onSave: () => void;
  onCancel: () => void;
  onGoTo: (item: MemoryItem) => void;
}

const SCOPES: readonly MemoryScope[] = ['workspace', 'global'];

export function MemoryEditor({ draft, workspaces, theirs, gone, onChange, onSave, onCancel, onGoTo }: MemoryEditorProps) {
  const textRef = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const [theirsShown, setTheirsShown] = useState(false);
  useEffect(() => { textRef.current?.focus(); }, []);

  const length = draft.text.trim().length;
  const tooLong = length > MEMORY_CONTENT_MAX;
  const canSave = length > 0 && !tooLong && !draft.saving;
  const conflict = !gone && theirs !== null;
  const { refusal } = draft;
  const existing = refusal?.existing ?? null;

  return (
    <div className="memory-editor">
      {draft.edited === null && (
        <div className="memory-editor-scope">
          <ScopeChoice scopes={SCOPES} value={draft.scope} disabled={draft.saving} onChange={(scope) => onChange({ scope })} />
          {draft.scope === 'workspace' ? (
            <Select value={draft.workspaceId} disabled={draft.saving} aria-label={t('memoryViewer.scope.workspace')} onChange={(event) => onChange({ workspaceId: event.target.value })}>
              {workspaces.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </Select>
          ) : <span className="memory-editor-notice">{t('memoryViewer.globalNotice')}</span>}
        </div>
      )}
      {conflict && (
        <Banner
          tone="warn"
          icon="alert"
          title={t('memoryViewer.conflict.title')}
          actions={<Button size="sm" aria-expanded={theirsShown} onClick={() => setTheirsShown((shown) => !shown)}>{t('memoryViewer.conflict.view')}</Button>}
        />
      )}
      {conflict && theirsShown && <pre className="memory-conflict-content">{theirs.content}</pre>}
      {refusal !== null && !conflict && (
        <div className="ui-inline-alert" role="alert">
          <span className="ui-inline-alert-icon"><Icon name="alert" /></span>
          <span className="ui-inline-alert-text">{refusal.message}</span>
          {existing !== null && <Button size="sm" onClick={() => onGoTo(existing)}>{t('memoryViewer.goToExisting')}</Button>}
        </div>
      )}
      <textarea
        ref={textRef}
        className="memory-editor-text"
        value={draft.text}
        readOnly={draft.saving}
        aria-label={t('memoryViewer.content')}
        aria-describedby={hintId}
        aria-invalid={tooLong ? true : undefined}
        onChange={(event) => onChange({ text: event.target.value })}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            // The question this may open listens on the document and would take the same key as its Cancel.
            event.stopPropagation();
            onCancel();
          }
          // A conflict is overwritten with its own button only.
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && canSave && !conflict) onSave();
        }}
      />
      <div className="memory-editor-foot">
        <span id={hintId} className="memory-editor-hint">{t('memoryViewer.editHint')}</span>
        <span className={`memory-editor-count${tooLong ? ' is-over' : ''}`}>{formatCount(length)} / {formatCount(MEMORY_CONTENT_MAX)}</span>
        <Button size="md" onClick={onCancel}>{t('common.cancel')}</Button>
        {conflict
          ? <Button size="md" variant="danger" disabled={!canSave} onClick={onSave}>{t('memoryViewer.conflict.overwrite')}</Button>
          : <Button size="md" variant="primary" disabled={!canSave} onClick={onSave}>{gone ? t('memoryViewer.saveAsNew') : t('memoryViewer.save')}</Button>}
      </div>
    </div>
  );
}
