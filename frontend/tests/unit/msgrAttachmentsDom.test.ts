// FR-MSG-033 AC-10 AC-11, FR-MSG-035 AC-4 AC-9 AC-10, FR-MSG-031 AC-8, FR-MSG-036 AC-5..AC-8: photo grids, file cards, the
// states of a file fetched from another PC and the refused-file row,
// rendered under jsdom; run with tsx and the asset stub loader (test:unit:messenger-dom). Elements are never handed to
// assert: their text, attributes and counts are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { React, act, cleanupAll, fakeServer, message, messengerLayer, pick, render, renderMessenger, roomOf, roomRow, settle, stateOf, summaryOf, view } from './msgrDomHarness.ts';
import type { RoomAttachment, RoomDetail, RoomMessage } from '../../src/components/Messenger/messengerTypes.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;

const room = roomOf('att', 'Files room');
const PHOTO = 'a'.repeat(64);
const PDF = 'b'.repeat(64);
const AWAY = 'c'.repeat(64);
const GONE = 'd'.repeat(64);
const FAR = 'e'.repeat(64);
const BIG = 'f'.repeat(64);
const file = (id: string, name: string, extra: Partial<RoomAttachment>): RoomAttachment =>
  ({ id, name, size: 5 * 1024 * 1024, mime: 'application/octet-stream', kind: 'file', href: `/api/messenger/rooms/att/files/${id}`, ...extra });

let detail: RoomDetail;
let requests: { method: string; url: string }[] = [];
let clicked: { href: string; download: string | null; target: string }[] = [];
let restore = () => {};
/** @req FR-MSG-036 AC-6 AC-7: what the link route answers next, and a gate that holds its answer (a fetch in progress). */
let linkAnswers: Array<{ status: number; body: Record<string, unknown> }> = [];
let linkGate: Promise<void> | null = null;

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
      if (url.includes('/link') && linkGate !== null) await linkGate;
      const next = url.includes('/link') ? linkAnswers.shift() ?? { status: 200, body: { ok: true, url: '/api/messenger/file-links/tok' } } : { status: 200, body: { ok: true } };
      return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'Content-Type': 'application/json' } });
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
      withFiles(3, [file(FAR, 'far.txt', { state: 'remote' }), file(BIG, 'huge.iso', { state: 'too-large' })]),
    ],
    host: { node: 'hong', online: true },
    outbox: [],
  };
  requests = [];
  clicked = [];
  linkAnswers = [];
  linkGate = null;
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

test('FR-MSG-036 AC-5 AC-6: a file on another PC offers Save; while it is fetched the card shows a spinner, then it is saved', async () => {
  let open = () => {};
  linkGate = new Promise<void>((resolve) => { open = resolve; });
  await openRoom();
  const far = cardOf('far.txt');
  assert.equal(far?.classList.contains('is-remote'), true);
  assert.deepEqual(buttonsOf(far), [en['messenger.attachment.save']]);
  await act(async () => { far?.querySelector('button')?.click(); });
  await settle(5);
  const fetching = cardOf('far.txt');
  assert.equal(fetching?.classList.contains('is-fetching'), true);
  assert.equal(fetching?.querySelector('.msgr-att-state')?.textContent, en['messenger.attachment.fetching']);
  assert.equal(fetching?.querySelectorAll('.ui-spinner').length, 1);
  assert.deepEqual(buttonsOf(fetching), []);
  await act(async () => { open(); });
  await settle(10);
  assert.deepEqual(requests, [{ method: 'POST', url: `/api/messenger/rooms/att/files/${FAR}/link` }]);
  assert.deepEqual(clicked, [{ href: '/api/messenger/file-links/tok', download: 'far.txt', target: '' }]);
  assert.equal(cardOf('far.txt')?.classList.contains('is-remote'), true, 'back to its own state');
});

test('FR-MSG-036 AC-6: while a photo is fetched its tile shows a spinner beside the fetching text', async () => {
  let open = () => {};
  linkGate = new Promise<void>((resolve) => { open = resolve; });
  await openRoom();
  await act(async () => { tiles()[0]?.querySelector('button')?.click(); });
  await settle(5);
  const fetching = tiles()[0];
  assert.equal(fetching?.classList.contains('is-fetching'), true);
  assert.equal(fetching?.querySelector('.msgr-att-state')?.textContent, en['messenger.attachment.fetching']);
  assert.equal(fetching?.querySelectorAll('.ui-spinner').length, 1);
  await act(async () => { open(); });
  await settle(10);
  assert.equal(tiles()[0]?.querySelectorAll('.ui-spinner').length, 0, 'the spinner goes with the fetch');
});

test('IR-MSG-001 AC-5: bytes that were not the file are worded as such, not as a PC that is off', async () => {
  linkAnswers = [{ status: 502, body: { ok: false, code: 'FILE_HASH_MISMATCH' } }];
  await openRoom();
  await act(async () => { cardOf('far.txt')?.querySelector('button')?.click(); });
  await settle(10);
  assert.equal(document.querySelector('.msgr-att-error')?.textContent, en['messenger.error.FILE_HASH_MISMATCH']);
  assert.equal(cardOf('far.txt')?.classList.contains('is-off'), false);
});

test('FR-MSG-036 AC-7: when the PC that has the file is off the card says so and offers retry', async () => {
  linkAnswers = [{ status: 503, body: { ok: false, code: 'FILE_UNAVAILABLE' } }];
  await openRoom();
  await act(async () => { cardOf('far.txt')?.querySelector('button')?.click(); });
  await settle(10);
  const off = cardOf('far.txt');
  assert.equal(off?.classList.contains('is-off'), true);
  assert.equal(off?.querySelector('.msgr-att-state')?.textContent, en['messenger.attachment.holderOff']);
  assert.deepEqual(buttonsOf(off), [en['messenger.attachment.retry']]);
  assert.equal(document.querySelector('.msgr-att-error'), null, 'the state says it; no error box');
  await act(async () => { off?.querySelector('button')?.click(); });
  await settle(10);
  assert.equal(requests.length, 2, 'retry asks again');
  assert.deepEqual(clicked.map((entry) => entry.download), ['far.txt']);
});

test('FR-MSG-036 AC-7: a card a click left off follows the next server view of the file', async () => {
  linkAnswers = [{ status: 503, body: { ok: false, code: 'FILE_UNAVAILABLE' } }];
  const layer = messengerLayer(stateOf([summaryOf(room)]));
  const rendered = await render(layer);
  await settle(10);
  await pick(roomRow('Files room'), 'Open');
  await settle(20);
  await act(async () => { cardOf('far.txt')?.querySelector('button')?.click(); });
  await settle(10);
  assert.equal(cardOf('far.txt')?.classList.contains('is-off'), true);
  detail.messages = detail.messages.map((entry) => entry.seq === 3
    ? { ...entry, attachments: entry.attachments?.map((item) => (item.id === FAR ? { ...item, state: 'here' as const } : item)) }
    : entry);
  await rendered.rerender(React.cloneElement(layer, { messenger: { ...layer.props.messenger, change: { seq: 1 } } }));
  await settle(20);
  const copied = cardOf('far.txt');
  assert.equal(copied?.classList.contains('is-off'), false, `classes: ${copied?.className ?? 'no card'}`);
  assert.equal(copied?.classList.contains('is-available'), true, `classes: ${copied?.className ?? 'no card'}`);
  assert.deepEqual(buttonsOf(copied), [en['messenger.attachment.save']]);
});

test("FR-MSG-036 AC-8: a file above this PC's limit says so and offers no action", async () => {
  linkAnswers = [{ status: 413, body: { ok: false, code: 'FILE_TOO_LARGE' } }];
  await openRoom();
  const big = cardOf('huge.iso');
  assert.equal(big?.classList.contains('is-too-large'), true);
  assert.equal(big?.querySelector('.msgr-att-state')?.textContent, en['messenger.attachment.tooLargeHere']);
  assert.deepEqual(buttonsOf(big), []);
  await act(async () => { cardOf('far.txt')?.querySelector('button')?.click(); });
  await settle(10);
  const refused = cardOf('far.txt');
  assert.equal(refused?.classList.contains('is-too-large'), true, 'a limit found while fetching shows the same state');
  assert.deepEqual(buttonsOf(refused), []);
});

test('FR-MSG-035 AC-6 FR-MSG-036 AC-5: when no PC has the file the card falls back to not available on this PC yet', async () => {
  linkAnswers = [{ status: 409, body: { ok: false, code: 'FILE_NOT_ON_THIS_PC' } }];
  await openRoom();
  await act(async () => { cardOf('far.txt')?.querySelector('button')?.click(); });
  await settle(10);
  const away = cardOf('far.txt');
  assert.equal(away?.classList.contains('is-not-here'), true);
  assert.equal(away?.querySelector('.msgr-att-state')?.textContent, en['messenger.attachment.notHere']);
  assert.deepEqual(buttonsOf(away), []);
  assert.deepEqual(clicked, []);
});

/** jsdom lays nothing out: the log's heights and scroll position are made settable here. */
function measurableLog(): { log: HTMLElement; grow(height: number): void } {
  const log = document.querySelector<HTMLElement>('.msgr-log');
  assert.ok(log, 'the room log');
  let height = 345;
  let top = 0;
  Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 345 });
  Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => height });
  Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, height - 345)); } });
  return { log, grow: (next: number) => { height = next; } };
}

test('FR-MSG-033 AC-10: a log at the bottom stays at the bottom while photos load and grow the content', async () => {
  await openRoom();
  const { log, grow } = measurableLog();
  await act(async () => { log.dispatchEvent(new (view().Event)('scroll')); });
  grow(698);
  const photo = log.querySelector('img');
  assert.ok(photo, 'a photo in the log');
  await act(async () => { photo.dispatchEvent(new (view().Event)('load')); });
  assert.equal(log.scrollTop, 698 - 345, 'scrolled to the new bottom');
});

test('FR-MSG-033 AC-10: a log at the bottom stays at the bottom when a photo fails to load and its fallback grows the content', async () => {
  await openRoom();
  const { log, grow } = measurableLog();
  await act(async () => { log.dispatchEvent(new (view().Event)('scroll')); });
  grow(698);
  const photo = log.querySelector('img');
  assert.ok(photo, 'a photo in the log');
  await act(async () => { photo.dispatchEvent(new (view().Event)('error')); });
  assert.equal(log.scrollTop, 698 - 345, 'scrolled to the new bottom');
});

test('FR-MSG-033 AC-10: a log the user scrolled up stays where it is while photos load', async () => {
  await openRoom();
  const { log, grow } = measurableLog();
  grow(1000);
  log.scrollTop = 100;
  await act(async () => { log.dispatchEvent(new (view().Event)('scroll')); });
  grow(1400);
  const photo = log.querySelector('img');
  await act(async () => { photo?.dispatchEvent(new (view().Event)('load')); });
  assert.equal(log.scrollTop, 100);
});
