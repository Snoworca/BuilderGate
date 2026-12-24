// A Telegram that answers from memory, for the tests of both features that share the bot.
import type { TelegramResult } from './telegramBotApi.js';

export const CHAT = '4242';

export interface Call { method: string; body: Record<string, any> }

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
  const push = (update: Record<string, unknown>) => { updates.push({ update_id: nextUpdate++, ...update }); wake?.(); };
  return {
    calls, messages, keyboards, of, updates,
    /** The reply_markup a message was sent with, buttons under the input field included. */
    markups: reply,
    /** The next request message arrives, but its answer does not. */
    loseAnswer: () => { lost += 1; },
    fail: (method: string, result: TelegramResult<never>) => { failures.push({ method, result }); },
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
    },
  };
}
