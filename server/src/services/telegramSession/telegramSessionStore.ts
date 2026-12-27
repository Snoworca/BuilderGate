// FR-TGS-002 AC-7, IR-TGS-001 AC-3: data/telegram-session.json, the switch, the permissions and the texts on their way.
import { TelegramStateFile } from '../decision/telegram/telegramStateFile.js';
import type { SessionFile } from './telegramSessionFiles.js';
import type { SessionTextFailure, SessionTextHold } from './telegramSessionText.js';

/** collecting: more files of the same album may come. asking: no session to send it to yet. stale: received long after it was sent. typing: whether it went in is not known yet. */
export type SessionTextState = 'collecting' | 'asking' | 'stale' | 'waiting' | 'typing' | 'delivered' | 'failed' | 'cancelled';

export interface SessionText {
  id: number;
  userMessageId: number;
  /** Emptied once it is of no more use. */
  text: string;
  /** What was sent with it; the text is its caption then. */
  files: SessionFile[];
  /** The album the files came in, and when the last of them came. */
  album: string | null;
  albumAt: number;
  sentAt: number;
  state: SessionTextState;
  sessionKey: string | null;
  /** The session it was meant for; null when taken while the sessions were being restored. */
  sessionId: string | null;
  /** The name of the session when last seen. */
  label: string;
  hold: SessionTextHold | null;
  failure: SessionTextFailure | null;
  viaReply: boolean;
  /** The name of the file it is a reply to. */
  answersFile: string | null;
  /** The request it did not answer though its input prompt was open. */
  notAnswerOf: string | null;
  /** The status message. */
  messageId: number | null;
  /** The status message does not show the state yet. */
  dirty: boolean;
  /** The agent was working when it went in; not there in files of earlier versions. */
  whileWorking?: boolean;
  /** The status message showed that it waits. */
  waited: boolean;
  /** A failure after that was told in a message of its own. */
  told: boolean;
  /** Another session is being chosen: '' at the start, else the ref of a workspace. */
  choosing: string | null;
}

export interface TelegramSessionState {
  version: 1;
  enabled: boolean;
  receiveFiles: boolean;
  sendFiles: boolean;
  /** The chat was told that files are received, or no longer. */
  filesTold: boolean;
  /** Texts sent before this are not taken. */
  enabledAt: number;
  lang: string | null;
  allowed: string[];
  chosen: string | null;
  chosenLabel: string;
  /** Session keys picked before, newest first. */
  recent: string[];
  nextId: number;
  texts: Record<string, SessionText>;
  /** The session a message is about, for replies, and the name of the file it holds. */
  targets: Record<string, { sessionKey: string; label: string; file?: string }>;
  /** The message with the session list. */
  picker: number | null;
  /** The buttons under the input field are in the chat. */
  greeted: boolean;
  /** Those buttons with the line in the input field, as last sent. */
  keyboard: string | null;
  /** The session that line names when none is picked, as last told; null when no session gets the next text. */
  receiverTold: string | null;
}

const EMPTY: TelegramSessionState = {
  version: 1, enabled: false, receiveFiles: false, sendFiles: false, filesTold: false, enabledAt: 0, lang: null, allowed: [], chosen: null, chosenLabel: '', recent: [], nextId: 1, texts: {}, targets: {}, picker: null, greeted: false, keyboard: null, receiverTold: null,
};

const TEXTS_KEPT = 300;
const TARGETS_KEPT = 1000;

export class TelegramSessionStore extends TelegramStateFile<TelegramSessionState> {
  constructor(file: string, log: (message: string) => void) {
    super(file, EMPTY, log);
  }

  /** Texts stored by a version without files have none. */
  override async load(): Promise<void> {
    await super.load();
    for (const [id, text] of Object.entries(this.state.texts)) this.state.texts[id] = { ...text, files: text.files ?? [], album: text.album ?? null, albumAt: text.albumAt ?? 0, answersFile: text.answersFile ?? null };
  }

  /** The numbers count up, and an object lists them in that order. */
  protected override forgetOldest(): void {
    const { texts, targets } = this.state;
    const done = Object.values(texts).filter(({ state }) => state !== 'collecting' && state !== 'waiting' && state !== 'typing');
    for (const { id } of done.slice(0, Math.max(0, done.length - TEXTS_KEPT))) delete texts[id];
    const messages = Object.keys(targets);
    for (const id of messages.slice(0, Math.max(0, messages.length - TARGETS_KEPT))) delete targets[id];
  }
}
