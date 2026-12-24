// FR-MDE-035 AC-1 (#320): the "Open files outside the session folder" switch, first in the Session and
// files card, on the real Settings page under jsdom with the server calls faked (the same fakes as
// settingsSearchPage.test.ts). Runs through test:unit:terminal-view-behavior (tsx + module mocks).
// @req FR-MDE-035
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { SettingsPatchRequest, SettingsSnapshot } from '../../src/types/settings.ts';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

// Nothing here may reach a real server: the runtime config reload after a save fails fast instead.
globalThis.fetch = (async () => { throw new Error('no network in this test'); }) as typeof fetch;

const capability = { applyScope: 'immediate', available: true, writeOnly: false } as const;
const KEY = 'fileManager.allowOutsideSessionFiles';

function snapshotWith(offered: boolean): SettingsSnapshot {
  return {
    values: {
      auth: { durationMs: 86_400_000, localhostNoAuth: false, refreshGraceSeconds: 180 },
      twoFactor: { enabled: false, externalOnly: false, issuer: 'BuilderGate', accountName: 'admin' },
      security: { cors: { allowedOrigins: [], credentials: true, maxAge: 86_400 } },
      pty: { termName: 'xterm-256color', defaultCols: 80, defaultRows: 24, useConpty: true, windowsPowerShellBackend: 'inherit', shell: 'auto' },
      session: { idleDelayMs: 2_000, autoSave: { enabled: true, intervalMinutes: 5 }, snapshotRetention: 10 },
      fileManager: {
        maxFileSize: 10_485_760,
        maxDirectoryEntries: 1_000,
        blockedExtensions: [],
        blockedPaths: [],
        cwdCacheTtlMs: 30_000,
        gitQuickTimeoutMs: 10_000,
        gitTimeoutMs: 20_000,
        ...(offered ? { allowOutsideSessionFiles: false } : {}),
      },
      resourceLimits: {},
      stabilityModes: {},
    },
    capabilities: {
      'pty.shell': { ...capability, options: ['auto'] },
      'pty.useConpty': { ...capability, available: false },
      ...(offered ? { [KEY]: capability } : {}),
    },
    secretState: { authPasswordConfigured: true, smtpPasswordConfigured: false },
    excludedSections: [],
  } as unknown as SettingsSnapshot;
}

let current = snapshotWith(true);
const patches: SettingsPatchRequest[] = [];
mock.module('../../src/services/api.ts', {
  namedExports: {
    settingsApi: {
      getSettings: async () => structuredClone(current),
      patchSettings: async (patch: SettingsPatchRequest) => {
        patches.push(structuredClone(patch));
        return { ...structuredClone(current), applySummary: { immediate: [KEY], new_logins: [], new_sessions: [], warnings: [] }, changedKeys: [KEY] };
      },
    },
    sessionSnapshotApi: { getStatus: async () => ({ autoSave: null }) },
    authApi: { getTotpQr: async () => null },
    usageLimitsApi: { get: () => new Promise(() => {}) },
    // IR-DEC-009 AC-4: the Telegram part of the decision card stays on its loading line too.
    decisionTelegramApi: { get: () => new Promise(() => {}), getSessionChat: () => new Promise(() => {}) },
    passkeyApi: { getStatus: () => new Promise(() => {}), list: () => new Promise(() => {}) },
    // The remote access card (FR-WG-001) stays on its loading line too.
    remoteAccessApi: { getStatus: () => new Promise(() => {}) },
    // FR-MSG-026 AC-5: the Messenger card loads on its own; left pending like the passkey card.
    messengerApi: { settings: () => new Promise(() => {}) },
    // MessengerCard takes errorText from messengerFormat.ts, which imports mcpControlApi.
    mcpControlApi: {},
    // The memory card (FR-MEM-034) brings in WebSocketContext.tsx, which imports this.
    setWsClientId: () => {},
  },
});

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { SettingsPage } = await import('../../src/components/Settings/SettingsPage.tsx');

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const cleanup of [...mounted]) await cleanup(); });

async function renderSettings() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(SettingsPage, { visible: true, isMobile: false, onBack: () => {} })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  return container;
}

function sessionFilesCard(container: HTMLElement): HTMLElement {
  const card = [...container.querySelectorAll('.settings-card')]
    .find((node) => node.querySelector('.settings-card-heading h3')?.textContent === en['settings.sessionFiles.title']);
  assert.ok(card, 'the Session and files card is drawn');
  return card as HTMLElement;
}

// @req FR-MDE-035 AC-1
test('FR-MDE-035 AC-1: the switch is the first field of the Session and files card, applies at once, and saves the setting', async () => {
  current = snapshotWith(true);
  patches.length = 0;
  const container = await renderSettings();
  const card = sessionFilesCard(container);
  const first = card.querySelector('.settings-field-row') as HTMLElement | null;
  assert.ok(first, 'the card has fields');
  const box = first.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
  assert.ok(box, 'the first field is a check box');
  assert.equal(box.dataset.testid, 'settings-files-allow-outside');
  assert.equal(box.checked, false, 'off by default');
  assert.match(first.textContent ?? '', new RegExp(en['settings.sessionFiles.allowOutsideFiles']));
  assert.ok(first.querySelector('.scope-immediate'), 'marked as applied at once');
  assert.ok(card.textContent?.includes(en['settings.sessionFiles.allowOutsideFilesHelp']), 'the help says what it opens and what still applies');
  assert.equal(ko['settings.sessionFiles.allowOutsideFiles'], '세션 폴더 밖의 파일도 열기');

  await act(async () => { box.click(); });
  const save = container.querySelector('[data-testid="settings-save-button"]') as HTMLButtonElement;
  assert.equal(save.disabled, false, 'the change makes the page dirty');
  await act(async () => { save.click(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(patches.length, 1);
  assert.equal(patches[0].fileManager?.allowOutsideSessionFiles, true);
});

// @req FR-MDE-035 AC-1
test('FR-MDE-035 AC-1: a server that does not offer the setting draws no switch', async () => {
  current = snapshotWith(false);
  const container = await renderSettings();
  assert.equal(container.querySelector('[data-testid="settings-files-allow-outside"]'), null);
  assert.ok(sessionFilesCard(container).querySelector('.settings-field-row'), 'the rest of the card is unchanged');
});
