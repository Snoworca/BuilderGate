// FR-MSG-039 AC-1 AC-4 AC-6 AC-7 AC-9: the decision HTML card in a room, rendered under jsdom through the real messenger:
// the card and its actions, the isolated window's frame, the result taken from the frame and sent, the paste box of an
// older file and the result card that fills the decision window. Run with tsx and the asset stub loader
// (test:unit:messenger-dom). Elements are never handed to assert: their text, attributes and counts are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, cleanupAll, fakeServer, message, pick, renderMessenger, roomOf, roomRow, settle, stateOf, summaryOf, view } from './msgrDomHarness.ts';
import type { RoomAttachment, RoomDetail, RoomMessage } from '../../src/components/Messenger/messengerTypes.ts';
import { closeDecision, openDecisionIds, pendingDecisionImport } from '../../src/components/decision/decisionWindowStore.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;

const room = roomOf('dec', 'Decision room');
const REQUEST = 'a'.repeat(64);
const PLAIN = 'b'.repeat(64);
const RESULT = 'c'.repeat(64);
const RESULT_NAME = 'DR-0042-\uACB0\uACFC-Kim-Lee.txt';
const file = (id: string, name: string): RoomAttachment =>
  ({ id, name, size: 2048, mime: 'application/octet-stream', kind: 'file', href: `/api/messenger/rooms/dec/files/${id}`, state: 'here' });
const withFiles = (seq: number, attachments: RoomAttachment[]): RoomMessage => ({ ...message('dec', seq, 'kim', ''), attachments });

let detail: RoomDetail;
let requests: Array<{ method: string; url: string; body: string }> = [];
let canSend = true;
let resultBody = '';
let opened: string[] = [];
let restore = () => {};

function install() {
  const base = fakeServer({ dec: detail });
  const previousFetch = globalThis.fetch;
  const win = view() as unknown as { open: (...args: unknown[]) => unknown; HTMLAnchorElement: typeof HTMLAnchorElement };
  const previousOpen = win.open;
  win.open = (...args: unknown[]) => { opened.push(String(args[0])); return null; };
  const anchor = win.HTMLAnchorElement.prototype;
  const previousClick = anchor.click;
  anchor.click = function click(this: HTMLAnchorElement) { opened.push(this.getAttribute('href') ?? ''); };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/html-view') || url.includes('/decision-result') || url.includes('/file-links/') || url.includes('/rooms/dec/files/')) {
      requests.push({ method, url, body: typeof init?.body === 'string' ? init.body : '' });
      if (url.endsWith('/html-view')) return json({ ok: true, token: 'tok123', url: '/api/html-view/tok123/decision.html', canSend });
      if (url.includes('/decision-result')) return json({ ok: true, messageId: 'm1', seq: 9 });
      if (url.includes('/link')) return json({ ok: true, url: '/api/messenger/file-links/one' });
      if (url.includes('/file-links/')) return new Response(resultBody, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
      return json({ ok: true });
    }
    if (url.includes('/api/html-view/')) {
      requests.push({ method, url, body: '' });
      return new Response(null, { status: 204 });
    }
    if (url.startsWith('/api/messenger/rooms/dec') && method === 'GET') return json({ ok: true, ...detail });
    return base.fetch(input, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = previousFetch; win.open = previousOpen; anchor.click = previousClick; };
}

test.beforeEach(() => {
  detail = {
    room,
    messages: [withFiles(1, [file(REQUEST, 'DR-0042-Login plan.html'), file(PLAIN, 'page.html')]), withFiles(2, [file(RESULT, RESULT_NAME)])],
    host: { node: 'hong', online: true },
    outbox: [],
  };
  requests = [];
  canSend = true;
  resultBody = '';
  opened = [];
  restore = install();
});
test.afterEach(async () => {
  await cleanupAll();
  restore();
  for (const id of openDecisionIds()) closeDecision(id);
});

async function openRoom() {
  await renderMessenger(stateOf([summaryOf(room)]));
  await pick(roomRow('Decision room'), 'Open');
  await settle(20);
}

const cards = () => Array.from(document.querySelectorAll<HTMLElement>('.msgr-att-card'));
const cardOf = (name: string) => cards().find((card) => card.querySelector('.msgr-att-name')?.textContent === name);
const buttonsOf = (element: Element | undefined) => Array.from(element?.querySelectorAll('button') ?? []).map((button) => button.textContent?.trim() ?? '');
const buttonIn = (element: Element | undefined | null, label: string) => Array.from(element?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((button) => button.textContent?.trim() === label);
const frame = () => document.querySelector<HTMLIFrameElement>('iframe.msgr-decision-frame');
const posts = (part: string) => requests.filter((request) => request.method === 'POST' && request.url.includes(part));

async function openDecisionWindow() {
  await openRoom();
  const decide = buttonIn(cardOf('DR-0042-Login plan.html'), en['messenger.decisionFile.decide']);
  assert.ok(decide, 'the decide action');
  await act(async () => { decide.click(); });
  await settle(20);
}

async function postFromFrame(data: unknown, source: unknown) {
  await act(async () => {
    view().dispatchEvent(new (view().MessageEvent)('message', { data, source: source as Window }));
  });
  await settle(10);
}

test('FR-MSG-039 AC-1: a decision HTML file has Decide and Save; any other HTML file can only be saved', async () => {
  await openRoom();
  assert.deepEqual(buttonsOf(cardOf('DR-0042-Login plan.html')), [en['messenger.attachment.save'], en['messenger.decisionFile.decide']]);
  assert.deepEqual(buttonsOf(cardOf('page.html')), [en['messenger.attachment.save']]);
});

test('FR-MSG-039 AC-4: Decide opens the isolated window: a frame with only allow-scripts allow-forms allow-modals, never a tab of the app', async () => {
  await openDecisionWindow();
  assert.deepEqual(posts('/html-view').map((request) => request.url), [`/api/messenger/rooms/dec/files/${REQUEST}/html-view`]);
  assert.equal(document.querySelectorAll('iframe').length, 1);
  const element = frame();
  assert.ok(element, 'the frame');
  assert.equal(element.getAttribute('sandbox'), 'allow-scripts allow-forms allow-modals');
  assert.equal(element.getAttribute('src'), '/api/html-view/tok123/decision.html');
  assert.equal(element.getAttribute('allow'), null);
  assert.equal(element.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(element.getAttribute('srcdoc'), null);
  assert.deepEqual(opened, [], 'no new tab and no link of the app origin');
  await cleanupAll();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(requests.filter((request) => request.method === 'DELETE').map((request) => request.url), ['/api/html-view/tok123'], 'closing revokes the token');
});

test('FR-MSG-039 AC-6: a result is taken only from the frame itself, shown, and sent on the click', async () => {
  await openDecisionWindow();
  const text = 'Summary\n-----\nBGDR1:abc;';
  await postFromFrame({ type: 'bgdr-result', text: 'from elsewhere' }, view());
  await postFromFrame({ type: 'bgdr-other', text }, frame()?.contentWindow);
  await postFromFrame({ type: 'bgdr-result', text: 'x'.repeat(64 * 1024 + 1) }, frame()?.contentWindow);
  assert.equal(document.querySelector('.msgr-decision-preview'), null, 'nothing taken yet');
  await postFromFrame({ type: 'bgdr-result', text }, frame()?.contentWindow);
  assert.equal(document.querySelector('.msgr-decision-preview')?.textContent, text);
  assert.equal(posts('/decision-result').length, 0, 'not sent before the click');
  const send = buttonIn(document.querySelector('.msgr-decision-window'), en['messenger.decisionFile.send']);
  assert.ok(send, 'the send button');
  await act(async () => { send.click(); });
  await settle(20);
  const sent = posts('/decision-result');
  assert.deepEqual(sent.map((request) => request.url), ['/api/messenger/rooms/dec/decision-result']);
  const body = JSON.parse(sent[0].body) as { text?: string; clientMsgId?: string };
  assert.equal(body.text, text);
  assert.match(body.clientMsgId ?? '', /^cm_[A-Za-z0-9]{8,40}$/u);
  assert.equal(document.querySelectorAll('.msgr-decision-window').length, 0, 'the window closes once sent');
});

test('FR-MSG-039 AC-7: a file made by an older build gets a paste box whose text is sent instead', async () => {
  canSend = false;
  await openDecisionWindow();
  const box = document.querySelector<HTMLTextAreaElement>('.msgr-decision-paste');
  assert.ok(box, 'the paste box');
  await act(async () => {
    Object.getOwnPropertyDescriptor(view().HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'pasted\n-----\nBGDR1:p;');
    box.dispatchEvent(new (view().Event)('input', { bubbles: true }));
  });
  await settle(10);
  const send = buttonIn(document.querySelector('.msgr-decision-window'), en['messenger.decisionFile.send']);
  await act(async () => { send?.click(); });
  await settle(20);
  const sent = posts('/decision-result');
  assert.equal(sent.length, 1);
  assert.equal((JSON.parse(sent[0].body) as { text?: string }).text, 'pasted\n-----\nBGDR1:p;');
});

test('FR-MSG-039 AC-7: a current file has no paste box', async () => {
  await openDecisionWindow();
  assert.equal(document.querySelector('.msgr-decision-paste'), null);
});

test('FR-MSG-039 AC-9: a result card fills the decision window with at most 64 KiB of the file', async () => {
  resultBody = 'r'.repeat(70 * 1024);
  await openRoom();
  assert.deepEqual(buttonsOf(cardOf(RESULT_NAME)), [en['messenger.attachment.save'], en['messenger.decisionFile.fill']]);
  const fill = buttonIn(cardOf(RESULT_NAME), en['messenger.decisionFile.fill']);
  await act(async () => { fill?.click(); });
  await settle(30);
  assert.deepEqual(posts('/link').map((request) => request.url), [`/api/messenger/rooms/dec/files/${RESULT}/link`]);
  assert.deepEqual(openDecisionIds(), ['DR-0042']);
  assert.equal(pendingDecisionImport('DR-0042')?.text.length, 64 * 1024);
  assert.deepEqual(opened, [], 'the file is read, not opened or saved');
});
