// FR-MSG-019: the messenger's menus, keyboard and composer, rendered under jsdom. Run with tsx and the asset stub loader, as test:unit:git-viewer does.
// These replace the source-text checks that only looked for handler names in the components.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  React, act, cleanupAll, closeMenu, contextMenu, fakeServer, focus, keyDown, menuItem, message, openMenuLabels, render, roomOf, settle,
  stateOf, summaryOf, touch, type, useFakeServer, view,
} from './msgrDomHarness.ts';

const { MessengerLayer } = await import('../../src/components/Messenger/MessengerWindow.tsx');
const { useMessengerMenu } = await import('../../src/components/Messenger/messengerContextMenu.ts');
const { ContextMenu } = await import('../../src/components/ContextMenu/ContextMenu.tsx');

const roomA = roomOf('a', 'Login API');
const roomB = roomOf('b', 'Deploy', { createdBy: 'kim', hostNode: 'kim' });
const details = {
  a: {
    room: roomA,
    messages: [message('a', 1, 'kim', 'first'), message('a', 2, 'hong', 'second'), message('a', 3, 'kim', 'third')],
    host: { node: 'hong', online: true }, outbox: [],
  },
  b: { room: roomB, messages: [], host: { node: 'kim', online: true }, outbox: [] },
};
const state = stateOf([
  summaryOf(roomA, { lastAt: '2026-11-28T09:03:00Z', unread: 1 }),
  summaryOf(roomB, { lastAt: '2026-11-28T08:00:00Z', hostNode: 'kim', isHost: false }),
]);

let restoreFetch = () => {};
let server = fakeServer(details);
test.beforeEach(() => { server = fakeServer(details); restoreFetch = useFakeServer(server); });
test.afterEach(async () => { await cleanupAll(); restoreFetch(); });

async function openMessenger() {
  const messenger = { state, error: null, change: { seq: 0 }, refresh: async () => undefined };
  const r = await render(React.createElement(MessengerLayer, {
    open: true, onOpen: () => undefined, onClose: () => undefined, messenger, workspaces: [], isMobile: false,
  }));
  await settle(10);
  return r;
}

const roomRow = (name: string) => Array.from(document.querySelectorAll<HTMLElement>('.msgr-rooms .msgr-room')).find((row) => row.querySelector('.msgr-room-n')?.textContent === name)!;
const messageRows = () => Array.from(document.querySelectorAll<HTMLElement>('.msgr-log [data-msgr-nav]'));
const roomFetches = (id: string) => server.requests.filter((request) => request.startsWith(`GET /api/messenger/rooms/${id}?`)).length;

// ---------------------------------------------------------------- AC-1: the four ways in

// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: a right click opens the shared menu on a room, a message, a contact and empty list space', async () => {
  await openMessenger();
  assert.equal(messageRows().length, 3, 'the open room shows its log');

  assert.equal(await contextMenu(roomRow('Login API')), true, 'the browser menu gives way to the room menu');
  await settle(10);
  assert.deepEqual(openMenuLabels()?.slice(0, 2), ['Open', 'Mark as read']);
  await closeMenu();
  assert.equal(openMenuLabels(), null);

  assert.equal(await contextMenu(messageRows()[0]!), true);
  assert.deepEqual(openMenuLabels(), ['Copy message', 'Reply to sender']);
  await closeMenu();

  const contact = document.querySelector<HTMLElement>('.msgr-rooms .msgr-contact')!;
  assert.equal(await contextMenu(contact), true);
  assert.deepEqual(openMenuLabels(), ['Copy name', 'Remove contact']);
  await closeMenu();

  assert.equal(await contextMenu(document.querySelector('.msgr-rooms-scroll')!), true);
  assert.deepEqual(openMenuLabels(), ['New room…', 'Add contact…', 'Paste code…']);
  await closeMenu();
});

// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: Shift+F10 and the menu key open the menu of the focused row', async () => {
  await openMessenger();
  const row = messageRows()[2]!;
  await focus(row);
  assert.equal(await keyDown(row, 'F10', { shiftKey: true }), true);
  assert.deepEqual(openMenuLabels(), ['Copy message', 'Reply to sender']);
  await closeMenu();
  assert.equal(document.activeElement, row, 'Esc gives the focus back to the row');

  assert.equal(await keyDown(row, 'ContextMenu'), true);
  assert.deepEqual(openMenuLabels(), ['Copy message', 'Reply to sender']);
  await closeMenu();

  assert.equal(await keyDown(row, 'F10'), false, 'F10 alone is not the menu key');
  assert.equal(openMenuLabels(), null);
});

// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: a long press opens the menu once; the contextmenu event that follows it opens no second one', async () => {
  await openMessenger();
  const row = roomRow('Deploy');
  await touch(row, 'touchstart');
  await settle(560);
  assert.deepEqual(openMenuLabels()?.slice(0, 2), ['Open', 'Mark as read'], 'held for 500 ms, the room menu opens');
  assert.equal(roomFetches('b'), 1, 'the menu read the room once');

  // Mobile browsers raise contextmenu for the same hold; it belongs to the press already answered.
  assert.equal(await contextMenu(row), true, 'the echo still keeps the browser menu away');
  await settle(10);
  assert.equal(roomFetches('b'), 1, 'no second menu was built for the same gesture');
  await touch(row, 'touchend');
});

// ---------------------------------------------------------------- AC-5: browser menu kept

// @req FR-MSG-019 AC-5
test('FR-MSG-019 AC-5: the search box, the composer, day dividers and the empty log keep the browser menu', async () => {
  await openMessenger();
  const search = document.querySelector('.msgr-search')!;
  const composer = document.querySelector('.msgr-composer textarea')!;
  const divider = document.querySelector('.msgr-day-sep')!;
  for (const [name, target] of [['search box', search], ['composer', composer], ['day divider', divider]] as const) {
    assert.equal(await contextMenu(target), false, `${name}: the browser shows its own menu`);
    assert.equal(openMenuLabels(), null, `${name}: no app menu`);
  }

  // A room without messages: the log itself is empty space of the log, not a list.
  await act(async () => { roomRow('Deploy').click(); });
  await settle(10);
  const log = document.querySelector('.msgr-log')!;
  assert.equal(messageRows().length, 0);
  assert.equal(await contextMenu(log), false, 'empty log: the browser menu');
  assert.equal(await contextMenu(log.querySelector('.msgr-empty')!), false, 'the empty-log note: the browser menu');
  assert.equal(openMenuLabels(), null);
});

/** A row with a text field inside, built on the same trigger every messenger list uses. */
function RowWithField({ items }: { items: Array<{ label: string; onClick: () => void }> }) {
  const menu = useMessengerMenu();
  return React.createElement('div', null,
    React.createElement('div', { className: 'row', tabIndex: 0, ...menu.trigger(() => items) },
      React.createElement('span', { className: 'label' }, 'row'),
      React.createElement('input', { className: 'field', defaultValue: 'text' }),
      React.createElement('div', { className: 'editable', contentEditable: true, suppressContentEditableWarning: true }, 'edit')),
    menu.menuProps === null ? null : React.createElement(ContextMenu, menu.menuProps));
}

// @req FR-MSG-019 AC-5
test('FR-MSG-019 AC-5: inside a menu row, a text field still keeps the browser menu and its keys', async () => {
  await render(React.createElement(RowWithField, { items: [{ label: 'Act', onClick: () => undefined }] }));
  const field = document.querySelector('.field')!;
  const editable = document.querySelector<HTMLElement>('.editable')!;
  Object.defineProperty(editable, 'isContentEditable', { value: true });
  assert.equal(await contextMenu(field), false, 'right click in the field');
  assert.equal(await keyDown(field, 'F10', { shiftKey: true }), false, 'Shift+F10 in the field');
  assert.equal(await keyDown(field, 'ContextMenu'), false, 'the menu key in the field');
  assert.equal(await contextMenu(editable), false, 'right click in editable text');
  assert.equal(openMenuLabels(), null);

  assert.equal(await contextMenu(document.querySelector('.label')!), true, 'the rest of the row opens the menu');
  assert.deepEqual(openMenuLabels(), ['Act']);
});

// ---------------------------------------------------------------- AC-7: keyboard in the log

// @req FR-MSG-019 AC-7
test('FR-MSG-019 AC-7: Up and Down move the focus between messages and stop at the ends', async () => {
  await openMessenger();
  const rows = messageRows();
  assert.deepEqual(rows.map((row) => row.tabIndex), [-1, -1, 0], 'the newest message takes the Tab stop');
  await focus(rows[2]!);
  assert.equal(await keyDown(rows[2]!, 'ArrowUp'), true, 'the log does not scroll instead');
  assert.equal(document.activeElement, messageRows()[1]);
  await keyDown(document.activeElement!, 'ArrowUp');
  assert.equal(document.activeElement, messageRows()[0]);
  await keyDown(document.activeElement!, 'ArrowUp');
  assert.equal(document.activeElement, messageRows()[0], 'the oldest stays focused');
  await keyDown(document.activeElement!, 'ArrowDown');
  assert.equal(document.activeElement, messageRows()[1]);
  assert.deepEqual(messageRows().map((row) => row.tabIndex), [-1, 0, -1], 'the Tab stop follows the focus');
});

// @req FR-MSG-019 AC-7
test('FR-MSG-019 AC-7: the message reached with the arrows opens its own menu from the keyboard', async () => {
  await openMessenger();
  await focus(messageRows()[2]!);
  await keyDown(messageRows()[2]!, 'ArrowUp');
  const mine = document.activeElement as HTMLElement;
  assert.match(mine.textContent ?? '', /second/);
  await keyDown(mine, 'F10', { shiftKey: true });
  assert.deepEqual(openMenuLabels(), ['Copy message'], 'my own message: no reply mention');
  await act(async () => { menuItem('Copy message').click(); });
  await settle();
  assert.equal(openMenuLabels(), null);
});

// ---------------------------------------------------------------- composer mention insert

// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: 「Reply to sender」 puts the mention in front of the text being written, once', async () => {
  await openMessenger();
  const composer = document.querySelector<HTMLTextAreaElement>('.msgr-composer textarea')!;
  await type(composer, 'hello');

  await contextMenu(messageRows()[0]!);
  await act(async () => { menuItem('Reply to sender').click(); });
  await settle(20);
  assert.equal(composer.value, '@kim hello');

  await contextMenu(messageRows()[2]!);
  await act(async () => { menuItem('Reply to sender').click(); });
  await settle(20);
  assert.equal(composer.value, '@kim hello', 'the same mention is not put in twice');

  await type(composer, '');
  await contextMenu(messageRows()[0]!);
  await act(async () => { menuItem('Reply to sender').click(); });
  await settle(20);
  assert.equal(composer.value, '@kim ', 'an empty composer gets the mention alone');
  assert.equal(view().document.activeElement, composer, 'the caret is put in the composer');
});

