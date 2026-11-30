// Join contacts mockup ①–③ and ⑥: asked when joining a room whose participants are not my contacts, then each
// person's progress in the same window. Narrow screens get a bottom sheet with the buttons stacked.
// @req FR-MSG-018
import { useEffect, useRef } from 'react';
import { WindowDialog } from '../dialog';
import { useOwnerDocument } from '../popout/ownerDocument.ts';
import { Button } from '../ui';
import { t, tn, type MessageKey } from '../../i18n/i18n.ts';
import { PersonName } from './PersonName.tsx';
import { joinContactsSheet, joinContactsTally } from './messengerModel.ts';
import { JoinContactReasonLine, JoinContactRetryButton, useJoinContactRetry } from './JoinContactRetry.tsx';
import { useViewportRect } from './messengerFormat.ts';
import type { JoinContactPerson, JoinContactState } from './messengerTypes.ts';

const STATE_KEYS = {
  waiting: 'messenger.joinContacts.state.waiting',
  offline: 'messenger.joinContacts.state.offline',
  connecting: 'messenger.joinContacts.state.connecting',
  done: 'messenger.joinContacts.state.done',
  failed: 'messenger.joinContacts.state.failed',
  declined: 'messenger.joinContacts.state.declined',
} satisfies Record<JoinContactState, MessageKey>;

const STATE_MARKS: Record<JoinContactState, string> = { waiting: '…', offline: '◷', connecting: '', done: '✓', failed: '!', declined: '' };

const SHEET_HEIGHT = 460;

interface JoinContactsDialogProps {
  roomName: string;
  hostNode: string;
  hostOnline: boolean;
  /** Asked about: the joined participants who are not my contacts. */
  people: string[];
  /** After Add to contacts: each person's progress; null while asking. */
  progress: JoinContactPerson[] | null;
  onAdd: () => void;
  /** Declines the invitation before the join, leaves the room after it (AC-10). */
  onLeave: () => void;
  onSkip: () => void;
  /** Settles when the server took the retry; a refusal shows next to that person (AC-7). */
  onRetry: (node: string) => Promise<void>;
  /** Closes the progress; connecting goes on (AC-8). */
  onClose: () => void;
  busy?: boolean;
  error?: string | null;
}

/** A person's initial, as the join contacts dialog and the acceptance card show it. */
export function PersonAvatar({ node }: { node: string }) {
  return <span className="msgr-av msgr-av-sm msgr-av-human" aria-hidden="true">{Array.from(node)[0] ?? '?'}</span>;
}

// @req FR-MSG-018 AC-1 AC-2 AC-5 AC-6 AC-7 AC-8 AC-9
export function JoinContactsDialog({ roomName, hostNode, hostOnline, people, progress, onAdd, onLeave, onSkip, onRetry, onClose, busy = false, error = null }: JoinContactsDialogProps) {
  // Add to contacts is the footer's first button (on top when stacked, AC-9).
  const actionsRef = useRef<HTMLDivElement>(null);
  // @req FR-MSG-022 AC-6: the focus of whichever window the dialog is drawn in.
  const owner = useOwnerDocument();
  const viewport = useViewportRect();
  const sheet = joinContactsSheet(viewport.width);
  const asking = progress === null;
  const retry = useJoinContactRetry(onRetry);
  // AC-8: the default button has the focus, so Enter adds (the window's own first-focus finds the focus already inside).
  useEffect(() => {
    if (asking) (actionsRef.current?.firstElementChild as HTMLElement | null)?.focus();
  }, [asking]);
  const tally = progress === null ? null : joinContactsTally(progress);
  const title = tally === null ? t('messenger.joinContacts.title', { room: roomName })
    : tally.settled ? t('messenger.joinContacts.resultTitle') : t('messenger.joinContacts.progressTitle');
  const sheetRect = { x: 0, y: Math.max(viewport.height - SHEET_HEIGHT, 0), width: viewport.width, height: Math.min(SHEET_HEIGHT, viewport.height) };

  return (
    <WindowDialog fitContent
      dialogId="messenger-join-contacts"
      title={title}
      mode={asking ? 'modal' : 'modeless'}
      defaultRect={{ x: 260, y: 110, width: 440, height: 480 }}
      minSize={{ width: 300, height: 320 }}
      onClose={asking ? () => undefined : onClose}
      // AC-8: Esc does nothing while asking; there is no way past the question but its three answers.
      showCloseButton={!asking}
      surfaceClassName={sheet ? 'msgr-jc-sheet' : undefined}
      keyboardCapture={{
        active: asking && !busy,
        // AC-8: Enter adds, unless the focus is on another button, which Enter presses as usual.
        onKeyDown: (event) => {
          if (event.key !== 'Enter') return false;
          const focused = owner.document.activeElement;
          if (focused !== null && focused.tagName === 'BUTTON' && focused !== actionsRef.current?.firstElementChild) return false;
          onAdd();
          return true;
        },
      }}
      {...(sheet ? { rect: sheetRect, movable: false, resizable: false, persistGeometry: false } : {})}
    >
      <div className="msgr-dialog msgr-jc">
        {asking ? (
          <>
            <div className="msgr-dlg-b">
              <p className="msgr-jc-q">{tn('messenger.joinContacts.question', people.length)}</p>
              <div className="msgr-jc-list">
                {people.map((node) => (
                  <div key={node} className="msgr-jc-person"><PersonAvatar node={node} /><b>{node}</b></div>
                ))}
              </div>
              <p className="msgr-hint msgr-jc-scope">
                <span aria-hidden="true">ⓘ </span>
                {t('messenger.joinContacts.scope')}{' '}{t('messenger.joinContacts.relay', { host: hostNode })}
              </p>
              <p className="msgr-hint">{t('messenger.joinContacts.acceptNote')}</p>
              {error !== null && <div className="msgr-err" role="alert">{error}</div>}
            </div>
            <div ref={actionsRef} className={`msgr-dlg-f msgr-jc-actions${sheet ? ' is-stacked' : ''}`}>
              <Button variant="primary" size="md" disabled={busy} onClick={onAdd}>{t('messenger.joinContacts.add')}</Button>
              <Button variant="secondary" size="md" disabled={busy} onClick={onLeave}>{t('messenger.joinContacts.leave')}</Button>
              <button type="button" className="msgr-link" disabled={busy} onClick={onSkip}>{t('messenger.joinContacts.skip')}</button>
            </div>
          </>
        ) : (
          <>
            <div className="msgr-dlg-b">
              {!hostOnline && <div className="msgr-banner msgr-banner-warn" role="status">{t('messenger.joinContacts.hostOff', { host: hostNode })}</div>}
              <div className="msgr-jc-list">
                {progress.map((person) => (
                  <div key={person.node} className={`msgr-jc-person is-${person.state}`}>
                    <PersonAvatar node={person.node} />
                    <PersonName node={person.node} bold />
                    <span className={`msgr-jc-state is-${person.state}`}>
                      {STATE_MARKS[person.state] !== '' && <span aria-hidden="true">{`${STATE_MARKS[person.state]} `}</span>}
                      {t(STATE_KEYS[person.state])}
                    </span>
                    <JoinContactRetryButton person={person} retry={retry} />
                    <JoinContactReasonLine person={person} retry={retry} className="msgr-jc-reason" />
                  </div>
                ))}
              </div>
              <p className="msgr-hint">{t(tally?.settled ? 'messenger.joinContacts.stillTalk' : 'messenger.joinContacts.keepTalking')}</p>
            </div>
            <div className={`msgr-dlg-f msgr-jc-actions${sheet ? ' is-stacked' : ''}`}>
              <Button variant="primary" size="md" onClick={onClose}>{t('messenger.joinContacts.goToRoom')}</Button>
              <span className="msgr-faint msgr-jc-count">{t('messenger.joinContacts.doneCount', { done: tally?.done ?? 0, total: tally?.total ?? 0 })}</span>
            </div>
          </>
        )}
      </div>
    </WindowDialog>
  );
}
