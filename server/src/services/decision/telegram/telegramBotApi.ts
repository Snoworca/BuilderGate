// FR-DEC-024 AC-7, SEC-DEC-005 AC-5: one call of the Telegram Bot API. A result never carries the bot token.
export type TelegramResult<T> =
  | { ok: true; result: T }
  /** status 0: no answer came. retryAfterMs: how long Telegram asks to wait. */
  | { ok: false; status: number; error: string; retryAfterMs?: number };

interface CallOptions { signal?: AbortSignal; timeoutMs?: number }

export interface TelegramBotApi {
  call<T = unknown>(method: string, body?: Record<string, unknown>, options?: CallOptions): Promise<TelegramResult<T>>;
  /** The bytes of the file getFile named; reading them throws when they do not come to the end. */
  download(filePath: string, options?: CallOptions): Promise<TelegramResult<AsyncIterable<Uint8Array>>>;
}

const TIMEOUT_MS = 15_000;
/** Up to 20 MB over a slow line. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** An edit that changed nothing is refused, though the message shows what it should. */
export const isUnchanged = (error: string): boolean => /not modified/i.test(error);
/** The message was deleted or is too old: it can never be edited again. */
export const isMessageLost = (error: string): boolean => /message to edit not found|message can't be edited/i.test(error);
/** Telegram read the call and will not take this text; an unknown chat or message is another matter. */
export const isRefusedText = (result: TelegramResult<unknown>): boolean =>
  !result.ok && (result.status === 400 || result.status === 413) && !isUnchanged(result.error) && !isMessageLost(result.error) && !/chat not found/i.test(result.error);

export function createTelegramBotApi(token: string, fetchFn: typeof fetch = fetch): TelegramBotApi {
  const redact = (text: string) => text.split(token).join('[redacted]');
  const until = ({ signal, timeoutMs }: CallOptions, usual: number): AbortSignal => {
    const timeout = AbortSignal.timeout(timeoutMs ?? usual);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };
  const refused = (response: Response, answer: Answer | null): TelegramResult<never> => {
    const wait = answer?.parameters?.retry_after;
    return {
      ok: false,
      status: response.status,
      error: redact(typeof answer?.description === 'string' ? answer.description : `HTTP ${response.status}`),
      ...(typeof wait === 'number' ? { retryAfterMs: wait * 1000 } : {}),
    };
  };
  const answerOf = (response: Response) => response.json().catch(() => null) as Promise<Answer | null>;
  return {
    async call<T>(method: string, body: Record<string, unknown> = {}, options: CallOptions = {}): Promise<TelegramResult<T>> {
      try {
        const response = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=UTF-8' },
          body: JSON.stringify(body),
          signal: until(options, TIMEOUT_MS),
        });
        const answer = await answerOf(response);
        return response.ok && answer?.ok === true ? { ok: true, result: answer.result as T } : refused(response, answer);
      } catch (error) {
        return { ok: false, status: 0, error: redact(error instanceof Error ? error.message : String(error)) };
      }
    },

    // @req FR-TGS-006 AC-2
    // @req SEC-TGS-001 AC-8
    async download(filePath: string, options: CallOptions = {}): Promise<TelegramResult<AsyncIterable<Uint8Array>>> {
      try {
        const address = filePath.split('/').map(encodeURIComponent).join('/');
        const response = await fetchFn(`https://api.telegram.org/file/bot${token}/${address}`, { signal: until(options, DOWNLOAD_TIMEOUT_MS) });
        if (!response.ok || !response.body) return refused(response, await answerOf(response));
        return { ok: true, result: response.body };
      } catch {
        // The message of the error may hold the address, which names the file.
        return { ok: false, status: 0, error: 'the download did not begin' };
      }
    },
  };
}

interface Answer { ok?: boolean; result?: unknown; description?: unknown; parameters?: { retry_after?: unknown } }
