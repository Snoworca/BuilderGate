// The photos of a message as a grid of previews; the full image opens through a one-use inline link.
// @req FR-MSG-033 AC-10
// @req FR-MSG-035 AC-9
// @req FR-MSG-036 AC-6 AC-7
import { Spinner } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { STATE_KEYS, canOpen, photoSource, type CardState } from './attachmentView.ts';
import type { RoomAttachment } from './messengerTypes.ts';

interface PhotoGridProps {
  photos: readonly RoomAttachment[];
  /** The card state of a photo, with what a click left on this screen. */
  stateOf: (file: RoomAttachment) => CardState;
  onOpen: (file: RoomAttachment, element: HTMLElement) => void;
}

export function PhotoGrid({ photos, stateOf, onOpen }: PhotoGridProps) {
  return (
    <div className={`msgr-att-grid msgr-att-grid-${Math.min(photos.length, 3)}`}>
      {photos.map((file) => {
        const state = stateOf(file);
        const image = <img src={photoSource(file.thumb) ?? ''} alt={t('messenger.attachment.photo', { name: file.name })} />;
        return (
          <div key={file.id} className={`msgr-att-tile is-${state}`}>
            {canOpen(state) || state === 'off'
              ? <button type="button" className="msgr-att-open" title={file.name} onClick={(event) => onOpen(file, event.currentTarget)}>{image}</button>
              : image}
            {state === 'fetching' && <Spinner />}
            {!canOpen(state) && <span className="msgr-att-state">{t(STATE_KEYS[state])}</span>}
          </div>
        );
      })}
    </div>
  );
}
