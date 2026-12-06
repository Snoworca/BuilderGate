import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SETTINGS_CARD_PAIRS, settingsCardOrder } from '../../src/components/Settings/settingsCardLayout.ts';

// FR-UIDS-021 AC-8: settings cards that share a row are of similar height and topic.
// FR-MEM-026 AC-4: the lead and coordinator card is gone, so the memory card has no partner; with an
// odd number of cards the shortest one ends the grid alone, where it leaves the smallest empty half.
// OBS-BGSTAB-012 AC-8 (#330): the diagnostics card, one check box like memory, pairs with memory.
// FR-MSG-026 AC-5 (#362): the Messenger card, one switch like memory, ends the grid alone.

test('FR-UIDS-021 AC-8: every card has one place and the rows pair cards of similar size', () => {
  const ids = SETTINGS_CARD_PAIRS.flat();
  assert.equal(new Set(ids).size, ids.length, 'a card appears twice');
  assert.equal(ids.length, 22);
  assert.ok((ids as readonly string[]).includes('decision'), 'SEC-DEC-004 AC-8: the decision card has a place');
  assert.ok((ids as readonly string[]).includes('messenger'), 'FR-MSG-026 AC-5: the messenger card has a place');
  assert.ok((ids as readonly string[]).includes('diagnostics'), 'OBS-BGSTAB-012 AC-8: the diagnostics card has a place');
  assert.equal((ids as readonly string[]).includes('sessionRoles'), false, 'FR-MEM-026 AC-4: no lead and coordinator card');
  // measured natural heights (px, 1268px window, ko) on 2026-11-30
  const measured: Record<string, number> = {
    language: 134, theme: 134, auth: 584, twoFactor: 442, passkey: 359, cors: 356, pty: 386,
    'settings.resourceGroup.snapshots': 416, grid: 234, redraw: 276, mobileScroll: 152,
    'settings.resourceGroup.hiddenOutput': 192, 'settings.resourceGroup.serverOutput': 516,
    'settings.resourceGroup.browserQueue': 616, sessionSave: 356, 'settings.resourceGroup.runtimeLimits': 316,
    sessionFiles: 936, usage: 950,
    // added at the #300 merge, measured the same way: the five cards also measured then (language,
    // auth, twoFactor, cors, pty) each read 58px above this table, so 58px is taken off.
    memory: 114,
    // OBS-BGSTAB-012 AC-8: not measured in a browser. One check box with a one-line help, the same
    // shape as the memory card, so it is taken to be the memory card's height.
    diagnostics: 114,
    // FR-MSG-026 AC-5: not measured in a browser. One switch with a one-line help, the memory card's shape.
    messenger: 114,
    // SEC-DEC-004 AC-8: not measured in a browser. One switch with a one-line help, the memory card's shape.
    decision: 114,
  };
  const rows = SETTINGS_CARD_PAIRS as readonly (readonly string[])[];
  rows.forEach((row, index) => {
    if (row.length === 1) {
      assert.equal(index, rows.length - 1, `${row[0]}: only the last row may hold one card`);
      assert.equal(measured[row[0]], Math.min(...Object.values(measured)), 'the card alone is the shortest');
      return;
    }
    const [left, right] = row;
    assert.ok(Math.abs(measured[left] - measured[right]) <= 150, `${left} / ${right}`);
  });
  // order follows the pairs: left gets the odd slot, right the even one
  rows.forEach((row, index) => {
    row.forEach((id, column) => assert.equal(settingsCardOrder(id), index * 2 + column + 1, id));
  });
});

test('FR-UIDS-021 AC-8: the settings page places every card by that order', () => {
  const source = readFileSync(new URL('../../src/components/Settings/SettingsPage.tsx', import.meta.url), 'utf8');
  const cards = source.match(/<Card\b[^>]*>/g) ?? [];
  assert.ok(cards.length >= 13);
  for (const tag of cards) assert.match(tag, /\border=\{settingsCardOrder\(/, tag);
  assert.match(source, /<PasskeyCard order=\{settingsCardOrder\('passkey'\)\}/);
  // FR-MSG-026 AC-5: the self-saving Messenger card, placed and searchable like the passkey card.
  assert.match(source, /<MessengerCard order=\{settingsCardOrder\('messenger'\)\} hidden=\{!shownCardIds\.has\('messenger'\)\}/);
});
