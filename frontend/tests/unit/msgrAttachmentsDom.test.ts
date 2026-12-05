// FR-MSG-033 AC-10 AC-11, FR-MSG-035 AC-4 AC-9 AC-10, FR-MSG-031 AC-8: photo grids, file cards and the refused-file row,
// rendered under jsdom; run with tsx and the asset stub loader (test:unit:messenger-dom). Elements are never handed to
// assert: their text, attributes and counts are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, cleanupAll, fakeServer, message, pick, renderMessenger, roomOf, roomRow, settle, stateOf, summaryOf, view } from './msgrDomHarness.ts';
import type { RoomAttachment, RoomDetail, RoomMessage } from '../../src/components/Messenger/messengerTypes.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;

const room = roomOf('att', 'Files room');
const PHOTO = 'a'.repeat(64);
const PDF = 'b'.repeat(64);
const AWAY = 'c'.repeat(64);
const GONE = 'd'.repeat(64);
const file = (id: string, name: string, extra: Partial<RoomAttachment>): RoomAttachment =>
  ({ id, name, size: 5 * 1024 * 1024, mime: 'application/octet-stream', kind: 'file', href: `/api/messenger/rooms/att/files/${id}`, ...extra });

let detail: RoomDetail;
let requests: { method: string; url: string }[] = [];
let clicked: { href: string; download: string | null; target: string }[] = [];
let restore = () => {};

function install() {
  const base = fakeServer({ att: detail });
  const previousFetch = globalThis.fetch;
  const anchor = (view() as unknown as { HTMLAnchorElement: typeof HTMLAnchorElement }).HTMLAnchorElement.prototype;
  const previousClick = anchor.click;
  anchor.click = function click(this: HTMLAnchorElement) {
    clicked.push({ href: this.getAttribute('href') ?? '', download: this.getAttribute('download'), target: this.getAttribute('target') ?? '' });
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.includes('/rooms/att/files/') || url.includes('/rooms/att/outbox/')) {
      requests.push({ method, url });
      const body = url.includes('/link') ? { ok: true, url: '/api/messenger/file-links/tok' } : { ok: true };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.startsWith('/api/messenger/rooms/att') && method === 'GET') {
      return new Response(JSON.stringify({ ok: true, ...detail }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return base.fetch(input, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = previousFetch; anchor.click = previousClick; };
}

const withFiles = (seq: number, attachments: RoomAttachment[]): RoomMessage => ({ ...message('att', seq, 'kim', ''), attachments });

test.beforeEach(() => {
  detail = {
    room,
    messages: [
      withFiles(1, [
        file(PHOTO, 'cat.jpg', { kind: 'image', mime: 'image/jpeg', width: 4, height: 3, thumb: '/9j/AAAA', state: 'here' }),
        file(PDF, 'report.pdf', { state: 'here' }),
        file(AWAY, 'notes.txt', { state: 'not-here' }),
      ]),
      withFiles(2, [file(GONE, 'old.png', { kind: 'image', mime: 'image/png', width: 4, height: 3, thumb: '/9j/BBBB', state: 'removed' })]),
    ],
    host: { node: 'hong', online: true },
    outbox: [],
  };
  requests = [];
  clicked = [];
  restore = install();
});
test.afterEach(async () => { await cleanupAll(); restore(); });

async function openRoom() {
  await renderMessenger(stateOf([summaryOf(room)]));
  await pick(roomRow('Files room'), 'Open');
  await settle(20);
}

const cards = () => Array.from(document.querySelectorAll<HTMLElement>('.msgr-att-card'));
const cardOf = (name: string) => cards().find((card) => card.querySelector('.msgr-att-name')?.textContent === name);
const buttonsOf = (element: Element | undefined) => Array.from(element?.querySelectorAll('button') ?? []).map((button) => button.textContent?.trim() ?? '');
const tiles = () => Array.from(document.querySelectorAll<HTMLElement>('.msgr-att-grid .msgr-att-tile'));

test('FR-MSG-033 AC-10: photos are a grid of img elements whose source is the data:image/jpeg preview', async () => {
  await openRoom();
  const sources = tiles().map((tile) => tile.querySelector('img')?.getAttribute('src') ?? '');
  assert.deepEqual(sources, ['data:image/jpeg;base64,/9j/AAAA', 'data:image/jpeg;base64,/9j/BBBB']);
  assert.equal(document.querySelectorAll('.msgr-att-grid iframe, .msgr-att-grid object, .msgr-att-grid embed').length, 0);
});

test('FR-MSG-033 AC-11 FR-MSG-035 AC-10: a file card shows name, size and type mark, with Save only when the file is here', async () => {
  await openRoom();
  const pdf = cardOf('report.pdf');
  assert.equal(pdf?.querySelector('.msgr-att-size')?.textContent, '5.0 MB');
  assert.equal(pdf?.querySelector('.msgr-att-mark')?.textContent, 'PDF');
  assert.deepEqual(buttonsOf(pdf), [en['messenger.attachment.save']]);
  const away = cardOf('notes.txt');
  assert.equal(away?.classList.contains('is-not-here'), true);
  assert.equal(away?.querySelector('.msgr-att-state')?.textContent, en['messenger.attachment.notHere']);
  assert.deepEqual(buttonsOf(away), []);
});

test('FR-MSG-035 AC-9: a removed photo keeps its preview, says it was removed to free space and offers no link', async () => {
  await openRoom();
  const removed = tiles()[1];
  assert.equal(removed?.classList.contains('is-removed'), true);
  assert.equal(removed?.querySelector('.msgr-att-state')?.textContent, en['messenger.attachment.removed']);
  assert.equal(removed?.querySelector('button, a') ?? null, null);
});

test('FR-MSG-035 AC-4 FR-MSG-033 AC-10: Save and a photo open through a one-use link, the photo inline', async () => {
  await openRoom();
  const save = Array.from(cardOf('report.pdf')?.querySelectorAll('button') ?? [])[0];
  await act(async () => { save?.click(); });
  await settle(10);
  const photo = tiles()[0]?.querySelector('button');
  await act(async () => { photo?.click(); });
  await settle(10);
  assert.deepEqual(requests, [
    { method: 'POST', url: `/api/messenger/rooms/att/files/${PDF}/link` },
    { method: 'POST', url: `/api/messenger/rooms/att/files/${PHOTO}/link?inline=1` },
  ]);
  assert.deepEqual(clicked, [
    { href: '/api/messenger/file-links/tok', download: 'report.pdf', target: '' },
    { href: '/api/messenger/file-links/tok', download: null, target: '_blank' },
  ]);
});

test('FR-MSG-031 AC-8: a row the keeping PC refused names its file limit in MB and offers remove', async () => {
  detail.outbox = [{ ...withFiles(0, [file(PDF, 'big.bin', {})]), seq: null, clientMsgId: 'c-big', text: 'see', failed: { code: 'FILE_TOO_LARGE_FOR_ROOM', limitBytes: 50 * 1024 * 1024 } }];
  await openRoom();
  const reason = document.querySelector('.msgr-failed-reason')?.textContent;
  assert.equal(reason, en['messenger.attachment.tooLargeForRoom']?.replace('{size}', '50 MB'));
  const remove = Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-failed button')).find((button) => button.textContent?.trim() === en['messenger.delivery.remove']);
  await act(async () => { remove?.click(); });
  await settle(10);
  assert.deepEqual(requests, [{ method: 'DELETE', url: '/api/messenger/rooms/att/outbox/c-big' }]);
});
