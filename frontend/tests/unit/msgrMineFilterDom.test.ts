// FR-MSG-042, FR-MSG-043: the filter button, its notice and what it leaves on screen; opening a run and loading earlier
// messages with the message below kept in view. Rendered under jsdom with a fake layout: every child of the log is
// 100px tall in a 300px view. Run with tsx and the asset stub loader (test:unit:messenger-dom).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, assertAbsent, cleanupAll, fakeServer, messengerLayer, pick, renderMessenger, roomOf, roomRow, settle, stateOf, summaryOf, useFakeServer, view } from './msgrDomHarness.ts';
import type { RoomDetail, RoomMessage } from '../../src/components/Messenger/messengerTypes.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const ROW = 100;
const VIEW = 300;

const proto = view().HTMLElement.prototype;
const isLog = (element: Element) => element.classList.contains('msgr-log');
const scroll = new WeakMap<Element, number>();
Object.defineProperty(proto, 'clientHeight', { configurable: true, get(this: HTMLElement) { return isLog(this) ? VIEW : 0; } });
Object.defineProperty(proto, 'scrollHeight', { configurable: true, get(this: HTMLElement) { return isLog(this) ? this.children.length * ROW : 0; } });
Object.defineProperty(proto, 'scrollTop', {
  configurable: true,
  get(this: HTMLElement) { return scroll.get(this) ?? 0; },
  set(this: HTMLElement, value: number) { scroll.set(this, Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight))); },
});
proto.getBoundingClientRect = function rect(this: HTMLElement) {
  const log = this.closest('.msgr-log');
  if (log === null || log === this) return { top: 0, bottom: VIEW, height: VIEW, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  let child: Element = this;
  while (child.parentElement !== log) child = child.parentElement!;
  const top = Array.from(log.children).indexOf(child) * ROW - log.scrollTop;
  return { top, bottom: top + ROW, height: ROW, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
};

const room = roomOf('mf', 'Filter room');
const agent = (seq: number, extra: Partial<RoomMessage> = {}): RoomMessage => ({
  seq, clientMsgId: `mf-${seq}`, roomId: 'mf', at: '2026-12-23T09:00:00Z', from: { node: 'kim', kind: 'agent', sessionKey: 'k2' }, to: [], text: `n${seq}`, ...extra,
});
const range = (from: number, to: number, extra: (seq: number) => Partial<RoomMessage> = () => ({})) => Array.from({ length: to - from + 1 }, (_, i) => agent(from + i, extra(from + i)));

let restore = () => {};
let requests: string[] = [];
function serve(latest: RoomMessage[], older: RoomMessage[] = []) {
  const detail = (messages: RoomMessage[]): RoomDetail => ({ room, messages, host: { node: 'hong', online: true }, outbox: [] });
  const base = fakeServer({ mf: detail(latest) });
  requests = base.requests;
  restore = useFakeServer({
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('before=')) {
        requests.push(`GET ${String(input)}`);
        return new Response(JSON.stringify({ ok: true, ...detail(older) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return base.fetch(input, init);
    }) as typeof fetch,
  });
}
test.afterEach(async () => { await cleanupAll(); restore(); });

async function openRoom() {
  await renderMessenger(stateOf([summaryOf(room)]));
  await pick(roomRow('Filter room'), 'Open');
  await settle(20);
}
const log = () => document.querySelector<HTMLElement>('.msgr-log')!;
const texts = () => Array.from(log().querySelectorAll('.msgr-text')).map((element) => element.textContent);
const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-chat button')).find((element) => element.textContent === en[label] || element.getAttribute('aria-label') === en[label]);
const click = async (label: string) => { await act(async () => { button(label)!.click(); }); await settle(20); };
const topOf = (text: string) => Array.from(log().querySelectorAll<HTMLElement>('.msgr-msg')).find((row) => row.querySelector('.msgr-text')?.textContent === text)?.getBoundingClientRect().top;

test('FR-MSG-042 AC-1/AC-2/AC-3/AC-4: the button leaves the messages this PC sent or got, with a notice that turns it off', async () => {
  serve([
    agent(1), agent(2, { to: ['hong'] }),
    agent(3, { from: { node: 'hong', kind: 'human' } }),
    agent(4, { text: '[lead → api-server] by name' }),
    agent(5, { from: { node: 'kim', kind: 'human' } }),
  ]);
  await openRoom();
  assert.equal(button('messenger.mine.toggle')!.getAttribute('aria-pressed'), 'false');
  assert.equal(texts().length, 5);
  await click('messenger.mine.toggle');
  assert.equal(button('messenger.mine.toggle')!.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(texts(), ['n2', 'n3', '[lead → api-server] by name']);
  assert.ok(document.querySelector('.msgr-chat')!.textContent!.includes(en['messenger.mine.on']!));
  await click('messenger.mine.showAll');
  assert.equal(texts().length, 5);
  assertAbsent(button('messenger.mine.showAll'), 'the notice is gone');
});

test('FR-MSG-042 AC-5/AC-6: a fold stays with its button, and opening it filters what came on screen', async () => {
  serve(range(1, 8, (seq) => (seq === 3 ? { to: ['hong::k1'] } : {})));
  await openRoom();
  await click('messenger.mine.toggle');
  assert.deepEqual(texts(), []);
  assert.ok(log().textContent!.includes(en['messenger.mine.emptyMore']!), log().textContent ?? '');
  const asked = requests.length;
  await click('messenger.fold.expand');
  assert.deepEqual(texts(), ['n3']);
  assert.equal(requests.length, asked, 'no request for the filter');
});

test('FR-MSG-042 AC-7: nothing is marked read while the filter is on', async () => {
  serve([agent(1), agent(2, { to: ['hong'] })]);
  await openRoom();
  const reads = () => requests.filter((request) => request.includes('/read')).length;
  await click('messenger.mine.toggle');
  const before = reads();
  assert.equal(before, 1, 'the open room was read once');
  await act(async () => { log().dispatchEvent(new (view().Event)('scroll', { bubbles: true })); });
  await settle();
  assert.equal(reads(), before);
});

test('FR-MSG-043 AC-1: opening a run keeps the message below in place with the one before it above', async () => {
  serve(range(1, 40));
  await openRoom();
  // separator, fold, n39, n40
  await act(async () => { log().scrollTop = 0; log().dispatchEvent(new (view().Event)('scroll', { bubbles: true })); });
  const before = topOf('n39');
  assert.equal(before, 200);
  await click('messenger.fold.expand');
  assert.equal(topOf('n39'), before);
  assert.equal(topOf('n38'), before! - ROW);
});

test('FR-MSG-043 AC-2/AC-3: earlier messages arrive above the first one, which stays in view, and the open run stays open', async () => {
  serve(range(51, 100), range(1, 50));
  await openRoom();
  await click('messenger.fold.expand');
  await act(async () => { log().scrollTop = 0; log().dispatchEvent(new (view().Event)('scroll', { bubbles: true })); });
  const before = topOf('n51');
  await click('messenger.room.loadOlder');
  assert.equal(texts().length, 100, 'nothing folded again');
  assert.equal(topOf('n51'), before);
  assert.equal(topOf('n50'), before! - ROW);
});

const scrollTo = async (top: number) => { await act(async () => { log().scrollTop = top; log().dispatchEvent(new (view().Event)('scroll', { bubbles: true })); }); };
const human = (from: number, to: number, mineSeqs: number[]) => range(from, to, (seq) => ({ from: { node: 'kim', kind: 'human' }, ...(mineSeqs.includes(seq) ? { to: ['hong'] } : {}) }));

test('FR-MSG-042 AC-1: turning the filter on away from the end shows the nearest messages of mine, not the oldest', async () => {
  serve(human(1, 40, [...Array.from({ length: 12 }, (_, i) => i + 1), 36, 37, 38, 39, 40]));
  await openRoom();
  await scrollTo(1500);
  await click('messenger.mine.toggle');
  const top = topOf('n36')!;
  assert.ok(top > 0 && top < VIEW, String(top));
});

test('FR-MSG-042 AC-1: turning the filter off without scrolling returns to the place it was turned on at', async () => {
  serve(human(1, 40, [30]));
  await openRoom();
  await scrollTo(900);
  const before = topOf('n9');
  await click('messenger.mine.toggle');
  await act(async () => { log().dispatchEvent(new (view().Event)('scroll', { bubbles: true })); });
  await click('messenger.mine.showAll');
  assert.equal(topOf('n9'), before);
});

test('FR-MSG-043 AC-2: with the filter on, a loaded page that only folds still leaves the first message in view', async () => {
  serve(human(51, 100, [51, 60, 70, 80]), range(1, 50));
  await openRoom();
  await click('messenger.mine.toggle');
  await scrollTo(0);
  const before = topOf('n51');
  await click('messenger.room.loadOlder');
  assert.equal(topOf('n51'), before);
  assert.ok(log().textContent!.includes(en['messenger.fold.expand']!));
});

test('FR-MSG-043 AC-1: a run opened with nothing of mine in it does not pull the reader down when a message arrives', async () => {
  const list = [...human(1, 10, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), ...range(11, 18)];
  serve(list);
  const { rerender } = await renderMessenger(stateOf([summaryOf(room)]));
  await pick(roomRow('Filter room'), 'Open');
  await settle(20);
  await click('messenger.mine.toggle');
  await click('messenger.fold.expand');
  await scrollTo(100);
  list.push(agent(19, { to: ['hong'] }));
  await rerender(messengerLayer(stateOf([summaryOf(room)]), async () => undefined, 1));
  await settle(20);
  assert.ok(texts().includes('n19'));
  assert.equal(log().scrollTop, 100);
});
