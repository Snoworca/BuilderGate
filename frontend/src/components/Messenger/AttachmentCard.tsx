// The files of a message: a photo grid and file cards with name, size, type mark and a save action.
// @req FR-MSG-033 AC-10
// @req FR-MSG-033 AC-11
// @req FR-MSG-035 AC-4
// @req FR-MSG-035 AC-9
// @req FR-MSG-035 AC-10
// @req FR-MSG-036 AC-6 AC-7 AC-8
// @req FR-MSG-039 AC-1
import { useState, type ReactNode } from 'react';
import { Button, Spinner } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { MessengerError, messengerApi } from '../../services/api.ts';
import { STATE_KEYS, canOpen, cardState, fetchedState, formatFileSize, splitAttachments, typeMark, type CardState } from './attachmentView.ts';
import { errorText } from './messengerFormat.ts';
import type { RoomAttachment } from './messengerTypes.ts';
import { PhotoGrid } from './PhotoGrid.tsx';
import { DecisionFileCard } from './DecisionFileCard.tsx';
import { decisionFileKind } from './decisionFileModel.ts';

/** Spends a one-use link: a photo opens in a new tab, any other file is saved under its name. */
async function openRoomFile(roomId: string, file: RoomAttachment, inline: boolean, element: HTMLElement): Promise<void> {
  const { url } = await messengerApi.fileLink(roomId, file.id, inline);
  const anchor = element.ownerDocument.createElement('a');
  anchor.setAttribute('href', url);
  if (inline) {
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener');
  } else {
    anchor.setAttribute('download', file.name);
  }
  anchor.click();
}

function AttachmentCard({ file, state, onSave, action }: { file: RoomAttachment; state: CardState; onSave: (element: HTMLElement) => void; action?: ReactNode }) {
  return (
    <div className={`msgr-att-card is-${state}`}>
      <span className="msgr-att-mark" aria-hidden="true">{typeMark(file.name)}</span>
      <span className="msgr-att-info">
        <span className="msgr-att-name">{file.name}</span>
        <span className="msgr-att-size">{formatFileSize(file.size)}</span>
      </span>
      {state === 'fetching' && <Spinner />}
      {canOpen(state)
        ? <Button size="sm" variant="secondary" onClick={(event) => onSave(event.currentTarget)}>{t('messenger.attachment.save')}</Button>
        : <span className="msgr-att-state">{t(STATE_KEYS[state])}</span>}
      {canOpen(state) && action}
      {state === 'off' && <Button size="sm" variant="secondary" onClick={(event) => onSave(event.currentTarget)}>{t('messenger.attachment.retry')}</Button>}
    </div>
  );
}

export function MessageAttachments({ roomId, files }: { roomId: string; files: readonly RoomAttachment[] }) {
  const [error, setError] = useState<string | null>(null);
  /**
   * The state a click left on this screen (fetching, then what the link route answered), and the server's view it was
   * left over. A newer server view of the file replaces it.
   */
  const [clickedStates, setClickedStates] = useState<ReadonlyMap<string, { state: CardState; over: RoomAttachment['state'] }>>(() => new Map());
  const split = splitAttachments(files);
  const mark = (file: RoomAttachment, state: CardState | null) => setClickedStates((previous) => {
    const next = new Map(previous);
    if (state === null) next.delete(file.id);
    else next.set(file.id, { state, over: file.state });
    return next;
  });
  const stateOf = (file: RoomAttachment) => {
    const clicked = clickedStates.get(file.id);
    return clicked !== undefined && clicked.over === file.state ? clicked.state : cardState(file);
  };
  const open = (file: RoomAttachment, inline: boolean) => (element: HTMLElement) => {
    setError(null);
    mark(file, 'fetching');
    openRoomFile(roomId, file, inline, element).then(() => mark(file, null), (reason: unknown) => {
      const next = fetchedState(reason instanceof MessengerError ? reason.code : undefined);
      mark(file, next);
      if (next === null) setError(errorText(reason));
    });
  };
  return (
    <div className="msgr-att">
      {split.photos.length > 0 && <PhotoGrid photos={split.photos} stateOf={stateOf} onOpen={(file, element) => open(file, true)(element)} />}
      {split.files.map((file) => {
        // @req FR-MSG-039 AC-1: only a decision export or a result file gets the decision action; other HTML is saved only.
        const kind = decisionFileKind(file.name);
        const action = kind === null ? undefined : <DecisionFileCard roomId={roomId} file={file} kind={kind} onError={(reason) => setError(errorText(reason))} />;
        return <AttachmentCard key={file.id} file={file} state={stateOf(file)} onSave={open(file, false)} action={action} />;
      })}
      {error !== null && <span className="msgr-att-error" role="alert">{error}</span>}
    </div>
  );
}
