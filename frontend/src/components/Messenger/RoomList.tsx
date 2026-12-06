// The left pane (mockups ①, ⑧; public-room mockup ①, ②, ④, ⑤): search, cards waiting for me,
// joined rooms by last message with their badges, the public rooms I can join, and contacts.
// @req FR-MSG-001 FR-MSG-005 FR-MSG-009 FR-MSG-010 FR-MSG-013 FR-MSG-020 FR-MSG-019
import { useEffect, useState } from 'react';
import { Button } from '../ui';
import { ContextMenu } from '../ContextMenu';
import { t } from '../../i18n/i18n.ts';
import { messengerApi, MessengerError } from '../../services/api.ts';
import { contactStatus, roomBadge, sortRooms } from './messengerModel.ts';
import {
  isNewPublicRow, joinFailure, newPublicRoomDot, publicRoomRows, publicRowAction, publicRowKey, publicRowNote, readPublicGroupCollapsed, roomListEmptyState, roomVisibility,
  visiblePublicRows, writePublicGroupCollapsed, type JoinFailure,
} from './messengerWindowModel.ts';
import { errorText, formatAgo, formatListTime } from './messengerFormat.ts';
import { copyReportingFailure, messengerActions } from './messengerActions.ts';
import { buildContactMenu, buildEmptySpaceMenu, buildPublicRoomMenu, buildRoomMenu, isEmptySpacePress, menuRowName, useMessengerMenu } from './messengerContextMenu.ts';
import type { Contact, DirectoryEntry, Invite, MessengerState, RoomSummary, SearchResult } from './messengerTypes.ts';
import { memberDisplayName, personDisplayText } from './messengerNames.ts';
import { useMessengerNames } from './messengerNamesContext.ts';
import { PersonName } from './PersonName.tsx';

/** How long a room that is no longer public stays listed with its notice (public-room mockup ②). */
const GONE_NOTICE_MS = 3_000;
/** How long 「복사했습니다」 stays after the room menu copies an invite code. */
const COPIED_NOTICE_MS = 3_000;

interface RoomListProps {
  state: MessengerState;
  openRoomId: string | null;
  /** FR-MSG-020 AC-20: public rooms announced since the window was last opened. */
  newPublicKeys: ReadonlySet<string>;
  onOpenRoom: (roomId: string) => void;
  /** FR-MSG-020 AC-7: a public room was joined; open it once the list holds it. */
  onJoinedRoom: (roomId: string) => void;
  onNewRoom: () => void;
  onJoin: (invite: Invite) => void;
  onOpenContacts: () => void;
  /** FR-MSG-019: the contacts dialog with its address-or-code box focused. */
  onOpenContactsAddress: () => void;
  /** FR-MSG-019: the invite dialog of this room, open or not. */
  onInvite: (roomId: string) => void;
  /** FR-MSG-019: open this room with its members panel. */
  onOpenMembers: (roomId: string) => void;
  /** FR-MSG-019: I left this room from its menu. */
  onLeftRoom: (roomId: string) => void;
  onChanged: () => void;
}

function browserStorage(): Storage | null {
  return typeof window === 'undefined' ? null : window.localStorage;
}

export function RoomList({
  state, openRoomId, newPublicKeys, onOpenRoom, onJoinedRoom, onNewRoom, onJoin, onOpenContacts, onOpenContactsAddress, onInvite, onOpenMembers, onLeftRoom, onChanged,
}: RoomListProps) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<SearchResult | null>(null);
  const names = useMessengerNames();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const q = query.trim();
    if (q === '') { setFound(null); return undefined; }
    let alive = true;
    const timer = window.setTimeout(() => {
      messengerApi.search(q)
        .then((result) => { if (alive) { setFound(result); setError(null); } })
        .catch((reason) => { if (alive) setError(errorText(reason)); });
    }, 250);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [query]);

  const act = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      onChanged();
    } catch (reason) {
      setError(errorText(reason));
    }
  };

  // FR-MSG-019: the room, contact and empty-space menus run the same actions as the panels.
  // Each notice is a new object, so a newer one restarts the timer: an older timer is cleared, never left to hide it early.
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (notice === null) return undefined;
    const timer = window.setTimeout(() => setNotice(null), COPIED_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const menu = useMessengerMenu();
  const connected = new Set(state.contacts.filter((contact) => contact.state === 'connected').map((contact) => contact.name.toLowerCase()));
  const copy = copyReportingFailure(setError);
  const roomMenu = (room: RoomSummary) => async () => {
    // The creator-only items need the room itself; without it they stay hidden.
    const detail = await messengerApi.room(room.id).catch(() => null);
    return buildRoomMenu({
      summary: room,
      detail,
      me: state.me.name,
      connected,
      actions: {
        open: () => onOpenRoom(room.id),
        markRead: () => void act(() => messengerActions.markRoomRead(room.id)),
        invite: () => onInvite(room.id),
        copyInviteCode: () => void act(async () => {
          await messengerActions.copyInviteCode(room.id);
          setNotice({ text: t('messenger.menu.inviteCodeCopied') });
        }),
        openMembers: () => onOpenMembers(room.id),
        // @req FR-MSG-020 AC-13
        transfer: (node) => void act(() => messengerActions.transferRoom(room.id, node, roomVisibility(detail?.room.settings ?? room))),
        continueRoom: () => void act(async () => onJoinedRoom((await messengerActions.continueRoom(room.id)).id)),
        leave: () => void act(async () => { if (await messengerActions.leaveRoom(room)) onLeftRoom(room.id); }),
        // @req FR-MSG-021 AC-1
        rename: () => names.rename({ kind: 'room', id: room.id, original: room.name }),
      },
    });
  };
  const contactActions = {
    copy,
    remove: (contact: Contact) => void act(() => messengerActions.removeContact(contact)),
    // @req FR-MSG-021 AC-2
    rename: (node: string) => names.rename({ kind: 'person', node }),
  };
  const emptySpace = menu.trigger(() => buildEmptySpaceMenu({ newRoom: onNewRoom, addContact: onOpenContactsAddress, pasteCode: onOpenContactsAddress }));

  const rooms = sortRooms(state.rooms);
  const joinedIds = rooms.map((room) => room.id);
  const publicRows = publicRoomRows(state.directory, joinedIds, '');
  const foundPublic = found === null ? [] : publicRoomRows(state.directory, joinedIds, query);
  const empty = roomListEmptyState(rooms.length, publicRows.length, state.contacts.length);
  return (
    <div className="msgr-rooms">
      <div className="msgr-rooms-tools">
        <input
          className="msgr-search"
          type="search"
          value={query}
          placeholder={t('messenger.search.placeholder')}
          aria-label={t('messenger.search.placeholder')}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button variant="primary" size="sm" icon="plus" aria-label={t('messenger.newRoom')} title={t('messenger.newRoom')} onClick={onNewRoom} />
      </div>
      <div
        className="msgr-rooms-scroll"
        onContextMenu={(event) => { if (isEmptySpacePress(event.target, event.currentTarget)) emptySpace.onContextMenu(event); }}
        onTouchStart={(event) => { if (isEmptySpacePress(event.target, event.currentTarget)) emptySpace.onTouchStart(event); }}
        onTouchMove={emptySpace.onTouchMove}
        onTouchEnd={emptySpace.onTouchEnd}
      >
        {error !== null && <div className="msgr-err msgr-err-pad" role="alert">{error}</div>}
        {notice !== null && <div className="msgr-ok msgr-err-pad" role="status">{notice.text}</div>}

        {state.invites.map((invite) => (
          <div key={invite.id} className="msgr-card">
            <div className="msgr-card-h"><b>{t('messenger.invite.card.title', { name: invite.invitedBy })}</b></div>
            <div className="msgr-card-room">{names.room(invite.room.id, invite.room.name)}</div>
            {invite.message && <p className="msgr-card-quote">{invite.message}</p>}
            <div className="msgr-card-acts">
              <Button size="sm" variant="secondary" onClick={() => void act(() => messengerApi.declineInvite(invite.id))}>{t('messenger.invite.decline')}</Button>
              <Button size="sm" variant="primary" disabled={invite.accepting === true} onClick={() => onJoin(invite)}>{t('messenger.invite.join')}</Button>
            </div>
          </div>
        ))}
        {state.approvals.map((approval) => (
          <div key={approval.id} className="msgr-card">
            <div className="msgr-card-h">
              {approval.invitedBy === approval.invitee
                ? t('messenger.approval.selfJoin', { invitee: approval.invitee, room: approval.roomName })
                : t('messenger.approval.title', { inviter: approval.invitedBy, invitee: approval.invitee, room: approval.roomName })}
            </div>
            {approval.message && <p className="msgr-card-quote">{approval.message}</p>}
            <div className="msgr-card-acts">
              <Button size="sm" variant="secondary" onClick={() => void act(() => messengerApi.approve(approval.id, false))}>{t('messenger.approval.reject')}</Button>
              <Button size="sm" variant="primary" onClick={() => void act(() => messengerApi.approve(approval.id, true))}>{t('messenger.approval.approve')}</Button>
            </div>
          </div>
        ))}
        {state.requests.map((request) => (
          <div key={request.id} className="msgr-card">
            <div className="msgr-card-h">{t('messenger.request.title', { name: request.fromNode })}</div>
            {request.fromAddress && <div className="msgr-mono msgr-faint">{request.fromAddress}</div>}
            <div className="msgr-card-acts">
              <Button size="sm" variant="secondary" onClick={() => void act(() => messengerApi.answerRequest(request.id, false))}>{t('messenger.request.decline')}</Button>
              <Button size="sm" variant="primary" onClick={() => void act(() => messengerApi.answerRequest(request.id, true))}>{t('messenger.request.accept')}</Button>
            </div>
          </div>
        ))}

        {found !== null ? (
          <>
            <div className="msgr-sec"><span>{t('messenger.section.rooms')}</span><span>{found.rooms.length}</span></div>
            {found.rooms.map((room) => (
              <button key={room.id} type="button" className="msgr-room" onClick={() => onOpenRoom(room.id)}>
                <span className="msgr-room-n">{names.room(room.id, room.name)}</span>
              </button>
            ))}
            <div className="msgr-sec"><span>{t('messenger.search.messages')}</span><span>{found.messages.length}</span></div>
            {found.messages.map((message) => (
              <button key={`${message.roomId}:${message.seq}`} type="button" className="msgr-room" onClick={() => onOpenRoom(message.roomId)}>
                <span className="msgr-room-n">{names.room(message.roomId, message.roomName)}</span>
                <span className="msgr-room-l">{message.text}</span>
              </button>
            ))}
            {foundPublic.length > 0 && (
              <>
                <div className="msgr-sec"><span>{t('messenger.section.public')}</span><span>{foundPublic.length}</span></div>
                {foundPublic.map((entry) => (
                  <PublicRoomRow key={publicRowKey(entry)} entry={entry} isNew={isNewPublicRow(entry, newPublicKeys)} onJoined={onJoinedRoom} onChanged={onChanged} />
                ))}
              </>
            )}
            {found.rooms.length + found.messages.length + foundPublic.length === 0 && <div className="msgr-empty">{t('messenger.search.none')}</div>}
          </>
        ) : (
          <>
            <div className="msgr-sec"><span>{t('messenger.section.joined')}</span><span>{rooms.length}</span></div>
            {empty === 'joinedEmpty' && <div className="msgr-empty msgr-empty-left">{t('messenger.rooms.emptyJoined')}</div>}
            {(empty === 'noRooms' || empty === 'noContacts') && <div className="msgr-empty msgr-empty-left">{t('messenger.rooms.empty')}</div>}
            {empty === 'noContacts' && (
              <div className="msgr-empty msgr-empty-left msgr-empty-contacts">
                <span>{t('messenger.rooms.emptyNoContacts')}</span>
                <Button size="sm" variant="secondary" onClick={onOpenContacts}>{t('messenger.rooms.addContact')}</Button>
              </div>
            )}
            {rooms.map((room) => {
              const badge = roomBadge(room);
              const last = room.held
                ? t('messenger.room.heldLine')
                : room.lastText === '' ? '' : room.lastFrom === state.me.name
                  ? t('messenger.room.lastFromMe', { text: room.lastText })
                  : t('messenger.room.lastFrom', { from: memberDisplayName(names.labels, room.lastFrom), text: room.lastText });
              return (
                <button
                  key={room.id}
                  type="button"
                  className={`msgr-room${room.id === openRoomId ? ' is-active' : ''}`}
                  aria-current={room.id === openRoomId ? 'true' : undefined}
                  aria-haspopup="menu"
                  onClick={() => { if (!menu.justLongPressed()) onOpenRoom(room.id); }}
                  {...menu.trigger(roomMenu(room))}
                >
                  <span className="msgr-room-n">
                    {room.visibility === 'hidden' && <HiddenRoomIcon />}
                    {names.room(room.id, room.name)}
                  </span>
                  <span className="msgr-room-t">{formatListTime(room.lastAt)}</span>
                  <span className="msgr-room-l">{last}</span>
                  {badge ? <span className={`msgr-room-u msgr-room-u-${badge.tone}`}>{badge.text}</span> : <span />}
                </button>
              );
            })}
            <PublicRoomGroup rows={publicRows} newPublicKeys={newPublicKeys} onJoined={onJoinedRoom} onChanged={onChanged} />
          </>
        )}

        <div className="msgr-sec"><span>{t('messenger.section.contacts')}</span><span>{state.contacts.length}</span></div>
        {state.contacts.map((contact) => (
          <div key={contact.name} className="msgr-contact" tabIndex={0} role="button" aria-label={menuRowName(personDisplayText(names.labels, contact.name), contactStateText(contact))} aria-haspopup="menu" {...menu.trigger(() => buildContactMenu({ contact, actions: contactActions }))}>
            <span className={`msgr-dot ${contactDot(contact)}`} aria-hidden="true" />
            <PersonName node={contact.name} className="msgr-contact-name" />
            <span className="msgr-faint msgr-contact-state">{contactStateText(contact)}</span>
          </div>
        ))}
      </div>
      {menu.menuProps !== null && <ContextMenu {...menu.menuProps} />}
    </div>
  );
}

// @req FR-MSG-020 AC-7 AC-17 AC-20 AC-21
/** The public rooms I can join: folded as the user left it, five rows until Show all; hidden when empty. */
function PublicRoomGroup({ rows, newPublicKeys, onJoined, onChanged }: {
  rows: DirectoryEntry[];
  newPublicKeys: ReadonlySet<string>;
  onJoined: (roomId: string) => void;
  onChanged: () => void;
}) {
  const [collapsed, setCollapsed] = useState(() => readPublicGroupCollapsed(browserStorage()));
  const [showAll, setShowAll] = useState(false);
  const [gone, setGone] = useState<DirectoryEntry[]>([]);
  const listed = [...rows, ...gone.filter((entry) => !rows.some((row) => publicRowKey(row) === publicRowKey(entry)))];
  if (listed.length === 0) return null;
  const { rows: shown, more } = visiblePublicRows(listed, showAll);
  const toggle = () => {
    writePublicGroupCollapsed(browserStorage(), !collapsed);
    setCollapsed(!collapsed);
  };
  const keepGone = (entry: DirectoryEntry) => {
    setGone((current) => [...current, entry]);
    window.setTimeout(() => setGone((current) => current.filter((candidate) => publicRowKey(candidate) !== publicRowKey(entry))), GONE_NOTICE_MS);
  };
  return (
    <>
      <button
        type="button"
        className="msgr-sec msgr-sec-toggle"
        aria-expanded={!collapsed}
        aria-label={t(collapsed ? 'messenger.public.expand' : 'messenger.public.collapse')}
        onClick={toggle}
      >
        <span>{t('messenger.section.public')}</span>
        <span>
          {collapsed && newPublicRoomDot(listed.map((entry) => ({ ...entry, isNew: isNewPublicRow(entry, newPublicKeys) }))) && <span className="msgr-new-dot" aria-hidden="true" />}
          {listed.length}
        </span>
      </button>
      {!collapsed && shown.map((entry) => (
        <PublicRoomRow key={publicRowKey(entry)} entry={entry} isNew={isNewPublicRow(entry, newPublicKeys)} gone={gone.some((candidate) => publicRowKey(candidate) === publicRowKey(entry))} onGone={keepGone} onJoined={onJoined} onChanged={onChanged} />
      ))}
      {!collapsed && more > 0 && (
        <button type="button" className="msgr-more" onClick={() => setShowAll(true)}>{t('messenger.public.more', { count: listed.length })}</button>
      )}
    </>
  );
}

// @req FR-MSG-020 AC-7 AC-8 AC-10 AC-15 AC-16 AC-18 AC-21
/** One public room: the whole row is the button; failures are told in one line under it, never in a dialog. */
function PublicRoomRow({ entry, isNew, gone = false, onGone, onJoined, onChanged }: {
  entry: DirectoryEntry;
  isNew: boolean;
  gone?: boolean;
  onGone?: (entry: DirectoryEntry) => void;
  onJoined: (roomId: string) => void;
  onChanged: () => void;
}) {
  const [joining, setJoining] = useState(false);
  const [clickedOff, setClickedOff] = useState(false);
  const [failure, setFailure] = useState<JoinFailure | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const action = publicRowAction(entry, joining);
  const note = publicRowNote(entry, { clickedOff, failure: gone ? 'gone' : failure });

  const join = async () => {
    setJoining(true);
    setFailure(null);
    setError(null);
    try {
      const result = await messengerApi.joinPublic(entry.roomId, entry.hostNode);
      onChanged();
      if (result.pending !== true) onJoined(entry.roomId);
    } catch (reason) {
      const kind = joinFailure(reason instanceof MessengerError ? reason.code : undefined);
      if (kind === 'gone') onGone?.(entry);
      if (kind === null) setError(errorText(reason));
      else setFailure(kind);
      onChanged();
    } finally {
      setJoining(false);
    }
  };

  const cancel = async () => {
    setCancelOpen(false);
    setError(null);
    try {
      await messengerApi.cancelJoinRequest(entry.roomId, entry.hostNode);
      onChanged();
    } catch (reason) {
      setError(errorText(reason));
    }
  };

  // FR-MSG-019 AC-6: the row's menu holds the one thing its button would do now.
  const menu = useMessengerMenu();
  const rowMenu = menu.trigger(() => (gone ? [] : buildPublicRoomMenu({
    action, joinMode: entry.joinMode, hostNode: entry.hostNode, onJoin: () => void join(), onCancel: () => void cancel(),
  })));

  const press = () => {
    if (menu.justLongPressed()) return;
    if (gone) return;
    if (action === 'hostOff' || action === 'waitingHostOff') { setClickedOff(true); return; }
    if (action === 'waiting') { setCancelOpen((open) => !open); return; }
    if (action === 'joining') return;
    void join();
  };

  const label = {
    join: 'messenger.public.join', request: 'messenger.public.request', joining: 'messenger.public.joining',
    waiting: 'messenger.public.waiting', waitingHostOff: 'messenger.public.waiting', hostOff: 'messenger.public.hostOff',
  } as const;
  const noteText = note === null ? null : {
    hostOff: t('messenger.public.hostOffNote', { host: entry.hostNode }),
    cancelHostOff: t('messenger.public.cancelHostOffNote', { host: entry.hostNode }),
    joinFailed: t('messenger.public.joinFailed', { host: entry.hostNode }),
    rejected: t('messenger.public.rejected'),
    gone: t('messenger.public.gone'),
  }[note];
  const meta = action === 'waiting' || action === 'waitingHostOff'
    ? t('messenger.public.waitingLine')
    : t(entry.hostOnline ? 'messenger.public.meta' : 'messenger.public.metaOff', { host: entry.hostNode, people: entry.people });
  return (
    <div className={`msgr-public${entry.hostOnline ? '' : ' is-off'}`}>
      <button type="button" className="msgr-room msgr-public-row" aria-disabled={action === 'joining' || gone} aria-haspopup="menu" onClick={press} {...rowMenu}>
        <span className="msgr-room-n msgr-public-n">
          {entry.name}
          {isNew && <span className="msgr-pill msgr-pill-new">{t('messenger.public.new')}</span>}
        </span>
        <span className={`msgr-public-act is-${action}`}>{t(label[action])}</span>
        <span className="msgr-room-l">{meta}</span>
      </button>
      {cancelOpen && action === 'waiting' && (
        <div className="msgr-public-menu" role="menu">
          <button type="button" role="menuitem" onClick={() => void cancel()}>{t('messenger.public.cancel')}</button>
        </div>
      )}
      {noteText !== null && <div className="msgr-public-note" role="status">{noteText}</div>}
      {error !== null && <div className="msgr-err msgr-err-pad" role="alert">{error}</div>}
      {menu.menuProps !== null && <ContextMenu {...menu.menuProps} />}
    </div>
  );
}

/** FR-MSG-020 AC-21: a closed eye beside a hidden room's name; public rooms carry no mark. */
function HiddenRoomIcon() {
  return (
    <span className="msgr-hidden-ic" title={t('messenger.room.hiddenTitle')} aria-label={t('messenger.room.hidden')} role="img">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 3l18 18" />
        <path d="M10.6 5.1A10 10 0 0 1 12 5c5 0 9 4.5 10 7a13 13 0 0 1-3 4.2M6.6 6.6A13 13 0 0 0 2 12c1 2.5 5 7 10 7a10 10 0 0 0 4.4-1" />
      </svg>
    </span>
  );
}

export function contactDot(contact: Contact): string {
  if (contact.error !== undefined) return 'is-wait';
  if (contact.state === 'connected') return 'is-on';
  if (contact.state === 'disconnected') return 'is-off';
  return 'is-wait';
}

export function contactStateText(contact: Contact): string {
  const status = contactStatus(contact, new Date());
  return status.ago === undefined ? t(status.key) : t(status.key, { ago: formatAgo(status.ago) });
}
