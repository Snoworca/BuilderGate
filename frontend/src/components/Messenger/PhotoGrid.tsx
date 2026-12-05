// The photos of a message as a grid of previews; the full image opens through a one-use inline link.
// @req FR-MSG-033 AC-10
// @req FR-MSG-035 AC-9
import { t } from '../../i18n/i18n.ts';
import { cardState, photoSource } from './attachmentView.ts';
import type { RoomAttachment } from './messengerTypes.ts';

const STATE_KEYS = {
  uploading: 'messenger.attachment.uploading',
  'not-here': 'messenger.attachment.notHere',
  removed: 'messenger.attachment.removed',
  unavailable: 'messenger.attachment.unavailable',
} as const;

interface PhotoGridProps {
  photos: readonly RoomAttachment[];
  onOpen: (file: RoomAttachment, element: HTMLElement) => void;
}

export function PhotoGrid({ photos, onOpen }: PhotoGridProps) {
  return (
    <div className={`msgr-att-grid msgr-att-grid-${Math.min(photos.length, 3)}`}>
      {photos.map((file) => {
        const state = cardState(file);
        const image = <img src={photoSource(file.thumb) ?? ''} alt={t('messenger.attachment.photo', { name: file.name })} />;
        return (
          <div key={file.id} className={`msgr-att-tile is-${state}`}>
            {state === 'available'
              ? <button type="button" className="msgr-att-open" title={file.name} onClick={(event) => onOpen(file, event.currentTarget)}>{image}</button>
              : image}
            {state !== 'available' && <span className="msgr-att-state">{t(STATE_KEYS[state])}</span>}
          </div>
        );
      })}
    </div>
  );
}
