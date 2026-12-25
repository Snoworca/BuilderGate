// FR-TGS-001: a bot has one receiver, so the bridge that owns it hands what is not about decision requests to a second
// feature of the same chat. The bridge knows only these interfaces.
import type { TelegramResult, TelegramUpload } from './telegramBotApi.js';

export interface TelegramHeard {
  message_id: number;
  /** Seconds since 1970. */
  date?: number;
  from?: { id: number };
  chat: { id: number };
  text?: string;
  caption?: string;
  photo?: TelegramHeardFile[];
  document?: TelegramHeardFile;
  video?: TelegramHeardFile;
  audio?: TelegramHeardFile;
  media_group_id?: string;
  reply_to_message?: { message_id: number };
  pinned_message?: { message_id: number };
}

/** A size of a photo, or another file, as Telegram names it. */
export interface TelegramHeardFile { file_id?: string; file_name?: string; file_size?: number; width?: number; height?: number }

export interface TelegramCommand { command: string; description: string }

/** What Telegram shows after a press: a warning to close, or a line that goes away by itself. */
export interface TelegramButtonAnswer { text: string; alert: boolean }

export interface TelegramCallOptions {
  /** Gives up on an answer that does not come. */
  signal?: AbortSignal;
  /** Asked right before every try: false when the call is not wanted any more. */
  wanted?: () => boolean;
}

/** The connected chat; the chat number is filled in, and a call waits when Telegram asks to. */
export interface TelegramChatPort {
  call<T>(method: string, body: Record<string, unknown>, options?: TelegramCallOptions): Promise<TelegramResult<T>>;
  /** A call that carries a file. */
  upload<T>(method: string, body: Record<string, unknown>, file: TelegramUpload, options?: TelegramCallOptions): Promise<TelegramResult<T>>;
  /** The bytes of the file getFile named; reading them throws when they do not come to the end. */
  download(filePath: string, options?: TelegramCallOptions): Promise<TelegramResult<AsyncIterable<Uint8Array>>>;
}

export interface TelegramSideChat {
  enabled(): boolean;
  commands(): TelegramCommand[];
  attach(port: TelegramChatPort): void;
  /** Resolves when nothing more is said through the port. */
  detach(): Promise<void>;
  /** The bot or the chat changed: message numbers and texts of the old one mean nothing now. */
  forgetChat(): Promise<void>;
  isButton(data: string): boolean;
  /** openPrompt: the request whose input prompt is open and was not answered by this message. */
  hear(message: TelegramHeard, openPrompt: string | null): Promise<void>;
  press(data: string, messageId: number): Promise<TelegramButtonAnswer | null>;
  settled(): Promise<void>;
}

export interface TelegramConnection { state: 'off' | 'connecting' | 'connected' | 'error'; error: string | null }

/** What the second feature asks of the bridge. */
export interface TelegramLink {
  /** The first setting without which nothing can be received, or null. */
  missing(): 'botToken' | 'chatId' | null;
  connection(): TelegramConnection;
  /** The bot and the chat answer; an earlier message that could not be sent does not count. */
  receiving(): boolean;
  /** Connects again with what is switched on now. */
  reconnect(): Promise<void>;
}
