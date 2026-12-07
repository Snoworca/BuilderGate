// The messenger's context menus (mockup docs/design/messenger-context-menu.html, first release):
// rooms, public rooms, messages, participants, contacts and empty list space. The builders are
// pure and take their actions as arguments; useMessengerMenu opens the shared ContextMenu on a
// right click, a long press, Shift+F10 or the menu key.
// @req FR-MSG-019
import { useCallback, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, TouchEvent as ReactTouchEvent } from 'react';
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import { hasRenderableContextMenuItems, isContextMenuKey, normalizeContextMenuItems } from '../ContextMenu/contextMenuModel.ts';
import { useLongPress } from '../../hooks/useLongPress.ts';
import { t } from '../../i18n/i18n.ts';
import { formatMention, labelMentions, splitMessageText, stripControlChars, type MentionRoom } from './mentions.ts';
import type { PublicRowAction } from './messengerWindowModel.ts';
import type { Contact, DirectoryEntry, MessageFrom, Room, RoomDetail, RoomMessage, RoomPerson, RoomSession, RoomSummary } from './messengerTypes.ts';

const SEPARATOR: ContextMenuItem = { separator: true };

// ---------------------------------------------------------------- rooms

export interface RoomMenuInput {
  summary: Pick<RoomSummary, 'id' | 'name' | 'unread' | 'hostOnline'>;
  /** Null while unknown: the creator-only items stay hidden rather than guessed. */
  detail: RoomDetail | null;
  me: string;
  /** Lower-cased names of the contacts connected now. */
  connected: ReadonlySet<string>;
  actions: {
    open: () => void;
    markRead: () => void;
    invite: () => void;
    copyInviteCode: () => void;
    openMembers: () => void;
    transfer: (node: string) => void;
    continueRoom: () => void;
    leave: () => void;
    /** FR-MSG-021 AC-1: the name this server shows for the room. */
    rename?: () => void;
  };
}

// @req FR-MSG-019 AC-1 AC-2
export function buildRoomMenu({ summary, detail, me, connected, actions }: RoomMenuInput): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    { label: t('messenger.menu.open'), onClick: actions.open },
    summary.unread > 0
      ? { label: t('messenger.menu.markRead'), onClick: actions.markRead }
      : { label: t('messenger.menu.markRead'), disabled: true, description: t('messenger.menu.noUnread') },
    ...(actions.rename ? [{ label: t('messenger.menu.renameRoom'), onClick: actions.rename }] : []),
    SEPARATOR,
    { label: t('messenger.menu.invite'), onClick: actions.invite },
    summary.hostOnline
      ? { label: t('messenger.invite.code'), onClick: actions.copyInviteCode }
      : { label: t('messenger.invite.code'), disabled: true, description: t('messenger.menu.hostOffForCode') },
    SEPARATOR,
    { label: t('messenger.menu.membersAndSettings'), onClick: actions.openMembers },
  ];
  if (detail !== null && detail.room.createdBy === me) items.push(moveRoomItem(detail, me, connected, actions.transfer));
  items.push(
    { label: t('messenger.settings.continue'), onClick: actions.continueRoom },
    SEPARATOR,
    { label: t('messenger.settings.leave'), destructive: true, onClick: actions.leave },
  );
  return items;
}

function moveRoomItem(detail: RoomDetail, me: string, connected: ReadonlySet<string>, transfer: (node: string) => void): ContextMenuItem {
  const label = t('messenger.settings.transfer');
  if (!detail.host.online) return hostOffForMoveItem(label);
  const targets = detail.room.people.filter((person) => canReceiveRoom(person, detail.room));
  if (targets.length === 0) return { label, disabled: true, description: t('messenger.menu.noMoveTarget') };
  return {
    label,
    children: targets.map((person): ContextMenuItem => {
      const pcLabel = t('messenger.menu.movePc', { name: person.node });
      return isPcOnForMove(person.node, me, isConnected(connected, person.node))
        ? { label: pcLabel, onClick: () => transfer(person.node) }
        : { label: pcLabel, disabled: true, description: t('messenger.menu.pcOff') };
    }),
  };
}

// The move rules both the room menu and the participant menu follow, so the two cannot drift.

/** A participant the room can move to: joined, and not its host already. */
function canReceiveRoom(person: RoomPerson, room: Pick<Room, 'hostNode'>): boolean {
  return person.state === 'joined' && person.node !== room.hostNode;
}

/** Whether `node` is among the connected PCs; node names compare case-insensitively. */
export function isConnected(connected: ReadonlySet<string>, node: string): boolean {
  return connected.has(node.toLowerCase());
}

/** A PC can take the room when it is on; my own PC always is. */
function isPcOnForMove(node: string, me: string, online: boolean): boolean {
  return node === me || online;
}

/** The host hands the room over, so nothing moves while it is off. */
function hostOffForMoveItem(label: string): ContextMenuItem {
  return { label, disabled: true, description: t('messenger.menu.hostOffForMove') };
}

// ---------------------------------------------------------------- public rooms

export interface PublicRoomMenuInput {
  action: PublicRowAction;
  joinMode: DirectoryEntry['joinMode'];
  hostNode: string;
  onJoin: () => void;
  onCancel: () => void;
}

// @req FR-MSG-019 AC-6 AC-2, FR-MSG-020 AC-26
/** A not-joined public room: one item, the one its row button would do now. */
export function buildPublicRoomMenu({ action, joinMode, hostNode, onJoin, onCancel }: PublicRoomMenuInput): ContextMenuItem[] {
  if (action === 'waiting') return [{ label: t('messenger.public.cancel'), onClick: onCancel }];
  if (action === 'waitingHostOff') return [{ label: t('messenger.public.cancel'), disabled: true, description: t('messenger.menu.hostOffForCancel', { host: hostNode }) }];
  const label = joinMode === 'approve' ? t('messenger.public.request') : t('messenger.public.join');
  if (action === 'hostOff') return [{ label, disabled: true, description: t('messenger.menu.hostOffForJoin', { host: hostNode }) }];
  if (action === 'joining') return [{ label, disabled: true, description: t('messenger.public.joining') }];
  return [{ label, onClick: onJoin }];
}

// ---------------------------------------------------------------- messages

export interface MessageMenuInput {
  message: RoomMessage;
  me: string;
  room: MentionRoom;
  sessions: RoomSession[];
  /** The text selected inside this message when the menu opened; empty when none. */
  selection: string;
  actions: { copy: (text: string) => void; mention: (text: string) => void };
}

// @req FR-MSG-019 AC-1
export function buildMessageMenu({ message, me, room, sessions, selection, actions }: MessageMenuInput): ContextMenuItem[] {
  const items: ContextMenuItem[] = [];
  if (selection !== '') items.push({ label: t('messenger.menu.copySelection'), shortcut: 'Ctrl+C', onClick: () => actions.copy(selection) });
  items.push({ label: t('messenger.menu.copyMessage'), onClick: () => actions.copy(messageCopyText(message.text, message.to, room)) });
  // A message still on its way offers only its text (mockup ②).
  if (message.seq === null) return items;
  const blocks = codeBlocks(message.text);
  if (blocks.length === 1) items.push({ label: t('messenger.menu.copyCode'), onClick: () => actions.copy(blocks[0]) });
  if (blocks.length > 1) {
    items.push({
      label: t('messenger.menu.copyCode'),
      children: blocks.map((block, index) => ({
        label: t('messenger.menu.codeBlockItem', { index: index + 1, line: block.split('\n')[0] }),
        onClick: () => actions.copy(block),
      })),
    });
  }
  const mention = replyMention(message.from, me, sessions);
  if (mention !== null) items.push({ label: t('messenger.menu.replyTo'), description: mention, onClick: () => actions.mention(`${mention} `) });
  return items;
}

// @req FR-MSG-019 AC-1
export function buildSystemLineMenu(text: string, copy: (text: string) => void): ContextMenuItem[] {
  return [{ label: t('common.copy'), onClick: () => copy(text) }];
}

/**
 * The body as written, with each mention by the current name the log shows (FR-MSG-003 AC-5).
 * The segments are walked over the body itself, so code keeps its fences and language word.
 */
export function messageCopyText(text: string, to: string[], room: MentionRoom): string {
  const body = stripControlChars(text);
  let cursor = 0;
  let out = '';
  for (const segment of labelMentions(splitMessageText(body), to, room)) {
    if (segment.kind === 'mention') {
      // A session that left the room is shown by its id, `node::name`; written back as that node and name.
      const replaced = segment.shownNode !== segment.node || segment.shownName !== segment.name;
      const split = replaced && segment.shownNode === null ? segment.shownName.indexOf('::') : -1;
      out += split > 0
        ? formatMention(segment.shownName.slice(0, split), segment.shownName.slice(split + 2))
        : formatMention(segment.shownNode, segment.shownName);
      cursor += segment.text.length;
      continue;
    }
    // The span splitMessageText read this segment from: a block runs to its closing fence and the line break after it.
    let end = cursor + segment.text.length + (segment.kind === 'code' ? 2 : 0);
    if (segment.kind === 'block') {
      const open = body.indexOf('```', cursor);
      end = body.indexOf('```', body.indexOf('\n', open + 3) + 1) + 3;
      if (body[end] === '\n') end += 1;
    }
    out += body.slice(cursor, end);
    cursor = end;
  }
  return out;
}

/** Fenced blocks without their last line break, so a pasted command is not run by it. */
function codeBlocks(text: string): string[] {
  return splitMessageText(stripControlChars(text))
    .filter((segment) => segment.kind === 'block')
    .map((segment) => segment.text.replace(/\n$/, ''));
}

/** Who a reply names: a person, my session, or another PC's session; none for my own or a system line. */
function replyMention(from: MessageFrom, me: string, sessions: RoomSession[]): string | null {
  if (from.kind === 'system') return null;
  if (from.kind === 'human' || from.sessionKey === undefined) return from.node === me ? null : formatMention(null, from.node);
  const name = sessions.find((session) => session.node === from.node && session.sessionKey === from.sessionKey)?.name ?? from.sessionKey;
  return formatMention(from.node === me ? null : from.node, name);
}

/** Puts a mention in front of what is being typed, keeping it, the caret right after the mention. */
export function prependMention(value: string, mention: string): { value: string; caret: number } {
  if (value.startsWith(mention)) return { value, caret: mention.length };
  return { value: mention + value, caret: mention.length };
}

// ---------------------------------------------------------------- participants

export interface PersonMenuInput {
  person: RoomPerson;
  room: Room;
  me: string;
  isContact: boolean;
  /** That person's PC is on. */
  online: boolean;
  hostOnline: boolean;
  actions: {
    mention: (text: string) => void;
    copy: (text: string) => void;
    addContact: (node: string) => void;
    transfer: (node: string) => void;
    remove: (node: string) => void;
    /** FR-MSG-021 AC-2: the name this server shows for the person. */
    rename?: (node: string) => void;
  };
}

// @req FR-MSG-019 AC-1 AC-2
export function buildPersonMenu({ person, room, me, isContact, online, hostOnline, actions }: PersonMenuInput): ContextMenuItem[] {
  const copyName: ContextMenuItem = { label: t('messenger.menu.copyName'), onClick: () => actions.copy(person.node) };
  const joined = person.state === 'joined';
  const isCreator = room.createdBy === me;
  const move = isCreator && canReceiveRoom(person, room) ? movePersonHereItem(person.node, isPcOnForMove(person.node, me, online), hostOnline, actions.transfer) : null;
  // My own row: no mention, contact or removal; the creator may still move the room to this PC.
  if (person.node === me) return normalizeContextMenuItems(move === null ? [copyName] : [copyName, SEPARATOR, move]);
  const items: ContextMenuItem[] = [];
  if (joined) {
    const mention = formatMention(null, person.node);
    items.push({ label: t('messenger.menu.mention'), description: t('messenger.menu.personOnlyNote', { mention }), onClick: () => actions.mention(`${mention} `) });
    const sessions = room.sessions.filter((session) => session.node === person.node);
    if (sessions.length > 0) {
      items.push({
        label: t('messenger.menu.mentionSession'),
        children: sessions.map((session) => {
          const sessionMention = formatMention(person.node, session.name);
          return { label: session.name, description: sessionMention, onClick: () => actions.mention(`${sessionMention} `) };
        }),
      });
    }
  }
  items.push(copyName);
  const rename = actions.rename;
  if (rename) items.push({ label: t('messenger.menu.setDisplayName'), onClick: () => rename(person.node) });
  items.push(SEPARATOR);
  if (!isContact) items.push({ label: t('messenger.menu.addToContacts'), onClick: () => actions.addContact(person.node) });
  if (move !== null) items.push(move);
  if (isCreator) items.push(SEPARATOR, { label: t('messenger.menu.removeFromRoom'), destructive: true, onClick: () => actions.remove(person.node) });
  // The groups above are optional; the shared normalization drops a separator left at the end.
  return normalizeContextMenuItems(items);
}

function movePersonHereItem(node: string, online: boolean, hostOnline: boolean, transfer: (node: string) => void): ContextMenuItem {
  const label = t('messenger.menu.moveHere');
  if (!hostOnline) return hostOffForMoveItem(label);
  if (!online) return { label, disabled: true, description: t('messenger.menu.personOffForMove') };
  return { label, onClick: () => transfer(node) };
}

export interface SessionMenuInput {
  session: RoomSession;
  room: Room;
  me: string;
  actions: { mention: (text: string) => void; copy: (text: string) => void; removeSession: (session: RoomSession) => void };
}

// @req FR-MSG-019 AC-1 AC-2 AC-4
export function buildSessionMenu({ session, room, me, actions }: SessionMenuInput): ContextMenuItem[] {
  const mine = session.node === me;
  const mention = formatMention(mine ? null : session.node, session.name);
  const items: ContextMenuItem[] = [
    { label: t('messenger.menu.mention'), description: mention, onClick: () => actions.mention(`${mention} `) },
    { label: t('messenger.menu.copyName'), onClick: () => actions.copy(mine ? session.name : `${session.node}::${session.name}`) },
  ];
  if (room.createdBy === me || mine) {
    items.push(SEPARATOR, { label: t('messenger.menu.removeSession'), destructive: true, onClick: () => actions.removeSession(session) });
  }
  return items;
}

// ---------------------------------------------------------------- empty space and contacts

// @req FR-MSG-019 AC-1
export function buildEmptySpaceMenu(actions: { newRoom: () => void; addContact: () => void; pasteCode: () => void }): ContextMenuItem[] {
  return [
    { label: t('messenger.menu.newRoom'), onClick: actions.newRoom },
    { label: t('messenger.menu.addContact'), onClick: actions.addContact },
    { label: t('messenger.menu.pasteCode'), description: t('messenger.menu.pasteCodeHint'), onClick: actions.pasteCode },
  ];
}

// @req FR-MSG-019 AC-1, FR-MSG-021 AC-2
export function buildContactMenu({ contact, actions }: {
  contact: Contact;
  actions: { copy: (text: string) => void; remove: (contact: Contact) => void; rename?: (name: string) => void };
}): ContextMenuItem[] {
  const rename = actions.rename;
  return [
    { label: t('messenger.menu.copyName'), onClick: () => actions.copy(contact.name) },
    ...(rename ? [{ label: t('messenger.menu.setDisplayName'), onClick: () => rename(contact.name) }] : []),
    SEPARATOR,
    {
      label: contact.state === 'requested' ? t('messenger.menu.cancelRequest') : t('messenger.menu.removeContact'),
      destructive: true,
      onClick: () => actions.remove(contact),
    },
  ];
}

// ---------------------------------------------------------------- keyboard and targets

// @req FR-MSG-019 AC-7
/** The message to focus after Up or Down; the newest holds the focus until one is chosen. */
export function nextMessageIndex(current: number | null, count: number, key: 'ArrowUp' | 'ArrowDown'): number | null {
  if (count === 0) return null;
  const from = current === null ? count - 1 : Math.min(current, count - 1);
  return key === 'ArrowUp' ? Math.max(0, from - 1) : Math.min(count - 1, from + 1);
}

interface PressTarget { tagName?: string; isContentEditable?: boolean }

// @req FR-MSG-019 AC-5
/** Text fields keep the browser's menu: spelling, paste and translation live there. */
export function keepsBrowserMenu(target: PressTarget | null): boolean {
  if (target === null) return true;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable === true;
}

// @req FR-MSG-019 AC-5
/** Empty list space is the list itself, not a row, a card or a heading inside it. */
export function isEmptySpacePress(target: unknown, list: unknown): boolean {
  return target === list;
}

// ---------------------------------------------------------------- the trigger

/** How long a touch is held before the menu opens; the terminal tab uses the same. */
const LONG_PRESS_MS = 500;
/** A contextmenu event right after a long press is the same gesture, not a second menu. */
const AFTER_LONG_PRESS_MS = 800;
const MENU_TARGET_ATTRIBUTE = 'data-menu-open';

// @req FR-MSG-019 AC-1
/** Whether a contextmenu event at `now` belongs to the long press that fired at `longPressAt`. */
export function isLongPressEcho(longPressAt: number, now: number): boolean {
  return longPressAt > 0 && now - longPressAt < AFTER_LONG_PRESS_MS;
}

// @req FR-MSG-019 AC-1
/** A menu row's accessible name: its name and the state it shows, so the state is not lost to assistive technology. */
export function menuRowName(...parts: Array<string | false | null | undefined>): string {
  return parts.filter((part): part is string => typeof part === 'string' && part !== '').join(', ');
}

// @req FR-MSG-019 AC-7
/** After a menu closes, the row takes the focus back unless an item's action moved it somewhere on purpose. */
export function shouldRestoreRowFocus(active: { closest: (selector: string) => unknown } | null, body: unknown): boolean {
  return active === null || active === body || active.closest('.context-menu') !== null;
}

export type MenuBuilder = (element: HTMLElement) => ContextMenuItem[] | Promise<ContextMenuItem[]>;

interface OpenMessengerMenu {
  position: { x: number; y: number };
  items: ContextMenuItem[];
  restoreFocusElement: HTMLElement;
}

// @req FR-MSG-019 AC-1 AC-5
/**
 * One menu per surface. `trigger(build)` gives a row its handlers: right click, a long press
 * (touch), and Shift+F10 or the menu key at the row's top left. Text fields keep the browser menu.
 */
export function useMessengerMenu() {
  const [menu, setMenu] = useState<OpenMessengerMenu | null>(null);
  const pressRef = useRef<{ build: MenuBuilder; element: HTMLElement } | null>(null);
  const longPressAtRef = useRef(0);
  // The row whose menu is open carries a mark, so the menu shows what it belongs to (mockup ①).
  const targetRef = useRef<HTMLElement | null>(null);
  const markTarget = useCallback((element: HTMLElement | null) => {
    targetRef.current?.removeAttribute(MENU_TARGET_ATTRIBUTE);
    targetRef.current = element;
    element?.setAttribute(MENU_TARGET_ATTRIBUTE, '');
  }, []);

  // A menu built after a fetch opens only if nothing else was asked for meanwhile.
  const requestRef = useRef(0);

  const show = useCallback(async (built: ReturnType<MenuBuilder>, element: HTMLElement, x: number, y: number) => {
    requestRef.current += 1;
    const request = requestRef.current;
    const items = await built;
    if (request !== requestRef.current || !element.isConnected || !hasRenderableContextMenuItems(items)) return;
    markTarget(element);
    setMenu({ position: { x, y }, items, restoreFocusElement: element });
  }, [markTarget]);

  const longPress = useLongPress(({ clientX, clientY }) => {
    const press = pressRef.current;
    if (press === null) return;
    longPressAtRef.current = Date.now();
    void show(press.build(press.element), press.element, clientX, clientY);
  }, LONG_PRESS_MS, { doubleTap: false });

  // Esc or a press outside gives the focus back to the row, so Up and Down go on from there (mockup ⑤).
  const close = useCallback(() => {
    requestRef.current += 1;
    const row = targetRef.current;
    markTarget(null);
    setMenu(null);
    // @req FR-MSG-022 AC-6: the row's own document, which is the separate window's while the messenger is out.
    const rowDocument = row?.ownerDocument ?? document;
    if (row?.isConnected && shouldRestoreRowFocus(rowDocument.activeElement, rowDocument.body)) {
      row.focus({ preventScroll: true });
    }
  }, [markTarget]);

  /** The items are decided first: a row with nothing to offer leaves the browser's menu alone. */
  const claim = (event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>, build: MenuBuilder): ReturnType<MenuBuilder> | null => {
    const built = build(event.currentTarget);
    if (Array.isArray(built) && !hasRenderableContextMenuItems(built)) return null;
    event.preventDefault();
    event.stopPropagation();
    return built;
  };

  const trigger = (build: MenuBuilder) => ({
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
      if (keepsBrowserMenu(event.target as PressTarget)) return;
      if (isLongPressEcho(longPressAtRef.current, Date.now())) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const built = claim(event, build);
      if (built !== null) void show(built, event.currentTarget, event.clientX, event.clientY);
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      if (!isContextMenuKey(event) || keepsBrowserMenu(event.target as PressTarget)) return;
      const built = claim(event, build);
      if (built === null) return;
      const rect = event.currentTarget.getBoundingClientRect();
      void show(built, event.currentTarget, rect.left, rect.top);
    },
    onTouchStart: (event: ReactTouchEvent<HTMLElement>) => {
      event.stopPropagation();
      pressRef.current = { build, element: event.currentTarget };
      longPress.onTouchStart(event);
    },
    onTouchMove: longPress.onTouchMove,
    onTouchEnd: longPress.onTouchEnd,
  });

  /** True right after a long press opened a menu: the click that follows must not act. */
  const justLongPressed = () => isLongPressEcho(longPressAtRef.current, Date.now());

  /** Spread onto the surface's ContextMenu while a menu is open; null otherwise. */
  const menuProps = menu === null ? null : { ...menu, onClose: close };

  return { menuProps, trigger, justLongPressed };
}
