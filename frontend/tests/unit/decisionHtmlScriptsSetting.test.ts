// SEC-DEC-004 AC-8 (#368): the switch for running scripts in decision HTML backgrounds on the real Settings page, under
// jsdom with the server calls faked (the same fakes as diagnosticsSettingDom.test.ts). Kept in this browser, saved at once.
// Runs through test:unit:terminal-view-behavior (tsx + module mocks).
// @req SEC-DEC-004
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

let current = snapshotWith(false);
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

async function renderSettings(isMobile = false) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(SettingsPage, { visible: true, isMobile, onBack: () => {} })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  return container;
}

const STORED = 'buildergate.decision.htmlScripts';
test.afterEach(() => { (document.defaultView as Window).localStorage.clear(); });

function decisionCard(container: HTMLElement): HTMLElement | undefined {
  return [...container.querySelectorAll('.settings-card')]
    .find((node) => node.querySelector('.settings-card-heading h3')?.textContent === en['settings.decision.title']) as HTMLElement | undefined;
}

// @req SEC-DEC-004 AC-8 AC-12
test('SEC-DEC-004 AC-8: the Settings page offers the switch with the stored value, kept in this browser and saved at once', async () => {
  const storage = (document.defaultView as Window).localStorage;
  storage.setItem(STORED, 'true');
  const container = await renderSettings();
  const card = decisionCard(container);
  assert.ok(card, 'the decision card is drawn');
  assert.equal(card.dataset.settingsCard, 'decision');
  const box = card.querySelector('[data-testid="settings-decision-html-scripts"]') as HTMLInputElement | null;
  assert.ok(box, 'the switch');
  assert.equal(box.checked, true, 'shows the stored value');
  assert.ok(card.textContent?.includes(en['settings.decision.htmlScripts']));
  assert.ok(card.textContent?.includes(en['settings.decision.htmlScriptsHelp']));
  assert.ok(card.querySelector('.settings-local-badge'), 'marked as kept in this browser');
  await act(async () => { box.click(); });
  assert.equal(storage.getItem(STORED), 'false', 'turned off at once');
  assert.equal(box.checked, false);
  const save = container.querySelector('[data-testid="settings-save-button"]') as HTMLButtonElement | null;
  assert.ok(!save || save.disabled, 'the page Save button has nothing to save');
  await act(async () => { box.click(); });
  assert.equal(storage.getItem(STORED), 'true');
  assert.equal(ko['settings.decision.title'] !== undefined, true);
});

// @req SEC-DEC-004 AC-8
test('SEC-DEC-004 AC-8: a missing or invalid stored value shows the switch off, so the window asks each time', async () => {
  const storage = (document.defaultView as Window).localStorage;
  for (const stored of [null, 'yes']) {
    if (stored === null) storage.removeItem(STORED); else storage.setItem(STORED, stored);
    const container = await renderSettings();
    const box = decisionCard(container)?.querySelector('[data-testid="settings-decision-html-scripts"]') as HTMLInputElement | null;
    assert.equal(box?.checked, false, String(stored));
    for (const cleanup of [...mounted]) await cleanup();
  }
});

// ---- FR-DEC-021 AC-7: how decision requests appear, and where the docked list opens a request ----

const { decisionDockStore } = await import('../../src/components/decision/decisionDockModel.ts');
const { DECISION_LAST_SURFACE_KEY } = await import('../../src/components/decision/decisionSurfaceMemory.ts');

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor((document.defaultView as Window & typeof globalThis).HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
    select.dispatchEvent(new (document.defaultView as Window & typeof globalThis).Event('change', { bubbles: true }));
  });
}

// @req FR-DEC-021 AC-7
test('FR-DEC-021 AC-7: the decision card sets docked or window display and where the docked list opens a request, the same state the title bar buttons use', async () => {
  const container = await renderSettings();
  const card = decisionCard(container);
  assert.ok(card);
  const display = card.querySelector('[data-testid="settings-decision-display"]') as HTMLSelectElement | null;
  const openIn = card.querySelector('[data-testid="settings-decision-open-in"]') as HTMLSelectElement | null;
  assert.ok(display && openIn, 'both options are drawn');
  assert.equal(display.value, 'window');
  assert.equal(openIn.disabled, true, 'where the docked list opens a request means nothing while it is a window');
  assert.ok(card.textContent?.includes(en['settings.decision.display']));
  await choose(display, 'docked');
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'docked');
  assert.equal(decisionDockStore.getState().docked, true, 'the same state as the dock button');
  assert.equal(openIn.disabled, false);
  await choose(openIn, 'window');
  assert.equal(decisionDockStore.getState().openIn, 'window');
  await act(async () => { decisionDockStore.float(); });
  assert.equal(display.value, 'window', 'a float button press shows here at once');
  assert.ok(ko['settings.decision.openIn'] && ko['settings.decision.displayDocked']);
});

// @req FR-DEC-021 AC-5 AC-7
test('FR-DEC-021 AC-5 AC-7: a phone, which never docks, does not offer the options', async () => {
  const container = await renderSettings(true);
  const card = decisionCard(container);
  assert.ok(card);
  assert.equal(card.querySelector('[data-testid="settings-decision-display"]'), null);
  assert.ok(card.querySelector('[data-testid="settings-decision-html-scripts"]'), 'the other decision setting stays');
});
