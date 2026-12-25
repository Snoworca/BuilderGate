// IR-TGS-001, SEC-TGS-001: giving work to sessions from Telegram, on the decision card of the settings page,
// under jsdom with the server calls faked. Runs through test:unit:terminal-view-behavior (tsx + module mocks).
// @req IR-TGS-001
// @req SEC-TGS-001
import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';
import type { DecisionTelegramState, TelegramSessionChatState } from '../../src/components/Settings/decisionTelegramTypes.ts';

installJsdomEnvironment();
const readFrontend = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const catalog = (lang: 'en' | 'ko') => JSON.parse(readFrontend(`public/locales/messages.${lang}.json`)) as Record<string, string>;
const en = catalog('en');
const ko = catalog('ko');
const { installCatalog } = await import('../../src/i18n/i18n.ts');

let account: DecisionTelegramState;
let chat: TelegramSessionChatState;
let refuse: Error | null = null;
/** Set to hold the next save open until the test calls release(). */
let gate: Promise<void> | null = null;
const saved: Array<Record<string, unknown>> = [];
const accountSaved: Array<Record<string, unknown>> = [];
mock.module('../../src/services/api.ts', {
  namedExports: {
    decisionTelegramApi: {
      get: async () => structuredClone(account),
      saveSettings: async (update: Record<string, unknown>) => {
        accountSaved.push(update);
        account = { ...account, enabled: Boolean(update.enabled), botTokenSet: account.botTokenSet || Boolean(update.botToken), chatId: String(update.chatId) };
        chat.ready = account.botTokenSet && account.chatId !== '';
        return structuredClone(account);
      },
      getSessionChat: async () => structuredClone(chat),
      saveSessionChat: async (update: { enabled: boolean; receiveFiles: boolean; sendFiles: boolean; allowed: string[]; lang: string }) => {
        saved.push(update);
        await gate;
        if (refuse) throw refuse;
        chat = { ...chat, enabled: update.enabled, receiveFiles: update.receiveFiles, sendFiles: update.sendFiles, sessions: chat.sessions.map((session) => ({ ...session, allowed: update.allowed.includes(session.sessionKey) })) };
        return structuredClone(chat);
      },
    },
  },
});

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionTelegramSettings } = await import('../../src/components/Settings/DecisionTelegramSettings.tsx');

const session = (sessionKey: string, name: string, workspace: string, rest: Partial<TelegramSessionChatState['sessions'][number]> = {}) => ({
  sessionKey, name, workspaceId: `id-${workspace}`, workspaceName: workspace, role: null, state: 'idle' as const, allowed: false, ...rest,
});
const SESSIONS: TelegramSessionChatState['sessions'] = [
  session('k1', 'Main', 'BuilderGate', { role: 'lead' }),
  session('k2', 'Editor', 'BuilderGate', { state: 'awaiting_input' }),
  session('k3', 'Main', 'Payments', { role: 'coordinator', state: 'working' }),
  session('k4', 'Deploy', 'Payments', { state: 'no_agent' }),
];

/** A failed test does not reach its own unmount, and a form left polling keeps the run from ending. */
let unmountLast = async () => {};
afterEach(() => unmountLast());

async function render({ ready = true, lang = 'en' as 'en' | 'ko', ...changed }: Partial<TelegramSessionChatState> & { lang?: 'en' | 'ko' } = {}) {
  installCatalog(lang, lang === 'en' ? en : ko);
  account = { enabled: false, botTokenSet: ready, botTokenHint: '', chatId: ready ? '42' : '', connection: { state: 'off', error: null } };
  chat = { enabled: false, connection: { state: 'off', error: null }, ready, sessions: structuredClone(SESSIONS), ...changed };
  refuse = null;
  gate = null;
  saved.length = 0;
  accountSaved.length = 0;
  document.body.innerHTML = '';
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  unmountLast = async () => act(async () => { root.unmount(); });
  await act(async () => { root.render(React.createElement(DecisionTelegramSettings)); });
  const get = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector(`[data-testid="${id}"]`) as T;
  const box = (key: string) => container.querySelector(`input[data-session-key="${key}"]`) as HTMLInputElement;
  return {
    container, get, box,
    text: () => get('telegram-session-form').textContent ?? '',
    row: (key: string) => box(key).closest('label')?.textContent ?? '',
    keys: () => [...container.querySelectorAll('[data-session-key]')].map((input) => input.getAttribute('data-session-key')),
    type: async (id: string, value: string) => act(async () => {
      const input = get<HTMLInputElement>(id);
      Object.getOwnPropertyDescriptor((document.defaultView as Window & typeof globalThis).HTMLInputElement.prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new (document.defaultView as Window & typeof globalThis).Event('input', { bubbles: true }));
    }),
    click: async (target: string | HTMLElement) => act(async () => { (typeof target === 'string' ? get(target) : target).click(); }),
    unmount: unmountLast,
  };
}

test('SEC-TGS-001 AC-4: what to know before turning it on shows while it is off', async () => {
  for (const [lang, words] of [['en', en], ['ko', ko]] as const) {
    const form = await render({ lang });
    assert.equal(form.get<HTMLInputElement>('telegram-session-enabled').checked, false);
    const notice = form.get('telegram-session-notice').textContent ?? '';
    for (const line of [
      words['settings.decision.telegramSession.noticeServers'],
      words['settings.decision.telegramSession.noticeAccounts'],
      words['settings.decision.telegramSession.noticeUnknown'],
    ]) assert.ok(line && notice.includes(line), `${lang}: ${line}`);
    await form.unmount();
  }
  assert.match(ko['settings.decision.telegramSession.noticeServers'], /지시와 답, 세션 이름.*텔레그램 서버/);
  assert.match(ko['settings.decision.telegramSession.noticeAccounts'], /회사 API 키.*개인 구독 계정/);
  assert.match(ko['settings.decision.telegramSession.noticeUnknown'], /확인할 수 없습니다/);
});

test('IR-TGS-001 AC-1: it is turned on by itself while answering decision requests stays off', async () => {
  const form = await render();
  assert.equal(form.keys().length, 0, 'the list comes with the switch');
  await form.click('telegram-session-enabled');
  await form.click('telegram-session-save');
  assert.deepEqual(saved, [{ enabled: true, receiveFiles: false, sendFiles: false, allowed: [], lang: 'en' }]);
  assert.deepEqual(accountSaved, []);
  assert.equal(form.get<HTMLInputElement>('decision-telegram-enabled').checked, false);
  await form.unmount();
});

test('IR-TGS-001 AC-1: without a token or chat it says what is missing and cannot be turned on until the form above is saved', async () => {
  const form = await render({ ready: false });
  assert.equal(form.get('telegram-session-missing').textContent, en['settings.decision.telegramSession.missingBoth']);
  await form.click('telegram-session-enabled');
  assert.equal(form.get<HTMLButtonElement>('telegram-session-save').disabled, true);

  await form.type('decision-telegram-chat', '42');
  await form.click('decision-telegram-save');
  assert.equal(form.get('telegram-session-missing').textContent, en['settings.decision.telegramSession.missingToken']);

  await form.type('decision-telegram-token', '1:TOKEN');
  await form.click('decision-telegram-save');
  assert.equal(form.get('telegram-session-missing'), null);
  assert.equal(form.get<HTMLInputElement>('telegram-session-enabled').checked, true, 'the unsaved switch stays');
  assert.equal(form.get<HTMLButtonElement>('telegram-session-save').disabled, false);
  await form.unmount();
});

test('IR-TGS-001 AC-1: it can be turned off after the token was deleted, and a refused save says why and keeps the marks', async () => {
  const form = await render({ ready: false, enabled: true });
  assert.equal(form.get<HTMLButtonElement>('telegram-session-save').disabled, true);
  await form.click(form.box('k2'));
  await form.click('telegram-session-enabled');
  refuse = new Error('server is away');
  await form.click('telegram-session-save');
  assert.ok(form.text().includes('server is away'));
  await form.click('telegram-session-enabled');
  assert.equal(form.box('k2').checked, true);
  await form.unmount();
});

test('IR-TGS-001 AC-2: turned on, it lists every session by workspace with its role and state', async () => {
  const form = await render();
  await form.click('telegram-session-enabled');
  assert.deepEqual(form.keys(), ['k1', 'k2', 'k3', 'k4']);
  assert.deepEqual([...form.container.querySelectorAll('[role="group"]')].map((group) => group.getAttribute('aria-label')), ['BuilderGate', 'Payments']);
  const words = (key: string) => en[`settings.decision.telegramSession.${key}`];
  assert.equal(form.row('k1'), `Main${en['sessionRole.lead.label']}${words('stateIdle')}`);
  assert.equal(form.row('k2'), `Editor${words('stateAwaitingInput')}`);
  assert.equal(form.row('k3'), `Main${words('coordinator')}${words('stateWorking')}`);
  assert.equal(form.row('k4'), `Deploy${words('stateNoAgent')}`);
  await form.unmount();
});

test('IR-TGS-001 AC-2: check boxes choose the allowed sessions, and the count and the empty line follow', async () => {
  const form = await render();
  await form.click('telegram-session-enabled');
  assert.equal(form.get('telegram-session-count').textContent, '0 allowed');
  assert.ok(form.get('telegram-session-none'));
  await form.click(form.box('k1'));
  await form.click(form.box('k3'));
  assert.equal(form.get('telegram-session-count').textContent, '2 allowed');
  assert.equal(form.get('telegram-session-none'), null);
  await form.click('telegram-session-save');
  assert.deepEqual(saved.at(-1), { enabled: true, receiveFiles: false, sendFiles: false, allowed: ['k1', 'k3'], lang: 'en' });
  await form.unmount();
});

test('IR-TGS-001 AC-2: search finds by workspace or tab name, and a hidden session keeps its mark', async () => {
  const form = await render();
  await form.click('telegram-session-enabled');
  await form.click(form.box('k2'));
  await form.type('telegram-session-search', ' paym ');
  assert.deepEqual(form.keys(), ['k3', 'k4']);
  await form.type('telegram-session-search', 'MAIN');
  assert.deepEqual(form.keys(), ['k1', 'k3']);
  await form.type('telegram-session-search', 'nothing');
  assert.ok(form.text().includes(en['sessionsTab.noMatch']));
  assert.equal(form.get('telegram-session-count').textContent, '1 allowed');
  await form.click('telegram-session-save');
  assert.deepEqual(saved.at(-1)?.allowed, ['k2']);
  await form.unmount();
});

test('IR-TGS-001 AC-2: the periodic refresh brings new states and sessions and keeps unsaved marks', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const form = await render({ sessions: [{ ...SESSIONS[0], allowed: true }, ...SESSIONS.slice(1)] });
  await form.click('telegram-session-enabled');
  await form.click(form.box('k1'));
  await form.click(form.box('k2'));
  await form.click(form.box('k4'));
  chat.sessions = [chat.sessions[0], { ...chat.sessions[1], state: 'working' }, chat.sessions[2], session('k5', 'New', 'Payments')];
  await act(async () => { t.mock.timers.tick(10_000); });
  assert.ok(form.row('k2').includes(en['settings.decision.telegramSession.stateWorking']));
  assert.deepEqual(form.keys().map((key) => form.box(key as string).checked), [false, true, false, false]);
  assert.equal(form.get('telegram-session-count').textContent, '1 allowed', 'a closed session is not counted');
  await form.click('telegram-session-save');
  assert.deepEqual(saved.at(-1)?.allowed, ['k2']);
  await form.unmount();
});

test('IR-TGS-001 AC-4: the answer to a save shows at once, and a mark made while saving stays unsaved', async () => {
  const form = await render();
  await form.click('telegram-session-enabled');
  await form.click(form.box('k1'));
  let release = () => {};
  gate = new Promise((resolve) => { release = resolve; });
  await form.click('telegram-session-save');
  await form.click(form.box('k2'));
  chat.connection = { state: 'error', error: 'Conflict: terminated by other getUpdates request' };
  await act(async () => { release(); });
  assert.ok(form.text().includes('Conflict: terminated by other getUpdates request'));
  assert.ok(form.text().includes(en['settings.decision.telegram.otherReceiver']));
  assert.deepEqual([form.box('k1').checked, form.box('k2').checked], [true, true]);
  gate = null;
  await form.click('telegram-session-save');
  assert.deepEqual(saved.map((update) => update.allowed), [['k1'], ['k1', 'k2']]);
  await form.unmount();
});

test('IR-TGS-001 AC-4: the connection shows while the switch is on and stored, unless the form above shows the same', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const line = () => form.get('telegram-session-connection')?.textContent ?? null;
  const form = await render();
  await form.click('telegram-session-enabled');
  assert.equal(line(), null, 'not stored yet');
  chat.connection = { state: 'connecting', error: null };
  await form.click('telegram-session-save');
  assert.equal(form.get('decision-telegram-connection').textContent, en['settings.decision.telegram.off']);
  assert.equal(line(), en['settings.decision.telegram.connecting']);
  chat.connection = { state: 'connected', error: null };
  await act(async () => { t.mock.timers.tick(2_000); });
  assert.equal(line(), en['settings.decision.telegram.connected']);
  await form.click('telegram-session-enabled');
  assert.equal(line(), null, 'switched off');
  await form.click('telegram-session-enabled');

  account.connection = { state: 'connected', error: null };
  await form.type('decision-telegram-chat', '43');
  await form.click('decision-telegram-save');
  assert.equal(form.get('decision-telegram-connection').textContent, en['settings.decision.telegram.connected']);
  assert.equal(line(), null, 'said once');
  await form.unmount();
});

test('IR-TGS-001 AC-4: a save that fails after a stored one shows the error without Saved', async () => {
  const form = await render();
  await form.click('telegram-session-save');
  assert.ok(form.text().includes(en['usage.form.saved']));
  let release = () => {};
  gate = new Promise((resolve) => { release = resolve; });
  refuse = new Error('server is away');
  await form.click('telegram-session-save');
  assert.equal(form.text().includes(en['usage.form.saved']), false, 'cleared when the save starts');
  await act(async () => { release(); });
  assert.ok(form.text().includes('server is away'));
  assert.equal(form.text().includes(en['usage.form.saved']), false);
  await form.unmount();
});

test('IR-TGS-001 AC-4: after a save the screen follows the server again', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const form = await render();
  await form.click('telegram-session-enabled');
  await form.click(form.box('k1'));
  await form.click('telegram-session-save');
  assert.ok(form.text().includes(en['usage.form.saved']));
  chat.sessions[0].allowed = false;
  await act(async () => { t.mock.timers.tick(10_000); });
  assert.equal(form.box('k1').checked, false, 'a change made on another screen shows');
  await form.unmount();
});

test('IR-TGS-001 AC-5: the words are Korean and English, and on a phone every control is 44px high', async () => {
  const form = await render({ lang: 'ko' });
  await form.click('telegram-session-enabled');
  assert.ok(form.text().includes('텔레그램으로 세션에 일 시키기'));
  assert.equal(form.get('telegram-session-count').textContent, '허용 0개');
  assert.ok(form.row('k3').includes('코디네이터'));
  assert.ok(form.get('telegram-session-form').closest('.settings-telegram'));
  await form.unmount();
  const css = readFrontend('src/components/Settings/SettingsPage.css');
  for (const part of ['input', 'button', 'switch', 'checkbox']) {
    assert.match(css, new RegExp(`\\.settings-page-mobile \\.settings-telegram \\.ui-${part}[^{]*\\{[^}]*height:\\s*var\\(--ctl-touch\\)`), part);
  }
});

test('SEC-TGS-001 AC-7: both file switches start off, also with an answer that lacks them, and say what leaves the company before they are on', async () => {
  for (const [lang, words] of [['en', en], ['ko', ko]] as const) {
    const form = await render({ lang });
    for (const id of ['telegram-session-receive-files', 'telegram-session-send-files']) {
      assert.equal(form.get<HTMLInputElement>(id).checked, false, id);
      assert.equal(form.get(`${id}-state`).textContent, words['settings.decision.telegramSession.switchOff'], id);
    }
    for (const line of [words['settings.decision.telegramSession.receiveFilesHelp'], words['settings.decision.telegramSession.sendFilesHelp']]) assert.ok(line && form.text().includes(line), `${lang}: ${line}`);
    const notice = form.get('telegram-session-send-files-notice').textContent ?? '';
    for (const line of [
      words['settings.decision.telegramSession.sendFilesLeave'],
      words['settings.decision.telegramSession.sendFilesTypes'],
      words['settings.decision.telegramSession.sendFilesSource'],
    ]) assert.ok(line && notice.includes(line), `${lang}: ${line}`);
    await form.unmount();
  }
  assert.match(ko['settings.decision.telegramSession.receiveFilesHelp'], /텔레그램 서버/);
  assert.match(ko['settings.decision.telegramSession.sendFilesLeave'], /작업 폴더의 파일.*텔레그램 서버.*회사 밖/);
});

test('IR-TGS-001 AC-6: the file switches work only while the main switch is on, and each is saved by itself', async () => {
  const form = await render();
  const receive = () => form.get<HTMLInputElement>('telegram-session-receive-files');
  const send = () => form.get<HTMLInputElement>('telegram-session-send-files');
  assert.deepEqual([receive().disabled, send().disabled], [true, true]);
  assert.equal(form.get('telegram-session-files-need').textContent, en['settings.decision.telegramSession.filesNeedSwitch']);

  await form.click('telegram-session-enabled');
  assert.deepEqual([receive().disabled, send().disabled], [false, false]);
  assert.equal(form.get('telegram-session-files-need'), null);
  await form.click('telegram-session-receive-files');
  assert.equal(form.get('telegram-session-receive-files-state').textContent, en['settings.decision.telegramSession.switchOn']);
  await form.click('telegram-session-save');
  assert.deepEqual(saved.at(-1), { enabled: true, receiveFiles: true, sendFiles: false, allowed: [], lang: 'en' });

  await form.click('telegram-session-receive-files');
  await form.click('telegram-session-send-files');
  await form.click('telegram-session-save');
  assert.deepEqual(saved.at(-1), { enabled: true, receiveFiles: false, sendFiles: true, allowed: [], lang: 'en' });
  await form.unmount();
});

test('IR-TGS-001 AC-6: turning the main switch off keeps the stored file switches, and they cannot be changed', async () => {
  const form = await render({ enabled: true, receiveFiles: true, sendFiles: true });
  await form.click('telegram-session-enabled');
  await form.click('telegram-session-send-files');
  await form.click('telegram-session-save');
  assert.deepEqual(saved, [{ enabled: false, receiveFiles: true, sendFiles: true, allowed: [], lang: 'en' }]);
  await form.unmount();
});

test('IR-TGS-001 AC-6: a refresh keeps an unsaved file switch, a change made while saving stays unsaved, and then the server is followed', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const form = await render({ enabled: true });
  const checked = () => ['receive', 'send'].map((kind) => form.get<HTMLInputElement>(`telegram-session-${kind}-files`).checked);
  await form.click('telegram-session-receive-files');
  await act(async () => { t.mock.timers.tick(10_000); });
  assert.deepEqual(checked(), [true, false]);
  let release = () => {};
  gate = new Promise((resolve) => { release = resolve; });
  await form.click('telegram-session-save');
  await form.click('telegram-session-send-files');
  await act(async () => { release(); });
  assert.deepEqual(checked(), [true, true]);
  gate = null;
  await form.click('telegram-session-save');
  assert.deepEqual(saved.map((update) => [update.receiveFiles, update.sendFiles]), [[true, false], [true, true]]);
  chat = { ...chat, receiveFiles: false, sendFiles: false };
  await act(async () => { t.mock.timers.tick(10_000); });
  assert.deepEqual(checked(), [false, false], 'a change made on another screen shows');
  await form.unmount();
});

test('IR-TGS-001 AC-7: receiving files says to send a screen with small text as a file', async () => {
  for (const [lang, words] of [['en', en], ['ko', ko]] as const) {
    const form = await render({ lang });
    const tip = words['settings.decision.telegramSession.receiveFilesTip'];
    assert.ok(tip);
    assert.equal(form.text().split(tip).length - 1, 1, lang);
    await form.unmount();
  }
  assert.match(ko['settings.decision.telegramSession.receiveFilesTip'], /작은 글자.*「파일」/);
});

test('IR-TGS-001 AC-6: the settings search finds the file switches', async () => {
  const { SETTINGS_CARD_SEARCH_KEYS } = await import('../../src/components/Settings/settingsSearch.ts');
  const labels = SETTINGS_CARD_SEARCH_KEYS.decision.labels as readonly string[];
  assert.ok(labels.includes('settings.decision.telegramSession.receiveFiles'));
  assert.ok(labels.includes('settings.decision.telegramSession.sendFiles'));
});

test('IR-TGS-001 AC-2: the settings search finds the switch', async () => {
  const { SETTINGS_CARD_SEARCH_KEYS } = await import('../../src/components/Settings/settingsSearch.ts');
  assert.ok((SETTINGS_CARD_SEARCH_KEYS.decision.labels as readonly string[]).includes('settings.decision.telegramSession.switch'));
});
