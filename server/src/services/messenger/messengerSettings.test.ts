// FR-MSG-026, FR-MSG-027: the messenger settings (data/messenger/settings.json) have one owner that reads,
// validates and patches every key; the store and the room service both go through it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MESSENGER_SETTINGS_DEFAULTS,
  applyMessengerSettingsPatch,
  messengerSettingsView,
  readMessengerSettings,
} from './messengerSettings.js';

test('FR-MSG-026 AC-1: reading keeps every known valid key and puts the default in place of an invalid value', () => {
  const kept = readMessengerSettings({ webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: true });
  assert.equal(kept.webhookUrl, 'https://chat.example/hook');
  assert.equal(kept.hideMoveSuggestion, true);
  const defaulted = readMessengerSettings({ webhookUrl: 42, hideMoveSuggestion: 'yes', stray: 1 });
  assert.equal(defaulted.webhookUrl, undefined, 'a webhook that is not an http(s) address is dropped');
  assert.equal(defaulted.hideMoveSuggestion, false, 'a non-boolean flag takes the default');
  assert.equal('stray' in defaulted, false, 'an unknown key is not kept');
  for (const raw of [null, undefined, 'text', [1, 2], 7]) {
    assert.equal(readMessengerSettings(raw).hideMoveSuggestion, false, String(raw));
    assert.equal(readMessengerSettings(raw).webhookUrl, undefined, String(raw));
  }
});

test('FR-MSG-027 AC-2: with no choice made the move suggestion is not hidden', () => {
  assert.equal(MESSENGER_SETTINGS_DEFAULTS.hideMoveSuggestion, false);
  assert.equal(readMessengerSettings({}).hideMoveSuggestion, false);
  assert.equal(readMessengerSettings({ webhookUrl: 'https://chat.example/hook' }).hideMoveSuggestion, false);
});

test('FR-MSG-026 AC-2: a patch with an unknown key or a bad value is refused by name and changes nothing', () => {
  const current = readMessengerSettings({ webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: true });
  const before = JSON.stringify(current);
  const unknown = applyMessengerSettingsPatch(current, { colour: 'red' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.ok === false && unknown.code, 'VALIDATION_ERROR');
  assert.deepEqual(unknown.ok === false ? Object.keys(unknown.fieldErrors) : [], ['colour']);
  const badFlag = applyMessengerSettingsPatch(current, { hideMoveSuggestion: 'true' });
  assert.deepEqual(badFlag.ok === false ? [badFlag.code, Object.keys(badFlag.fieldErrors)] : [], ['VALIDATION_ERROR', ['hideMoveSuggestion']]);
  const badUrl = applyMessengerSettingsPatch(current, { webhookUrl: 'ftp://chat.example/hook' });
  assert.deepEqual(badUrl.ok === false ? Object.keys(badUrl.fieldErrors) : [], ['webhookUrl']);
  const mixed = applyMessengerSettingsPatch(current, { hideMoveSuggestion: false, colour: 'red' });
  assert.equal(mixed.ok, false, 'one bad key refuses the whole patch');
  for (const notObject of [null, 'x', [true], 3]) assert.equal(applyMessengerSettingsPatch(current, notObject).ok, false, String(notObject));
  assert.equal(JSON.stringify(current), before, 'the current settings are untouched');
});

test('FR-MSG-026 AC-2: a patch parsed from JSON with the own key "__proto__" is refused by name', () => {
  const current = readMessengerSettings({ webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: true });
  const patch: unknown = JSON.parse('{"__proto__":1}');
  const refused = applyMessengerSettingsPatch(current, patch);
  assert.equal(refused.ok, false, 'the key is not a messenger setting');
  assert.deepEqual(refused.ok === false ? [refused.code, Object.keys(refused.fieldErrors)] : [], ['VALIDATION_ERROR', ['__proto__']]);
  const mixed = applyMessengerSettingsPatch(current, JSON.parse('{"__proto__":{"hideMoveSuggestion":false},"colour":"red"}'));
  assert.deepEqual(mixed.ok === false ? Object.keys(mixed.fieldErrors).sort() : [], ['__proto__', 'colour']);
});

test('FR-MSG-026 AC-3, FR-MSG-015 AC-3: a valid patch returns new settings that keep every key it does not name', () => {
  const current = readMessengerSettings({ webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: true });
  const webhook = applyMessengerSettingsPatch(current, { webhookUrl: '  https://chat.example/other  ' });
  assert.equal(webhook.ok, true);
  if (!webhook.ok) return;
  assert.equal(webhook.settings.webhookUrl, 'https://chat.example/other', 'trimmed');
  assert.equal(webhook.settings.hideMoveSuggestion, true, 'a webhook save keeps the other key');
  assert.notEqual(webhook.settings, current, 'a new object');
  assert.equal(current.webhookUrl, 'https://chat.example/hook', 'the old object is not changed');
  assert.equal(Object.isFrozen(webhook.settings), true, 'settings are immutable and replaced by reference');
  const cleared = applyMessengerSettingsPatch(webhook.settings, { webhookUrl: '' });
  assert.equal(cleared.ok && cleared.settings.webhookUrl, undefined, 'an empty address clears the webhook');
  assert.equal(cleared.ok && cleared.settings.hideMoveSuggestion, true);
  const shown = applyMessengerSettingsPatch(current, { hideMoveSuggestion: false });
  assert.equal(shown.ok && shown.settings.hideMoveSuggestion, false);
  assert.equal(shown.ok && shown.settings.webhookUrl, 'https://chat.example/hook');
});

test('FR-MSG-026 AC-7: the messenger settings stay out of the runtime config and its pinned inventory', () => {
  for (const file of ['../../schemas/config.schema.ts', '../../schemas/settingsInventory.json', '../RuntimeConfigStore.ts', '../SettingsService.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const key of ['hideMoveSuggestion', 'messengerSettings']) assert.equal(source.includes(key), false, `${file} names ${key}`);
  }
});

test('FR-MSG-026 AC-4, FR-MSG-015 AC-1: the settings view says whether a webhook is set and never carries the address', () => {
  const view = messengerSettingsView(readMessengerSettings({ webhookUrl: 'https://chat.example/hook?key=SECRET', hideMoveSuggestion: true }));
  assert.deepEqual(view, { hasWebhook: true, hideMoveSuggestion: true });
  assert.deepEqual(messengerSettingsView(MESSENGER_SETTINGS_DEFAULTS), { hasWebhook: false, hideMoveSuggestion: false });
});
