// FR-MSG-033 AC-1..AC-3 AC-6..AC-9 AC-12 and the carried storage-unavailable finding: the composer's add button, paste,
// drop cover, staging row and send with files, rendered under jsdom; run with tsx and the asset stub loader
// (test:unit:messenger-dom). Elements are never handed to assert: their text, flags and counts are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, cleanupAll, fakeServer, fire, message, pick, renderMessenger, roomOf, roomRow, settle, stateOf, summaryOf, view } from './msgrDomHarness.ts';
import type { MessengerSettingsView, RoomDetail } from '../../src/components/Messenger/messengerTypes.ts';
import { MESSENGER_OPEN_SETTINGS_EVENT } from '../../src/components/Messenger/messengerSettingsLink.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const room = roomOf('cmp', 'Compose room');
const ID = 'e'.repeat(64);

class FakeXhr {
  static all: FakeXhr[] = [];
  url = '';
  status = 0;
  responseText = '';
  aborted = false;
  upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() { FakeXhr.all.push(this); }
  open(_method: string, url: string) { this.url = url; }
  setRequestHeader() {}
  send() {}
  abort() { this.aborted = true; this.onabort?.(); }
  answer(status: number, body: unknown) { this.status = status; this.responseText = JSON.stringify(body); this.onload?.(); }
}

let settings: Partial<MessengerSettingsView>;
let posts: Record<string, unknown>[] = [];
let restore = () => {};

function install() {
  const detail: RoomDetail = { room, messages: [message('cmp', 1, 'kim', 'hello')], host: { node: 'hong', online: true }, outbox: [] };
  const base = fakeServer({ cmp: detail });
  const previousFetch = globalThis.fetch;
  const scope = globalThis as unknown as { XMLHttpRequest: unknown };
  const win = view() as unknown as { XMLHttpRequest: unknown };
  const previousXhr = [scope.XMLHttpRequest, win.XMLHttpRequest];
  scope.XMLHttpRequest = FakeXhr;
  win.XMLHttpRequest = FakeXhr;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/messenger/settings') return new Response(JSON.stringify({ ok: true, ...settings }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (init?.method === 'POST' && url.endsWith('/rooms/cmp/messages')) {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, messageId: 'm', seq: 2, held: false, status: 'sequenced', delivery: { pasted: 0, waiting: 0 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return base.fetch(input, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = previousFetch; [scope.XMLHttpRequest, win.XMLHttpRequest] = previousXhr; };
}

test.beforeEach(() => {
  settings = { maxFileBytes: 100, storageLimitBytes: 1000, hasWebhook: false, hideMoveSuggestion: false, photoResize: true };
  posts = [];
  FakeXhr.all = [];
  restore = install();
});
test.afterEach(async () => { await cleanupAll(); restore(); });

async function openRoom() {
  await renderMessenger(stateOf([summaryOf(room)]));
  await pick(roomRow('Compose room'), 'Open');
  await settle(20);
}

const fileOf = (name: string, size: number) => new File([new Uint8Array(size)], name, { type: 'text/plain' });
const picker = () => document.querySelector<HTMLInputElement>('.msgr-composer input[type="file"]');
const stagedNames = () => Array.from(document.querySelectorAll('.msgr-att-staged .msgr-att-name')).map((node) => node.textContent);
const sendButton = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-inbox button')).find((button) => button.textContent?.trim() === en['messenger.composer.send']);
const stagedButtons = () => Array.from(document.querySelectorAll('.msgr-att-staged button')).map((button) => button.getAttribute('aria-label') ?? button.textContent?.trim() ?? '');

async function choose(files: File[]) {
  const input = picker();
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  await fire(input!, new (view().Event)('change', { bubbles: true }));
  await settle(20);
}

test('FR-MSG-033 AC-1 AC-7 AC-12: the add button picks files, Send waits for the upload, then posts the file id', async () => {
  await openRoom();
  const add = document.querySelector('.msgr-att-add');
  assert.equal(add?.getAttribute('aria-label'), en['messenger.attachment.add']);
  assert.equal(picker()?.multiple, true);
  await choose([fileOf('a.txt', 3)]);
  assert.deepEqual(stagedNames(), ['a.txt']);
  assert.equal(FakeXhr.all.length, 1);
  assert.equal(FakeXhr.all[0]?.url, '/api/messenger/rooms/cmp/files');
  assert.equal(sendButton()?.disabled, true, 'still uploading');
  await act(async () => { FakeXhr.all[0]?.answer(200, { ok: true, id: ID, size: 3 }); });
  await settle(10);
  assert.equal(sendButton()?.disabled, false, 'a file alone is enough to send');
  await act(async () => { sendButton()?.click(); });
  await settle(20);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0]?.attachments, [{ id: ID, name: 'a.txt' }]);
  assert.deepEqual(stagedNames(), [], 'the staging row is empty after the send');
});

test('FR-MSG-033 AC-6: a file above maxFileBytes is refused with a reason line before any upload', async () => {
  await openRoom();
  await choose([fileOf('big.bin', 101)]);
  assert.equal(FakeXhr.all.length, 0);
  assert.deepEqual(stagedNames(), []);
  const reason = document.querySelector('.msgr-att-refused')?.textContent ?? '';
  assert.equal(reason, en['messenger.attachment.refusedTooLarge']?.replace('{name}', 'big.bin').replace('{size}', '100 B'));
});

test('FR-MSG-033 AC-3: files pasted into the box are staged', async () => {
  await openRoom();
  const paste = new (view().Event)('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { files: [fileOf('shot.txt', 2)], getData: () => '' } });
  await fire(document.querySelector('.msgr-ta')!, paste);
  await settle(20);
  assert.deepEqual(stagedNames(), ['shot.txt']);
});

test('FR-MSG-033 AC-3: a paste that carries text pastes the text and stages no image rendition of it', async () => {
  await openRoom();
  const paste = new (view().Event)('paste', { bubbles: true, cancelable: true });
  const image = new File([new Uint8Array(4)], 'image.png', { type: 'image/png' });
  Object.defineProperty(paste, 'clipboardData', { value: { files: [image], getData: (type: string) => (type === 'text/plain' ? 'copied cells' : '') } });
  await fire(document.querySelector('.msgr-ta')!, paste);
  await settle(20);
  assert.deepEqual(stagedNames(), []);
  assert.equal(FakeXhr.all.length, 0);
  assert.equal(paste.defaultPrevented, false, 'the browser pastes the text');
});

test('FR-MSG-033 AC-2: dragging files over the room shows the drop cover and dropping stages them', async () => {
  await openRoom();
  const chat = document.querySelector('.msgr-chat')!;
  const over = new (view().Event)('dragover', { bubbles: true, cancelable: true });
  Object.defineProperty(over, 'dataTransfer', { value: { types: ['Files'], files: [], dropEffect: 'none' } });
  await fire(chat, over);
  assert.equal(document.querySelector('.msgr-att-drop')?.textContent, en['messenger.attachment.dropCover']);
  const drop = new (view().Event)('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [fileOf('d.txt', 1)] } });
  await fire(chat, drop);
  await settle(20);
  assert.equal(document.querySelector('.msgr-att-drop'), null);
  assert.deepEqual(stagedNames(), ['d.txt']);
});

test('FR-MSG-033 AC-8 AC-9: a failed upload offers retry and remove; removing a running upload cancels it', async () => {
  await openRoom();
  await choose([fileOf('a.txt', 3), fileOf('b.txt', 3)]);
  await act(async () => { FakeXhr.all[0]?.answer(500, { ok: false, code: 'INTERNAL_ERROR' }); });
  await settle(10);
  assert.deepEqual(stagedButtons(), [en['messenger.attachment.retry'], en['messenger.attachment.remove'], en['messenger.attachment.remove']]);
  const removeRunning = document.querySelectorAll<HTMLButtonElement>('.msgr-att-staged button')[2];
  await act(async () => { removeRunning?.click(); });
  await settle(10);
  assert.equal(FakeXhr.all[1]?.aborted, true);
  assert.deepEqual(stagedNames(), ['a.txt']);
  const retry = document.querySelectorAll<HTMLButtonElement>('.msgr-att-staged button')[0];
  await act(async () => { retry?.click(); });
  await settle(10);
  assert.equal(FakeXhr.all.length, 3, 'the retry sent the file again');
});

test('FR-MSG-033 AC-8 FR-MSG-034 AC-2: a photo that cannot be prepared turns failed with retry and remove instead of uploading forever', async () => {
  await openRoom();
  await choose([new File([new Uint8Array(4)], 'p.png', { type: 'image/png' })]);
  assert.equal(FakeXhr.all.length, 0);
  assert.equal(document.querySelectorAll('.msgr-att-chip.is-failed').length, 1);
  assert.deepEqual(stagedButtons(), [en['messenger.attachment.retry'], en['messenger.attachment.remove']]);
  const retry = document.querySelectorAll<HTMLButtonElement>('.msgr-att-staged button')[0];
  await act(async () => { retry?.click(); });
  await settle(10);
  assert.equal(FakeXhr.all.length, 1, 'the retry uploads the file as it is');
});

test('carried finding FR-MSG-030: a messenger whose folders are unusable says so with a way to choose them, and uploads nothing', async () => {
  settings = { ...settings, storage: { state: 'storage-unavailable', usedBytes: 0 } };
  const opened: string[] = [];
  const listener = () => opened.push('settings');
  view().addEventListener(MESSENGER_OPEN_SETTINGS_EVENT, listener);
  await openRoom();
  await choose([fileOf('a.txt', 3)]);
  assert.equal(FakeXhr.all.length, 0);
  assert.deepEqual(stagedNames(), []);
  const notice = document.querySelector('.msgr-att-storage');
  assert.equal(notice?.querySelector('span')?.textContent, en['messenger.attachment.storageUnavailable']);
  const button = notice?.querySelector('button');
  assert.equal(button?.textContent?.trim(), en['messenger.attachment.chooseFolders']);
  await act(async () => { (button as HTMLButtonElement | null | undefined)?.click(); });
  view().removeEventListener(MESSENGER_OPEN_SETTINGS_EVENT, listener);
  assert.deepEqual(opened, ['settings']);
});

test('carried finding FR-MSG-030: an upload answered STORAGE_UNAVAILABLE shows the same notice instead of a silent failure', async () => {
  await openRoom();
  await choose([fileOf('a.txt', 3)]);
  await act(async () => { FakeXhr.all[0]?.answer(503, { ok: false, code: 'STORAGE_UNAVAILABLE' }); });
  await settle(10);
  assert.notEqual(document.querySelector('.msgr-att-storage'), null);
});

test('FR-MSG-030 AC-16: the storage notice goes away once a retried upload succeeds', async () => {
  await openRoom();
  await choose([fileOf('a.txt', 3)]);
  await act(async () => { FakeXhr.all[0]?.answer(503, { ok: false, code: 'STORAGE_UNAVAILABLE' }); });
  await settle(10);
  assert.equal(document.querySelectorAll('.msgr-att-storage').length, 1);
  const retry = document.querySelectorAll<HTMLButtonElement>('.msgr-att-staged button')[0];
  assert.equal(retry?.textContent?.trim(), en['messenger.attachment.retry']);
  await act(async () => { retry?.click(); });
  await settle(10);
  assert.equal(FakeXhr.all.length, 2, 'the retry sent the file again');
  await act(async () => { FakeXhr.all[1]?.answer(200, { ok: true, id: ID }); });
  await settle(10);
  assert.deepEqual(stagedNames(), ['a.txt']);
  assert.equal(document.querySelectorAll('.msgr-att-storage').length, 0, 'no storage notice beside an uploaded file');
});
