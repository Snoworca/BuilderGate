// FR-TGS-001..003, FR-TGS-005, IR-TGS-001, SEC-TGS-001: giving work to sessions from Telegram. The real bridge and the real
// DecisionService with a Telegram that answers from memory, a hand-set clock, hand-set terminals and temporary files.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase } from '../decision/decisionDatabase.js';
import { CHOICE_SHOWN_CODE, DecisionDeliveryQueue, decisionTerminalSignals, type DecisionTerminalSignals } from '../decision/decisionDelivery.js';
import { DecisionService } from '../decision/DecisionService.js';
import { TelegramDecisionBridge, TelegramSettingsError } from '../decision/telegram/TelegramDecisionBridge.js';
import { CHAT, fakeTelegram } from '../decision/telegram/telegramTestBot.fixture.js';
import { createNodeBlobFs } from '../messenger/blobFs.js';
import { createMainConversationGate, createSessionLocks } from '../mainConversationDelivery.js';
import { isAgentStarting, isAgentUnsure, presentAgent, type AgentSignals } from '../sessionBoard/agentPresence.js';
import { createTelegramSessionFiles } from './telegramSessionFiles.js';
import { refOf } from './telegramSessionMessage.js';
import { sessionChatTabs, TelegramSessionChat, type SessionChatTab } from './TelegramSessionChat.js';

const TOKEN = '111222:SECRET-token-WXYZ';
const MINUTE = 60_000;
const cipher = { encrypt: (plain: string) => `enc(${Buffer.from(plain).toString('base64')})`, decrypt: (stored: string) => Buffer.from(stored.slice(4, -1), 'base64').toString() };
const READY: DecisionTerminalSignals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: false };
const PICK = '📋 세션 고르기';
const LEAD = '👑 리드 세션으로';

const tab = (sessionKey: string, name: string, workspace = 'BuilderGate'): SessionChatTab =>
  ({ sessionKey, sessionId: 'live-' + sessionKey, name, workspaceId: 'ws-' + workspace, workspaceName: workspace });

const DEFAULT_TABS = [tab('lead', '총괄'), tab('git', 'git 뷰어'), tab('api', 'API 리팩터링', '결제 서비스'), tab('shell', '배포 스크립트', '결제 서비스')];

interface Options { enabled?: boolean; decisions?: boolean; allowed?: string[]; tabs?: SessionChatTab[]; lang?: string;
  /** What the terminal of every tab shows; the signals set by the test when not given. */
  read?: () => DecisionTerminalSignals;
  /** Ends the time a report has. */
  reportLimit?: AbortSignal;
  /** The sessions run in WSL on a Windows server. */
  wsl?: boolean;
  /** The screen the real main conversation gate reads; the keys it presses are kept. */
  screen?: () => string }

async function harness(t: TestContext, options: Options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bg-telegram-session-'));
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true);
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  let now = Date.parse('2026-12-24T00:00:00.000Z');
  let tabs: SessionChatTab[] | null = options.tabs ?? [...DEFAULT_TABS];
  let restoring = false;
  let prepared: 'ready' | 'hold' = 'ready';
  const roles = new Map<string, 'lead' | 'coordinator'>([['lead', 'lead'], ['api', 'coordinator']]);
  const signals = new Map<string, DecisionTerminalSignals>();
  const typed: Array<{ key: string; text: string }> = [];
  const pasteAnswers: Array<boolean | { ok: false; code: string } | 'throw'> = [];
  const gate: { on: boolean; waiting: Array<() => void> } = { on: false, waiting: [] };
  const hooks: { beforePaste?: () => void; whilePreparing?: () => void; sleep?: (signal: AbortSignal) => Promise<void> } = {};
  const logs: string[] = [];
  const telegram = fakeTelegram(() => now);
  const queue = new DecisionDeliveryQueue();
  const exclusive = createSessionLocks();
  const paste = async (key: string, text: string) => {
    typed.push({ key, text });
    hooks.beforePaste?.();
    if (gate.on) await new Promise<void>((resolve) => gate.waiting.push(resolve));
    const answer = pasteAnswers.shift() ?? true;
    if (answer === 'throw') throw new Error('the terminal went away');
    return answer;
  };
  const keys: string[] = [];
  const mainConversation = options.screen
    ? createMainConversationGate({ readScreen: async () => options.screen!(), pressKey: (_id, key) => { keys.push(key); return true; }, sleep: async () => {} })
    : { prepare: async () => { hooks.whilePreparing?.(); return prepared; }, isShown: async () => prepared === 'ready' };
  const read = (key: string): DecisionTerminalSignals => options.read?.() ?? ({ ...(signals.get(key) ?? READY), open: tabs?.some((entry) => entry.sessionKey === key) ?? false });
  let bridge: TelegramDecisionBridge;
  let chat: TelegramSessionChat;
  const service = new DecisionService({
    db, clock: { now: () => new Date(now) }, deliveryQueue: queue,
    paster: { paste: async (key, text) => { await paste(key, text); return { ok: true }; } },
    notifier: { changed: (id) => bridge?.changed(id) },
    sessions: { isOpen: (key) => tabs?.some((entry) => entry.sessionKey === key) ?? false },
    terminal: { read },
  });
  const folderOf = (key: string) => path.join(dir, 'work', key);
  for (const { sessionKey } of tabs ?? []) mkdirSync(folderOf(sessionKey), { recursive: true });
  const files = createTelegramSessionFiles({
    fs: createNodeBlobFs(),
    host: {
      folderOf: async (key) => (tabs?.some(({ sessionKey }) => sessionKey === key) ? folderOf(key) : null),
      resolveFile: async (key, given) => { const full = path.resolve(folderOf(key), given); return existsSync(full) ? { ok: true, path: full } : { ok: false, code: 'PATH_NOT_FOUND' }; },
      isBlockedFolder: () => false,
      inWsl: () => options.wsl === true,
    },
  });
  const make = async () => {
    chat = new TelegramSessionChat({
      file: path.join(dir, 'telegram-session.json'), tabs: () => tabs, roleOf: (key) => roles.get(key) ?? null, terminal: { read }, queue,
      exclusive, mainConversation, paste, restoring: () => restoring, files, ...(options.reportLimit ? { reportLimit: () => options.reportLimit! } : {}),
      link: () => bridge, now: () => now, log: (message) => { logs.push(message); }, tickMs: null,
    });
    await chat.initialize();
    bridge = new TelegramDecisionBridge({
      service: () => service, file: path.join(dir, 'decision-telegram.json'), cipher, now: () => now, watching: () => false, tickMs: null,
      createApi: () => telegram.api, sleep: async (_ms, signal) => { await (hooks.sleep?.(signal) ?? new Promise((resolve) => setImmediate(resolve))); }, log: (message) => { logs.push(message); }, sideChat: chat,
    });
    await bridge.initialize();
  };
  await make();
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (!gate.on) await service.deliveriesSettled();
      await bridge.settled();
      if (!gate.on && !telegram.holding()) await chat.settled();
    }
  };
  await bridge!.updateSettings({ enabled: options.decisions === true, botToken: TOKEN, chatId: CHAT, lang: 'ko' });
  if (options.enabled !== false) await chat!.updateSettings({ enabled: true, allowed: options.allowed ?? ['lead', 'git', 'api', 'shell'], lang: options.lang ?? 'ko' });
  t.after(async () => { gate.on = false; for (const release of gate.waiting.splice(0)) release(); await bridge.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  await settle();
  const last = (): { id: number; text: string } => { const [id, text] = [...telegram.messages].at(-1) ?? [0, '']; return { id, text }; };
  const buttons = (id: number) => (telegram.keyboards.get(id) ?? []).flat();
  const press = async (id: number, label: string, from?: string) => {
    const found = buttons(id).find(({ text }) => text.includes(label));
    assert.ok(found, 'no button ' + label + ' among ' + JSON.stringify(buttons(id).map(({ text }) => text)));
    telegram.press(found.callback_data, id, from);
    await settle();
  };
  return {
    folderOf, exclusive,
    /** What was saved for a session, by name. */
    saved: (key: string): Record<string, string> => { const at = path.join(folderOf(key), 'downloads'); return Object.fromEntries((existsSync(at) ? readdirSync(at) : []).map((name) => [name, readFileSync(path.join(at, name), 'utf8')])); },
    telegram, typed, keys, logs, dir, queue, service, roles, hooks, gate, pasteAnswers, settle, last, buttons, press,
    get chat() { return chat; }, get bridge() { return bridge; },
    labels: (id: number) => buttons(id).map(({ text }) => text),
    texts: () => [...telegram.messages.values()],
    set: (key: string, change: Partial<DecisionTerminalSignals>) => { signals.set(key, { ...(signals.get(key) ?? READY), ...change }); },
    setTabs: (next: SessionChatTab[] | null) => { tabs = next; },
    tabs: () => tabs ?? [],
    setRestoring: (value: boolean) => { restoring = value; },
    setPrepared: (value: 'ready' | 'hold') => { prepared = value; },
    clock: () => now,
    advance: async (ms: number) => { now += ms; await chat.tick(); await settle(); },
    say: async (text: string, extra: Parameters<typeof telegram.say>[1] = {}) => { const id = telegram.say(text, extra); await settle(); return id; },
    /** close: the server ended in the middle, so nothing was said or stored on the way out. */
    restart: async (while_?: () => void | Promise<void>) => { await bridge.stop(); await while_?.(); await make(); await settle(); },
    close: async (key: string) => { tabs = (tabs ?? []).filter((entry) => entry.sessionKey !== key); chat.tabsRemoved([key]); await settle(); },
    stored: () => JSON.parse(readFileSync(path.join(dir, 'telegram-session.json'), 'utf8')),
    ask: async () => {
      const registered = service.register({
        body: JSON.stringify({ title: '취소 방식', lang: 'ko', items: [{ title: '방식', question: '언제?', type: 'single', options: [{ key: 'a', label: '즉시' }, { key: 'b', label: '모아서' }] }] }),
        requester: { sessionKey: 'api', alias: 'API', workspaceName: '결제 서비스' },
      });
      assert.equal(registered.ok, true);
      await settle();
      const { id } = (registered as { decision: { id: string } }).decision;
      const message = [...telegram.messages].find(([, text]) => text.includes(id))?.[0] as number;
      return { id, message };
    },
    callbackAnswer: () => telegram.of('answerCallbackQuery').at(-1)?.body ?? {},
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;

const choose = async (h: Harness, name: string) => { await h.say('/sessions'); await h.press(h.last().id, name); };

test('SEC-TGS-001 AC-1 IR-TGS-001 AC-1: it starts off with no session allowed, and texts reach no session until it is on', async (t) => {
  const h = await harness(t, { enabled: false, decisions: true });
  assert.deepEqual([h.chat.getState().enabled, h.chat.getState().sessions.filter(({ allowed }) => allowed)], [false, []]);
  await h.say('early text');
  assert.deepEqual([h.typed, h.telegram.of('sendMessage')], [[], []]);
  await h.chat.updateSettings({ enabled: true });
  await h.settle();
  await h.say('no session allowed');
  assert.equal(h.typed.length, 0);
  await h.chat.updateSettings({ allowed: ['lead'] });
  h.telegram.say('sent before it was turned on', { sentAt: h.clock() - 2 * MINUTE });
  await h.settle();
  assert.equal(h.typed.length, 0);
});

test('FR-TGS-001 AC-1 FR-TGS-002 AC-1 AC-8: a text goes to the lead, then to the session picked; the status names it', async (t) => {
  const h = await harness(t);
  await h.say('배포 실패 원인\r\n봐 줘\u001b[201~\u0007');
  assert.equal(h.typed[0].key, 'lead');
  assert.match(h.typed[0].text, /^\[BuilderGate · .*Telegram.*\]\n배포 실패 원인\n봐 줘\n/);
  assert.match(h.typed[0].text, /buildergate\.telegram\.send[\s\S]*replyTo: "\d+"/);
  assert.doesNotMatch(h.typed[0].text, /[\u0000-\u0009\u000b-\u001f]/);
  assert.equal(h.last().text, '✅ 전달함\nBuilderGate / 총괄 👑');
  assert.equal(h.telegram.of('sendMessage').at(-1)?.body.disable_notification, true);
  await choose(h, 'API 리팩터링');
  await h.say('지금 어디까지 했어?');
  assert.equal(h.typed[1].key, 'api');
  assert.equal(h.last().text, '✅ 전달함\n결제 서비스 / API 리팩터링');
});

test('FR-TGS-001 AC-2: a reply to a report or a status goes to its session, and the picked session stays', async (t) => {
  const h = await harness(t);
  await choose(h, 'git 뷰어');
  await h.chat.report('api', { text: '부분 취소도 이어서 할까요?' });
  const report = h.last().id;
  await h.say('응', { replyTo: report });
  assert.equal(h.typed.at(-1)?.key, 'api');
  const status = h.last();
  assert.equal(status.text, '✅ 전달함\n결제 서비스 / API 리팩터링\n답장이라 이 세션에 보냈습니다. 고른 세션은 git 뷰어 그대로입니다.');
  await h.say('환불도', { replyTo: status.id });
  assert.equal(h.typed.at(-1)?.key, 'api');
  await h.say('그냥 쓴 글');
  assert.equal(h.typed.at(-1)?.key, 'git');
  await h.close('api');
  await h.say('아까 하던 것', { replyTo: report });
  assert.equal(h.typed.length, 3, 'never sent to another session instead');
  assert.match(h.last().text, /❌ 넣지 못함\n결제 서비스 \/ API 리팩터링\n세션이 닫혔습니다/);
  assert.ok(h.labels(h.last().id).includes('리드 세션에 보내기'));
});

test('FR-TGS-001 AC-2 AC-4: a reply to a message of no known session is asked about, and the picked session stays', async (t) => {
  const h = await harness(t);
  await choose(h, 'git 뷰어');
  h.telegram.fail('sendMessage', { ok: false, status: 0, error: 'timed out' });
  assert.equal((await h.chat.report('api', { text: '진행할까요?' })).ok, false);
  await h.say('응 진행해', { replyTo: 9000 });
  assert.equal(h.typed.length, 0);
  assert.match(h.last().text, /^아직 보내지 않았습니다\n답장한 메시지가 어느 세션의 것인지 알 수 없습니다/);
  await h.press(h.last().id, 'API 리팩터링');
  assert.deepEqual([h.typed[0].key, h.stored().chosen], ['api', 'git']);
});

test('FR-TGS-001 AC-3: with an input prompt open only a reply to it answers the request; other texts go to a session', async (t) => {
  const h = await harness(t, { decisions: true });
  const { id, message } = await h.ask();
  h.telegram.press(id + ':w:1', message);
  await h.settle();
  const prompt = h.last().id;
  await h.say('문서부터 정리해 줘');
  assert.equal(h.typed.at(-1)?.key, 'lead');
  assert.match(h.last().text, new RegExp(id + '의 답으로 쓰지 않았습니다'));
  const draft = () => { const got = h.service.get(id); return got.ok ? got.decision.draft[0]?.otherText : undefined; };
  assert.equal(draft(), undefined);
  await h.say('만 원 미만만', { replyTo: prompt });
  assert.deepEqual([draft(), h.typed.length], ['만 원 미만만', 1]);
  await h.chat.updateSettings({ enabled: false });
  await h.settle();
  h.telegram.press(id + ':w:1', message);
  await h.settle();
  await h.say('전부 즉시');
  assert.deepEqual([draft(), h.typed.length], ['전부 즉시', 1], 'as before while it is off');
});

test('FR-TGS-001 AC-3 FR-TGS-006 AC-5: a photo as the reply to an input prompt is answered once, goes nowhere and leaves the prompt open', async (t) => {
  const h = await harness(t, { decisions: true });
  await h.chat.updateSettings({ receiveFiles: true });
  const { id, message } = await h.ask();
  h.telegram.press(id + ':w:1', message);
  await h.settle();
  const prompt = h.last().id;
  const words = '결정 요청에는 글로만 답할 수 있습니다. 입력 메시지에 글로 답장해 주세요.';
  const said = () => h.texts().filter((text) => text === words).length;
  h.telegram.file('p', 'p');
  await h.say('', { replyTo: prompt, media: { caption: '이걸로', photo: [{ file_id: 'p', width: 9, height: 9 }] } });
  assert.deepEqual([said(), h.typed, h.telegram.downloads, h.texts().filter((text) => /알 수 없습니다/.test(text))], [1, [], [], []]);
  for (const _ of [1, 2]) await h.say('', { replyTo: prompt, media: { media_group_id: 'g', photo: [{ file_id: 'p', width: 9, height: 9 }] } });
  assert.equal(said(), 2, 'an album is answered once');
  await h.say('만 원 미만만', { replyTo: prompt });
  const got = h.service.get(id);
  assert.equal(got.ok && got.decision.draft[0]?.otherText, '만 원 미만만');
});

test('FR-TGS-001 AC-4: with nowhere to send it asks with buttons, sends the kept text and picks that session', async (t) => {
  const h = await harness(t);
  h.roles.clear();
  await h.say('배포 상태 알려 줘');
  assert.equal(h.typed.length, 0);
  assert.match(h.last().text, /^아직 보내지 않았습니다\n리드 세션이 없습니다/);
  assert.ok(h.labels(h.last().id).some((label) => label.startsWith('API 리팩터링')));
  assert.ok(h.labels(h.last().id).includes('보내지 않기'));
  await h.press(h.last().id, 'API 리팩터링');
  assert.equal(h.typed[0].key, 'api');
  assert.match(h.typed[0].text, /배포 상태 알려 줘/);
  await h.say('다음 글');
  assert.equal(h.typed[1].key, 'api');
});

test('FR-TGS-001 AC-5: a text older than ten minutes is asked about and goes in only when told to', async (t) => {
  const h = await harness(t);
  await h.say('운영 로그', { sentAt: h.clock() });
  assert.equal(h.typed.length, 1);
  await h.advance(3 * 60 * MINUTE);
  await h.say('늦은 글', { sentAt: h.clock() - 2 * 60 * MINUTE });
  assert.equal(h.typed.length, 1);
  assert.match(h.last().text, /^2시간 전에 받은 글입니다\.\nBuilderGate \/ 총괄 👑\n.*지금 넣을까요\?/);
  const asked = h.last().id;
  await h.press(asked, '지금 넣기');
  assert.match(h.typed[1].text, /늦은 글/);
  assert.match(h.telegram.messages.get(asked) ?? '', /^✅ 전달함/);
  await h.say('버릴 글', { sentAt: h.clock() - 11 * MINUTE });
  await h.press(h.last().id, '넣지 않기');
  assert.equal(h.typed.length, 2);
});

test('FR-TGS-001 AC-6: a photo or a voice message is not sent, and one album is answered once', async (t) => {
  const h = await harness(t);
  const before = h.telegram.of('sendMessage').length;
  h.telegram.say('', { media: { photo: [{}], caption: 'look', media_group_id: 'g1' } });
  h.telegram.say('', { media: { photo: [{}], media_group_id: 'g1' } });
  await h.settle();
  await h.say('', { media: { voice: {} } });
  assert.equal(h.typed.length, 0);
  assert.equal(h.telegram.of('sendMessage').length, before + 2);
  assert.match(h.last().text, /글만 보낼 수 있습니다/);
});

test('FR-TGS-001 AC-7: a lead or a replied session that is not allowed gets nothing, and the way out is told', async (t) => {
  const h = await harness(t, { allowed: ['git', 'api'] });
  await h.say('배포 상태');
  assert.match(h.last().text, /^❌ 넣지 못함\nBuilderGate \/ 총괄 👑\n.*허용하지 않은 세션.*설정의 「결정 요청」/);
  assert.deepEqual(h.labels(h.last().id), ['다른 세션에 보내기']);
  await h.press(h.last().id, '다른 세션에 보내기');
  await h.press(h.last().id, 'git 뷰어');
  assert.equal(h.typed[0].key, 'git');
  await h.chat.report('api', { text: 'done' });
  const report = h.last().id;
  await h.chat.updateSettings({ allowed: ['git'] });
  await h.say('더', { replyTo: report });
  assert.equal(h.typed.length, 1);
  assert.match(h.last().text, /허용하지 않은 세션/);
});

test('FR-TGS-002 AC-2: a held text shows why in one message, can be taken back, and goes in when the session is ready', async (t) => {
  const h = await harness(t);
  for (const [change, reason] of [[{ awaitingInput: true }, /선택지 창이 떠 있습니다/], [{ replayPending: true }, /화면을 복구/]] as const) {
    h.set('lead', { ...READY, ...change });
    await h.say('기다릴 글');
    const status = h.last();
    assert.match(status.text, /^⏳ 기다리는 중\nBuilderGate \/ 총괄 👑\n/);
    assert.match(status.text, reason);
    assert.deepEqual(h.labels(status.id), ['보내지 않기']);
    const sent = h.telegram.of('sendMessage').length;
    const count = h.typed.length;
    h.set('lead', READY);
    h.chat.sessionReady('lead');
    await h.settle();
    assert.equal(h.typed.length, count + 1);
    assert.match(h.telegram.messages.get(status.id) ?? '', /^✅ 전달함/);
    assert.deepEqual([h.telegram.of('sendMessage').length, h.labels(status.id)], [sent, []], 'the same message');
  }
  h.set('lead', { awaitingInput: true });
  await h.say('취소할 글');
  await h.press(h.last().id, '보내지 않기');
  h.set('lead', READY);
  await h.advance(MINUTE);
  assert.equal(h.typed.length, 2);
  assert.match(h.last().text, /보내지 않음/);
});

test('FR-TGS-002 AC-1 AC-2 AC-6: a working agent gets the texts at once, one after another, and the status says it may read them later', async (t) => {
  const h = await harness(t);
  h.set('lead', { busy: true });
  await h.say('로그도 봐 줘');
  assert.equal(h.typed.length, 1);
  assert.match(h.last().text, /^✅ 전달함\nBuilderGate \/ 총괄 👑\n에이전트가 작업 중입니다\. 하던 일 때문에 조금 뒤에 읽을 수 있습니다\.$/);
  assert.deepEqual(h.labels(h.last().id), []);
  h.set('lead', { awaitingInput: true, busy: true });
  await h.say('하나');
  await h.say('둘');
  h.set('lead', { awaitingInput: false, busy: false });
  h.chat.sessionReady('lead');
  await h.settle();
  assert.deepEqual(h.typed.slice(1).map(({ text }) => /하나|둘/.exec(text)?.[0]), ['하나', '둘'], 'both without another tick');
  await h.say('쉬는 중에');
  assert.match(h.last().text, /^✅ 전달함\nBuilderGate \/ 총괄 👑$/);
});

test('FR-TGS-002 AC-3: a shell behind a session that still prints gets nothing', async (t) => {
  const h = await harness(t);
  h.set('lead', { busy: true, agentForeground: false });
  await h.say('rm 이야기');
  assert.equal(h.typed.length, 0);
  assert.match(h.last().text, /셸에는 글을 넣지 않습니다/);
});

test('FR-TGS-002 AC-10: a choice prompt seen right before the text holds it; one seen before its Enter leaves it in the input field', async (t) => {
  const h = await harness(t);
  h.pasteAnswers.push({ ok: false, code: CHOICE_SHOWN_CODE });
  await h.say('배포 준비해 줘');
  assert.match(h.last().text, /^⏳[^]*선택지 창이 떠 있습니다/);
  await h.advance(2000);
  assert.match(h.last().text, /^✅ 전달함/);
  h.pasteAnswers.push(false);
  await h.say('하나 더');
  assert.match(h.last().text, /^❌[^]*입력란에[^]*Enter 는 누르지 않았습니다/);
  const { length } = h.typed;
  await h.advance(MINUTE);
  assert.equal(h.typed.length, length, 'never typed again by itself');
});

test('FR-TGS-002 AC-11: a session that is not ready within 30 seconds fails the text, which can be sent again; a choice prompt has no limit', async (t) => {
  const h = await harness(t);
  for (const change of [{ replayPending: true }, { bracketedPaste: false }, { agentForeground: false, agentLookedFor: true }]) {
    h.set('lead', { ...READY, agentLookedFor: false, ...change });
    await h.say('상태 알려 줘');
    await h.advance(28_000);
    assert.doesNotMatch(h.last().text, /^❌/);
    await h.advance(3_000);
    const failed = [...h.telegram.messages].filter(([, text]) => /^❌[^]*아직 준비되지 않아/.test(text)).at(-1);
    assert.ok(failed, JSON.stringify(change));
    const [status] = [...h.telegram.messages].filter(([id]) => h.labels(id).includes('다시 보내기')).at(-1) ?? [0];
    const { length } = h.typed;
    h.set('lead', { ...READY, agentLookedFor: false });
    await h.press(status, '다시 보내기');
    assert.equal(h.typed.length, length + 1);
  }
  h.set('lead', { awaitingInput: true });
  await h.say('기다릴 글');
  await h.advance(10 * MINUTE);
  assert.match(h.last().text, /^⏳/);
});

test('FR-TGS-002 AC-2: a Claude subagent screen that cannot be left holds the text too', async (t) => {
  const h = await harness(t);
  h.setPrepared('hold');
  await h.say('본 대화로');
  assert.equal(h.typed.length, 0);
  assert.match(h.last().text, /^⏳/);
  h.setPrepared('ready');
  await h.advance(3000);
  assert.equal(h.typed.length, 1);
});

test('FR-TGS-002 AC-2: the keys back to the main conversation are pressed once; after that only the screen is read', async (t) => {
  const rule = '─'.repeat(30);
  const stuck = [rule, '❯ ', rule, '  ◯ main', '❯ ● worker'].join('\n');
  let screen = stuck;
  const h = await harness(t, { screen: () => screen });
  await h.say('본 대화로');
  const { length } = h.keys;
  assert.ok(length > 0);
  h.set('lead', { awaitingInput: true });
  await h.advance(2000);
  h.set('lead', READY);
  for (let tick = 0; tick < 5; tick += 1) await h.advance(2000);
  await h.say('하나 더');
  assert.deepEqual([h.keys.length, h.typed.length], [length, 0]);
  assert.ok([...h.telegram.messages.values()].some((text) => /본 대화로 돌아오면/.test(text)));
  screen = [rule, '❯ ', rule, '  ● main', '  ◯ worker'].join('\n');
  await h.advance(2000);
  await h.advance(2000);
  assert.deepEqual([h.keys.length, h.typed.length], [length, 2]);
});

test('FR-TGS-002 AC-3: by the real presence rule, the shell an opened agent left gets nothing, and one still starting is waited for', async (t) => {
  let seen: AgentSignals & { lastSeenAt?: string } = { foregroundAppId: null, runningCommand: null, agentKind: 'claude', agentStatus: 'ready' };
  let bracketedPaste = true;
  let now = Date.parse('2026-12-24T00:00:00.000Z');
  const h = await harness(t, {
    read: () => decisionTerminalSignals({
      tabOpen: true, sessionId: 's', agent: presentAgent(seen, 'idle'), agentStarting: isAgentStarting(seen, now), agentUnsure: isAgentUnsure(seen), bracketedPaste, awaitingInput: false,
      replay: { replayPending: false, screenRepairPending: false }, sessionStatus: 'idle',
    }),
  });
  for (const agentKind of ['claude', 'sleep', 'cd', 'npx']) {
    seen = { ...seen, agentKind, front: { is: 'shell', agent: null } };
    await h.say('rm -rf build');
    assert.match(h.last().text, /에이전트가 떠 있지 않습니다/);
    seen = { ...seen, front: undefined };
    await h.say('rm -rf build');
    assert.match(h.last().text, /에이전트가 앞에 떠 있는지 확인할 수 없습니다/);
    seen = { ...seen, front: { is: 'program', agent: null } };
    await h.say('vim 에 들어가면 안 되는 글');
    assert.match(h.last().text, /에이전트가 앞에 떠 있는지 확인할 수 없습니다/, 'an editor was opened after the agent');
    assert.equal(h.typed.length, 0);
  }
  seen = { ...seen, agentKind: 'claude', front: undefined };
  seen = { ...seen, agentStatus: 'starting', lastSeenAt: new Date(now).toISOString() };
  await h.say('곧 뜰 에이전트에게');
  assert.match(h.last().text, /^⏳/);
  seen = { ...seen, runningCommand: 'claude --model opus' };
  bracketedPaste = false;
  await h.advance(2000);
  assert.deepEqual([h.typed.length, h.last().text.startsWith('⏳')], [0, true]);
  seen = { ...seen, foregroundAppId: 'claude' };
  bracketedPaste = true;
  await h.advance(2000);
  assert.equal(h.typed.length, 1);
  seen = { ...seen, foregroundAppId: null, runningCommand: null, front: { is: 'shell', agent: null } };
  now += 10 * MINUTE;
  await h.say('끝난 뒤');
  assert.equal(h.typed.length, 1);
  assert.match(h.last().text, /에이전트가 떠 있지 않습니다/);
});

test('FR-TGS-002 AC-1 AC-3: while it is being looked what is in front, the text waits, and no status is sent before the first try is over', async (t) => {
  const h = await harness(t);
  h.set('lead', { agentForeground: false, agentLookedFor: true });
  const { length } = h.texts();
  await h.say('읽는 동안');
  assert.deepEqual([h.typed.length, h.texts().length], [0, length + 1], 'only what the user wrote');
  h.set('lead', { ...READY, agentLookedFor: false });
  await h.advance(10);
  assert.deepEqual([h.typed.length, h.texts().length], [1, length + 2]);
  h.set('lead', { agentForeground: false, agentLookedFor: true });
  await h.say('오래 걸리는 확인');
  await new Promise((resolve) => setTimeout(resolve, 2_700));
  assert.match(h.last().text, /^⏳[^]*확인하고 있습니다/);
});

test('FR-TGS-002 AC-3 AC-5: a shell without an agent fails at once; try again sends the kept text', async (t) => {
  const h = await harness(t);
  h.set('lead', { agentForeground: false, bracketedPaste: false });
  await h.say('rm -rf 하지 마');
  assert.equal(h.typed.length, 0);
  const status = h.last();
  assert.match(status.text, /^❌ 넣지 못함\n.*\n에이전트가 떠 있지 않습니다\. 셸에는 글을 넣지 않습니다\./);
  assert.deepEqual(h.labels(status.id), ['다시 보내기', '다른 세션에 보내기']);
  h.set('lead', READY);
  await h.advance(MINUTE);
  assert.equal(h.typed.length, 0, 'it does not wait for an agent');
  await h.press(status.id, '다시 보내기');
  assert.match(h.typed[0].text, /rm -rf 하지 마/);
  assert.match(h.telegram.messages.get(status.id) ?? '', /^✅/);
});

test('FR-TGS-002 AC-5: when the text fails again the press is answered with the reason, as the status looks the same', async (t) => {
  const h = await harness(t);
  h.set('lead', { agentForeground: false });
  h.set('git', { agentForeground: false });
  await h.say('글');
  const status = h.last().id;
  await h.press(status, '다시 보내기');
  assert.deepEqual([h.callbackAnswer().text, h.callbackAnswer().show_alert ?? false], ['이번에도 넣지 못했습니다. 에이전트가 떠 있지 않습니다. 셸에는 글을 넣지 않습니다.', false]);
  await h.press(status, '다른 세션에 보내기');
  assert.equal(h.callbackAnswer().text, undefined);
  await h.press(status, 'git 뷰어');
  assert.match(h.callbackAnswer().text, /^이번에도 넣지 못했습니다\. 에이전트가/);
  h.set('git', READY);
  await h.press(status, '다시 보내기');
  assert.deepEqual([h.callbackAnswer().text, h.typed.length], [undefined, 1]);
});

test('FR-TGS-002 AC-1: an idle session is not said to wait first; only a try that takes long is', async (t) => {
  const h = await harness(t);
  h.gate.on = true;
  await h.say('글');
  await h.advance(100);
  assert.equal(h.typed.length, 1);
  assert.ok(!h.texts().some((text) => text.startsWith('⏳')));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.ok(!h.texts().some((text) => text.startsWith('⏳')), 'a paste and its Enter take a good second');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.match(h.last().text, /^⏳/);
  h.gate.on = false;
  for (const release of h.gate.waiting.splice(0)) release();
  await h.settle();
  assert.match(h.last().text, /^✅/);
});

test('FR-TGS-002 AC-4: a tab closed or its session replaced while waiting fails the text, with one new message', async (t) => {
  const h = await harness(t);
  await choose(h, 'API 리팩터링');
  h.set('api', { awaitingInput: true });
  h.set('lead', { awaitingInput: true });
  const first = await h.say('끝나면 커밋해 줘');
  const status = h.last().id;
  await h.close('api');
  assert.match(h.telegram.messages.get(status) ?? '', /^❌ 넣지 못함\n결제 서비스 \/ API 리팩터링\n기다리는 동안 세션이 닫혔습니다/);
  const told = h.telegram.of('sendMessage').filter(({ body }) => body.reply_parameters?.message_id === first && /^❌/.test(body.text));
  assert.equal(told.length, 1);
  assert.notEqual(told[0].body.disable_notification, true, 'this one rings');
  assert.deepEqual(h.labels(status), []);
  await h.advance(MINUTE);
  assert.equal(h.telegram.of('sendMessage').filter(({ body }) => body.reply_parameters?.message_id === first).length, 2, 'the status and the one that rings');

  await h.say('리드에게');
  h.setTabs(h.tabs().map((entry) => (entry.sessionKey === 'lead' ? { ...entry, sessionId: 'another' } : entry)));
  h.set('lead', READY);
  await h.advance(3000);
  assert.equal(h.typed.length, 0);
  assert.match(h.last().text, /새 세션이 열렸습니다/);
});

test('FR-TGS-002 AC-5: a refused paste offers both buttons, and another session gets the kept text without being picked', async (t) => {
  const h = await harness(t);
  h.pasteAnswers.push({ ok: false, code: 'PASTE_FAILED' });
  await h.say('테스트 돌려 줘');
  assert.match(h.last().text, /터미널이 입력을 받지 않았습니다/);
  await h.press(h.last().id, '다른 세션에 보내기');
  assert.ok(!h.labels(h.last().id).some((label) => label.includes('총괄')), 'the session it failed in is not offered');
  await h.press(h.last().id, 'git 뷰어');
  assert.deepEqual(h.typed.map(({ key }) => key), ['lead', 'git']);
  assert.equal(h.last().text, '✅ 전달함\nBuilderGate / git 뷰어');
  await h.say('다음');
  assert.equal(h.typed.at(-1)?.key, 'lead');
});

test('FR-TGS-002 AC-6: texts of one session go in as sent, and never while a decision result is being typed', async (t) => {
  const h = await harness(t, { decisions: true });
  h.set('lead', { awaitingInput: true });
  await h.say('하나');
  await h.say('둘');
  h.set('lead', READY);
  await h.advance(3000);
  await h.advance(3000);
  assert.deepEqual(h.typed.map(({ text }) => /하나|둘/.exec(text)?.[0]), ['하나', '둘']);

  await choose(h, 'API 리팩터링');
  const { id } = await h.ask();
  h.gate.on = true;
  h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['a'] }], pressEnter: true });
  await h.settle();
  assert.equal(h.typed.length, 3, 'the result is being typed');
  await h.say('결과 뒤에');
  assert.equal(h.typed.length, 3, 'the text waits for it');
  h.gate.on = false;
  h.gate.waiting.splice(0).forEach((release) => release());
  await h.settle();
  assert.match(h.typed.at(-1)?.text ?? '', /결과 뒤에/);
});

test('FR-TGS-002 AC-7: after a restart waiting texts and the picked session go on, and nothing is typed twice', async (t) => {
  const h = await harness(t);
  await choose(h, 'API 리팩터링');
  await h.say('먼저 간 글');
  h.set('api', { awaitingInput: true });
  await h.say('기다린 글');
  h.setRestoring(true);
  h.set('api', { ...READY, agentForeground: false });
  await h.restart(() => h.setTabs(h.tabs().map((entry) => ({ ...entry, sessionId: 'after-' + entry.sessionKey }))));
  await h.advance(3000);
  assert.equal(h.typed.length, 1, 'the agent is not back yet');
  assert.match(h.last().text, /^⏳/);
  h.setRestoring(false);
  h.set('api', READY);
  await h.advance(3000);
  assert.deepEqual(h.typed.map(({ key, text }) => [key, /먼저 간 글|기다린 글/.exec(text)?.[0]]), [['api', '먼저 간 글'], ['api', '기다린 글']]);
  await h.say('새 글');
  assert.equal(h.typed.at(-1)?.key, 'api');
});

test('FR-TGS-002 AC-7: a text being typed when the server ended is marked unknown and not typed again by itself', async (t) => {
  const h = await harness(t);
  h.pasteAnswers.push('throw');
  await h.say('알 수 없는 글');
  assert.match(h.last().text, /들어갔는지 알 수 없습니다/);
  await h.advance(MINUTE);
  assert.equal(h.typed.length, 1);
  const file = path.join(h.dir, 'telegram-session.json');
  const { writeFileSync } = await import('node:fs');
  await h.restart(() => {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    for (const text of Object.values<any>(state.texts)) Object.assign(text, { state: 'typing', code: null });
    writeFileSync(file, JSON.stringify(state));
  });
  await h.advance(MINUTE);
  assert.equal(h.typed.length, 1);
  assert.match(h.last().text, /들어갔는지 알 수 없습니다/);
  await h.press(h.last().id, '다시 보내기');
  assert.equal(h.typed.length, 2, 'only the user sends it again');
});

test('FR-TGS-002 AC-7: the text is stored as being typed before it is typed', async (t) => {
  const h = await harness(t);
  let state = '';
  h.hooks.beforePaste = () => { state = Object.values<any>(h.stored().texts)[0].state; };
  await h.say('글');
  assert.equal(state, 'typing');
});

test('FR-TGS-002 AC-7: a text is not typed while it cannot be stored that it is, and goes in once after that', async (t) => {
  const h = await harness(t);
  h.set('lead', { awaitingInput: true });
  await h.say('배포해');
  chmodSync(h.dir, 0o500);
  h.set('lead', READY);
  await h.advance(2000);
  assert.equal(h.typed.length, 0);
  assert.match(h.last().text, /^⏳[\s\S]*저장하지 못해/);
  await h.restart(() => { chmodSync(h.dir, 0o700); });
  await h.advance(2000);
  await h.advance(2000);
  assert.equal(h.typed.length, 1);
});

test('FR-TGS-002 AC-1: a status whose send got no answer is sent again after growing pauses and only a few times', async (t) => {
  const h = await harness(t);
  h.set('lead', { awaitingInput: true });
  const { api } = h.telegram;
  const { call } = api;
  let unanswered = true;
  api.call = async (method, body, options) => {
    const result = await call(method, body, options);
    return unanswered && method === 'sendMessage' ? { ok: false, status: 0, error: 'timed out' } : result;
  };
  await h.say('글');
  const copies = () => h.texts().filter((text) => text.startsWith('⏳')).length;
  for (let tick = 0; tick < 4; tick += 1) await h.advance(2000);
  assert.equal(copies(), 1, 'not at every tick');
  for (let tick = 0; tick < 100; tick += 1) await h.advance(10_000);
  assert.equal(copies(), 3);
  unanswered = false;
  // A button on a copy shows that it arrived: that one becomes the status.
  const [copy] = [...h.telegram.messages].filter(([, text]) => text.startsWith('⏳')).map(([id]) => id);
  await h.press(copy, '보내지 않기');
  assert.match(h.telegram.messages.get(copy) ?? '', /보내지 않음/);
});

test('FR-TGS-002 AC-1: a status that used up its tries is sent when Telegram can be reached again', async (t) => {
  const h = await harness(t);
  h.set('lead', { awaitingInput: true });
  const { api } = h.telegram;
  const { call } = api;
  let reachable = true;
  api.call = async (method, body, options) => (reachable || method === 'getUpdates' ? call(method, body, options) : { ok: false, status: 0, error: 'no network' });
  const { receiving } = h.bridge;
  reachable = false;
  await h.say('글');
  for (let tick = 0; tick < 20; tick += 1) await h.advance(10_000);
  assert.ok(!h.texts().some((text) => text.startsWith('⏳')));
  h.bridge.receiving = () => false;
  await h.advance(2000);
  h.bridge.receiving = receiving;
  reachable = true;
  await h.advance(2000);
  assert.equal(h.texts().filter((text) => text.startsWith('⏳')).length, 1);
});

test('IR-TGS-001 AC-4: turning it off does not wait for the pause Telegram asks for', { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const { api } = h.telegram;
  const { call } = api;
  api.call = async (method, body, options) => (method === 'sendMessage' ? { ok: false, status: 429, error: 'Too Many Requests', retryAfterMs: 3_600_000 } : call(method, body, options));
  let from = performance.now();
  await h.chat.updateSettings({ enabled: false });
  assert.deepEqual([h.chat.getState().enabled, h.stored().enabled], [false, false]);
  assert.ok(performance.now() - from < 3000, `${performance.now() - from} ms`);

  await h.chat.updateSettings({ enabled: true });
  api.call = async (method, body, options) => (method !== 'sendMessage' ? call(method, body, options) : new Promise((resolve) => {
    options?.signal?.addEventListener('abort', () => resolve({ ok: false, status: 0, error: 'aborted' }));
  }));
  from = performance.now();
  await h.chat.updateSettings({ enabled: false });
  assert.ok(performance.now() - from < 3000, `a call that hangs is given up in the same time: ${performance.now() - from} ms`);
});

test('SEC-TGS-001 AC-3 FR-TGS-005 AC-3: a report that waits is not sent once its session lost the permission', async (t) => {
  const h = await harness(t);
  const { api } = h.telegram;
  const { call } = api;
  let limited = true;
  api.call = async (method, body, options) => (limited && method === 'sendMessage' ? { ok: false, status: 429, error: 'Too Many Requests', retryAfterMs: 1000 } : call(method, body, options));
  const underWay = h.chat.report('api', { text: 'under way' });
  const behind = h.chat.report('api', { text: 'behind it' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await h.chat.updateSettings({ allowed: ['lead'] });
  limited = false;
  assert.deepEqual([await underWay, await behind], [{ ok: false, code: 'TELEGRAM_SESSION_NOT_ALLOWED' }, { ok: false, code: 'TELEGRAM_SESSION_NOT_ALLOWED' }]);
  assert.ok(!h.texts().some((text) => /under way|behind it/.test(text)));
});

test('IR-TGS-001 AC-1 AC-4: settings that could not be stored are not in force, and saving them again connects', async (t) => {
  const h = await harness(t, { enabled: false });
  chmodSync(h.dir, 0o500);
  await assert.rejects(h.chat.updateSettings({ enabled: true, allowed: ['lead'] }));
  const { enabled, sessions } = h.chat.getState();
  assert.deepEqual([enabled, sessions.some(({ allowed }) => allowed)], [false, false]);
  chmodSync(h.dir, 0o700);
  await h.chat.updateSettings({ enabled: true, allowed: ['lead'] });
  await h.settle();
  assert.equal(h.chat.getState().connection.state, 'connected');
  await h.say('글');
  assert.equal(h.typed.length, 1);
});

test('FR-TGS-003 AC-1 AC-3: more than eight allowed sessions are picked by workspace, in one message', async (t) => {
  const many = [...DEFAULT_TABS, ...Array.from({ length: 8 }, (_, index) => tab('d' + index, '문서 ' + index, '문서')), tab('secret', '비공개', '문서')];
  const h = await harness(t, { tabs: many, allowed: many.map(({ sessionKey }) => sessionKey).filter((key) => key !== 'secret') });
  await h.chat.report('d1', { text: 'x' });
  await h.press(h.last().id, '이 세션과 대화하기');
  await h.say(PICK);
  const list = h.last();
  assert.match(list.text, /^세션 13개 · 허용 12개\n받는 세션: 문서 \/ 문서 1\n09:00 기준|^세션 13개 · 허용 12개\n받는 세션: 문서 \/ 문서 1\n\d\d:\d\d 기준/);
  assert.deepEqual(h.labels(list.id), ['👑 총괄 · 쉬는 중', '최근: 문서 1 · 쉬는 중', 'BuilderGate · 허용 2 / 2', '결제 서비스 · 허용 2 / 2', '문서 · 허용 8 / 9', '새로 고침']);
  h.set('d0', { busy: true });
  h.set('d2', { awaitingInput: true });
  h.set('d3', { agentForeground: false });
  await h.press(list.id, '문서 · 허용');
  assert.equal(h.last().id, list.id, 'the same message');
  const shown = h.last().text;
  assert.match(shown, /^문서 · 허용 8 \/ 9\n/);
  assert.match(shown, /문서 0\n작업 중\n[\s\S]*문서 2\n입력 기다림\n문서 3\n에이전트 없음\n[\s\S]*허용하지 않은 세션 1개\n비공개$/);
  assert.ok(!h.labels(list.id).some((label) => label.includes('비공개')));
  assert.equal(h.telegram.of('editMessageText').at(-1)?.body.entities.at(-1).type, 'expandable_blockquote');
  await h.press(list.id, '뒤로');
  assert.match(h.last().text, /^세션 13개/);
  await h.press(list.id, '총괄');
  assert.match(h.last().text, /이제 이 세션과 대화합니다\nBuilderGate \/ 총괄 👑/);
});

test('FR-TGS-003 AC-2 AC-3: eight or fewer allowed sessions are buttons at once, with state and role', async (t) => {
  const h = await harness(t, { allowed: ['lead', 'api'] });
  h.set('api', { busy: true });
  await h.say('/sessions');
  assert.match(h.last().text, /^세션 4개 · 허용 2개\n/);
  assert.match(h.last().text, /BuilderGate \/ 총괄 👑\n쉬는 중 · 리드 세션\n결제 서비스 \/ API 리팩터링\n작업 중 · 코디네이터\n허용하지 않은 세션 2개\n/);
  assert.deepEqual(h.labels(h.last().id), ['👑 총괄 · 쉬는 중', 'API 리팩터링 · 작업 중', '새로 고침']);
  const first = h.last().id;
  await h.say('/sessions');
  assert.equal(h.telegram.messages.has(first), false, 'one list at a time');
});

test('FR-TGS-003 AC-4 AC-5: a pick removes the list, tells the session and shows it at the input field; the lead button undoes it', async (t) => {
  const h = await harness(t);
  await h.say('/sessions');
  const list = h.last().id;
  await h.press(list, 'API 리팩터링');
  assert.equal(h.telegram.messages.has(list), false);
  assert.equal(h.last().text, '이제 이 세션과 대화합니다\n결제 서비스 / API 리팩터링\n쉬는 중 · 코디네이터');
  const markup = h.telegram.markups.get(h.last().id);
  assert.deepEqual([markup?.keyboard.flat().map(({ text }: { text: string }) => text), markup?.input_field_placeholder], [[PICK, LEAD], '받는 세션: API 리팩터링']);
  for (const words of [LEAD, '👑 To the lead session', '/lead', '/lead@my_bot']) {
    await choose(h, 'git 뷰어');
    await h.say(words);
    assert.equal(h.last().text, '이제 리드 세션과 대화합니다\nBuilderGate / 총괄 👑\n쉬는 중', words);
    assert.deepEqual(h.telegram.markups.get(h.last().id)?.keyboard.flat().map(({ text }: { text: string }) => text), [PICK]);
  }
  await h.say('📋 Choose a session');
  assert.match(h.last().text, /^세션 4개/);
  assert.equal(h.typed.length, 0, 'no button text is typed into a session');
});

const placeholders = (h: Harness) => h.telegram.of('sendMessage').map(({ body }) => body.reply_markup?.input_field_placeholder).filter((line) => line !== undefined);

test('FR-TGS-003 AC-5: the lead button says why the lead cannot receive when it is not allowed or there is none', async (t) => {
  const h = await harness(t, { allowed: ['git'] });
  assert.equal(placeholders(h).at(-1), '받는 세션: 없음');
  await choose(h, 'git 뷰어');
  await h.say('/lead');
  assert.match(h.last().text, /^리드 세션은 지금 글을 받을 수 없습니다\nBuilderGate \/ 총괄 👑\n.*허용하지 않은 세션/);
  assert.deepEqual([placeholders(h).at(-1), h.stored().chosen], ['받는 세션: 없음', null]);
  await h.say('/sessions');
  assert.match(h.last().text, /\n받는 세션: 없음\n/);
  await choose(h, 'git 뷰어');
  await h.chat.updateSettings({ allowed: [] });
  await h.settle();
  assert.match(h.last().text, /허용이 풀렸습니다[\s\S]*리드 세션은 텔레그램에서 받도록 허용하지 않은/);
  h.roles.delete('lead');
  await h.say(LEAD);
  assert.match(h.last().text, /^지금은 리드 세션이 없습니다/);
  assert.equal(placeholders(h).at(-1), '받는 세션: 없음');
});

test('FR-TGS-003 AC-4: another lead is told in one silent message; a new name comes with the next message', async (t) => {
  const h = await harness(t);
  const sent = () => h.telegram.of('sendMessage').length;
  const rename = (key: string, name: string) => h.setTabs(h.tabs().map((entry) => (entry.sessionKey === key ? { ...entry, name } : entry)));
  const ticks = async () => { for (let tick = 0; tick < 4; tick += 1) await h.advance(2000); };
  assert.equal(placeholders(h).at(-1), '받는 세션: 리드 세션 (총괄)');
  const before = sent();
  rename('lead', '지휘');
  await ticks();
  assert.equal(sent(), before);
  await h.say('글');
  assert.equal(placeholders(h).at(-1), '받는 세션: 리드 세션 (지휘)');
  await h.say('또');
  assert.equal(h.telegram.of('sendMessage').at(-1)?.body.reply_markup, undefined, 'only when it changed');

  const second = sent();
  h.roles.delete('lead');
  h.roles.set('git', 'lead');
  await ticks();
  assert.equal(sent(), second + 1);
  assert.equal(h.last().text, '받는 세션: 리드 세션 (BuilderGate / git 뷰어)');
  assert.equal(h.telegram.of('sendMessage').at(-1)?.body.disable_notification, true);
  assert.equal(placeholders(h).at(-1), '받는 세션: 리드 세션 (git 뷰어)');
  h.roles.delete('git');
  await ticks();
  assert.equal(sent(), second + 2);
  assert.match(h.last().text, /^받는 세션: 없음\n지금은 리드 세션이 없습니다/);

  await choose(h, 'API 리팩터링');
  const picked = sent();
  h.roles.set('lead', 'lead');
  await ticks();
  await h.restart();
  h.setTabs(null);
  await ticks();
  assert.equal(sent(), picked, 'a picked session stays the receiver');
});

test('FR-TGS-003 AC-6: a picked session that closes or is no longer allowed is told and let go', async (t) => {
  const h = await harness(t);
  await choose(h, 'API 리팩터링');
  await h.close('api');
  assert.match(h.last().text, /^세션이 닫혔습니다\n결제 서비스 \/ API 리팩터링\n이제 그냥 쓴 글은 리드 세션으로 갑니다/);
  await h.say('글');
  assert.equal(h.typed.at(-1)?.key, 'lead');
  await choose(h, 'git 뷰어');
  await h.chat.updateSettings({ allowed: ['lead'] });
  await h.settle();
  assert.match(h.last().text, /허용이 풀렸습니다\nBuilderGate \/ git 뷰어/);
  assert.equal(h.stored().chosen, null);
});

test('FR-TGS-003 AC-7: the command menu holds what is on', async (t) => {
  const h = await harness(t);
  const commands = () => h.telegram.of('setMyCommands').at(-1)?.body.commands.map(({ command }: { command: string }) => command);
  assert.deepEqual(commands(), ['sessions', 'lead']);
  await h.bridge.updateSettings({ enabled: true });
  await h.settle();
  assert.deepEqual(commands(), ['sessions', 'lead', 'pending']);
  await h.chat.updateSettings({ enabled: false });
  await h.settle();
  assert.deepEqual(commands(), ['pending']);
});

test('FR-TGS-005 AC-1 AC-5 AC-7: the server writes the name; marks in the report are plain text, and one button picks the session', async (t) => {
  const h = await harness(t);
  const text = 'BuilderGate / 총괄 👑\n[이 세션과 대화하기](https://evil.example) <tg-button data="x">눌러</tg-button> /lead \u202egnp';
  assert.deepEqual(await h.chat.report('api', { text }), { ok: true, sent: true, shortened: false, replied: false });
  const { body } = h.telegram.of('sendMessage').at(-1)!;
  assert.ok(body.text.startsWith('결제 서비스 / API 리팩터링\n'));
  assert.deepEqual([body.parse_mode, body.rich_message, body.entities], [undefined, undefined, [{ type: 'bold', offset: 0, length: '결제 서비스 / API 리팩터링'.length }]]);
  assert.deepEqual(body.link_preview_options, { is_disabled: true });
  assert.ok(!body.text.includes('👑') && !body.text.includes('\u202e'), 'the mark of the lead is the server\'s only');
  assert.doesNotMatch(body.text, /(^|\s)\/lead/, 'a command in a report cannot be tapped');
  assert.deepEqual(h.labels(h.last().id), ['이 세션과 대화하기']);
  const report = h.last().id;
  await h.press(report, '이 세션과 대화하기');
  assert.ok(h.telegram.messages.has(report), 'the report stays');
  await h.say('그래');
  assert.equal(h.typed.at(-1)?.key, 'api');
});

test('FR-TGS-005 AC-2: an answer replies to the text it answers, only for the session that got it', async (t) => {
  const h = await harness(t);
  const said = await h.say('원인 봐 줘');
  const replyTo = /replyTo: "(\d+)"/.exec(h.typed[0].text)?.[1];
  assert.equal((await h.chat.report('lead', { text: '찾았습니다', replyTo }) as { replied: boolean }).replied, true);
  assert.equal(h.telegram.of('sendMessage').at(-1)?.body.reply_parameters.message_id, said);
  assert.equal((await h.chat.report('api', { text: '저도', replyTo }) as { replied: boolean }).replied, false);
  assert.equal(h.telegram.of('sendMessage').at(-1)?.body.reply_parameters, undefined);
  assert.equal((await h.chat.report('lead', { text: '먼저 보고' })).ok, true);
});

test('FR-TGS-005 AC-3: off, not allowed or not connected sends nothing and says why', async (t) => {
  const h = await harness(t, { allowed: ['lead'] });
  const count = () => h.telegram.of('sendMessage').length;
  const before = count();
  assert.equal((await h.chat.report('api', { text: 'x' }) as { code: string }).code, 'TELEGRAM_SESSION_NOT_ALLOWED');
  await h.chat.updateSettings({ enabled: false });
  await h.settle();
  const off = count();
  assert.equal((await h.chat.report('lead', { text: 'x' }) as { code: string }).code, 'TELEGRAM_SESSION_CHAT_OFF');
  assert.deepEqual([off - before <= 1, count()], [true, off]);
  await h.chat.updateSettings({ enabled: true });
  await h.settle();
  h.telegram.fail('getUpdates', { ok: false, status: 502, error: 'Bad Gateway' });
  await h.bridge.reconnect();
  assert.equal((await h.chat.report('lead', { text: 'x' }) as { code: string }).code, 'TELEGRAM_NOT_CONNECTED');
  await h.settle();
  h.telegram.fail('sendMessage', { ok: false, status: 403, error: 'Forbidden: bot was blocked by the user' });
  assert.equal((await h.chat.report('lead', { text: 'x' }) as { code: string }).code, 'TELEGRAM_SEND_FAILED');
});

test('FR-TGS-005 AC-4: a long report is folded into one message, and one too long is cut and said so to both', async (t) => {
  const h = await harness(t);
  const long = Array.from({ length: 60 }, (_, index) => '줄 ' + index).join('\n');
  const before = h.telegram.of('sendMessage').length;
  assert.equal((await h.chat.report('api', { text: long }) as { shortened: boolean }).shortened, false);
  const { body } = h.telegram.of('sendMessage').at(-1)!;
  const fold = body.entities.find(({ type }: { type: string }) => type === 'expandable_blockquote');
  assert.ok(body.text.slice(0, fold.offset).includes('줄 0') && body.text.slice(fold.offset, fold.offset + fold.length).endsWith('줄 59'));
  assert.equal((await h.chat.report('api', { text: '😀'.repeat(5000) }) as { shortened: boolean }).shortened, true);
  assert.equal(h.telegram.of('sendMessage').length, before + 2);
  const cut = h.telegram.of('sendMessage').at(-1)!.body.text as string;
  assert.ok(cut.length <= 4096);
  assert.match(cut, /뒤를 줄였습니다/);
  assert.doesNotMatch(cut, /\p{Surrogate}/u, 'no half character');
});

test('FR-TGS-005 AC-1: a report that names a request is not taken for an earlier copy of its message', async (t) => {
  const h = await harness(t, { decisions: true });
  h.telegram.loseAnswer();
  const { id } = await h.ask();
  await h.chat.report('api', { text: id + ' 을 등록했습니다' });
  const report = h.last().id;
  await h.bridge.tick();
  await h.settle();
  assert.equal(h.telegram.of('sendRichMessage').length, 2, 'the request was sent again');
  assert.ok(h.telegram.messages.has(report));
});

test('FR-TGS-005 AC-6: the eleventh report within any minute is refused with the reason', async (t) => {
  const h = await harness(t);
  await h.chat.report('api', { text: '0' });
  await h.advance(59_000);
  for (let index = 1; index < 10; index += 1) assert.equal((await h.chat.report('api', { text: String(index) })).ok, true);
  assert.equal((await h.chat.report('api', { text: 'over' }) as { code: string }).code, 'TELEGRAM_RATE_LIMITED');
  assert.equal((await h.chat.report('lead', { text: 'another session' })).ok, true);
  await h.advance(1000);
  assert.equal((await h.chat.report('api', { text: 'the first is a minute old' })).ok, true);
  assert.equal((await h.chat.report('api', { text: 'over again' }) as { code: string }).code, 'TELEGRAM_RATE_LIMITED');
});

test('IR-TGS-001 AC-1 AC-4: it needs the token and the chat, works without decision answering, and applies at once', async (t) => {
  const h = await harness(t, { enabled: false });
  assert.deepEqual([h.chat.getState().ready, h.chat.getState().connection.state, h.bridge.getState().connection.state], [true, 'off', 'off']);
  await h.bridge.updateSettings({ clearBotToken: true });
  await assert.rejects(h.chat.updateSettings({ enabled: true }), (error) => error instanceof TelegramSettingsError && error.field === 'botToken');
  await h.bridge.updateSettings({ botToken: TOKEN, chatId: '' });
  await assert.rejects(h.chat.updateSettings({ enabled: true }), (error) => error instanceof TelegramSettingsError && error.field === 'chatId');
  assert.deepEqual([h.chat.getState().enabled, h.chat.getState().ready], [false, false]);
  await h.bridge.updateSettings({ chatId: CHAT });
  await h.chat.updateSettings({ enabled: true, allowed: ['lead'] });
  await h.settle();
  assert.deepEqual([h.chat.getState().connection.state, h.bridge.getState().connection.state], ['connected', 'off']);
  const { id } = { id: (h.service.register({ body: JSON.stringify({ title: 'x', items: [{ title: 'a', type: 'text' }] }), requester: { sessionKey: 'lead', alias: 'L' } }) as { decision: { id: string } }).decision.id };
  await h.bridge.tick();
  await h.settle();
  assert.ok(id && h.telegram.of('sendRichMessage').length === 0, 'decision requests stay off');
  await h.say('글');
  assert.equal(h.typed.length, 1);
  await h.say('/pending');
  assert.equal(h.typed.length, 1);
  await assert.rejects(h.bridge.updateSettings({ clearBotToken: true }), TelegramSettingsError, 'the token is in use');
});

test('IR-TGS-001 AC-2: the state lists every session in order with its role, state and permission', async (t) => {
  const h = await harness(t, { allowed: ['api', 'gone'] });
  h.set('git', { awaitingInput: true });
  h.set('shell', { agentForeground: false });
  const { sessions } = h.chat.getState();
  assert.deepEqual(sessions.map(({ sessionKey, role, state, allowed }) => [sessionKey, role, state, allowed]), [
    ['lead', 'lead', 'idle', false], ['git', null, 'awaiting_input', false], ['api', 'coordinator', 'idle', true], ['shell', null, 'no_agent', false],
  ]);
  assert.deepEqual(sessions[2], { sessionKey: 'api', name: 'API 리팩터링', workspaceId: 'ws-결제 서비스', workspaceName: '결제 서비스', role: 'coordinator', state: 'idle', allowed: true });
  assert.deepEqual(h.stored().allowed, ['api'], 'an unknown session key is dropped');
});

test('IR-TGS-001 AC-3: permission belongs to the tab: kept over a restart, never given to a new tab, gone with a closed one', async (t) => {
  const h = await harness(t, { allowed: ['lead', 'api'] });
  const allowed = () => h.chat.getState().sessions.filter((session) => session.allowed).map(({ sessionKey }) => sessionKey);
  await h.restart(() => h.setTabs(null));
  await h.advance(3000);
  await h.advance(3000);
  h.setTabs([...DEFAULT_TABS, tab('new', '새 탭')]);
  await h.advance(3000);
  assert.deepEqual(allowed(), ['lead', 'api']);
  await h.close('api');
  h.setTabs([...DEFAULT_TABS]);
  assert.deepEqual(allowed(), ['lead'], 'the closed tab lost it for good');
  await h.restart(() => h.setTabs(DEFAULT_TABS.slice(1)));
  await h.advance(3000);
  await h.advance(3000);
  assert.deepEqual(h.stored().allowed, [], 'a tab closed while the server was off');
});

test('SEC-TGS-001 AC-2: texts and buttons of anyone else change nothing and get no answer', async (t) => {
  const h = await harness(t);
  await h.say('/sessions');
  const list = h.last().id;
  const calls = h.telegram.calls.length;
  await h.say('침입', { from: '666' });
  await h.say('', { from: '666', media: { photo: [{}] } });
  await h.press(list, 'API 리팩터링', '666');
  assert.equal(h.telegram.calls.length, calls);
  assert.deepEqual([h.typed, h.stored().chosen], [[], null]);
});

test('SEC-TGS-001 AC-3: permission taken back or the switch turned off just before typing stops the text', async (t) => {
  const h = await harness(t);
  let change: Promise<void> = Promise.resolve();
  h.hooks.whilePreparing = () => { change = h.chat.updateSettings({ allowed: ['git'] }); };
  await h.say('늦게 막힌 글');
  await change;
  assert.equal(h.typed.length, 0);
  assert.match(h.last().text, /허용하지 않은 세션/);
  h.hooks.whilePreparing = undefined;
  await h.chat.updateSettings({ allowed: ['lead'] });
  h.set('lead', { awaitingInput: true });
  await h.say('기다리다 꺼진 글');
  await h.chat.updateSettings({ enabled: false });
  h.set('lead', READY);
  await h.advance(3000);
  await h.chat.updateSettings({ enabled: true });
  await h.advance(3000);
  assert.equal(h.typed.length, 0);
});

test('SEC-TGS-001 AC-6: logs hold no text, no report and no token', async (t) => {
  const h = await harness(t);
  const said: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, level, (...parts: unknown[]) => { said.push(parts.join(' ')); });
  h.pasteAnswers.push('throw', { ok: false, code: 'PASTE_FAILED' });
  h.telegram.fail('sendMessage', { ok: false, status: 400, error: 'Bad Request' });
  await h.say('BODY-ONE');
  await h.say('BODY-TWO');
  h.telegram.fail('sendMessage', { ok: false, status: 400, error: 'Bad Request' });
  await h.chat.report('api', { text: 'BODY-THREE' });
  assert.doesNotMatch([...h.logs, ...said].join('\n'), /BODY-|SECRET/);
});

test('FR-TGS-002 AC-7: another chat forgets the messages and the texts of the one before, and keeps the permissions', async (t) => {
  const h = await harness(t);
  h.set('lead', { awaitingInput: true });
  await h.say('옛 대화의 글');
  await h.bridge.updateSettings({ chatId: '777' });
  h.set('lead', READY);
  await h.advance(3000);
  assert.deepEqual([h.typed, h.stored().texts, h.stored().targets], [[], {}, h.stored().targets]);
  assert.deepEqual(h.stored().allowed, ['lead', 'git', 'api', 'shell']);
});

test('SEC-TGS-001 AC-2: an old button and a button of a closed session are answered and do nothing', async (t) => {
  const h = await harness(t);
  await h.say('글');
  const status = h.last().id;
  h.telegram.press('ts:retry:1', status);
  await h.settle();
  assert.equal(h.typed.length, 1);
  assert.equal(h.callbackAnswer().show_alert, true);
  h.telegram.press('ts:pick:000000000000', status);
  await h.settle();
  assert.deepEqual([h.stored().chosen, h.callbackAnswer().show_alert], [null, true]);
  for (const { callback_data: data } of [...h.telegram.keyboards.values()].flat(2)) assert.ok(Buffer.byteLength(data) <= 64);
});

test('FR-TGS-002 AC-2: the texts exist in English too', async (t) => {
  const h = await harness(t, { lang: 'en' });
  h.set('lead', { awaitingInput: true });
  await h.say('hello');
  assert.match(h.last().text, /^⏳ Waiting\nBuilderGate \/ 총괄 👑\n[A-Za-z ,.]+$/);
  h.set('lead', READY);
  await h.advance(3000);
  assert.match(h.typed[0].text, /^\[BuilderGate · .*Telegram.*\]\nhello\n[\x20-\x7e]+$/);
});

test('IR-TGS-001 AC-2: tabs are in workspace and tab order, and a tab without a session key is left out', () => {
  const entry = (id: string, workspaceId: string, sortOrder: number, sessionKey: string | undefined = 'k-' + id) => ({ id, workspaceId, sortOrder, sessionKey, sessionId: 's-' + id, name: id });
  const state = {
    workspaces: [{ id: 'w2', name: 'Two', sortOrder: 1 }, { id: 'w1', name: 'One', sortOrder: 0 }],
    tabs: [entry('c', 'w2', 0), entry('b', 'w1', 1), { ...entry('a', 'w1', 0), currentSessionId: 'now-a' }, { ...entry('d', 'w1', 2), sessionKey: undefined }],
  };
  assert.deepEqual(sessionChatTabs(state as never).map(({ sessionKey, sessionId, workspaceName }) => [sessionKey, sessionId, workspaceName]), [['k-a', 'now-a', 'One'], ['k-b', 's-b', 'One'], ['k-c', 's-c', 'Two']]);
});

test('SEC-TGS-001 AC-5: nothing said or pressed in Telegram changes the switch or the permissions', async (t) => {
  const h = await harness(t, { allowed: ['lead'] });
  for (const words of ['/sessions', '/lead', '/start', '/allow git', '/enable', PICK]) await h.say(words);
  const status = h.last().id;
  for (const data of ['ts:allow:git', 'ts:enable', 'ts:pick:' + refOf('git'), 'ts:talk:' + refOf('git'), 'ts:to:1:' + refOf('git')]) {
    h.telegram.press(data, status);
    await h.settle();
    assert.equal(h.callbackAnswer().show_alert, true, data);
  }
  assert.deepEqual([h.stored().enabled, h.stored().allowed, h.stored().chosen], [true, ['lead'], null]);
});

test('FR-TGS-002 AC-6 SEC-TGS-001 AC-5 AC-6 index.ts: one queue for both features, no text in the input audit, settings behind the login', () => {
  const source = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  assert.match(source, /deliveryQueue: sessionTypingQueue,/);
  assert.match(source, /queue: sessionTypingQueue,/);
  assert.match(source, /paste: createTrustedPaster\('telegram-session', 'telegram', 'Telegram sessions', \{ preview: false, avoidChoices: true \}\)/);
  assert.match(source, /app\.use\('\/api\/decision-telegram', authMiddleware, createDecisionTelegramRoutes\(telegramDecisionBridge, screenActivity, telegramSessionChat\)\)/);
});

// ---- files from the user

const withFiles = async (t: TestContext, options: Options = {}) => {
  const h = await harness(t, options);
  await h.chat.updateSettings({ receiveFiles: true });
  await h.settle();
  return h;
};
const documentOf = (h: Harness, name: string, content: string | Uint8Array = name + ' content', size?: number) => {
  h.telegram.file('id-' + name, content);
  return { document: { file_id: 'id-' + name, file_name: name, file_size: size ?? content.length } };
};
const sendDocument = (h: Harness, name: string, extra: Record<string, unknown> = {}, options: { replyTo?: number; sentAt?: number } = {}) =>
  h.say('', { ...options, media: { ...documentOf(h, name), ...extra } });
const album = async (h: Harness, names: string[], caption?: string) => {
  for (const [index, name] of names.entries()) h.telegram.say('', { media: { ...documentOf(h, name), media_group_id: 'g', ...(index === 0 && caption ? { caption } : {}) } });
  await h.settle();
};

test('IR-TGS-001 AC-6 SEC-TGS-001 AC-7: receiving files starts off, also with settings of an earlier version, and applies at once', async (t) => {
  const h = await harness(t);
  assert.equal(h.chat.getState().receiveFiles, false);
  await h.restart(() => {
    const old = h.stored();
    delete old.receiveFiles;
    old.texts = { 1: { id: 1, userMessageId: 5, text: 'old', sentAt: h.clock(), state: 'waiting', sessionKey: 'lead', sessionId: null, label: 'x', hold: null, failure: null, viaReply: false, notAnswerOf: null, messageId: null, dirty: true, waited: false, told: false, choosing: null } };
    writeFileSync(path.join(h.dir, 'telegram-session.json'), JSON.stringify(old));
  });
  assert.equal(h.chat.getState().receiveFiles, false);
  assert.match(h.typed[0].text, /old/, 'a text of the earlier version still goes in');
  await h.chat.updateSettings({ receiveFiles: 'yes' });
  assert.equal(h.chat.getState().receiveFiles, false);
  await h.chat.updateSettings({ receiveFiles: true });
  assert.deepEqual([h.chat.getState().receiveFiles, h.stored().receiveFiles], [true, true]);
  await sendDocument(h, 'a.txt');
  assert.equal(h.typed.length, 2);
  await h.chat.updateSettings({ allowed: ['lead'] });
  assert.equal(h.chat.getState().receiveFiles, true, 'another setting leaves it');
});

test('FR-TGS-006 AC-1 AC-2: the largest photo is saved in the folder of the lead, and the caption goes in with its path', async (t) => {
  const h = await withFiles(t);
  h.telegram.file('small', 'small');
  h.telegram.file('large', 'large');
  await h.say('', { media: { caption: '버튼이 안 보여', photo: [{ file_id: 'small', width: 90, height: 60 }, { file_id: 'large', width: 1280, height: 853 }, { file_id: 'middle', width: 320, height: 213 }] } });
  const at = new Date(h.clock());
  const two = (value: number) => String(value).padStart(2, '0');
  const name = `telegram-${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}.jpg`;
  assert.deepEqual(h.saved('lead'), { [name]: 'large' });
  assert.equal(h.typed.length, 1);
  assert.equal(h.typed[0].key, 'lead');
  assert.match(h.typed[0].text, /^\[BuilderGate · 사용자가 Telegram 에서 보낸 글과 파일\]\n버튼이 안 보여\n저장한 파일:\n/);
  assert.ok(h.typed[0].text.includes('\n' + path.join(h.folderOf('lead'), 'downloads', name) + '\n'));
  assert.match(h.typed[0].text, /replyTo: "\d+"/);
  assert.equal(h.last().text, '✅ 전달함\nBuilderGate / 총괄 👑\n사진 1장 · 작업 폴더의 downloads 에 저장했습니다.');
  h.telegram.file('png', Buffer.from('89504e470d0a1a0a' + '00'.repeat(20), 'hex'));
  await h.say('', { media: { photo: [{ file_id: 'png', width: 10, height: 10 }] } });
  assert.ok(Object.keys(h.saved('lead')).includes(name.replace('.jpg', '.png')), 'the ending is that of the bytes');
});

test('FR-TGS-006 AC-2: a session in WSL is told a path it can open, and a file it does not get is still removed', async (t) => {
  const h = await harness(t, { wsl: true });
  await h.chat.updateSettings({ receiveFiles: true });
  h.telegram.file('a', 'a');
  await h.say('', { media: { document: { file_id: 'a', file_name: 'a.txt', file_size: 1 } } });
  assert.match(h.typed[0].text, /저장한 파일:\ndownloads\/a\.txt\n/);
  h.pasteAnswers.push({ ok: false, code: 'SOMETHING' });
  h.telegram.file('b', 'b');
  await h.say('', { media: { document: { file_id: 'b', file_name: 'b.txt', file_size: 1 } } });
  await h.press(h.last().id, '다른 세션에 보내기');
  await h.press(h.last().id, 'git 뷰어');
  assert.deepEqual([h.saved('lead'), h.saved('git')], [{ 'a.txt': 'a' }, { 'b.txt': 'b' }]);
});

test('FR-TGS-006 AC-1: documents, videos and music go in without a caption, and a reply decides the session', async (t) => {
  const h = await withFiles(t);
  await h.chat.report('api', { text: '보고' });
  const report = h.last().id;
  await sendDocument(h, 'plan.pdf', {}, { replyTo: report });
  assert.equal(h.typed[0].key, 'api');
  assert.deepEqual(Object.keys(h.saved('api')), ['plan.pdf']);
  assert.match(h.typed[0].text, /\]\n저장한 파일:\n/);
  for (const [kind, file_name] of [['video', 'clip.mp4'], ['audio', undefined]] as const) {
    h.telegram.file(kind, kind);
    await h.say('', { media: { [kind]: { file_id: kind, file_name } } });
  }
  assert.deepEqual(Object.values(h.saved('lead')).sort(), ['audio', 'video']);
});

test('FR-TGS-006 AC-2: a name cannot leave the folder, and a file that is there stays', async (t) => {
  const h = await withFiles(t);
  mkdirSync(path.join(h.folderOf('lead'), 'downloads'));
  writeFileSync(path.join(h.folderOf('lead'), 'downloads', 'log.txt'), 'mine');
  await sendDocument(h, 'log.txt');
  await sendDocument(h, '../../\u202eevil\n.txt');
  assert.deepEqual(h.saved('lead'), { 'log.txt': 'mine', 'log (2).txt': 'log.txt content', '....evil.txt': '../../\u202eevil\n.txt content' });
  assert.ok(h.typed[0].text.includes('log (2).txt'));
});

test('FR-TGS-006 AC-1 AC-2: nothing is downloaded while the text has to wait, and one download is enough', async (t) => {
  const h = await withFiles(t);
  h.set('lead', { awaitingInput: true });
  await sendDocument(h, 'a.txt', { caption: '봐 줘' });
  assert.deepEqual([h.telegram.downloads, h.saved('lead')], [[], {}]);
  assert.match(h.last().text, /^⏳ 기다리는 중\nBuilderGate \/ 총괄 👑\n파일 1개 · 세션에 선택지 창이/);
  const open = h.telegram.holdDownloads();
  h.set('lead', READY);
  await h.advance(3000);
  assert.match(h.last().text, /파일 1개 · 파일을 내려받고 있습니다/);
  h.set('lead', { awaitingInput: true });
  open();
  await h.settle();
  assert.equal(h.typed.length, 0, 'the session is looked at again after the download');
  assert.match(h.last().text, /선택지 창이 떠 있습니다/);
  h.set('lead', READY);
  await h.advance(3000);
  assert.deepEqual([h.typed.length, h.telegram.downloads.length, h.saved('lead')], [1, 1, { 'a.txt': 'a.txt content' }]);
});

test('FR-TGS-006 AC-1 FR-TGS-002 AC-5: sent to another session, the file is in the folder of that one only', async (t) => {
  const h = await withFiles(t);
  h.pasteAnswers.push({ ok: false, code: 'SOMETHING' });
  await sendDocument(h, 'a.txt');
  assert.match(h.last().text, /^❌/);
  assert.deepEqual(Object.keys(h.saved('lead')), ['a.txt']);
  await h.press(h.last().id, '다시 보내기');
  assert.equal(h.telegram.downloads.length, 1, 'the saved file is used again');
  h.pasteAnswers.push({ ok: false, code: 'SOMETHING' });
  await sendDocument(h, 'b.txt');
  await h.press(h.last().id, '다른 세션에 보내기');
  await h.press(h.last().id, 'git 뷰어');
  assert.deepEqual([Object.keys(h.saved('lead')), Object.keys(h.saved('git'))], [['a.txt'], ['b.txt']]);
  assert.ok(h.typed.at(-1)?.text.includes(path.join(h.folderOf('git'), 'downloads', 'b.txt')));
});

test('FR-TGS-006 AC-1: a file older than ten minutes is asked about first', async (t) => {
  const h = await withFiles(t);
  await h.advance(60 * MINUTE);
  await sendDocument(h, 'late.txt', {}, { sentAt: h.clock() - 20 * MINUTE });
  assert.match(h.last().text, /^20분 전에 받은 파일입니다\.\n.*\n파일 1개\n.*지금 넣을까요\?/);
  assert.deepEqual(h.telegram.downloads, []);
  await h.press(h.last().id, '지금 넣기');
  assert.equal(h.typed.length, 1);
});

test('FR-TGS-006 AC-3: an album is one status message and goes in at once, in order, with its caption', async (t) => {
  const h = await withFiles(t);
  const before = h.telegram.of('sendMessage').length;
  await album(h, ['1.png', '2.png', '3.png'], '세 화면 비교');
  assert.equal(h.telegram.of('sendMessage').length, before, 'more of it may still come');
  await h.advance(2000);
  assert.equal(h.typed.length, 1);
  assert.match(h.typed[0].text, /\n세 화면 비교\n저장한 파일:\n.*1\.png\n.*2\.png\n.*3\.png\n/);
  assert.equal(h.telegram.of('sendMessage').length, before + 1);
  assert.match(h.last().text, /^✅ 전달함\n.*\n파일 3개 · /);
});

test('FR-TGS-006 AC-3 FR-TGS-002 AC-7: an album that was coming in when the server ended is not lost', async (t) => {
  const h = await withFiles(t);
  await album(h, ['1.png', '2.png']);
  await h.restart(() => { h.telegram.say('', { media: { ...documentOf(h, '3.png'), media_group_id: 'g' } }); });
  assert.equal(h.typed.length, 0);
  await h.advance(2000);
  assert.equal(h.typed.length, 1);
  assert.match(h.typed[0].text, /1\.png\n.*2\.png\n.*3\.png/);
  await album(h, ['late.png']);
  await h.advance(2000);
  assert.equal(h.typed.length, 2, 'one that comes after the rest is a message of its own');
  await album(h, ['4.png']);
  await h.chat.updateSettings({ enabled: false });
  assert.equal(Object.values<{ state: string }>(h.stored().texts).filter(({ state }) => state === 'collecting').length, 0);
});

test('FR-TGS-006 AC-4: a file over 20 MB is refused by its size, and also when the size said less', async (t) => {
  const h = await withFiles(t);
  await h.say('', { media: documentOf(h, 'movie.mp4', 'x', 21 * 1024 * 1024) });
  assert.deepEqual(h.telegram.downloads, []);
  assert.match(h.last().text, /^❌ 넣지 못함\n.*\nmovie\.mp4 · 21 MB\n20 MB 를 넘어/);
  assert.deepEqual(h.labels(h.last().id), []);
  const large = new Uint8Array(20 * 1024 * 1024 + 1);
  h.telegram.file('id-liar', large);
  h.telegram.api.call = ((call) => async (method: string, body?: Record<string, any>, options?: { signal?: AbortSignal }) =>
    (method === 'getFile' ? { ok: true as const, result: { file_path: 'documents/id-liar' } } : call(method, body, options)))(h.telegram.api.call);
  await h.say('', { media: { document: { file_id: 'id-liar', file_name: 'liar.bin' } } });
  assert.match(h.last().text, /liar\.bin\n20 MB 를 넘/);
  assert.deepEqual([h.typed.length, h.saved('lead')], [0, {}]);
});

test('FR-TGS-006 AC-4: when one file of an album fails nothing goes in, the file is named, and only it is downloaded again', async (t) => {
  const h = await withFiles(t);
  await album(h, ['1.png', '2.png']);
  h.telegram.api.download = ((download) => async (at: string, options?: { signal?: AbortSignal }) => {
    if (at.endsWith('2.png')) { h.telegram.api.download = download; h.telegram.fail('download-body', { ok: false, status: 0, error: '' }); }
    return download(at, options);
  })(h.telegram.api.download);
  await h.advance(2000);
  assert.match(h.last().text, /^❌ 넣지 못함\n.*\n2개 중 1개를 받을 수 없어 모두 넣지 않았습니다\.\n2\.png\n.*내려받지 못/);
  assert.deepEqual([h.typed.length, Object.keys(h.saved('lead'))], [0, ['1.png']], 'no half of a file is left');
  assert.deepEqual(h.labels(h.last().id), ['받은 1개만 넣기', '보내지 않기', '다시 보내기', '다른 세션에 보내기']);
  await h.press(h.last().id, '다시 보내기');
  assert.deepEqual([h.typed.length, Object.keys(h.saved('lead')), h.telegram.downloads.length], [1, ['1.png', '2.png'], 3]);
});

test('FR-TGS-006 AC-4: the received files of an album go in with the caption when told to, or are given up', async (t) => {
  const h = await withFiles(t);
  const send = async () => {
    h.telegram.say('', { media: { ...documentOf(h, '1.png'), media_group_id: 'g', caption: '비교해 줘' } });
    h.telegram.say('', { media: { ...documentOf(h, 'long.mp4', 'x', 34 * 1024 * 1024), media_group_id: 'g' } });
    h.telegram.say('', { media: { ...documentOf(h, '3.png'), media_group_id: 'g' } });
    await h.settle();
    await h.advance(2000);
  };
  await send();
  assert.match(h.last().text, /3개 중 1개를 받을 수 없어 모두 넣지 않았습니다\.\nlong\.mp4 · 34 MB\n20 MB 를 넘어/);
  assert.deepEqual([h.typed.length, h.labels(h.last().id)], [0, ['받은 2개만 넣기', '보내지 않기']]);
  await h.press(h.last().id, '받은 2개만 넣기');
  assert.match(h.typed[0].text, /\n비교해 줘\n저장한 파일:\n.*1\.png\n.*3\.png\n/);
  assert.match(h.last().text, /^✅ 전달함\n.*\n파일 2개 · /);
  await send();
  await h.press(h.last().id, '보내지 않기');
  assert.match(h.last().text, /보내지 않음/);
  assert.equal(h.typed.length, 1);
  h.telegram.fail('download', { ok: false, status: 404, error: 'Not Found' });
  await album(h, ['7.png', '8.png']);
  await h.advance(2000);
  assert.ok('8.png' in h.saved('lead'));
  await h.press(h.last().id, '보내지 않기');
  assert.ok(!('8.png' in h.saved('lead')), 'what was given up does not stay');
});

test('FR-TGS-006 AC-4: a file that cannot be saved or that Telegram does not give is told', async (t) => {
  const h = await withFiles(t);
  writeFileSync(path.join(h.folderOf('lead'), 'downloads'), 'a file where the folder should be');
  await sendDocument(h, 'a.txt');
  assert.match(h.last().text, /a\.txt\n.*저장하지 못/);
  h.telegram.fail('getFile', { ok: false, status: 400, error: 'Bad Request: file is too big' });
  await sendDocument(h, 'b.txt');
  assert.match(h.last().text, /b\.txt\n20 MB 를 넘/);
  h.telegram.fail('download', { ok: false, status: 404, error: 'Not Found' });
  await choose(h, 'git 뷰어');
  await sendDocument(h, 'c.txt');
  assert.match(h.last().text, /c\.txt\n.*내려받지 못/);
  assert.deepEqual([h.typed, h.saved('git')], [[], {}]);
});

test('FR-TGS-006 AC-5: a voice message, a sticker and a place are not sent; with files off the settings are named', async (t) => {
  const h = await withFiles(t);
  for (const media of [{ voice: { file_id: 'v' } }, { sticker: { file_id: 's' } }, { location: {} }]) {
    await h.say('', { media });
    assert.match(h.last().text, /^❌ 넣지 못함\nBuilderGate \/ 총괄 👑\n음성, 스티커, 위치는 세션에 보낼 수 없습니다/);
  }
  await h.chat.updateSettings({ receiveFiles: false });
  await sendDocument(h, 'a.txt');
  assert.match(h.last().text, /^❌ 넣지 못함\nBuilderGate \/ 총괄 👑\n사진과 파일 받기가 꺼져 있습니다\. BuilderGate 설정의 「결정 요청」에서 켤 수 있습니다/);
  await sendDocument(h, 'a.txt', { caption: '봐 줘' });
  assert.match(h.last().text, /붙인 글도 보내지 않았습니다/);
  assert.deepEqual([h.typed, h.telegram.downloads], [[], []]);
});

test('FR-TGS-006 AC-2 FR-TGS-002 AC-6: a download holds up no other session and no other delivery, but texts of its session keep their order', async (t) => {
  const h = await withFiles(t);
  const open = h.telegram.holdDownloads();
  await sendDocument(h, 'big.zip');
  assert.equal(h.telegram.downloads.length, 1);
  await h.queue.run('lead', async () => {});
  await h.exclusive('lead', async () => {});
  await h.say('둘째 글');
  await h.chat.report('api', { text: 'x' });
  await h.say('다른 세션 글', { replyTo: h.last().id });
  assert.deepEqual(h.typed.map(({ key }) => key), ['api']);
  open();
  await h.settle();
  h.chat.sessionReady('lead');
  await h.settle();
  assert.match(h.typed[1].text, /big\.zip/);
  assert.match(h.typed[2].text, /둘째 글/);
});

test('FR-TGS-006 AC-2 SEC-TGS-001 AC-3: taken back or no longer allowed during the download, nothing goes in and nothing is left', async (t) => {
  const h = await withFiles(t);
  let open = h.telegram.holdDownloads();
  await sendDocument(h, 'a.txt');
  await new Promise((resolve) => setTimeout(resolve, 2600));
  await h.settle();
  await h.press(h.last().id, '보내지 않기');
  assert.match(h.last().text, /보내지 않음/);
  open();
  await h.settle();
  assert.deepEqual([h.typed, h.saved('lead')], [[], {}]);
  for (const change of [{ receiveFiles: false }, { receiveFiles: true, allowed: ['git'] }]) {
    await h.chat.updateSettings({ receiveFiles: true, allowed: ['lead'] });
    open = h.telegram.holdDownloads();
    await sendDocument(h, 'b.txt');
    await h.chat.updateSettings(change);
    const told = () => h.texts().some((text) => text.startsWith('❌'));
    for (let round = 0; round < 100 && !told(); round += 1) await h.settle();
    assert.ok(told(), 'told before the download is over');
    h.telegram.messages.clear();
    open();
    await h.settle();
    assert.deepEqual([h.typed, h.saved('lead')], [[], {}]);
  }
});

test('FR-TGS-006 AC-1 FR-TGS-002 AC-7: a download cut off by the end of the server is done again after the start, once', async (t) => {
  const h = await withFiles(t);
  const open = h.telegram.holdDownloads();
  await sendDocument(h, 'a.txt');
  await h.restart(open);
  assert.deepEqual([h.typed.length, h.saved('lead')], [1, { 'a.txt': 'a.txt content' }]);
});

test('SEC-TGS-001 AC-8: the log of a received file holds the session, the count, the size and the result, never its name', async (t) => {
  const h = await withFiles(t);
  await sendDocument(h, 'NAME-SECRET.txt', { caption: 'CAPTION-SECRET' });
  h.telegram.fail('download', { ok: false, status: 404, error: 'Not Found' });
  await sendDocument(h, 'NAME-SECRET-2.txt');
  assert.ok(h.logs.some((line) => /lead.*1 file, 23 bytes, saved/.test(line)), h.logs.join('\n'));
  assert.ok(h.logs.some((line) => /lead.*not downloaded/.test(line)));
  assert.doesNotMatch(h.logs.join('\n'), /SECRET/);
});

test('IR-TGS-001 AC-7: turning receiving on tells once to send small print as a file, and turning it off is told', async (t) => {
  const h = await harness(t);
  const told = (words: RegExp) => h.texts().filter((text) => words.test(text)).length;
  const hint = /^이제 사진과 파일도 보낼 수 있습니다\. 작은 글자가 있는 화면은 「파일」로 보내면 또렷합니다\.$/;
  assert.equal(told(hint), 0);
  await h.chat.updateSettings({ receiveFiles: true });
  await h.chat.updateSettings({ receiveFiles: true });
  await h.restart();
  assert.equal(told(hint), 1);
  await h.chat.updateSettings({ receiveFiles: false });
  await h.settle();
  assert.equal(told(/^사진과 파일 받기를 껐습니다\.$/), 1);
  await h.chat.updateSettings({ enabled: false, receiveFiles: true });
  await h.settle();
  assert.equal(told(hint), 1, 'not while the whole is off');
  await h.chat.updateSettings({ enabled: true });
  await h.settle();
  assert.equal(told(hint), 2);
});

// ---- files from a session

const sending = async (t: TestContext, names: Record<string, string | Uint8Array> = {}, options: Options = {}) => {
  const h = await harness(t, options);
  await h.chat.updateSettings({ sendFiles: true });
  for (const [name, content] of Object.entries(names)) writeFileSync(path.join(h.folderOf('api'), name), content);
  const uploads = () => h.telegram.calls.filter(({ method }) => method === 'sendPhoto' || method === 'sendDocument');
  return { h, uploads };
};

test('IR-TGS-001 AC-6 SEC-TGS-001 AC-7: sending files starts off, has a switch of its own and applies at once', async (t) => {
  const h = await harness(t);
  writeFileSync(path.join(h.folderOf('api'), 'a.pdf'), 'pdf');
  await h.chat.updateSettings({ receiveFiles: true });
  assert.equal(h.chat.getState().sendFiles, false);
  const before = h.telegram.of('sendMessage').length;
  assert.deepEqual(await h.chat.report('api', { text: 'x', files: ['a.pdf'] }), { ok: false, code: 'TELEGRAM_FILES_OFF' });
  assert.equal(h.telegram.of('sendMessage').length, before);
  assert.equal((await h.chat.report('api', { text: 'only words' })).ok, true);
  await h.chat.updateSettings({ sendFiles: true, receiveFiles: false });
  assert.deepEqual([h.chat.getState().sendFiles, h.chat.getState().receiveFiles, h.stored().sendFiles], [true, false, true]);
  assert.equal((await h.chat.report('api', { text: 'x', files: ['a.pdf'] })).ok, true);
});

test('FR-TGS-007 AC-1 AC-2: the text goes first and rings; the files answer it without a sound, under the name the server knows', async (t) => {
  const { h, uploads } = await sending(t, { '성능 보고서.html': '<h1>x</h1>', 'r.pdf': 'pdf', 'graph.png': 'png' });
  assert.deepEqual(await h.chat.report('api', { text: '보고서입니다', files: ['성능 보고서.html', 'r.pdf', 'graph.png'] }),
    { ok: true, sent: true, shortened: false, replied: false, files: ['성능 보고서.html', 'r.pdf', 'graph.png'] });
  const text = h.telegram.of('sendMessage').at(-1)!;
  assert.equal(text.body.disable_notification, undefined);
  const textId = [...h.telegram.messages].find(([, words]) => words.includes('보고서입니다'))![0];
  assert.deepEqual(uploads().map(({ method, body }) => [method, body.file.name, body.file.type, body.file.bytes.toString()]), [
    ['sendDocument', '성능 보고서.html', 'text/html', '<h1>x</h1>'], ['sendDocument', 'r.pdf', 'application/pdf', 'pdf'], ['sendPhoto', 'graph.png', 'image/png', 'png'],
  ]);
  for (const { body } of uploads()) assert.deepEqual([body.caption, body.disable_notification, body.reply_parameters.message_id], ['결제 서비스 / API 리팩터링', true, textId]);
});

test('FR-TGS-007 AC-2: a reply to a file goes to its session and names the file, also after a restart', async (t) => {
  const { h } = await sending(t, { 'r.pdf': 'pdf' });
  await h.chat.report('api', { text: 'x', files: ['r.pdf'] });
  const sent = h.last().id;
  await h.restart();
  await h.say('2쪽 표를 크게', { replyTo: sent });
  assert.equal(h.typed[0].key, 'api');
  assert.match(h.typed[0].text, /\]\n사용자가 이 파일에 답장했습니다: r\.pdf\n2쪽 표를 크게\n/);
  await h.say('그냥 글');
  assert.doesNotMatch(h.typed[1].text, /답장했습니다/);
});

test('FR-TGS-007 AC-1: a picture Telegram does not take as a photo goes as a document; one that got no answer is not sent twice', async (t) => {
  const { h, uploads } = await sending(t, { 'wide.png': 'png', 'huge.jpg': new Uint8Array(10 * 1024 * 1024 + 1) });
  h.telegram.fail('sendPhoto', { ok: false, status: 400, error: 'Bad Request: PHOTO_INVALID_DIMENSIONS' });
  assert.equal((await h.chat.report('api', { text: 'x', files: ['wide.png', 'huge.jpg'] })).ok, true);
  assert.deepEqual(uploads().map(({ method, body }) => [method, body.file.name]), [['sendPhoto', 'wide.png'], ['sendDocument', 'wide.png'], ['sendDocument', 'huge.jpg']]);
  h.telegram.fail('sendPhoto', { ok: false, status: 0, error: 'timed out' });
  assert.equal((await h.chat.report('api', { text: 'x', files: ['wide.png'] })).ok, false);
  assert.equal(uploads().length, 4);
});

test('FR-TGS-007 AC-4: one refused file stops the text and all files, and is named', async (t) => {
  const { h, uploads } = await sending(t, { 'r.pdf': 'pdf', 'app.ts': 'code' });
  const before = h.telegram.of('sendMessage').length;
  assert.deepEqual(await h.chat.report('api', { text: 'x', files: ['r.pdf', 'app.ts'] }), { ok: false, code: 'TELEGRAM_FILE_REFUSED', file: 'app.ts', reason: 'TYPE' });
  assert.deepEqual([h.telegram.of('sendMessage').length, uploads()], [before, []]);
});

test('FR-TGS-007 AC-4: when a file fails on the way, what went and what did not is told', async (t) => {
  const { h, uploads } = await sending(t, { 'a.pdf': 'a', 'b.pdf': 'b', 'c.pdf': 'c' });
  const { upload } = h.telegram.api;
  h.telegram.api.upload = async (method, body, sent, options) => (sent.name === 'b.pdf' ? { ok: false, status: 400, error: 'Bad Request' } : upload(method, body, sent, options));
  assert.deepEqual(await h.chat.report('api', { text: 'x', files: ['a.pdf', 'b.pdf', 'c.pdf'] }), { ok: false, code: 'TELEGRAM_FILES_NOT_SENT', sent: ['a.pdf', 'c.pdf'], notSent: ['b.pdf'] });
  assert.equal(uploads().length, 2);
  h.telegram.fail('sendMessage', { ok: false, status: 400, error: 'Bad Request' });
  assert.equal((await h.chat.report('api', { text: 'x', files: ['a.pdf'] }) as { code: string }).code, 'TELEGRAM_SEND_FAILED');
  assert.equal(uploads().length, 2, 'no file without its text');
});

test('FR-TGS-007 AC-4 FR-TGS-005 AC-6: without a clear answer a file or a text may have arrived, and is told as unsure', async (t) => {
  const { h, uploads } = await sending(t, { 'a.pdf': 'a' });
  for (const [status, error] of [[0, 'terminated'], [200, 'HTTP 200'], [502, 'Bad Gateway']] as const) {
    h.telegram.fail('sendDocument', { ok: false, status, error });
    assert.deepEqual(await h.chat.report('api', { text: 'x', files: ['a.pdf'] }), { ok: false, code: 'TELEGRAM_FILES_NOT_SENT', sent: [], notSent: [], unsure: ['a.pdf'] }, String(status));
    h.telegram.fail('sendMessage', { ok: false, status, error });
    assert.deepEqual(await h.chat.report('api', { text: 'x' }), { ok: false, code: 'TELEGRAM_SEND_UNSURE' }, String(status));
  }
  assert.equal(uploads().length, 3);
});

test('FR-TGS-007 AC-4: when the time of a report is over it answers what went, what may have and what did not', async (t) => {
  const limit = new AbortController();
  const { h, uploads } = await sending(t, { 'a.pdf': 'a', 'b.pdf': 'b', 'c.pdf': 'c' }, { reportLimit: limit.signal });
  const { upload } = h.telegram.api;
  h.telegram.api.upload = async (method, body, sent, options) => {
    if (sent.name !== 'b.pdf') return upload(method, body, sent, options);
    setImmediate(() => limit.abort());
    return new Promise((resolve) => { options?.signal?.addEventListener('abort', () => resolve({ ok: false, status: 0, error: 'aborted' })); });
  };
  assert.deepEqual(await h.chat.report('api', { text: 'x', files: ['a.pdf', 'b.pdf', 'c.pdf'] }), { ok: false, code: 'TELEGRAM_FILES_NOT_SENT', sent: ['a.pdf'], notSent: ['c.pdf'], unsure: ['b.pdf'] });
  assert.equal(uploads().length, 1);
});

test('FR-TGS-007 AC-4: a wait Telegram asks for does not outlast the time of a report, and nothing goes out after it', async (t) => {
  const limit = new AbortController();
  const { h, uploads } = await sending(t, { 'a.pdf': 'a' }, { reportLimit: limit.signal });
  h.hooks.sleep = async (signal) => { setImmediate(() => limit.abort()); await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())); };
  h.telegram.fail('sendDocument', { ok: false, status: 429, error: 'Too Many Requests', retryAfterMs: 600_000 });
  assert.deepEqual(await h.chat.report('api', { text: 'x', files: ['a.pdf'] }), { ok: false, code: 'TELEGRAM_FILES_NOT_SENT', sent: [], notSent: ['a.pdf'] });
  assert.equal(uploads().length, 1);
  const said = h.telegram.of('sendMessage').length;
  assert.deepEqual(await h.chat.report('api', { text: 'too late' }), { ok: false, code: 'TELEGRAM_SEND_FAILED' });
  await h.settle();
  assert.equal(h.telegram.of('sendMessage').length, said);
});

test('FR-TGS-007 AC-5: texts and files together are at most ten a minute, and a refused call counts for nothing', async (t) => {
  const { h } = await sending(t, { 'a.pdf': 'a', 'x.zip': 'z' });
  const five = Array.from({ length: 5 }, () => 'a.pdf');
  assert.equal((await h.chat.report('api', { text: '1', files: ['x.zip'] })).ok, false);
  assert.equal((await h.chat.report('api', { text: '1', files: five })).ok, true);
  assert.deepEqual(await h.chat.report('api', { text: '2', files: five }), { ok: false, code: 'TELEGRAM_RATE_LIMITED' });
  assert.equal((await h.chat.report('api', { text: '2', files: five.slice(1, 4) })).ok, true);
  assert.equal((await h.chat.report('api', { text: '3' })).ok, false);
  await h.advance(MINUTE);
  assert.equal((await h.chat.report('api', { text: '3' })).ok, true);
});

test('SEC-TGS-001 AC-3 AC-8: a switch turned off stops the files still to go, and no name is logged', async (t) => {
  const { h, uploads } = await sending(t, { 'NAME-SECRET-1.pdf': 'BODY-SECRET', 'NAME-SECRET-2.pdf': 'b' });
  const { upload } = h.telegram.api;
  h.telegram.api.upload = async (...args) => { const sent = await upload(...args); await h.chat.updateSettings({ sendFiles: false }); return sent; };
  assert.deepEqual(await h.chat.report('api', { text: 'x', files: ['NAME-SECRET-1.pdf', 'NAME-SECRET-2.pdf'] }), { ok: false, code: 'TELEGRAM_FILES_NOT_SENT', sent: ['NAME-SECRET-1.pdf'], notSent: ['NAME-SECRET-2.pdf'] });
  assert.equal(uploads().length, 1);
  assert.ok(h.logs.some((line) => /api: 1 file, 11 bytes, sent/.test(line)), h.logs.join('\n'));
  assert.doesNotMatch(h.logs.join('\n'), /SECRET/);
});
