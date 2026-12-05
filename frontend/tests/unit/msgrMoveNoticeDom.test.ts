// FR-MSG-027 AC-3 AC-4 AC-5: the move suggestion banner offers "do not show again", which hides the suggestion on
// the server (PATCH {hideMoveSuggestion: true}) and leaves one status line that names the Settings page. Rendered under
// jsdom; run with tsx and the asset stub loader (test:unit:messenger-dom). Elements are never handed to assert.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { React, act, cleanupAll, fakeServer, message, messengerLayer, pick, renderMessenger, roomOf, roomRow, settle, stateOf, summaryOf } from './msgrDomHarness.ts';
import type { RoomDetail } from '../../src/components/Messenger/messengerTypes.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;

const room = roomOf('mv', 'Moving room', { moveSuggested: true, offlineHours7d: 2 });
let detail: RoomDetail;
let patches: string[] = [];
let refuse = false;
let roomLoads = 0;
let restore = () => {};

function install() {
  const base = fakeServer({});
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'PATCH' && url.endsWith('/api/messenger/settings')) {
      patches.push(String(init?.body));
      if (refuse) return new Response(JSON.stringify({ ok: false, code: 'INTERNAL_ERROR' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      detail = { ...detail, room: { ...detail.room, moveSuggested: false } };
      return new Response(JSON.stringify({ ok: true, hasWebhook: false, hideMoveSuggestion: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.startsWith('/api/messenger/rooms/mv') && method === 'GET') {
      roomLoads += 1;
      return new Response(JSON.stringify({ ok: true, ...detail }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return base.fetch(input, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = previous; };
}

test.beforeEach(() => {
  detail = { room, messages: [message('mv', 1, 'kim', 'hello')], host: { node: 'hong', online: true }, outbox: [] };
  patches = [];
  refuse = false;
  restore = install();
});
test.afterEach(async () => { await cleanupAll(); restore(); });

async function openRoom() {
  const state = stateOf([summaryOf(room)]);
  const rendered = await renderMessenger(state);
  await pick(roomRow('Moving room'), 'Open');
  await settle(20);
  return { state, rendered };
}

const bannerText = () => Array.from(document.querySelectorAll<HTMLElement>('.msgr-banner')).map((banner) => banner.textContent ?? '');
const moveBannerShown = () => bannerText().some((text) => text.includes('2 hours'));
const hideButton = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-banner button')).find((button) => button.textContent === en['messenger.room.moveSuggestedHide']);

// @req FR-MSG-027 AC-3
test('FR-MSG-027 AC-3: the move suggestion banner offers "do not show again"', async () => {
  await openRoom();
  assert.equal(moveBannerShown(), true, 'precondition: the suggestion is shown');
  assert.equal(typeof en['messenger.room.moveSuggestedHide'], 'string', 'the label is in the catalog');
  assert.equal(hideButton() !== undefined, true, `no hide button in ${JSON.stringify(bannerText())}`);
});

// @req FR-MSG-027 AC-4 AC-5
test('FR-MSG-027 AC-4 AC-5: pressing it sends PATCH {hideMoveSuggestion: true}, the banner leaves and one status line names Settings', async () => {
  await openRoom();
  const button = hideButton();
  assert.equal(button !== undefined, true, 'precondition: the button is there');
  await act(async () => { button!.click(); });
  await settle(20);
  assert.deepEqual(patches, ['{"hideMoveSuggestion":true}']);
  assert.equal(moveBannerShown(), false, `the banner is gone: ${JSON.stringify(bannerText())}`);
  const statusLines = Array.from(document.querySelectorAll<HTMLElement>('[role="status"]')).filter((line) => line.textContent === en['messenger.room.moveSuggestedHidden']);
  assert.equal(statusLines.length, 1, 'one status line says Settings turns it back on');
  assert.match(en['messenger.room.moveSuggestedHidden'] ?? '', /Settings/);
});

// @req FR-MSG-027 AC-4
test('FR-MSG-027 AC-4: a refused save keeps the banner and says why', async () => {
  refuse = true;
  await openRoom();
  await act(async () => { hideButton()!.click(); });
  await settle(20);
  assert.equal(patches.length, 1);
  assert.equal(moveBannerShown(), true, 'the suggestion stays when nothing was saved');
  assert.equal(document.querySelector('.msgr-err[role="alert"]') !== null, true, 'the failure is shown');
  assert.equal(Array.from(document.querySelectorAll<HTMLElement>('[role="status"]')).some((line) => line.textContent === en['messenger.room.moveSuggestedHidden']), false, 'no hidden line');
});

// @req FR-MSG-027 AC-7
test('FR-MSG-027 AC-7: turned back on while the room stays open, the reloaded room shows the suggestion again and the hidden line leaves', async () => {
  const { state, rendered } = await openRoom();
  await act(async () => { hideButton()!.click(); });
  await settle(20);
  assert.equal(moveBannerShown(), false, 'precondition: hidden');
  detail = { ...detail, room: { ...detail.room, moveSuggested: true } };
  const loads = roomLoads;
  const layer = messengerLayer(state);
  await rendered.rerender(React.cloneElement(layer, { messenger: { ...layer.props.messenger, change: { seq: 1 } } }));
  await settle(20);
  assert.equal(roomLoads > loads, true, 'precondition: the broadcast reloaded the room');
  assert.equal(moveBannerShown(), true, `the suggestion is back: ${JSON.stringify(bannerText())}`);
  const hiddenLines = Array.from(document.querySelectorAll<HTMLElement>('[role="status"]')).filter((line) => line.textContent === en['messenger.room.moveSuggestedHidden']);
  assert.equal(hiddenLines.length, 0, 'the hidden line is gone');
});
