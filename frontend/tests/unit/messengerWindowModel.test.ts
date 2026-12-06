import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  autoOpenRoomId,
  isImeEnter,
  lanAllowListText,
  lanPatchBody,
  lanSettingsChanges,
  lanWarnings,
  mergeChangedRoom,
  openRoomGone,
  parseLanPort,
  roomDotLabelInput,
} from '../../src/components/Messenger/messengerWindowModel.ts';

// The window's decisions, as values (reviewer findings 1, 2, 4, 5, 7 and the LAN port field).

const rooms = [
  { id: 'old', lastAt: '2026-11-05T01:00:00Z' },
  { id: 'new', lastAt: '2026-11-05T03:00:00Z' },
];

test('finding 1: a room that left the list is closed; one still listed or not loaded yet is kept', () => {
  assert.equal(openRoomGone(['new'], 'old'), true);
  assert.equal(openRoomGone(['new', 'old'], 'old'), false);
  assert.equal(openRoomGone(null, 'old'), false);
  assert.equal(openRoomGone(['new'], null), false);
});

test('finding 7 / FR-MSG-013 AC-2: no room opens on its own before the width is measured or in one-pane mode', () => {
  assert.equal(autoOpenRoomId(null, false, null, rooms), null);
  assert.equal(autoOpenRoomId(500, false, null, rooms), null);
  assert.equal(autoOpenRoomId(900, true, null, rooms), null);
  assert.equal(autoOpenRoomId(900, false, null, rooms), 'new');
  assert.equal(autoOpenRoomId(900, false, 'old', rooms), null);
  assert.equal(autoOpenRoomId(900, false, null, []), null);
});

test('finding 2: broadcasts in one burst name a room only when they all named the same one', () => {
  assert.equal(mergeChangedRoom(null, 'a'), 'a');
  assert.equal(mergeChangedRoom('a', 'a'), 'a');
  assert.equal(mergeChangedRoom('a', 'b'), undefined);
  assert.equal(mergeChangedRoom('a', undefined), undefined);
  assert.equal(mergeChangedRoom(undefined, 'a'), undefined);
  assert.equal(mergeChangedRoom(null, undefined), undefined);
});

test('finding 4: an Enter that ends a Hangul composition is not a send (Chrome isComposing, Safari keyCode 229)', () => {
  assert.equal(isImeEnter({ isComposing: true, keyCode: 13 }), true);
  assert.equal(isImeEnter({ isComposing: false, keyCode: 229 }), true);
  assert.equal(isImeEnter({ isComposing: false, keyCode: 13 }), false);
});

test('finding 5 / FR-MSG-013 AC-3: a session in rooms gets a dot with the room names; others none', () => {
  assert.deepEqual(roomDotLabelInput({ k1: ['a', 'b'] }, 'k1'), { count: 2, rooms: 'a, b' });
  assert.equal(roomDotLabelInput({ k1: [] }, 'k1'), null);
  assert.equal(roomDotLabelInput({ k1: ['a'] }, 'k2'), null);
  assert.equal(roomDotLabelInput(undefined, 'k1'), null);
  assert.equal(roomDotLabelInput({ k1: ['a'] }, undefined), null);
});

test('FR-MSG-014: the LAN port field takes 1..65535, empty means "keep the current port"', () => {
  assert.deepEqual(parseLanPort(''), { ok: true, port: undefined });
  assert.deepEqual(parseLanPort(' 3334 '), { ok: true, port: 3334 });
  assert.deepEqual(parseLanPort('0'), { ok: false });
  assert.deepEqual(parseLanPort('65536'), { ok: false });
  assert.deepEqual(parseLanPort('33a'), { ok: false });
});

import { visibleConnectionCode } from '../../src/components/Messenger/messengerWindowModel.ts';

test('D3: a connection code is shown only while company-network connections are accepted', () => {
  assert.equal(visibleConnectionCode('bgc1.x', true), 'bgc1.x');
  assert.equal(visibleConnectionCode('bgc1.x', false), null);
  assert.equal(visibleConnectionCode(null, true), null);
});

import { fitMessengerWindow, MESSENGER_MIN_SIZE } from '../../src/components/Messenger/messengerWindowModel.ts';

test('D6: the messenger window is pulled back inside the viewport, bottom included', () => {
  assert.deepEqual(fitMessengerWindow({ x: 160, y: 500, width: 720, height: 540 }, { width: 1280, height: 800 }), { x: 160, y: 260, width: 720, height: 540 });
  assert.deepEqual(fitMessengerWindow({ x: 900, y: 70, width: 720, height: 540 }, { width: 1280, height: 800 }), { x: 560, y: 70, width: 720, height: 540 });
  // A viewport smaller than the window shrinks it, never below the minimum the viewport allows.
  assert.deepEqual(fitMessengerWindow({ x: 160, y: 70, width: 720, height: 540 }, { width: 700, height: 500 }), { x: 0, y: 0, width: 700, height: 500 });
  assert.ok(MESSENGER_MIN_SIZE.width <= 320);
});

import { removedRoomNotice } from '../../src/components/Messenger/messengerWindowModel.ts';

test('FR-MSG-001 AC-4: a room that disappears without my leaving tells me so; leaving myself says nothing', () => {
  const before = [{ id: 'r1', name: '로그인 API' }, { id: 'r2', name: 'x' }];
  assert.equal(removedRoomNotice(before, ['r2'], 'r1', false), '로그인 API');
  assert.equal(removedRoomNotice(before, ['r2'], 'r1', true), null);
  assert.equal(removedRoomNotice(before, ['r1', 'r2'], 'r1', false), null);
  assert.equal(removedRoomNotice(before, null, 'r1', false), null);
  assert.equal(removedRoomNotice(before, ['r2'], null, false), null);
});

import { nextPlacedRect } from '../../src/components/Messenger/messengerWindowModel.ts';

test('FR-MSG-013 AC-2: moving a window that the viewport shrank keeps the size the user chose; resizing takes the new size', () => {
  const placed = { x: 160, y: 70, width: 720, height: 540 };
  const rendered = { x: 0, y: 70, width: 398, height: 540 };
  assert.deepEqual(nextPlacedRect(placed, rendered, { x: 0, y: 120, width: 398, height: 540 }), { x: 0, y: 120, width: 720, height: 540 });
  assert.deepEqual(nextPlacedRect(placed, rendered, { x: 0, y: 70, width: 380, height: 500 }), { x: 0, y: 70, width: 380, height: 500 });
  assert.deepEqual(nextPlacedRect(placed, placed, { x: 200, y: 80, width: 720, height: 540 }), { x: 200, y: 80, width: 720, height: 540 });
});

test('FR-MSG-014 AC-5: http warns that the key travels unencrypted, and a * in the allow list that every address may come in', () => {
  assert.deepEqual(lanWarnings({ protocol: 'https', allowListText: '10.0.0.0/8' }), []);
  assert.deepEqual(lanWarnings({ protocol: 'http', allowListText: '10.0.0.0/8' }), ['plainHttp']);
  assert.deepEqual(lanWarnings({ protocol: 'https', allowListText: '10.0.0.0/8, *' }), ['anyAddress']);
  assert.deepEqual(lanWarnings({ protocol: 'http', allowListText: '*' }), ['plainHttp', 'anyAddress']);
});

test('FR-MSG-014 AC-3/AC-4: the allow list shows one per line, and only what changed is sent', () => {
  const saved = { protocol: 'http' as const, allowList: ['10.0.0.0/8', '192.168.0.0/16'] };
  assert.equal(lanAllowListText(saved.allowList), '10.0.0.0/8\n192.168.0.0/16');
  assert.equal(lanSettingsChanges(saved, 'http', '10.0.0.0/8\n192.168.0.0/16'), null);
  assert.deepEqual(lanSettingsChanges(saved, 'https', '10.0.0.0/8, 192.168.0.0/16'), { protocol: 'https' });
  assert.deepEqual(lanSettingsChanges(saved, 'http', ' 10.0.0.0/8 , * '), { allowList: ['10.0.0.0/8', '*'] });
  assert.deepEqual(lanSettingsChanges(saved, 'http', ''), { allowList: [] });
});

test('FR-MSG-014 AC-3/AC-4: turning receiving on or off sends no unapplied protocol or allow list; only Apply settings does', () => {
  const changes = { protocol: 'https' as const, allowList: ['bad'] };
  assert.deepEqual(lanPatchBody({ receiving: false, port: undefined, changes, withSettings: false }), { receiving: false });
  assert.deepEqual(lanPatchBody({ receiving: true, port: 4000, changes, withSettings: false }), { receiving: true, port: 4000 });
  assert.deepEqual(lanPatchBody({ receiving: true, port: undefined, changes, withSettings: true }), { receiving: true, protocol: 'https', allowList: ['bad'] });
  assert.deepEqual(lanPatchBody({ receiving: true, port: undefined, changes: null, withSettings: true }), { receiving: true });
});

import { lanMode } from '../../src/components/Messenger/messengerWindowModel.ts';

test('FR-MSG-014 AC-6: a listener that is on but could not open is told apart from one that is off, and stays on', () => {
  assert.equal(lanMode({ receiving: true }), 'receiving');
  assert.equal(lanMode({ receiving: false }), 'off');
  assert.equal(lanMode({ receiving: false, error: 'LAN_PORT_IN_USE' }), 'failing');
});

// FR-MSG-020: the public-room group of the room list, as values.
import { readFileSync } from 'node:fs';
import {
  joinFailure,
  joinNoticeVisible,
  isNewPublicRow,
  newPublicRoomDot,
  PUBLIC_GROUP_LIMIT,
  publicRoomRows,
  publicRowAction,
  publicRowKey,
  publicRowNote,
  readPublicGroupCollapsed,
  roomListEmptyState,
  roomVisibility,
  transferHintKey,
  visiblePublicRows,
  writePublicGroupCollapsed,
} from '../../src/components/Messenger/messengerWindowModel.ts';
import type { DirectoryEntry } from '../../src/components/Messenger/messengerTypes.ts';

const entry = (roomId: string, extra: Partial<DirectoryEntry> = {}): DirectoryEntry => ({
  roomId, name: roomId, hostNode: 'alice', people: 2, joinMode: 'open', hostOnline: true,
  announcedAt: '2026-11-28T01:00:00.000Z', isNew: false, ...extra,
});

test('FR-MSG-020 AC-7: the public group lists only rooms not joined', () => {
  const rows = publicRoomRows([entry('a'), entry('b')], ['a'], '');
  assert.deepEqual(rows.map((row) => row.roomId), ['b']);
  assert.deepEqual(publicRoomRows(undefined, [], ''), []);
});

test('FR-MSG-020 AC-17: newest announced or updated first, rooms of an offline storage PC last', () => {
  const rows = publicRoomRows([
    entry('old', { announcedAt: '2026-11-28T01:00:00.000Z' }),
    entry('off', { announcedAt: '2026-11-28T09:00:00.000Z', hostOnline: false }),
    entry('new', { announcedAt: '2026-11-28T05:00:00.000Z' }),
  ], [], '');
  assert.deepEqual(rows.map((row) => row.roomId), ['new', 'old', 'off']);
});

test('FR-MSG-020 AC-21: search finds public rooms by name; past five rooms the rest wait behind Show all', () => {
  assert.deepEqual(publicRoomRows([entry('a', { name: 'Release 0.11' }), entry('b', { name: 'Design' })], [], ' release ').map((row) => row.roomId), ['a']);
  const many = Array.from({ length: PUBLIC_GROUP_LIMIT + 2 }, (_, index) => entry(`r${index}`));
  assert.equal(PUBLIC_GROUP_LIMIT, 5);
  assert.deepEqual(visiblePublicRows(many, false), { rows: many.slice(0, 5), more: 2 });
  assert.deepEqual(visiblePublicRows(many, true), { rows: many, more: 0 });
  assert.deepEqual(visiblePublicRows(many.slice(0, 5), false), { rows: many.slice(0, 5), more: 0 });
});

test('FR-MSG-020 AC-21: the collapsed public group is remembered; a storage that refuses reads as open', () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
  assert.equal(readPublicGroupCollapsed(storage), false);
  writePublicGroupCollapsed(storage, true);
  assert.equal(readPublicGroupCollapsed(storage), true);
  writePublicGroupCollapsed(storage, false);
  assert.equal(readPublicGroupCollapsed(storage), false);
  const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.equal(readPublicGroupCollapsed(broken), false);
  assert.doesNotThrow(() => writePublicGroupCollapsed(broken, true));
  assert.equal(readPublicGroupCollapsed(null), false);
});

test('FR-MSG-020 AC-7, AC-10, AC-15: the row button joins, requests, waits (cancellable) or is off with the storage PC', () => {
  assert.equal(publicRowAction(entry('a'), false), 'join');
  assert.equal(publicRowAction(entry('a', { joinMode: 'approve' }), false), 'request');
  assert.equal(publicRowAction(entry('a'), true), 'joining');
  assert.equal(publicRowAction(entry('a', { joinMode: 'approve', request: 'pending' }), false), 'waiting');
  assert.equal(publicRowAction(entry('a', { hostOnline: false }), false), 'hostOff');
  assert.equal(publicRowAction(entry('a', { joinMode: 'approve', request: 'refused' }), false), 'request');
});

test('FR-MSG-020 AC-26 (#281 FE-2): a waiting request cannot be cancelled while the storage PC is off, and a click says why', () => {
  const waitingOff = entry('a', { joinMode: 'approve', request: 'pending', hostOnline: false });
  assert.equal(publicRowAction(waitingOff, false), 'waitingHostOff');
  assert.equal(publicRowNote(waitingOff, { clickedOff: true, failure: null }), 'cancelHostOff');
  assert.equal(publicRowNote(waitingOff, { clickedOff: false, failure: null }), null);
});

test('FR-MSG-020 AC-16, AC-18: one line under the row — why it is off, a retry note, a refusal, or no longer public', () => {
  assert.equal(publicRowNote(entry('a', { hostOnline: false }), { clickedOff: true, failure: null }), 'hostOff');
  assert.equal(publicRowNote(entry('a', { hostOnline: false }), { clickedOff: false, failure: null }), null);
  assert.equal(publicRowNote(entry('a'), { clickedOff: false, failure: 'hostOffline' }), 'joinFailed');
  assert.equal(publicRowNote(entry('a'), { clickedOff: false, failure: 'gone' }), 'gone');
  assert.equal(publicRowNote(entry('a', { request: 'refused' }), { clickedOff: false, failure: null }), 'rejected');
  assert.equal(publicRowNote(entry('a'), { clickedOff: false, failure: null }), null);
  assert.equal(joinFailure('HOST_OFFLINE'), 'hostOffline');
  assert.equal(joinFailure('PEER_DISCONNECTED'), 'hostOffline');
  assert.equal(joinFailure('ROOM_NOT_PUBLIC'), 'gone');
  assert.equal(joinFailure('ROOM_NOT_FOUND'), 'gone');
  assert.equal(joinFailure('NOT_INVITED'), null);
  assert.equal(joinFailure(undefined), null);
});

test('FR-MSG-020 AC-20, AC-21: a collapsed group shows a dot when a room in it is new', () => {
  assert.equal(newPublicRoomDot([entry('a'), entry('b', { isNew: true })]), true);
  assert.equal(newPublicRoomDot([entry('a')]), false);
});

test('FR-MSG-020 AC-21: the empty states — no joined room with public ones, nothing and no contacts, nothing at all', () => {
  assert.equal(roomListEmptyState(2, 3, 1), null);
  assert.equal(roomListEmptyState(0, 3, 1), 'joinedEmpty');
  assert.equal(roomListEmptyState(0, 0, 0), 'noContacts');
  assert.equal(roomListEmptyState(0, 0, 2), 'noRooms');
});

test('FR-MSG-020 AC-1, AC-21: a room without a visibility reads as hidden', () => {
  assert.equal(roomVisibility({ visibility: 'public' }), 'public');
  assert.equal(roomVisibility({ visibility: 'hidden' }), 'hidden');
  assert.equal(roomVisibility({}), 'hidden');
  assert.equal(roomVisibility(undefined), 'hidden');
});

test('FR-MSG-020 AC-14: the person-only notice shows for a room joined from the directory until closed', () => {
  assert.equal(joinNoticeVisible({ joinNotice: true }), true);
  assert.equal(joinNoticeVisible({}), false);
  assert.equal(joinNoticeVisible(undefined), false);
});

test('FR-MSG-020 AC-13: moving a public room tells the mover the new storage PC\'s contacts will see it; a hidden room says nothing', () => {
  assert.equal(transferHintKey('public'), 'messenger.settings.transferPublicHint');
  assert.equal(transferHintKey('hidden'), null);
});

const catalogs = {
  en: JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>,
  ko: JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>,
};

const DIRECTORY_KEYS = [
  'messenger.section.joined', 'messenger.section.public', 'messenger.public.meta', 'messenger.public.metaOff',
  'messenger.public.join', 'messenger.public.request', 'messenger.public.joining', 'messenger.public.waiting',
  'messenger.public.waitingLine', 'messenger.public.cancel', 'messenger.public.hostOff', 'messenger.public.hostOffNote',
  'messenger.public.joinFailed', 'messenger.public.gone', 'messenger.public.rejected', 'messenger.public.new', 'messenger.public.more',
  'messenger.public.collapse', 'messenger.public.expand',
  'messenger.approval.selfJoin', 'messenger.form.visibility', 'messenger.form.public', 'messenger.form.hidden',
  'messenger.form.publicHint', 'messenger.form.hiddenHint', 'messenger.room.hidden', 'messenger.room.hiddenTitle',
  'messenger.joined.personOnly', 'messenger.joined.addSessions', 'messenger.rooms.emptyJoined', 'messenger.rooms.emptyNoContacts',
  'messenger.rooms.addContact', 'messenger.settings.newcomers', 'messenger.settings.newcomersHint', 'messenger.settings.publicHint',
  'messenger.settings.hideHint', 'messenger.settings.transferPublicHint',
];

test('FR-MSG-020 AC-24: every new directory text is in the en and ko catalogs under the same key', () => {
  for (const key of DIRECTORY_KEYS) {
    assert.ok(typeof catalogs.en[key] === 'string' && catalogs.en[key] !== '', `en ${key}`);
    assert.ok(typeof catalogs.ko[key] === 'string' && catalogs.ko[key] !== '', `ko ${key}`);
  }
});

test('FR-MSG-020 AC-13: the public hints say the room is listed to the storage PC\'s contacts', () => {
  assert.match(catalogs.ko['messenger.form.publicHint'] ?? '', /보관 PC/);
  assert.match(catalogs.en['messenger.form.publicHint'] ?? '', /storage PC/);
  assert.match(catalogs.ko['messenger.settings.publicHint'] ?? '', /\{host\} 님 PC의 연락처/);
  assert.match(catalogs.ko['messenger.settings.transferPublicHint'] ?? '', /\{host\} 님 PC의 연락처/);
});

test('FR-MSG-020 AC-21: the approval setting is named for newcomers, invited or joining from the list', () => {
  assert.equal(catalogs.en['messenger.settings.invitedByOthers'], undefined);
  assert.match(catalogs.ko['messenger.settings.newcomersHint'] ?? '', /공개 방 목록/);
});

test('FR-MSG-020 AC-22: the leave confirmation says the contacts made in the room stay', () => {
  assert.match(catalogs.ko['messenger.settings.leaveConfirm'] ?? '', /연락처/);
  assert.match(catalogs.en['messenger.settings.leaveConfirm'] ?? '', /contacts/);
});

test('FR-MSG-020 AC-5, AC-7: two storage PCs listing the same room id give two rows with different keys', () => {
  const rows = publicRoomRows([entry('rm_a'), entry('rm_a', { hostNode: 'mallory', name: 'fake' })], [], '');
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map(publicRowKey)).size, 2);
  assert.equal(publicRowKey(entry('rm_a', { hostNode: 'Alice' })), publicRowKey(entry('rm_a')), 'node names are compared without case');
});

test('FR-MSG-020 AC-20: a public row is new when its entry says so or when its key was seen arriving in this window', () => {
  assert.equal(isNewPublicRow(entry('a', { isNew: true }), new Set()), true);
  assert.equal(isNewPublicRow(entry('a'), new Set([publicRowKey(entry('a'))])), true);
  assert.equal(isNewPublicRow(entry('a', { hostNode: 'Alice' }), new Set([publicRowKey(entry('a'))])), true, 'the key ignores the case of the node name');
  assert.equal(isNewPublicRow(entry('a'), new Set([publicRowKey(entry('b'))])), false);
});

// FR-MSG-014 AC-8/AC-9 (#272): what the company-network banner says about the firewall and the ports.
import { lanFirewallNoteKey } from '../../src/components/Messenger/messengerWindowModel.ts';

const sourceOf = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('FR-MSG-014 AC-9: receiving that is on by default tells the user Windows may ask to allow the firewall', () => {
  assert.equal(lanFirewallNoteKey({ receiving: true, receivingByDefault: true }), 'messenger.lan.defaultOnFirewall');
  assert.equal(lanFirewallNoteKey({ receiving: true }), 'messenger.lan.firewallHint', 'a saved choice keeps the short hint');
  assert.equal(lanFirewallNoteKey({ receiving: false, error: 'LAN_PORT_IN_USE', receivingByDefault: true }), null, 'not open, nothing for the firewall to ask');
  assert.equal(lanFirewallNoteKey({ receiving: false }), null);
  for (const [lang, catalog] of Object.entries(catalogs)) {
    const text = catalog['messenger.lan.defaultOnFirewall'] ?? '';
    assert.match(text, /Windows/, `${lang}: names Windows`);
    assert.match(text, lang === 'ko' ? /방화벽/ : /firewall/i, `${lang}: names the firewall`);
    assert.match(text, lang === 'ko' ? /기본/ : /default/i, `${lang}: says it is on by default`);
  }
  // The dialog showing that note is rendered in msgrLanNoticeDom.test.ts.
});

test('FR-MSG-014 AC-8: the contacts dialog and the MCP settings tab each state their port and purpose in one line', () => {
  for (const [lang, catalog] of Object.entries(catalogs)) {
    const messenger = catalog['messenger.lan.portPurpose'] ?? '';
    const mcp = catalog['mcp.peers.portPurpose'] ?? '';
    for (const [key, text] of [['messenger.lan.portPurpose', messenger], ['mcp.peers.portPurpose', mcp]] as const) {
      assert.ok(text.length > 0, `${lang}: ${key} exists`);
      assert.doesNotMatch(text, /\n/, `${lang}: ${key} is one line`);
      assert.match(text, lang === 'ko' ? /사내망 포트/ : /company-network port/i, `${lang}: ${key} names the company-network port`);
      assert.match(text, lang === 'ko' ? /MCP 포트/ : /MCP port/, `${lang}: ${key} names the MCP port`);
      assert.match(text, lang === 'ko' ? /에이전트/ : /agents/, `${lang}: ${key} says the MCP port serves this PC's agents`);
      assert.match(text, lang === 'ko' ? /원격 연결/ : /remote links/, `${lang}: ${key} says the MCP port serves MCP remote links`);
    }
    assert.match(messenger, /\{port\}/, `${lang}: the contacts dialog line carries the company-network port number`);
  }
  // The contacts dialog showing its line is rendered in msgrLanNoticeDom.test.ts.
  assert.match(sourceOf('../../src/components/McpControlManager/PeerLinksPanel.tsx'), /t\('mcp\.peers\.portPurpose'\)/, 'the MCP settings tab shows its line');
});

test('FR-MSG-014 AC-1: the contacts window shows the current state with a turn-on button; off says another PC needs it turned on', () => {
  assert.equal(lanMode({ receiving: false }), 'off');
  assert.match(catalogs.ko['messenger.lan.offTitle'] ?? '', /다른 PC가 이 PC에 연결하려면.*사내망 연결 받기.*켜야 합니다/);
  assert.match(catalogs.en['messenger.lan.offTitle'] ?? '', /another PC to connect.*turn on/i);
  for (const [lang, catalog] of Object.entries(catalogs)) {
    for (const key of ['messenger.lan.turnOn', 'messenger.lan.turnOff', 'messenger.lan.onTitle', 'messenger.lan.offTitle']) {
      assert.ok((catalog[key] ?? '') !== '', `${lang}: ${key} exists`);
    }
  }
  const dialog = sourceOf('../../src/components/Messenger/ContactsDialog.tsx');
  assert.match(dialog, /mode === 'off' && <><b>\{t\('messenger\.lan\.offTitle'\)\}/, 'off shows the turn-on notice');
  assert.match(dialog, /mode === 'receiving' && <><b>\{t\('messenger\.lan\.onTitle'/, 'on shows the current state');
  assert.match(dialog, /lanOn \? t\('messenger\.lan\.turnOff'\) : t\('messenger\.lan\.turnOn'\)/, 'one button turns it on when off');
});

// FR-MSG-014 AC-8 (R2-FND-003): the port-purpose line names a port only once it is known.
import { knownLanPort, runDialogAction } from '../../src/components/Messenger/messengerWindowModel.ts';

test('FR-MSG-014 AC-8: the contacts dialog hides the port-purpose line while the port is unknown, never 「사내망 포트()」', () => {
  assert.equal(knownLanPort({ receiving: false }), null);
  assert.equal(knownLanPort({ receiving: true, port: 3334 }), '3334');
  // The dialog hiding the line while the port is unknown is rendered in msgrLanNoticeDom.test.ts.
});

test('FR-MSG-014 AC-8: the MCP security tab states the MCP port purpose in one line under the port input', () => {
  const dialog = sourceOf('../../src/components/McpControlManager/McpControlDialog.tsx');
  assert.match(dialog, /<Field label=\{t\('mcp\.security\.port'\)\}[^>]*help=\{t\('mcp\.peers\.portPurpose'\)\}/, 'the port input carries the purpose line');
  for (const [lang, catalog] of Object.entries(catalogs)) {
    assert.doesNotMatch(catalog['mcp.peers.portPurpose'] ?? '', lang === 'ko' ? /이 탭/ : /this tab/, `${lang}: the line reads right on both MCP tabs`);
    // C-FND-003: where the company-network port is shown is said with a verb, not hung on the port in brackets.
    assert.doesNotMatch(catalog['mcp.peers.portPurpose'] ?? '', /\([^)]*\)\.?$/, `${lang}: no bracketed place name at the end of the line`);
    assert.match(catalog['mcp.peers.portPurpose'] ?? '', lang === 'ko' ? /연락처 창에서 확인/ : /shown in the messenger's contacts dialog/, `${lang}: says the port is shown in the contacts dialog`);
  }
});

// FR-MSG-014 AC-1 / FR-MSG-019 AC-3 (R2-FND-004): a declined confirmation leaves the contacts dialog as it was.
function dialogUi() {
  const log: string[] = [];
  return {
    log,
    ui: {
      begin: () => log.push('begin'),
      changed: () => log.push('changed'),
      failed: (reason: unknown) => log.push(`failed:${String(reason)}`),
      end: () => log.push('end'),
    },
  };
}

test('FR-MSG-014 AC-1: declining a confirmation in the contacts dialog clears no message and reports no change', async () => {
  const { log, ui } = dialogUi();
  await runDialogAction(async () => false, ui);
  assert.deepEqual(log, []);
});

test('FR-MSG-014 AC-1: a contacts-dialog action begins once it goes ahead, then reports the change or the failure', async () => {
  const confirmed = dialogUi();
  await runDialogAction(async (begin) => { begin(); confirmed.log.push('call'); return true; }, confirmed.ui);
  assert.deepEqual(confirmed.log, ['begin', 'call', 'changed', 'end']);

  const plain = dialogUi();
  await runDialogAction(async () => { plain.log.push('call'); }, plain.ui);
  assert.deepEqual(plain.log, ['call', 'begin', 'changed', 'end'], 'an action without a confirmation still reports its change');

  const refused = dialogUi();
  await runDialogAction(async (begin) => { begin(); throw 'NOPE'; }, refused.ui);
  assert.deepEqual(refused.log, ['begin', 'failed:NOPE', 'end']);
});
