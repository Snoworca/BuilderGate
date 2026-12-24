// FR-DEC-024 AC-7, SEC-DEC-005 AC-5: one call of the Telegram Bot API. A result never carries the bot token.
export type TelegramResult<T> =
  | { ok: true; result: T }
  /** status 0: no answer came. retryAfterMs: how long Telegram asks to wait. */
  | { ok: false; status: number; error: string; retryAfterMs?: number };

export interface TelegramBotApi {
  call<T = unknown>(method: string, body?: Record<string, unknown>, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<TelegramResult<T>>;
}

const TIMEOUT_MS = 15_000;

/** An edit that changed nothing is refused, though the message shows what it should. */
export const isUnchanged = (error: string): boolean => /not modified/i.test(error);
/** The message was deleted or is too old: it can never be edited again. */
export const isMessageLost = (error: string): boolean => /message to edit not found|message can't be edited/i.test(error);
/** Telegram read the call and will not take this text; an unknown chat or message is another matter. */
export const isRefusedText = (result: TelegramResult<unknown>): boolean =>
  !result.ok && (result.status === 400 || result.status === 413) && !isUnchanged(result.error) && !isMessageLost(result.error) && !/chat not found/i.test(result.error);

export function createTelegramBotApi(token: string, fetchFn: typeof fetch = fetch): TelegramBotApi {
  const redact = (text: string) => text.split(token).join('[redacted]');
  return {
    async call<T>(method: string, body: Record<string, unknown> = {}, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<TelegramResult<T>> {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
      try {
        const response = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=UTF-8' },
          body: JSON.stringify(body),
          signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        });
        const answer = await response.json().catch(() => null) as { ok?: boolean; result?: T; description?: unknown; parameters?: { retry_after?: unknown } } | null;
        if (response.ok && answer?.ok === true) return { ok: true, result: answer.result as T };
        const wait = answer?.parameters?.retry_after;
        return {
          ok: false,
          status: response.status,
          error: redact(typeof answer?.description === 'string' ? answer.description : `HTTP ${response.status}`),
          ...(typeof wait === 'number' ? { retryAfterMs: wait * 1000 } : {}),
        };
      } catch (error) {
        return { ok: false, status: 0, error: redact(error instanceof Error ? error.message : String(error)) };
      }
    },
  };
}
