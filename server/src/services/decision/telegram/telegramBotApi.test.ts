// FR-DEC-024 AC-7, SEC-DEC-005 AC-5: the Bot API call, with a fetch that answers from memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramBotApi } from './telegramBotApi.js';

const TOKEN = '1:SECRET';
const answering = (status: number, body: unknown) => (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as typeof fetch;

test('FR-DEC-024 AC-7: the result, the wait Telegram asks for and an answer that is not JSON are read', async () => {
  assert.deepEqual(await createTelegramBotApi(TOKEN, answering(200, { ok: true, result: { message_id: 7 } })).call('sendMessage'), { ok: true, result: { message_id: 7 } });
  assert.deepEqual(await createTelegramBotApi(TOKEN, answering(429, { ok: false, description: 'Too Many Requests', parameters: { retry_after: 7 } })).call('x'),
    { ok: false, status: 429, error: 'Too Many Requests', retryAfterMs: 7000 });
  assert.deepEqual(await createTelegramBotApi(TOKEN, answering(502, '<html>')).call('x'), { ok: false, status: 502, error: 'HTTP 502' });
});

test('SEC-DEC-005 AC-5: an error never carries the token', async () => {
  const failing = (async (url: string) => { throw new Error(`connect failed: ${url}`); }) as unknown as typeof fetch;
  const result = await createTelegramBotApi(TOKEN, failing).call('getMe');
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes('SECRET'), JSON.stringify(result));
});
