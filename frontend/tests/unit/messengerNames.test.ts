// FR-MSG-021: names this server shows for rooms and people, and the menu items that set them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { installCatalog } from '../../src/i18n/i18n.ts';
import type { ContextMenuItem } from '../../src/components/ContextMenu/ContextMenu.tsx';
import { buildContactMenu, buildPersonMenu, buildRoomMenu } from '../../src/components/Messenger/messengerContextMenu.ts';
import { checkLabel, memberDisplayName, personDisplayName, personDisplayText, personLabel, roomDisplayName, type MessengerLabels } from '../../src/components/Messenger/messengerNames.ts';
import { buildPickerModel } from '../../src/components/Messenger/mentionPicker.ts';
import { senderView } from '../../src/components/Messenger/messengerModel.ts';
import type { Room } from '../../src/components/Messenger/messengerTypes.ts';

const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as Record<string, string>;
installCatalog('en', readJson('../../public/locales/messages.en.json'));

type Action = { label: string; onClick?: () => void };
const isSeparator = (item: ContextMenuItem) => 'separator' in item && item.separator === true;
const labelsOf = (items: ContextMenuItem[]) => items.map((item) => (isSeparator(item) ? '---' : (item as Action).label));
const find = (items: ContextMenuItem[], label: string) => items.find((item) => !isSeparator(item) && (item as Action).label === label) as Action | undefined;

const names: MessengerLabels = { rooms: { r1: '결제 리뷰' }, people: { hong_pc: '김팀장' } };

test('FR-MSG-021 AC-1 AC-2: a saved name replaces the room name and the person name; others stay', () => {
  assert.equal(roomDisplayName(names, 'r1', 'Login API'), '결제 리뷰');
  assert.equal(roomDisplayName(names, 'r2', 'Other'), 'Other');
  assert.equal(personLabel(names, 'Hong_PC'), '김팀장', 'matched without case');
  assert.equal(personDisplayName(names, 'hong_pc'), '김팀장');
  assert.equal(personDisplayName(names, 'kim'), 'kim');
  assert.equal(personLabel(names, 'kim'), null);
  assert.equal(personDisplayText(names, 'hong_pc'), '김팀장 (hong_pc)');
  assert.equal(personDisplayText(names, 'kim'), 'kim');
});

test('FR-MSG-021 AC-4: names are trimmed, blank clears, over 60 characters or a control character is refused', () => {
  assert.deepEqual(checkLabel('  김팀장 '), { ok: true, name: '김팀장' });
  assert.deepEqual(checkLabel('   '), { ok: true, name: null });
  assert.deepEqual(checkLabel('가'.repeat(60)), { ok: true, name: '가'.repeat(60) });
  assert.deepEqual(checkLabel('가'.repeat(61)), { ok: false, error: 'messenger.label.error.tooLong' });
  assert.deepEqual(checkLabel('a\tb'), { ok: false, error: 'messenger.label.error.invalidChar' });
});

test('FR-MSG-021 AC-2 AC-3: the @ picker shows the saved name and still inserts the node name', () => {
  const source = {
    me: 'me',
    people: [{ node: 'hong_pc', label: '김팀장', connected: true, sessions: [{ name: 'api' }] }],
    mine: [],
  };
  const model = buildPickerModel('', source);
  const row = model.items.find((item) => item.section === 'people');
  assert.equal(row?.label, '김팀장');
  assert.equal(row?.hint, 'hong_pc');
  assert.equal(row?.insert, '@hong_pc::');
  assert.equal(buildPickerModel('김', source).items.length, 1, 'found by the saved name');
  assert.equal(buildPickerModel('hong', source).items.length, 1, 'found by the node name');
});

test('FR-MSG-021 AC-2: the sender line uses the saved name and keeps the node name as a hint', () => {
  const sessions = [{ id: 'hong_pc::k1', node: 'hong_pc', sessionKey: 'k1', name: 'api', enter: false, pasteAll: false, agent: null }];
  const human = senderView({ kind: 'human', node: 'hong_pc' }, 'me', sessions, names);
  assert.deepEqual([human.name, human.hint], ['김팀장', 'hong_pc']);
  const agent = senderView({ kind: 'agent', node: 'hong_pc', sessionKey: 'k1' }, 'me', sessions, names);
  assert.deepEqual([agent.name, agent.hint], ['김팀장::api', 'hong_pc']);
  assert.equal(senderView({ kind: 'human', node: 'kim' }, 'me', sessions, names).hint, undefined);
});

const room: Room = {
  id: 'r1', name: 'Login API', hostNode: 'hong', createdBy: 'hong', createdAt: '2026-11-28T00:00:00Z',
  settings: { invitePolicy: 'auto', holdLimit: 5, visibility: 'public' },
  people: [
    { node: 'hong', joinedAt: '2026-11-28T00:00:00Z', state: 'joined' },
    { node: 'kim', joinedAt: '2026-11-28T00:00:00Z', state: 'joined' },
  ],
  sessions: [], agentRun: 0, held: false, lastSeq: 1,
};

test('FR-MSG-021 AC-1 AC-2: room, contact and person menus offer the rename item; my own row does not', () => {
  const calls: string[] = [];
  const noop = () => undefined;
  const roomItems = buildRoomMenu({
    summary: { id: 'r1', name: 'Login API', unread: 0, hostOnline: true }, detail: null, me: 'hong', connected: new Set(),
    actions: { open: noop, markRead: noop, invite: noop, copyInviteCode: noop, openMembers: noop, transfer: noop, continueRoom: noop, leave: noop, rename: () => calls.push('room') },
  });
  find(roomItems, 'Rename…')?.onClick?.();
  const contactItems = buildContactMenu({ contact: { name: 'park', state: 'connected' }, actions: { copy: noop, remove: noop, rename: (name) => calls.push(`contact:${name}`) } });
  assert.deepEqual(labelsOf(contactItems), ['Copy name', 'Set display name…', '---', 'Remove contact']);
  find(contactItems, 'Set display name…')?.onClick?.();
  const personActions = { mention: noop, copy: noop, addContact: noop, transfer: noop, remove: noop, rename: (node: string) => calls.push(`person:${node}`) };
  find(buildPersonMenu({ person: room.people[1], room, me: 'hong', isContact: true, online: true, hostOnline: true, actions: personActions }), 'Set display name…')?.onClick?.();
  assert.equal(find(buildPersonMenu({ person: room.people[0], room, me: 'hong', isContact: true, online: true, hostOnline: true, actions: personActions }), 'Set display name…'), undefined);
  assert.deepEqual(calls, ['room', 'contact:park', 'person:kim']);
});

test('FR-MSG-021 AC-2: the last sender of a room row, written node::session shows the saved name for the node part', () => {
  assert.equal(memberDisplayName(names, 'hong_pc::✳ 총괄'), '김팀장::✳ 총괄');
  assert.equal(memberDisplayName(names, 'Hong_PC'), '김팀장');
  assert.equal(memberDisplayName(names, 'kim::api'), 'kim::api');
});
