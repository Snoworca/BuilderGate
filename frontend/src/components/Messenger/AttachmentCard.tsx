// The files of a message: a photo grid and file cards with name, size, type mark and a save action.
// @req FR-MSG-033 AC-10
// @req FR-MSG-033 AC-11
// @req FR-MSG-035 AC-4
// @req FR-MSG-035 AC-9
// @req FR-MSG-035 AC-10
import { useState } from 'react';
import { Button } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { messengerApi } from '../../services/api.ts';
import { cardState, formatFileSize, splitAttachments, typeMark } from './attachmentView.ts';
import { errorText } from './messengerFormat.ts';
import type { RoomAttachment } from './messengerTypes.ts';
import { PhotoGrid } from './PhotoGrid.tsx';

const STATE_KEYS = {
  uploading: 'messenger.attachment.uploading',
  'not-here': 'messenger.attachment.notHere',
  removed: 'messenger.attachment.removed',
  unavailable: 'messenger.attachment.unavailable',
} as const;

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

function AttachmentCard({ file, onSave }: { file: RoomAttachment; onSave: (element: HTMLElement) => void }) {
  const state = cardState(file);
  return (
    <div className={`msgr-att-card is-${state}`}>
      <span className="msgr-att-mark" aria-hidden="true">{typeMark(file.name)}</span>
      <span className="msgr-att-info">
        <span className="msgr-att-name">{file.name}</span>
        <span className="msgr-att-size">{formatFileSize(file.size)}</span>
      </span>
      {state === 'available'
        ? <Button size="sm" variant="secondary" onClick={(event) => onSave(event.currentTarget)}>{t('messenger.attachment.save')}</Button>
        : <span className="msgr-att-state">{t(STATE_KEYS[state])}</span>}
    </div>
  );
}

export function MessageAttachments({ roomId, files }: { roomId: string; files: readonly RoomAttachment[] }) {
  const [error, setError] = useState<string | null>(null);
  const split = splitAttachments(files);
  const open = (file: RoomAttachment, inline: boolean) => (element: HTMLElement) => {
    setError(null);
    openRoomFile(roomId, file, inline, element).catch((reason: unknown) => setError(errorText(reason)));
  };
  return (
    <div className="msgr-att">
      {split.photos.length > 0 && <PhotoGrid photos={split.photos} onOpen={(file, element) => open(file, true)(element)} />}
      {split.files.map((file) => <AttachmentCard key={file.id} file={file} onSave={open(file, false)} />)}
      {error !== null && <span className="msgr-att-error" role="alert">{error}</span>}
    </div>
  );
}
