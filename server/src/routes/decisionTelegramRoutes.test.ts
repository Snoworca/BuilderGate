// IR-DEC-009, FR-DEC-024 AC-1: the REST surface of Telegram answering, served over withLocalHttpServer's pipe or socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { ScreenActivity } from '../services/decision/telegram/screenActivity.js';
import { TelegramSettingsError } from '../services/decision/telegram/TelegramDecisionBridge.js';
import { createDecisionTelegramRoutes } from './decisionTelegramRoutes.js';

async function withRoutes(run: (req: (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>, calls: unknown[], activity: ScreenActivity, clock: { now: number }) => Promise<void>) {
  const calls: unknown[] = [];
  const clock = { now: 1_000_000 };
  const activity = new ScreenActivity(() => clock.now);
  const app = express();
  app.use(express.json());
  app.use('/api/decision-telegram', createDecisionTelegramRoutes({
    getState: () => ({ enabled: false, botTokenSet: false, botTokenHint: '', chatId: '', connection: { state: 'off', error: null } }),
    updateSettings: async (input) => {
      calls.push(input);
      if (input.chatId === '-1') throw new TelegramSettingsError('chatId');
    },
    testMessage: async (typed) => { calls.push(typed); return { ok: false, error: 'chat not found' }; },
  }, activity, {
    getState: () => ({ enabled: false, receiveFiles: false, sendFiles: false, connection: { state: 'off', error: null }, ready: true, sessions: [] }),
    updateSettings: async (input) => {
      calls.push(input);
      if (input.enabled === true) throw new TelegramSettingsError('botToken');
    },
  }));
  await withLocalHttpServer(app, async (fixture) => {
    await run(async (method, path, body) => {
      const response = await fixture.request({ method, path: `/api/decision-telegram${path}`, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.statusCode, json: response.body ? JSON.parse(response.body) : null };
    }, calls, activity, clock);
  });
}

test('IR-DEC-009 AC-1 AC-2: GET answers the state; PUT stores and answers it, and a refused field is named', async () => {
  await withRoutes(async (req, calls) => {
    assert.equal((await req('GET', '')).json.connection.state, 'off');
    const saved = await req('PUT', '/settings', { chatId: '42' });
    assert.deepEqual([saved.status, saved.json.enabled, calls], [200, false, [{ chatId: '42' }]]);
    const refused = await req('PUT', '/settings', { chatId: '-1' });
    assert.deepEqual([refused.status, refused.json.error.details.field], [400, 'chatId']);
  });
});

test('IR-DEC-009 AC-3: a failed test message is an answer, not an error', async () => {
  await withRoutes(async (req, calls) => {
    const tested = await req('POST', '/test', { botToken: 't', chatId: '1' });
    assert.deepEqual([tested.status, tested.json, calls], [200, { ok: false, error: 'chat not found' }, [{ botToken: 't', chatId: '1' }]]);
  });
});

test('FR-DEC-024 AC-1 AC-2: a report says that a screen is in use for two minutes', async () => {
  await withRoutes(async (req, _calls, activity, clock) => {
    assert.equal(activity.watching(), false, 'no report yet');
    assert.equal((await req('POST', '/activity')).status, 204);
    clock.now += 2 * 60_000 - 1;
    assert.equal(activity.watching(), true);
    clock.now += 1;
    assert.equal(activity.watching(), false);
  });
});

test('IR-TGS-001 AC-1 AC-2: the session chat has its own settings, and a missing token is named', async () => {
  await withRoutes(async (req, calls) => {
    const state = { enabled: false, receiveFiles: false, sendFiles: false, connection: { state: 'off', error: null }, ready: true, sessions: [] };
    assert.deepEqual((await req('GET', '/session-chat')).json, state);
    const saved = await req('PUT', '/session-chat', { allowed: ['a'], lang: 'ko', receiveFiles: true, sendFiles: true });
    assert.deepEqual([saved.status, saved.json, calls], [200, state, [{ allowed: ['a'], lang: 'ko', receiveFiles: true, sendFiles: true }]]);
    const refused = await req('PUT', '/session-chat', { enabled: true });
    assert.deepEqual([refused.status, refused.json.error.code, refused.json.error.details.field], [400, 'INVALID_INPUT', 'botToken']);
  });
});
