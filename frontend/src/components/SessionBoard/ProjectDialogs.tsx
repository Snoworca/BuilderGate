// FR-SBOARD-018: rename a project, and merge one into another after showing how many sessions move.
// @req FR-SBOARD-018 AC-5
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { t, tn } from '../../i18n/i18n.ts';
import { sessionMetaApi } from '../../services/api.ts';
import { centeredX, useEscape, WindowDialog } from '../dialog';
import { reloadProjects, reloadSessionMeta } from '../SessionMeta/sessionMetaFeed.ts';
import { sessionMetaStore, useSessionMeta } from '../SessionMeta/sessionMetaStore.ts';
import { Button, DialogBody, DialogFooter, Field, Select, TextInput } from '../ui/index.ts';

export interface ProjectRef {
  id: number;
  name: string;
}

const DIALOG_WIDTH = 440;
const NAME_MAX = 80;
/** The server compares names this way (sessionMetaStore.ts). */
const nameKey = (name: string) => name.trim().normalize('NFC').toLocaleLowerCase('en');

function ProjectDialog({ dialogId, title, busy, onClose, onSubmit, children }: {
  dialogId: string;
  title: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSubmit();
  };
  const close = busy ? () => undefined : onClose;
  // @req FR-SBOARD-018 AC-7
  const keyboardCapture = useEscape(close);
  return (
    <WindowDialog
      fitContent
      dialogId={dialogId}
      title={title}
      mode="modal"
      defaultRect={{ x: centeredX(DIALOG_WIDTH), y: 140, width: DIALOG_WIDTH, height: 280 }}
      minSize={{ width: 320, height: 200 }}
      onClose={close}
      keyboardCapture={keyboardCapture}
      resizable={false}
      persistGeometry={false}
      surfaceClassName="session-board-dialog"
    >
      <form onSubmit={submit}>{children}</form>
    </WindowDialog>
  );
}

export function RenameProjectDialog({ project, onClose, onMergeInto }: { project: ProjectRef; onClose: () => void; onMergeInto: (into: ProjectRef) => void }) {
  const [name, setName] = useState(project.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReactNode>(null);

  const mergeInstead = async () => {
    await reloadProjects();
    const taken = sessionMetaStore.get().projects.find((one) => one.id !== project.id && nameKey(one.name) === nameKey(name));
    if (taken) onMergeInto(taken);
  };
  const rename = async () => {
    if (name.trim() === '' || busy) return;
    setBusy(true);
    const answer = await sessionMetaApi.renameProject(project.id, name.trim());
    if (answer.ok) {
      await reloadSessionMeta();
      onClose();
      return;
    }
    setBusy(false);
    setError(answer.refusal.code === 'PROJECT_NAME_TAKEN' ? (
      <span>
        {t('sessionBoard.rename.taken')}{' '}
        <button type="button" className="session-board-dialog__link" onClick={() => void mergeInstead()}>{t('sessionBoard.rename.mergeInstead')}</button>
      </span>
    ) : answer.refusal.message);
  };

  return (
    <ProjectDialog dialogId="session-board-rename" title={t('sessionBoard.rename.title')} busy={busy} onClose={onClose} onSubmit={() => void rename()}>
      <DialogBody>
        <Field label={t('sessionBoard.rename.name')} htmlFor="session-board-rename-name" error={error} help={error === null ? t('sessionBoard.rename.hint') : null}>
          <TextInput
            id="session-board-rename-name"
            value={name}
            maxLength={NAME_MAX}
            aria-invalid={error !== null}
            autoFocus
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => { setName(event.target.value); setError(null); }}
          />
        </Field>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary" disabled={busy || name.trim() === ''}>{t('sessionBoard.rename.submit')}</Button>
      </DialogFooter>
    </ProjectDialog>
  );
}

export function MergeProjectDialog({ project, into, onClose }: { project: ProjectRef; into: ProjectRef | null; onClose: () => void }) {
  const { projects } = useSessionMeta();
  const choices = projects.filter(({ id }) => id !== project.id);
  const [intoId, setIntoId] = useState<number | null>(into?.id ?? choices[0]?.id ?? null);
  const [counted, setCounted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // No event says that a session closed, so the counts are read now and the button waits for them.
  useEffect(() => {
    void reloadProjects().then((read) => {
      setCounted(read);
      if (!read) setError(t('sessionBoard.merge.countFailed'));
    });
  }, []);

  const { openSessions: open, closedSessions: closed } = projects.find(({ id }) => id === project.id) ?? { openSessions: 0, closedSessions: 0 };
  // @req FR-SBOARD-018 AC-6
  const target = choices.find(({ id }) => id === intoId);
  if (!target && intoId !== null) setIntoId(null);
  const merge = async () => {
    if (!target || !counted || busy) return;
    setBusy(true);
    const answer = await sessionMetaApi.mergeProject(project.id, target.id);
    if (answer.ok) {
      await reloadSessionMeta();
      onClose();
      return;
    }
    setBusy(false);
    setError(answer.refusal.message);
  };

  return (
    <ProjectDialog dialogId="session-board-merge" title={t('sessionBoard.merge.title')} busy={busy} onClose={onClose} onSubmit={() => void merge()}>
      <DialogBody>
        <Field label={t('sessionBoard.merge.into', { from: project.name })} htmlFor="session-board-merge-into" error={error}>
          <Select id="session-board-merge-into" autoFocus value={target?.id ?? ''} onChange={(event) => { setIntoId(Number(event.target.value)); setError(null); }}>
            {!target && <option value="">{t('sessionBoard.merge.choose')}</option>}
            {choices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </Field>
        <div className="session-board-dialog__count">
          <strong>{tn('sessionBoard.merge.count', open + closed)}</strong>
          <span>{t('sessionBoard.merge.counts', { open, closed })}</span>
        </div>
        {target && <p className="session-board-dialog__note">{t('sessionBoard.merge.note', { from: project.name, into: target.name })}</p>}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary" disabled={busy || !counted || !target}>{tn('sessionBoard.merge.submit', open + closed)}</Button>
      </DialogFooter>
    </ProjectDialog>
  );
}
