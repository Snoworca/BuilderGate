// FR-DEC-024 AC-6, SEC-DEC-005 AC-5: data/decision-telegram.json, the settings and what was sent to Telegram.
import fs from 'node:fs/promises';
import { publishStoreAtomically } from '../../../utils/atomicStoreWrite.js';

export interface TelegramSentMessage {
  /** Null when Telegram refused every form of the message, so it is not tried for ever. */
  messageId: number | null;
  /** The body and version the message shows, and when its request was registered. */
  docHash: string;
  requestVersion: number;
  createdAt: string;
  sentAt: string;
  /** The hash of the text last shown. */
  shown: string;
  touched: boolean;
  /** Whether the last text is the final one of a closed request. */
  closed: boolean;
  /** Whether the user deleted the message from the chat. */
  lost: boolean;
  /** The revision decided in Telegram; a later one was decided in BuilderGate. */
  answeredRevision: number | null;
  /** The number of answers shown per explanation question, and when the newest of them came. */
  explained: Record<string, number>;
  explainedThrough: string | null;
  freshest: string | null;
  /** The explanation questions asked in Telegram. */
  asked: string[];
  /** Short messages to delete at the next button of the request. */
  notices: number[];
  /** Whether the bot pinned the message and did not unpin it; 'asked' while no answer to the pin came. */
  pinned?: boolean | 'asked';
}

/** The list of waiting requests in the chat. */
export interface TelegramSentList {
  messageId: number;
  shown: string;
}

export interface TelegramPrompt {
  id: string;
  itemNo: number;
  kind: 'question' | 'answer';
  messageId: number;
}

export interface TelegramDecisionState {
  version: 1;
  enabled: boolean;
  /** Encrypted. */
  botToken: string | null;
  chatId: string;
  lang: string | null;
  /** Requests registered before this are not sent. */
  since: string | null;
  /** The next update number to receive. */
  offset: number;
  messages: Record<string, TelegramSentMessage>;
  prompt: TelegramPrompt | null;
  /** Requests being sent or sent without an answer, each with the newest message number known before its first send. */
  unanswered: Record<string, number>;
  /** The newest message number seen in the chat. */
  newest: number;
  list: TelegramSentList | null;
}

const EMPTY: TelegramDecisionState = {
  version: 1, enabled: false, botToken: null, chatId: '', lang: null, since: null, offset: 0, messages: {}, prompt: null, unanswered: {}, newest: 0, list: null,
};

/** Closed messages past this are forgotten, oldest first; a pending request is never forgotten. */
const CLOSED_MESSAGES_KEPT = 300;

export class TelegramDecisionStore {
  state: TelegramDecisionState = structuredClone(EMPTY);
  private writing: Promise<void> = Promise.resolve();
  private written = '';

  constructor(private readonly file: string, private readonly log: (message: string) => void) {}

  async load(): Promise<void> {
    try {
      this.state = { ...structuredClone(EMPTY), ...JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<TelegramDecisionState>, version: 1 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`the settings file cannot be read; Telegram stays off: ${messageOf(error)}`);
    }
  }

  /** Written one after another, each with the state of its turn; the same state is not written twice. */
  save(): Promise<void> {
    const turn = this.writing.then(async () => {
      this.forgetOldest();
      const text = JSON.stringify(this.state, null, 2);
      if (text === this.written) return;
      await publishStoreAtomically(this.file, text, { ensureDirectory: true });
      this.written = text;
    });
    this.writing = turn.catch(() => {});
    return turn;
  }

  /** For what the bridge does by itself: a failed write is logged and the bridge goes on. */
  async keep(): Promise<void> {
    await this.save().catch((error) => this.log(`the state could not be written: ${messageOf(error)}`));
  }

  private forgetOldest(): void {
    const closed = Object.entries(this.state.messages).filter(([, message]) => message.closed);
    closed.sort(([, a], [, b]) => a.sentAt.localeCompare(b.sentAt));
    for (const [id] of closed.slice(0, Math.max(0, closed.length - CLOSED_MESSAGES_KEPT))) delete this.state.messages[id];
  }
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
