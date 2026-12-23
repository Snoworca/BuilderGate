// FR-DEC-023, FR-DEC-024, SEC-DEC-005, IR-DEC-009: the bridge between DecisionService and Telegram. The real service on an
// in-memory database, a Telegram that answers from memory, a hand-set clock and a store file in a temporary folder.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SqliteDatabase } from '../../../utils/nodeSqlite.js';
import { openDecisionDatabase } from '../decisionDatabase.js';
import { DecisionService } from '../DecisionService.js';
import { TelegramDecisionBridge, TelegramSettingsError } from './TelegramDecisionBridge.js';
import type { TelegramResult } from './telegramBotApi.js';

const CHAT = '4242';
const TOKEN = '111222:SECRET-token-WXYZ';
const MINUTE = 60_000;
const cipher = { encrypt: (plain: string) => `enc(${Buffer.from(plain).toString('base64')})`, decrypt: (stored: string) => Buffer.from(stored.slice(4, -1), 'base64').toString() };

const body = (fields: Record<string, unknown> = {}) => JSON.stringify({
  title: 'Pick', lang: 'en', background: 'Why this matters',
  items: [
    { key: 'when', title: 'When', question: 'When?', type: 'single', options: [{ key: 'a', label: 'Now' }, { key: 'b', label: 'Later', recommended: true }] },
    { key: 'where', title: 'Where', question: 'Where?', type: 'multiple', min: 2, max: 2, options: [{ key: 'x', label: 'X', recommended: true }, { key: 'y', label: 'Y', recommended: true }, { key: 'z', label: 'Z' }] },
    { title: 'Else', question: 'Else?', type: 'text', maxLength: 10 },
  ],
  ...fields,
});

interface Call { method: string; body: Record<string, any> }

/** Telegram from memory: messages by id, updates handed out once, and failures on demand. */
function fakeTelegram() {
  const calls: Call[] = [];
  const messages = new Map<number, string>();
  const keyboards = new Map<number, Array<Array<{ text: string; callback_data: string; style?: string }>>>();
  const updates: Array<Record<string, any>> = [];
  const failures: Array<{ method: string; result: TelegramResult<never> }> = [];
  const rich = new Set<number>();
  let lost = 0;
  let nextMessage = 100;
  let nextUpdate = 1;
  let wake: (() => void) | null = null;
  const of = (method: string) => calls.filter((call) => call.method === method);
  const push = (update: Record<string, unknown>) => { updates.push({ update_id: nextUpdate++, ...update }); wake?.(); };
  return {
    calls, messages, keyboards, of, updates,
    /** The next request message arrives, but its answer does not. */
    loseAnswer: () => { lost += 1; },
    fail: (method: string, result: TelegramResult<never>) => { failures.push({ method, result }); },
    press: (data: string, messageId: number, from = CHAT, chat = from) => push({ callback_query: { id: `cb${nextUpdate}`, from: { id: Number(from) }, message: { message_id: messageId, chat: { id: Number(chat) } }, data } }),
    pinned: (messageId: number, of: number) => push({ message: { message_id: messageId, from: { id: 111222, is_bot: true }, chat: { id: Number(CHAT) }, pinned_message: { message_id: of } } }),
    say: (text: string, options: { from?: string; replyTo?: number } = {}) => {
      const id = nextMessage++;
      messages.set(id, text);
      push({ message: { message_id: id, from: { id: Number(options.from ?? CHAT) }, chat: { id: Number(options.from ?? CHAT) }, text, ...(options.replyTo ? { reply_to_message: { message_id: options.replyTo } } : {}) } });
      return id;
    },
    api: {
      call: async (method: string, request: Record<string, any> = {}, options: { signal?: AbortSignal } = {}): Promise<TelegramResult<any>> => {
        const failure = failures.findIndex((entry) => entry.method === method);
        if (method !== 'getUpdates') calls.push({ method, body: request });
        if (failure >= 0) return failures.splice(failure, 1)[0].result;
        if (method === 'getUpdates') {
          for (;;) {
            if (options.signal?.aborted) return { ok: false, status: 0, error: 'aborted' };
            const from = request.offset ?? 0;
            const ready = updates.filter((update) => update.update_id >= from);
            if (ready.length > 0 || request.timeout === 0) return { ok: true, result: ready };
            await new Promise<void>((resolve) => { wake = resolve; options.signal?.addEventListener('abort', () => resolve(), { once: true }); });
          }
        }
        if (method === 'sendRichMessage' || method === 'sendMessage') {
          if (request.reply_parameters && !request.reply_parameters.allow_sending_without_reply && !messages.has(request.reply_parameters.message_id)) {
            return { ok: false, status: 400, error: 'Bad Request: message to be replied not found' };
          }
          const id = nextMessage++;
          messages.set(id, request.rich_message?.markdown ?? request.text);
          if (request.rich_message) rich.add(id);
          keyboards.set(id, request.reply_markup?.inline_keyboard ?? []);
          if (request.rich_message && lost > 0) { lost -= 1; return { ok: false, status: 0, error: 'timed out' }; }
          return { ok: true, result: { message_id: id } };
        }
        if (method === 'forwardMessage') {
          const original = messages.get(request.message_id);
          if (original === undefined) return { ok: false, status: 400, error: 'Bad Request: message to forward not found' };
          const id = nextMessage++;
          messages.set(id, original);
          return { ok: true, result: { message_id: id, ...(rich.has(request.message_id) ? { rich_message: { blocks: [{ text: original }] } } : { text: original }) } };
        }
        if (method === 'editMessageText') {
          messages.set(request.message_id, request.rich_message.markdown);
          keyboards.set(request.message_id, request.reply_markup?.inline_keyboard ?? []);
        }
        if (method === 'deleteMessage') messages.delete(request.message_id);
        return { ok: true, result: true };
      },
    },
  };
}

async function harness(t: TestContext, options: { enabled?: boolean; file?: string } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bg-telegram-'));
  const file = options.file ?? path.join(dir, 'decision-telegram.json');
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true);
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  let now = Date.parse('2026-12-22T00:00:00.000Z');
  let watching = false;
  let alive = true;
  let agentBusy = false;
  const typed: string[] = [];
  const logs: string[] = [];
  const tokens: string[] = [];
  let bridge: TelegramDecisionBridge | undefined;
  const service = new DecisionService({
    db,
    clock: { now: () => new Date(now) },
    paster: { paste: async (_key, text) => { typed.push(text); return { ok: true }; } },
    notifier: { changed: (id) => bridge?.changed(id) },
    sessions: { isOpen: () => alive },
    terminal: { read: () => ({ open: alive, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: agentBusy }) },
  });
  const telegram = fakeTelegram();
  const waits: number[] = [];
  const make = () => new TelegramDecisionBridge({
    service: () => service, file, cipher, now: () => now, watching: () => watching, tickMs: null,
    createApi: (token) => { tokens.push(token); return telegram.api; },
    sleep: async (ms) => { waits.push(ms); await new Promise((resolve) => setImmediate(resolve)); },
    log: (message) => { logs.push(message); },
  });
  bridge = make();
  await bridge.initialize();
  if (options.enabled !== false) await bridge.updateSettings({ enabled: true, botToken: TOKEN, chatId: CHAT, lang: 'en' });
  t.after(async () => { await bridge?.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      await service.deliveriesSettled();
      await bridge?.settled();
    }
  };
  // Until the bot waits for updates, so a failure set by a test meets the next bridge.
  await settle();
  return {
    service, telegram, typed, logs, tokens, waits, file, db, settle,
    get bridge() { return bridge as TelegramDecisionBridge; },
    restart: async () => { await bridge?.stop(); bridge = make(); await bridge.initialize(); },
    advance: async (ms: number) => { now += ms; await bridge?.tick(); await settle(); },
    set: (values: { watching?: boolean; alive?: boolean; busy?: boolean }) => {
      watching = values.watching ?? watching; alive = values.alive ?? alive; agentBusy = values.busy ?? agentBusy;
    },
    register: async (fields: Record<string, unknown> = {}) => {
      const registered = service.register({ body: body(fields), requester: { sessionKey: 'A', alias: 'Alpha', workspaceName: 'Work' } });
      assert.equal(registered.ok, true, JSON.stringify(registered));
      await settle();
      return (registered as { decision: { id: string } }).decision.id;
    },
    draft: (id: string, itemNo: number) => {
      const got = service.get(id);
      return got.ok ? got.decision.draft.find((answer) => answer.itemNo === itemNo) : undefined;
    },
    status: (id: string) => { const got = service.get(id); return got.ok ? got.decision.status : null; },
    sentId: (index = 0) => [...telegram.messages].filter(([, text]) => /^## |^<details><summary>/.test(text))[index]?.[0] as number,
    press: async (data: string, messageId: number, from?: string, chat?: string) => { telegram.press(data, messageId, from, chat); await settle(); },
    say: async (text: string, extra?: { from?: string; replyTo?: number }) => { const id = telegram.say(text, extra); await settle(); return id; },
  };
}

/** The buttons under a message, which Telegram keeps apart from its text. */
const below = (h: Awaited<ReturnType<typeof harness>>, message: number) =>
  (h.telegram.keyboards.get(message) ?? []).flat().map(({ text, callback_data: data, style }) => ({ text, data, style }));
const told = (h: Awaited<ReturnType<typeof harness>>) => {
  const { text, show_alert: alert = false } = h.telegram.of('answerCallbackQuery').at(-1)?.body ?? {};
  return { text, alert };
};

test('FR-DEC-024 AC-2 SEC-DEC-005 AC-1: a new request is one message when nobody watches; nothing is called while it is off', async (t) => {
  const off = await harness(t, { enabled: false });
  await off.register();
  assert.deepEqual([off.tokens, off.telegram.calls], [[], []]);
  const h = await harness(t);
  await h.register();
  assert.equal(h.telegram.of('sendRichMessage').length, 1);
  assert.equal(h.telegram.of('sendRichMessage')[0].body.chat_id, CHAT);
  await h.advance(10 * MINUTE);
  assert.equal(h.telegram.of('sendRichMessage').length, 1);
});

test('FR-DEC-024 AC-3: a request waits while a screen is in use, for five minutes at most, and not at all once decided', async (t) => {
  const h = await harness(t);
  h.set({ watching: true });
  await h.register();
  await h.advance(4 * MINUTE);
  assert.equal(h.telegram.of('sendRichMessage').length, 0);
  await h.advance(MINUTE);
  assert.equal(h.telegram.of('sendRichMessage').length, 1, 'five minutes old');
  const decided = await h.register({ title: 'Second' });
  h.service.dismiss(decided);
  h.set({ watching: false });
  await h.advance(6 * MINUTE);
  assert.equal(h.telegram.of('sendRichMessage').length, 1, 'closed before it was due');
  h.set({ watching: true });
  await h.register({ title: 'Third' });
  h.set({ watching: false });
  await h.advance(10_000);
  assert.equal(h.telegram.of('sendRichMessage').length, 2, 'the user left');
});

test('FR-DEC-024 AC-4: turning it on sends no request registered before', async (t) => {
  const h = await harness(t, { enabled: false });
  await h.register();
  await h.advance(1000);
  await h.bridge.updateSettings({ enabled: true, botToken: TOKEN, chatId: CHAT });
  await h.advance(10 * MINUTE);
  assert.equal(h.telegram.of('sendRichMessage').length, 0);
});

test('FR-DEC-023 AC-1: buttons write the draft of the decision window and keep its note', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const message = h.sentId();
  h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: [], note: 'typed on the PC' }] });
  await h.press(`${id}:p0:1`, message);
  await h.press(`${id}:p1:1`, message);
  assert.deepEqual([h.draft(id, 1)?.selectedOptionKeys, h.draft(id, 1)?.note, h.draft(id, 1)?.itemKey], [['b'], 'typed on the PC', 'when']);
  await h.press(`${id}:p2:2`, message);
  await h.press(`${id}:p0:2`, message);
  assert.deepEqual(h.draft(id, 2)?.selectedOptionKeys, ['x', 'z']);
  await h.press(`${id}:p1:2`, message);
  assert.deepEqual(h.draft(id, 2)?.selectedOptionKeys, ['x', 'z'], 'max is 2');
  assert.equal(h.telegram.of('answerCallbackQuery').at(-1)?.body.show_alert, true);
  await h.press(`${id}:p2:2`, message);
  assert.deepEqual(h.draft(id, 2)?.selectedOptionKeys, ['x']);
  assert.match(h.telegram.messages.get(message) ?? '', /✅ \*\*\(b\) Later/);
  assert.equal(h.telegram.of('sendRichMessage').length, 1, 'the same message all along');
});

test('FR-DEC-023 AC-2 AC-9: own words go into the draft and leave the chat; words too long are refused with a reason', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const message = h.sentId();
  await h.press(`${id}:w:1`, message);
  const prompt = h.telegram.of('sendMessage').at(-1);
  assert.equal(prompt?.body.reply_markup.force_reply, true);
  await h.say('tomorrow');
  assert.deepEqual([h.draft(id, 1)?.otherText, h.draft(id, 1)?.selectedOptionKeys], ['tomorrow', []]);
  assert.deepEqual([...h.telegram.messages.keys()], [message], 'the prompt and the sent text are gone');
  await h.press(`${id}:w:3`, message);
  await h.say('far more than ten characters');
  assert.equal(h.draft(id, 3), undefined);
  assert.match([...h.telegram.messages.values()].at(-1) ?? '', /longer than this question allows/);
  assert.ok([...h.telegram.messages.values()].includes('far more than ten characters'), 'the words are still there to shorten');
  await h.press(`${id}:w:3`, message);
  await h.say('short');
  assert.equal(h.draft(id, 3)?.text, 'short');
  assert.deepEqual([...h.telegram.messages.values()].slice(1), ['far more than ten characters'], 'only the refused words are left');
});

test('FR-DEC-023 AC-3 AC-4 AC-5: a question and its explanation stay inside the message', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const message = h.sentId();
  await h.press(`${id}:q:2`, message);
  await h.say('What is Z?');
  assert.match(h.typed.at(-1) ?? '', /What is Z\?/, 'typed into the session');
  assert.match(h.telegram.messages.get(message) ?? '', /What is Z\?[\s\S]*writing the answer/);
  await h.press(`${id}:q:2`, message);
  assert.equal(h.telegram.of('answerCallbackQuery').at(-1)?.body.show_alert, true);
  assert.deepEqual([...h.telegram.messages.keys()], [message], 'no second prompt');
  h.service.explain(id, { item: 2, markdown: 'Z is **last**.', answerer: { sessionKey: 'A', alias: 'Alpha' } });
  await h.settle();
  assert.match(h.telegram.messages.get(message) ?? '', /<details open><summary>💬 What is Z\?<\/summary>\n\nZ is \*\*last\*\*\./);
  const notice = h.telegram.of('sendMessage').at(-1);
  assert.equal(notice?.body.reply_parameters.message_id, message);
  assert.equal(h.telegram.messages.size, 2);
  await h.press(`${id}:p0:1`, message);
  assert.deepEqual([...h.telegram.messages.keys()], [message], 'the notice is gone');
  const listed = h.service.list('pending');
  assert.equal(listed.ok && listed.decisions[0].unreadAnswers, 0, 'read on the phone, so read in the header too');
});

test('FR-DEC-023 AC-9: a question to a closed session is refused with the reason', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  h.set({ alive: false });
  await h.press(`${id}:q:1`, h.sentId());
  await h.say('Still there?');
  assert.match([...h.telegram.messages.values()].at(-1) ?? '', /session that asked is closed/);
  assert.ok([...h.telegram.messages.values()].includes('Still there?'), 'the question is not lost');
});

test('FR-DEC-023 AC-6 AC-7 AC-8: recommendations fill only what is open, a gap blocks Submit, and two presses submit once', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const message = h.sentId();
  await h.press(`${id}:p0:1`, message);
  await h.press(`${id}:s:0`, message);
  assert.equal(h.status(id), 'pending');
  assert.match(h.telegram.of('answerCallbackQuery').at(-1)?.body.text, /2, 3$/);
  await h.press(`${id}:r:0`, message);
  assert.deepEqual([h.draft(id, 1)?.selectedOptionKeys, h.draft(id, 1)?.via], [['a'], 'user']);
  assert.deepEqual([h.draft(id, 2)?.selectedOptionKeys, h.draft(id, 2)?.via], [['x', 'y'], 'recommended-fill']);
  await h.press(`${id}:w:3`, message);
  await h.say('no');
  h.telegram.press(`${id}:s:0`, message);
  h.telegram.press(`${id}:s:0`, message);
  await h.settle();
  assert.equal(h.status(id), 'decided');
  assert.equal(h.typed.length, 1);
  const last = h.telegram.messages.get(message) ?? '';
  assert.match(last, /Answered in Telegram\. The answer was sent to the session\./);
  assert.doesNotMatch(last, /<tg-button/);
});

test('FR-DEC-023 AC-8: a held result shows why it waits, then that it went in', async (t) => {
  const h = await harness(t);
  const id = await h.register({ items: [{ title: 'One', question: 'One?', type: 'single', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }] });
  h.set({ busy: true });
  await h.press(`${id}:p0:1`, h.sentId());
  await h.press(`${id}:s:0`, h.sentId());
  await h.advance(10_000);
  assert.match(h.telegram.messages.get(h.sentId()) ?? '', /the agent is working/);
  h.set({ busy: false });
  h.service.retryHeldDeliveries();
  await h.settle();
  assert.match(h.telegram.messages.get(h.sentId()) ?? '', /was sent to the session/);
});

test('FR-DEC-024 AC-5: an answer, a cancel and a replacement in BuilderGate close the message without an alert', async (t) => {
  const h = await harness(t);
  const [first, second, third] = [await h.register(), await h.register({ title: 'Second' }), await h.register({ title: 'Third' })];
  const alerts = h.telegram.of('sendMessage').length + h.telegram.of('sendRichMessage').length;
  h.service.submit(first, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['a'] }] });
  h.service.cancel(second);
  await h.settle();
  assert.match(h.telegram.messages.get(h.sentId(0)) ?? '', /\(a\) Now[\s\S]*Answered in BuilderGate/);
  assert.match(h.telegram.messages.get(h.sentId(1)) ?? '', /cancelled/);
  assert.equal(h.telegram.of('sendMessage').length + h.telegram.of('sendRichMessage').length, alerts);
  const replaced = h.service.register({ body: body({ title: 'Fourth' }), requester: { sessionKey: 'A', alias: 'Alpha' }, replacesId: third });
  assert.equal(replaced.ok, true);
  await h.settle();
  assert.match(h.telegram.messages.get(h.sentId(2)) ?? '', /DR-0004/);
  const edits = h.telegram.of('editMessageText').length;
  await h.advance(MINUTE);
  assert.equal(h.telegram.of('editMessageText').length, edits, 'nothing new, nothing sent');
});

test('FR-DEC-024 AC-6: a restart keeps the message, the open prompt and the update number, and catches up', async (t) => {
  const h = await harness(t);
  const first = await h.register();
  const second = await h.register({ title: 'Second' });
  await h.press(`${first}:p2:2`, h.sentId(0));
  await h.press(`${first}:w:1`, h.sentId(0));
  await h.bridge.stop();
  h.service.dismiss(second);
  await h.restart();
  await h.settle();
  assert.equal(h.telegram.of('sendRichMessage').length, 2, 'none is sent again');
  assert.deepEqual(h.draft(first, 2)?.selectedOptionKeys, ['z'], 'an old press is not toggled back');
  assert.match(h.telegram.messages.get(h.sentId(1)) ?? '', /without an answer/);
  await h.say('after the restart');
  assert.equal(h.draft(first, 1)?.otherText, 'after the restart');
});

test('FR-DEC-024 AC-7: a failed send is tried again, a slow-down is waited out, and the service never notices', async (t) => {
  const h = await harness(t);
  h.telegram.fail('sendRichMessage', { ok: false, status: 0, error: 'fetch failed' });
  await h.register();
  assert.equal(h.telegram.messages.size, 0);
  h.telegram.fail('sendRichMessage', { ok: false, status: 0, error: 'fetch failed' });
  await h.advance(10_000);
  assert.equal(h.logs.length, 1, 'the same failure is logged once');
  await h.advance(10_000);
  assert.equal(h.telegram.messages.size, 1);
  h.telegram.fail('sendRichMessage', { ok: false, status: 429, error: 'Too Many Requests', retryAfterMs: 7000 });
  await h.register({ title: 'Second' });
  assert.ok(h.waits.includes(7000), String(h.waits));
  assert.equal(h.telegram.messages.size, 2);
});

test('FR-DEC-022 AC-4 FR-DEC-024 AC-7: a message Telegram refuses goes out in its shortest form, once', async (t) => {
  const h = await harness(t);
  h.telegram.fail('sendRichMessage', { ok: false, status: 400, error: 'Bad Request: RICH_MESSAGE_INVALID' });
  await h.register();
  assert.equal(h.telegram.messages.size, 1);
  assert.match([...h.telegram.messages.values()][0], /Too long for one message|left out/);
  h.telegram.fail('sendRichMessage', { ok: false, status: 400, error: 'Bad Request: X' });
  h.telegram.fail('sendRichMessage', { ok: false, status: 400, error: 'Bad Request: X' });
  await h.register({ title: 'Second' });
  const tries = h.telegram.of('sendRichMessage').length;
  await h.advance(MINUTE);
  assert.equal(h.telegram.of('sendRichMessage').length, tries, 'a request Telegram never takes is not sent for ever');
});

// @req FR-DEC-024
test('FR-DEC-024 AC-5 AC-11: a request its agent revised keeps its one message, and Submit there sends the new version', async (t) => {
  const h = await harness(t);
  const items = [{ title: 'One', question: 'One?', type: 'single', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }, { key: 'c', label: 'C' }] }];
  const id = await h.register({ items });
  const message = h.sentId();
  assert.equal(h.service.revise(id, { reason: 'A is gone', operations: [{ op: 'removeOption', item: 1, option: 'a' }] }, { sessionKey: 'A' }).ok, true);
  await h.settle();
  assert.equal(h.telegram.of('sendRichMessage').length, 1, 'edited, not sent again');
  assert.doesNotMatch(h.telegram.messages.get(message) ?? '', /\(a\)/);
  await h.press(`${id}:p1:1:2`, message);
  assert.deepEqual(h.draft(id, 1)?.selectedOptionKeys, ['c']);
  await h.press(`${id}:s:0:2`, message);
  assert.equal(h.status(id), 'decided');
});

// @req FR-DEC-024
test('FR-DEC-024 AC-12: a button of a message that still shows the earlier version changes nothing and says the request changed', async (t) => {
  const h = await harness(t);
  const items = [{ title: 'One', question: 'One?', type: 'single', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }, { key: 'c', label: 'C' }] }];
  const id = await h.register({ items });
  const message = h.sentId();
  for (let failed = 0; failed < 3; failed += 1) h.telegram.fail('editMessageText', { ok: false, status: 0, error: 'timed out' });
  h.service.revise(id, { reason: 'A is gone', operations: [{ op: 'removeOption', item: 1, option: 'a' }] }, { sessionKey: 'A' });
  await h.settle();
  assert.match(h.telegram.messages.get(message) ?? '', /\(a\)/, 'the edit did not arrive');
  await h.press(`${id}:p1:1`, message);
  assert.equal(h.draft(id, 1), undefined, '(b) was pressed; the button number means (c) now');
  assert.match(h.telegram.of('answerCallbackQuery').at(-1)?.body.text ?? '', /changed/);
  assert.doesNotMatch(h.telegram.messages.get(message) ?? '', /\(a\)/, 'brought up to date by the press');
  await h.press(`${id}:p0:1:2`, message);
  assert.deepEqual(h.draft(id, 1)?.selectedOptionKeys, ['b']);
});

test('FR-DEC-024 AC-8: a stored message of a request that is another one now is dropped', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const old = h.sentId();
  h.db.prepare('UPDATE decision_requests SET doc_hash = ? WHERE id = ?').run('other', id);
  await h.advance(1000);
  assert.equal(h.telegram.of('sendRichMessage').length, 2, 'the new request gets its own message');
  await h.press(`${id}:p0:1`, old);
  assert.equal(h.draft(id, 1), undefined);
});

test('SEC-DEC-005 AC-2 AC-4: other people, other chats, other messages and closed requests change nothing', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const other = await h.register({ title: 'Second' });
  const message = h.sentId(0);
  await h.press(`${id}:p0:1`, message, '999');
  await h.press(`${id}:p0:1`, message, CHAT, '-100200');
  await h.press(`${id}:p0:1`, message, '999', CHAT);
  await h.press(`${other}:p0:1`, message);
  await h.press(`${id}:p9:1`, message);
  await h.press('garbage', message);
  await h.press(`${id}:w:1`, message);
  await h.say('from a stranger', { from: '999' });
  assert.equal(h.draft(id, 1), undefined);
  assert.equal(h.draft(other, 1), undefined);
  h.service.dismiss(id);
  await h.settle();
  await h.press(`${id}:p0:1`, message);
  assert.match(h.telegram.of('answerCallbackQuery').at(-1)?.body.text, /no longer/);
});

test('SEC-DEC-005 AC-3 IR-DEC-009 AC-2: settings are checked and applied without a restart', async (t) => {
  const h = await harness(t, { enabled: false });
  const refused = async (input: Record<string, unknown>, field: string) => assert.rejects(h.bridge.updateSettings(input), (error: unknown) => error instanceof TelegramSettingsError && error.field === field);
  await refused({ enabled: true }, 'botToken');
  await refused({ enabled: true, botToken: TOKEN }, 'chatId');
  await refused({ chatId: '-1001234' }, 'chatId');
  await refused({ chatId: 'me' }, 'chatId');
  assert.equal(h.bridge.getState().enabled, false, 'a refused change stores nothing');
  assert.equal(h.bridge.getState().botTokenSet, false);
  await h.bridge.updateSettings({ botToken: TOKEN, chatId: CHAT });
  await h.bridge.updateSettings({ enabled: true });
  await h.settle();
  assert.deepEqual(h.bridge.getState(), { enabled: true, botTokenSet: true, botTokenHint: '●●●●WXYZ', chatId: CHAT, connection: { state: 'connected', error: null } });
  await h.bridge.updateSettings({ enabled: false });
  await h.register();
  assert.equal(h.telegram.of('sendRichMessage').length, 0);
  assert.equal(h.bridge.getState().connection.state, 'off');
  await h.bridge.updateSettings({ enabled: true });
  await refused({ clearBotToken: true }, 'botToken');
});

test('SEC-DEC-005 AC-5 IR-DEC-009 AC-5: the token is stored encrypted and shown nowhere; a second receiver is named', async (t) => {
  const h = await harness(t);
  h.telegram.fail('getUpdates', { ok: false, status: 409, error: 'Conflict: terminated by other getUpdates request' });
  await h.restart();
  await new Promise((resolve) => setImmediate(resolve));
  h.telegram.fail('editMessageText', { ok: false, status: 0, error: 'fetch failed' });
  const id = await h.register();
  await h.press(`${id}:p0:1`, h.sentId());
  assert.ok(!readFileSync(h.file, 'utf8').includes('SECRET'));
  assert.ok(!JSON.stringify(h.bridge.getState()).includes('SECRET'));
  assert.ok(!h.logs.join('\n').includes('SECRET'));
  assert.ok(h.logs.some((line) => line.includes('Conflict')), h.logs.join('\n'));
});

test('IR-DEC-009 AC-3: the test message uses the typed values, else the stored ones', async (t) => {
  const h = await harness(t, { enabled: false });
  assert.equal((await h.bridge.testMessage({})).ok, false);
  assert.equal((await h.bridge.testMessage({ botToken: 'typed:token', chatId: '77' })).ok, true);
  assert.deepEqual([h.tokens.at(-1), h.telegram.of('sendMessage').at(-1)?.body.chat_id], ['typed:token', '77']);
  await h.bridge.updateSettings({ botToken: TOKEN, chatId: CHAT });
  await h.bridge.testMessage({});
  assert.deepEqual([h.tokens.at(-1), h.telegram.of('sendMessage').at(-1)?.body.chat_id], [TOKEN, CHAT]);
});

test('FR-DEC-023 AC-6: recommendations leave an item begun below its min and own words as they are', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const message = h.sentId();
  await h.press(`${id}:p2:2`, message);
  await h.press(`${id}:r:0`, message);
  assert.deepEqual(h.draft(id, 2)?.selectedOptionKeys, ['z']);
  assert.deepEqual(h.draft(id, 1)?.selectedOptionKeys, ['b']);
  assert.ok(!below(h, message).some(({ data }) => data.endsWith(':r:0')), 'nothing is left to fill');
});

test('FR-DEC-023 AC-1 AC-2: own words take no option place, as in the decision window', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const message = h.sentId();
  await h.press(`${id}:p0:2`, message);
  await h.press(`${id}:p1:2`, message);
  await h.press(`${id}:w:2`, message);
  await h.say('and a fourth');
  assert.deepEqual([h.draft(id, 2)?.selectedOptionKeys, h.draft(id, 2)?.otherText], [['x', 'y'], 'and a fourth']);
  await h.press(`${id}:p0:2`, message);
  await h.press(`${id}:p2:2`, message);
  assert.deepEqual([h.draft(id, 2)?.selectedOptionKeys, h.draft(id, 2)?.otherText], [['y', 'z'], 'and a fourth']);
});

test('FR-DEC-023 AC-1: a note saved at the PC while a notice is being deleted stays', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const message = h.sentId();
  await h.press(`${id}:w:3`, message);
  await h.say('far more than ten characters');
  const call = h.telegram.api.call;
  h.telegram.api.call = async (method, request, options) => {
    if (method === 'deleteMessage') h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: h.draft(id, 1)?.selectedOptionKeys ?? [], note: 'typed on the PC' }] });
    return call(method, request, options);
  };
  await h.press(`${id}:p1:1`, message);
  assert.deepEqual([h.draft(id, 1)?.selectedOptionKeys, h.draft(id, 1)?.note], [['b'], 'typed on the PC']);
});

test('FR-DEC-023 AC-4 FR-DEC-024 AC-7: the notice of an explanation outlives a slow-down and a lost connection', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  await h.press(`${id}:q:2`, h.sentId());
  await h.say('What is Z?');
  h.telegram.fail('sendMessage', { ok: false, status: 429, error: 'Too Many Requests', retryAfterMs: 5000 });
  h.telegram.fail('sendMessage', { ok: false, status: 0, error: 'fetch failed' });
  h.service.explain(id, { item: 2, markdown: 'The last one.', answerer: { sessionKey: 'A', alias: 'Alpha' } });
  await h.settle();
  assert.match([...h.telegram.messages.values()].at(-1) ?? '', /has arrived/);
  assert.ok(h.waits.includes(5000));
});

test('FR-DEC-022 AC-7: a decision made again in BuilderGate says so, not where the first one was made', async (t) => {
  const h = await harness(t);
  const id = await h.register({ items: [{ title: 'One', question: 'One?', type: 'single', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }] });
  await h.press(`${id}:p0:1`, h.sentId());
  await h.press(`${id}:s:0`, h.sentId());
  assert.match(h.telegram.messages.get(h.sentId()) ?? '', /Answered in Telegram/);
  assert.equal(h.service.submit(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['b'] }], expectedRevision: 1, requestVersion: 1 }).ok, true);
  await h.settle();
  assert.match(h.telegram.messages.get(h.sentId()) ?? '', /\(b\) B[\s\S]*Answered in BuilderGate/);
});

test('IR-DEC-009 AC-5: another receiver of the bot stays named while both take turns, and is logged once', async (t) => {
  const h = await harness(t);
  const conflict = { ok: false as const, status: 409, error: 'Conflict: terminated by other getUpdates request' };
  h.telegram.fail('getUpdates', conflict);
  h.telegram.fail('getUpdates', conflict);
  await h.restart();
  const id = await h.register();
  h.telegram.fail('getUpdates', conflict);
  await h.press(`${id}:p0:1`, h.sentId());
  await h.press(`${id}:p1:1`, h.sentId());
  assert.deepEqual(h.bridge.getState().connection, { state: 'error', error: conflict.error });
  assert.deepEqual(h.draft(id, 1)?.selectedOptionKeys, ['b'], 'the presses that come are still taken');
  assert.equal(h.logs.filter((line) => line.includes('Conflict')).length, 1, h.logs.join('\n'));
  assert.deepEqual(h.waits.slice(0, 3), [2000, 4000, 8000]);
});

test('FR-DEC-024 AC-6: the state file is written only when it changes, and a message nobody can finish is let go', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  await h.bridge.settled();
  const written = statSync(h.file).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await h.advance(MINUTE);
  await h.advance(MINUTE);
  assert.equal(statSync(h.file).mtimeMs, written);
  h.telegram.fail('editMessageText', { ok: false, status: 400, error: 'Bad Request: message to edit not found' });
  await h.press(`${id}:p0:1`, h.sentId());
  const stored = JSON.parse(readFileSync(h.file, 'utf8')).messages[id];
  assert.deepEqual([stored.lost, stored.closed], [true, true]);
});

test('FR-DEC-024 AC-9: a request sent again after a lost answer leaves one message and touches no other', async (t) => {
  const h = await harness(t);
  h.telegram.loseAnswer();
  const id = await h.register();
  const [first] = [...h.telegram.messages.keys()];
  const words = h.telegram.say(`about ${id}`);
  await h.settle();
  await h.advance(15_000);
  assert.equal(h.telegram.of('sendRichMessage').length, 2);
  assert.equal(h.telegram.messages.has(first), false, 'the earlier copy is gone');
  assert.equal(h.telegram.messages.size, 2, 'the request and the words of the user');
  assert.equal(h.telegram.messages.get(words), `about ${id}`);
  const kept = [...h.telegram.messages.keys()].find((key) => key !== words) as number;
  await h.press(`${id}:p0:1`, kept);
  assert.deepEqual(h.draft(id, 1)?.selectedOptionKeys, ['a']);
});

test('FR-DEC-024 AC-9: the message of another request is not taken for the copy, and an unreachable Telegram leaves nothing to look for', async (t) => {
  const h = await harness(t);
  h.telegram.say('/start');
  await h.settle();
  h.telegram.fail('sendRichMessage', { ok: false, status: 0, error: 'offline' });
  const id = await h.register();
  const other = await h.register({ title: 'Second' });
  await h.advance(15_000);
  assert.equal(h.telegram.messages.size, 3);
  assert.ok([...h.telegram.messages.values()].some((text) => text.includes(id)));
  assert.ok([...h.telegram.messages.values()].some((text) => text.includes(other)));
  assert.equal(h.telegram.of('forwardMessage').length, 0);
});

test('FR-DEC-024 AC-9: the copy is still found after a restart', async (t) => {
  const h = await harness(t);
  h.telegram.loseAnswer();
  await h.register();
  await h.restart();
  await h.settle();
  assert.equal(h.telegram.of('sendRichMessage').length, 2);
  assert.equal(h.telegram.messages.size, 1);
});

test('FR-DEC-024 AC-10: a button pressed on a message whose answer was lost makes it the message of the request', async (t) => {
  const h = await harness(t);
  h.telegram.loseAnswer();
  const id = await h.register();
  const [first] = [...h.telegram.messages.keys()];
  await h.press(`${id}:p0:1`, first);
  assert.deepEqual(h.draft(id, 1)?.selectedOptionKeys, ['a']);
  await h.advance(15_000);
  assert.equal(h.telegram.of('sendRichMessage').length, 1, 'not sent again');
  assert.match(h.telegram.messages.get(first) ?? '', /✓/);
});

test('FR-DEC-024 AC-10: a copy that was not found is deleted at its first button', async (t) => {
  const h = await harness(t);
  h.telegram.loseAnswer();
  h.telegram.fail('forwardMessage', { ok: false, status: 0, error: 'timed out' });
  const id = await h.register();
  const [first] = [...h.telegram.messages.keys()];
  await h.advance(15_000);
  assert.equal(h.telegram.messages.has(first), true);
  await h.press(`${id}:p0:1`, first);
  assert.equal(h.telegram.messages.has(first), false);
  assert.equal(h.draft(id, 1), undefined, 'the button itself does nothing');
  assert.match(h.telegram.of('answerCallbackQuery').at(-1)?.body.text, /other message/);
});

const pins = (h: Awaited<ReturnType<typeof harness>>) => h.telegram.calls.filter(({ method }) => /pinChatMessage/i.test(method)).map((call) => [call.method, call.body.message_id]);
const listOf = (h: Awaited<ReturnType<typeof harness>>) => [...h.telegram.messages].filter(([, text]) => /:g:0"|No request/.test(text));

test('FR-DEC-028 AC-1: a waiting request is pinned once and unpinned when it closes, also after a restart', async (t) => {
  const h = await harness(t);
  const [first, second] = [await h.register(), await h.register({ title: 'Second' })];
  const [one, two] = [h.sentId(0), h.sentId(1)];
  await h.press(`${first}:p0:1`, one);
  await h.advance(MINUTE);
  assert.deepEqual(pins(h), [['pinChatMessage', one], ['pinChatMessage', two]]);
  h.service.submit(second, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['a'] }] });
  await h.settle();
  assert.deepEqual(pins(h).slice(2), [['unpinChatMessage', two]]);
  await h.restart();
  h.service.dismiss(first);
  await h.settle();
  assert.deepEqual(pins(h).slice(3), [['unpinChatMessage', one]]);
});

test('FR-DEC-028 AC-2: the pin notice of a request message is deleted, the one of another message stays', async (t) => {
  const h = await harness(t);
  await h.register();
  h.telegram.pinned(900, h.sentId());
  h.telegram.pinned(901, 5);
  await h.settle();
  assert.deepEqual(h.telegram.of('deleteMessage').map((call) => call.body.message_id), [900]);
});

test('FR-DEC-028 AC-3: a pin without an answer is tried again, a refused one is not', async (t) => {
  const h = await harness(t);
  h.telegram.fail('pinChatMessage', { ok: false, status: 0, error: 'timed out' });
  await h.register();
  await h.advance(15_000);
  await h.advance(15_000);
  assert.equal(h.telegram.of('pinChatMessage').length, 2);
  h.telegram.fail('pinChatMessage', { ok: false, status: 400, error: 'Bad Request: not enough rights' });
  const second = await h.register({ title: 'Second' });
  await h.advance(15_000);
  assert.equal(h.telegram.of('pinChatMessage').length, 3);
  h.telegram.fail('unpinChatMessage', { ok: false, status: 502, error: 'Bad Gateway' });
  h.service.dismiss(second);
  await h.settle();
  await h.advance(15_000);
  await h.advance(15_000);
  assert.equal(h.telegram.of('unpinChatMessage').length, 2);
});

test('FR-DEC-028 AC-4: /pending is in the menu and lists what waits, longest wait first', async (t) => {
  const h = await harness(t);
  assert.deepEqual(h.telegram.of('setMyCommands').at(-1)?.body.commands.map(({ command }: { command: string }) => command), ['pending']);
  const nothing = await h.say('/pending');
  assert.match(listOf(h)[0][1], /No request/);
  assert.equal(h.telegram.messages.has(nothing), false);
  const first = await h.register({ title: 'Older' });
  await h.advance(MINUTE);
  const second = await h.register({ title: 'Newer' });
  await h.say('/pending');
  assert.equal(listOf(h).length, 1);
  const [[, list]] = listOf(h);
  assert.match(list, new RegExp(`Older[\\s\\S]*${first}[\\s\\S]*Alpha[\\s\\S]*Newer[\\s\\S]*${second}`));
  assert.deepEqual([...list.matchAll(/data="([^"]+)">(\d+)</g)].map(([, data, no]) => [data, no]), [[`${first}:g:0`, '1'], [`${second}:g:0`, '2']]);
  await h.say('/pending', { from: '999' });
  assert.equal(h.telegram.of('sendRichMessage').filter(({ body: sent }) => /:g:0"|No request/.test(sent.rich_message.markdown)).length, 2, 'a stranger gets no list');
});

test('FR-DEC-028 AC-4: a long list names how many more wait', async (t) => {
  const h = await harness(t, { enabled: false });
  for (let no = 0; no < 32; no += 1) await h.register({ title: `Request ${no}` });
  await h.bridge.updateSettings({ enabled: true, botToken: TOKEN, chatId: CHAT, lang: 'en' });
  await h.say('/pending');
  const [[, list]] = listOf(h);
  assert.equal([...list.matchAll(/:g:0"/g)].length, 30);
  assert.match(list, /2 more/);
});

test('FR-DEC-028 AC-5: a number leads to the message, and sends a request that is not in the chat', async (t) => {
  const h = await harness(t, { enabled: false });
  const early = await h.register({ title: 'Before' });
  await h.advance(MINUTE);
  await h.bridge.updateSettings({ enabled: true, botToken: TOKEN, chatId: CHAT, lang: 'en' });
  await h.advance(10 * MINUTE);
  const late = await h.register({ title: 'After' });
  const message = h.sentId();
  await h.say('/pending');
  const [[list]] = listOf(h);
  await h.press(`${late}:g:0`, list);
  await h.press(`${late}:g:0`, list);
  const notices = h.telegram.of('sendMessage');
  assert.deepEqual(notices.map((call) => call.body.reply_parameters.message_id), [message, message]);
  assert.equal([...h.telegram.messages.values()].filter((text) => text === notices[0].body.text).length, 1, 'one notice at a time');
  h.set({ watching: true });
  await h.press(`${early}:g:0`, list);
  assert.match([...h.telegram.messages.values()].at(-1) ?? '', /^## Before/);
  assert.deepEqual(h.telegram.of('answerCallbackQuery').map((call) => call.body.text), [undefined, undefined, undefined]);
  h.telegram.messages.delete(message);
  await h.press(`${late}:g:0`, list);
  assert.match([...h.telegram.messages.values()].at(-1) ?? '', /^## After/, 'a deleted message is sent again');
  await h.press(`${late}:p0:1`, [...h.telegram.messages.keys()].at(-1) as number);
  assert.deepEqual(h.draft(late, 1)?.selectedOptionKeys, ['a']);
});

test('FR-DEC-028 AC-6: the list follows what is answered and sent, and an old list is not used', async (t) => {
  const h = await harness(t);
  const [first, second] = [await h.register(), await h.register({ title: 'Second' })];
  await h.say('/pending');
  const [[list]] = listOf(h);
  h.service.dismiss(first);
  await h.settle();
  assert.doesNotMatch(h.telegram.messages.get(list) ?? '', new RegExp(first));
  const third = await h.register({ title: 'Third' });
  assert.match(h.telegram.messages.get(list) ?? '', new RegExp(`${second}[\\s\\S]*${third}`));
  const edits = h.telegram.of('editMessageText').length;
  await h.advance(MINUTE);
  assert.equal(h.telegram.of('editMessageText').length, edits);
  await h.press(`${second}:g:0`, h.sentId(1));
  assert.match(h.telegram.of('answerCallbackQuery').at(-1)?.body.text, /no longer/);
  assert.equal(h.telegram.of('sendMessage').length, 0);
});

test('FR-DEC-028 AC-7: /pending with an open prompt is no answer', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  await h.press(`${id}:w:1`, h.sentId());
  await h.say('/pending');
  assert.equal(h.draft(id, 1), undefined);
  assert.equal(listOf(h).length, 1);
  await h.say('my own');
  assert.equal(h.draft(id, 1)?.otherText, 'my own');
});

const many = { ok: false as const, status: 502, error: 'Bad Gateway' };

test('FR-DEC-028 AC-1 AC-3: a pin whose answer was lost is still undone when the request closes first', async (t) => {
  const h = await harness(t);
  h.telegram.fail('pinChatMessage', { ok: false, status: 0, error: 'timed out' });
  const id = await h.register();
  const message = h.sentId();
  h.service.dismiss(id);
  await h.settle();
  await h.advance(15_000);
  assert.deepEqual(pins(h).at(-1), ['unpinChatMessage', message]);
  assert.equal(h.telegram.of('unpinChatMessage').length, 1);
});

test('FR-DEC-028 AC-1: another chat leaves no pin behind in the old one', async (t) => {
  const h = await harness(t);
  await h.register();
  const message = h.sentId();
  await h.bridge.updateSettings({ chatId: '77' });
  await h.settle();
  assert.deepEqual(h.telegram.of('unpinChatMessage').map((call) => [call.body.chat_id, call.body.message_id]), [[CHAT, message]]);
});

test('FR-DEC-028 AC-6: a list whose edit failed is brought up to date at the next check', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  await h.say('/pending');
  const editsBefore = h.telegram.of('editMessageText').length;
  h.service.dismiss(id);
  await h.bridge.settled();
  assert.ok(h.telegram.of('editMessageText').length > editsBefore);
  const list = h.telegram.of('sendRichMessage').length;
  assert.equal(list, 2);
  await h.register({ title: 'Again' });
  h.telegram.fail('editMessageText', many);
  h.telegram.fail('editMessageText', many);
  h.service.dismiss('DR-0002');
  await h.settle();
  await h.advance(15_000);
  await h.advance(15_000);
  assert.match(listOf(h)[0][1], /No request/);
});

test('FR-DEC-028 AC-6: a request that closes while the list is being sent leaves the list', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  h.telegram.fail('sendRichMessage', { ok: false, status: 429, error: 'Too Many Requests', retryAfterMs: 50 });
  h.telegram.say('/pending');
  while (!h.waits.includes(50)) await new Promise((resolve) => setImmediate(resolve));
  h.service.dismiss(id);
  await h.settle();
  assert.match(listOf(h)[0][1], /No request/);
});

test('FR-DEC-028 AC-4 AC-6: a list is sent again after an error, and a copy whose answer was lost works and is not left', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  h.telegram.fail('sendRichMessage', many);
  const words = await h.say('/pending');
  assert.equal(listOf(h).length, 1);
  assert.equal(h.telegram.messages.has(words), false);
  h.telegram.loseAnswer();
  await h.say('/pending');
  assert.equal(listOf(h).length, 2, 'the copy without an answer and the one sent again');
  const [[copy], [kept]] = listOf(h);
  await h.press(`${id}:g:0`, copy);
  assert.deepEqual(listOf(h).map(([messageId]) => messageId), [kept]);
  assert.equal(h.telegram.of('answerCallbackQuery').at(-1)?.body.text, undefined);
  for (let no = 0; no < 3; no += 1) h.telegram.fail('sendRichMessage', many);
  const refused = await h.say('/pending');
  assert.equal(h.telegram.messages.has(refused), true, 'the text stays when no list came');
});

test('FR-DEC-022 AC-9 FR-DEC-023 AC-10: the buttons below the message follow every choice, and each press says what is chosen', async (t) => {
  const h = await harness(t);
  const id = await h.register();
  const message = h.sentId();
  assert.deepEqual(below(h, message).map(({ text }) => text), ['1 ·', '2 ·', '3 ·', '★ Fill the rest with recommendations', 'Submit (3 left)']);
  await h.press(`${id}:p0:1`, message);
  assert.deepEqual(below(h, message)[0], { text: '1 (a)', data: `${id}:v:1`, style: 'success' });
  assert.deepEqual(told(h), { text: '1: (a) Now · 1 of 3 answered', alert: false });
  await h.press(`${id}:p2:2`, message);
  assert.equal(below(h, message)[1].style, undefined, 'one of two is no answer yet');
  await h.press(`${id}:p2:2`, message);
  assert.deepEqual(told(h), { text: '2: no answer · 1 of 3 answered', alert: false });
  await h.press(`${id}:r:0`, message);
  assert.deepEqual(told(h), { text: '2 of 3 answered', alert: false });
  await h.press(`${id}:w:3`, message);
  await h.say('no');
  assert.deepEqual(below(h, message).slice(2).map(({ text }) => text), ['3 own', 'Submit']);
  const before = h.draft(id, 3);
  await h.press(`${id}:v:3`, message);
  assert.deepEqual(told(h), { text: '3: no · 3 of 3 answered', alert: false });
  assert.deepEqual(h.draft(id, 3), before, 'looking changes nothing');
  await h.press(`${id}:v:9`, message);
  assert.equal(told(h).alert, true);
  await h.press(`${id}:s:0`, message);
  assert.equal(h.status(id), 'decided');
  assert.deepEqual(below(h, message), []);
});

test('FR-DEC-022 AC-9: a message shown before without the buttons below gets them', async (t) => {
  const h = await harness(t);
  await h.register();
  const message = h.sentId();
  const edits = h.telegram.of('editMessageText').length;
  h.telegram.keyboards.delete(message);
  await h.bridge.stop();
  const state = JSON.parse(readFileSync(h.file, 'utf8'));
  for (const kept of Object.values<Record<string, unknown>>(state.messages)) kept.shown = 'an earlier look';
  writeFileSync(h.file, JSON.stringify(state));
  await h.restart();
  await h.settle();
  assert.equal(h.telegram.of('editMessageText').length, edits + 1);
  assert.equal(below(h, message).at(-1)?.text, 'Submit (3 left)');
});

const three = { items: [{ title: 'One', question: 'One?', type: 'single', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }, { key: 'c', label: 'C' }] }] };
const withoutA = { reason: 'A is gone', operations: [{ op: 'removeOption' as const, item: 1, option: 'a' }] };

test('FR-DEC-024 AC-13: an old button in a message that was already brought up to date changes nothing', async (t) => {
  const h = await harness(t);
  const id = await h.register(three);
  const message = h.sentId();
  h.service.revise(id, withoutA, { sessionKey: 'A' });
  await h.settle();
  assert.match(h.telegram.messages.get(message) ?? '', new RegExp(`data="${id}:p0:1:2"`));
  await h.press(`${id}:p0:1`, message);
  assert.equal(h.draft(id, 1), undefined, 'an iPhone still showed (a) at that place');
  assert.match(told(h).text, /changed/);
  await h.press(`${id}:s:0`, message);
  assert.equal(h.status(id), 'pending');
  for (const { data } of below(h, message)) assert.match(data, /:2$/);
});

test('FR-DEC-024 AC-11: a message stored without the time of its request, or refused before, follows a revision', async (t) => {
  const h = await harness(t);
  await h.register(three);
  await h.bridge.stop();
  const state = JSON.parse(readFileSync(h.file, 'utf8'));
  for (const kept of Object.values<Record<string, unknown>>(state.messages)) { delete kept.createdAt; delete kept.requestVersion; }
  writeFileSync(h.file, JSON.stringify(state));
  await h.restart();
  await h.settle();
  h.service.revise('DR-0001', withoutA, { sessionKey: 'A' });
  await h.settle();
  assert.equal(h.telegram.of('sendRichMessage').length, 1);
  for (let no = 0; no < 2; no += 1) h.telegram.fail('sendRichMessage', { ok: false, status: 400, error: "Bad Request: can't parse message text" });
  const refused = await h.register({ ...three, title: 'Refused' });
  assert.equal(h.sentId(1), undefined);
  h.service.revise(refused, withoutA, { sessionKey: 'A' });
  await h.settle();
  assert.match(h.telegram.messages.get(h.sentId(1)) ?? '', /^## Refused/);
});
