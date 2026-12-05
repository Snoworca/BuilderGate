// FR-DEC-018: the panel that takes a result which came back from an exported decision file. It checks the text with the
// server, shows what the server read, and fills the form only when the user says so; it never decides.
// SEC-DEC-003 AC-14: the pasted text, the staged answers and the name written in the file are untrusted input and are
// drawn as text nodes only, never through the markdown renderer.
import { useState, type ChangeEvent } from 'react';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { apiErrorLine } from '../../services/apiErrorMessages.ts';
import { Icon } from '../common/Icon.tsx';
import { Button } from '../ui';
import { DECISION_RESULT_TOO_LARGE, isResultFileTooLarge, isResultTooLarge, stagedDiffItemNos } from './decisionExportModel.ts';
import {
  DECISION_IMPORT_BY_USER,
  type DecisionCallResult,
  type DecisionChoice,
  type DecisionClient,
  type DecisionDocument,
  type DecisionImportCheck,
  type DecisionRecord,
  type DecisionStagedImport,
} from './decisionModel.ts';

const CHECK_LABEL = {
  request: 'decision.import.check.request',
  document: 'decision.import.check.document',
  pending: 'decision.import.check.pending',
  answers: 'decision.import.check.answers',
} as const satisfies Record<string, MessageKey>;

/** The text of a chosen or dropped file. */
export function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

interface ImportProblem {
  code: string;
  message: string;
  /** The request that replaced this one, when that is why the result was refused. */
  replacedBy: string | null;
}

export interface DecisionImportPanelProps {
  id: string;
  client: DecisionClient;
  doc: DecisionDocument;
  choices: readonly DecisionChoice[];
  /** The result the server keeps for this request and the user has not filled in yet. */
  staged: DecisionStagedImport | null;
  /** The text a dropped file brought. */
  initialText: string;
  /** Why the dropped file was not taken: the panel opens showing the line of this code. */
  initialProblemCode?: string | null;
  /** Opened from the waiting banner: the preview shows at once. */
  startInPreview: boolean;
  formatTime: (iso: string) => string;
  /** The server took a result: the window reads the request again. */
  onImported: () => void;
  /** A refusal that carries the current state of the request. */
  onState: (decision: DecisionRecord) => void;
  onOpenReplacement: (id: string) => void;
  /** Fill with this: the window fills its form from the answer. */
  onFill: () => Promise<DecisionCallResult>;
  onClose: () => void;
}

// @req FR-DEC-018 AC-1 AC-2 AC-3 AC-5 AC-6 AC-7
// @req SEC-DEC-003 AC-14
export function DecisionImportPanel({ id, client, doc, choices, staged, initialText, initialProblemCode = null, startInPreview, formatTime, onImported, onState, onOpenReplacement, onFill, onClose }: DecisionImportPanelProps) {
  const [text, setText] = useState(initialText);
  const [preview, setPreview] = useState(startInPreview);
  const [checks, setChecks] = useState<DecisionImportCheck[] | null>(null);
  const [problem, setProblem] = useState<ImportProblem | null>(initialProblemCode === null ? null : { code: initialProblemCode, message: '', replacedBy: null });
  const [busy, setBusy] = useState(false);

  const refuse = (code: string, message: string, decision?: DecisionRecord) => {
    setProblem({ code, message, replacedBy: decision?.status === 'superseded' ? decision.replacedBy ?? null : null });
    if (decision) onState(decision);
  };

  const check = async () => {
    if (isResultTooLarge(text)) {
      refuse(DECISION_RESULT_TOO_LARGE, '');
      return;
    }
    setBusy(true);
    const result = await client.importResult(id, text).catch((error: unknown) => ({ ok: false as const, code: '', message: error instanceof Error ? error.message : String(error) }));
    setBusy(false);
    if (!result.ok) {
      refuse(result.code, result.message, 'decision' in result ? result.decision : undefined);
      return;
    }
    setProblem(null);
    setChecks(result.checks);
    setPreview(true);
    onImported();
  };

  const takeFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    // @req FR-DEC-018 AC-2: a file above the limit is refused by its size and is not read.
    if (isResultFileTooLarge(file)) {
      refuse(DECISION_RESULT_TOO_LARGE, '');
      return;
    }
    readFileText(file).then((read) => { setText(read); setProblem(null); }, () => undefined);
  };

  const fill = async () => {
    setBusy(true);
    const result = await onFill().catch((error: unknown) => ({ ok: false as const, code: '', message: error instanceof Error ? error.message : String(error) }));
    setBusy(false);
    if (result.ok) onClose();
    else refuse(result.code, result.message);
  };

  const shown = preview ? staged : null;
  const differing = shown === null ? [] : stagedDiffItemNos(doc, choices, shown.answers);
  const byUser = shown?.stagedBy === DECISION_IMPORT_BY_USER;

  return (
    <section className="decision-import-panel" aria-label={t('decision.import.title')}>
      <div className="decision-import-title">{t('decision.import.title')}</div>
      {shown === null && (
        <>
          <p className="decision-import-hint">{t('decision.import.hint')}</p>
          <textarea
            className="decision-import-text"
            aria-label={t('decision.import.textLabel')}
            rows={6}
            value={text}
            onChange={(event) => { setText(event.currentTarget.value); setProblem(null); }}
          />
          <input className="decision-import-file" type="file" accept=".txt,text/plain" aria-label={t('decision.import.file')} onChange={takeFile} />
        </>
      )}
      {checks !== null && (
        <ul className="decision-import-checks" role="status">
          {checks.map((entry) => (
            <li key={entry.check} data-import-check={entry.ok ? 'ok' : 'failed'}>
              <Icon name={entry.ok ? 'check' : 'alert'} />
              {entry.check in CHECK_LABEL ? t(CHECK_LABEL[entry.check as keyof typeof CHECK_LABEL]) : entry.check}
              {entry.answered !== undefined && entry.total !== undefined ? ' ' + entry.answered + ' / ' + entry.total : ''}
            </li>
          ))}
        </ul>
      )}
      {shown !== null && (
        <div className="decision-import-preview">
          <p className="decision-import-decider">
            {t('decision.import.decidedBy', { name: shown.decidedBy })} <span className="decision-import-unverified">({t('decision.import.nameNotVerified')})</span>
          </p>
          <p className="decision-import-when">
            {t('decision.import.decidedAt')} <time className="decision-import-time" dateTime={shown.decidedAt}>{formatTime(shown.decidedAt)}</time>
          </p>
          <pre className="decision-import-preview-text">{shown.previewText}</pre>
          {differing.length > 0 && (
            <p className="decision-import-diff">
              {t('decision.import.differs')}
              {differing.map((no) => <span key={no} className="decision-import-diff-item" data-import-diff-item={no}>{t('decision.import.diffItem', { no })}</span>)}
            </p>
          )}
          {byUser
            ? <p className="decision-import-origin">{t('decision.import.stagedByYou')}</p>
            : <p className="decision-import-origin decision-import-origin-agent"><Icon name="alert" />{t('decision.import.stagedByAgent', { alias: shown.stagedByAlias ?? shown.stagedBy })}</p>}
        </div>
      )}
      {problem !== null && <p className="decision-import-problem" role="status">{apiErrorLine(problem.code, problem.message) || t('decision.import.failed')}</p>}
      {problem?.replacedBy != null && (
        <Button size="md" className="decision-import-replaced" onClick={() => onOpenReplacement(problem.replacedBy!)}>{t('decision.replaced.open', { id: problem.replacedBy })}</Button>
      )}
      <div className="decision-import-actions">
        <Button size="md" className="decision-import-cancel" onClick={onClose}>{t('common.cancel')}</Button>
        {shown === null
          ? <Button variant="primary" size="md" className="decision-import-check" aria-busy={busy} disabled={busy || text.trim() === ''} onClick={() => { void check(); }}>{t('decision.import.check')}</Button>
          : <Button variant="primary" size="md" className="decision-import-fill" aria-busy={busy} disabled={busy} onClick={() => { void fill(); }}>{t('decision.import.fill')}</Button>}
      </div>
    </section>
  );
}
