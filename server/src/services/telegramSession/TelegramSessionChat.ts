// FR-TGS-001..003, FR-TGS-005, IR-TGS-001, SEC-TGS-001: the user writes to a session from Telegram, and the session
// reports back. The bridge of the bot hands over what it hears; a text is typed by the rules of decision delivery, in the
// one queue of its session. Everything said to Telegram goes through one outbox, in order.
import type { WorkspaceState } from '../../types/workspace.types.js';
import {
  CHOICE_SHOWN_CODE, failureOf, NOT_READY_CODE, typingHoldReasons, type DecisionDeliveryQueue, type DecisionTerminal, type DecisionTerminalSignals, type TrustedPaste,
} from '../decision/decisionDelivery.js';
import { isFilledText } from '../decision/decisionRequestText.js';
import { decisionTerminalLang, frameLangOf } from '../decision/decisionTerminalText.js';
import { TelegramSettingsError } from '../decision/telegram/TelegramDecisionBridge.js';
import { isMessageLost, isUnchanged, type TelegramResult } from '../decision/telegram/telegramBotApi.js';
import type { TelegramButtonAnswer, TelegramChatPort, TelegramCommand, TelegramConnection, TelegramHeard, TelegramLink, TelegramSideChat } from '../decision/telegram/telegramSideChat.js';
import { messageOf } from '../decision/telegram/telegramStateFile.js';
import type { MainConversationGate, SessionExclusive } from '../mainConversationDelivery.js';
import {
  BUTTON_PREFIX, canMove, canRetry, failureReason, fileCaption, filesAreOff, inputKeyboard, otherSessions, receivedOnly, refOf, renderNotice, renderNotTaken, renderReceiver, renderReport, renderSessionList, renderSessionText, sessionLabel,
  stateAndRole, typedText, whyNotLead,
  type ChatSession, type PlainMessage, type TextReceiver,
} from './telegramSessionMessage.js';
import { heardFile, photoEnding, RECEIVED_FILE_MAX, type FileRefusal, type SavedFile, type SentFile, type SentFileRefusal, type SessionFile, type TelegramSessionFiles } from './telegramSessionFiles.js';
import { TelegramSessionStore, type SessionText } from './telegramSessionStore.js';
import { TELEGRAM_SESSION_TEXT, type ChatSessionState, type SessionTextFailure, type SessionTextHold, type TelegramSessionTexts } from './telegramSessionText.js';

const TICK_MS = 2_000;
/** A text received later than this after it was sent is asked about first. */
const STALE_AFTER_MS = 10 * 60_000;
/** The clock of Telegram may be behind the one here; a text sent right after the switch is not lost for that. */
const CLOCK_DIFFERENCE_MS = 30_000;
/** The files of an album come one by one, and nothing says which is the last. */
const ALBUM_QUIET_MS = 1_500;
// @req FR-TGS-002 AC-11
/** What passes by itself in a moment, as a rule; a text held longer for it is given back to the user. */
const PASSING_HOLDS: ReadonlySet<SessionTextHold> = new Set(['AGENT_LOOKED_FOR', 'BRACKETED_PASTE_OFF', 'REPLAY_PENDING']);
const PASSING_HOLD_MAX_MS = 30_000;
const REPORTS_PER_WINDOW = 10;
/** Less than the 60 seconds after which usual MCP clients give up on a tool call. */
const REPORT_MAX_MS = 50_000;
const REPORT_WINDOW_MS = 60_000;
const RECENT_KEPT = 5;
/** A status whose send got no answer may have arrived, so it is sent again only so often, after a pause that grows. */
const STATUS_SENDS = 3;
const STATUS_PAUSE_FIRST_MS = 10_000;
const STATUS_PAUSE_MAX_MS = 5 * 60_000;
/** A first try that takes longer is told as waiting. */
const FIRST_TRY_MS = 2_500;
/** What was begun may be finished for so long when the connection ends. */
const FAREWELL_MS = 2_000;

export interface SessionChatTab {
  sessionKey: string;
  /** The session that lives in the tab now. */
  sessionId: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
}

// @req IR-TGS-001 AC-2
/** The tabs with a session, workspace by workspace, in the order of the tab bar. */
export function sessionChatTabs({ workspaces, tabs }: Pick<WorkspaceState, 'workspaces' | 'tabs'>): SessionChatTab[] {
  const inOrder = <T extends { sortOrder: number }>(items: readonly T[]): T[] => [...items].sort((a, b) => a.sortOrder - b.sortOrder);
  return inOrder(workspaces).flatMap((workspace) => inOrder(tabs.filter(({ workspaceId }) => workspaceId === workspace.id)).flatMap((tab) => (tab.sessionKey
    ? [{ sessionKey: tab.sessionKey, sessionId: tab.currentSessionId ?? tab.sessionId, name: tab.name, workspaceId: workspace.id, workspaceName: workspace.name }] : [])));
}

export interface TelegramSessionChatDeps {
  file: string;
  /** Every session tab in workspace and tab order; null while the workspaces are not loaded. */
  tabs: () => SessionChatTab[] | null;
  roleOf: (sessionKey: string) => 'lead' | 'coordinator' | null;
  terminal: DecisionTerminal;
  /** Shared with decision delivery, so two texts never mix in one input field. */
  queue: DecisionDeliveryQueue;
  /** Shared with message.send, which may walk a subagent screen back at the same time. */
  exclusive: SessionExclusive;
  mainConversation: MainConversationGate;
  paste: TrustedPaste;
  files: TelegramSessionFiles;
  /** The server just started, and agents may still come back in their tabs. */
  restoring: () => boolean;
  link: () => TelegramLink;
  now?: () => number;
  log?: (message: string) => void;
  /** Null: the caller ticks. */
  tickMs?: number | null;
  /** Aborts when the time of one report is over. */
  reportLimit?: () => AbortSignal;
}

export interface TelegramSessionChatInput { enabled?: unknown; allowed?: unknown; lang?: unknown; receiveFiles?: unknown; sendFiles?: unknown }

export interface TelegramSessionChatSettings {
  enabled: boolean;
  receiveFiles: boolean;
  sendFiles: boolean;
  connection: TelegramConnection;
  /** The bot token and the chat id are stored. */
  ready: boolean;
  sessions: ChatSession[];
}

export type TelegramReportRefusal =
  'TELEGRAM_SESSION_CHAT_OFF' | 'TELEGRAM_SESSION_NOT_ALLOWED' | 'TELEGRAM_NOT_CONNECTED' | 'TELEGRAM_RATE_LIMITED' | 'TELEGRAM_TEXT_EMPTY' | 'TELEGRAM_SEND_FAILED' | 'TELEGRAM_SEND_UNSURE' | 'TELEGRAM_FILES_OFF';
export type TelegramReportResult =
  | { ok: true; sent: true; shortened: boolean; replied: boolean; files?: string[] }
  | { ok: false; code: TelegramReportRefusal }
  /** Nothing was sent, for this file. */
  | { ok: false; code: 'TELEGRAM_FILE_REFUSED'; file: string; reason: SentFileRefusal }
  /** The text was sent, and these of the files; an unsure one got no answer, so it may have arrived. */
  | { ok: false; code: 'TELEGRAM_FILES_NOT_SENT'; sent: string[]; notSent: string[]; unsure?: string[] };

type Readiness = { is: 'ready' } | { is: 'held'; hold: SessionTextHold; /** An agent is on its way, which has a time limit of its own. */ starting?: boolean } | { is: 'refused'; failure: SessionTextFailure };

/** Refusals before anything was typed that pass by themselves. */
const HOLDING_CODES: ReadonlyMap<string, SessionTextHold> = new Map([[NOT_READY_CODE, 'BRACKETED_PASTE_OFF'], ['INPUT_REJECTED_REPLAY_PENDING', 'REPLAY_PENDING'], [CHOICE_SHOWN_CODE, 'AWAITING_INPUT']]);

const COMMAND = /^\/(sessions|start|lead|pending)(@\w+)?$/i;
const PRESS = /^ts:([a-z]+)(?::([0-9a-f]+))?(?::([0-9a-f]+))?$/;
const saysButton = (words: string, button: 'pickButton' | 'leadButton'): boolean => Object.values(TELEGRAM_SESSION_TEXT).some((texts) => texts[button] === words);

function stateOf(signals: DecisionTerminalSignals): ChatSessionState {
  if (!signals.agentForeground) return 'no_agent';
  if (signals.awaitingInput) return 'awaiting_input';
  return signals.busy ? 'working' : 'idle';
}

export class TelegramSessionChat implements TelegramSideChat {
  private readonly store: TelegramSessionStore;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private port: TelegramChatPort | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private outbox: Promise<void> = Promise.resolve();
  private changing: Promise<void> = Promise.resolve();
  /** Ends calls whose answer does not come when the connection ends. */
  private leaving = new AbortController();
  /** Work that is not over: looks at waiting texts, and downloads. */
  private readonly pumps = new Set<Promise<void>>();
  /** What ends the download of a text, by id. */
  private readonly downloads = new Map<number, AbortController>();
  /** Sessions whose subagent screen could not be left; from then on only the screen is read. */
  private readonly inSubagentView = new Set<string>();
  /** Statuses that got no answer, by text. */
  private readonly unanswered = new Map<number, { tries: number; again: number }>();
  /** Since when a text is held for something that passes, by id. */
  private readonly passingSince = new Map<number, number>();
  /** Texts whose first try is not over, by id; nothing is said about them yet. */
  private readonly firstTries = new Map<number, { over: Promise<void>; end: () => void }>();
  /** The receiver at the last tick, when it was not the one told. */
  private newReceiver: string | null | undefined;
  /** Sessions whose next look at their waiting texts has not begun. */
  private readonly due = new Set<string>();
  /** Allowed keys without a tab at the last tick. */
  private missingTabs: ReadonlySet<string> = new Set();
  private readonly reports = new Map<string, number[]>();
  private album: string | null = null;
  private sendFailure = '';

  constructor(private readonly deps: TelegramSessionChatDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((message) => console.warn('[Telegram sessions]', message));
    this.store = new TelegramSessionStore(deps.file, this.log);
  }

  // @req FR-TGS-002 AC-7
  /** Before the bridge starts. The sessions of the last run are gone; their tabs come back with new ones. */
  async initialize(): Promise<void> {
    await this.store.load();
    for (const text of Object.values(this.store.state.texts)) {
      if (text.state === 'waiting') text.sessionId = null;
      else if (text.state === 'typing') this.fail(text, 'UNKNOWN');
    }
  }

  // ---- settings

  // @req IR-TGS-001 AC-1 AC-2 AC-6
  getState(): TelegramSessionChatSettings {
    const { enabled, receiveFiles, sendFiles } = this.store.state;
    const link = this.deps.link();
    return { enabled, receiveFiles, sendFiles, connection: enabled ? link.connection() : { state: 'off', error: null }, ready: link.missing() === null, sessions: this.sessions() };
  }

  /** One change at a time. */
  updateSettings(input: TelegramSessionChatInput): Promise<void> {
    const turn = this.changing.then(() => this.applySettings(input));
    this.changing = turn.catch(() => {});
    return turn;
  }

  // @req IR-TGS-001 AC-1 AC-3 AC-4 AC-6
  // @req SEC-TGS-001 AC-1 AC-3
  private async applySettings(input: TelegramSessionChatInput): Promise<void> {
    const { state } = this.store;
    const enabled = input.enabled === undefined ? state.enabled : input.enabled === true;
    const switched = enabled !== state.enabled;
    const missing = enabled && switched ? this.deps.link().missing() : null;
    if (missing) throw new TelegramSettingsError(missing);
    const before = { enabled: state.enabled, receiveFiles: state.receiveFiles, sendFiles: state.sendFiles, enabledAt: state.enabledAt, lang: state.lang, allowed: state.allowed };
    state.enabled = enabled;
    if (input.receiveFiles !== undefined) state.receiveFiles = input.receiveFiles === true;
    if (input.sendFiles !== undefined) state.sendFiles = input.sendFiles === true;
    state.lang = frameLangOf(input.lang) ?? state.lang;
    if (Array.isArray(input.allowed)) {
      const known = new Set([...(this.deps.tabs()?.map(({ sessionKey }) => sessionKey) ?? state.allowed)]);
      state.allowed = [...new Set(input.allowed)].filter((key): key is string => known.has(key));
    }
    if (enabled && switched) state.enabledAt = this.now();
    try {
      await this.store.save();
    } catch (error) {
      // What the user was told was not saved is not in force either.
      Object.assign(state, before);
      throw error;
    }
    this.letGoOfChosen();
    await this.store.keep();
    if (!enabled && switched) await this.sayGoodbye();
    if (switched) await this.deps.link().reconnect();
    else {
      this.tellFiles();
      this.pumpAll();
    }
  }

  // @req IR-TGS-001 AC-7
  /** Told once each time it is turned on or off. */
  private tellFiles(): void {
    const { state } = this.store;
    const { receiveFiles } = state;
    if (this.port === null || receiveFiles === state.filesTold) return;
    state.filesTold = receiveFiles;
    this.say(async () => {
      const { filesOn, filesOff } = this.texts();
      if (!(await this.send(renderNotice('', receiveFiles ? filesOn : filesOff))).ok) state.filesTold = !receiveFiles;
      await this.store.keep();
    });
  }

  private async sayGoodbye(): Promise<void> {
    for (const text of Object.values(this.store.state.texts)) if (text.state === 'waiting' || text.state === 'collecting') this.fail(text, 'OFF');
    Object.assign(this.store.state, { greeted: false, filesTold: false, keyboard: null });
    // Not waited for while Telegram is out of reach; the statuses go out when it is on again.
    if (!this.deps.link().receiving()) return;
    this.flush();
    this.say(async () => { await this.send(renderNotice(this.texts().turnedOff), { markup: { remove_keyboard: true } }); });
    await Promise.race([this.outbox, pause(FAREWELL_MS)]);
    this.leaving.abort(); // so that the disconnecting does not wait for the rest once more
  }

  // ---- the bridge

  enabled(): boolean {
    return this.store.state.enabled;
  }

  // @req FR-TGS-003 AC-7
  commands(): TelegramCommand[] {
    const texts = this.texts();
    return [{ command: 'sessions', description: texts.sessionsCommand }, { command: 'lead', description: texts.leadCommand }];
  }

  attach(port: TelegramChatPort): void {
    this.port = port;
    this.leaving = new AbortController();
    this.unanswered.clear();
    const every = this.deps.tickMs === undefined ? TICK_MS : this.deps.tickMs;
    if (every !== null) {
      this.timer = setInterval(() => { void this.tick(); }, every);
      this.timer.unref?.();
    }
    if (!this.store.state.greeted) {
      this.say(async () => {
        const { turnedOn, noneAllowed } = this.texts();
        this.store.state.greeted = (await this.notice(turnedOn, this.store.state.allowed.length === 0 ? noneAllowed : '')).ok;
      });
    }
    this.tellFiles();
    // The rest of an album may still be on its way after a time without connection.
    for (const text of Object.values(this.store.state.texts)) if (text.state === 'collecting') text.albumAt = this.now();
    this.pumpAll();
  }

  async detach(): Promise<void> {
    this.port = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const { leaving } = this;
    const giveUp = setTimeout(() => leaving.abort(), FAREWELL_MS);
    await this.settled();
    clearTimeout(giveUp);
    await this.store.keep();
  }

  // @req FR-TGS-002 AC-7
  /** The permissions belong to the tabs and stay. */
  async forgetChat(): Promise<void> {
    Object.assign(this.store.state, { texts: {}, targets: {}, picker: null, chosen: null, greeted: false, filesTold: false, keyboard: null });
    await this.store.keep();
  }

  /** Every text looked at so far is typed or held, and everything about it is said. */
  async settled(): Promise<void> {
    for (let seen: Promise<void> | null = null; seen !== this.outbox || this.pumps.size > 0;) {
      await Promise.all(this.pumps);
      seen = this.outbox;
      await seen;
    }
  }

  // ---- what changes around it

  /** Looks again at waiting texts, unsent status messages and tabs that are gone. */
  async tick(): Promise<void> {
    if (!this.enabled()) return;
    this.dropLostTabs();
    this.letGoOfChosen();
    this.tellNewLead();
    this.closeAlbums();
    this.pumpAll();
    await this.store.keep();
  }

  /** The agent of the session finished an answer. */
  sessionReady(sessionKey: string): void {
    this.pump(sessionKey);
  }

  // @req IR-TGS-001 AC-3
  // @req FR-TGS-002 AC-4
  tabsRemoved(sessionKeys: readonly string[]): void {
    const { state } = this.store;
    state.allowed = state.allowed.filter((key) => !sessionKeys.includes(key));
    for (const text of Object.values(state.texts)) if (text.state === 'waiting' && sessionKeys.includes(text.sessionKey ?? '')) this.fail(text, 'SESSION_GONE');
    this.letGoOfChosen(sessionKeys);
    this.flush();
    void this.store.keep();
  }

  /** A tab closed while the server was off; seen twice, as the tabs may be read while they are being restored. */
  private dropLostTabs(): void {
    const { state } = this.store;
    const open = this.deps.tabs();
    if (open === null) return;
    const missing = state.allowed.filter((key) => !open.some(({ sessionKey }) => sessionKey === key));
    state.allowed = state.allowed.filter((key) => !missing.includes(key) || !this.missingTabs.has(key));
    this.missingTabs = new Set(missing);
  }

  // @req FR-TGS-003 AC-6
  private letGoOfChosen(removed: readonly string[] = []): void {
    const { state } = this.store;
    const key = state.chosen;
    if (key === null || this.deps.tabs() === null) return;
    const session = removed.includes(key) ? undefined : this.sessionOf(key);
    if (session?.allowed) return;
    state.chosen = null;
    if (!this.enabled()) return;
    const texts = this.texts();
    const label = state.chosenLabel;
    this.say(async () => { await this.notice(session ? texts.chosenNotAllowed : texts.chosenClosed, label, whyNotLead(this.receiver().lead, texts) ?? texts.thenLead); });
  }

  // @req FR-TGS-003 AC-4
  /**
   * The line in the input field changes only with a message. Another lead gets one when nothing is picked; a new name comes
   * with the next message. Seen twice, as tabs and roles come back one after another when the server starts.
   */
  private tellNewLead(): void {
    const { state } = this.store;
    const receiver = this.receiver();
    const key = leadKeyOf(receiver);
    const isNew = state.chosen === null && state.keyboard !== null && key !== state.receiverTold && this.deps.tabs() !== null && !this.deps.restoring() && this.deps.link().receiving();
    const seenTwice = isNew && this.newReceiver === key;
    this.newReceiver = isNew ? key : undefined;
    if (!seenTwice) return;
    // Told once, also when no answer comes; the line then comes with the next message.
    state.receiverTold = key;
    this.say(async () => { await this.send(renderReceiver(receiver, this.texts())); });
  }

  // ---- the sessions

  private sessions(): ChatSession[] {
    return (this.deps.tabs() ?? []).map((tab) => this.describe(tab));
  }

  private describe({ sessionKey, name, workspaceId, workspaceName }: SessionChatTab): ChatSession {
    const { allowed } = this.store.state;
    return { sessionKey, name, workspaceId, workspaceName, role: this.deps.roleOf(sessionKey), state: stateOf(this.deps.terminal.read(sessionKey)), allowed: allowed.includes(sessionKey) };
  }

  private sessionWhere(matches: (sessionKey: string) => boolean): ChatSession | undefined {
    const tab = this.deps.tabs()?.find(({ sessionKey }) => matches(sessionKey));
    return tab && this.describe(tab);
  }

  private sessionOf(sessionKey: string | null): ChatSession | undefined {
    return this.sessionWhere((key) => key === sessionKey);
  }

  private receiver(): TextReceiver {
    return { chosen: this.sessionOf(this.store.state.chosen), lead: this.sessionWhere((key) => this.deps.roleOf(key) === 'lead') };
  }

  private texts(): TelegramSessionTexts {
    return TELEGRAM_SESSION_TEXT[decisionTerminalLang(null, this.store.state.lang)];
  }

  // ---- hearing

  // @req FR-TGS-001 AC-1 AC-2 AC-3 AC-6
  // @req FR-TGS-006 AC-1 AC-5
  // @req SEC-TGS-001 AC-1
  async hear(message: TelegramHeard, openPrompt: string | null): Promise<void> {
    const { state } = this.store;
    const sentAt = message.date === undefined ? this.now() : message.date * 1000;
    if (sentAt + CLOCK_DIFFERENCE_MS < state.enabledAt) return;
    const words = isFilledText(message.text) ? message.text.trim() : null;
    if (words === null) {
      const file = heardFile(message, sentAt);
      const caption = message.caption?.trim() ?? '';
      if (!file || !state.receiveFiles) return this.sayNotTaken(message, file !== undefined, caption !== '');
      this.take(message, caption, file, sentAt, openPrompt);
      return this.store.keep();
    }
    const command = COMMAND.exec(words)?.[1].toLowerCase();
    if (command === 'sessions' || command === 'start' || saysButton(words, 'pickButton')) return this.showList(null, null);
    if (command === 'lead' || saysButton(words, 'leadButton')) return this.talkToLead();
    if (command === 'pending') return this.say(async () => { await this.send(renderNotice(this.texts().pendingOff)); });
    this.take(message, words, null, sentAt, openPrompt);
    await this.store.keep();
  }

  // @req FR-TGS-001 AC-6
  // @req FR-TGS-006 AC-5
  /** Why a message that is not text goes to no session; an album is answered once. */
  private sayNotTaken(message: TelegramHeard, isFile: boolean, hasCaption: boolean): void {
    if (message.media_group_id !== undefined && message.media_group_id === this.album) return;
    this.album = message.media_group_id ?? null;
    const texts = this.texts();
    const reason = isFile ? filesAreOff(hasCaption, texts) : this.store.state.receiveFiles ? texts.notAFile : texts.textOnly;
    const to = this.receiverOf(message);
    this.say(async () => { await this.send(renderNotTaken(to ? this.labelOf(to) : '', reason, texts), { replyTo: message.message_id }); });
  }

  // @req FR-TGS-001 AC-4 AC-5
  // @req FR-TGS-006 AC-1 AC-3
  private take(message: TelegramHeard, words: string, file: SessionFile | null, sentAt: number, openPrompt: string | null): void {
    const { state } = this.store;
    const album = file && message.media_group_id !== undefined ? message.media_group_id : null;
    const begun = Object.values(state.texts).find((text) => text.state === 'collecting' && text.album === album);
    if (file && begun) {
      begun.files.push(file);
      Object.assign(begun, { albumAt: this.now(), text: [begun.text, words].filter(Boolean).join('\n') });
      return;
    }
    const isReply = message.reply_to_message !== undefined;
    const to = this.receiverOf(message);
    const text: SessionText = {
      id: state.nextId, userMessageId: message.message_id, text: words, files: file ? [file] : [], album, albumAt: this.now(), sentAt, state: 'collecting',
      sessionKey: to?.sessionKey ?? null, sessionId: null, label: to ? this.labelOf(to) : '', hold: null, failure: null,
      viaReply: isReply, answersFile: to?.file ?? null, notAnswerOf: isReply ? null : openPrompt, messageId: null, dirty: false, waited: false, told: false, choosing: null,
    };
    state.nextId += 1;
    state.texts[text.id] = text;
    if (album === null) this.begin(text);
  }

  private begin(text: SessionText): void {
    const { sessionKey, label } = text;
    if (sessionKey !== null && this.now() - text.sentAt <= STALE_AFTER_MS) return this.accept(text, { sessionKey, label });
    this.show(text, { state: sessionKey === null ? 'asking' : 'stale' });
  }

  // @req FR-TGS-006 AC-3
  private closeAlbums(): void {
    for (const text of Object.values(this.store.state.texts)) if (text.state === 'collecting' && this.now() - text.albumAt >= ALBUM_QUIET_MS) this.begin(text);
  }

  /** Which session a reply means is never guessed: a report may have arrived though its send got no answer. */
  private receiverOf({ reply_to_message: repliedTo }: TelegramHeard): { sessionKey: string; label: string; file?: string } | undefined {
    return repliedTo ? this.store.state.targets[repliedTo.message_id] : this.receiverKey();
  }

  private receiverKey(): { sessionKey: string; label: string } | undefined {
    const { chosen, chosenLabel } = this.store.state;
    if (chosen !== null) return { sessionKey: chosen, label: chosenLabel };
    const { lead } = this.receiver();
    return lead && { sessionKey: lead.sessionKey, label: sessionLabel(lead) };
  }

  private labelOf({ sessionKey, label }: { sessionKey: string; label: string }): string {
    const session = this.sessionOf(sessionKey);
    return session ? sessionLabel(session) : label;
  }

  /** The text waits for its session from now on, and is typed at once when the session is ready. */
  private accept(text: SessionText, to: { sessionKey: string; label: string }): void {
    const tab = this.deps.tabs()?.find(({ sessionKey }) => sessionKey === to.sessionKey);
    if (text.sessionKey !== to.sessionKey) this.dropFiles(text);
    Object.assign(text, {
      state: 'waiting', sessionKey: to.sessionKey, sessionId: this.deps.restoring() ? null : tab?.sessionId ?? null, label: this.labelOf(to),
      hold: null, failure: null, dirty: true, waited: false, told: false, choosing: null,
    });
    for (const file of text.files) file.refused = (file.size ?? 0) > RECEIVED_FILE_MAX ? 'TOO_LARGE' : null;
    if (text.files.some(({ refused }) => refused !== null)) {
      this.fail(text, 'FILES_REFUSED');
      return this.flush();
    }
    this.beginFirstTry(text.id);
    this.pump(to.sessionKey);
  }

  // @req FR-TGS-002 AC-1
  /** So an idle session is not said to wait first. */
  private beginFirstTry(id: number): void {
    this.firstTries.get(id)?.end();
    let resolve = () => {};
    const over = new Promise<void>((done) => { resolve = done; });
    const late = setTimeout(() => {
      end();
      this.flush();
    }, FIRST_TRY_MS);
    late.unref?.();
    const end = () => {
      clearTimeout(late);
      this.firstTries.delete(id);
      resolve();
    };
    this.firstTries.set(id, { over, end });
  }

  // ---- buttons

  isButton(data: string): boolean {
    return data.startsWith(BUTTON_PREFIX);
  }

  // @req SEC-TGS-001 AC-2
  // @req FR-TGS-002 AC-2 AC-5
  // @req FR-TGS-003 AC-1 AC-5
  async press(data: string, messageId: number): Promise<TelegramButtonAnswer | null> {
    const [, action, first = '', second = ''] = (this.enabled() && PRESS.exec(data)) || [];
    if (action === 'home') return this.showList(null, messageId), null;
    if (action === 'ws') return this.showList(first, messageId), null;
    if (action === 'pick' || action === 'talk') return this.choose(this.sessionWhere((key) => refOf(key) === first), messageId);
    const text = this.store.state.texts[first];
    if (!text) return warning(this.texts().unusable);
    this.adopt(text, messageId);
    const hadFailed = text.state === 'failed';
    const refused = this.act(text, action, second);
    if (refused !== null) return warning(refused);
    await this.firstTries.get(text.id)?.over;
    // The status looks as before, so only this shows that the press did something.
    return hadFailed && text.state === 'failed' && RESENDS.has(action) ? { text: this.texts().failedAgain(failureReason(text, this.texts())), alert: false } : null;
  }

  /** The button shows that this copy of the status arrived; one more than the one in use is taken away. */
  private adopt(text: SessionText, messageId: number): void {
    if (text.messageId === messageId) return;
    this.unanswered.delete(text.id);
    if (text.messageId === null) text.messageId = messageId;
    else this.say(() => this.remove(messageId));
  }

  /** What one button of a status message does; the answer is why it does nothing. */
  private act(text: SessionText, action: string, ref: string): string | null {
    const texts = this.texts();
    if (action === 'no') {
      if (text.state === 'typing') return texts.beingTyped;
      if (!['asking', 'stale', 'waiting'].includes(text.state) && receivedOnly(text).length === 0) return texts.unusable;
      this.dropFiles(text);
      return this.show(text, { state: 'cancelled', text: '' });
    }
    // @req FR-TGS-006 AC-4
    if (action === 'only') {
      const received = receivedOnly(text);
      if (received.length === 0 || text.sessionKey === null) return texts.unusable;
      text.files = received;
      return this.accept(text, { sessionKey: text.sessionKey, label: text.label }), null;
    }
    if (action === 'retry') {
      if (!canRetry(text) || text.sessionKey === null) return texts.unusable;
      return this.accept(text, { sessionKey: text.sessionKey, label: text.label }), null;
    }
    if (!canMove(text)) return texts.unusable;
    const others = otherSessions(text, this.sessions());
    if (action === 'back') return this.show(text, { choosing: text.choosing ? '' : null });
    if (action === 'other') return others.length === 0 ? texts.noOther : this.show(text, { choosing: ref });
    const session = action === 'lead' ? others.find(({ role }) => role === 'lead') : action === 'to' ? others.find(({ sessionKey }) => refOf(sessionKey) === ref) : undefined;
    if (!session) return texts.unusable;
    // @req FR-TGS-001 AC-4
    if (text.state === 'asking' && !text.viaReply) this.setChosen(session);
    this.accept(text, { sessionKey: session.sessionKey, label: sessionLabel(session) });
    return null;
  }

  private show(text: SessionText, change: Partial<SessionText>): null {
    Object.assign(text, change, { dirty: true });
    this.flush();
    return null;
  }

  private setChosen(session: ChatSession): void {
    const { state } = this.store;
    state.chosen = session.sessionKey;
    state.chosenLabel = sessionLabel(session);
    state.recent = [session.sessionKey, ...state.recent.filter((key) => key !== session.sessionKey)].slice(0, RECENT_KEPT);
    this.say(async () => { await this.notice(this.texts().nowThis, sessionLabel(session), stateAndRole(session, this.texts())); });
  }

  private choose(session: ChatSession | undefined, messageId: number): TelegramButtonAnswer | null {
    if (!session) return warning(this.texts().unusable);
    if (!session.allowed) return warning(this.texts().failure.NOT_ALLOWED);
    const { state } = this.store;
    if (messageId === state.picker) {
      state.picker = null;
      this.say(() => this.remove(messageId));
    }
    this.setChosen(session);
    return null;
  }

  // @req FR-TGS-003 AC-5
  private talkToLead(): void {
    this.store.state.chosen = null;
    this.say(async () => {
      const { lead } = this.receiver();
      const texts = this.texts();
      if (!lead) await this.notice(texts.noLeadNow);
      else await this.notice(lead.allowed ? texts.nowLead : texts.leadCannot, sessionLabel(lead), whyNotLead(lead, texts) ?? texts.state[lead.state]);
    });
  }

  // @req FR-TGS-003 AC-1 AC-2 AC-3
  /** One list in the chat: its buttons change it, and a new one replaces it. */
  private showList(workspace: string | null, messageId: number | null): void {
    this.say(async () => {
      const { state } = this.store;
      const sessions = this.sessions();
      const recent = state.recent.find((key) => sessions.some(({ sessionKey, allowed, role }) => sessionKey === key && allowed && role !== 'lead')) ?? null;
      const time = new Date(this.now()).toTimeString().slice(0, 5);
      const message = renderSessionList(sessions, { receiver: this.receiver(), recent, time, workspace }, this.texts());
      if (messageId !== null) {
        const edited = await this.edit(messageId, message);
        if (edited.ok) state.picker = messageId;
        if (edited.ok || !isMessageLost(edited.error)) return;
      }
      const old = state.picker;
      const sent = await this.send(message);
      if (!sent.ok) return;
      state.picker = sent.result.message_id;
      if (old !== null) await this.remove(old);
    });
  }

  // ---- typing into sessions

  private pumpAll(): void {
    const waiting = Object.values(this.store.state.texts).filter(({ state }) => state === 'waiting');
    for (const key of new Set(waiting.map(({ sessionKey }) => sessionKey ?? ''))) this.pump(key);
    this.flush();
  }

  // @req FR-TGS-002 AC-6
  private pump(sessionKey: string): void {
    if (this.port === null || this.due.has(sessionKey)) return;
    this.due.add(sessionKey);
    let tried: SessionText[] = [];
    const pump = this.deps.queue.run(sessionKey, async () => {
      this.due.delete(sessionKey);
      tried = Object.values(this.store.state.texts).filter((text) => text.state === 'waiting' && text.sessionKey === sessionKey);
      await this.typeNext(sessionKey);
    }).catch((error) => this.log(`a text could not be delivered: ${messageOf(error)}`)).finally(() => {
      this.pumps.delete(pump);
      // While it is being read what is in front, the first try is not over; its time limit ends it.
      for (const { id, state, hold } of tried) if (state !== 'waiting' || hold === null || !STILL_TRYING.has(hold)) this.firstTries.get(id)?.end();
      this.flush();
    });
    this.pumps.add(pump);
  }

  /** Counted among the work that is waited for when the connection ends. */
  private track(work: Promise<void>): void {
    const tracked = work.catch((error) => this.log(`files could not be handled: ${messageOf(error)}`)).finally(() => { this.pumps.delete(tracked); });
    this.pumps.add(tracked);
  }

  // @req FR-TGS-002 AC-6
  /** Types the waiting texts one after another, until one cannot go; the ones behind it wait. */
  private async typeNext(sessionKey: string): Promise<void> {
    for (;;) {
      const text = Object.values(this.store.state.texts).find((waiting) => waiting.state === 'waiting' && waiting.sessionKey === sessionKey);
      if (!text) this.inSubagentView.delete(sessionKey);
      if (!text || (this.downloads.has(text.id) && this.mayStillGo(text))) return;
      if (text.state === 'waiting' && this.isReady(text)) {
        if (text.files.some(({ path }) => path === null)) return this.download(text, sessionKey);
        await this.deps.exclusive(sessionKey, () => this.type(text, sessionKey));
      }
      if (text.state === 'waiting') return;
    }
  }

  // ---- files of a text

  /** While its files are downloaded only a refusal matters; the texts behind it wait for it. */
  private mayStillGo(text: SessionText): boolean {
    const readiness = this.readiness(text);
    if (readiness.is === 'refused') this.fail(text, readiness.failure);
    else this.holdBehind(text);
    return readiness.is !== 'refused';
  }

  private holdBehind({ id, sessionKey }: SessionText): void {
    for (const text of Object.values(this.store.state.texts)) if (text.id > id && text.state === 'waiting' && text.sessionKey === sessionKey) this.hold(text, 'BEHIND_FILES');
  }

  // @req FR-TGS-006 AC-2 AC-4
  /** Beside the queue and the lock of the session, which are not held for as long as a download takes. The session is looked at again afterwards. */
  private download(text: SessionText, sessionKey: string): void {
    const stop = new AbortController();
    this.downloads.set(text.id, stop);
    this.hold(text, 'DOWNLOADING');
    this.holdBehind(text);
    this.track(this.saveFiles(text, sessionKey, stop.signal).finally(() => {
      if (this.downloads.get(text.id) === stop) this.downloads.delete(text.id);
      this.pump(sessionKey);
    }));
  }

  /** Every file is tried, so the user can choose to send those that came. What is saved already is not downloaded again. */
  private async saveFiles(text: SessionText, sessionKey: string, stopped: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([stopped, this.leaving.signal]);
    for (const file of text.files.filter(({ path }) => path === null)) {
      const saved = await this.saveFile(file, sessionKey, signal);
      if (stopped.aborted && typeof saved !== 'string') await this.deps.files.remove(saved.path);
      // When the connection ends the text still waits, and the rest is downloaded later.
      if (stopped.aborted || (signal.aborted && typeof saved === 'string')) return;
      Object.assign(file, typeof saved === 'string' ? { refused: saved } : saved);
      await this.store.keep();
    }
    const refused = text.files.filter((file) => file.refused !== null);
    const bytes = text.files.reduce((sum, { path, size }) => sum + (path === null ? 0 : size ?? 0), 0);
    this.logFiles(`for session ${sessionKey}`, text.files.length, bytes, refused.length === 0 ? 'saved' : refused.map((file) => String(file.refused).toLowerCase().replace('_', ' ')).join(', '));
    if (refused.length > 0 && text.state === 'waiting') this.fail(text, 'FILES_REFUSED');
  }

  private async saveFile({ fileId, kind, name }: SessionFile, sessionKey: string, signal: AbortSignal): Promise<SavedFile | FileRefusal> {
    const { port } = this;
    const found = await this.call<{ file_path?: string }>('getFile', { file_id: fileId }, () => !signal.aborted);
    if (!found.ok && /too big/i.test(found.error)) return 'TOO_LARGE';
    if (!found.ok || !found.result.file_path) return 'NOT_DOWNLOADED';
    const opened = await port?.download(found.result.file_path, { signal, wanted: () => !signal.aborted });
    if (!opened?.ok) return 'NOT_DOWNLOADED';
    const bytes = opened.result[Symbol.asyncIterator]();
    let refusal: FileRefusal = 'NOT_SAVED';
    // Undefined when the bytes stop before the end.
    const next = () => bytes.next().catch(() => { refusal = 'NOT_DOWNLOADED'; return undefined; });
    const first = await next();
    if (!first) return refusal;
    const read = async function* (): AsyncGenerator<Uint8Array> {
      let size = 0;
      for (let part: typeof first | undefined = first; !part?.done; part = await next()) {
        if (part) size += part.value.length;
        // Whatever size Telegram named.
        if (size > RECEIVED_FILE_MAX) refusal = 'TOO_LARGE';
        if (!part || size > RECEIVED_FILE_MAX) throw new Error('the file did not come whole');
        yield part.value;
      }
    };
    const saved = await this.deps.files.save(sessionKey, kind === 'photo' ? name + photoEnding(first.done ? new Uint8Array() : first.value) : name, read).catch((error) => {
      this.log(`a file could not be saved: ${(error as NodeJS.ErrnoException).code ?? 'unknown error'}`);
      return null;
    });
    if (saved === null) await bytes.return?.().catch(() => {});
    return saved ?? refusal;
  }

  /** Files that no session was told of do not stay in a folder. */
  private dropFiles(text: SessionText): void {
    this.downloads.get(text.id)?.abort();
    this.downloads.delete(text.id);
    for (const file of text.files) {
      const { path } = file;
      file.path = null;
      // It may have been typed after all.
      if (path !== null && text.failure !== 'UNKNOWN') this.track(this.deps.files.remove(path));
    }
  }

  // @req SEC-TGS-001 AC-8
  private logFiles(where: string, count: number, bytes: number, result: string): void {
    this.log(`${where}: ${count} ${count === 1 ? 'file' : 'files'}, ${bytes} bytes, ${result}`);
  }

  // @req FR-TGS-002 AC-2 AC-7
  // @req SEC-TGS-001 AC-3
  private async type(text: SessionText, sessionKey: string): Promise<void> {
    if (!await this.showsMainConversation(sessionKey, text.sessionId ?? '')) {
      if (text.state === 'waiting') this.hold(text, 'SUBAGENT_VIEW');
      return;
    }
    const words = typedText(text, this.texts());
    if (text.state !== 'waiting' || !this.isReady(text)) return;
    if (words === null) {
      this.fail(text, 'PASTE_NOT_ACCEPTED');
      return;
    }
    // Stored first: a text that may have gone in is never typed again by itself.
    text.state = 'typing';
    try {
      await this.store.save();
    } catch (error) {
      if (text.hold !== 'NOT_STORED') this.log(`a text is held, as the state could not be written: ${messageOf(error)}`);
      this.hold(text, 'NOT_STORED');
      return;
    }
    if (!this.isReady(text)) {
      await this.store.keep();
      return;
    }
    text.whileWorking = this.deps.terminal.read(sessionKey).busy;
    await this.settle(text, () => this.deps.paste(sessionKey, words, true));
    await this.store.keep();
  }

  // @req FR-TGS-002 AC-2
  /** Keys are pressed once; after that the text waits until the user or the agent brings the main conversation back. */
  private async showsMainConversation(sessionKey: string, sessionId: string): Promise<boolean> {
    const { mainConversation } = this.deps;
    const shown = this.inSubagentView.has(sessionKey) ? await mainConversation.isShown(sessionId) : await mainConversation.prepare(sessionId) === 'ready';
    if (shown) this.inSubagentView.delete(sessionKey);
    else this.inSubagentView.add(sessionKey);
    return shown;
  }

  private async settle(text: SessionText, paste: () => ReturnType<TrustedPaste>): Promise<void> {
    let answer: Awaited<ReturnType<TrustedPaste>>;
    try {
      answer = await paste();
    } catch (error) {
      this.log(`it is not known whether a text went in: ${messageOf(error)}`);
      this.fail(text, 'UNKNOWN');
      return;
    }
    const hold = typeof answer === 'boolean' ? undefined : HOLDING_CODES.get(answer.code);
    if (hold) this.hold(text, hold);
    else if (answer === true) Object.assign(text, { state: 'delivered', text: '', dirty: true });
    else if (answer === false) this.fail(text, 'ENTER_NOT_PRESSED');
    else this.fail(text, failureOf(answer.code));
    if (text.state !== 'waiting') this.passingSince.delete(text.id);
  }

  /** Whether it can be typed now; if not, the text says why. */
  private isReady(text: SessionText): boolean {
    const readiness = this.readiness(text);
    if (readiness.is === 'held') this.hold(text, readiness.hold, readiness.starting);
    if (readiness.is === 'refused') this.fail(text, readiness.failure);
    return readiness.is === 'ready';
  }

  // @req FR-TGS-002 AC-3 AC-4
  // @req SEC-TGS-001 AC-3
  private readiness(text: SessionText): Readiness {
    const { state } = this.store;
    const key = text.sessionKey ?? '';
    if (!state.enabled) return { is: 'refused', failure: 'OFF' };
    const tabs = this.deps.tabs();
    if (tabs === null) return { is: 'held', hold: 'BRACKETED_PASTE_OFF', starting: true };
    const tab = tabs.find(({ sessionKey }) => sessionKey === key);
    const signals = this.deps.terminal.read(key);
    if (!tab || !signals.open) return { is: 'refused', failure: 'SESSION_GONE' };
    if (!state.allowed.includes(key)) return { is: 'refused', failure: 'NOT_ALLOWED' };
    if (text.sessionId !== null && text.sessionId !== tab.sessionId) return { is: 'refused', failure: 'SESSION_CHANGED' };
    if (text.files.length > 0 && !state.receiveFiles) return { is: 'refused', failure: 'FILES_OFF' };
    if (signals.agentLookedFor) return { is: 'held', hold: 'AGENT_LOOKED_FOR' };
    if (!signals.agentForeground) return signals.agentStarting || (text.sessionId === null && this.deps.restoring()) ? { is: 'held', hold: 'BRACKETED_PASTE_OFF', starting: true } : { is: 'refused', failure: signals.agentUnsure ? 'AGENT_UNSURE' : 'NO_AGENT' };
    text.sessionId = tab.sessionId;
    const [hold] = typingHoldReasons(signals) as SessionTextHold[];
    return hold ? { is: 'held', hold } : { is: 'ready' };
  }

  // @req FR-TGS-002 AC-2 AC-11
  private hold(text: SessionText, hold: SessionTextHold, starting = false): void {
    if (starting || !PASSING_HOLDS.has(hold)) this.passingSince.delete(text.id);
    else {
      const since = this.passingSince.get(text.id) ?? this.now();
      this.passingSince.set(text.id, since);
      if (this.now() - since >= PASSING_HOLD_MAX_MS) return this.fail(text, 'NOT_READY');
    }
    if (text.state === 'waiting' && text.hold === hold) return;
    Object.assign(text, { state: 'waiting', hold, dirty: true });
  }

  /** A text that is in the input field already, or that was turned off, is of no more use. */
  private fail(text: SessionText, failure: SessionTextFailure): void {
    this.passingSince.delete(text.id);
    Object.assign(text, { state: 'failed', failure, dirty: true, ...(failure === 'ENTER_NOT_PRESSED' || failure === 'OFF' ? { text: '' } : {}) });
    if (LEAVES_NO_FILES.has(failure)) this.dropFiles(text);
  }

  // ---- reports

  // @req FR-TGS-005 AC-1 AC-2 AC-3 AC-4 AC-6
  // @req FR-TGS-007 AC-1 AC-3 AC-4 AC-5
  /** files: paths in the folder of the session. All are checked before anything is sent. */
  async report(sessionKey: string, { text, replyTo, files = [] }: { text: string; replyTo?: string; files?: readonly string[] }): Promise<TelegramReportResult> {
    const limit = this.deps.reportLimit?.() ?? AbortSignal.timeout(REPORT_MAX_MS);
    const opened: Array<{ given: string; file: SentFile }> = [];
    try {
      const forbidden = this.whyNoReport(sessionKey, files.length > 0);
      if (forbidden) return refusal(forbidden);
      for (const given of files) {
        const found = await this.deps.files.open(sessionKey, given);
        if (!found.ok) return { ok: false, code: 'TELEGRAM_FILE_REFUSED', file: given, reason: found.reason };
        opened.push({ given, file: found.file });
      }
      return await this.reportWith(sessionKey, text, replyTo, opened, limit);
    } finally {
      for (const { file } of opened) await file.close();
    }
  }

  private async reportWith(sessionKey: string, text: string, replyTo: string | undefined, files: ReadonlyArray<{ given: string; file: SentFile }>, limit: AbortSignal): Promise<TelegramReportResult> {
    const { state } = this.store;
    const forbidden = this.whyNoReport(sessionKey);
    const session = this.sessionOf(sessionKey);
    if (forbidden || !session) return refusal(forbidden ?? 'TELEGRAM_SESSION_NOT_ALLOWED');
    if (this.port === null || !this.deps.link().receiving()) return refusal('TELEGRAM_NOT_CONNECTED');
    const report = renderReport(session, text, this.texts());
    if (!report) return refusal('TELEGRAM_TEXT_EMPTY');
    const sentLately = (this.reports.get(sessionKey) ?? []).filter((at) => this.now() - at < REPORT_WINDOW_MS);
    const count = 1 + files.length;
    if (sentLately.length + count > REPORTS_PER_WINDOW) return refusal('TELEGRAM_RATE_LIMITED');
    this.reports.set(sessionKey, [...sentLately, ...Array.from({ length: count }, () => this.now())]);
    const asked = state.texts[replyTo ?? ''];
    const answers = asked?.sessionKey === sessionKey ? asked.userMessageId : undefined;
    // Whether the last try was made at all.
    let tried = false;
    const wanted = () => {
      tried = !limit.aborted && this.whyNoReport(sessionKey) === null;
      return tried;
    };
    const said = this.say(() => this.send(report.message, { replyTo: answers, rings: true, wanted, signal: limit }));
    // Other messages may still be on their way before it.
    const sent = await Promise.race([said, aborted(limit)]);
    if (!sent?.ok && tried && mayHaveArrived(sent?.status ?? 0)) return refusal('TELEGRAM_SEND_UNSURE');
    if (!sent?.ok) return refusal(this.whyNoReport(sessionKey) ?? 'TELEGRAM_SEND_FAILED');
    state.targets[sent.result.message_id] = { sessionKey, label: sessionLabel(session) };
    await this.store.keep();
    const outcome: Record<FileSending, string[]> = { sent: [], notSent: [], unsure: [] };
    for (const { given, file } of files) {
      const going = this.sendFile(session, file, sent.result.message_id, limit);
      // So the end of the connection waits a little for it, and then breaks it off.
      this.track(going.then(() => {}));
      outcome[await going].push(given);
    }
    const { sent: went, notSent, unsure } = outcome;
    if (went.length < files.length) return { ok: false, code: 'TELEGRAM_FILES_NOT_SENT', sent: went, notSent, ...(unsure.length > 0 ? { unsure } : {}) };
    return { ok: true, sent: true, shortened: report.shortened, replied: answers !== undefined, ...(files.length > 0 ? { files: went } : {}) };
  }

  // @req FR-TGS-007 AC-1 AC-2
  // @req SEC-TGS-001 AC-3 AC-8
  /** Beside the outbox, so a large file holds up no other message. */
  private async sendFile(session: ChatSession, file: SentFile, reportId: number, limit: AbortSignal): Promise<FileSending> {
    const { sessionKey } = session;
    const { port } = this;
    // Whether the last try was made at all.
    let tried = false;
    const wanted = () => {
      tried = !limit.aborted && this.port === port && this.whyNoReport(sessionKey, true) === null;
      return tried;
    };
    if (!port || !wanted()) return 'notSent';
    const { name, type, size } = file;
    const body = { ...fileCaption(session), disable_notification: true, reply_parameters: { message_id: reportId, allow_sending_without_reply: true } };
    const options = { signal: AbortSignal.any([this.leaving.signal, limit]), wanted };
    const bytes = await file.read().catch(() => null);
    if (bytes === null) return 'notSent';
    const asDocument = () => port.upload<{ message_id: number }>('sendDocument', { ...body, disable_content_type_detection: true }, { field: 'document', name, type, bytes }, options);
    let sent = file.photo ? await port.upload<{ message_id: number }>('sendPhoto', body, { field: 'photo', name, type, bytes }, options) : await asDocument();
    // Refused as a photo, for its shape or its size; without an answer it may have arrived.
    if (file.photo && !sent.ok && (sent.status === 400 || sent.status === 413)) sent = await asDocument();
    this.logFiles(`from session ${sessionKey}`, 1, size, sent.ok ? 'sent' : `not sent (${sent.status})`);
    if (!sent.ok) return tried && mayHaveArrived(sent.status) ? 'unsure' : 'notSent';
    this.store.state.targets[sent.result.message_id] = { sessionKey, label: sessionLabel(session), file: name };
    await this.store.keep();
    return 'sent';
  }

  // @req SEC-TGS-001 AC-3
  private whyNoReport(sessionKey: string, withFiles = false): TelegramReportRefusal | null {
    const { enabled, allowed, sendFiles } = this.store.state;
    if (!enabled) return 'TELEGRAM_SESSION_CHAT_OFF';
    if (!allowed.includes(sessionKey)) return 'TELEGRAM_SESSION_NOT_ALLOWED';
    return withFiles && !sendFiles ? 'TELEGRAM_FILES_OFF' : null;
  }

  // ---- saying

  /** One thing after another; undefined when it could not be said. */
  private say<T>(job: () => Promise<T>): Promise<T | undefined> {
    const said = this.outbox.then(job).catch((error) => {
      this.log(`a message could not be made: ${messageOf(error)}`);
      return undefined;
    });
    this.outbox = said.then(() => undefined);
    return said;
  }

  /** Brings the status messages up to date. */
  private flush(): void {
    // Out of reach nothing is sent, and what got no answer has its tries again afterwards.
    if (!this.deps.link().receiving()) return this.unanswered.clear();
    const isDue = ({ id, dirty, state }: SessionText) => dirty && !(isOnItsWay(state) && this.firstTries.has(id)) && this.now() >= (this.unanswered.get(id)?.again ?? 0);
    if (!Object.values(this.store.state.texts).some(isDue)) return;
    void this.say(async () => {
      for (const text of Object.values(this.store.state.texts)) if (isDue(text)) await this.showStatus(text);
      await this.store.keep();
    });
  }

  // @req FR-TGS-002 AC-1 AC-2 AC-4
  private async showStatus(text: SessionText): Promise<void> {
    if (this.port === null) return;
    const message = renderSessionText(text, { sessions: this.sessions(), chosen: this.store.state.chosen, now: this.now() }, this.texts());
    // The user may have put the phone away, so a failure after waiting is a message that rings; an edit does not.
    const late = text.state === 'failed' && text.failure !== 'OFF' && text.waited && !text.told;
    text.dirty = false;
    if (isOnItsWay(text.state)) text.waited = true;
    if (text.messageId !== null) {
      const edited = await this.edit(text.messageId, late ? { ...message, buttons: [] } : message);
      if (!edited.ok && isMessageLost(edited.error)) text.messageId = null;
      else if (!edited.ok && this.triesLater(text, edited, Infinity)) return;
    }
    if (late || text.messageId === null) {
      const sent = await this.send(message, { replyTo: text.userMessageId, rings: late });
      if (!sent.ok) {
        this.triesLater(text, sent, STATUS_SENDS);
        return;
      }
      text.messageId = sent.result.message_id;
      text.told = late;
    }
    this.unanswered.delete(text.id);
    if (text.sessionKey !== null) this.store.state.targets[text.messageId] = { sessionKey: text.sessionKey, label: text.label };
  }

  /** After the last try it waits for a new connection, or for a press on a copy that did arrive. */
  private triesLater(text: SessionText, result: TelegramResult<unknown>, limit: number): boolean {
    if (!mayWorkLater(result)) return false;
    const tries = (this.unanswered.get(text.id)?.tries ?? 0) + 1;
    const wait = tries < limit ? Math.min(STATUS_PAUSE_FIRST_MS * 2 ** (tries - 1), STATUS_PAUSE_MAX_MS) : Infinity;
    this.unanswered.set(text.id, { tries, again: this.now() + wait });
    text.dirty = true;
    return true;
  }

  /** A line about who gets the next text, with the buttons under the input field as they are now. */
  private notice(head: string, ...lines: string[]): Promise<TelegramResult<{ message_id: number }>> {
    this.store.state.keyboard = null;
    return this.send(renderNotice(head, ...lines));
  }

  // @req FR-TGS-003 AC-4
  /** A message without buttons of its own brings the buttons under the input field when they changed; it is never edited later. */
  private async send(message: PlainMessage, options: { replyTo?: number; rings?: boolean; markup?: Record<string, unknown>; wanted?: () => boolean; signal?: AbortSignal } = {}): Promise<TelegramResult<{ message_id: number }>> {
    const { state } = this.store;
    const receiver = this.receiver();
    const current = inputKeyboard(receiver, this.texts());
    const keyboard = JSON.stringify(current);
    const brings = !options.markup && message.buttons.length === 0 && keyboard !== state.keyboard && this.deps.tabs() !== null;
    const markup = brings ? current : options.markup;
    const sent = await this.call<{ message_id: number }>('sendMessage', {
      ...bodyOf(message), ...(markup ? { reply_markup: markup } : {}), ...(options.rings ? {} : { disable_notification: true }),
      ...(options.replyTo === undefined ? {} : { reply_parameters: { message_id: options.replyTo, allow_sending_without_reply: true } }),
    }, options.wanted, options.signal);
    if (sent.ok && brings) Object.assign(state, { keyboard, receiverTold: leadKeyOf(receiver) });
    return sent;
  }

  private edit(messageId: number, message: PlainMessage): Promise<TelegramResult<unknown>> {
    return this.call('editMessageText', { message_id: messageId, ...bodyOf(message) });
  }

  private async remove(messageId: number): Promise<void> {
    await this.port?.call('deleteMessage', { message_id: messageId }, { signal: this.leaving.signal });
  }

  // @req SEC-TGS-001 AC-6
  /** The log names the call and the answer of Telegram, never the text; the same failure is told once. */
  private async call<T>(method: string, body: Record<string, unknown>, wanted?: () => boolean, limit?: AbortSignal): Promise<TelegramResult<T>> {
    const signal = limit ? AbortSignal.any([this.leaving.signal, limit]) : this.leaving.signal;
    const result: TelegramResult<T> = await this.port?.call<T>(method, body, { signal, wanted }) ?? { ok: false, status: 0, error: 'disconnected' };
    if (!result.ok && isUnchanged(result.error)) return { ok: true, result: undefined as T };
    const failure = result.ok ? '' : `${method}: ${result.error}`;
    if (failure !== '' && failure !== this.sendFailure) this.log(`a message could not be sent; ${failure}`);
    this.sendFailure = failure;
    return result;
  }
}

type FileSending = 'sent' | 'notSent' | 'unsure';
const aborted = (signal: AbortSignal): Promise<undefined> => new Promise((resolve) => {
  if (signal.aborted) resolve(undefined);
  signal.addEventListener('abort', () => resolve(undefined), { once: true });
});
const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
/** The session that gets a text when none is picked. */
const leadKeyOf = ({ lead }: TextReceiver): string | null => (lead?.allowed ? lead.sessionKey : null);
/** The buttons of a status that type its text. */
const RESENDS: ReadonlySet<string> = new Set(['retry', 'only', 'lead', 'to']);
/** What a first try may pass through; nothing is said about these before its time is over. */
const STILL_TRYING: ReadonlySet<SessionTextHold> = new Set(['AGENT_LOOKED_FOR', 'DOWNLOADING', 'BEHIND_FILES']);
/** Failures after which the session never gets the files saved for it. */
const LEAVES_NO_FILES: ReadonlySet<SessionTextFailure> = new Set(['OFF', 'SESSION_GONE', 'SESSION_CHANGED', 'NOT_ALLOWED', 'FILES_OFF']);
const isOnItsWay = (state: SessionText['state']): boolean => state === 'waiting' || state === 'typing';
const warning = (text: string | null): TelegramButtonAnswer | null => (text === null ? null : { text, alert: true });
const refusal = (code: TelegramReportRefusal): TelegramReportResult => ({ ok: false, code });
/** What failed without a clear answer: none came, it broke off after a 200, or Telegram had a fault. */
const mayHaveArrived = (status: number): boolean => status === 0 || status === 200 || status >= 500;
/** No answer, or a fault of Telegram itself. */
const mayWorkLater = (result: TelegramResult<unknown>): boolean => !result.ok && (result.status === 0 || result.status >= 500);

const bodyOf = ({ text, entities, buttons }: PlainMessage): Record<string, unknown> => ({
  text, entities, link_preview_options: { is_disabled: true }, ...(buttons.length > 0 ? { reply_markup: { inline_keyboard: buttons } } : {}),
});
