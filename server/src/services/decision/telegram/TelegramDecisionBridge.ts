// FR-DEC-023, FR-DEC-024, SEC-DEC-005, IR-DEC-009: keeps one Telegram message per decision request equal to the request
// and turns its buttons and the user's texts into calls of DecisionService. Two loops: one receives updates in order,
// one brings messages up to date, a changed request at a time.
import { createHash } from 'node:crypto';
import { DECISION_FROM_TELEGRAM, type DecisionAnswerInput } from '../decisionDatabase.js';
import { isFilledText, textOf } from '../decisionRequestText.js';
import type { DecisionExplanationView, DecisionRecord, DecisionService } from '../DecisionService.js';
import { decisionTerminalLang, frameLangOf } from '../decisionTerminalText.js';
import { isMessageLost, isRefusedText, isUnchanged, type TelegramBotApi, type TelegramResult, type TelegramUpload } from './telegramBotApi.js';
import {
  isDeliveryOver, renderShortestTelegramDecision, renderTelegramDecision, renderTelegramWaitingList, telegramAnsweredCount, telegramAnswerText, telegramDecisionKeyboard, telegramItemAnswered, telegramItems, telegramItemUntouched, type TelegramDecisionView, type TelegramItem,
} from './telegramDecisionMessage.js';
import { TelegramDecisionStore, type TelegramSentMessage } from './telegramDecisionStore.js';
import type { TelegramButtonAnswer, TelegramCallOptions, TelegramChatPort, TelegramConnection, TelegramHeard, TelegramLink, TelegramSideChat } from './telegramSideChat.js';
import { TELEGRAM_DECISION_TEXT, type TelegramDecisionText } from './telegramDecisionText.js';
import { messageOf } from './telegramStateFile.js';

// @req FR-DEC-024 AC-3
export const TELEGRAM_SEND_AFTER_MS = 5 * 60_000;
export const TELEGRAM_TICK_MS = 15_000;
const POLL_SECONDS = 50;
const RETRY_FIRST_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const EDIT_TRIES = 3;
const NOTICE_TRIES = 3;
const LIST_TRIES = 3;
/** A send whose answer is lost is sent again, so its answer is waited for longer. */
const SEND_TIMEOUT_MS = 60_000;
/** How many messages before the one sent again are looked at for the earlier copy. */
const COPIES_LOOKED_AT = 10;
/** A decision whose delivery failed is followed this long for a second try. */
const FOLLOW_FAILED_MS = 7 * 24 * 60 * 60_000;

export interface TelegramDecisionBridgeDeps {
  /** Undefined while decisions.db is off. */
  service: () => DecisionService | undefined;
  file: string;
  cipher: { encrypt(plain: string): string; decrypt(stored: string): string };
  /** Whether the user uses a BuilderGate screen now. */
  watching: () => boolean;
  createApi: (token: string) => TelegramBotApi;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: (message: string) => void;
  /** Null: the caller ticks. */
  tickMs?: number | null;
  /** FR-TGS-001: the other feature of the same bot; it hears what is not about decision requests. */
  sideChat?: TelegramSideChat;
}

export interface TelegramSettingsInput {
  enabled?: unknown;
  botToken?: unknown;
  clearBotToken?: unknown;
  chatId?: unknown;
  lang?: unknown;
}

export interface TelegramDecisionSettings {
  enabled: boolean;
  botTokenSet: boolean;
  botTokenHint: string;
  chatId: string;
  connection: TelegramConnection;
}

export class TelegramSettingsError extends Error {
  constructor(readonly field: 'botToken' | 'chatId') {
    super(`invalid ${field}`);
  }
}

interface Update {
  update_id: number;
  callback_query?: { id: string; from: { id: number }; message?: { message_id: number; chat: { id: number } }; data?: string };
  message?: TelegramHeard;
}

/** One connection to one bot and chat; the settings make a new one. */
interface Run {
  api: TelegramBotApi;
  chatId: string;
  abort: AbortController;
  receiving: Promise<void>;
}

interface Target { id: string; record: DecisionRecord; message: TelegramSentMessage; items: TelegramItem[]; text: TelegramDecisionText }

const BUTTON = /^(DR-\d+):(p(\d+)|[wqrsgv]):(\d+)(?::(\d+))?$/;
const LIST_COMMAND = /^\/pending(@\w+)?\s*$/i;

const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) { resolve(); return; }
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

export class TelegramDecisionBridge implements TelegramLink {
  private readonly store: TelegramDecisionStore;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly log: (message: string) => void;
  private run: Run | null = null;
  /** The album last answered, whose other files need no answer. */
  private album: string | null = null;
  private receiveError: string | null = null;
  private sendError: string | null = null;
  private sendFailure = '';
  private connected = false;
  private readonly waiting = new Set<string>();
  /** Requests picked from the list whose message is not in the chat; sent without waiting for their time. */
  private readonly picked = new Set<string>();
  private listUnchecked = false;
  private updating: Promise<void> | null = null;
  private handling: Promise<void> = Promise.resolve();
  private changingSettings: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: TelegramDecisionBridgeDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? abortableSleep;
    this.log = deps.log ?? ((message) => console.warn('[Telegram decisions]', message));
    this.store = new TelegramDecisionStore(deps.file, this.log);
  }

  async initialize(): Promise<void> {
    await this.store.load();
    this.start();
  }

  // @req IR-DEC-009 AC-1
  getState(): TelegramDecisionSettings {
    const { enabled, botToken, chatId } = this.store.state;
    const token = this.token();
    return {
      enabled,
      botTokenSet: botToken !== null,
      botTokenHint: token ? `●●●●${token.slice(-4)}` : '',
      chatId,
      connection: enabled ? this.connection() : { state: 'off', error: null },
    };
  }

  connection(): TelegramConnection {
    const error = this.receiveError ?? this.sendError;
    if (error !== null) return { state: 'error', error };
    return { state: !this.run ? 'off' : this.connected ? 'connected' : 'connecting', error: null };
  }

  receiving(): boolean {
    return this.run !== null && this.connected;
  }

  missing(): 'botToken' | 'chatId' | null {
    return !this.token() ? 'botToken' : this.store.state.chatId === '' ? 'chatId' : null;
  }

  // @req IR-TGS-001 AC-1 AC-4
  reconnect(): Promise<void> {
    return this.changeSettings(async () => {
      await this.disconnect();
      this.start();
    });
  }

  /** One change at a time, so two saves never leave two connections. */
  updateSettings(input: TelegramSettingsInput): Promise<void> {
    return this.changeSettings(() => this.applySettings(input));
  }

  private changeSettings(change: () => Promise<void>): Promise<void> {
    const turn = this.changingSettings.then(change);
    this.changingSettings = turn.catch(() => {});
    return turn;
  }

  // @req IR-DEC-009 AC-2
  // @req SEC-DEC-005 AC-3
  // @req FR-DEC-024 AC-4
  private async applySettings(input: TelegramSettingsInput): Promise<void> {
    const before = this.store.state;
    const typed = isFilledText(input.botToken) ? input.botToken.trim() : null;
    const chatId = input.chatId === undefined ? before.chatId : String(input.chatId).trim();
    if (chatId !== '' && !/^[1-9]\d{0,19}$/.test(chatId)) throw new TelegramSettingsError('chatId');
    const token = input.clearBotToken === true ? '' : typed ?? this.token();
    const enabled = input.enabled === undefined ? before.enabled : input.enabled === true;
    const used = enabled || this.sideChat() !== null;
    if (used && !token) throw new TelegramSettingsError('botToken');
    if (used && !chatId) throw new TelegramSettingsError('chatId');
    const sameBot = botIdOf(token) === botIdOf(this.token());
    const reconnect = enabled !== before.enabled || token !== this.token() || chatId !== before.chatId;
    if (reconnect) await this.disconnect();
    const { state } = this.store;
    const sameChat = sameBot && chatId === before.chatId;
    if (!sameChat) {
      this.leavePins();
      await this.deps.sideChat?.forgetChat();
    }
    this.store.state = {
      ...state,
      enabled,
      chatId,
      botToken: input.clearBotToken === true ? null : typed ? this.deps.cipher.encrypt(typed) : state.botToken,
      lang: frameLangOf(input.lang) ?? state.lang,
      since: enabled && (!before.enabled || !sameBot || chatId !== before.chatId) ? new Date(this.now()).toISOString() : state.since,
      offset: sameBot ? state.offset : 0,
      ...(sameChat ? {} : { messages: {}, prompt: null, unanswered: {}, newest: 0, list: null }),
    };
    try {
      await this.store.save();
    } finally {
      if (reconnect) this.start();
    }
  }

  // @req FR-DEC-028 AC-1
  /** Tried once and not waited for: the old bot or chat may be out of reach, and its messages are forgotten next. */
  private leavePins(): void {
    const { chatId, messages } = this.store.state;
    const pinned = Object.values(messages).filter((message) => message.pinned && message.messageId !== null);
    const token = pinned.length > 0 ? this.token() : '';
    if (!token) return;
    const api = this.deps.createApi(token);
    for (const { messageId } of pinned) void api.call('unpinChatMessage', { chat_id: chatId, message_id: messageId });
  }

  // @req IR-DEC-009 AC-3
  async testMessage(typed: { botToken?: unknown; chatId?: unknown; lang?: unknown }): Promise<{ ok: boolean; error?: string }> {
    const token = isFilledText(typed.botToken) ? typed.botToken.trim() : this.token();
    const chatId = isFilledText(typed.chatId) ? typed.chatId.trim() : this.store.state.chatId;
    if (!token) return { ok: false, error: 'bot token is empty' };
    if (!chatId) return { ok: false, error: 'chat id is empty' };
    const text = TELEGRAM_DECISION_TEXT[decisionTerminalLang(typed.lang, this.store.state.lang)].test;
    const sent = await this.deps.createApi(token).call('sendMessage', { chat_id: chatId, text });
    return sent.ok ? { ok: true } : { ok: false, error: sent.error };
  }

  /** The connection while decision requests are sent to it; it may be up for the other feature only. */
  private deciding(): Run | null {
    return this.store.state.enabled ? this.run : null;
  }

  private sideChat(): TelegramSideChat | null {
    return this.deps.sideChat?.enabled() ? this.deps.sideChat : null;
  }

  /** A request was registered or changed. Called inside DecisionService, so nothing is read before it returns. */
  changed(id: string): void {
    if (!this.deciding()) return;
    this.waiting.add(id);
    this.wake();
  }

  private wake(): void {
    this.updating ??= this.updateWaiting().finally(() => {
      this.updating = null;
      if (this.run && (this.waiting.size > 0 || this.listUnchecked)) this.wake();
    });
  }

  // @req FR-DEC-028 AC-6
  private checkList(): void {
    if (!this.deciding() || !this.store.state.list) return;
    this.listUnchecked = true;
    this.wake();
  }

  /** Looks for requests whose time has come, and again at messages that wait: a hold reason, a failed edit. */
  async tick(): Promise<void> {
    const listed = this.deciding() ? this.deps.service()?.list('pending') : undefined;
    if (!listed?.ok) return;
    const { messages } = this.store.state;
    for (const row of listed.decisions) if (!messages[row.id] && this.isDue(row)) this.changed(row.id);
    for (const [id, message] of Object.entries(messages)) if (!message.closed) this.changed(id);
    this.checkList();
  }

  async stop(): Promise<void> {
    await this.changingSettings;
    await this.disconnect();
  }

  /** Every update received so far is handled and every changed request brought up to date. */
  async settled(): Promise<void> {
    await this.handling;
    while (this.updating) await this.updating;
  }

  private start(): void {
    const { enabled, chatId } = this.store.state;
    this.receiveError = null;
    this.sendError = null;
    this.connected = false;
    if (!enabled && !this.sideChat()) return;
    const token = this.token();
    if (!token) {
      this.receiveError = 'the stored bot token cannot be read; type it again';
      return;
    }
    const run: Run = { api: this.deps.createApi(token), chatId, abort: new AbortController(), receiving: Promise.resolve() };
    this.run = run;
    this.sideChat()?.attach(this.port(run));
    run.receiving = this.receive(run);
    // @req FR-DEC-024 AC-6
    for (const id of Object.keys(this.store.state.messages)) this.changed(id);
    void this.tick();
    const every = this.deps.tickMs === undefined ? TELEGRAM_TICK_MS : this.deps.tickMs;
    if (every !== null) {
      this.timer = setInterval(() => { void this.tick(); }, every);
      this.timer.unref?.();
    }
  }

  private async disconnect(): Promise<void> {
    const { run } = this;
    this.run = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!run) return;
    run.abort.abort();
    this.waiting.clear();
    this.listUnchecked = false;
    await run.receiving;
    await this.deps.sideChat?.detach();
    await this.updating;
    await this.store.keep();
  }

  private port(run: Run): TelegramChatPort {
    const whileWanted = <T>({ signal, wanted }: TelegramCallOptions, call: () => Promise<TelegramResult<T>>): Promise<TelegramResult<T>> =>
      this.unhurried(run, async (): Promise<TelegramResult<T>> => {
        if (run.abort.signal.aborted) return { ok: false, status: 0, error: 'disconnected' };
        if (wanted?.() === false) return { ok: false, status: 0, error: 'not wanted any more' };
        return call();
      }, signal);
    const noted = <T>(result: TelegramResult<T>): TelegramResult<T> => {
      this.noteSending(result);
      const messageId = result.ok ? (result.result as { message_id?: unknown } | null)?.message_id : undefined;
      if (typeof messageId === 'number') this.sawMessage(messageId);
      return result;
    };
    return {
      call: async <T>(method: string, body: Record<string, unknown>, options: TelegramCallOptions = {}): Promise<TelegramResult<T>> =>
        noted(await whileWanted(options, () => run.api.call<T>(method, { chat_id: run.chatId, ...body }, { signal: options.signal, timeoutMs: SEND_TIMEOUT_MS }))),
      upload: async <T>(method: string, body: Record<string, unknown>, file: TelegramUpload, options: TelegramCallOptions = {}): Promise<TelegramResult<T>> =>
        noted(await whileWanted(options, () => run.api.upload<T>(method, { chat_id: run.chatId, ...body }, file, { signal: options.signal }))),
      download: (filePath, options = {}) => whileWanted(options, () => run.api.download(filePath, { signal: options.signal })),
    };
  }

  /** The settings screen shows why nothing can be sent; a refusal of one text says nothing about the next. */
  private noteSending(result: TelegramResult<unknown>): void {
    this.sendError = result.ok || result.status === 0 || isRefusedText(result) || isUnchanged(result.error) ? null : result.error;
  }

  private token(): string {
    const stored = this.store.state.botToken;
    if (!stored) return '';
    try {
      return this.deps.cipher.decrypt(stored);
    } catch {
      return '';
    }
  }

  // ---- receiving

  // @req FR-DEC-024 AC-6 AC-7
  // @req IR-DEC-009 AC-5
  private async receive(run: Run): Promise<void> {
    const { signal } = run.abort;
    let failures = 0;
    // Another program receives for the same bot: each takes turns ending the other's call, so only a call
    // that waited its whole time undisturbed shows that the other one is gone.
    let contested = false;
    let named = false;
    while (!signal.aborted) {
      // The first call returns at once, so the settings screen soon shows whether the bot answers.
      const timeout: number = this.connected || contested ? POLL_SECONDS : 0;
      const got = await run.api.call<Update[]>('getUpdates', { offset: this.store.state.offset, timeout, allowed_updates: ['message', 'callback_query'] },
        { signal, timeoutMs: (timeout + 15) * 1000 });
      if (signal.aborted) return;
      if (!got.ok) {
        if (this.receiveError !== got.error) this.log(`receiving failed: ${got.error}`);
        this.receiveError = got.error;
        this.connected = false;
        contested = got.status === 409;
        await this.sleep(got.retryAfterMs ?? Math.min(RETRY_FIRST_MS * 2 ** failures, RETRY_MAX_MS), signal);
        failures += 1;
        continue;
      }
      if (!contested || got.result.length === 0) {
        failures = 0;
        contested = false;
        this.receiveError = null;
        this.connected = true;
      }
      this.handling = this.handleAll(run, got.result);
      await this.handling;
      if (!named) named = await this.nameCommand(run);
    }
  }

  // @req FR-DEC-028 AC-4
  // @req FR-TGS-003 AC-7
  private async nameCommand(run: Run): Promise<boolean> {
    const commands = [...(this.sideChat()?.commands() ?? []), ...(this.deciding() ? [{ command: 'pending', description: this.texts().pendingCommand }] : [])];
    const named = await run.api.call('setMyCommands', { commands }, { signal: run.abort.signal });
    return named.ok || named.status === 400;
  }

  /** The texts that belong to no request, in the language of the screen that saved the settings. */
  private texts(): TelegramDecisionText {
    return TELEGRAM_DECISION_TEXT[decisionTerminalLang(null, this.store.state.lang)];
  }

  private async handleAll(run: Run, updates: readonly Update[]): Promise<void> {
    for (const update of updates) {
      if (run.abort.signal.aborted) return;
      // Stored before the update is handled: a press lost in a crash is better than one that toggles twice.
      this.store.state.offset = update.update_id + 1;
      await this.store.keep();
      try {
        if (update.callback_query) await this.press(run, update.callback_query);
        else if (update.message) await this.hear(run, update.message);
      } catch (error) {
        this.log(`an update could not be handled: ${messageOf(error)}`);
      }
    }
    if (updates.length > 0) await this.store.keep();
  }

  // @req SEC-DEC-005 AC-2 AC-4
  // @req FR-DEC-024 AC-10
  private async press(run: Run, query: NonNullable<Update['callback_query']>): Promise<void> {
    if (String(query.from.id) !== run.chatId || String(query.message?.chat.id) !== run.chatId) return;
    const messageId = query.message?.message_id;
    const { sideChat } = this.deps;
    if (sideChat?.isButton(query.data ?? '')) {
      await this.answerPress(run, query.id, messageId === undefined ? null : await sideChat.press(query.data ?? '', messageId));
      return;
    }
    const [, id, action, option, no, version = '1'] = (this.deciding() && BUTTON.exec(query.data ?? '')) || [];
    const picks = action === 'g';
    if (id && messageId !== undefined && !picks) this.adopt(id, messageId);
    const target = id && !picks ? this.target(id, messageId) : null;
    const texts = this.texts();
    let answer = warningOf(texts.unusable);
    if (picks) answer = warningOf(messageId !== undefined && await this.isList(run, messageId) ? await this.goTo(run, id) : texts.unusable);
    else if (target) answer = await this.act(run, target, action, Number(option), Number(no), Number(version));
    else if (id && messageId !== undefined && this.isCopy(id, messageId)) {
      await this.remove(run, messageId);
      answer = warningOf(texts.sentAgain);
    }
    await this.answerPress(run, query.id, answer);
  }

  private async answerPress(run: Run, id: string, answer: TelegramButtonAnswer | null): Promise<void> {
    await run.api.call('answerCallbackQuery', { callback_query_id: id, ...(answer ? { text: [...answer.text].slice(0, 200).join(''), ...(answer.alert ? { show_alert: true } : {}) } : {}) });
  }

  // @req FR-DEC-028 AC-6
  /** A number is only on a list; one that is not known is a copy whose send got no answer, and only the newest stays. */
  private async isList(run: Run, messageId: number): Promise<boolean> {
    const { list } = this.store.state;
    if (messageId === list?.messageId) return true;
    if (this.ownMessages().has(messageId)) return false;
    if (list && messageId < list.messageId) {
      await this.remove(run, messageId);
      return true;
    }
    this.store.state.list = { messageId, shown: '' };
    if (list) await this.remove(run, list.messageId);
    this.checkList();
    return true;
  }

  /** A message whose send got no answer, now known by its button, becomes the one of its request. */
  private adopt(id: string, messageId: number): void {
    const { messages, unanswered } = this.store.state;
    if (messages[id] || unanswered[id] === undefined || messageId <= unanswered[id] || this.ownMessages().has(messageId)) return;
    const got = this.deps.service()?.get(id);
    if (!got?.ok || got.decision.status !== 'pending') return;
    const message = this.newMessage(got.decision, messageId);
    this.noteExplanations(message, this.explanationsOf(id));
    messages[id] = message;
    delete unanswered[id];
  }

  private isCopy(id: string, messageId: number): boolean {
    const kept = this.store.state.messages[id];
    return Boolean(kept?.messageId) && !kept.closed && !this.ownMessages().has(messageId);
  }

  /** Every message known to be in use. */
  private ownMessages(): Set<number> {
    const { messages, prompt, list } = this.store.state;
    const own = Object.values(messages).flatMap(({ messageId, notices }) => [...(messageId === null ? [] : [messageId]), ...notices]);
    return new Set([...own, ...(prompt ? [prompt.messageId] : []), ...(list ? [list.messageId] : [])]);
  }

  private newMessage(record: DecisionRecord, messageId: number | null): TelegramSentMessage {
    return {
      messageId, docHash: record.docHash, createdAt: record.createdAt, requestVersion: record.requestVersion, sentAt: new Date(this.now()).toISOString(), shown: '', touched: false, closed: false, lost: false,
      answeredRevision: null, explained: {}, explainedThrough: null, freshest: null, asked: [], notices: [],
    };
  }

  private sawMessage(messageId: number): void {
    this.store.state.newest = Math.max(this.store.state.newest, messageId);
  }

  /** The pending request a button belongs to, or null when the message is not the one of that request. */
  private target(id: string, messageId: number | undefined): Target | null {
    const message = this.store.state.messages[id];
    const got = message && message.messageId === messageId ? this.deps.service()?.get(id) : undefined;
    if (!got?.ok || got.decision.status !== 'pending' || !isSameRequest(message, got.decision)) return null;
    return { id, record: got.decision, message, items: telegramItems(got.decision.request), text: this.textFor(got.decision) };
  }

  /** What one button does, and what is told about it. */
  private async act(run: Run, target: Target, action: string, option: number, no: number, version: number): Promise<TelegramButtonAnswer | null> {
    const { id, record, message, items, text } = target;
    // @req FR-DEC-024 AC-12 AC-13: the numbers of a button belong to its version, which a phone may show after the edit.
    if (message.requestVersion !== record.requestVersion || version !== record.requestVersion) {
      this.changed(id);
      return warningOf(text.revised);
    }
    if (!items[no - 1] && action !== 'r' && action !== 's') return warningOf(text.unusable);
    message.touched = true;
    const seen = message.explainedThrough;
    if (seen !== null) this.deps.service()?.markExplanationsRead(id, seen);
    this.changed(id);
    // The draft was read just now, so it is written before anything is waited for.
    const notices = message.notices.splice(0);
    const answer = warningOf(await this.perform(run, target, action, option, no)) ?? this.confirmation(target, action, no);
    for (const notice of notices) await this.remove(run, notice);
    return answer;
  }

  // @req FR-DEC-023 AC-10
  private confirmation({ id, items, text }: Target, action: string, no: number): TelegramButtonAnswer | null {
    const got = this.deps.service()?.get(id);
    if (!got?.ok || got.decision.status !== 'pending' || !['p', 'v', 'r'].includes(action[0])) return null;
    const { draft } = got.decision;
    const answered = telegramAnsweredCount(items, draft);
    if (action === 'r') return { text: text.answeredItems(answered, items.length), alert: false };
    const answer = telegramAnswerText(items[no - 1], draft.find(({ itemNo }) => itemNo === no), text).replace(/\s+/g, ' ');
    return { text: text.chosen(no, [...answer].length > TOLD_ANSWER_CHARS ? `${[...answer].slice(0, TOLD_ANSWER_CHARS).join('')}…` : answer, answered, items.length), alert: false };
  }

  private perform(run: Run, target: Target, action: string, option: number, no: number): string | null | Promise<string | null> {
    const item = target.items[no - 1];
    if (action === 'r') return this.fillRecommended(target);
    if (action === 's') return this.submit(target);
    if (action === 'q') return this.promptQuestion(run, target, item, no);
    if (action === 'w') return this.promptAnswer(run, target, item, no);
    if (action === 'v') return null;
    return this.choose(target, item, no, option);
  }

  private draftOf({ record }: Target, no: number) {
    return record.draft.find((answer) => answer.itemNo === no);
  }

  // @req FR-DEC-023 AC-1
  private choose(target: Target, item: TelegramItem, no: number, index: number): string | null {
    const option = item.options[index];
    if (!option) return target.text.unusable;
    const draft = this.draftOf(target, no);
    if (item.type !== 'multiple') return this.saveAnswers(target, [{ itemNo: no, selectedOptionKeys: [option.key] }]);
    const chosen = new Set(draft?.selectedOptionKeys ?? []);
    if (!chosen.delete(option.key)) {
      if (item.max !== null && chosen.size >= item.max) return target.text.tooMany(item.max);
      chosen.add(option.key);
    }
    const keys = item.options.map(({ key }) => key).filter((key) => chosen.has(key));
    return this.saveAnswers(target, [{ itemNo: no, selectedOptionKeys: keys, otherText: draft?.otherText }]);
  }

  // @req FR-DEC-023 AC-6
  private fillRecommended(target: Target): string | null {
    const answers = target.items.flatMap((item, index): DecisionAnswerInput[] => {
      const recommended = item.options.filter((option) => option.recommended).map((option) => option.key);
      if (recommended.length === 0 || !telegramItemUntouched(this.draftOf(target, index + 1))) return [];
      const limit = item.type === 'multiple' ? item.max ?? recommended.length : 1;
      return [{ itemNo: index + 1, selectedOptionKeys: recommended.slice(0, limit), via: 'recommended-fill' }];
    });
    return answers.length > 0 ? this.saveAnswers(target, answers) : null;
  }

  /** Into the draft of the decision window; the note typed there stays. */
  private saveAnswers(target: Target, answers: readonly DecisionAnswerInput[]): string | null {
    const saved = this.deps.service()?.saveDraft(target.id, {
      answers: answers.map((answer) => ({ via: 'user' as const, ...answer, itemKey: target.items[answer.itemNo - 1].key, note: this.draftOf(target, answer.itemNo)?.note })),
      uiLang: this.store.state.lang,
    });
    return saved?.ok ? null : this.refusal(target.text, saved?.code);
  }

  // @req FR-DEC-005 AC-2
  // @req FR-DEC-023 AC-7 AC-8
  // @req FR-DEC-024 AC-11
  private submit(target: Target): string | null {
    const missing = target.items.flatMap((item, index) => (telegramItemAnswered(item, this.draftOf(target, index + 1)) ? [] : [index + 1]));
    if (missing.length > 0) return target.text.missing(missing);
    const submitted = this.deps.service()?.submit(target.id, { requestVersion: target.message.requestVersion, pressEnter: true, uiLang: this.store.state.lang }, DECISION_FROM_TELEGRAM);
    if (!submitted?.ok) return this.refusal(target.text, submitted?.code);
    target.message.answeredRevision = submitted.decision.revision;
    return null;
  }

  private refusal(text: TelegramDecisionText, code: string | undefined): string {
    return text.refused[code ?? ''] ?? text.refusedOther;
  }

  // @req FR-DEC-023 AC-3 AC-5
  private async promptQuestion(run: Run, target: Target, item: TelegramItem, no: number): Promise<string | null> {
    if (this.explanationsOf(target.id).some((question) => question.itemNo === no && question.state === 'asked')) return target.text.questionWaiting;
    return this.prompt(run, target, no, 'question', target.text.promptQuestion(target.id, no, item.title), target.text.promptQuestionHint);
  }

  // @req FR-DEC-023 AC-2
  private async promptAnswer(run: Run, target: Target, item: TelegramItem, no: number): Promise<string | null> {
    if (item.type !== 'text' && !item.allowOther) return target.text.unusable;
    return this.prompt(run, target, no, 'answer', target.text.promptAnswer(target.id, no, item.title), target.text.promptAnswerHint);
  }

  private async prompt(run: Run, target: Target, itemNo: number, kind: 'question' | 'answer', words: string, hint: string): Promise<string | null> {
    await this.dropPrompt(run);
    const sent = await this.unhurried(run, () => run.api.call<{ message_id: number }>('sendMessage', {
      chat_id: run.chatId, text: words, reply_markup: { force_reply: true, input_field_placeholder: hint },
    }));
    if (!sent.ok) return target.text.refusedOther;
    this.sawMessage(sent.result.message_id);
    this.store.state.prompt = { id: target.id, itemNo, kind, messageId: sent.result.message_id };
    return null;
  }

  // @req SEC-DEC-005 AC-2
  // @req FR-DEC-023 AC-2 AC-3 AC-9
  private async hear(run: Run, heard: NonNullable<Update['message']>): Promise<void> {
    if (String(heard.chat.id) === run.chatId) this.sawMessage(heard.message_id);
    // @req FR-DEC-028 AC-2
    const pinned = heard.pinned_message?.message_id;
    if (pinned !== undefined) {
      const ours = String(heard.chat.id) === run.chatId && Object.values(this.store.state.messages).some(({ messageId }) => messageId === pinned);
      if (ours) await this.remove(run, heard.message_id);
      return;
    }
    if (String(heard.from?.id) !== run.chatId || String(heard.chat.id) !== run.chatId) return;
    const words = isFilledText(heard.text) ? heard.text : null;
    // @req FR-DEC-028 AC-7
    if (words !== null && this.deciding() && LIST_COMMAND.test(words)) {
      if (await this.showList(run)) await this.remove(run, heard.message_id);
      return;
    }
    const prompt = this.deciding() ? this.store.state.prompt : null;
    const repliedTo = heard.reply_to_message?.message_id;
    // @req FR-TGS-006 AC-5
    if (prompt && words === null && repliedTo === prompt.messageId) {
      const answered = heard.media_group_id !== undefined && heard.media_group_id === this.album;
      this.album = heard.media_group_id ?? null;
      const about = this.store.state.messages[prompt.id];
      if (!answered && about) await this.notify(run, about, this.texts().wordsOnly);
      return;
    }
    // @req FR-TGS-001 AC-3
    const sideChat = this.sideChat();
    if (sideChat && (words === null || !prompt || repliedTo !== prompt.messageId)) {
      await sideChat.hear(heard, prompt?.id ?? null);
      return;
    }
    if (!prompt || words === null || (repliedTo !== undefined && repliedTo !== prompt.messageId)) return;
    const message = this.store.state.messages[prompt.id];
    const target = message?.messageId ? this.target(prompt.id, message.messageId) : null;
    const refused = !target ? this.refusal(this.texts(), 'DECISION_STATE_CONFLICT')
      : prompt.kind === 'question' ? this.askQuestion(target, prompt.itemNo, words) : this.writeAnswer(target, prompt.itemNo, words);
    await this.dropPrompt(run);
    // Words that were not taken stay in the chat, so they can be copied and shortened.
    if (!refused) await this.remove(run, heard.message_id);
    else if (message) await this.notify(run, message, refused);
    this.changed(prompt.id);
  }

  private askQuestion(target: Target, itemNo: number, question: string): string | null {
    const asked = this.deps.service()?.ask(target.id, itemNo, { question, uiLang: this.store.state.lang }, DECISION_FROM_TELEGRAM);
    if (!asked?.ok) return this.refusal(target.text, asked?.code);
    target.message.asked.push(asked.questionId);
    return null;
  }

  private writeAnswer(target: Target, itemNo: number, words: string): string | null {
    const item = target.items[itemNo - 1];
    const kept = item.type === 'multiple' ? this.draftOf(target, itemNo)?.selectedOptionKeys ?? [] : [];
    return this.saveAnswers(target, [{ itemNo, selectedOptionKeys: kept, ...(item.type === 'text' ? { text: words } : { otherText: words }) }]);
  }

  /** A short message under the one of the request, gone at its next button. */
  private async notify(run: Run, message: TelegramSentMessage, words: string): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      const sent = await this.unhurried(run, () => run.api.call<{ message_id: number }>('sendMessage', {
        chat_id: run.chatId, text: words, reply_parameters: { message_id: message.messageId, allow_sending_without_reply: true },
      }));
      if (sent.ok) {
        this.sawMessage(sent.result.message_id);
        message.notices.push(sent.result.message_id);
      }
      else if (sent.status === 0 && attempt < NOTICE_TRIES && !run.abort.signal.aborted) {
        await this.sleep(RETRY_FIRST_MS, run.abort.signal);
        continue;
      } else this.log(`a notice could not be sent: ${sent.error}`);
      return;
    }
  }

  // @req FR-DEC-024 AC-7
  /** The call, made again after the time Telegram asks to wait. */
  private async unhurried<T>(run: Run, call: () => Promise<TelegramResult<T>>, given?: AbortSignal): Promise<TelegramResult<T>> {
    const signal = given ? AbortSignal.any([run.abort.signal, given]) : run.abort.signal;
    for (;;) {
      const result = await call();
      if (result.ok || result.retryAfterMs === undefined || signal.aborted) return result;
      await this.sleep(result.retryAfterMs, signal);
    }
  }

  // ---- the list of waiting requests

  // @req FR-DEC-028 AC-4
  private waitingList(): string | null {
    const listed = this.deps.service()?.list('pending');
    return listed?.ok ? renderTelegramWaitingList(listed.decisions, this.texts()) : null;
  }

  // @req FR-DEC-028 AC-4 AC-6
  private async showList(run: Run): Promise<boolean> {
    for (let attempt = 1; ; attempt += 1) {
      const markdown = this.waitingList();
      if (markdown === null) return false;
      const sent = await this.unhurried(run, () => run.api.call<{ message_id: number }>('sendRichMessage', { chat_id: run.chatId, rich_message: { markdown, skip_entity_detection: true } }));
      if (sent.ok) {
        const old = this.store.state.list;
        this.sawMessage(sent.result.message_id);
        this.store.state.list = { messageId: sent.result.message_id, shown: hashOf(markdown) };
        this.checkList();
        if (old) await this.remove(run, old.messageId);
        return true;
      }
      if (attempt >= LIST_TRIES || (sent.status > 0 && sent.status < 500) || run.abort.signal.aborted) {
        this.log(`the list could not be sent: ${sent.error}`);
        return false;
      }
      await this.sleep(RETRY_FIRST_MS, run.abort.signal);
    }
  }

  // @req FR-DEC-028 AC-6
  private async refreshList(run: Run): Promise<void> {
    const { list } = this.store.state;
    const markdown = list && this.waitingList();
    if (!list || !markdown || hashOf(markdown) === list.shown) return;
    const edited = await this.unhurried(run, () => run.api.call('editMessageText', { chat_id: run.chatId, message_id: list.messageId, rich_message: { markdown, skip_entity_detection: true } }));
    if (edited.ok || isUnchanged(edited.error)) list.shown = hashOf(markdown);
    else if (edited.status === 400 && this.store.state.list === list) this.store.state.list = null;
    await this.store.keep();
  }

  // @req FR-DEC-028 AC-5
  /** A private chat has no link to a message, so a reply to it is what the user taps. */
  private async goTo(run: Run, id: string): Promise<string | null> {
    const { messages } = this.store.state;
    const message = messages[id];
    const got = this.deps.service()?.get(id);
    if (!got?.ok || got.decision.status !== 'pending') return this.texts().unusable;
    if (message?.messageId && !message.lost) {
      await this.dropNotices(run, message);
      const sent = await this.unhurried(run, () => run.api.call<{ message_id: number }>('sendMessage', {
        chat_id: run.chatId, text: this.texts().requestHere(id), reply_parameters: { message_id: message.messageId },
      }));
      if (sent.ok) {
        this.sawMessage(sent.result.message_id);
        message.notices.push(sent.result.message_id);
        return null;
      }
      if (!/message to be replied not found/i.test(sent.error)) return this.texts().refusedOther;
    }
    delete messages[id];
    this.picked.add(id);
    this.changed(id);
    return null;
  }

  private async dropNotices(run: Run, message: TelegramSentMessage): Promise<void> {
    for (const notice of message.notices.splice(0)) await this.remove(run, notice);
  }

  private async dropPrompt(run: Run): Promise<void> {
    const { prompt } = this.store.state;
    this.store.state.prompt = null;
    if (prompt) await this.remove(run, prompt.messageId);
  }

  private async remove(run: Run, messageId: number): Promise<void> {
    await run.api.call('deleteMessage', { chat_id: run.chatId, message_id: messageId });
  }

  // ---- bringing messages up to date

  private async updateWaiting(): Promise<void> {
    await Promise.resolve();
    for (let run = this.run; run && (this.waiting.size > 0 || this.listUnchecked); run = this.run) {
      this.listUnchecked = false;
      const [id] = this.waiting;
      this.waiting.delete(id);
      try {
        if (id !== undefined) await this.update(run, id);
      } catch (error) {
        this.log(`${id} could not be brought up to date: ${messageOf(error)}`);
      }
      await this.refreshList(run);
    }
  }

  // @req FR-DEC-024 AC-5 AC-8
  private async update(run: Run, id: string): Promise<void> {
    const { messages } = this.store.state;
    const viewed = this.deps.service()?.deliveryView(id);
    if (viewed?.ok === false && viewed.code === 'DECISION_NOT_FOUND') delete messages[id];
    if (!viewed?.ok) return;
    const { decision: record, delivery } = viewed;
    if (messages[id] && !isSameRequest(messages[id], record)) delete messages[id];
    const message = messages[id];
    if (!message) {
      if (record.status !== 'pending') delete this.store.state.unanswered[id];
      if (this.isDue(record)) await this.send(run, id, record, delivery);
      return;
    }
    if (message.messageId === null || message.lost) return;
    await this.syncPin(run, message, record.status === 'pending');
    const explanations = this.explanationsOf(id);
    const arrived = explanations.filter((explanation) => explanation.answers.length > (message.explained[explanation.id] ?? 0));
    if (arrived.length > 0) message.freshest = arrived[arrived.length - 1].id;
    if (record.status !== 'pending') await this.dropLeftovers(run, id, message);
    const view = this.view(id, record, delivery, explanations, message);
    if (!await this.edit(run, message, view)) return;
    message.docHash = record.docHash;
    message.requestVersion = record.requestVersion;
    message.createdAt = record.createdAt;
    this.noteExplanations(message, explanations);
    message.closed = message.lost || (record.status !== 'pending' && !message.pinned
      && (record.status !== 'decided' || isDeliveryOver(delivery) || this.now() - Date.parse(message.sentAt) > FOLLOW_FAILED_MS));
    if (record.status === 'pending' && !message.lost) await this.announce(run, id, record, message, arrived);
    await this.store.keep();
  }

  // @req FR-DEC-028 AC-1 AC-3
  private async syncPin(run: Run, message: TelegramSentMessage, waits: boolean): Promise<void> {
    if (waits ? message.pinned === true : !message.pinned) return;
    if (waits) {
      // Stored first, so a pin whose answer is lost is undone too.
      message.pinned = 'asked';
      await this.store.keep();
    }
    const done = await this.unhurried(run, () => run.api.call(waits ? 'pinChatMessage' : 'unpinChatMessage', { chat_id: run.chatId, message_id: message.messageId }));
    if (done.ok || done.status === 400) message.pinned = waits;
    if (!done.ok && done.status === 400) this.log(`message ${message.messageId} could not be ${waits ? 'pinned' : 'unpinned'}: ${done.error}`);
  }

  // @req FR-DEC-024 AC-2 AC-3 AC-4
  // @req FR-DEC-028 AC-5
  private isDue(record: Pick<DecisionRecord, 'id' | 'status' | 'createdAt'>): boolean {
    const { since } = this.store.state;
    if (record.status === 'pending' && this.picked.has(record.id)) return true;
    if (record.status !== 'pending' || since === null || record.createdAt < since) return false;
    return !this.deps.watching() || this.now() - Date.parse(record.createdAt) >= TELEGRAM_SEND_AFTER_MS;
  }

  // @req FR-DEC-024 AC-9 AC-10
  private async send(run: Run, id: string, record: DecisionRecord, delivery: { state: string; reasons: readonly string[]; failure: string | null }): Promise<void> {
    const explanations = this.explanationsOf(id);
    const message = this.newMessage(record, null);
    const { messages, unanswered } = this.store.state;
    const lostAfter: number | undefined = unanswered[id];
    if (lostAfter === undefined) {
      // Stored first, so a message sent just before a crash is looked for too.
      unanswered[id] = this.store.state.newest;
      await this.store.keep();
    }
    const view = this.view(id, record, delivery, explanations, message);
    const sent = await this.show<{ message_id: number }>(run, 'sendRichMessage', {}, view);
    if (sent.ok) this.sawMessage(sent.result.message_id);
    else if (sent.status > 0 && sent.status < 500 && lostAfter === undefined) delete unanswered[id];
    // A button pressed meanwhile showed that an earlier send had arrived.
    const adopted = messages[id];
    if (adopted) {
      if (sent.ok && sent.result.message_id !== adopted.messageId) await this.remove(run, sent.result.message_id);
      this.changed(id);
      return;
    }
    if (!sent.ok) {
      // Tried again at every tick, so the same failure is told once.
      const failure = `${id} could not be sent: ${sent.error}`;
      if (failure !== this.sendFailure) this.log(failure);
      this.sendFailure = failure;
      if (!isRefusedText(sent)) return;
    }
    message.messageId = sent.ok ? sent.result.message_id : null;
    message.closed = !sent.ok;
    message.shown = shownOf(view);
    this.noteExplanations(message, explanations);
    messages[id] = message;
    delete unanswered[id];
    this.picked.delete(id);
    await this.store.keep();
    if (sent.ok && lostAfter !== undefined) await this.removeCopies(run, id, sent.result.message_id, lostAfter);
    // What changed while it was being sent.
    this.changed(id);
  }

  // @req FR-DEC-024 AC-9
  /**
   * Message numbers of a private chat count up, so an earlier copy lies between the last message known before it and the
   * one sent again. Forwarding is the only way to read a message, and it changes nothing in the original.
   */
  private async removeCopies(run: Run, id: string, kept: number, after: number): Promise<void> {
    const names = new RegExp(`${id}(?!\\d)`);
    for (let messageId = kept - 1; messageId > Math.max(after, kept - 1 - COPIES_LOOKED_AT); messageId -= 1) {
      if (this.ownMessages().has(messageId)) continue;
      const forwarded = await this.unhurried(run, () => run.api.call<{ message_id: number; rich_message?: unknown }>('forwardMessage', {
        chat_id: run.chatId, from_chat_id: run.chatId, message_id: messageId, disable_notification: true,
      }));
      if (!forwarded.ok) continue;
      this.sawMessage(forwarded.result.message_id);
      await this.remove(run, forwarded.result.message_id);
      if (names.test(JSON.stringify(forwarded.result.rich_message ?? null))) await this.remove(run, messageId);
    }
  }

  /** False when the edit must be tried again. */
  private async edit(run: Run, message: TelegramSentMessage, view: TelegramDecisionView): Promise<boolean> {
    const shown = shownOf(view);
    if (shown === message.shown) return true;
    for (let attempt = 1; ; attempt += 1) {
      const edited = await this.show(run, 'editMessageText', { message_id: message.messageId }, view);
      if (!edited.ok && !isUnchanged(edited.error)) {
        this.log(`${view.id} could not be updated: ${edited.error}`);
        if (isMessageLost(edited.error)) message.lost = true;
        else if (!isRefusedText(edited)) {
          if (attempt >= EDIT_TRIES || run.abort.signal.aborted) return false;
          await this.sleep(RETRY_FIRST_MS, run.abort.signal);
          continue;
        }
      }
      message.shown = shown;
      return true;
    }
  }

  // @req FR-DEC-022 AC-4 AC-9
  // @req FR-DEC-024 AC-7
  /** The message as it is, and once more in its shortest form when Telegram refuses the text; waits when asked to. */
  private async show<T>(run: Run, method: string, body: Record<string, unknown>, view: TelegramDecisionView): Promise<TelegramResult<T>> {
    const call = (markdown: string) => this.unhurried(run, () => run.api.call<T>(
      method, { chat_id: run.chatId, ...body, rich_message: { markdown, skip_entity_detection: true }, reply_markup: telegramDecisionKeyboard(view) }, { timeoutMs: SEND_TIMEOUT_MS },
    ));
    const first = await call(renderTelegramDecision(view));
    const result = isRefusedText(first) ? await call(renderShortestTelegramDecision(view)) : first;
    this.noteSending(result);
    return result;
  }

  private view(id: string, record: DecisionRecord, delivery: NonNullable<TelegramDecisionView['delivery']>,
    explanations: readonly DecisionExplanationView[], message: TelegramSentMessage): TelegramDecisionView {
    const { status } = record;
    return {
      id, status, request: record.request, workspaceName: record.workspaceName, requesterAlias: record.requesterAlias,
      lang: this.langOf(record),
      answers: status === 'decided' ? record.answers : record.draft,
      explanations: explanations.map((explanation) => ({ ...explanation, answers: explanation.answers.map((answer) => answer.body) })),
      touched: message.touched, freshest: message.freshest, 
      answeredIn: status !== 'decided' ? null : message.answeredRevision === record.revision ? 'telegram' : 'web',
      delivery: status === 'decided' ? { state: delivery.state, reasons: delivery.reasons, failure: delivery.failure, enterNotPressed: delivery.enterNotPressed } : null,
      replacedBy: record.replacedBy, version: record.requestVersion,
    };
  }

  private noteExplanations(message: TelegramSentMessage, explanations: readonly DecisionExplanationView[]): void {
    message.explained = Object.fromEntries(explanations.map((explanation) => [explanation.id, explanation.answers.length]));
    const times = explanations.flatMap((explanation) => explanation.answers.map((answer) => answer.answeredAt)).sort();
    message.explainedThrough = times.at(-1) ?? null;
  }

  // @req FR-DEC-023 AC-4
  /** A question asked at the PC is not announced on the phone while the user is still at the PC. */
  private async announce(run: Run, id: string, record: DecisionRecord, message: TelegramSentMessage, arrived: readonly DecisionExplanationView[]): Promise<void> {
    const items = telegramItems(record.request);
    for (const { id: questionId, itemNo } of arrived) {
      if (this.deps.watching() && !message.asked.includes(questionId)) continue;
      await this.notify(run, message, this.textFor(record).explanationArrived(id, itemNo, items[itemNo - 1]?.title ?? ''));
    }
  }

  private async dropLeftovers(run: Run, id: string, message: TelegramSentMessage): Promise<void> {
    await this.dropNotices(run, message);
    if (this.store.state.prompt?.id === id) await this.dropPrompt(run);
  }

  private explanationsOf(id: string): DecisionExplanationView[] {
    const read = this.deps.service()?.explanationViews(id);
    return read?.ok ? read.explanations : [];
  }

  // @req FR-DEC-022 AC-6
  private langOf(record: DecisionRecord) {
    return decisionTerminalLang(textOf((record.request as { lang?: unknown } | null)?.lang), this.store.state.lang);
  }

  private textFor(record: DecisionRecord): TelegramDecisionText {
    return TELEGRAM_DECISION_TEXT[this.langOf(record)];
  }
}

// @req FR-DEC-024 AC-8 AC-11
/** Its agent may revise the body of a request; another body without a later version is another request under the same id. */
const isSameRequest = (message: TelegramSentMessage, record: DecisionRecord): boolean =>
  message.docHash === record.docHash || (message.messageId !== null && message.createdAt === record.createdAt && record.requestVersion > message.requestVersion);

const botIdOf = (token: string): string => token.split(':')[0];
const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
const shownOf = (view: TelegramDecisionView): string => hashOf(renderTelegramDecision(view) + JSON.stringify(telegramDecisionKeyboard(view)));

const warningOf = (text: string | null): TelegramButtonAnswer | null => (text === null ? null : { text, alert: true });
/** Leaves room for the count in the 200 characters Telegram shows. */
const TOLD_ANSWER_CHARS = 120;
