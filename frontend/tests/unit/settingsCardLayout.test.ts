import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SETTINGS_CARD_PAIRS, SETTINGS_CARD_SINGLES, settingsCardOrder } from '../../src/components/Settings/settingsCardLayout.ts';

// FR-UIDS-021 AC-8: settings cards that share a row are of similar height and topic.

test('FR-UIDS-021 AC-8: every card has one place and the rows pair cards of similar size', () => {
  const ids = [...SETTINGS_CARD_PAIRS.flat(), ...SETTINGS_CARD_SINGLES];
  assert.equal(new Set(ids).size, ids.length, 'a card appears twice');
  assert.equal(ids.length, 21);
  // measured natural heights (px, 1268px window, ko) on 2026-11-30
  const measured: Record<string, number> = {
    language: 134, theme: 134, auth: 584, twoFactor: 442, passkey: 359, cors: 356, pty: 386,
    'settings.resourceGroup.snapshots': 416, grid: 234, redraw: 276, mobileScroll: 152,
    'settings.resourceGroup.hiddenOutput': 192, 'settings.resourceGroup.serverOutput': 516,
    'settings.resourceGroup.browserQueue': 616, sessionSave: 356, 'settings.resourceGroup.runtimeLimits': 316,
    sessionFiles: 936, usage: 950,
    // added at the #300 merge, measured the same way: the five cards also measured then (language,
    // auth, twoFactor, cors, pty) each read 58px above this table, so 58px is taken off both.
    sessionRoles: 234, memory: 114,
    // FR-WG-001: not measured in a browser (this lane runs no browser); estimated from its rows
    // (state, switch, two fields with help, the tunnel-only option, save, the device list and the
    // add row) at the same width. Re-measure and replace when it is first opened at 1268px.
    remoteAccess: 690,
  };
  for (const [left, right] of SETTINGS_CARD_PAIRS) {
    assert.ok(Math.abs(measured[left] - measured[right]) <= 150, `${left} / ${right}`);
  }
  // order follows the pairs: left gets the odd slot, right the even one
  SETTINGS_CARD_PAIRS.forEach(([left, right], row) => {
    assert.equal(settingsCardOrder(left), row * 2 + 1);
    assert.equal(settingsCardOrder(right), row * 2 + 2);
  });
  // a single card takes a row of its own after the pairs
  SETTINGS_CARD_SINGLES.forEach((id, index) => {
    assert.equal(settingsCardOrder(id), (SETTINGS_CARD_PAIRS.length + index) * 2 + 1);
  });
});

test('FR-UIDS-021 AC-8: the settings page places every card by that order', () => {
  const source = readFileSync(new URL('../../src/components/Settings/SettingsPage.tsx', import.meta.url), 'utf8');
  const cards = source.match(/<Card\b[^>]*>/g) ?? [];
  assert.ok(cards.length >= 13);
  for (const tag of cards) assert.match(tag, /\border=\{settingsCardOrder\(/, tag);
  assert.match(source, /<PasskeyCard order=\{settingsCardOrder\('passkey'\)\}/);
  assert.match(source, /<RemoteAccessCard order=\{settingsCardOrder\('remoteAccess'\)\}/);
});
