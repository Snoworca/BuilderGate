// FR-MSG-019: review follow-ups on the messenger menus, rendered under jsdom. Run with tsx and the asset stub loader, as test:unit:git-viewer does.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MenuRow, React, cleanupAll, clipboard, contextMenu, fakeServer, message, openMenuLabels, pick, render, renderMessenger, roomOf, roomRow, settle,
  stateOf, summaryOf, useFakeServer,
} from './msgrDomHarness.ts';

const { getDialogStackEntries, subscribeDialogStack } = await import('../../src/components/dialog/dialogStack.ts');

const roomA = roomOf('a', 'Login API');
const roomB = roomOf('b', 'Deploy');
const details = {
  a: { room: roomA, messages: [message('a', 1, 'kim', 'first'), message('a', 2, 'hong', 'second')], host: { node: 'hong', online: true }, outbox: [] },
  b: { room: roomB, messages: [], host: { node: 'hong', online: true }, outbox: [] },
};
const state = stateOf([
  summaryOf(roomA, { lastAt: '2026-11-28T09:03:00Z', unread: 1 }),
  summaryOf(roomB, { lastAt: '2026-11-28T08:00:00Z' }),
]);

let restoreFetch = () => {};
test.beforeEach(() => { restoreFetch = useFakeServer(fakeServer(details)); });
test.afterEach(async () => { await cleanupAll(); restoreFetch(); });

async function openMessenger() {
  let refreshes = 0;
  const r = await renderMessenger(state, async () => { refreshes += 1; });
  return { ...r, refreshes: () => refreshes };
}

const memberRow = (name: string) => Array.from(document.querySelectorAll<HTMLElement>('.msgr-members-panel .msgr-contact')).find((row) => row.textContent?.startsWith(name))!;

async function openMembersOfB() {
  await pick(roomRow('Deploy'), 'Members and room settings');
  await settle(20);
}

// R1-FND-007
// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: every row that opens a menu is announced as a button with its own name', async () => {
  await openMessenger();
  await openMembersOfB();
  await pick(roomRow('Login API'), 'Open');
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]'));
  assert.ok(rows.length >= 6, `rooms, contacts, messages and members carry menus (${rows.length})`);
  for (const row of rows) {
    const role = row.getAttribute('role') ?? (row.tagName === 'BUTTON' ? 'button' : null);
    assert.equal(role, 'button', `${row.className} has a role`);
    const name = row.getAttribute('aria-label') ?? (row.tagName === 'BUTTON' ? row.textContent : '');
    assert.ok(name !== null && name.trim() !== '', `${row.className} has an accessible name`);
  }
  // A-FND-001: the name comes first and the state the row shows follows it.
  assert.equal(document.querySelector('.msgr-rooms .msgr-contact')?.getAttribute('aria-label'), 'kim, Connected');
  assert.equal(memberRow('kim').getAttribute('aria-label'), 'kim, Contact');
  assert.equal(document.querySelector('.msgr-member-session .msgr-contact')?.getAttribute('aria-label'), 'api-server');
  const messages = Array.from(document.querySelectorAll('.msgr-log [data-msgr-nav]')).map((row) => row.getAttribute('aria-label'));
  assert.deepEqual(messages, ['kim: first', 'Me: second']);
});

// R1-FND-008
// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: 「Members and room settings」 of another room never shows the open room\'s panel', async () => {
  await openMessenger();
  const shown: string[] = [];
  const stop = subscribeDialogStack(() => {
    for (const title of ['Members · Login API', 'Members · Deploy']) if (document.body.textContent?.includes(title)) shown.push(title);
  });
  try {
    await openMembersOfB();
  } finally {
    stop();
  }
  assert.deepEqual([...new Set(shown)], ['Members · Deploy'], 'only the asked room\'s panel was put on screen');
  assert.ok(document.body.textContent?.includes('Members · Deploy'));
});

// R1-FND-009
// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: the 「Copied」 notice of a second invite code stays its full time', async () => {
  await openMessenger();
  const notice = () => document.querySelector('.msgr-rooms .msgr-ok')?.textContent ?? null;
  await pick(roomRow('Deploy'), 'Copy invite code');
  assert.match(notice() ?? '', /^Copied/);
  await settle(1_500);
  await pick(roomRow('Deploy'), 'Copy invite code');
  assert.deepEqual(clipboard.slice(-2), ['bgi1.test', 'bgi1.test']);
  await settle(1_700);
  assert.match(notice() ?? '', /^Copied/, 'the first copy\'s timer does not cut the second notice short');
  await settle(1_500);
  assert.equal(notice(), null, 'it goes once its own time is up');
});

// R1-FND-010
// @req FR-MSG-019 AC-3
test('FR-MSG-019 AC-3: copying a contact\'s name copies it and refreshes nothing', async () => {
  const r = await openMessenger();
  const before = r.refreshes();
  await pick(document.querySelector('.msgr-rooms .msgr-contact')!, 'Copy name');
  assert.equal(clipboard.at(-1), 'kim');
  assert.equal(r.refreshes(), before, 'the messenger state is not refetched for a copy');
});

// R1-FND-011
// @req FR-MSG-019 AC-5
test('FR-MSG-019 AC-5: a row with nothing to offer leaves the browser menu alone', async () => {
  await render(React.createElement(MenuRow, { build: () => [] }, 'row'));
  assert.equal(await contextMenu(document.querySelector('.row')!), false, 'the browser shows its own menu');
  assert.equal(openMenuLabels(), null);
});

// R1-FND-012
// @req FR-MSG-019 AC-1
test('FR-MSG-019 AC-1: 「Mention in message」 from the members panel brings the messenger window to the front', async () => {
  await openMessenger();
  await openMembersOfB();
  const front = () => getDialogStackEntries('modeless').at(-1)?.dialogId;
  assert.equal(front(), 'messenger-members', 'the members panel opened in front');
  await pick(memberRow('kim'), 'Mention in message');
  assert.equal(document.querySelector<HTMLTextAreaElement>('.msgr-composer textarea')?.value, '@kim ');
  assert.equal(front(), 'messenger', 'the composer the mention went to is in front');
});
