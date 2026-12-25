// FR-DEC-024 AC-7, SEC-DEC-005 AC-5: the Bot API call, with a fetch that answers from memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramBotApi } from './telegramBotApi.js';
import { CHAT, fakeTelegram } from './telegramTestBot.fixture.js';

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

const textOf = async (stream: AsyncIterable<Uint8Array>) => { const parts: Uint8Array[] = []; for await (const part of stream) parts.push(part); return Buffer.concat(parts).toString(); };

test('FR-TGS-006 AC-2: a file is read from the file address of the bot, and an answer that refuses it is read like any other', async () => {
  const asked: string[] = [];
  const serving = (async (url: string) => { asked.push(url); return new Response('the bytes'); }) as unknown as typeof fetch;
  const got = await createTelegramBotApi(TOKEN, serving).download('documents/a b#1.pdf');
  assert.ok(got.ok);
  assert.equal(await textOf(got.result), 'the bytes');
  assert.deepEqual(asked, [`https://api.telegram.org/file/bot${TOKEN}/documents/a%20b%231.pdf`]);
  assert.deepEqual(await createTelegramBotApi(TOKEN, answering(429, { ok: false, description: 'Too Many Requests', parameters: { retry_after: 3 } })).download('x'),
    { ok: false, status: 429, error: 'Too Many Requests', retryAfterMs: 3000 });
  assert.deepEqual(await createTelegramBotApi(TOKEN, answering(404, 'gone')).download('x'), { ok: false, status: 404, error: 'HTTP 404' });
});

test('SEC-TGS-001 AC-8: a failed download carries neither the token nor the address of the file', async () => {
  const failing = (async (url: string) => { throw new Error(`connect failed: ${url}`); }) as unknown as typeof fetch;
  const result = await createTelegramBotApi(TOKEN, failing).download('documents/plan.pdf');
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|plan\.pdf/);
});

test('FR-TGS-007 AC-1: a file goes out as a form with its name and type, beside the fields of the message', async () => {
  const telegram = fakeTelegram();
  telegram.file('f', 'held by Telegram');
  const api = createTelegramBotApi(TOKEN, telegram.fetch);
  const sent = await api.upload<{ message_id: number }>('sendDocument', { chat_id: CHAT, caption: '이름', disable_notification: true, reply_parameters: { message_id: 7 } },
    { field: 'document', name: '성능 "보고서".html', type: 'text/html', bytes: Buffer.from('<h1>한글</h1>') });
  assert.ok(sent.ok && sent.result.message_id > 0);
  const { body } = telegram.of('sendDocument')[0];
  assert.deepEqual([body.caption, body.disable_notification, body.reply_parameters], ['이름', true, { message_id: 7 }]);
  assert.deepEqual([body.file.field, body.file.name, body.file.type, body.file.bytes.toString()], ['document', '성능 "보고서".html', 'text/html', '<h1>한글</h1>']);
  const found = await api.call<{ file_path: string }>('getFile', { file_id: 'f' });
  assert.ok(found.ok);
  const got = await api.download(found.result.file_path);
  assert.ok(got.ok);
  assert.equal(await textOf(got.result), 'held by Telegram');
  assert.deepEqual(await createTelegramBotApi(TOKEN, answering(429, { ok: false, description: 'Too Many Requests', parameters: { retry_after: 2 } })).upload('sendPhoto', {}, { field: 'photo', name: 'a', type: 'b', bytes: new Uint8Array(1) }),
    { ok: false, status: 429, error: 'Too Many Requests', retryAfterMs: 2000 });
});
