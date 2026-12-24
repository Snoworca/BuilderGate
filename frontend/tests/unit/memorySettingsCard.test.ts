// FR-MEM-023 AC-8: the agent memory card on the real Settings page - the memory.enabled check box and
// the one-line reason when memory or its search index cannot be used. Rendered under jsdom with the
// server calls faked. Runs through test:unit:memory-index (tsx + module mocks + asset stubs).
// @req FR-MEM-023
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { SettingsPatchRequest, SettingsSnapshot } from '../../src/types/settings.ts';
import type { MemoryViewerClient } from '../../src/components/MemoryViewer/memoryViewerModel.ts';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog, t } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const capability = { applyScope: 'immediate', available: true, writeOnly: false } as const;

const snapshot = {
  values: {
    auth: { durationMs: 86_400_000, localhostNoAuth: false, refreshGraceSeconds: 180 },
    twoFactor: { enabled: false, externalOnly: false, issuer: 'BuilderGate', accountName: 'admin' },
    security: { cors: { allowedOrigins: [], credentials: true, maxAge: 86_400 } },
    pty: { termName: 'xterm-256color', defaultCols: 80, defaultRows: 24, useConpty: true, windowsPowerShellBackend: 'inherit', shell: 'auto' },
    session: { idleDelayMs: 2_000, autoSave: { enabled: true, intervalMinutes: 5 }, snapshotRetention: 10 },
    fileManager: {
      maxFileSize: 10_485_760, maxDirectoryEntries: 1_000, blockedExtensions: [], blockedPaths: [],
      cwdCacheTtlMs: 30_000, gitQuickTimeoutMs: 10_000, gitTimeoutMs: 20_000,
    },
    resourceLimits: {},
    stabilityModes: {},
    memory: { enabled: true },
    sessionBoard: { enabled: true },
  },
  capabilities: {
    'pty.shell': { ...capability, options: ['auto'] },
    'pty.useConpty': { ...capability, available: false },
    'memory.enabled': capability,
    'sessionBoard.enabled': capability,
  },
  secretState: { authPasswordConfigured: true, smtpPasswordConfigured: false },
  excludedSections: [],
} as unknown as SettingsSnapshot;

const patches: SettingsPatchRequest[] = [];
mock.module('../../src/services/api.ts', {
  namedExports: {
    settingsApi: {
      getSettings: async () => structuredClone(snapshot),
      patchSettings: async (patch: SettingsPatchRequest) => {
        patches.push(patch);
        const next = structuredClone(snapshot);
        Object.assign(next.values.memory!, patch.memory);
        Object.assign(next.values.sessionBoard!, patch.sessionBoard);
        return { ...next, changedKeys: [], applySummary: { immediate: [], new_logins: [], new_sessions: [], warnings: [] } };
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
  },
});
mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: { useWebSocketState: () => ({ status: 'connected', clientId: null }), useWebSocketActions: () => ({ registerAppEventHandler: () => () => {} }) },
});
mock.module('../../src/utils/inputReliabilityMode.ts', { namedExports: { reloadRuntimeConfig: async () => {} } });

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { SettingsPage } = await import('../../src/components/Settings/SettingsPage.tsx');
const { settingsSearchEntry } = await import('../../src/components/Settings/settingsSearch.ts');
const { createMemorySearchStore } = await import('../../src/components/MemoryIndex/memorySearchStore.ts');

const searchStatus = (state: string, reason: string | null) => ({
  state, analyzer: null, progress: null, since: '2026-11-30T00:00:00.000Z', busySince: null, busyElapsedMs: null, reason,
});

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const cleanup of [...mounted]) await cleanup(); patches.length = 0; });

async function renderSettings(memorySearchStatus: unknown = null, onOpenMemoryViewer?: () => void, memoryClient?: MemoryViewerClient) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const store = createMemorySearchStore();
  /** A new state from the server, through the store the page reads - the page itself is not drawn again. */
  const draw = async (next: unknown) => {
    await act(async () => { store.set({ connected: true, received: next === null ? null : { status: next as never, receivedAt: 0 } }); });
  };
  await draw(memorySearchStatus);
  await act(async () => { root.render(React.createElement(SettingsPage, { visible: true, onBack: () => {}, memorySearch: store, onOpenMemoryViewer, memoryClient })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  const cards = [...container.querySelectorAll('.settings-grid > .settings-card')] as HTMLElement[];
  const card = cards.find((c) => c.querySelector('[data-testid="settings-memory-enabled"]'));
  return {
    draw,
    cards,
    card,
    checkbox: card?.querySelector('[data-testid="settings-memory-enabled"]') as HTMLInputElement,
    statusLine: () => card?.querySelector('[data-testid="settings-memory-status"]') ?? null,
    saveButton: container.querySelector('[data-testid="settings-save-button"]') as HTMLButtonElement,
  };
}

// @req FR-MEM-023 AC-8
test('FR-MEM-023 AC-8: a memory card right after the session save card holds an immediate on/off check box', async () => {
  const page = await renderSettings();
  assert.ok(page.card, 'the card rendered');
  const titles = page.cards.map((c) => c.querySelector('.settings-card-heading h3')?.textContent);
  const at = titles.indexOf(en['settings.memory.title']);
  assert.equal(titles[at - 1], en['settings.sessionSave.title']);
  assert.equal(page.card.querySelector('.settings-card-heading p')?.textContent, en['settings.memory.description']);
  assert.equal(page.checkbox.checked, true);
  const row = page.checkbox.closest('.settings-field-row')!;
  assert.ok(row.textContent?.includes(en['settings.memory.enabled']));
  assert.equal(row.querySelector('.settings-scope-badge')?.textContent, en['settings.scope.immediate']);
  assert.ok(page.card.textContent?.includes(en['settings.memory.enabledHelp']));
  assert.equal(page.statusLine(), null, 'nothing to report before a status is read');
});

// @req FR-MEM-030 AC-1
test('FR-MEM-030 AC-1: the memory card opens the memory window', async () => {
  let opened = 0;
  const page = await renderSettings(null, () => { opened += 1; });
  await act(async () => { (page.card!.querySelector('[data-testid="settings-memory-open"]') as HTMLButtonElement).click(); });
  assert.equal(opened, 1);
});

// @req FR-MEM-034 AC-1
test('FR-MEM-034 AC-1: the memory card deletes all memories beside View memories, also with memory off, and never through Save', async () => {
  let deletions = 0;
  const client = {
    browse: async () => ({ ok: true, value: { items: [], total: 2, nextCursor: null, search: null, usage: { limitChars: 1, scopes: [{ scope: 'global', workspaceId: null, usedChars: 2, items: 2 }] } } }),
    removeAll: async () => { deletions += 1; return { ok: true, value: 2 }; },
  } as unknown as MemoryViewerClient;
  snapshot.values.memory!.enabled = false;
  try {
    const page = await renderSettings(null, () => {}, client);
    assert.equal(page.checkbox.checked, false);
    const button = page.card!.querySelector<HTMLButtonElement>('[data-testid="settings-memory-open"] + button')!;
    assert.equal(button.textContent, en['settings.memory.deleteAll']);
    assert.equal(button.disabled, false);
    await act(async () => { button.click(); });
    await act(async () => { page.card!.querySelector<HTMLButtonElement>('[role="alertdialog"] .btn-submit')!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(deletions, 1);
    assert.equal(page.saveButton.disabled, true);
    assert.equal(patches.length, 0);
  } finally {
    snapshot.values.memory!.enabled = true;
  }
});

// @req FR-MEM-023 AC-8 AC-1
test('FR-MEM-023 AC-8: Save sends only memory.enabled', async () => {
  const page = await renderSettings();
  await act(async () => { page.checkbox.click(); });
  assert.equal(page.checkbox.checked, false);
  assert.equal(page.saveButton.disabled, false);
  await act(async () => { page.saveButton.click(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.deepEqual(patches, [{ memory: { enabled: false } }]);
});

// @req FR-MEM-023 AC-8 AC-7
test('FR-MEM-023 AC-8: unavailable and failed each show what cannot be used and the reason in one line', async () => {
  const page = await renderSettings(searchStatus('unavailable', 'SQLITE_CANTOPEN: unable to open database file'));
  assert.equal(page.statusLine()?.textContent, t('settings.memory.unavailable', { reason: 'SQLITE_CANTOPEN: unable to open database file' }));
  await page.draw(searchStatus('failed', 'search worker exited twice'));
  assert.equal(page.statusLine()?.textContent, t('settings.memory.searchFailed', { reason: 'search worker exited twice' }));
  await page.draw(searchStatus('failed', null));
  assert.equal(page.statusLine()?.textContent, t('settings.memory.searchFailed', { reason: en['settings.error.unknownCause'] }));
  for (const state of ['idle', 'starting', 'loading', 'indexing', 'ready', 'disabled']) {
    await page.draw(searchStatus(state, state === 'ready' ? 'Kiwi files are missing: cong.mdl' : null));
    assert.equal(page.statusLine(), null, state);
  }
});

// @req FR-MEM-023 AC-8
test('FR-MEM-023 AC-8: a server without the setting draws no memory card', async () => {
  const saved = snapshot.capabilities['memory.enabled' as never];
  delete (snapshot.capabilities as Record<string, unknown>)['memory.enabled'];
  try {
    const page = await renderSettings();
    assert.equal(page.card, undefined);
  } finally {
    (snapshot.capabilities as Record<string, unknown>)['memory.enabled'] = saved;
  }
});

// @req FR-SBOARD-024 AC-9
test('FR-SBOARD-024 AC-9: the session board card holds an immediate check box with help, is found by the search, and Save sends only its value', async () => {
  const page = await renderSettings();
  const box = document.querySelector<HTMLInputElement>('[data-testid="settings-session-board-enabled"]')!;
  const card = box.closest<HTMLElement>('.settings-card')!;
  for (const key of ['title', 'description', 'enabled', 'enabledHelp'] as const) assert.equal(card.textContent?.includes(t(`settings.sessionBoard.${key}`)), true, key);
  assert.equal(card.textContent?.includes(t('settings.scope.immediate')), true);
  assert.equal(box.checked, true);
  assert.equal(settingsSearchEntry('sessionBoard', t).labels.join(), t('settings.sessionBoard.enabled'));
  await act(async () => { box.click(); });
  await act(async () => { page.saveButton.click(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(JSON.stringify(patches), '[{"sessionBoard":{"enabled":false}}]');
});
