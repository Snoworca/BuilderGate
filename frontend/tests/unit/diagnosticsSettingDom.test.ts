// OBS-BGSTAB-012 AC-8 (#330): the input latency log switch on the real Settings page, under jsdom with
// the server calls faked (the same fakes as outsideSessionFilesSettingDom.test.ts). Runs through
// test:unit:terminal-view-behavior (tsx + module mocks).
// @req OBS-BGSTAB-012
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
const KEY = 'diagnostics.inputLatencyLog';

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
      },
      resourceLimits: {},
      stabilityModes: {},
      ...(offered ? { diagnostics: { inputLatencyLog: false } } : {}),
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

function diagnosticsCard(container: HTMLElement): HTMLElement | undefined {
  return [...container.querySelectorAll('.settings-card')]
    .find((node) => node.querySelector('.settings-card-heading h3')?.textContent === en['settings.diagnostics.title']) as HTMLElement | undefined;
}

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: the input latency log switch is off by default, applies at once and saves the setting', async () => {
  current = snapshotWith(true);
  patches.length = 0;
  const container = await renderSettings();
  const card = diagnosticsCard(container);
  assert.ok(card, 'the diagnostics card is drawn');
  const box = card.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
  assert.ok(box, 'the card has a check box');
  assert.equal(box.dataset.testid, 'settings-diagnostics-input-latency-log');
  assert.equal(box.checked, false, 'off by default');
  assert.ok(card.textContent?.includes(en['settings.diagnostics.inputLatencyLog']));
  assert.ok(card.textContent?.includes(en['settings.diagnostics.inputLatencyLogHelp']), 'the help says what it writes and when');
  assert.ok(card.querySelector('.scope-immediate'), 'marked as applied at once');
  assert.equal(ko['settings.diagnostics.inputLatencyLog'], '입력 지연 계측 로그');

  await act(async () => { box.click(); });
  const save = container.querySelector('[data-testid="settings-save-button"]') as HTMLButtonElement;
  assert.equal(save.disabled, false, 'the change makes the page dirty');
  await act(async () => { save.click(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].diagnostics, { inputLatencyLog: true });
});

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: a server that does not offer the setting draws no diagnostics card', async () => {
  current = snapshotWith(false);
  const container = await renderSettings();
  assert.equal(container.querySelector('[data-testid="settings-diagnostics-input-latency-log"]'), null);
  assert.equal(diagnosticsCard(container), undefined);
});
