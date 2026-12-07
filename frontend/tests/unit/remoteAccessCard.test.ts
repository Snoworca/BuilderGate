// FR-WG-001 / FR-WG-002 / FR-WG-003: the remote access (WireGuard) settings card rendered under
// jsdom with remoteAccessApi faked. Runs through test:unit:terminal-view-behavior
// (tsx + module mocks + asset stubs).
// @req FR-WG-001
// @req FR-WG-002
// @req FR-WG-003
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { RemoteAccessDevice, RemoteAccessSettingsPatch, RemoteAccessStatus } from '../../src/types/remoteAccess.ts';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const baseStatus = (): RemoteAccessStatus => ({
  enabled: true,
  listenPort: 51820,
  endpointHost: 'home.example.com',
  tunnelOnly: false,
  state: 'running',
  error: null,
  serverPublicKey: 'c2VydmVyLXB1YmxpYy1rZXktYmFzZTY0LXBsYWNlaG9sZGVy',
  tunnelAddress: '10.77.0.1',
  sidecarAvailable: true,
  devices: [
    { id: 'd1', name: 'Laptop', address: '10.77.0.2', createdAt: '2026-11-30T10:00:00Z', lastHandshakeAt: null },
  ],
});

let current: RemoteAccessStatus = baseStatus();
const calls: { put: RemoteAccessSettingsPatch[]; add: string[]; remove: string[] } = { put: [], add: [], remove: [] };
const QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><script>window.__pwned = 1</script><rect width="1" height="1"/></svg>';
const CONFIG = '[Interface]\nPrivateKey = cHJpdmF0ZQ==\nAddress = 10.77.0.3/32\n\n[Peer]\nPublicKey = c2VydmVy\nEndpoint = home.example.com:51820\nAllowedIPs = 10.77.0.1/32\nPersistentKeepalive = 25\n';

mock.module('../../src/services/api.ts', {
  namedExports: {
    remoteAccessApi: {
      getStatus: async () => structuredClone(current),
      updateSettings: async (patch: RemoteAccessSettingsPatch) => {
        calls.put.push(patch);
        current = { ...current, ...patch };
        return structuredClone(current);
      },
      addDevice: async (name: string) => {
        calls.add.push(name);
        const device: RemoteAccessDevice = { id: 'd2', name, address: '10.77.0.3', createdAt: '2026-12-01T00:00:00Z', lastHandshakeAt: null };
        current = { ...current, devices: [...current.devices, device] };
        return { device, config: CONFIG, qrSvg: QR };
      },
      removeDevice: async (id: string) => {
        calls.remove.push(id);
        current = { ...current, devices: current.devices.filter((d) => d.id !== id) };
      },
    },
  },
});

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { RemoteAccessCard } = await import('../../src/components/Settings/RemoteAccessCard.tsx');

const view = () => document.defaultView as Window & typeof globalThis;
const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  current = baseStatus();
  calls.put = []; calls.add = []; calls.remove = [];
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function render() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(RemoteAccessCard, {})); });
  await settle();
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  return container;
}

const q = <T extends Element>(root: ParentNode, testId: string) => root.querySelector(`[data-testid="${testId}"]`) as T | null;

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(view().HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new (view().Event)('input', { bubbles: true }));
  });
}
const click = (el: Element) => act(async () => { (el as HTMLElement).click(); });

test('FR-WG-001 AC-1 AC-3 / FR-WG-003 AC-3: the card shows the state, the port, the address and the next-start tunnel-only option', async () => {
  const card = await render();
  assert.ok(q(card, 'remote-access-card'));
  assert.equal(q(card, 'remote-access-state')?.textContent, en['settings.remoteAccess.state.running']);
  assert.equal(q<HTMLInputElement>(card, 'remote-access-enabled')?.checked, true);
  assert.equal(q<HTMLInputElement>(card, 'remote-access-port')?.value, '51820');
  assert.equal(q<HTMLInputElement>(card, 'remote-access-endpoint')?.value, 'home.example.com');
  assert.ok(card.textContent?.includes(en['settings.remoteAccess.endpointHelp']), 'the router/CGNAT hint');
  const tunnelOnly = q<HTMLInputElement>(card, 'remote-access-tunnel-only');
  assert.equal(tunnelOnly?.checked, false);
  const row = tunnelOnly!.closest('.settings-field-row')!;
  assert.equal(row.querySelector('.settings-scope-badge')?.textContent, en['settings.scope.nextStart'], 'marked as applied at next start');
  assert.ok(row.textContent?.includes(en['settings.remoteAccess.tunnelOnlyHelp']));
  assert.equal(q(card, 'remote-access-no-sidecar'), null);
});

test('FR-WG-001 AC-3: an error state shows the server message', async () => {
  current = { ...baseStatus(), state: 'error', error: 'address already in use' };
  const card = await render();
  assert.equal(q(card, 'remote-access-state')?.textContent, en['settings.remoteAccess.state.error']);
  assert.ok(q(card, 'remote-access-error')?.textContent?.includes('address already in use'));
});

test('FR-WG-001: a build without the tunnel component says so', async () => {
  current = { ...baseStatus(), sidecarAvailable: false, state: 'off', enabled: false };
  const card = await render();
  assert.equal(q(card, 'remote-access-no-sidecar')?.textContent, en['settings.remoteAccess.noSidecar']);
  assert.equal(q<HTMLButtonElement>(card, 'remote-access-add')?.disabled, true);
});

test('FR-WG-001 AC-6: saving sends only the changed fields; an out-of-range port cannot be saved', async () => {
  const card = await render();
  const save = q<HTMLButtonElement>(card, 'remote-access-save')!;
  assert.equal(save.disabled, true, 'nothing to save yet');
  await typeInto(q<HTMLInputElement>(card, 'remote-access-port')!, '80');
  assert.equal(save.disabled, true);
  assert.ok(card.textContent?.includes(en['settings.remoteAccess.portInvalid']));
  await typeInto(q<HTMLInputElement>(card, 'remote-access-port')!, '51821');
  assert.equal(save.disabled, false);
  await click(save);
  await settle();
  assert.deepEqual(calls.put, [{ listenPort: 51821 }]);
  assert.equal(save.disabled, true, 'saved: the draft matches the status again');
});

test('FR-WG-002 AC-3: without an external address the add button is off and says why', async () => {
  current = { ...baseStatus(), endpointHost: '' };
  const card = await render();
  assert.equal(q<HTMLButtonElement>(card, 'remote-access-add')?.disabled, true);
  assert.equal(q(card, 'remote-access-add-blocked')?.textContent, en['apiError.REMOTE_ACCESS_ENDPOINT_REQUIRED']);
});

test('FR-WG-002 AC-4: the device list shows name, tunnel address and last connection', async () => {
  current = {
    ...baseStatus(),
    devices: [...baseStatus().devices, { id: 'd9', name: 'Phone', address: '10.77.0.5', createdAt: '2026-11-30T10:00:00Z', lastHandshakeAt: new Date(Date.now() - 5 * 60_000).toISOString() }],
  };
  const card = await render();
  const items = [...card.querySelectorAll('[data-testid="remote-access-device"]')];
  assert.equal(items.length, 2);
  assert.ok(items[0].textContent?.includes('Laptop'));
  assert.ok(items[0].textContent?.includes('10.77.0.2'));
  assert.ok(items[0].textContent?.includes(en['settings.remoteAccess.neverConnected']));
  assert.ok(items[1].textContent?.includes('5 minutes ago'));
});

test('FR-WG-002 AC-1 AC-2: adding a device shows the QR as an image and the config once, with a copy button', async () => {
  const card = await render();
  const add = q<HTMLButtonElement>(card, 'remote-access-add')!;
  assert.equal(add.disabled, true, 'a name is needed first');
  await typeInto(q<HTMLInputElement>(card, 'remote-access-device-name')!, '  iPhone ');
  assert.equal(add.disabled, false);
  await click(add);
  await settle();
  assert.deepEqual(calls.add, ['iPhone']);

  const dialog = document.querySelector('[data-testid="remote-access-device-dialog"]') as HTMLElement;
  assert.ok(dialog, 'the dialog opened');
  assert.equal(dialog.getAttribute('role'), 'dialog');
  const img = dialog.querySelector('img') as HTMLImageElement;
  assert.ok(img.getAttribute('src')?.startsWith('data:image/svg+xml;utf8,'));
  assert.equal(dialog.querySelector('svg script'), null, 'the SVG is never inserted as markup');
  assert.equal((globalThis as Record<string, unknown>).__pwned, undefined);
  assert.equal((dialog.querySelector('[data-testid="remote-access-config"]') as HTMLTextAreaElement).value, CONFIG);
  assert.ok(dialog.textContent?.includes(en['settings.remoteAccess.dialog.onceWarning']));
  assert.ok(dialog.textContent?.includes(en['settings.remoteAccess.dialog.step3']));

  const written: string[] = [];
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
  await click(dialog.querySelector('[data-testid="remote-access-copy"]')!);
  assert.deepEqual(written, [CONFIG]);

  await click(dialog.querySelector('[data-testid="remote-access-dialog-close"]')!);
  assert.equal(document.querySelector('[data-testid="remote-access-device-dialog"]'), null);
  const items = [...card.querySelectorAll('[data-testid="remote-access-device"]')];
  assert.equal(items.length, 2);
  assert.ok(items[1].textContent?.includes('iPhone'));
  assert.equal(card.textContent?.includes('cHJpdmF0ZQ=='), false, 'the private key is gone with the dialog');
});

test('FR-WG-002 AC-5: removing a device asks first, then drops it from the list', async () => {
  const card = await render();
  await click(card.querySelector('[data-testid="remote-access-device"] button')!);
  assert.deepEqual(calls.remove, [], 'nothing removed before confirming');
  const confirm = document.querySelector('.modal-content .btn-submit') as HTMLButtonElement;
  assert.ok(confirm);
  await click(confirm);
  await settle();
  assert.deepEqual(calls.remove, ['d1']);
  assert.equal(card.querySelectorAll('[data-testid="remote-access-device"]').length, 0);
});

test('FR-WG-002 AC-1: on a phone the dialog fits the screen and the card controls are touch sized', () => {
  const css = readFileSync(new URL('../../src/components/Settings/SettingsPage.css', import.meta.url), 'utf8');
  assert.match(css, /\.settings-wg-dialog\s*\{[^}]*max-height:\s*calc\(100dvh/);
  assert.match(css, /\.settings-wg-dialog\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.settings-wg-dialog\s*\{[^}]*width:\s*min\(/);
  assert.match(css, /\.settings-page-mobile \.settings-wg-card \.ui-input[^{]*\{[^}]*height:\s*var\(--ctl-touch\)/);
  assert.match(css, /\.settings-page-mobile \.settings-wg-card \.ui-button[^{]*\{[^}]*min-height:\s*var\(--ctl-touch\)/);
});
