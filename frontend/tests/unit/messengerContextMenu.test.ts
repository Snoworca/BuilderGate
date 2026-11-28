// FR-MSG-019: the messenger's context menus (rooms, public rooms, messages, participants,
// contacts, empty list space), the shared actions they call, and the keyboard rules.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { installCatalog } from '../../src/i18n/i18n.ts';
import type { ContextMenuItem } from '../../src/components/ContextMenu/ContextMenu.tsx';
import {
  buildContactMenu,
  buildEmptySpaceMenu,
  buildMessageMenu,
  buildPersonMenu,
  buildPublicRoomMenu,
  buildRoomMenu,
  buildSessionMenu,
  buildSystemLineMenu,
  isEmptySpacePress,
  isLongPressEcho,
  keepsBrowserMenu,
  messageCopyText,
  nextMessageIndex,
  prependMention,
  shouldRestoreRowFocus,
} from '../../src/components/Messenger/messengerContextMenu.ts';
import { createMessengerActions } from '../../src/components/Messenger/messengerActions.ts';
import type { Room, RoomDetail, RoomMessage, RoomSession } from '../../src/components/Messenger/messengerTypes.ts';

const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as Record<string, string>;
const en = readJson('../../public/locales/messages.en.json');
const ko = readJson('../../public/locales/messages.ko.json');
installCatalog('en', en);

const source = (name: string) => readFileSync(new URL(`../../src/components/Messenger/${name}`, import.meta.url), 'utf8');

type Action = { label: string; disabled?: boolean; destructive?: boolean; description?: string; shortcut?: string; onClick?: () => void; children?: ContextMenuItem[] };
const isSeparator = (item: ContextMenuItem) => 'separator' in item && item.separator === true;
const labels = (items: ContextMenuItem[]) => items.map((item) => (isSeparator(item) ? '---' : (item as Action).label));
const find = (items: ContextMenuItem[], label: string) => items.find((item) => !isSeparator(item) && (item as Action).label === label) as Action | undefined;

function recorder() {
  const calls: string[] = [];
  const record = (name: string) => (...args: unknown[]) => { calls.push(args.length === 0 ? name : `${name}:${args.map((arg) => (typeof arg === 'object' ? JSON.stringify(arg) : String(arg))).join(',')}`); };
  return { calls, record };
}

const session = (node: string, sessionKey: string, name: string): RoomSession => ({ id: `${node}::${sessionKey}`, node, sessionKey, name, enter: false, pasteAll: false, agent: { kind: 'claude', status: 'idle' } });

function roomOf(createdBy: string, overrides: Partial<Room> = {}): Room {
  return {
    id: 'r1', name: 'Login API', hostNode: 'hong', createdBy, createdAt: '2026-11-28T00:00:00Z',
    settings: { invitePolicy: 'auto', holdLimit: 5, visibility: 'public' },
    people: [
      { node: 'hong', joinedAt: '2026-11-28T00:00:00Z', state: 'joined' },
      { node: 'kim', joinedAt: '2026-11-28T00:00:00Z', state: 'joined' },
      { node: 'park', joinedAt: '2026-11-28T00:00:00Z', state: 'joined' },
    ],
    sessions: [session('hong', 'k1', 'api-server'), session('kim', 'k2', 'frontend-auth')],
    agentRun: 0, held: false, lastSeq: 42,
    ...overrides,
  };
}

const detailOf = (room: Room, hostOnline = true): RoomDetail => ({ room, messages: [], host: { node: room.hostNode, online: hostOnline }, outbox: [] });

function roomActions(record: (name: string) => (...args: unknown[]) => void) {
  return {
    open: record('open'), markRead: record('markRead'), invite: record('invite'), copyInviteCode: record('copyInviteCode'),
    openMembers: record('openMembers'), transfer: record('transfer'), continueRoom: record('continueRoom'), leave: record('leave'),
  };
}

/** Every action the shared module may call, recording the call; plain functions, no mock library. */
function fakeApi(calls: string[]) {
  return {
    leave: async (id: string) => { calls.push(`leave:${id}`); return { ok: true as const }; },
    removeMember: async (id: string, member: string) => { calls.push(`removeMember:${id},${member}`); return { ok: true as const }; },
    transfer: async (id: string, node: string) => { calls.push(`transfer:${id},${node}`); return { ok: true as const }; },
    continueRoom: async (id: string) => { calls.push(`continue:${id}`); return { ok: true as const, room: roomOf('hong') }; },
    inviteCode: async (id: string) => { calls.push(`inviteCode:${id}`); return { ok: true as const, code: 'bgi1.x' }; },
    removeContact: async (name: string) => { calls.push(`removeContact:${name}`); return { ok: true as const }; },
    room: async (id: string) => { calls.push(`room:${id}`); return { ok: true as const, ...detailOf(roomOf('hong')) }; },
    markRead: async (id: string, seq: number) => { calls.push(`markRead:${id},${seq}`); return { ok: true as const }; },
    addParticipant: async (node: string) => { calls.push(`addParticipant:${node}`); return { ok: true as const, via: 'none' as const }; },
  };
}

const summary = { id: 'r1', name: 'Login API', unread: 3, hostOnline: true };

// ---------------------------------------------------------------- AC-1: first-release items

test('FR-MSG-019 AC-1: a room row offers the first-release room items, the creator also the move submenu', () => {
  const { calls, record } = recorder();
  const items = buildRoomMenu({ summary, detail: detailOf(roomOf('hong')), me: 'hong', connected: new Set(['kim', 'park']), actions: roomActions(record) });
  assert.deepEqual(labels(items), [
    'Open', 'Mark as read', '---', 'Invite…', 'Copy invite code', '---',
    'Members and room settings', 'Move the storage PC', 'Continue in a new room with the history', '---', 'Leave the room',
  ]);
  const move = find(items, 'Move the storage PC');
  assert.deepEqual(labels(move?.children ?? []), ["kim's PC", "park's PC"]);
  for (const label of ['Open', 'Mark as read', 'Invite…', 'Copy invite code', 'Members and room settings', 'Continue in a new room with the history', 'Leave the room']) {
    find(items, label)?.onClick?.();
  }
  (move?.children?.[0] as Action).onClick?.();
  assert.deepEqual(calls, ['open', 'markRead', 'invite', 'copyInviteCode', 'openMembers', 'continueRoom', 'leave', 'transfer:kim']);
  assert.equal(find(items, 'Leave the room')?.destructive, true);
});

test('FR-MSG-019 AC-1: a message offers copy, code-block copy and a reply mention; a system line only copy', () => {
  const { calls, record } = recorder();
  const room = { me: 'hong', people: ['hong', 'kim'], sessions: [{ id: 'kim::k2', node: 'kim', name: 'frontend-auth' }] };
  const message: RoomMessage = {
    seq: 7, clientMsgId: 'c7', roomId: 'r1', at: '2026-11-28T01:00:00Z', from: { node: 'kim', sessionKey: 'k2', kind: 'agent' }, to: [],
    text: '11 of 12 passed.\n```sh\nnpm run test -- auth\n```\n',
  };
  const items = buildMessageMenu({ message, me: 'hong', room, sessions: [session('kim', 'k2', 'frontend-auth')], selection: '', actions: { copy: record('copy'), mention: record('mention') } });
  assert.deepEqual(labels(items), ['Copy message', 'Copy code block', 'Reply to sender']);
  find(items, 'Copy code block')?.onClick?.();
  find(items, 'Reply to sender')?.onClick?.();
  assert.deepEqual(calls, ['copy:npm run test -- auth', 'mention:@kim::frontend-auth ']);
  assert.equal(find(items, 'Reply to sender')?.description, '@kim::frontend-auth');

  const selected = buildMessageMenu({ message, me: 'hong', room, sessions: [], selection: '11 of 12', actions: { copy: record('copy'), mention: record('mention') } });
  assert.equal(labels(selected)[0], 'Copy selection');
  assert.equal(find(selected, 'Copy selection')?.shortcut, 'Ctrl+C');
  find(selected, 'Copy selection')?.onClick?.();
  assert.equal(calls.at(-1), 'copy:11 of 12');

  const renamed = { me: 'hong', people: ['hong', 'kim'], sessions: [{ id: 'kim::k2', node: 'kim', name: 'renamed' }] };
  const human: RoomMessage = { ...message, from: { node: 'kim', kind: 'human' }, to: ['kim::k2'], text: '@kim::old run it' };
  const fromKim = buildMessageMenu({ message: human, me: 'hong', room: renamed, sessions: [], selection: '', actions: { copy: record('copy'), mention: record('mention') } });
  find(fromKim, 'Copy message')?.onClick?.();
  find(fromKim, 'Reply to sender')?.onClick?.();
  assert.deepEqual(calls.slice(-2), ['copy:@kim::renamed run it', 'mention:@kim ']);

  const mine = buildMessageMenu({ message: { ...human, from: { node: 'hong', kind: 'human' } }, me: 'hong', room: renamed, sessions: [], selection: '', actions: { copy: record('copy'), mention: record('mention') } });
  assert.deepEqual(labels(mine), ['Copy message'], 'no reply to my own message');
  const sending = buildMessageMenu({ message: { ...message, seq: null }, me: 'hong', room, sessions: [], selection: '', actions: { copy: record('copy'), mention: record('mention') } });
  assert.deepEqual(labels(sending), ['Copy message'], 'a message still on its way offers only its text');

  const twoBlocks = buildMessageMenu({
    message: { ...message, text: '```\nfirst line\nmore\n```\n```\nsecond\n```' }, me: 'hong', room, sessions: [], selection: '', actions: { copy: record('copy'), mention: record('mention') },
  });
  assert.deepEqual(labels(find(twoBlocks, 'Copy code block')?.children ?? []), ['1. first line', '2. second']);

  const system = buildSystemLineMenu('kim added a session', record('copy'));
  assert.deepEqual(labels(system), ['Copy']);
});

test('FR-MSG-019 AC-1: participants offer mention, the session submenu, name copy, contact add and the creator items', () => {
  const { calls, record } = recorder();
  const room = roomOf('hong');
  const actions = { mention: record('mention'), copy: record('copy'), addContact: record('addContact'), transfer: record('transfer'), remove: record('remove') };
  const kim = room.people[1];
  const items = buildPersonMenu({ person: kim, room, me: 'hong', isContact: false, online: true, hostOnline: true, actions });
  assert.deepEqual(labels(items), [
    'Mention in message', 'Mention one of their sessions', 'Copy name', '---', 'Add to contacts', 'Move the storage PC to this PC', '---', 'Remove from room',
  ]);
  assert.equal(find(items, 'Mention in message')?.description, '@kim · notifies without pasting');
  find(items, 'Mention in message')?.onClick?.();
  (find(items, 'Mention one of their sessions')?.children?.[0] as Action).onClick?.();
  find(items, 'Copy name')?.onClick?.();
  find(items, 'Add to contacts')?.onClick?.();
  find(items, 'Move the storage PC to this PC')?.onClick?.();
  find(items, 'Remove from room')?.onClick?.();
  assert.deepEqual(calls, ['mention:@kim ', 'mention:@kim::frontend-auth ', 'copy:kim', 'addContact:kim', 'transfer:kim', 'remove:kim']);

  const sessionCalls = recorder();
  const mine = buildSessionMenu({ session: room.sessions[0], room, me: 'hong', actions: { mention: sessionCalls.record('mention'), copy: sessionCalls.record('copy'), removeSession: sessionCalls.record('removeSession') } });
  assert.deepEqual(labels(mine), ['Mention in message', 'Copy name', '---', 'Take out of room']);
  for (const item of mine) if (!isSeparator(item)) (item as Action).onClick?.();
  assert.deepEqual(sessionCalls.calls, ['mention:@api-server ', 'copy:api-server', `removeSession:${JSON.stringify(room.sessions[0])}`]);

  const self = buildPersonMenu({ person: room.people[0], room, me: 'hong', isContact: true, online: true, hostOnline: true, actions });
  assert.deepEqual(labels(self), ['Copy name']);
});

test('FR-MSG-019 AC-1 AC-2: the creator whose room is stored on another PC can move it here from their own row', () => {
  const { calls, record } = recorder();
  const room = roomOf('hong', { hostNode: 'kim' });
  const actions = { mention: record('mention'), copy: record('copy'), addContact: record('addContact'), transfer: record('transfer'), remove: record('remove') };
  const own = buildPersonMenu({ person: room.people[0], room, me: 'hong', isContact: true, online: true, hostOnline: true, actions });
  assert.deepEqual(labels(own), ['Copy name', '---', 'Move the storage PC to this PC']);
  find(own, 'Move the storage PC to this PC')?.onClick?.();
  assert.deepEqual(calls, ['transfer:hong']);
  const roomMove = find(buildRoomMenu({ summary, detail: detailOf(room), me: 'hong', connected: new Set(['kim']), actions: roomActions(record) }), 'Move the storage PC');
  assert.ok((roomMove?.children ?? []).some((item) => (item as Action).label === "hong's PC"), 'the room menu offers the same move');
  const off = buildPersonMenu({ person: room.people[0], room, me: 'hong', isContact: true, online: true, hostOnline: false, actions });
  assert.equal(find(off, 'Move the storage PC to this PC')?.disabled, true, 'shown disabled while the storage PC is off');
});

test('FR-MSG-019 AC-1: empty list space offers new room, add contact and paste code; a contact row its name and removal', () => {
  const { calls, record } = recorder();
  const empty = buildEmptySpaceMenu({ newRoom: record('newRoom'), addContact: record('addContact'), pasteCode: record('pasteCode') });
  assert.deepEqual(labels(empty), ['New room…', 'Add contact…', 'Paste code…']);
  for (const item of empty) (item as Action).onClick?.();
  assert.deepEqual(calls, ['newRoom', 'addContact', 'pasteCode']);

  const contactCalls = recorder();
  const connected = buildContactMenu({ contact: { name: 'park', state: 'connected' }, actions: { copy: contactCalls.record('copy'), remove: contactCalls.record('remove') } });
  assert.deepEqual(labels(connected), ['Copy name', '---', 'Remove contact']);
  for (const item of connected) if (!isSeparator(item)) (item as Action).onClick?.();
  assert.deepEqual(contactCalls.calls, ['copy:park', 'remove:{"name":"park","state":"connected"}']);
  const requested = buildContactMenu({ contact: { name: 'lee', state: 'requested' }, actions: { copy: contactCalls.record('copy'), remove: contactCalls.record('remove') } });
  assert.deepEqual(labels(requested), ['Copy name', '---', 'Cancel connection request']);
});

test('FR-MSG-019 AC-1: message copy writes mentions by the current names, and a reply mention names the sender', () => {
  const room = { me: 'hong', people: ['hong', 'kim'], sessions: [{ id: 'kim::k2', node: 'kim', name: 'renamed' }] };
  assert.equal(messageCopyText('@kim::old run `npm test` now', ['kim::k2'], room), '@kim::renamed run `npm test` now');
  assert.equal(prependMention('hello', '@kim ').value, '@kim hello');
  assert.equal(prependMention('hello', '@kim ').caret, 5);
  assert.deepEqual(prependMention('@kim hello', '@kim '), { value: '@kim hello', caret: 5 });
  for (const body of ['```bash\nls -la\n```', 'run:\n```\nnpm test\n```done', 'a `` b `c` @x::y', 'plain']) {
    assert.equal(messageCopyText(body, [], room), body, 'a body without renamed mentions is copied as written');
  }
});

test('FR-MSG-019 AC-1: a mention of a session no longer in the room is copied as the log shows it', () => {
  const room = { me: 'hong', people: ['hong', 'kim'], sessions: [] };
  assert.equal(messageCopyText('ping @kim::old now', ['kim::gone'], room), 'ping @kim::gone now');
  assert.equal(messageCopyText('hi @"a::b" ok', [], room), 'hi @"a::b" ok', 'a quoted name that resolves to nothing keeps its quotes');
});

test('FR-MSG-019 AC-7: closing a menu gives the focus back to its row only when nothing else took it', () => {
  const body = { closest: () => null };
  const menuItem = { closest: (selector: string) => (selector === '.context-menu' ? {} : null) };
  const composer = { closest: () => null };
  assert.equal(shouldRestoreRowFocus(null, body), true);
  assert.equal(shouldRestoreRowFocus(body, body), true, 'Esc left the focus nowhere');
  assert.equal(shouldRestoreRowFocus(menuItem, body), true, 'the focus is still in the closing menu');
  assert.equal(shouldRestoreRowFocus(composer, body), false, 'an action moved the focus on purpose');
});

test('FR-MSG-019 AC-1: a contextmenu event right after a long press is the same gesture, not a second menu', () => {
  assert.equal(isLongPressEcho(1_000, 1_000 + 799), true);
  assert.equal(isLongPressEcho(1_000, 1_000 + 800), false);
  assert.equal(isLongPressEcho(0, 5_000), false, 'no long press yet');
});

test('FR-MSG-019 AC-1: every messenger list surface opens the shared menu through one trigger', () => {
  const hook = source('messengerContextMenu.ts');
  assert.match(hook, /useLongPress\(/, 'long press reuses the shared hook');
  assert.match(hook, /isContextMenuKey\(/, 'Shift+F10 and the menu key use the shared key test');
  for (const file of ['RoomList.tsx', 'RoomView.tsx', 'MembersPanel.tsx']) {
    assert.match(source(file), /useMessengerMenu\(/, `${file} opens menus through useMessengerMenu`);
    assert.match(source(file), /<ContextMenu\b/, `${file} renders the shared ContextMenu`);
  }
});

// ---------------------------------------------------------------- AC-2: hidden vs dimmed

test('FR-MSG-019 AC-2: items without permission are hidden; items blocked by state are dimmed with the reason', () => {
  const { record } = recorder();
  const member = buildRoomMenu({ summary, detail: detailOf(roomOf('kim')), me: 'hong', connected: new Set(['kim']), actions: roomActions(record) });
  assert.equal(find(member, 'Move the storage PC'), undefined, 'only the creator moves the room');

  const blocked = buildRoomMenu({ summary: { ...summary, unread: 0, hostOnline: false }, detail: detailOf(roomOf('hong'), false), me: 'hong', connected: new Set(), actions: roomActions(record) });
  assert.deepEqual(
    [find(blocked, 'Mark as read'), find(blocked, 'Copy invite code'), find(blocked, 'Move the storage PC')].map((item) => [item?.disabled, item?.description, item?.onClick]),
    [
      [true, 'No unread messages', undefined],
      [true, 'The storage PC is off, so no code can be made', undefined],
      [true, 'The room can move only while the storage PC is on', undefined],
    ],
  );

  const offTarget = buildRoomMenu({ summary, detail: detailOf(roomOf('hong')), me: 'hong', connected: new Set(['kim']), actions: roomActions(record) });
  const park = find(offTarget, 'Move the storage PC')?.children?.[1] as Action;
  assert.deepEqual([park.label, park.disabled, park.description, park.onClick], ["park's PC", true, 'PC is off · the room can move only to a PC that is on', undefined]);

  const room = roomOf('kim');
  const actions = { mention: record('mention'), copy: record('copy'), addContact: record('addContact'), transfer: record('transfer'), remove: record('remove') };
  const asMember = buildPersonMenu({ person: room.people[2], room, me: 'hong', isContact: true, online: true, hostOnline: true, actions });
  assert.deepEqual(labels(asMember), ['Mention in message', 'Copy name'], 'a contact is not offered again; creator items are hidden');

  const creatorRoom = roomOf('hong', { hostNode: 'kim' });
  const offPerson = buildPersonMenu({ person: creatorRoom.people[2], room: creatorRoom, me: 'hong', isContact: true, online: false, hostOnline: true, actions });
  const moveHere = find(offPerson, 'Move the storage PC to this PC');
  assert.deepEqual([moveHere?.disabled, moveHere?.description, moveHere?.onClick], [true, 'That PC is off, so the room cannot move there', undefined]);

  const ownerSession = buildSessionMenu({ session: room.sessions[0], room, me: 'hong', actions: { mention: record('mention'), copy: record('copy'), removeSession: record('removeSession') } });
  assert.equal(find(ownerSession, 'Take out of room')?.destructive, true, 'the session owner may take it out without being the creator');

  const hostOff = buildPersonMenu({ person: creatorRoom.people[2], room: creatorRoom, me: 'hong', isContact: true, online: true, hostOnline: false, actions });
  const moveHereOff = find(hostOff, 'Move the storage PC to this PC');
  assert.deepEqual([moveHereOff?.disabled, moveHereOff?.description], [true, 'The room can move only while the storage PC is on']);

  const otherSession = buildSessionMenu({ session: room.sessions[0], room, me: 'park', actions: { mention: record('mention'), copy: record('copy'), removeSession: record('removeSession') } });
  assert.deepEqual(labels(otherSession), ['Mention in message', 'Copy name'], 'neither creator nor owner: no removal');
});

// ---------------------------------------------------------------- AC-3: one shared module

test('FR-MSG-019 AC-3: panel buttons and menus call the same functions from messengerActions', () => {
  const direct = /messengerApi\.(leave|removeMember|transfer|continueRoom|inviteCode|removeContact|addParticipant)\(/;
  for (const file of ['MembersPanel.tsx', 'ContactsDialog.tsx', 'RoomList.tsx', 'MessengerWindow.tsx', 'RoomView.tsx']) {
    assert.doesNotMatch(source(file), direct, `${file} does not call those messengerApi actions itself`);
    assert.match(source(file), /messengerActions/, `${file} uses the shared actions`);
  }
  assert.match(source('messengerActions.ts'), /export const messengerActions = createMessengerActions\(/);
});

test('FR-MSG-019 AC-3: the shared actions confirm destructive steps and call the API only when confirmed', async () => {
  const calls: string[] = [];
  const api = fakeApi(calls);
  const asked: string[] = [];
  let answer = false;
  const actions = createMessengerActions({ api, confirm: (message) => { asked.push(message); return answer; }, copy: async (text) => { calls.push(`copy:${text}`); } });

  assert.equal(await actions.leaveRoom({ id: 'r1', name: 'Login API' }), false);
  assert.equal(await actions.removePerson('r1', 'kim'), false);
  assert.equal(await actions.transferRoom('r1', 'kim'), false);
  assert.equal(await actions.removeContact({ name: 'park' }), false);
  assert.deepEqual(calls, [], 'nothing is sent when the confirmation is declined');
  assert.deepEqual(asked, [
    'Leave Login API? The contacts you made in it stay.',
    'Remove kim from the room? Their sessions leave too.',
    "Move this room to kim's PC? The history and the last sequence number go with it.",
    'Remove park from contacts? The peer link and the key given to that PC go too.',
  ]);

  answer = true;
  await actions.leaveRoom({ id: 'r1', name: 'Login API' });
  await actions.transferRoom('r1', 'kim');
  await actions.copyInviteCode('r1');
  await actions.markRoomRead('r1');
  assert.deepEqual(calls, ['leave:r1', 'transfer:r1,kim', 'inviteCode:r1', 'copy:bgi1.x', 'room:r1', 'markRead:r1,42']);
});

test('FR-MSG-019 AC-3 / FR-MSG-014 AC-1: removing a contact tells the caller it was confirmed before the call, and not when declined', async () => {
  const calls: string[] = [];
  let answer = false;
  const actions = createMessengerActions({ api: fakeApi(calls), confirm: () => answer, copy: async () => undefined });
  assert.equal(await actions.removeContact({ name: 'park' }, () => calls.push('confirmed')), false);
  assert.equal(calls.length, 0, 'declined: neither the hook nor the call');
  answer = true;
  assert.equal(await actions.removeContact({ name: 'park' }, () => calls.push('confirmed')), true);
  assert.deepEqual(calls, ['confirmed', 'removeContact:park']);
});

// ---------------------------------------------------------------- AC-4: session removal asks

test('FR-MSG-019 AC-4: taking a session out of a room asks first, from the panel and from the menu alike', async () => {
  const calls: string[] = [];
  const asked: string[] = [];
  let answer = false;
  const api = fakeApi(calls);
  const actions = createMessengerActions({ api, confirm: (message) => { asked.push(message); return answer; }, copy: async () => undefined });
  const target = session('hong', 'k1', 'api-server');
  assert.equal(await actions.removeSession('r1', target), false);
  assert.deepEqual(calls, []);
  answer = true;
  assert.equal(await actions.removeSession('r1', target), true);
  assert.deepEqual(calls, ['removeMember:r1,hong::k1']);
  assert.deepEqual(asked, ['Take api-server out of the room?', 'Take api-server out of the room?']);

  const panel = source('MembersPanel.tsx');
  assert.match(panel, /messengerActions\.removeSession\(/, 'the panel button takes the confirming path');
  assert.doesNotMatch(panel, /removeMember\(room\.id, session\.id\)/, 'no unconfirmed removal is left in the panel');
});

// ---------------------------------------------------------------- AC-5: browser menu kept

test('FR-MSG-019 AC-5: text fields keep the browser menu; only a press on the list itself is empty space', () => {
  assert.equal(keepsBrowserMenu({ tagName: 'INPUT' }), true);
  assert.equal(keepsBrowserMenu({ tagName: 'TEXTAREA' }), true);
  assert.equal(keepsBrowserMenu({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(keepsBrowserMenu({ tagName: 'DIV' }), false);
  assert.equal(keepsBrowserMenu(null), true);
  const list = { tagName: 'DIV' };
  assert.equal(isEmptySpacePress(list, list), true);
  assert.equal(isEmptySpacePress({ tagName: 'BUTTON' }, list), false);
});

test('FR-MSG-019 AC-5: the search box, the composer, day dividers and the empty log carry no app menu', () => {
  assert.doesNotMatch(source('Composer.tsx'), /onContextMenu/);
  const view = source('RoomView.tsx');
  for (const line of view.split('\n').filter((candidate) => /msgr-day-sep|className="msgr-log"|msgr-empty/.test(candidate))) {
    assert.doesNotMatch(line, /onContextMenu|menu\.trigger/, line.trim());
  }
  const list = source('RoomList.tsx');
  const search = list.slice(list.indexOf('className="msgr-search"') - 200, list.indexOf('className="msgr-search"') + 400);
  assert.doesNotMatch(search, /onContextMenu|menu\.trigger/);
});

// ---------------------------------------------------------------- AC-6: public rows

test('FR-MSG-019 AC-6: a public room row opens a menu with only Join, Request to join or Cancel request', () => {
  const { calls, record } = recorder();
  const handlers = { onJoin: record('join'), onCancel: record('cancel') };
  const join = buildPublicRoomMenu({ action: 'join', joinMode: 'open', hostNode: 'kim', ...handlers });
  const request = buildPublicRoomMenu({ action: 'request', joinMode: 'approve', hostNode: 'kim', ...handlers });
  const waiting = buildPublicRoomMenu({ action: 'waiting', joinMode: 'approve', hostNode: 'kim', ...handlers });
  assert.deepEqual([labels(join), labels(request), labels(waiting)], [['Join'], ['Request to join'], ['Cancel request']]);
  for (const items of [join, request, waiting]) (items[0] as Action).onClick?.();
  assert.deepEqual(calls, ['join', 'join', 'cancel']);

  const off = buildPublicRoomMenu({ action: 'hostOff', joinMode: 'approve', hostNode: 'kim', ...handlers });
  assert.deepEqual(off.map((item) => [(item as Action).label, (item as Action).disabled, (item as Action).description]), [["Request to join", true, "kim's PC is off, so you cannot join now"]]);
});

// ---------------------------------------------------------------- AC-7: keyboard

test('FR-MSG-019 AC-7: Up and Down move between messages and stop at the ends', () => {
  assert.equal(nextMessageIndex(null, 5, 'ArrowUp'), 3, 'the newest message holds the focus first');
  assert.equal(nextMessageIndex(null, 5, 'ArrowDown'), 4);
  assert.equal(nextMessageIndex(2, 5, 'ArrowUp'), 1);
  assert.equal(nextMessageIndex(2, 5, 'ArrowDown'), 3);
  assert.equal(nextMessageIndex(0, 5, 'ArrowUp'), 0);
  assert.equal(nextMessageIndex(4, 5, 'ArrowDown'), 4);
  assert.equal(nextMessageIndex(null, 0, 'ArrowDown'), null);
});

test('FR-MSG-019 AC-7: messages take the focus in the log and open their menu from the keyboard', () => {
  const view = source('RoomView.tsx');
  assert.match(view, /nextMessageIndex\(/, 'the log moves the focus with Up and Down');
  assert.match(view, /tabIndex/, 'messages are focusable');
  assert.match(source('MessageItem.tsx'), /rowProps/, 'a message line takes the focus and menu props');
});

// ---------------------------------------------------------------- AC-8: catalogs

test('FR-MSG-019 AC-8: every new menu string is in the en and ko catalogs under the same key', () => {
  const menuKeys = Object.keys(en).filter((key) => key.startsWith('messenger.menu.'));
  assert.ok(menuKeys.length > 0, 'the menu strings live under messenger.menu.*');
  for (const key of [...menuKeys, 'messenger.members.removeSessionConfirm']) {
    assert.equal(typeof en[key], 'string', `${key} in en`);
    assert.equal(typeof ko[key], 'string', `${key} in ko`);
  }
  assert.deepEqual(Object.keys(ko).filter((key) => key.startsWith('messenger.menu.')).sort(), menuKeys.sort());
});

test('FR-MSG-019 AC-8: the menus speak the installed language, not text written into the code', () => {
  installCatalog('ko', ko);
  try {
    const { record } = recorder();
    const items = buildRoomMenu({ summary, detail: null, me: 'hong', connected: new Set(), actions: roomActions(record) });
    assert.deepEqual(labels(items).slice(0, 2), [ko['messenger.menu.open'], ko['messenger.menu.markRead']]);
    assert.deepEqual(labels(buildEmptySpaceMenu({ newRoom: record('n'), addContact: record('a'), pasteCode: record('p') })), [
      ko['messenger.menu.newRoom'], ko['messenger.menu.addContact'], ko['messenger.menu.pasteCode'],
    ]);
  } finally {
    installCatalog('en', en);
  }
});

// AC-9 (re-sealing the terminal consumer manifest before commit) is a release step on the
// host after merging, not behaviour a unit test can observe; see the run report.
