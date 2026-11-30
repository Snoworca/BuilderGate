// FR-MSG-019: the menu rows' accessible names and contents, the actions the panel buttons and the menus share,
// the composer's mention across rooms and the menu's focus and request order, rendered under jsdom.
// Run with tsx and the asset stub loader, as test:unit:git-viewer does.
// These replace the source-text checks in messengerContextMenu.test.ts (AC-3 / AC-4) that only looked for handler names.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  act, cleanupAll, contextMenu, fakeServer, fire, focus, keyDown, menuItem, message, messengerLayer, openMenuLabels, pick, renderMessenger, roomOf,
  roomRow, settle, stateOf, summaryOf, touch, useFakeServer, view,
} from './msgrDomHarness.ts';
import type { RoomMessage } from '../../src/components/Messenger/messengerTypes.ts';

const invited: RoomMessage = { ...message('a', 3, 'park', ''), from: { node: 'park', kind: 'system' }, system: { event: 'invited', actor: 'park', subject: 'kim' } };
const roomA = roomOf('a', 'Login API');
const roomB = roomOf('b', 'Deploy', { createdBy: 'kim', hostNode: 'kim' });
const details = {
  a: { room: roomA, messages: [message('a', 1, 'kim', 'first'), message('a', 2, 'hong', 'second'), invited], host: { node: 'hong', online: true }, outbox: [] },
  b: { room: roomB, messages: [], host: { node: 'kim', online: true }, outbox: [] },
};
const baseState = stateOf([
  summaryOf(roomA, { lastAt: '2026-11-28T09:03:00Z' }),
  summaryOf(roomB, { lastAt: '2026-11-28T08:00:00Z', hostNode: 'kim', isHost: false }),
], { contacts: [{ name: 'kim', state: 'connected' }, { name: 'lee', state: 'requested' }] });

let server = fakeServer(details);
let restoreFetch = () => {};
const asked: string[] = [];
let answer = false;
test.beforeEach(() => {
  server = fakeServer(details);
  restoreFetch = useFakeServer(server);
  asked.length = 0;
  answer = false;
  view().confirm = (text?: string) => { asked.push(String(text)); return answer; };
});
test.afterEach(async () => { await cleanupAll(); restoreFetch(); });

const openMessenger = () => renderMessenger(baseState);

const contactRow = (name: string) => Array.from(document.querySelectorAll<HTMLElement>('.msgr-rooms .msgr-contact')).find((row) => row.querySelector('.msgr-contact-name')?.textContent === name)!;
const panel = () => document.querySelector<HTMLElement>('.msgr-members-panel')!;
const memberRow = (name: string) => Array.from(panel().querySelectorAll<HTMLElement>('.msgr-member > .msgr-contact')).find((row) => row.querySelector('b')?.textContent === name)!;
const sessionRow = (name: string) => Array.from(panel().querySelectorAll<HTMLElement>('.msgr-member-session [aria-haspopup="menu"]')).find((row) => row.querySelector('.msgr-contact-name')?.textContent === name)!;
const button = (scope: Element, label: string) => Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((element) => element.textContent?.trim() === label)!;
const sessionButton = (name: string, label: string) => button(sessionRow(name).closest('.msgr-member-session')!, label);
const messageRows = () => Array.from(document.querySelectorAll<HTMLElement>('.msgr-log [data-msgr-nav]'));
const invitedLine = () => document.querySelector<HTMLElement>('.msgr-log .msgr-sys-action')!;
const sent = (request: string) => server.requests.filter((line) => line === request || line.startsWith(`${request} `)).length;

/** The name assistive technology reads: aria-label when given, otherwise the row's own text. */
function accessibleName(row: HTMLElement): string {
  const label = row.getAttribute('aria-label');
  if (label !== null) return label;
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) parts.push(node.textContent ?? '');
    if (node.nodeType === 1 && (node as Element).getAttribute('aria-hidden') !== 'true') node.childNodes.forEach(walk);
  };
  row.childNodes.forEach(walk);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

async function press(target: HTMLElement) {
  await act(async () => { target.click(); });
  await settle(20);
}

async function openMembersOfA() {
  await pick(roomRow('Login API'), 'Members and room settings');
  await settle(20);
}

// ---------------------------------------------------------------- the rows themselves

// A-FND-001
// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: a menu row is announced with its name and the state it shows, not the name alone', async () => {
  await openMessenger();
  await openMembersOfA();
  assert.match(accessibleName(contactRow('kim')), /^kim\b.*Connected/);
  assert.match(accessibleName(contactRow('lee')), /^lee\b.*Waiting for them to accept/);
  assert.match(accessibleName(memberRow('hong')), /^hong\b.*Me · keeps this room/);
  assert.match(accessibleName(memberRow('kim')), /^kim\b.*Contact/);
  assert.match(accessibleName(sessionRow('api-server')), /^api-server\b/);
  assert.doesNotMatch(accessibleName(sessionRow('api-server')), /Take out/, 'the button beside it is not part of the row name');
});

// A-FND-002
// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: a row that opens a menu holds no button of its own; its buttons sit beside it', async () => {
  await openMessenger();
  await openMembersOfA();
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]'));
  const invitedRow = invitedLine().matches('[aria-haspopup="menu"]') ? invitedLine() : invitedLine().querySelector<HTMLElement>('[aria-haspopup="menu"]');
  assert.equal(rows.includes(sessionRow('api-server')) && invitedRow !== null && rows.includes(invitedRow), true, 'the session row and the invited line are menu rows');
  for (const row of rows) {
    const nested = row.querySelector('button, [role="button"], a[href], input, select, textarea');
    assert.equal(nested?.outerHTML ?? null, null, `${row.className} "${accessibleName(row)}" holds a control`);
  }
  assert.equal(sessionButton('api-server', 'Take out') !== undefined, true, 'the session still has its 「Take out」 button');
  assert.equal(button(invitedLine(), 'Remove') !== undefined, true, 'the invited line still has its 「Remove」 button');
});

// A-FND-006
// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: a long press on a button beside a row opens no row menu; the click that follows only asks once', async () => {
  await openMessenger();
  await openMembersOfA();
  for (const [name, target, question] of [
    ['session 「Take out」', () => sessionButton('api-server', 'Take out'), 'Take api-server out of the room?'],
    ['invited line 「Remove」', () => button(invitedLine(), 'Remove'), 'Remove kim from the room? Their sessions leave too.'],
  ] as const) {
    asked.length = 0;
    await touch(target(), 'touchstart');
    await settle(560);
    assert.equal(openMenuLabels(), null, `${name}: held for 500 ms, no row menu opened`);
    await touch(target(), 'touchend');
    // A phone may still send the click of the press it ended.
    await press(target());
    assert.deepEqual(asked, [question], `${name}: the button asks once and nothing else is started`);
  }
});

// ---------------------------------------------------------------- AC-3 / AC-4: one action, panel and menu

// A-FND-003, B-FND-001
// @req FR-MSG-019 AC-4
test('FR-MSG-019 AC-4: taking a session out asks first, from the panel button and from the menu alike', async () => {
  await openMessenger();
  await openMembersOfA();
  const remove = 'DELETE /api/messenger/rooms/a/members/hong%3A%3Ak1';

  await press(sessionButton('api-server', 'Take out'));
  assert.deepEqual(asked, ['Take api-server out of the room?'], 'the panel asks');
  assert.equal(sent(remove), 0, 'declined from the panel: nothing is sent');
  await pick(sessionRow('api-server'), 'Take out of room');
  assert.deepEqual(asked.slice(1), ['Take api-server out of the room?'], 'the menu asks the same');
  assert.equal(sent(remove), 0, 'declined from the menu: nothing is sent');

  answer = true;
  await press(sessionButton('api-server', 'Take out'));
  assert.equal(sent(remove), 1, 'agreed from the panel: one removal');
  await pick(sessionRow('api-server'), 'Take out of room');
  assert.equal(sent(remove), 2, 'agreed from the menu: the same removal once more');
});

// B-FND-001
// @req FR-MSG-019 AC-3
test('FR-MSG-019 AC-3: removing a person, moving the room and leaving run the same confirmed call from a button and from a menu', async () => {
  await openMessenger();
  await openMembersOfA();
  const kick = 'DELETE /api/messenger/rooms/a/members/kim';
  const move = 'POST /api/messenger/rooms/a/transfer {"node":"kim"}';
  const leave = 'POST /api/messenger/rooms/a/leave';
  const pairs: Array<[string, string, string, () => Promise<void>, () => Promise<void>]> = [
    ['remove a person', kick, 'Remove kim from the room? Their sessions leave too.',
      () => press(button(memberRow('kim').closest('.msgr-member')!, 'Remove')), () => pick(memberRow('kim'), 'Remove from room')],
    ['remove the invited person from the log', kick, 'Remove kim from the room? Their sessions leave too.',
      () => press(button(invitedLine(), 'Remove')), () => pick(memberRow('kim'), 'Remove from room')],
    // FR-MSG-020 AC-13: the room is public, so moving it also says who will see it listed afterwards.
    ['move the room', move, "Move this room to kim's PC? The history and the last sequence number go with it. This room is public. Once moved, it is listed to the contacts of kim's PC.",
      async () => {
        const select = panel().querySelector<HTMLSelectElement>('#msgr-move-target')!;
        await act(async () => {
          select.value = 'kim';
          select.dispatchEvent(new (view().Event)('change', { bubbles: true }));
        });
        await press(button(panel(), 'Move'));
      },
      () => pick(memberRow('kim'), 'Move the storage PC to this PC')],
  ];
  for (const [name, request, question, fromPanel, fromMenu] of pairs) {
    answer = false;
    asked.length = 0;
    const before = sent(request);
    await fromPanel();
    await fromMenu();
    assert.deepEqual(asked, [question, question], `${name}: the panel and the menu ask the same question`);
    assert.equal(sent(request), before, `${name}: declined, nothing is sent`);
    answer = true;
    await fromPanel();
    assert.equal(sent(request), before + 1, `${name}: agreed from the panel, one call`);
    await fromMenu();
    assert.equal(sent(request), before + 2, `${name}: agreed from the menu, the same call`);
  }

  // Leaving last: the panel closes the room once it is left.
  answer = false;
  asked.length = 0;
  await press(button(panel(), 'Leave the room'));
  await pick(roomRow('Login API'), 'Leave the room');
  assert.deepEqual(asked, ['Leave Login API? The contacts you made in it stay.', 'Leave Login API? The contacts you made in it stay.']);
  assert.equal(sent(leave), 0, 'declined: nothing is sent');
  answer = true;
  await pick(roomRow('Login API'), 'Leave the room');
  assert.equal(sent(leave), 1, 'agreed from the menu: one leave');
  await press(button(panel(), 'Leave the room'));
  assert.equal(sent(leave), 2, 'agreed from the panel: the same leave');
});

// @req FR-MSG-020 AC-13
test('FR-MSG-020 AC-13: moving a public room from the room menu tells the mover it is listed to the new storage PC contacts; a hidden room does not', async () => {
  const hidden = roomOf('c', 'Hidden Room', { settings: { invitePolicy: 'auto', holdLimit: 5, visibility: 'hidden' } });
  restoreFetch();
  server = fakeServer({ ...details, c: { room: hidden, messages: [], host: { node: 'hong', online: true }, outbox: [] } });
  restoreFetch = useFakeServer(server);
  await renderMessenger(stateOf([summaryOf(roomA), summaryOf(hidden, { visibility: 'hidden' })]));
  const moveFromRoomMenu = async (roomName: string) => {
    await pick(roomRow(roomName), 'Move the storage PC');
    await act(async () => { menuItem("kim's PC").click(); });
    await settle(20);
  };
  const hint = "This room is public. Once moved, it is listed to the contacts of kim's PC.";
  await moveFromRoomMenu('Login API');
  await moveFromRoomMenu('Hidden Room');
  assert.equal(asked.length, 2, `one confirmation per move, got ${JSON.stringify(asked)}`);
  assert.ok((asked[0] ?? '').endsWith(` ${hint}`), `public room: the confirmation tells who will see it listed; it said ${JSON.stringify(asked[0])}`);
  assert.equal(asked[1], "Move this room to kim's PC? The history and the last sequence number go with it.", 'hidden room: no listing hint');
});

// A-FND-005
// @req FR-MSG-019 AC-3
test('FR-MSG-019 AC-3: leaving the open room from its menu is my own leave, not a removal notice', async () => {
  const r = await openMessenger();
  answer = true;
  await pick(roomRow('Login API'), 'Leave the room');
  assert.equal(sent('POST /api/messenger/rooms/a/leave'), 1);
  // The refresh that follows no longer lists the room.
  await r.rerender(messengerLayer({ ...baseState, rooms: baseState.rooms.filter((room) => room.id !== 'a') }));
  await settle(20);
  assert.doesNotMatch(document.body.textContent ?? '', /no longer in/, 'no 「you were removed」 notice for a room I left');
});

// ---------------------------------------------------------------- the composer across rooms

// A-FND-004
// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: 「Reply to sender」 in one room does not reach the composer of the room opened next', async () => {
  await openMessenger();
  await pick(messageRows()[0]!, 'Reply to sender');
  assert.equal(document.querySelector<HTMLTextAreaElement>('.msgr-composer textarea')?.value, '@kim ');
  await press(roomRow('Deploy'));
  await settle(20);
  assert.match(document.querySelector('.msgr-chat-h b')?.textContent ?? '', /Deploy/);
  assert.equal(document.querySelector<HTMLTextAreaElement>('.msgr-composer textarea')?.value, '', 'the other room starts empty');
});

// ---------------------------------------------------------------- the menu's request order and focus

// B-FND-002
// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: a room menu still being read never replaces the menu asked for after it', async () => {
  await openMessenger();
  server.hold('b');
  await contextMenu(roomRow('Deploy'));
  assert.equal(openMenuLabels(), null, 'the room is still being read');
  await contextMenu(contactRow('kim'));
  assert.deepEqual(openMenuLabels(), ['Copy name', 'Set display name…', 'Remove contact']);
  server.release('b');
  await settle(20);
  assert.deepEqual(openMenuLabels(), ['Copy name', 'Set display name…', 'Remove contact'], 'the late room menu was dropped');
});

// B-FND-004
// @req FR-MSG-019 AC-7
test('FR-MSG-019 AC-7: closing a message menu by a press outside or by an item gives the focus back to the message', async () => {
  await openMessenger();
  const row = messageRows()[1]!;
  for (const [how, closeIt] of [
    ['a press outside', () => fire(document.body, new (view().MouseEvent)('mousedown', { bubbles: true, cancelable: true }))],
    ['「Copy message」', async () => { await act(async () => { menuItem('Copy message').click(); }); await settle(); }],
  ] as const) {
    await focus(row);
    await keyDown(row, 'F10', { shiftKey: true });
    await settle(40);
    assert.equal(document.activeElement?.closest('.context-menu') != null, true, `${how}: the menu took the focus`);
    await closeIt();
    await settle(10);
    assert.equal(openMenuLabels(), null, `${how}: the menu closed`);
    assert.equal(document.activeElement === row, true, `${how}: the message has the focus again`);
    await keyDown(row, 'ArrowUp');
    assert.equal(document.activeElement === messageRows()[0], true, `${how}: Up goes on from there`);
  }
});
