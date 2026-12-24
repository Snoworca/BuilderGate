// IR-DEC-009 AC-4 AC-5: the Telegram part of the decision card, under jsdom with the server calls faked.
// Runs through test:unit:terminal-view-behavior (tsx + module mocks).
// @req IR-DEC-009
import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const off = { enabled: false, botTokenSet: false, botTokenHint: '', chatId: '', connection: { state: 'off', error: null as string | null } };
let state = structuredClone(off);
let refuse: Error | null = null;
const saved: Array<Record<string, unknown>> = [];
const tested: Array<Record<string, unknown>> = [];
mock.module('../../src/services/api.ts', {
  namedExports: {
    decisionTelegramApi: {
      get: async () => structuredClone(state),
      saveSettings: async (update: Record<string, unknown>) => {
        saved.push(update);
        if (refuse) throw refuse;
        state = {
          enabled: (update.enabled as boolean | undefined) ?? state.enabled,
          botTokenSet: update.clearBotToken === true ? false : state.botTokenSet || Boolean(update.botToken),
          botTokenHint: update.botToken ? `●●●●${String(update.botToken).slice(-4)}` : state.botTokenHint,
          chatId: (update.chatId as string | undefined) ?? state.chatId,
          connection: { state: update.enabled ? 'connected' : 'off', error: null },
        };
        return structuredClone(state);
      },
      test: async (values: Record<string, unknown>) => { tested.push(values); return { ok: false, error: 'chat not found' }; },
    },
  },
});

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionTelegramForm } = await import('../../src/components/Settings/DecisionTelegramForm.tsx');

/** A failed test does not reach its own unmount, and a form left polling keeps the run from ending. */
let unmountLast = async () => {};
afterEach(() => unmountLast());

async function render(initial: typeof off) {
  state = structuredClone(initial);
  refuse = null;
  saved.length = 0;
  tested.length = 0;
  document.body.innerHTML = '';
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  unmountLast = async () => act(async () => { root.unmount(); });
  await act(async () => { root.render(React.createElement(DecisionTelegramForm)); });
  const get = <T extends HTMLElement>(id: string) => container.querySelector(`[data-testid="decision-telegram-${id}"]`) as T;
  return {
    container, get,
    type: async (id: string, value: string) => act(async () => {
      const input = get<HTMLInputElement>(id);
      Object.getOwnPropertyDescriptor((document.defaultView as Window & typeof globalThis).HTMLInputElement.prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new (document.defaultView as Window & typeof globalThis).Event('input', { bubbles: true }));
    }),
    click: async (id: string) => act(async () => { get(id).click(); }),
    unmount: unmountLast,
  };
}

test('IR-DEC-009 AC-4: the form says the content goes through Telegram, hides the token and saves what was typed', async () => {
  const form = await render(off);
  assert.ok(form.container.textContent?.includes(en['settings.decision.telegram.notice']));
  assert.equal(form.get<HTMLInputElement>('token').type, 'password');
  assert.equal(form.get<HTMLInputElement>('enabled').checked, false, 'off until the user turns it on');
  await form.click('enabled');
  await form.type('token', ' 1:TOKEN-abcd ');
  await form.type('chat', '42');
  await form.click('save');
  assert.deepEqual(saved, [{ enabled: true, botToken: '1:TOKEN-abcd', chatId: '42', lang: 'en' }]);
  assert.equal(form.get<HTMLInputElement>('token').value, '', 'the token does not stay on the screen');
  assert.ok(form.container.textContent?.includes('●●●●abcd'));
  assert.equal(form.get('connection').textContent, en['settings.decision.telegram.connected']);
  await form.unmount();
});

test('IR-DEC-009 AC-3 AC-5: the test uses the typed values, and a second receiver of the bot is named', async () => {
  const form = await render({ enabled: true, botTokenSet: true, botTokenHint: '●●●●abcd', chatId: '42', connection: { state: 'error', error: 'Conflict: terminated by other getUpdates request' } });
  assert.ok(form.get('connection').textContent?.includes('Conflict: terminated by other getUpdates request'));
  assert.ok(form.get('connection').textContent?.includes(en['settings.decision.telegram.otherReceiver']));
  await form.click('test');
  assert.deepEqual(tested, [{ botToken: '', chatId: '42', lang: 'en' }]);
  assert.ok(form.container.textContent?.includes('chat not found'));
  await form.unmount();
});

test('IR-DEC-009 AC-2 AC-4: a refused save says why and keeps what was typed; clearing the token turns answering off', async () => {
  const form = await render({ enabled: true, botTokenSet: true, botTokenHint: '●●●●abcd', chatId: '42', connection: { state: 'connected', error: null } });
  await form.type('chat', '-100');
  assert.equal(form.get<HTMLButtonElement>('save').disabled, true, 'a group chat cannot be used');
  assert.ok(form.container.textContent?.includes(en['settings.decision.telegram.chatInvalid']));
  await form.type('chat', '43');
  refuse = new Error('server is away');
  await form.click('save');
  assert.ok(form.container.textContent?.includes('server is away'));
  assert.equal(form.get<HTMLInputElement>('chat').value, '43');
  refuse = null;
  await form.click('clear');
  assert.deepEqual(saved.at(-1), { enabled: false, clearBotToken: true });
  assert.equal(form.get<HTMLInputElement>('enabled').checked, false);
  assert.equal(form.get<HTMLInputElement>('chat').value, '43', 'other edits stay');
  await form.unmount();
});

test('IR-DEC-009 AC-5: an error that comes after the connection was made shows without opening the page again', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const form = await render({ enabled: true, botTokenSet: true, botTokenHint: '●●●●abcd', chatId: '42', connection: { state: 'connected', error: null } });
  state.connection = { state: 'error', error: 'Conflict: terminated by other getUpdates request' };
  await act(async () => { t.mock.timers.tick(10_000); });
  assert.match(form.get('connection').className, /fail/);
  await form.unmount();
});

test('IR-DEC-009 AC-4: deleting the token that fails after a save shows the error without Saved', async () => {
  const form = await render({ enabled: true, botTokenSet: true, botTokenHint: '●●●●abcd', chatId: '42', connection: { state: 'connected', error: null } });
  await form.click('save');
  assert.ok(form.container.textContent?.includes(en['usage.form.saved']));
  refuse = new Error('server is away');
  await form.click('clear');
  assert.ok(form.container.textContent?.includes('server is away'));
  assert.equal(form.container.textContent?.includes(en['usage.form.saved']), false);
  await form.unmount();
});
