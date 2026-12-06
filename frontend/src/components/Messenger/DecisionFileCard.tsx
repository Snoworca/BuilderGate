// The decision part of a file card in a room: a decision export gets "decide", which opens the isolated window, and a
// result file gets "fill the decision window", which reads at most 64 KiB of it into the import panel of that request.
// @req FR-MSG-039 AC-1 AC-9
import { useState } from 'react';
import { Button } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { MessengerError, messengerApi } from '../../services/api.ts';
import { openDecisionWithImport } from '../decision/decisionWindowStore.ts';
import { DECISION_RESULT_MAX_BYTES, decisionIdOfResultFile, readTextPrefix, type DecisionFileKind } from './decisionFileModel.ts';
import { DecisionFileWindow } from './DecisionFileWindow.tsx';
import type { RoomAttachment } from './messengerTypes.ts';

/** @req FR-MSG-039 AC-9: the result text of a room file, through a one-use link, at most 64 KiB of it. */
async function fillDecisionWindow(roomId: string, file: RoomAttachment, id: string): Promise<void> {
  const { url } = await messengerApi.fileLink(roomId, file.id, false);
  const response = await fetch(url);
  if (!response.ok) throw new MessengerError(t('messenger.error.LINK_NOT_FOUND'), 'LINK_NOT_FOUND', { ok: false, code: 'LINK_NOT_FOUND' });
  openDecisionWithImport(id, await readTextPrefix(response.body, DECISION_RESULT_MAX_BYTES));
}

interface DecisionFileCardProps {
  roomId: string;
  file: RoomAttachment;
  kind: DecisionFileKind;
  onError: (reason: unknown) => void;
}

export function DecisionFileCard({ roomId, file, kind, onError }: DecisionFileCardProps) {
  const [open, setOpen] = useState(false);
  if (kind === 'request') {
    return (
      <>
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>{t('messenger.decisionFile.decide')}</Button>
        {open && <DecisionFileWindow roomId={roomId} file={file} onClose={() => setOpen(false)} />}
      </>
    );
  }
  const id = decisionIdOfResultFile(file.name);
  if (id === null) return null;
  return <Button size="sm" variant="secondary" onClick={() => { fillDecisionWindow(roomId, file, id).catch(onError); }}>{t('messenger.decisionFile.fill')}</Button>;
}
