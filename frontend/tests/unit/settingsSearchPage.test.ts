// FR-UIDS-027: the settings search and the mobile jump chips on the real Settings page, rendered
// under jsdom with the server calls faked (same fakes as themeSettingsCard.test.ts). Runs through
// test:unit:terminal-view-behavior (tsx + module mocks + asset stubs).
// @req FR-UIDS-027
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { SettingsSnapshot } from '../../src/types/settings.ts';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const capability = { applyScope: 'immediate', available: true, writeOnly: false } as const;

/** Only what the page reads while it renders; the resource-limit cards stay hidden. */
const snapshot = {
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
  },
  capabilities: {
    'pty.shell': { ...capability, options: ['auto'] },
    'pty.useConpty': { ...capability, available: false },
  },
  secretState: { authPasswordConfigured: true, smtpPasswordConfigured: false },
  excludedSections: [],
} as unknown as SettingsSnapshot;

mock.module('../../src/services/api.ts', {
  namedExports: {
    settingsApi: { getSettings: async () => structuredClone(snapshot) },
    sessionSnapshotApi: { getStatus: async () => ({ autoSave: null }) },
    authApi: { getTotpQr: async () => null },
    // The usage form below the theme card stays on its loading line.
    usageLimitsApi: { get: () => new Promise(() => {}) },
    // IR-DEC-009 AC-4: the Telegram part of the decision card stays on its loading line too.
    decisionTelegramApi: { get: () => new Promise(() => {}), getSessionChat: () => new Promise(() => {}) },
    // The passkey card (FR-PASSKEY-001) also stays on its loading line.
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

const view = () => document.defaultView as Window & typeof globalThis;

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
});

async function renderSettings(isMobile: boolean) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(SettingsPage, { visible: true, isMobile, onBack: () => {} }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  return container;
}

const cardsOf = (container: HTMLElement) => [...container.querySelectorAll('.settings-grid > .settings-card')] as HTMLElement[];
const titleOf = (card: HTMLElement) => card.querySelector('.settings-card-heading h3')?.textContent ?? '';
const shownTitles = (container: HTMLElement) => cardsOf(container).filter((card) => !card.hidden).map(titleOf);

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(view().HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new (view().Event)('input', { bubbles: true }));
  });
}

function searchInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector('.settings-scroll input[type="search"]') as HTMLInputElement | null;
  assert.ok(input, 'a search input in the settings content');
  return input;
}

for (const isMobile of [false, true]) {
  test(`FR-UIDS-027 AC-1: typing filters the cards by title or field label (${isMobile ? 'mobile' : 'desktop'})`, async () => {
    const container = await renderSettings(isMobile);
    const input = searchInput(container);
    const label = container.querySelector(`label[for="${input.id}"]`) ?? input.closest('label');
    assert.equal(input.getAttribute('aria-label') ?? label?.textContent, en['settings.search.label'], 'the input is labelled');
    const all = shownTitles(container);
    assert.ok(all.length > 5);

    // by a field label only: "Current password" lives in the sign-in card
    await typeInto(input, `  ${en['settings.auth.currentPassword'].toUpperCase()} `);
    assert.deepEqual(shownTitles(container), [en['settings.auth.title']]);
    // by a title
    await typeInto(input, en['settings.theme.title'].toLowerCase());
    assert.ok(shownTitles(container).includes(en['settings.theme.title']));
    assert.ok(!shownTitles(container).includes(en['settings.auth.title']));
    // hidden, not unmounted
    assert.equal(cardsOf(container).length, all.length, 'hidden cards stay in the page');

    await typeInto(input, '');
    assert.deepEqual(shownTitles(container), all, 'clearing restores every card');
  });
}

test('FR-UIDS-027 AC-1: a draft value survives its card being filtered out', async () => {
  const container = await renderSettings(false);
  const issuer = container.querySelector('[data-testid="twofactor-issuer"]') as HTMLInputElement;
  await typeInto(issuer, 'Changed Issuer');
  const save = container.querySelector('[data-testid="settings-save-button"]') as HTMLButtonElement;
  assert.equal(save.disabled, false);
  const input = searchInput(container);
  await typeInto(input, 'cors');
  assert.ok(!shownTitles(container).includes(en['settings.twoFactor.title']));
  await typeInto(input, '');
  assert.equal((container.querySelector('[data-testid="twofactor-issuer"]') as HTMLInputElement).value, 'Changed Issuer');
  assert.equal(save.disabled, false, 'the change can still be saved');
});

test('FR-UIDS-027 AC-2: no match shows a no-matching-settings message', async () => {
  const container = await renderSettings(false);
  assert.equal(container.querySelector('[data-testid="settings-search-empty"]'), null, 'no message before a search');
  await typeInto(searchInput(container), 'zzz-no-such-setting');
  assert.deepEqual(shownTitles(container), []);
  const empty = container.querySelector('[data-testid="settings-search-empty"]');
  assert.equal(empty?.textContent, en['settings.search.empty']);
});

test('FR-UIDS-027 AC-3: on mobile a chip per shown card scrolls that card into view; desktop has none', async () => {
  const desktop = await renderSettings(false);
  assert.equal(desktop.querySelector('.settings-jump-chip'), null, 'desktop shows no chips');
  for (const cleanup of [...mounted]) await cleanup();

  const container = await renderSettings(true);
  const chipsOf = () => [...container.querySelectorAll('.settings-jump-row .settings-jump-chip')] as HTMLButtonElement[];
  const shown = shownTitles(container);
  // chips follow the grid order (CSS order), the same order the cards read in
  const ordered = cardsOf(container).filter((card) => !card.hidden)
    .sort((a, b) => Number(a.style.order) - Number(b.style.order)).map(titleOf);
  assert.deepEqual(chipsOf().map((chip) => chip.textContent), ordered);
  assert.equal(chipsOf().length, shown.length);
  assert.ok(searchInput(container).compareDocumentPosition(chipsOf()[0]) & 4, 'the chips sit under the search box');

  const scrolled: Element[] = [];
  const proto = view().Element.prototype as Element & { scrollIntoView: unknown };
  const original = proto.scrollIntoView;
  proto.scrollIntoView = function (this: Element) { scrolled.push(this); };
  try {
    const target = chipsOf().find((chip) => chip.textContent === en['settings.redraw.title'])!;
    await act(async () => { target.click(); });
    assert.equal(scrolled.length, 1);
    assert.equal(titleOf(scrolled[0] as HTMLElement), en['settings.redraw.title']);
    assert.ok(scrolled[0].closest('.settings-scroll'));
  } finally {
    proto.scrollIntoView = original;
  }

  await typeInto(searchInput(container), en['settings.auth.currentPassword']);
  assert.deepEqual(chipsOf().map((chip) => chip.textContent), [en['settings.auth.title']], 'chips follow the filter');
});
