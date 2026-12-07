// FR-MSG-026 AC-5 AC-6, FR-MSG-027 AC-7: the Messenger card of the Settings page loads and saves the messenger settings
// through /api/messenger/settings, and its switch shows the move suggestion again; the contacts dialog saves the
// webhook through the same patch. Rendered under jsdom; run with tsx and the asset stub loader (test:unit:messenger-dom).
// Elements are never handed to assert: their text and flags are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { React, act, assertAbsent, cleanupAll, render, settle, stateOf, type } from './msgrDomHarness.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { MessengerCard } = await import('../../src/components/Settings/MessengerCard.tsx');
const { ContactsDialog } = await import('../../src/components/Messenger/ContactsDialog.tsx');
const { messengerApi } = await import('../../src/services/api.ts');

const MiB = 1_048_576;
type StorageView = Record<string, unknown>;
const readyStorage = (): StorageView => ({ state: 'ready', filesDir: '/data/messenger/files', logsDir: '/data/messenger', usedBytes: 5 * MiB });
let stored: { hasWebhook: boolean; hideMoveSuggestion: boolean; maxFileBytes: number; storageLimitBytes: number; storage: StorageView; agentDownloadDir?: string } = {
  hasWebhook: false, hideMoveSuggestion: true, maxFileBytes: 25 * MiB, storageLimitBytes: 1024 * MiB, storage: readyStorage(),
};
let requests: string[] = [];
let refuse = false;
/** What the next PATCH of a directory answers, and what the GET after it shows. */
let moveAnswer: StorageView | null = null;
let afterMove: StorageView | null = null;
let moved = false;
let restore = () => {};
/** How long a PATCH waits before it answers. */
let patchDelayMs = 0;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test.beforeEach(() => {
  stored = { hasWebhook: false, hideMoveSuggestion: true, maxFileBytes: 25 * MiB, storageLimitBytes: 1024 * MiB, storage: readyStorage() };
  requests = [];
  refuse = false;
  moveAnswer = null;
  afterMove = null;
  moved = false;
  patchDelayMs = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url}${init?.body ? ` ${String(init.body)}` : ''}`);
    if (url.endsWith('/api/messenger/settings/storage/retry')) {
      stored = { ...stored, storage: readyStorage() };
      return json({ ok: true, ...stored });
    }
    if (url.endsWith('/api/messenger/settings')) {
      if (method === 'PATCH' && patchDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, patchDelayMs));
      if (method === 'GET') {
        if (afterMove !== null && moved) stored = { ...stored, storage: afterMove };
        return json({ ok: true, ...stored });
      }
      if (refuse) return json({ ok: false, code: 'VALIDATION_ERROR', fieldErrors: { hideMoveSuggestion: 'true or false' } }, 400);
      const patch = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if ('filesDir' in patch && moveAnswer !== null) {
        stored = { ...stored, storage: moveAnswer };
        moved = true;
        return json({ ok: true, ...stored, move: { kind: 'files', state: 'copying' } });
      }
      if (typeof patch.storageLimitBytes === 'number') stored = { ...stored, storageLimitBytes: patch.storageLimitBytes };
      if (typeof patch.maxFileBytes === 'number') stored = { ...stored, maxFileBytes: patch.maxFileBytes };
      if ('hideMoveSuggestion' in patch) stored = { ...stored, hideMoveSuggestion: patch.hideMoveSuggestion === true };
      if ('webhookUrl' in patch) stored = { ...stored, hasWebhook: patch.webhookUrl !== '' };
      if (typeof patch.agentDownloadDir === 'string') stored = { ...stored, agentDownloadDir: patch.agentDownloadDir };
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

const field = (id: string) => document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);
const cardText = () => document.querySelector('[data-settings-card="messenger"]')?.textContent ?? '';
const fill = (template: string | undefined, params: Record<string, string>) =>
  Object.entries(params).reduce((text, [key, value]) => text.replaceAll(`{${key}}`, value), template ?? '(missing key)');

async function commitNumber(input: HTMLInputElement, value: string): Promise<void> {
  await type(input, value);
  // A browser fires blur and then focusout when focus leaves; React's onBlur listens to focusout.
  const view = document.defaultView as Window & typeof globalThis;
  await act(async () => {
    input.dispatchEvent(new view.FocusEvent('blur'));
    input.dispatchEvent(new view.FocusEvent('focusout', { bubbles: true }));
  });
  await settle(20);
}

// @req FR-MSG-029 AC-8 AC-10
test('FR-MSG-029 AC-8 AC-10: the card shows the storage limit with the space used now and the largest file', async () => {
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  assert.equal(field('settings-messenger-storage-limit')?.value, '1024');
  assert.equal(field('settings-messenger-max-file')?.value, '25');
  const usage = document.querySelector('[data-testid="settings-messenger-storage-usage"]')?.textContent ?? '';
  assert.equal(usage.includes('5'), true, usage);
  assert.equal(usage.includes('1'), true, usage);
  assert.equal(cardText().includes(en['settings.messenger.storageLimit'] ?? '(missing key)'), true);
  assert.equal(cardText().includes(en['settings.messenger.maxFile'] ?? '(missing key)'), true);
});

// @req FR-MSG-029 AC-7 AC-10
test('FR-MSG-029 AC-7 AC-10: a new storage limit or largest file is saved in bytes when the field is left', async () => {
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  await commitNumber(field('settings-messenger-storage-limit')!, '2048');
  await commitNumber(field('settings-messenger-max-file')!, '50');
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), [
    `PATCH /api/messenger/settings {"storageLimitBytes":${2048 * MiB}}`,
    `PATCH /api/messenger/settings {"maxFileBytes":${50 * MiB}}`,
  ]);
  assert.equal(field('settings-messenger-storage-limit')?.value, '2048');
});

// @req FR-MSG-030 AC-1 AC-12 AC-8
test('FR-MSG-030 AC-1 AC-12 AC-8: a new files folder starts a move, the card draws its progress and then the old path line', async () => {
  moveAnswer = { ...readyStorage(), move: { kind: 'files', state: 'copying', copiedBytes: 2 * MiB, totalBytes: 5 * MiB } };
  afterMove = { ...readyStorage(), filesDir: '/mnt/big/files', lastMove: { kind: 'files', state: 'done', from: '/data/messenger/files', to: '/mnt/big/files' } };
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  assert.equal(field('settings-messenger-files-dir')?.value, '/data/messenger/files');
  assert.equal(field('settings-messenger-logs-dir')?.value, '/data/messenger', 'both folders can be edited');
  await type(field('settings-messenger-files-dir')!, '/mnt/big/files');
  const move = document.querySelector<HTMLButtonElement>('[data-testid="settings-messenger-files-dir-move"]');
  await act(async () => { move!.click(); });
  await settle(20);
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), ['PATCH /api/messenger/settings {"filesDir":"/mnt/big/files"}']);
  const bar = document.querySelector('[data-settings-card="messenger"] [role="progressbar"]');
  assert.equal(bar?.getAttribute('aria-valuenow'), '2', 'copied MiB');
  assert.equal(bar?.getAttribute('aria-valuemax'), '5', 'total MiB');
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
  await settle(20);
  assertAbsent(document.querySelector('[data-settings-card="messenger"] [role="progressbar"]'), 'the bar is gone at the end');
  const result = document.querySelector('[data-testid="settings-messenger-move-result"]')?.textContent ?? '';
  assert.equal(result, fill(en['settings.messenger.moveDone'], { from: '/data/messenger/files' }));
});

// @req FR-MSG-030 AC-15 AC-16
test('FR-MSG-030 AC-15 AC-16: with settings.json unreadable the folders stay empty instead of showing a default path', async () => {
  stored = { ...stored, storage: { state: 'storage-unavailable', usedBytes: 0, reason: 'SETTINGS_UNREADABLE', path: '/data/messenger/settings.json' } };
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  const alert = document.querySelector('[data-testid="settings-messenger-storage-unavailable"]')?.textContent ?? '';
  assert.equal(alert.includes('/data/messenger/settings.json'), true, alert);
  assert.equal(alert.includes(en['settings.messenger.dirReason.SETTINGS_UNREADABLE'] ?? '(missing key)'), true, alert);
  assert.equal(field('settings-messenger-files-dir')?.value, '', 'the files folder is unknown');
  assert.equal(field('settings-messenger-logs-dir')?.value, '', 'the logs folder is unknown');
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="settings-messenger-files-dir-move"]')?.disabled, true, 'nothing to choose yet');
  await type(field('settings-messenger-files-dir')!, '/mnt/found');
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="settings-messenger-files-dir-move"]')?.disabled, false, 'a typed folder can be chosen');
});

// @req FR-MSG-030 AC-16
test('FR-MSG-030 AC-16: a missing store shows its path and reason and offers to try again or choose the folder again', async () => {
  stored = { ...stored, storage: { state: 'storage-unavailable', filesDir: '/mnt/gone', logsDir: '/data/messenger', usedBytes: 0, reason: 'MISSING', path: '/mnt/gone' } };
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  const alert = document.querySelector('[data-testid="settings-messenger-storage-unavailable"]')?.textContent ?? '';
  assert.equal(alert.includes('/mnt/gone'), true, alert);
  assert.equal(alert.includes(en['settings.messenger.dirReason.MISSING'] ?? '(missing key)'), true, alert);
  assert.equal(document.querySelector('[data-testid="settings-messenger-files-dir-move"]')?.textContent, en['settings.messenger.choose'], 'choose the folder again');
  const retry = document.querySelector<HTMLButtonElement>('[data-testid="settings-messenger-storage-retry"]');
  await act(async () => { retry!.click(); });
  await settle(20);
  assert.equal(requests.includes('POST /api/messenger/settings/storage/retry'), true);
  assertAbsent(document.querySelector('[data-testid="settings-messenger-storage-unavailable"]'), 'back in use');
});

async function leaveUntouched(input: HTMLInputElement): Promise<void> {
  const view = document.defaultView as Window & typeof globalThis;
  await act(async () => {
    input.focus();
    input.dispatchEvent(new view.FocusEvent('blur'));
    input.dispatchEvent(new view.FocusEvent('focusout', { bubbles: true }));
  });
  await settle(20);
}

// @req FR-MSG-029 AC-7 AC-10
test('FR-MSG-029 AC-7 AC-10: leaving a size field without typing saves nothing, even for a value that is not whole MiB', async () => {
  stored = { ...stored, storageLimitBytes: 100 * MiB + 400_000, maxFileBytes: 25 * MiB + 1 };
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  await leaveUntouched(field('settings-messenger-storage-limit')!);
  await leaveUntouched(field('settings-messenger-max-file')!);
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), [], 'no PATCH when the user did not change the field');
  assert.equal(stored.storageLimitBytes, 100 * MiB + 400_000, 'the stored limit is untouched');
});

// @req FR-MSG-029 AC-7 AC-10
test('FR-MSG-029 AC-7 AC-10: typing the rounded value of a size that is not whole MiB saves that whole MiB', async () => {
  stored = { ...stored, storageLimitBytes: 100 * MiB + 400_000, maxFileBytes: 25 * MiB + 1 };
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  assert.equal(field('settings-messenger-storage-limit')?.value, '100');
  // The field shows 100: the user clears it and types 100, or types 200 and then 100 again.
  await type(field('settings-messenger-storage-limit')!, '');
  await commitNumber(field('settings-messenger-storage-limit')!, '100');
  await type(field('settings-messenger-max-file')!, '200');
  await commitNumber(field('settings-messenger-max-file')!, '25');
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), [
    `PATCH /api/messenger/settings {"storageLimitBytes":${100 * MiB}}`,
    `PATCH /api/messenger/settings {"maxFileBytes":${25 * MiB}}`,
  ]);
  await leaveUntouched(field('settings-messenger-storage-limit')!);
  assert.equal(requests.filter((request) => request.startsWith('PATCH')).length, 2, 'leaving the field again after the save saves nothing more');
});

// @req FR-MSG-029 AC-7
test('FR-MSG-029 AC-7: after a refused size save, leaving the field again tries the save again', async () => {
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  refuse = true;
  await commitNumber(field('settings-messenger-storage-limit')!, '50');
  assert.equal(document.querySelector('[data-settings-card="messenger"] [role="alert"]') !== null, true, 'the refusal is shown');
  assert.equal(field('settings-messenger-storage-limit')?.value, '50', 'the field keeps what the user typed');
  refuse = false;
  await leaveUntouched(field('settings-messenger-storage-limit')!);
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), [
    `PATCH /api/messenger/settings {"storageLimitBytes":${50 * MiB}}`,
    `PATCH /api/messenger/settings {"storageLimitBytes":${50 * MiB}}`,
  ], 'the refused value is sent again when the field is left again');
  assert.equal(stored.storageLimitBytes, 50 * MiB);
  await leaveUntouched(field('settings-messenger-storage-limit')!);
  assert.equal(requests.filter((request) => request.startsWith('PATCH')).length, 2, 'after the save succeeds, leaving the field saves nothing more');
});

const pressEnter = (input: HTMLInputElement) => {
  const view = document.defaultView as Window & typeof globalThis;
  input.dispatchEvent(new view.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
};
const leave = (input: HTMLInputElement) => {
  const view = document.defaultView as Window & typeof globalThis;
  input.dispatchEvent(new view.FocusEvent('blur'));
  input.dispatchEvent(new view.FocusEvent('focusout', { bubbles: true }));
};

// @req FR-MSG-029 AC-7
test('FR-MSG-029 AC-7: Enter and then leaving the size field before the answer sends one PATCH', async () => {
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  patchDelayMs = 300;
  const input = field('settings-messenger-storage-limit')!;
  await type(input, '2048');
  await act(async () => { pressEnter(input); });
  await settle(20);
  await act(async () => { leave(input); });
  await settle(700);
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), [
    `PATCH /api/messenger/settings {"storageLimitBytes":${2048 * MiB}}`,
  ]);
  assert.equal(stored.storageLimitBytes, 2048 * MiB);
});

// @req FR-MSG-029 AC-7
test('FR-MSG-029 AC-7: Enter and leaving the size field in the same tick sends one PATCH', async () => {
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  patchDelayMs = 300;
  const input = field('settings-messenger-storage-limit')!;
  await type(input, '2048');
  await act(async () => { pressEnter(input); leave(input); });
  await settle(700);
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), [
    `PATCH /api/messenger/settings {"storageLimitBytes":${2048 * MiB}}`,
  ]);
  assert.equal(stored.storageLimitBytes, 2048 * MiB);
});

// @req FR-MSG-030 AC-12
test('FR-MSG-030 AC-12: a logs move of 300 KB draws a progress bar that moves', async () => {
  stored = { ...stored, storage: { ...readyStorage(), move: { kind: 'logs', state: 'copying', copiedBytes: 150_000, totalBytes: 300_000 } } };
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  const bar = document.querySelector('[data-settings-card="messenger"] [role="progressbar"]');
  const max = Number(bar?.getAttribute('aria-valuemax'));
  const now = Number(bar?.getAttribute('aria-valuenow'));
  const width = bar?.querySelector<HTMLElement>('.ui-progress-fill')?.style.width ?? '';
  assert.equal(max > 0, true, `a non-zero maximum (aria-valuemax ${String(bar?.getAttribute('aria-valuemax'))})`);
  assert.equal(Math.abs(now / max - 0.5) < 0.01, true, `half way (aria-valuenow ${now} of ${max})`);
  assert.equal(width, '50%', `the fill is half the track (width ${width})`);
  const count = document.querySelector('[data-settings-card="messenger"] .ui-progress-count')?.textContent ?? '';
  assert.notEqual(count, '0 / 0', 'the count does not read 0 / 0');
});

// @req FR-MSG-030 AC-9
test('FR-MSG-030 AC-9: a failed move names its step in catalog words, never the raw step code', async () => {
  const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
  for (const step of ['prepare', 'copy', 'close', 'settle', 'delta', 'commit']) {
    const key = `settings.messenger.moveStep.${step}`;
    assert.equal(typeof en[key], 'string', `en has ${key}`);
    assert.equal(typeof ko[key], 'string', `ko has ${key}`);
  }
  stored = { ...stored, storage: { ...readyStorage(), lastMove: { kind: 'logs', state: 'failed', step: 'delta', from: '/data/messenger', to: '/mnt/big/logs' } } };
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  const line = document.querySelector('[data-testid="settings-messenger-move-result"]')?.textContent ?? '';
  assert.equal(line, fill(en['settings.messenger.moveFailed'], { step: en['settings.messenger.moveStep.delta'] ?? '(missing key)' }), line);
  assert.equal(/\bdelta\b/.test(line), false, `the raw step code does not reach the user: ${line}`);
});

// @req FR-MSG-034 AC-1
test('FR-MSG-034 AC-1: the card shows "resize large photos to 2560 px", on while the server has not set it, and saves a change at once', async () => {
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  const resize = () => document.querySelector<HTMLInputElement>('[data-testid="settings-messenger-photo-resize"]');
  assert.equal(resize()?.checked, true, 'unset means on');
  assert.equal(document.querySelector('[data-settings-card="messenger"]')?.textContent?.includes(en['settings.messenger.photoResize'] ?? '(missing key)'), true);
  await act(async () => { resize()!.click(); });
  await settle(20);
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), ['PATCH /api/messenger/settings {"photoResize":false}']);
});

// @req FR-MSG-038 AC-6
test('FR-MSG-038 AC-6: the card shows the agent download folder, empty by default, and saves a new one', async () => {
  const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
  for (const key of ['settings.messenger.agentDownloadDir', 'settings.messenger.agentDownloadDirHelp']) {
    assert.equal(typeof en[key], 'string', `en has ${key}`);
    assert.equal(typeof ko[key], 'string', `ko has ${key}`);
  }
  stored = { ...stored, agentDownloadDir: '' };
  await render(React.createElement(MessengerCard, {}));
  await settle(20);
  const input = field('settings-messenger-agent-download-dir');
  assert.equal(input?.value, '', 'empty: the downloads folder of each session');
  assert.equal(cardText().includes(en['settings.messenger.agentDownloadDir'] ?? '(missing key)'), true);
  const save = () => document.querySelector<HTMLButtonElement>('[data-testid="settings-messenger-agent-download-dir-save"]');
  assert.equal(save()?.disabled, true, 'nothing to save yet');
  await type(input!, '/mnt/agents');
  assert.equal(save()?.disabled, false);
  await act(async () => { save()!.click(); });
  await settle(20);
  assert.deepEqual(requests.filter((request) => request.startsWith('PATCH')), ['PATCH /api/messenger/settings {"agentDownloadDir":"/mnt/agents"}']);
  assert.equal(field('settings-messenger-agent-download-dir')?.value, '/mnt/agents');
  await type(field('settings-messenger-agent-download-dir')!, '');
  await act(async () => { save()!.click(); });
  await settle(20);
  assert.equal(requests.filter((request) => request.startsWith('PATCH')).at(-1), 'PATCH /api/messenger/settings {"agentDownloadDir":""}', 'emptying the field goes back to the default');
});
