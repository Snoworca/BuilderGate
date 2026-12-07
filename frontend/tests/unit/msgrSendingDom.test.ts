// FR-MSG-025, FR-MSG-002 AC-6: a message shows at once as sending with a small spinner, the box clears before the request
// starts, and a failed send becomes a row with retry and remove. Rendered under jsdom; run with tsx and the asset stub
// loader (test:unit:messenger-dom). Elements are never handed to assert: their text and flags are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, cleanupAll, fakeServer, keyDown, message, pick, renderMessenger, roomOf, roomRow, settle, stateOf, summaryOf, type } from './msgrDomHarness.ts';
import type { RoomDetail, RoomMessage } from '../../src/components/Messenger/messengerTypes.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;

const room = roomOf('snd', 'Sending room');
let detail: RoomDetail;

interface Posted { body: Record<string, unknown>; boxValue: string; boxFocused: boolean; answer: (status: number, body: Record<string, unknown>) => void }
let posted: Posted[] = [];
let restore = () => {};

function install() {
  const base = fakeServer({ snd: detail });
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST' && url.endsWith('/rooms/snd/messages')) {
      const box = document.querySelector<HTMLTextAreaElement>('.msgr-ta');
      return await new Promise<Response>((resolve) => {
        posted.push({
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
          boxValue: box?.value ?? '(no box)',
          boxFocused: box !== null && document.activeElement === box,
          answer: (status, body) => resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })),
        });
      });
    }
    if (url.startsWith('/api/messenger/rooms/snd') && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ ok: true, ...detail }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return base.fetch(input, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = previous; };
}

test.beforeEach(() => {
  detail = { room, messages: [message('snd', 1, 'kim', 'hello')], host: { node: 'hong', online: true }, outbox: [] };
  posted = [];
  restore = install();
});
test.afterEach(async () => { await cleanupAll(); restore(); });

async function openRoom() {
  await renderMessenger(stateOf([summaryOf(room)]));
  await pick(roomRow('Sending room'), 'Open');
  await settle(20);
}

const box = () => document.querySelector<HTMLTextAreaElement>('.msgr-ta')!;
const rows = () => Array.from(document.querySelectorAll<HTMLElement>('.msgr-log .msgr-msg'));
const rowOf = (text: string) => rows().find((row) => row.querySelector('.msgr-text')?.textContent === text);
const rowsWith = (text: string) => rows().filter((row) => row.querySelector('.msgr-text')?.textContent === text).length;
const wrapOf = (text: string) => rowOf(text)?.closest<HTMLElement>('.msgr-msg-wrap') ?? rowOf(text) ?? null;

async function submit(text: string) {
  await type(box(), text);
  await keyDown(box(), 'Enter');
  await settle();
}

const ok = (id: unknown, seq: number) => ({ ok: true, messageId: id, seq, held: false, status: 'sequenced', delivery: { pasted: 0, waiting: 2 } });
const stored = (id: string, seq: number, text: string): RoomMessage => ({ ...message('snd', seq, 'hong', text), clientMsgId: id });

function spinnerState(text: string) {
  const row = rowOf(text);
  const status = row?.querySelector<HTMLElement>('[role="status"]');
  return {
    shown: row !== undefined,
    spinner: status?.querySelector('.ui-spinner.ui-spinner-sm') !== null && status?.querySelector('.ui-spinner.ui-spinner-sm') !== undefined,
    label: status?.textContent?.trim() ?? null,
  };
}

// @req FR-MSG-025 AC-1 AC-2 AC-6 FR-MSG-002 AC-6
test('FR-MSG-025 AC-1/AC-2/AC-6, FR-MSG-002 AC-6: the box clears and keeps the focus before the request; the row shows at once with a small spinner', async () => {
  await openRoom();
  await submit('first message');
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.boxValue, '', 'the box was empty when the request started');
  assert.equal(posted[0]!.boxFocused, true, 'the box kept the focus');
  assert.equal(posted[0]!.body.text, 'first message');
  assert.match(String(posted[0]!.body.clientMsgId), /^cm_[A-Za-z0-9]{8,40}$/);
  assert.deepEqual(spinnerState('first message'), { shown: true, spinner: true, label: en['messenger.delivery.sending'] });
  posted[0]!.answer(200, ok(posted[0]!.body.clientMsgId, 2));
  await settle(10);
});

// @req FR-MSG-025 AC-2 AC-3 AC-4
test('FR-MSG-025 AC-2/AC-3/AC-4: the next message is accepted while the first is out, waits its turn, and each shows once after it is stored', async () => {
  await openRoom();
  await submit('one');
  await submit('two');
  assert.equal(box().value, '');
  assert.deepEqual(posted.map((post) => post.body.text), ['one'], 'the second waits for the first');
  assert.deepEqual(rows().slice(-2).map((row) => row.querySelector('.msgr-text')?.textContent), ['one', 'two']);
  const firstId = String(posted[0]!.body.clientMsgId);
  detail = { ...detail, messages: [...detail.messages, stored(firstId, 2, 'one')] };
  await act(async () => { posted[0]!.answer(200, ok(firstId, 2)); });
  await settle(20);
  assert.deepEqual(posted.map((post) => post.body.text), ['one', 'two']);
  assert.equal(rowsWith('one'), 1, 'the stored copy replaced the pending row');
  assert.equal(spinnerState('one').spinner, false, 'a stored message has no spinner');
  posted[1]!.answer(200, ok(posted[1]!.body.clientMsgId, 3));
  await settle(10);
});

// @req FR-MSG-025 AC-7 AC-8 AC-9
// The text has no mention: the composer refuses an unknown one before sending, so the server's refusal is what is tested.
test('FR-MSG-025 AC-7/AC-8/AC-9: a refused send shows its reason with retry and remove; retry sends the same id and text, remove drops the row', async () => {
  await openRoom();
  await submit('to ghost');
  await act(async () => { posted[0]!.answer(400, { ok: false, code: 'TARGET_NOT_FOUND', name: 'ghost' }); });
  await settle(10);
  const wrap = wrapOf('to ghost');
  assert.ok(wrap !== null, 'the failed row stays');
  assert.ok(wrap!.textContent?.includes(en['messenger.composer.error.notFound']!.replace('{name}', 'ghost')), wrap!.textContent ?? '');
  assert.equal(spinnerState('to ghost').spinner, false, 'no spinner on a failed row');
  const button = (label: string) => Array.from(wrapOf('to ghost')?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((candidate) => candidate.textContent === label);
  assert.ok(button(en['messenger.delivery.retry']!) !== undefined, 'retry is offered');
  assert.ok(button(en['messenger.delivery.remove']!) !== undefined, 'remove is offered');

  await act(async () => { button(en['messenger.delivery.retry']!)!.click(); });
  await settle();
  assert.equal(posted.length, 2);
  assert.deepEqual([posted[1]!.body.text, posted[1]!.body.clientMsgId], [posted[0]!.body.text, posted[0]!.body.clientMsgId]);
  assert.equal(spinnerState('to ghost').spinner, true, 'sending again');
  await act(async () => { posted[1]!.answer(400, { ok: false, code: 'TARGET_NOT_FOUND', name: 'ghost' }); });
  await settle(10);

  await act(async () => { button(en['messenger.delivery.remove']!)!.click(); });
  await settle();
  assert.equal(rowsWith('to ghost'), 0, 'the row is gone');
});

// @req FR-MSG-025 AC-6
test('FR-MSG-025 AC-6: an outbox message with no seq shows the small spinner beside its sending label', async () => {
  detail = { ...detail, outbox: [{ ...message('snd', 9, 'hong', 'kept for the host'), seq: null, clientMsgId: 'cm_outbox0001' }] };
  restore();
  restore = install();
  await openRoom();
  assert.deepEqual(spinnerState('kept for the host'), { shown: true, spinner: true, label: en['messenger.delivery.sending'] });
});
