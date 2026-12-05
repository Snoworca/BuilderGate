// FR-MSG-026 AC-5 AC-6, FR-MSG-027 AC-7: the Messenger card of the Settings page loads and saves the messenger settings
// through /api/messenger/settings, and its switch shows the move suggestion again; the contacts dialog saves the
// webhook through the same patch. Rendered under jsdom; run with tsx and the asset stub loader (test:unit:messenger-dom).
// Elements are never handed to assert: their text and flags are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { React, act, cleanupAll, render, settle, stateOf, type } from './msgrDomHarness.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { MessengerCard } = await import('../../src/components/Settings/MessengerCard.tsx');
const { ContactsDialog } = await import('../../src/components/Messenger/ContactsDialog.tsx');
const { messengerApi } = await import('../../src/services/api.ts');

let stored = { hasWebhook: false, hideMoveSuggestion: true };
let requests: string[] = [];
let refuse = false;
let restore = () => {};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test.beforeEach(() => {
  stored = { hasWebhook: false, hideMoveSuggestion: true };
  requests = [];
  refuse = false;
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url}${init?.body ? ` ${String(init.body)}` : ''}`);
    if (url.endsWith('/api/messenger/settings')) {
      if (method === 'GET') return json({ ok: true, ...stored });
      if (refuse) return json({ ok: false, code: 'VALIDATION_ERROR', fieldErrors: { hideMoveSuggestion: 'true or false' } }, 400);
      const patch = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if ('hideMoveSuggestion' in patch) stored = { ...stored, hideMoveSuggestion: patch.hideMoveSuggestion === true };
      if ('webhookUrl' in patch) stored = { ...stored, hasWebhook: patch.webhookUrl !== '' };
      return json({ ok: true, ...stored });
    }
    if (url.endsWith('/api/messenger/lan')) return json({ ok: true, receiving: false });
    return json({ ok: true });
  }) as typeof fetch;
  restore = () => { globalThis.fetch = previous; };
});
test.afterEach(async () => { await cleanupAll(); restore(); });

const moveSwitch = () => document.querySelector<HTMLInputElement>('[data-testid="settings-messenger-move-suggestion"]');

// @req FR-MSG-026 AC-5
test('FR-MSG-026 AC-5: the Messenger card loads its switch from GET /api/messenger/settings', async () => {
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  const card = document.querySelector<HTMLElement>('[data-settings-card="messenger"]');
  assert.equal(card !== null, true, 'the card is drawn with its search id');
  assert.equal(card?.querySelector('h3')?.textContent, en['settings.messenger.title']);
  assert.equal(requests.filter((request) => request === 'GET /api/messenger/settings').length, 1);
  assert.equal(moveSwitch() !== null, true, 'the switch is there');
  assert.equal(moveSwitch()?.checked, false, 'hidden on the server: "suggest moving" is off');
  assert.equal(card?.textContent?.includes(en['settings.messenger.moveSuggestion'] ?? '(missing key)'), true);
});

// @req FR-MSG-027 AC-7 FR-MSG-026 AC-5
test('FR-MSG-027 AC-7: turning the switch on saves {hideMoveSuggestion: false} at once', async () => {
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  await act(async () => { moveSwitch()!.click(); });
  await settle(20);
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), ['PATCH /api/messenger/settings {"hideMoveSuggestion":false}']);
  assert.equal(moveSwitch()?.checked, true, 'the switch follows the saved answer');
  assert.equal(stored.hideMoveSuggestion, false);
});

// @req FR-MSG-026 AC-5
test('FR-MSG-026 AC-5: a refused save puts the switch back and shows the reason', async () => {
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  refuse = true;
  await act(async () => { moveSwitch()!.click(); });
  await settle(20);
  assert.equal(moveSwitch()?.checked, false, 'the switch shows what is stored');
  assert.equal(document.querySelector('[data-settings-card="messenger"] [role="alert"]') !== null, true, 'the error is shown');
});

// @req FR-MSG-026 AC-6
test('FR-MSG-026 AC-6: the contacts dialog saves the webhook as {webhookUrl} through the one settings patch', async () => {
  assert.equal('setWebhook' in messengerApi, false, 'no second settings entry point in the browser');
  assert.equal(typeof messengerApi.patchSettings, 'function');
  assert.equal(typeof messengerApi.settings, 'function');
  await render(React.createElement(ContactsDialog, { state: stateOf([]), onClose: () => undefined, onChanged: () => undefined }));
  await settle(20);
  await type(document.querySelector<HTMLInputElement>('#msgr-webhook')!, 'https://chat.example/hook');
  const save = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === en['common.save'] && !button.disabled);
  assert.equal(save !== undefined, true, 'the save button is enabled');
  await act(async () => { save!.click(); });
  await settle(20);
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), ['PATCH /api/messenger/settings {"webhookUrl":"https://chat.example/hook"}']);
  assert.equal(document.body.textContent?.includes(en['messenger.webhook.set'] ?? '(missing key)'), true, 'the dialog shows the webhook as set');
});
