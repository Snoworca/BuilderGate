import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  REMOTE_ACCESS_DEFAULT_PORT,
  addDeviceBlockKey,
  draftFromStatus,
  formatLastHandshake,
  normalizeDeviceName,
  parseListenPort,
  qrImageSrc,
  remoteAccessStateView,
  settingsPatch,
} from '../../src/components/Settings/remoteAccessModel.ts';
import { API_ERROR_KEYS } from '../../src/services/apiErrorMessages.ts';
import type { RemoteAccessStatus } from '../../src/types/remoteAccess.ts';

// FR-WG-001 / FR-WG-002 / FR-WG-003: the remote access (WireGuard) settings card, its pure parts.

const status = (over: Partial<RemoteAccessStatus> = {}): RemoteAccessStatus => ({
  enabled: false,
  listenPort: 51820,
  endpointHost: '',
  tunnelOnly: false,
  state: 'off',
  error: null,
  serverPublicKey: null,
  tunnelAddress: '10.77.0.1',
  sidecarAvailable: true,
  devices: [],
  ...over,
});

test('FR-WG-001 AC-1 AC-6: the UDP port takes whole numbers 1024-65535 and defaults to 51820', () => {
  assert.equal(REMOTE_ACCESS_DEFAULT_PORT, 51820);
  assert.equal(parseListenPort('51820'), 51820);
  assert.equal(parseListenPort(' 1024 '), 1024);
  assert.equal(parseListenPort('65535'), 65535);
  for (const bad of ['', '1023', '65536', '5182.5', 'abc', '-1', '0', '1e4']) {
    assert.equal(parseListenPort(bad), null, bad);
  }
});

test('FR-WG-001 AC-6 / FR-WG-003 AC-3: the draft starts from the status and only changed fields are sent', () => {
  const current = status({ enabled: true, listenPort: 51820, endpointHost: 'home.example.com', tunnelOnly: false });
  const draft = draftFromStatus(current);
  assert.deepEqual(draft, { enabled: true, listenPort: '51820', endpointHost: 'home.example.com', tunnelOnly: false });
  assert.deepEqual(settingsPatch(draft, current), { ok: true, patch: {} }, 'nothing changed');
  assert.deepEqual(
    settingsPatch({ ...draft, listenPort: '51821', endpointHost: '  203.0.113.7 ', tunnelOnly: true }, current),
    { ok: true, patch: { listenPort: 51821, endpointHost: '203.0.113.7', tunnelOnly: true } },
    'the address is trimmed',
  );
  assert.deepEqual(settingsPatch({ ...draft, enabled: false }, current), { ok: true, patch: { enabled: false } });
  assert.deepEqual(settingsPatch({ ...draft, listenPort: '80' }, current), { ok: false, error: 'port' });
});

test('FR-WG-001 AC-3: each state has its own label and tone; an error carries the server message', () => {
  assert.deepEqual(remoteAccessStateView(status()), { key: 'settings.remoteAccess.state.off', tone: 'neutral', detail: null });
  assert.equal(remoteAccessStateView(status({ state: 'starting' })).key, 'settings.remoteAccess.state.starting');
  assert.equal(remoteAccessStateView(status({ state: 'running' })).tone, 'ok');
  assert.deepEqual(
    remoteAccessStateView(status({ state: 'error', error: 'listen udp :51820: address already in use' })),
    { key: 'settings.remoteAccess.state.error', tone: 'danger', detail: 'listen udp :51820: address already in use' },
  );
});

test('FR-WG-002 AC-3: adding a device is blocked without an external address, with the server reason', () => {
  assert.equal(addDeviceBlockKey(status()), 'apiError.REMOTE_ACCESS_ENDPOINT_REQUIRED');
  assert.equal(addDeviceBlockKey(status({ endpointHost: '   ' })), 'apiError.REMOTE_ACCESS_ENDPOINT_REQUIRED');
  assert.equal(addDeviceBlockKey(status({ endpointHost: 'home.example.com' })), null);
  assert.equal(addDeviceBlockKey(status({ endpointHost: 'home.example.com', sidecarAvailable: false })), 'settings.remoteAccess.noSidecar');
});

test('FR-WG-002 AC-3: every remote access error code the server answers maps to an apiError key in both catalogs', () => {
  const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
  const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
  for (const code of ['REMOTE_ACCESS_ENDPOINT_REQUIRED', 'REMOTE_ACCESS_SUBNET_FULL', 'REMOTE_ACCESS_DEVICE_NOT_FOUND', 'REMOTE_ACCESS_SIDECAR_UNAVAILABLE']) {
    const key = (API_ERROR_KEYS as Record<string, string>)[code];
    assert.equal(key, `apiError.${code}`);
    assert.ok(en[key] && ko[key], `${key} in both catalogs`);
  }
});

test('FR-WG-002 AC-1: a device name is trimmed and 1-40 characters', () => {
  assert.equal(normalizeDeviceName('  iPhone  '), 'iPhone');
  assert.equal(normalizeDeviceName('   '), null);
  assert.equal(normalizeDeviceName('x'.repeat(40)), 'x'.repeat(40));
  assert.equal(normalizeDeviceName('x'.repeat(41)), null);
});

test('FR-WG-002 AC-4: the last connection reads relative in the active language, absolute after a day, null when never', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  assert.equal(formatLastHandshake(null, now, 'en'), null);
  assert.equal(formatLastHandshake('2026-12-01T11:55:00Z', now, 'en'), '5 minutes ago');
  assert.equal(formatLastHandshake('2026-12-01T11:55:00Z', now, 'ko'), '5분 전');
  assert.equal(formatLastHandshake('2026-12-01T09:00:00Z', now, 'en'), '3 hours ago');
  assert.equal(formatLastHandshake('2026-12-01T11:59:50Z', now, 'en'), 'now');
  const old = '2026-11-20T08:00:00Z';
  assert.equal(formatLastHandshake(old, now, 'en'), new Date(old).toLocaleString('en'));
  assert.equal(formatLastHandshake('not a date', now, 'en'), 'not a date');
});

test('FR-WG-002 AC-1: the QR SVG becomes an image data URL, never markup', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect/></svg>';
  const src = qrImageSrc(svg);
  assert.ok(src.startsWith('data:image/svg+xml;utf8,'));
  assert.equal(decodeURIComponent(src.slice('data:image/svg+xml;utf8,'.length)), svg);
  assert.doesNotMatch(src.slice('data:image/svg+xml;utf8,'.length), /[<>"#]/, 'fully escaped');
});
