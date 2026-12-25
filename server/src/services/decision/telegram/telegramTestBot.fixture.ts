// A Telegram that answers from memory, for the tests of both features that share the bot.
import type { TelegramBotApi, TelegramResult } from './telegramBotApi.js';

export const CHAT = '4242';

export interface Call { method: string; body: Record<string, any> }

const DOWNLOAD_MAX = 20 * 1024 * 1024;

/** Telegram from memory: messages by id, updates handed out once, and failures on demand. */
export function fakeTelegram(now: () => number = Date.now) {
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
  const reply = new Map<number, Record<string, any>>();
  const files = new Map<string, { bytes: Uint8Array; path: string }>();
  const downloads: string[] = [];
  let gate: { opened: Promise<void>; open: () => void } | null = null;
  const failureOf = (method: string): TelegramResult<never> | undefined => {
    const found = failures.findIndex((entry) => entry.method === method);
    return found >= 0 ? failures.splice(found, 1)[0].result : undefined;
  };
  const push = (update: Record<string, unknown>) => { updates.push({ update_id: nextUpdate++, ...update }); wake?.(); };
  return {
    calls, messages, keyboards, of, updates,
    /** The reply_markup a message was sent with, buttons under the input field included. */
    markups: reply,
    /** The next request message arrives, but its answer does not. */
    loseAnswer: () => { lost += 1; },
    fail: (method: string, result: TelegramResult<never>) => { failures.push({ method, result }); },
    /** A file Telegram holds, as getFile and the download answer it. */
    file: (id: string, bytes: Uint8Array | string, path = `documents/${id}`) => { files.set(id, { bytes: typeof bytes === 'string' ? Buffer.from(bytes) : bytes, path }); },
    /** The paths downloaded so far. */
    downloads,
    /** Downloads begin but bring nothing until the returned function is called. */
    holdDownloads: () => {
      let open = () => {};
      const opened = new Promise<void>((resolve) => { open = () => { gate = null; resolve(); }; });
      gate = { opened, open };
      return open;
    },
    holding: () => gate !== null,
    press: (data: string, messageId: number, from = CHAT, chat = from) => push({ callback_query: { id: `cb${nextUpdate}`, from: { id: Number(from) }, message: { message_id: messageId, chat: { id: Number(chat) } }, data } }),
    pinned: (messageId: number, of: number) => push({ message: { message_id: messageId, from: { id: 111222, is_bot: true }, chat: { id: Number(CHAT) }, pinned_message: { message_id: of } } }),
    say: (text: string, options: { from?: string; replyTo?: number; sentAt?: number; media?: Record<string, unknown> } = {}) => {
      const id = nextMessage++;
      messages.set(id, text);
      push({ message: { message_id: id, from: { id: Number(options.from ?? CHAT) }, chat: { id: Number(options.from ?? CHAT) }, date: Math.floor((options.sentAt ?? now()) / 1000), ...(options.media ?? { text }), ...(options.replyTo ? { reply_to_message: { message_id: options.replyTo } } : {}) } });
      return id;
    },
    api: {
      call: async (method: string, request: Record<string, any> = {}, options: { signal?: AbortSignal } = {}): Promise<TelegramResult<any>> => {
        if (method !== 'getUpdates') calls.push({ method, body: request });
        const failure = failureOf(method);
        if (failure) return failure;
        if (method === 'getFile') {
          const held = files.get(request.file_id);
          if (!held) return { ok: false, status: 400, error: 'Bad Request: invalid file_id' };
          if (held.bytes.length > DOWNLOAD_MAX) return { ok: false, status: 400, error: 'Bad Request: file is too big' };
          return { ok: true, result: { file_id: request.file_id, file_path: held.path, file_size: held.bytes.length } };
        }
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
          if (request.reply_markup) reply.set(id, request.reply_markup);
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
          messages.set(request.message_id, request.rich_message?.markdown ?? request.text);
          keyboards.set(request.message_id, request.reply_markup?.inline_keyboard ?? []);
        }
        if (method === 'deleteMessage') messages.delete(request.message_id);
        return { ok: true, result: true };
      },
      download: async (filePath: string, options: { signal?: AbortSignal } = {}): Promise<TelegramResult<AsyncIterable<Uint8Array>>> => {
        downloads.push(filePath);
        const failure = failureOf('download');
        if (failure) return failure;
        const held = [...files.values()].find(({ path }) => path === filePath);
        if (!held) return { ok: false, status: 404, error: 'Not Found' };
        const { signal } = options;
        const waiting = gate?.opened;
        const lost = failureOf('download-body');
        return {
          ok: true,
          result: (async function* () {
            const half = Math.ceil(held.bytes.length / 2);
            yield held.bytes.subarray(0, half);
            if (waiting) await Promise.race([waiting, new Promise<void>((resolve) => { signal?.addEventListener('abort', () => resolve(), { once: true }); })]);
            if (lost || signal?.aborted) throw new Error('terminated');
            yield held.bytes.subarray(half);
          })(),
        };
      },
    } satisfies TelegramBotApi,
  };
}
