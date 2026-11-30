// FR-MSG-021 AC-1 AC-2 AC-4: rename a room or give a person a display name, on this server only.
// @req FR-MSG-021 AC-1 AC-2 AC-4
import { useState } from 'react';
import { WindowDialog } from '../dialog';
import { Button, TextInput } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { messengerApi } from '../../services/api.ts';
import { errorText } from './messengerFormat.ts';
import { checkLabel, LABEL_MAX_LENGTH, personLabel, type MessengerLabels } from './messengerNames.ts';
import type { RenameTarget } from './messengerNamesContext.ts';

export function LabelDialog({ target, labels, onClose, onSaved }: {
  target: RenameTarget;
  labels: MessengerLabels;
  onClose: () => void;
  onSaved: () => void;
}) {
  const original = target.kind === 'room' ? target.original : target.node;
  const saved = target.kind === 'room' ? labels.rooms[target.id] ?? null : personLabel(labels, target.node);
  const [value, setValue] = useState(saved ?? original);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checked = checkLabel(value);

  const save = async (name: string | null) => {
    setBusy(true);
    setError(null);
    try {
      // The original name typed back is no name of our own.
      const next = name === original ? null : name;
      if (target.kind === 'room') await messengerApi.setRoomLabel(target.id, next);
      else await messengerApi.setPersonLabel(target.node, next);
      onSaved();
    } catch (reason) {
      setError(errorText(reason));
      setBusy(false);
    }
  };

  return (
    <WindowDialog
      fitContent
      dialogId="messenger-label"
      title={t(target.kind === 'room' ? 'messenger.label.roomTitle' : 'messenger.label.personTitle')}
      mode="modal"
      defaultRect={{ x: 220, y: 140, width: 420, height: 260 }}
      minSize={{ width: 320, height: 240 }}
      onClose={onClose}
    >
      <form className="msgr-dialog" onSubmit={(event) => { event.preventDefault(); if (checked.ok && !busy) void save(checked.name); }}>
        <div className="msgr-dlg-b">
          <TextInput
            aria-label={t(target.kind === 'room' ? 'messenger.label.roomTitle' : 'messenger.label.personTitle')}
            value={value}
            maxLength={LABEL_MAX_LENGTH + 20}
            onChange={(event) => setValue(event.target.value)}
            autoFocus
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="msgr-hint">{t('messenger.label.original', { name: original })}</div>
          <div className="msgr-hint">{t(target.kind === 'room' ? 'messenger.label.roomNote' : 'messenger.label.personNote')}</div>
          {!checked.ok && <div className="msgr-err" role="alert">{t(checked.error)}</div>}
          {error !== null && <div className="msgr-err" role="alert">{error}</div>}
        </div>
        <div className="msgr-dlg-f">
          {saved !== null && <Button type="button" variant="secondary" size="md" disabled={busy} onClick={() => void save(null)}>{t('messenger.label.reset')}</Button>}
          <Button type="button" variant="secondary" size="md" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" size="md" disabled={busy || !checked.ok}>{t('common.save')}</Button>
        </div>
      </form>
    </WindowDialog>
  );
}
