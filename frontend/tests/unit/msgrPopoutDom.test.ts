// FR-MSG-022: the messenger window taken out into a separate browser window, rendered under jsdom
// (npm run test:unit:messenger-dom). A second jsdom window stands in for the separate one; it is
// its own realm, as a real separate window is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  React, act, assertAbsent, cleanupAll, fakeServer, message, messengerLayer, render, renderMessenger, roomOf, settle, stateOf, summaryOf, type, useFakeServer, view,
} from './msgrDomHarness.ts';
import type { Invite, RoomDetail } from '../../src/components/Messenger/messengerTypes.ts';

const { getDialogStackEntries, raiseDialogById, registerDialogStackEntry } = await import('../../src/components/dialog/dialogStack.ts');
const { returnMessengerToPage, messengerView } = await import('../../src/components/Messenger/messengerPopout.ts');
const { MessengerButton } = await import('../../src/components/Messenger/MessengerButton.tsx');
const { moveKeepingScroll } = await import('../../src/components/popout/popoutDocument.ts');
const { clipboardDepsOf } = await import('../../src/utils/clipboardCopy.ts');

type View = Window & typeof globalThis;

// ---- the separate window ----

type ResizeCallback = (entries: Array<{ contentRect: { width: number } }>) => void;
interface FakePopup { win: View; closes: number; focuses: number; confirms: string[]; resizeCallbacks: ResizeCallback[] }

const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';

function fakePopup(): FakePopup {
  const win = new JSDOM(POPOUT_PAGE, { url: 'https://localhost:2222/popout.html', pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  const popup: FakePopup = { win, closes: 0, focuses: 0, confirms: [], resizeCallbacks: [] };
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  win.close = () => { popup.closes += 1; closed = true; };
  win.focus = () => { popup.focuses += 1; };
  win.confirm = (text?: string) => { popup.confirms.push(String(text)); return false; };
  (win as unknown as Record<string, unknown>).ResizeObserver = class {
    constructor(callback: ResizeCallback) { popup.resizeCallbacks.push(callback); }
    observe() {} unobserve() {} disconnect() {}
  };
  return popup;
}

let nextPopup: FakePopup | null = null;
view().open = (() => nextPopup?.win ?? null) as View['open'];

const OPEN = '[aria-label="Open in a separate window"]';
const DOCK = '[aria-label="Return to page"]';

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle(20);
}

function loaded(win: View): Promise<void> {
  if (win.document.readyState === 'complete') return Promise.resolve();
  return new Promise((resolve) => { win.addEventListener('load', () => resolve(), { once: true }); });
}

async function popOut(): Promise<FakePopup> {
  const popup = fakePopup();
  nextPopup = popup;
  await click(document.querySelector(OPEN));
  await act(async () => { await loaded(popup.win); });
  await settle(20);
  return popup;
}

async function pressKey(element: Element, key: string, init: KeyboardEventInit = {}) {
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })); });
  await settle(20);
}

// ---- the messenger under test ----

const room = roomOf('r1', 'Login API');
const detail: RoomDetail = { room, messages: [message('r1', 1, 'kim', 'hello')], host: { node: 'hong', online: true }, outbox: [] };
const invite: Invite = { id: 'inv1', room: { id: 'r9', name: 'Deploy', hostNode: 'kim', people: ['kim'], sessions: [] }, invitedBy: 'kim', at: '2026-11-28T09:00:00Z' };
const composer = (doc: Document) => doc.querySelector<HTMLTextAreaElement>('.msgr-composer textarea');
const dialogTitled = (doc: Document, title: string) =>
  Array.from(doc.querySelectorAll('.window-dialog-title')).find((heading) => (heading.textContent ?? '').includes(title)) ?? null;

let restoreFetch = () => {};
async function openMessenger(overrides: Parameters<typeof stateOf>[1] = {}, details: Record<string, RoomDetail> = { r1: detail }) {
  const server = fakeServer(details);
  restoreFetch = useFakeServer(server);
  await renderMessenger(stateOf([summaryOf(room)], overrides));
  await settle(30);
  return server;
}

test.afterEach(async () => {
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  await cleanupAll();
  restoreFetch();
  restoreFetch = () => {};
  nextPopup = null;
});

// @req FR-MSG-022 AC-1 AC-2
test('FR-MSG-022 AC-1, AC-2: the messenger goes out and comes back with its open room and the draft being written', async () => {
  await openMessenger();
  const before = composer(document);
  assert.ok(before, 'the newest room is open in the page');
  await type(before, 'half-written');

  const popup = await popOut();
  const out = composer(popup.win.document);
  assert.ok(out !== null && out === before, 'the composer in the separate window is the same one, not a new one');
  assert.equal(out.value, 'half-written');
  assert.ok((popup.win.document.querySelector('.msgr-chat-h')?.textContent ?? '').includes('Login API'), 'the room stays open');
  assertAbsent(composer(document), 'the page still holds the messenger');

  await click(popup.win.document.querySelector(DOCK));
  const back = composer(document);
  assert.ok(back !== null && back === before, 'the composer that came back is the same one');
  assert.equal(back.value, 'half-written');
  assert.ok((document.querySelector('.msgr-chat-h')?.textContent ?? '').includes('Login API'));
});

// @req FR-MSG-022 AC-2
test('FR-MSG-022 AC-2: a scroll position the browser drops when a node changes document is put back, and a list held at its end stays at its end', () => {
  const popup = fakePopup();
  const host = document.createElement('div');
  const middle = document.createElement('div');
  const end = document.createElement('div');
  host.append(middle, end);
  document.body.append(host);
  const fake = (element: HTMLElement, state: { top: number; height: number; client: number }) => {
    Object.defineProperty(element, 'scrollTop', { configurable: true, get: () => state.top, set: (value: number) => { state.top = value; } });
    Object.defineProperty(element, 'scrollLeft', { configurable: true, get: () => 0, set: () => undefined });
    Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => state.height });
    Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => state.client });
  };
  const middleState = { top: 120, height: 1000, client: 400 };
  const endState = { top: 600, height: 1000, client: 400 };
  fake(middle, middleState);
  fake(end, endState);
  // What a browser does: a node that leaves its document loses its scroll offsets, and the
  // separate window lays the content out at its own size.
  const target = popup.win.document.body;
  const append = target.append.bind(target);
  target.append = (...nodes: Array<Node | string>) => { append(...nodes); middleState.top = 0; endState.top = 0; endState.height = 1200; };

  moveKeepingScroll(host, target);

  assert.ok(host.ownerDocument === popup.win.document, 'the node moved');
  assert.equal(middleState.top, 120, 'a position in the middle is kept');
  assert.equal(endState.top, 1200, 'a list at its end follows the new end');
  host.remove();
});

// @req FR-UIDS-032 AC-1
// @req FR-MSG-022 AC-14
// FR-MSG-022 AC-3 said the header button brings the separate window forward. FR-UIDS-032 replaced
// that: a browser may leave the window where it is, and the user then cannot get it back.
test('FR-UIDS-032 AC-1, FR-MSG-022 AC-14: while the messenger is out, the header button closes the separate window and shows the messenger in the page', async () => {
  await openMessenger();
  assert.equal(returnMessengerToPage(), false, 'in the page there is nothing to bring back, and the button opens the messenger');
  assert.ok(messengerView() === view(), 'in the page the messenger is in the main window');

  const popup = await popOut();
  assert.ok(messengerView() === popup.win, 'questions the messenger asks go to the window it is in');
  const closesBefore = popup.closes;
  // Another window of the page is used while the messenger is out.
  const drop = registerDialogStackEntry({ token: 'other-window', dialogId: 'other-window', mode: 'modeless' });
  try {
    raiseDialogById('other-window', 'modeless');
    await act(async () => { assert.equal(returnMessengerToPage(), true); });
    assert.equal(popup.closes, closesBefore + 1, 'the separate window is closed');
    assert.ok(messengerView() === view(), 'the messenger is in the page again');
    assert.equal(getDialogStackEntries('modeless').at(-1)?.dialogId, 'messenger', 'in front of the window used last');
  } finally {
    drop();
  }
});

// @req FR-MSG-022 AC-6
test('FR-MSG-022 AC-6: the contacts dialog, the members panel, the invitation toast and the join dialog open inside the separate window', async () => {
  await openMessenger({ invites: [invite] });
  assert.ok(document.querySelector('.msgr-toast'), 'in the page the invitation toast is in the page');

  const popup = await popOut();
  const out = popup.win.document;
  assert.ok(out.querySelector('.msgr-toast'), 'the invitation toast is not in the separate window');
  assertAbsent(document.querySelector('.msgr-toast'), 'the invitation toast stayed in the page');

  await click(out.querySelector('.msgr-members'));
  assert.ok(dialogTitled(out, 'Members'), 'the members panel is not in the separate window');
  assertAbsent(dialogTitled(document, 'Members'), 'the members panel opened in the page');

  await click(Array.from(out.querySelectorAll('.window-dialog-titlebar button')).find((button) => button.textContent?.trim() === 'Contacts'));
  assert.ok(out.querySelector('#msgr-contact-address'), 'the contacts dialog is not in the separate window');
  assertAbsent(document.querySelector('#msgr-contact-address'), 'the contacts dialog opened in the page');
  await click(out.querySelector('#msgr-contact-address')?.closest('.window-dialog-surface')?.querySelector('.window-dialog-close'));

  await click(Array.from(out.querySelectorAll('.msgr-toast button')).find((button) => button.textContent?.trim() === 'Join'));
  assert.ok(dialogTitled(out, 'Deploy'), 'the join dialog is not in the separate window');
  assert.equal(document.querySelectorAll('.window-dialog').length, 0, 'no window is left in the page');
});

// @req FR-MSG-022 AC-6
test('FR-MSG-022 AC-6: the join contacts dialog of the open room opens inside the separate window', async () => {
  await openMessenger({}, { r1: { ...detail, joinContacts: { candidates: ['kim'], people: [] } } });
  const popup = await popOut();
  assert.ok(popup.win.document.querySelector('.msgr-jc-person'), 'the join contacts dialog is not in the separate window');
  assertAbsent(document.querySelector('.msgr-jc-person'), 'the join contacts dialog stayed in the page');
});

// @req FR-MSG-022 AC-11 AC-12
test('FR-MSG-022 AC-11, AC-12: a panel open beside the messenger goes out and comes back with it, without being drawn again, and the messenger does not cover it', async () => {
  await openMessenger();
  await click(document.querySelector('.msgr-members'));
  const panel = document.querySelector('.msgr-members-panel');
  assert.ok(panel, 'the members panel is open in the page');

  const popup = await popOut();
  const out = popup.win.document.querySelector('.msgr-members-panel');
  assert.ok(out !== null && out === panel, 'the panel in the separate window is the same one');
  assertAbsent(document.querySelector('.msgr-members-panel'), 'the panel stayed in the page');
  // The messenger fills the separate window: above the panel it would hide it.
  const layerZ = (selector: string) => Number((popup.win.document.querySelector(selector)?.closest('.window-dialog-layer') as HTMLElement | null)?.style.zIndex);
  assert.ok(layerZ('.msgr-members-panel') > layerZ('[data-testid="messenger-window"]'), 'the messenger covers the panel');
  await act(async () => { popup.win.document.querySelector('.msgr-composer')?.dispatchEvent(new popup.win.PointerEvent('pointerdown', { bubbles: true })); });
  await settle(20);
  assert.ok(layerZ('.msgr-members-panel') > layerZ('[data-testid="messenger-window"]'), 'a press on the messenger put it over the panel');

  await click(popup.win.document.querySelector(DOCK));
  const back = document.querySelector('.msgr-members-panel');
  assert.ok(back !== null && back === panel, 'the panel that came back is the same one');
});

// @req FR-MSG-022 AC-13
test('FR-MSG-022 AC-13: a node drawn in the page counts as a Node in the separate window and the other way round, so a window that changed sides can still be dragged', async () => {
  await openMessenger();
  const popup = await popOut();
  const moved = popup.win.document.querySelector('[data-testid="messenger-window"]');
  assert.ok(moved, 'the messenger is not in the separate window');
  const foreign = popup.win.document.createElement('div');
  // The drag library's own question, asked of each window about the other's node.
  assert.equal(moved instanceof popup.win.Node, true, 'the separate window does not accept a node the page made');
  assert.equal(foreign instanceof view().Node, true, 'the page does not accept a node the separate window made');
  assert.equal(popup.win.document.createTextNode('x') instanceof view().HTMLElement, false, 'only Node is widened');
  assert.equal(foreign instanceof view().HTMLElement, false, 'only Node is widened');
  assert.equal(({ nodeType: 'x' }) as unknown instanceof view().Node, false);
});

// @req FR-MSG-022 AC-5 AC-7 AC-8
test('FR-MSG-022 AC-7, AC-8: in the separate window Enter sends, an Enter that ends a Hangul composition does not, and @ opens the mention list', async () => {
  const server = await openMessenger();
  const popup = await popOut();
  const area = composer(popup.win.document);
  assert.ok(area);
  const sends = () => server.requests.filter((request) => request.startsWith('POST') && request.includes('popup-text')).length;

  await type(area, 'popup-text');
  await pressKey(area, 'Enter', { isComposing: true });
  assert.equal(sends(), 0, 'an Enter pressed while composing sent the message');
  await pressKey(area, 'Enter');
  assert.equal(sends(), 1, 'Enter did not send the message');

  await type(area, '@');
  assert.ok(popup.win.document.querySelector('.msgr-picker'), 'the mention list is not in the separate window');
});

// @req FR-MSG-022 AC-4 AC-5
test('FR-MSG-022 AC-4, AC-5: while the messenger is out, the header badge keeps counting in the main tab and a new room and a new invitation show in the separate window', async () => {
  restoreFetch = useFakeServer(fakeServer({ r1: detail }));
  const screen = (state: ReturnType<typeof stateOf>) => React.createElement(React.Fragment, null,
    React.createElement(MessengerButton, { state, active: true, onClick: () => undefined }), messengerLayer(state));
  const rendered = await render(screen(stateOf([summaryOf(room)])));
  await settle(30);
  const popup = await popOut();
  assertAbsent(document.querySelector('.header-messenger-badge'), 'nothing is unread yet');

  const second = roomOf('r2', 'Billing');
  await rendered.rerender(screen(stateOf([summaryOf(room), summaryOf(second, { unread: 3 })], { invites: [invite], unread: { total: 3, mention: 0 } })));
  await settle(30);
  // Three unread messages and the invitation that waits for an answer.
  assert.equal(document.querySelector('.header-messenger-badge')?.textContent, '4', 'the badge in the main tab did not follow');
  const out = popup.win.document;
  assert.ok(Array.from(out.querySelectorAll('.msgr-room-n')).some((name) => name.textContent === 'Billing'), 'the new room is not listed in the separate window');
  assert.ok(out.querySelector('.msgr-toast'), 'the new invitation is not shown in the separate window');
});

// @req FR-MSG-013 AC-1
test('FR-MSG-013 AC-1 (#447): a message naming me adds a yellow mark beside the blue count badge', async () => {
  const button = (unread: { total: number; mention: number }) =>
    React.createElement(MessengerButton, { state: stateOf([summaryOf(room, { unread: unread.total })], { unread }), active: false, onClick: () => undefined });
  const rendered = await render(button({ total: 2, mention: 0 }));
  assertAbsent(document.querySelector('.header-messenger-mention'), 'no message names me yet');
  await rendered.rerender(button({ total: 2, mention: 1 }));
  assert.ok(document.querySelector('.header-messenger-mention'), 'the yellow mark is missing');
  const badge = document.querySelector('.header-messenger-badge');
  assert.equal(badge?.textContent, '2');
  assert.ok(badge?.classList.contains('ui-badge-accent'), 'a mention turned the count badge red');
});

// @req FR-MSG-022 AC-9
test('FR-MSG-022 AC-9: a key pressed in the separate window does not reach the main tab\'s shortcuts', async () => {
  await openMessenger();
  let heard = 0;
  const listener = () => { heard += 1; };
  view().addEventListener('keydown', listener, true);
  document.addEventListener('keydown', listener, true);
  try {
    const popup = await popOut();
    const area = composer(popup.win.document);
    assert.ok(area);
    await pressKey(area, 't', { altKey: true, shiftKey: true });
    assert.equal(heard, 0);
  } finally {
    view().removeEventListener('keydown', listener, true);
    document.removeEventListener('keydown', listener, true);
  }
});

// @req FR-MSG-022 AC-10
test('FR-MSG-022 AC-10: the layout follows the separate window\'s width: narrower than 640px shows one pane', async () => {
  await openMessenger();
  const popup = await popOut();
  const root = popup.win.document.querySelector('[data-testid="messenger-window"]');
  assert.ok(root, 'the messenger is not in the separate window');
  assert.ok(root.classList.contains('msgr-split'), 'at the page\'s width the layout is split');
  assert.ok(popup.resizeCallbacks.length > 0, 'the messenger does not watch its size with the separate window\'s observer');
  await act(async () => { for (const callback of popup.resizeCallbacks) callback([{ contentRect: { width: 500 } }]); });
  await settle(20);
  assert.ok(root.classList.contains('msgr-single'), 'a 500px wide window still shows two panes');
});

// @req FR-MSG-022 AC-14
test('FR-MSG-022 AC-14: a copy made in the separate window uses that window\'s clipboard', async () => {
  const popup = fakePopup();
  const written: string[] = [];
  Object.defineProperty(popup.win.navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
  await clipboardDepsOf(popup.win).writeText('bgi1.code');
  assert.deepEqual(written, ['bgi1.code']);
});
