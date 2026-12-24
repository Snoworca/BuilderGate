// FR-DEC-024 AC-6, SEC-DEC-005 AC-5: data/decision-telegram.json, the settings and what was sent to Telegram.
import { TelegramStateFile } from './telegramStateFile.js';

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

export class TelegramDecisionStore extends TelegramStateFile<TelegramDecisionState> {
  constructor(file: string, log: (message: string) => void) {
    super(file, EMPTY, log);
  }

  protected override forgetOldest(): void {
    const closed = Object.entries(this.state.messages).filter(([, message]) => message.closed);
    closed.sort(([, a], [, b]) => a.sentAt.localeCompare(b.sentAt));
    for (const [id] of closed.slice(0, Math.max(0, closed.length - CLOSED_MESSAGES_KEPT))) delete this.state.messages[id];
  }
}
