// FR-MEM-011: the lead and coordinator card on the real Settings page, rendered under jsdom with the
// server calls faked. Runs through test:unit:session-roles (tsx + module mocks + asset stubs).
// docs/design/lead-session-crown.html ⑤
// @req FR-MEM-011
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { SettingsPatchRequest, SettingsSnapshot } from '../../src/types/settings.ts';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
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
    sessionRoles: { approvalTimeoutSeconds: 60, replacedLead: 'regular' },
  },
  capabilities: {
    'pty.shell': { ...capability, options: ['auto'] },
    'pty.useConpty': { ...capability, available: false },
    'sessionRoles.approvalTimeoutSeconds': { ...capability, constraints: { min: 15, max: 600, step: 1 } },
    'sessionRoles.replacedLead': { ...capability, options: ['regular', 'coordinator'] },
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
        Object.assign(next.values.sessionRoles, patch.sessionRoles);
        return { ...next, changedKeys: [], applySummary: { immediate: [], new_logins: [], new_sessions: [], warnings: [] } };
      },
    },
    sessionSnapshotApi: { getStatus: async () => ({ autoSave: null }) },
    authApi: { getTotpQr: async () => null },
    usageLimitsApi: { get: () => new Promise(() => {}) },
    passkeyApi: { getStatus: () => new Promise(() => {}), list: () => new Promise(() => {}) },
    // The remote access card (FR-WG-001) stays on its loading line too.
    remoteAccessApi: { getStatus: () => new Promise(() => {}) },
  },
});
mock.module('../../src/utils/inputReliabilityMode.ts', { namedExports: { reloadRuntimeConfig: async () => {} } });

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { SettingsPage } = await import('../../src/components/Settings/SettingsPage.tsx');
const view = () => document.defaultView as Window & typeof globalThis;

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const cleanup of [...mounted]) await cleanup(); patches.length = 0; });

async function renderSettings() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(SettingsPage, { visible: true, onBack: () => {} })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  const cards = [...container.querySelectorAll('.settings-grid > .settings-card')] as HTMLElement[];
  const card = cards.find((c) => c.querySelector('#settings-session-roles-approval-timeout'));
  return {
    container,
    cards,
    card,
    timeout: card?.querySelector('#settings-session-roles-approval-timeout') as HTMLInputElement,
    replaced: card?.querySelector('#settings-session-roles-replaced-lead') as HTMLSelectElement,
    saveButton: container.querySelector('[data-testid="settings-save-button"]') as HTMLButtonElement,
  };
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(view().HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new (view().Event)('input', { bubbles: true }));
  });
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new (view().Event)('change', { bubbles: true }));
  });
}

// @req FR-MEM-011 AC-1
test('FR-MEM-011 AC-1: a card right after session save holds the approval wait in seconds and the replaced lead\'s role', async () => {
  const page = await renderSettings();
  assert.ok(page.card, 'the card rendered');
  const titles = page.cards.map((c) => c.querySelector('.settings-card-heading h3')?.textContent);
  const at = titles.indexOf(en['settings.sessionRoles.title']);
  assert.equal(titles[at - 1], en['settings.sessionSave.title'], 'it follows the session save card');
  assert.equal(page.card.querySelector('.settings-card-heading p')?.textContent, en['settings.sessionRoles.description']);
  const timeoutLabel = page.card.querySelector('label[for="settings-session-roles-approval-timeout"]');
  assert.ok(timeoutLabel?.textContent?.startsWith(en['settings.sessionRoles.approvalTimeout']));
  assert.equal(timeoutLabel?.querySelector('.settings-scope-badge')?.textContent, en['settings.scope.immediate']);
  assert.equal(page.timeout.value, '60');
  const help = page.card.textContent ?? '';
  assert.ok(help.includes(en['settings.sessionRoles.approvalTimeoutHelp']));
  assert.ok(help.includes('Allowed range: 15–600s'), 'the allowed range is next to the input');
  const replacedLabel = page.card.querySelector('label[for="settings-session-roles-replaced-lead"]');
  assert.ok(replacedLabel?.textContent?.startsWith(en['settings.sessionRoles.previousLead']));
  assert.ok(help.includes(en['settings.sessionRoles.previousLeadHelp']));
  assert.deepEqual(
    [...page.replaced.options].map((o) => [o.value, o.textContent]),
    [['regular', 'Regular session (default)'], ['coordinator', 'Coordinator']],
  );
  assert.equal(page.replaced.value, 'regular');
});

// @req FR-MEM-011 AC-1
test('FR-MEM-011 AC-1: Save sends only the changed sessionRoles keys', async () => {
  const page = await renderSettings();
  await type(page.timeout, '120');
  await choose(page.replaced, 'coordinator');
  assert.equal(page.saveButton.disabled, false);
  await act(async () => { page.saveButton.click(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.deepEqual(patches, [{ sessionRoles: { approvalTimeoutSeconds: 120, replacedLead: 'coordinator' } }]);
});

// @req FR-MEM-011 AC-3
test('FR-MEM-011 AC-3: a wait outside 15..600 is named beside the input and nothing is sent', async () => {
  const page = await renderSettings();
  for (const bad of ['14', '601', '30.5']) {
    await type(page.timeout, bad);
    assert.equal(page.timeout.getAttribute('aria-invalid'), 'true', bad);
    const error = page.card!.querySelector('.ui-field-error')?.textContent ?? '';
    assert.ok(error.length > 0, `${bad}: an error beside the field`);
    assert.equal(page.saveButton.disabled, true, `${bad}: Save is off`);
  }
  await act(async () => { page.saveButton.click(); });
  assert.deepEqual(patches, []);
  await type(page.timeout, '15');
  assert.equal(page.timeout.getAttribute('aria-invalid'), null);
  assert.equal(page.saveButton.disabled, false, '15 is allowed');
});
