// Mockup ⑨: people with their sessions indented, per-session toggles, removal,
// room settings (visibility included), moving the storage PC, continuing elsewhere and leaving.
// A person the join contacts flow could not add shows why, with Retry (join contacts mockup ③).
// @req FR-MSG-001 FR-MSG-004 FR-MSG-006 FR-MSG-009 FR-MSG-012 FR-MSG-020 FR-MSG-018 FR-MSG-019
import { useState, useEffect } from 'react';
import { WindowDialog } from '../dialog';
import { useOwnerDocument } from '../popout/ownerDocument.ts';
import { ContextMenu } from '../ContextMenu';
import { Icon } from '../common';
import { Button, Select, Switch } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { messengerApi } from '../../services/api.ts';
import { errorText, useViewportRect } from './messengerFormat.ts';
import { sessionAgentNote } from './messengerModel.ts';
import { JoinContactReasonLine, JoinContactRetryButton, useJoinContactRetry } from './JoinContactRetry.tsx';
import { roomVisibility, transferHintKey } from './messengerWindowModel.ts';
import { copyReportingFailure, messengerActions } from './messengerActions.ts';
import { buildPersonMenu, buildSessionMenu, isConnected, menuRowName, useMessengerMenu } from './messengerContextMenu.ts';
import type { Contact, InvitePolicy, JoinContactPerson, Room, RoomDetail, RoomSession, RoomVisibility } from './messengerTypes.ts';
import { personDisplayText } from './messengerNames.ts';
import { useMessengerNames } from './messengerNamesContext.ts';
import { PersonName } from './PersonName.tsx';

const MOVE_TARGET_ID = 'msgr-move-target';

interface MembersPanelProps {
  detail: RoomDetail;
  me: string;
  contacts: Contact[];
  isMobile: boolean;
  /** Opened from the move suggestion: put the keyboard on the move control. */
  focusMove?: boolean;
  onClose: () => void;
  onChanged: () => void;
  onLeft: () => Promise<void>;
  onContinued: (room: Room) => Promise<void>;
  onAddContact: (node: string) => Promise<void>;
  /** FR-MSG-018 AC-8: each participant's join contacts progress in this room. */
  joinPeople?: JoinContactPerson[];
  /** FR-MSG-018 AC-7: Retry for one person whose connection failed; a refusal shows under that person. */
  onRetryContact?: (node: string) => Promise<void>;
  /** FR-MSG-019: 「지정해서 쓰기」 puts this mention in front of the room's composer text. */
  onMention: (text: string) => void;
}

export function MembersPanel({
  detail, me, contacts, isMobile, focusMove = false, onClose, onChanged, onLeft, onContinued, onAddContact, joinPeople = [], onRetryContact, onMention,
}: MembersPanelProps) {
  // @req FR-MSG-022 AC-6: in whichever window the panel is drawn.
  const owner = useOwnerDocument();
  useEffect(() => {
    if (focusMove) owner.document.getElementById(MOVE_TARGET_ID)?.focus();
  }, [focusMove, owner]);
  const room = detail.room;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moveTo, setMoveTo] = useState('');
  const retry = useJoinContactRetry(onRetryContact ?? (async () => undefined));
  const isCreator = room.createdBy === me;
  const contactNames = new Set(contacts.map((contact) => contact.name.toLowerCase()));
  const connected = new Set(contacts.filter((contact) => contact.state === 'connected').map((contact) => contact.name.toLowerCase()));
  const people = room.people;
  const joined = people.filter((person) => person.state === 'joined');
  const moveTargets = joined.filter((person) => person.node !== room.hostNode);
  const visibility = roomVisibility(room.settings);
  const transferHint = moveTo === '' ? null : transferHintKey(visibility);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      onChanged();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  // FR-MSG-019 AC-3: the buttons and the row menus run the same actions, confirmations included.
  const kick = (node: string) => void run(() => messengerActions.removePerson(room.id, node));
  const removeSession = (session: RoomSession) => void run(() => messengerActions.removeSession(room.id, session));
  const transfer = (node: string) => void run(() => messengerActions.transferRoom(room.id, node, visibility));
  const addContact = (node: string) => void run(() => onAddContact(node));
  const copy = copyReportingFailure(setError);

  const leave = () => {
    // Not through run(): its onChanged would reload the room just left.
    setBusy(true);
    setError(null);
    messengerActions.leaveRoom(room)
      .then((left) => (left ? onLeft() : setBusy(false)))
      .catch((reason) => { setError(errorText(reason)); setBusy(false); });
  };

  const menu = useMessengerMenu();
  const names = useMessengerNames();
  // @req FR-MSG-021 AC-2
  const personActions = { mention: onMention, copy, addContact, transfer, remove: kick, rename: (node: string) => names.rename({ kind: 'person', node }) };
  const sessionActions = { mention: onMention, copy, removeSession };

  const viewport = useViewportRect();
  const rect = isMobile ? viewport : { x: Math.max(viewport.width - 360, 0), y: 80, width: 340, height: 560 };

  return (
    <WindowDialog
      dialogId="messenger-members"
      title={`${t('messenger.room.members')} · ${names.room(room.id, room.name)}`}
      mode="modeless"
      defaultRect={rect}
      minSize={{ width: 280, height: 320 }}
      onClose={onClose}
      {...(isMobile ? { rect, movable: false, resizable: false, persistGeometry: false } : {})}
    >
      <div className="msgr-members-panel">
        <div className="msgr-sec"><span>{t('messenger.members.section')}</span><span>{`${joined.length} · ${room.sessions.length}`}</span></div>
        {people.map((person) => {
          const isMe = person.node === me;
          const isContact = isMe || contactNames.has(person.node.toLowerCase());
          const online = isMe || isConnected(connected, person.node) || (person.node === room.hostNode && detail.host.online);
          const sessions = room.sessions.filter((session) => session.node === person.node);
          // FR-MSG-018 AC-7, AC-8: once tried, Add turns into the reason (and Retry for a failure); a refusal can be asked again.
          const progress = isContact ? undefined : joinPeople.find((entry) => entry.node.toLowerCase() === person.node.toLowerCase());
          const offerAdd = progress === undefined || progress.state === 'declined';
          const note = isMe
            ? [t('messenger.members.me'), person.node === room.hostNode ? t('messenger.members.keeps') : ''].filter(Boolean).join(' · ')
            : person.state === 'invited' ? t('messenger.members.invitePending')
              : person.state === 'approval' ? t('messenger.members.approvalPending')
                : person.invitedBy && person.invitedBy !== room.createdBy ? t('messenger.members.invitedBy', { name: person.invitedBy })
                  : isContact ? t('messenger.members.contact') : '';
          return (
            <div key={person.node} className="msgr-member">
              <div
                className="msgr-contact"
                tabIndex={0}
                role="button"
                aria-label={menuRowName(personDisplayText(names.labels, person.node), !isContact && t('messenger.members.notContact'), note)}
                aria-haspopup="menu"
                {...menu.trigger(() => buildPersonMenu({ person, room, me, isContact, online, hostOnline: detail.host.online, actions: personActions }))}
              >
                <span className={`msgr-dot ${online ? 'is-on' : 'is-off'}`} aria-hidden="true" />
                <PersonName node={person.node} bold />
                {!isContact && <span className="msgr-pill msgr-pill-neutral">{t('messenger.members.notContact')}</span>}
                <span className="msgr-faint msgr-contact-state">{note}</span>
              </div>
              {progress !== undefined && <JoinContactReasonLine person={progress} retry={retry} className="msgr-indent msgr-jc-reason" />}
              {sessions.map((session) => {
                const canRemove = isCreator || session.node === me;
                const noAgent = sessionAgentNote(session) !== null;
                return (
                  <div key={session.id} className={`msgr-member-session${noAgent ? ' is-no-agent' : ''}`}>
                    {/* The button sits beside the menu row, not in it: a row announced as a button holds no other control. */}
                    <div className="msgr-session-row">
                      <div
                        className="msgr-contact msgr-indent msgr-grow"
                        tabIndex={0}
                        role="button"
                        aria-label={menuRowName(session.name, noAgent && t('messenger.members.noAgent'))}
                        aria-haspopup="menu"
                        {...menu.trigger(() => buildSessionMenu({ session, room, me, actions: sessionActions }))}
                      >
                        <span className={`msgr-term-ic ${session.node === me ? 'is-local' : 'is-remote'}`} aria-hidden="true"><Icon name="terminal" size={14} /></span>
                        <span className="msgr-contact-name">{session.name}</span>
                        {noAgent && <span className="msgr-faint msgr-no-agent">{t('messenger.members.noAgent')}</span>}
                      </div>
                      {canRemove && (
                        <Button size="sm" variant="danger-text" disabled={busy} onClick={() => removeSession(session)}>
                          {t('messenger.members.removeSession')}
                        </Button>
                      )}
                    </div>
                    {session.node === me && (
                      <div className="msgr-indent msgr-toggles">
                        <Switch
                          checked={session.enter}
                          disabled={busy}
                          onChange={(event) => void run(() => messengerApi.updateSession(room.id, session.sessionKey, { enter: event.target.checked }))}
                        >
                          {t('messenger.members.enter')}
                        </Switch>
                        <Switch
                          checked={session.pasteAll}
                          disabled={busy}
                          onChange={(event) => void run(() => messengerApi.updateSession(room.id, session.sessionKey, { pasteAll: event.target.checked }))}
                        >
                          {t('messenger.members.pasteAll')}
                        </Switch>
                        {/* @req FR-MSG-040 AC-9: kept on this PC only. */}
                        <Switch
                          checked={session.ccImmediate === true}
                          disabled={busy}
                          onChange={(event) => void run(() => messengerApi.updateSession(room.id, session.sessionKey, { ccImmediate: event.target.checked }))}
                        >
                          {t('messenger.members.ccImmediate')}
                        </Switch>
                      </div>
                    )}
                  </div>
                );
              })}
              {!isMe && (!isContact || isCreator) && (
                <div className="msgr-row msgr-indent-row">
                  {!isContact && offerAdd && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(() => onAddContact(person.node))}>{t('messenger.members.addContact', { name: person.node })}</Button>}
                  {progress !== undefined && onRetryContact && <JoinContactRetryButton person={progress} retry={retry} disabled={busy} />}
                  {isCreator && <Button size="sm" variant="danger-text" disabled={busy} onClick={() => kick(person.node)}>{t('messenger.members.remove')}</Button>}
                </div>
              )}
            </div>
          );
        })}

        <div className="msgr-sec"><span>{t('messenger.settings.title')}</span></div>
        <div className="msgr-settings">
          <span className="msgr-faint">{t('messenger.form.visibility')}</span>
          <div className="msgr-seg" role="radiogroup" aria-label={t('messenger.form.visibility')}>
            {(['public', 'hidden'] as RoomVisibility[]).map((option) => (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={visibility === option}
                className={visibility === option ? 'is-on' : undefined}
                disabled={!isCreator || busy}
                onClick={() => void run(() => messengerApi.updateSettings(room.id, { visibility: option }))}
              >
                {t(option === 'public' ? 'messenger.form.public' : 'messenger.form.hidden')}
              </button>
            ))}
          </div>
          <span className="msgr-hint">
            {visibility === 'public' ? t('messenger.settings.publicHint', { host: room.hostNode }) : t('messenger.form.hiddenHint')}
          </span>
          {visibility === 'public' && isCreator && <span className="msgr-hint">{t('messenger.settings.hideHint')}</span>}

          <span className="msgr-faint">{t('messenger.settings.newcomers')}</span>
          <div className="msgr-seg" role="radiogroup">
            {(['auto', 'approve'] as InvitePolicy[]).map((policy) => (
              <button
                key={policy}
                type="button"
                role="radio"
                aria-checked={room.settings.invitePolicy === policy}
                className={room.settings.invitePolicy === policy ? 'is-on' : undefined}
                disabled={!isCreator || busy}
                onClick={() => void run(() => messengerApi.updateSettings(room.id, { invitePolicy: policy }))}
              >
                {t(policy === 'auto' ? 'messenger.settings.auto' : 'messenger.settings.approve')}
              </button>
            ))}
          </div>
          <span className="msgr-hint">{t('messenger.settings.newcomersHint')}</span>
          <span className="msgr-hint">{t('messenger.settings.autoHint')}</span>
          {!isCreator && <span className="msgr-hint">{t('messenger.settings.creatorOnly')}</span>}

          {isCreator && (
            <>
              <span className="msgr-faint">{t('messenger.settings.transfer')}</span>
              <div className="msgr-row">
                <Select id={MOVE_TARGET_ID} value={moveTo} disabled={busy || !detail.host.online || moveTargets.length === 0} onChange={(event) => setMoveTo(event.target.value)} aria-label={t('messenger.settings.transferTo')}>
                  <option value="">{t('messenger.settings.transferTo')}</option>
                  {moveTargets.map((person) => <option key={person.node} value={person.node}>{personDisplayText(names.labels, person.node)}</option>)}
                </Select>
                <Button size="sm" variant="secondary" disabled={busy || moveTo === '' || !detail.host.online} onClick={() => transfer(moveTo)}>
                  {t('messenger.settings.transferConfirm')}
                </Button>
              </div>
              <span className="msgr-hint">{t('messenger.settings.transferHint')}</span>
              {transferHint !== null && <span className="msgr-hint" role="status">{t(transferHint, { host: moveTo })}</span>}
            </>
          )}

          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(async () => { await onContinued(await messengerActions.continueRoom(room.id)); })}>
            {t('messenger.settings.continue')}
          </Button>
          <span className="msgr-hint">{t('messenger.settings.continueHint')}</span>
          <Button size="sm" variant="danger-text" disabled={busy} onClick={leave}>{t('messenger.settings.leave')}</Button>
          {error !== null && <div className="msgr-err" role="alert">{error}</div>}
        </div>
      </div>
      {menu.menuProps !== null && <ContextMenu {...menu.menuProps} />}
    </WindowDialog>
  );
}
