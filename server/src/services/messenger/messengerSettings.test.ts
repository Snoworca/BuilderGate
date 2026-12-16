// FR-MSG-026, FR-MSG-027: the messenger settings (data/messenger/settings.json) have one owner that reads,
// validates and patches every key; the store and the room service both go through it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  MESSENGER_SETTINGS_DEFAULTS,
  applyMessengerSettingsPatch,
  messengerSettingsView,
  messengerStorageDirs,
  readMessengerSettings,
  withStorageDirectory,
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
  assert.deepEqual(view, { hasWebhook: true, hideMoveSuggestion: true, maxFileBytes: 26_214_400, storageLimitBytes: 1_073_741_824, photoResize: true, agentDownloadDir: '', ccMaxDelayMinutes: 30 });
  assert.deepEqual(messengerSettingsView(MESSENGER_SETTINGS_DEFAULTS), { hasWebhook: false, hideMoveSuggestion: false, maxFileBytes: 26_214_400, storageLimitBytes: 1_073_741_824, photoResize: true, agentDownloadDir: '', ccMaxDelayMinutes: 30 });
  assert.equal(JSON.stringify(view).includes('SECRET'), false);
});

const MiB = 1_048_576;
const GiB = 1_073_741_824;
const TiB = 1_099_511_627_776;

test('FR-MSG-029 AC-11: unset sizes are maxFileBytes 25 MiB and storageLimitBytes 1 GiB', () => {
  assert.equal(MESSENGER_SETTINGS_DEFAULTS.maxFileBytes, 26_214_400);
  assert.equal(MESSENGER_SETTINGS_DEFAULTS.storageLimitBytes, 1_073_741_824);
  const read = readMessengerSettings({ webhookUrl: 'https://chat.example/hook' });
  assert.equal(read.maxFileBytes, 26_214_400);
  assert.equal(read.storageLimitBytes, 1_073_741_824);
  const bad = readMessengerSettings({ maxFileBytes: 'big', storageLimitBytes: -1 });
  assert.deepEqual([bad.maxFileBytes, bad.storageLimitBytes], [26_214_400, 1_073_741_824], 'a bad stored value takes the default');
});

test('FR-MSG-029 AC-7: storageLimitBytes takes 100 MiB to 1 TiB, not below maxFileBytes, and refuses anything else', () => {
  const current = MESSENGER_SETTINGS_DEFAULTS;
  for (const ok of [100 * MiB, 5 * GiB, TiB]) {
    const result = applyMessengerSettingsPatch(current, { storageLimitBytes: ok });
    assert.equal(result.ok && result.settings.storageLimitBytes, ok, String(ok));
  }
  for (const bad of [100 * MiB - 1, TiB + 1, 1.5 * GiB + 0.5, '1073741824', null, -5]) {
    const result = applyMessengerSettingsPatch(current, { storageLimitBytes: bad });
    assert.deepEqual(result.ok === false ? [result.code, Object.keys(result.fieldErrors)] : [], ['VALIDATION_ERROR', ['storageLimitBytes']], String(bad));
  }
  const big = applyMessengerSettingsPatch(current, { maxFileBytes: 2 * GiB, storageLimitBytes: 3 * GiB });
  assert.equal(big.ok, true);
  if (!big.ok) return;
  const below = applyMessengerSettingsPatch(big.settings, { storageLimitBytes: GiB });
  assert.deepEqual(below.ok === false ? Object.keys(below.fieldErrors) : [], ['storageLimitBytes'], 'below maxFileBytes');
});

test('FR-MSG-029 AC-10: maxFileBytes takes 1 MiB to 2 GiB, not above storageLimitBytes, and refuses anything else', () => {
  const current = MESSENGER_SETTINGS_DEFAULTS;
  for (const ok of [MiB, 25 * MiB, GiB]) {
    const result = applyMessengerSettingsPatch(current, { maxFileBytes: ok });
    assert.equal(result.ok && result.settings.maxFileBytes, ok, String(ok));
  }
  for (const bad of [MiB - 1, 2 * GiB + 1, 0, 3.5, 'x', true]) {
    const result = applyMessengerSettingsPatch(current, { maxFileBytes: bad });
    assert.deepEqual(result.ok === false ? Object.keys(result.fieldErrors) : [], ['maxFileBytes'], String(bad));
  }
  const above = applyMessengerSettingsPatch(current, { maxFileBytes: 2 * GiB });
  assert.deepEqual(above.ok === false ? Object.keys(above.fieldErrors) : [], ['maxFileBytes'], 'above the 1 GiB storage limit');
  const read = readMessengerSettings({ maxFileBytes: 2 * GiB, storageLimitBytes: GiB });
  assert.equal(read.maxFileBytes <= read.storageLimitBytes, true, 'a stored pair that breaks the rule is not kept');
});

test('FR-MSG-030 AC-1: unset directories are <data/messenger>/files and <data/messenger>, logs under <logsDir>/rooms', () => {
  const data = path.resolve('/srv/data/messenger');
  assert.equal(MESSENGER_SETTINGS_DEFAULTS.filesDir, undefined);
  assert.equal(MESSENGER_SETTINGS_DEFAULTS.logsDir, undefined);
  assert.deepEqual(messengerStorageDirs(MESSENGER_SETTINGS_DEFAULTS, data), { filesDir: path.join(data, 'files'), logsDir: data, roomsDir: path.join(data, 'rooms') });
  const moved = withStorageDirectory(withStorageDirectory(MESSENGER_SETTINGS_DEFAULTS, 'files', path.resolve('/mnt/big/files'), 'st_files1'), 'logs', path.resolve('/mnt/big/logs'), 'st_logs1');
  assert.deepEqual(messengerStorageDirs(moved, data), {
    filesDir: path.resolve('/mnt/big/files'), logsDir: path.resolve('/mnt/big/logs'), roomsDir: path.join(path.resolve('/mnt/big/logs'), 'rooms'),
  });
  assert.equal(Object.isFrozen(moved), true);
  const reread = readMessengerSettings(JSON.parse(JSON.stringify(moved)));
  assert.deepEqual([reread.filesDir, reread.logsDir, reread.filesStoreId, reread.logsStoreId], [path.resolve('/mnt/big/files'), path.resolve('/mnt/big/logs'), 'st_files1', 'st_logs1']);
  assert.equal(readMessengerSettings({ filesDir: 'relative/dir' }).filesDir, undefined, 'only an absolute path is kept');
});

test('FR-MSG-030 AC-3: a directory or a store id is never set by a plain patch; only a move changes them', () => {
  for (const key of ['filesDir', 'logsDir', 'filesStoreId', 'logsStoreId']) {
    const result = applyMessengerSettingsPatch(MESSENGER_SETTINGS_DEFAULTS, { [key]: path.resolve('/mnt/x') });
    assert.deepEqual(result.ok === false ? Object.keys(result.fieldErrors) : [], [key], key);
  }
});

test('FR-MSG-034 AC-1: photoResize is on when it was never set, is a boolean key and is in the view', () => {
  assert.equal(MESSENGER_SETTINGS_DEFAULTS.photoResize, true);
  assert.equal(readMessengerSettings({}).photoResize, true);
  assert.equal(readMessengerSettings({ photoResize: 'no' }).photoResize, true, 'a non-boolean value takes the default');
  assert.equal(readMessengerSettings({ photoResize: false }).photoResize, false);
  const off = applyMessengerSettingsPatch(readMessengerSettings({}), { photoResize: false });
  assert.equal(off.ok && off.settings.photoResize, false);
  assert.equal(applyMessengerSettingsPatch(readMessengerSettings({}), { photoResize: 1 }).ok, false);
  assert.equal(messengerSettingsView(readMessengerSettings({ photoResize: false })).photoResize, false);
  assert.equal(messengerSettingsView(readMessengerSettings({})).photoResize, true);
});

// @req FR-MSG-038 AC-6
test('FR-MSG-038 AC-6: agentDownloadDir is empty by default, takes an absolute directory, and is cleared by an empty value', () => {
  assert.equal(MESSENGER_SETTINGS_DEFAULTS.agentDownloadDir, undefined);
  assert.equal(messengerSettingsView(readMessengerSettings({})).agentDownloadDir, '');
  const set = applyMessengerSettingsPatch(readMessengerSettings({}), { agentDownloadDir: path.resolve('/mnt/agents') });
  assert.equal(set.ok && set.settings.agentDownloadDir, path.resolve('/mnt/agents'));
  assert.equal(set.ok && messengerSettingsView(set.settings).agentDownloadDir, path.resolve('/mnt/agents'));
  const relative = applyMessengerSettingsPatch(readMessengerSettings({}), { agentDownloadDir: 'downloads' });
  assert.deepEqual(relative.ok === false ? Object.keys(relative.fieldErrors) : [], ['agentDownloadDir']);
  const cleared = set.ok ? applyMessengerSettingsPatch(set.settings, { agentDownloadDir: '' }) : set;
  assert.equal(cleared.ok && cleared.settings.agentDownloadDir, undefined);
  assert.equal(readMessengerSettings({ agentDownloadDir: path.resolve('/mnt/agents') }).agentDownloadDir, path.resolve('/mnt/agents'));
  assert.equal(readMessengerSettings({ agentDownloadDir: 'relative' }).agentDownloadDir, undefined, 'only an absolute path is kept');
});
