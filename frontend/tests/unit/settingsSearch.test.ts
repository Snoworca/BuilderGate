import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  SETTINGS_CARD_SEARCH_KEYS,
  filterSettingsCards,
  normalizeSettingsQuery,
  type SettingsSearchEntry,
} from '../../src/components/Settings/settingsSearch.ts';
import { SETTINGS_CARD_PAIRS, SETTINGS_CARD_SINGLES } from '../../src/components/Settings/settingsCardLayout.ts';

// FR-UIDS-027: the settings search matches a card by its title or by one of its field labels.

const entries: SettingsSearchEntry[] = [
  { id: 'language', title: 'Language', labels: ['Display language'] },
  { id: 'auth', title: 'Sign-in', labels: ['Session length', 'Current password'] },
  { id: 'cors', title: 'CORS', labels: ['Allowed origins'] },
];

test('FR-UIDS-027 AC-1: a query keeps the cards whose title or field label contains it, case-insensitive and trimmed', () => {
  assert.deepEqual(filterSettingsCards(entries, 'password'), ['auth'], 'a field label matches');
  assert.deepEqual(filterSettingsCards(entries, '  cOrS '), ['cors'], 'a title matches, case and spaces ignored');
  assert.deepEqual(filterSettingsCards(entries, 'LANG'), ['language']);
  assert.deepEqual(filterSettingsCards(entries, 'a'), ['language', 'auth', 'cors'], 'order kept');
  assert.equal(normalizeSettingsQuery('  Foo  '), 'foo');
});

test('FR-UIDS-027 AC-1: an empty or blank query keeps every card', () => {
  assert.deepEqual(filterSettingsCards(entries, ''), ['language', 'auth', 'cors']);
  assert.deepEqual(filterSettingsCards(entries, '   '), ['language', 'auth', 'cors']);
});

test('FR-UIDS-027 AC-2: a query nothing contains keeps no card', () => {
  assert.deepEqual(filterSettingsCards(entries, 'zzz-no-such-setting'), []);
});

test('FR-UIDS-027 AC-1: the index covers every card and every field label the page renders', () => {
  const cardIds: string[] = [...SETTINGS_CARD_PAIRS.flat(), ...SETTINGS_CARD_SINGLES];
  const resourceGroups = cardIds.filter((id) => id.startsWith('settings.resourceGroup.'));
  for (const id of cardIds) {
    if (resourceGroups.includes(id)) continue; // built from WAVE6_RESOURCE_LIMIT_GROUPS at render time
    assert.ok(id in SETTINGS_CARD_SEARCH_KEYS, `no search keys for ${id}`);
  }
  const indexed = new Set(Object.values(SETTINGS_CARD_SEARCH_KEYS).flatMap((card) => card.labels as readonly string[]));
  const source = readFileSync(new URL('../../src/components/Settings/SettingsPage.tsx', import.meta.url), 'utf8')
    + readFileSync(new URL('../../src/components/Settings/PasskeyCard.tsx', import.meta.url), 'utf8')
    + readFileSync(new URL('../../src/components/Settings/RemoteAccessCard.tsx', import.meta.url), 'utf8');
    + readFileSync(new URL('../../src/components/Settings/MessengerCard.tsx', import.meta.url), 'utf8');
  const rendered = [...source.matchAll(/(?<![-\w])label=\{t\('([^']+)'\)\}/g)].map((match) => match[1]);
  assert.ok(rendered.length >= 30, 'the page labels were found');
  for (const key of rendered) assert.ok(indexed.has(key), `label ${key} is not searchable`);
});

test('FR-MSG-026 AC-5: the Messenger card is found by its title and by its switch label', () => {
  const keys = SETTINGS_CARD_SEARCH_KEYS.messenger;
  assert.equal(keys.title, 'settings.messenger.title');
  // FR-MSG-029 AC-8 AC-10, FR-MSG-030 AC-1: the storage fields the card renders are searchable too.
  assert.deepEqual([...keys.labels], [
    'settings.messenger.moveSuggestion', 'settings.messenger.storageLimit', 'settings.messenger.maxFile',
    'settings.messenger.filesDir', 'settings.messenger.logsDir',
    // FR-MSG-038 AC-6: the agent download folder field is searchable too.
    'settings.messenger.agentDownloadDir',
  ]);
  const page = readFileSync(new URL('../../src/components/Settings/SettingsPage.tsx', import.meta.url), 'utf8');
  assert.match(page, /const staticIds: SettingsSearchCardId\[\] = \[[^\]]*'messenger'/, 'the page indexes the card');
  const card = readFileSync(new URL('../../src/components/Settings/MessengerCard.tsx', import.meta.url), 'utf8');
  assert.match(card, /\{t\('settings\.messenger\.moveSuggestion'\)\}/, 'the card renders the indexed label');
});

test('FR-UIDS-027 AC-1 AC-3: the mobile search input is 16px or more and the chips are 36px with a 44px hit area', () => {
  const css = readFileSync(new URL('../../src/components/Settings/SettingsPage.css', import.meta.url), 'utf8');
  assert.match(css, /\.settings-page-mobile \.settings-search-input\s*\{[^}]*font-size:\s*(?:16px|var\(--fs-lg\))/);
  // --fs-lg is the 16px step: below 16px iOS zooms the page when the field takes focus.
  assert.match(readFileSync(new URL('../../src/styles/tokens.css', import.meta.url), 'utf8'), /--fs-lg:\s*16px/);
  assert.match(css, /\.settings-jump-chip\s*\{[^}]*min-height:\s*36px/);
  assert.match(css, /\.settings-jump-chip::after\s*\{[^}]*inset:\s*-4px/);
});
