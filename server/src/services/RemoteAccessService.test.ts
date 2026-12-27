// FR-WG-001, FR-WG-002, FR-WG-003: embedded WireGuard remote access. The sidecar here is a fake
// (src/services/__fixtures__/fake-wg-sidecar.mjs) that speaks the same line protocol as bg-wg
// and records every request, its argv and its environment.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CryptoService } from './CryptoService.js';
import {
  RemoteAccessService,
  TUNNEL_SERVER_ADDRESS,
  buildDeviceConfig,
  generateWireGuardKeyPair,
  httpsListenHost,
  publicKeyFromPrivate,
  readTunnelOnlySetting,
  resolveSidecarBinary,
} from './RemoteAccessService.js';
import { AppError, ErrorCode } from '../utils/errors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '__fixtures__', 'fake-wg-sidecar.mjs');
const cipher = new CryptoService('remote-access-test-key-source');

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wg-test-'));
}

function fakeBinary(dir: string): string {
  const target = path.join(dir, 'bg-wg-fake.mjs');
  fs.copyFileSync(FIXTURE, target);
  fs.chmodSync(target, 0o755);
  return target;
}

interface Harness {
  dir: string;
  dataPath: string;
  logPath: string;
  service: RemoteAccessService;
  records: () => any[];
  requests: (op?: string) => any[];
}

const services: RemoteAccessService[] = [];
test.afterEach(async () => {
  while (services.length) await services.pop()!.stop();
  delete process.env.FAKE_WG_LOG;
  delete process.env.FAKE_WG_CRASH_ONCE;
  delete process.env.FAKE_WG_BIND_FAIL;
  delete process.env.FAKE_WG_HANDSHAKE;
});

async function harness(opts: { binary?: string | null; env?: Record<string, string>; proxyPort?: () => number | Promise<number> } = {}): Promise<Harness> {
  const dir = tempDir();
  const dataPath = path.join(dir, 'remote-access.json');
  const logPath = path.join(dir, 'sidecar.log');
  process.env.FAKE_WG_LOG = logPath;
  for (const [k, v] of Object.entries(opts.env ?? {})) process.env[k] = v;
  const binary = opts.binary === undefined ? fakeBinary(dir) : opts.binary;
  const service = new RemoteAccessService({
    dataPath,
    cipher,
    resolveBinary: () => binary,
    proxyPort: opts.proxyPort ?? (() => 2222),
    requestTimeoutMs: 3000,
    statusPollMs: 60_000,
    restartDelaysMs: [100, 200],
  });
  services.push(service);
  await service.ensureInitialized();
  const records = () => (fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []);
  const requests = (op?: string) => records()
    .filter((r) => r.kind === 'request' && (!op || r.request.op === op))
    .map((r) => r.request);
  return { dir, dataPath, logPath, service, records, requests };
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const B64_KEY = /^[A-Za-z0-9+/]{43}=$/;

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

test('FR-WG-001 AC-5: generated keys are 32-byte base64 and the public key derives from the private key', () => {
  const pair = generateWireGuardKeyPair();
  assert.match(pair.privateKey, B64_KEY);
  assert.match(pair.publicKey, B64_KEY);
  assert.equal(Buffer.from(pair.privateKey, 'base64').length, 32);
  assert.equal(Buffer.from(pair.publicKey, 'base64').length, 32);
  assert.equal(publicKeyFromPrivate(pair.privateKey), pair.publicKey);
  assert.notEqual(generateWireGuardKeyPair().privateKey, pair.privateKey);
});

test('FR-WG-001 AC-5: X25519 public key derivation matches the RFC 7748 test vector', () => {
  // RFC 7748 §6.1 Alice
  const priv = Buffer.from('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a', 'hex').toString('base64');
  const pub = Buffer.from('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a', 'hex').toString('base64');
  assert.equal(publicKeyFromPrivate(priv), pub);
});

test('FR-WG-001 AC-5: the server key pair is created once, stored encrypted, and reused after a reload', async () => {
  const h = await harness();
  const first = h.service.getStatus().serverPublicKey;
  assert.match(first ?? '', B64_KEY);
  const raw = fs.readFileSync(h.dataPath, 'utf8');
  const file = JSON.parse(raw);
  assert.equal(file.serverKey.publicKey, first);
  assert.equal(typeof file.serverKey.privateKeyEncrypted, 'string');
  const decrypted = cipher.decrypt(file.serverKey.privateKeyEncrypted);
  assert.equal(publicKeyFromPrivate(decrypted), first);
  assert.ok(!raw.includes(decrypted), 'the plain private key must not be in the data file');

  const again = new RemoteAccessService({ dataPath: h.dataPath, cipher, resolveBinary: () => null });
  await again.ensureInitialized();
  assert.equal(again.getStatus().serverPublicKey, first);
});

// ---------------------------------------------------------------------------
// Status / defaults
// ---------------------------------------------------------------------------

test('FR-WG-001: defaults are off, port 51820, no endpoint, tunnelOnly false', async () => {
  const h = await harness();
  const s = h.service.getStatus();
  assert.equal(s.enabled, false);
  assert.equal(s.listenPort, 51820);
  assert.equal(s.endpointHost, '');
  assert.equal(s.tunnelOnly, false);
  assert.equal(s.state, 'off');
  assert.equal(s.error, null);
  assert.equal(s.tunnelAddress, TUNNEL_SERVER_ADDRESS);
  assert.equal(s.sidecarAvailable, true);
  assert.deepEqual(s.devices, []);
});

test('FR-WG-001: enabling without a sidecar binary is refused and sidecarAvailable is false', async () => {
  const h = await harness({ binary: null });
  assert.equal(h.service.getStatus().sidecarAvailable, false);
  await assert.rejects(
    h.service.updateSettings({ enabled: true }),
    (e: unknown) => e instanceof AppError && e.code === ErrorCode.REMOTE_ACCESS_SIDECAR_UNAVAILABLE,
  );
  assert.equal(h.service.getStatus().enabled, false);
});

test('FR-WG-001: settings are validated', async () => {
  const h = await harness();
  for (const bad of [{ listenPort: 80 }, { listenPort: 70000 }, { listenPort: 1.5 }, { enabled: 'yes' },
    { endpointHost: 'a b' }, { endpointHost: 'host\nPostUp = rm -rf /' }, { tunnelOnly: 1 }]) {
    await assert.rejects(h.service.updateSettings(bad as any),
      (e: unknown) => e instanceof AppError && e.code === ErrorCode.VALIDATION_ERROR, JSON.stringify(bad));
  }
  const s = await h.service.updateSettings({ endpointHost: '  vpn.example.com ', listenPort: 51999, tunnelOnly: true });
  assert.equal(s.endpointHost, 'vpn.example.com');
  assert.equal(s.listenPort, 51999);
  assert.equal(s.tunnelOnly, true);
});

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

test('FR-WG-002 AC-3: adding a device without an endpoint host is refused', async () => {
  const h = await harness();
  await assert.rejects(h.service.addDevice('iPhone'),
    (e: unknown) => e instanceof AppError && e.code === ErrorCode.REMOTE_ACCESS_ENDPOINT_REQUIRED);
});

test('FR-WG-002 AC-1: device config text holds exactly the allowed keys and a QR SVG is returned', async () => {
  const h = await harness();
  await h.service.updateSettings({ endpointHost: 'vpn.example.com', listenPort: 51820 });
  const result = await h.service.addDevice('  My iPhone  ');
  assert.equal(result.device.name, 'My iPhone');
  assert.equal(result.device.address, '10.77.0.2');
  assert.equal(result.device.lastHandshakeAt, null);
  const lines = result.config.trim().split('\n');
  const keys = lines.filter((l) => l.includes('=') && !l.startsWith('[')).map((l) => l.split('=')[0].trim());
  assert.deepEqual(keys, ['PrivateKey', 'Address', 'PublicKey', 'Endpoint', 'AllowedIPs', 'PersistentKeepalive']);
  assert.deepEqual(lines.filter((l) => l.startsWith('[')), ['[Interface]', '[Peer]']);
  const get = (k: string) => lines.find((l) => l.startsWith(`${k} =`))!.slice(k.length + 3);
  assert.equal(get('Address'), '10.77.0.2/32');
  assert.equal(get('PublicKey'), h.service.getStatus().serverPublicKey);
  assert.equal(get('Endpoint'), 'vpn.example.com:51820');
  assert.equal(get('AllowedIPs'), '10.77.0.1/32');
  assert.equal(get('PersistentKeepalive'), '25');
  assert.match(get('PrivateKey'), B64_KEY);
  assert.match(result.qrSvg, /^<svg[\s\S]*<\/svg>\s*$/);
});

test('FR-WG-002 AC-1: buildDeviceConfig brackets an IPv6 endpoint', () => {
  const text = buildDeviceConfig({
    devicePrivateKey: 'a'.repeat(43) + '=', address: '10.77.0.2', serverPublicKey: 'b'.repeat(43) + '=',
    endpointHost: '2001:db8::1', listenPort: 51820,
  });
  assert.match(text, /^Endpoint = \[2001:db8::1\]:51820$/m);
});

test('FR-WG-002 AC-2: the device private key is never persisted nor returned again', async () => {
  const h = await harness();
  await h.service.updateSettings({ endpointHost: 'vpn.example.com' });
  const { config, device } = await h.service.addDevice('iPhone');
  const devicePrivate = /PrivateKey = (\S+)/.exec(config)![1];
  const raw = fs.readFileSync(h.dataPath, 'utf8');
  assert.ok(!raw.includes(devicePrivate), 'device private key found in the data file');
  const stored = JSON.parse(raw).devices[0];
  assert.deepEqual(Object.keys(stored).sort(), ['address', 'createdAt', 'id', 'name', 'publicKey']);
  assert.equal(stored.publicKey, publicKeyFromPrivate(devicePrivate));
  assert.ok(!JSON.stringify(h.service.getStatus()).includes(devicePrivate));
  assert.deepEqual(Object.keys(h.service.getStatus().devices[0]).sort(), ['address', 'createdAt', 'id', 'lastHandshakeAt', 'name']);
  assert.equal(h.service.getStatus().devices[0].id, device.id);
});

test('FR-WG-002 AC-1 AC-5: addresses are the lowest free and are reused after delete', async () => {
  const h = await harness();
  await h.service.updateSettings({ endpointHost: '203.0.113.7' });
  const a = await h.service.addDevice('a');
  const b = await h.service.addDevice('b');
  const c = await h.service.addDevice('c');
  assert.deepEqual([a, b, c].map((r) => r.device.address), ['10.77.0.2', '10.77.0.3', '10.77.0.4']);
  await h.service.removeDevice(b.device.id);
  assert.deepEqual(h.service.getStatus().devices.map((d) => d.name), ['a', 'c']);
  const d = await h.service.addDevice('d');
  assert.equal(d.device.address, '10.77.0.3');
  await assert.rejects(h.service.removeDevice('nope'),
    (e: unknown) => e instanceof AppError && e.code === ErrorCode.REMOTE_ACCESS_DEVICE_NOT_FOUND);
});

test('FR-WG-002: device names must be 1-40 characters', async () => {
  const h = await harness();
  await h.service.updateSettings({ endpointHost: 'vpn.example.com' });
  for (const bad of ['', '   ', 'x'.repeat(41), 7]) {
    await assert.rejects(h.service.addDevice(bad as any),
      (e: unknown) => e instanceof AppError && e.code === ErrorCode.VALIDATION_ERROR);
  }
  assert.equal((await h.service.addDevice('x'.repeat(40))).device.name.length, 40);
});

test('FR-WG-002: the subnet full case answers REMOTE_ACCESS_SUBNET_FULL', async () => {
  const h = await harness();
  await h.service.updateSettings({ endpointHost: 'vpn.example.com' });
  // Fill .2-.254 directly in the store, then reload.
  const file = JSON.parse(fs.readFileSync(h.dataPath, 'utf8'));
  file.devices = Array.from({ length: 253 }, (_, i) => ({
    id: `d${i}`, name: `d${i}`, publicKey: generateWireGuardKeyPair().publicKey,
    address: `10.77.0.${i + 2}`, createdAt: new Date().toISOString(),
  }));
  fs.writeFileSync(h.dataPath, JSON.stringify(file));
  const reloaded = new RemoteAccessService({ dataPath: h.dataPath, cipher, resolveBinary: () => null });
  await reloaded.ensureInitialized();
  await assert.rejects(reloaded.addDevice('one too many'),
    (e: unknown) => e instanceof AppError && e.code === ErrorCode.REMOTE_ACCESS_SUBNET_FULL);
});

// ---------------------------------------------------------------------------
// Sidecar protocol
// ---------------------------------------------------------------------------

test('FR-WG-001 AC-1 AC-4: enabling starts the sidecar with the key on stdin only', async () => {
  const h = await harness();
  await h.service.updateSettings({ endpointHost: 'vpn.example.com' });
  const dev = await h.service.addDevice('iPhone');
  const status = await h.service.updateSettings({ enabled: true });
  assert.equal(status.state, 'running', status.error ?? '');
  const starts = h.requests('start');
  assert.equal(starts.length, 1);
  const start = starts[0];
  assert.equal(typeof start.id, 'number');
  assert.equal(start.listenPort, 51820);
  assert.equal(start.address, '10.77.0.1');
  assert.equal(start.proxyPort, 443);
  assert.equal(start.proxyTarget, '127.0.0.1:2222');
  const stored = JSON.parse(fs.readFileSync(h.dataPath, 'utf8'));
  const serverPrivate = cipher.decrypt(stored.serverKey.privateKeyEncrypted);
  assert.equal(start.privateKey, serverPrivate);
  assert.deepEqual(start.peers, [{ publicKey: stored.devices[0].publicKey, allowedIp: '10.77.0.2/32' }]);
  assert.equal(dev.device.address, '10.77.0.2');

  const boot = h.records().find((r) => r.kind === 'boot');
  assert.ok(boot);
  assert.ok(!JSON.stringify(boot.argv).includes(serverPrivate), 'private key passed in argv');
  assert.ok(!JSON.stringify(boot.env).includes(serverPrivate), 'private key passed in env');
});

test('SEC-BGSTAB-009 AC-1: the sidecar is pointed at the tunnel entrance, and nowhere else when that cannot open', async () => {
  // Node itself with the fake preloaded: unlike a script file, it also starts on Windows.
  const nodeOptions = process.env.NODE_OPTIONS;
  const binary = process.execPath;
  const env = { NODE_OPTIONS: `--require ${JSON.stringify(FIXTURE)}` };
  try {
    const h = await harness({ binary, env, proxyPort: async () => 34567 });
    const running = await h.service.updateSettings({ endpointHost: 'vpn.example.com', enabled: true });
    assert.equal(running.state, 'running', running.error ?? '');
    assert.equal(h.requests('start')[0].proxyTarget, '127.0.0.1:34567');

    const failing = await harness({ binary, env, proxyPort: () => Promise.reject(new Error('entrance unavailable')) });
    const status = await failing.service.updateSettings({ endpointHost: 'vpn.example.com', enabled: true });
    assert.equal(status.state, 'error');
    assert.match(status.error ?? '', /entrance unavailable/);
    assert.equal(failing.requests('start').length, 0);
  } finally {
    if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = nodeOptions;
  }
});

test('FR-WG-002 AC-5: adding and removing a device while running updates peers without a restart', async () => {
  const h = await harness();
  await h.service.updateSettings({ endpointHost: 'vpn.example.com', enabled: true });
  const dev = await h.service.addDevice('iPhone');
  const added = h.requests('addPeer');
  assert.equal(added.length, 1);
  assert.equal(added[0].allowedIp, '10.77.0.2/32');
  const stored = JSON.parse(fs.readFileSync(h.dataPath, 'utf8'));
  assert.equal(added[0].publicKey, stored.devices[0].publicKey);

  await h.service.removeDevice(dev.device.id);
  const removed = h.requests('removePeer');
  assert.deepEqual(removed.map((r) => r.publicKey), [added[0].publicKey]);
  assert.equal(h.requests('start').length, 1, 'no restart');
  assert.equal(new Set(h.records().filter((r) => r.kind === 'boot').map((r) => r.pid)).size, 1);
  const ids = h.requests().map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'request ids are unique');
});

test('FR-WG-002 AC-4: status polling fills lastHandshakeAt', async () => {
  const hs = 1_764_000_000;
  const h = await harness({ env: { FAKE_WG_HANDSHAKE: String(hs) } });
  await h.service.updateSettings({ endpointHost: 'vpn.example.com', enabled: true });
  await h.service.addDevice('iPhone');
  await h.service.refreshPeerStatus();
  assert.ok(h.requests('status').length >= 1);
  assert.equal(h.service.getStatus().devices[0].lastHandshakeAt, new Date(hs * 1000).toISOString());
});

test('FR-WG-001 AC-2: disabling stops the sidecar (stdin closed, process exits)', async () => {
  const h = await harness();
  await h.service.updateSettings({ enabled: true });
  const pid = h.records().find((r) => r.kind === 'boot').pid;
  const s = await h.service.updateSettings({ enabled: false });
  assert.equal(s.state, 'off');
  await waitFor(() => h.records().some((r) => r.kind === 'eof'), 'sidecar EOF');
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'sidecar exit');
});

test('FR-WG-001 AC-2: stop() (server shutdown) stops the sidecar', async () => {
  const h = await harness();
  await h.service.updateSettings({ enabled: true });
  const pid = h.records().find((r) => r.kind === 'boot').pid;
  await h.service.stop();
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'sidecar exit');
  assert.equal(h.service.getStatus().state, 'off');
});

test('FR-WG-001 AC-3: an unexpected exit shows error and the sidecar is restarted', async () => {
  const h = await harness();
  process.env.FAKE_WG_CRASH_ONCE = path.join(h.dir, 'crashed.flag');
  await h.service.updateSettings({ enabled: true });
  await waitFor(() => h.service.getStatus().state === 'error', 'error state');
  assert.match(h.service.getStatus().error ?? '', /exit/i);
  await waitFor(() => h.service.getStatus().state === 'running', 'restart');
  assert.equal(h.requests('start').length, 2);
  assert.equal(h.service.getStatus().error, null);
});

test('FR-WG-001: a refused start (port in use) shows the sidecar error', async () => {
  const h = await harness({ env: { FAKE_WG_BIND_FAIL: '1' } });
  const s = await h.service.updateSettings({ enabled: true });
  assert.equal(s.state, 'error');
  assert.match(s.error ?? '', /address already in use/);
});

test('FR-WG-001 AC-6: changing the port or endpoint restarts the sidecar with the new value', async () => {
  const h = await harness();
  await h.service.updateSettings({ enabled: true });
  await h.service.updateSettings({ listenPort: 51900 });
  await h.service.updateSettings({ endpointHost: 'other.example.com' });
  const starts = h.requests('start');
  assert.equal(starts.length, 3);
  assert.equal(starts[1].listenPort, 51900);
  assert.equal(h.service.getStatus().state, 'running');
  // tunnelOnly alone does not restart
  await h.service.updateSettings({ tunnelOnly: true });
  assert.equal(h.requests('start').length, 3);
});

test('FR-WG-001: start() at boot brings the sidecar up when enabled is stored', async () => {
  const h = await harness();
  await h.service.updateSettings({ enabled: true });
  await h.service.stop();
  const again = new RemoteAccessService({
    dataPath: h.dataPath, cipher, resolveBinary: () => fakeBinary(h.dir), proxyPort: () => 2222, restartDelaysMs: [100],
  });
  services.push(again);
  await again.start();
  assert.equal(again.getStatus().state, 'running');
});

// ---------------------------------------------------------------------------
// Binary resolution and tunnel-only listen host
// ---------------------------------------------------------------------------

test('FR-WG-001: the sidecar binary resolver follows env, packaged runtime, dev checkout order', () => {
  const exists = (set: string[]) => (p: string) => set.includes(p);
  const base = { execPath: '/opt/bg/node/node', serverRoot: '/repo/server', platform: 'darwin' as NodeJS.Platform };
  assert.equal(resolveSidecarBinary({ ...base, env: { BUILDERGATE_WG_SIDECAR: '/x/bg-wg' }, exists: exists(['/x/bg-wg', '/opt/bg/node/bg-wg']) }), '/x/bg-wg');
  assert.equal(resolveSidecarBinary({ ...base, env: {}, exists: exists(['/opt/bg/node/bg-wg', '/repo/server/wg-sidecar/dist/bg-wg']) }), '/opt/bg/node/bg-wg');
  assert.equal(resolveSidecarBinary({ ...base, env: {}, exists: exists(['/repo/server/wg-sidecar/dist/bg-wg']) }), '/repo/server/wg-sidecar/dist/bg-wg');
  assert.equal(resolveSidecarBinary({ ...base, env: {}, exists: exists([]) }), null);
  assert.equal(resolveSidecarBinary({ ...base, env: { BUILDERGATE_WG_SIDECAR: '/missing' }, exists: exists([]) }), null);
  const win = resolveSidecarBinary({ ...base, platform: 'win32', env: {}, exists: (p) => p.endsWith('bg-wg.exe') });
  assert.ok(win?.endsWith('bg-wg.exe'));
});

test('FR-WG-003 AC-1 AC-2: tunnel-only listen host helper', () => {
  assert.equal(httpsListenHost(false), undefined);
  assert.equal(httpsListenHost(true), '127.0.0.1');
});

test('FR-WG-003 AC-1 AC-2: readTunnelOnlySetting reads the stored flag, false when absent or unreadable', async () => {
  const dir = tempDir();
  const p = path.join(dir, 'remote-access.json');
  assert.equal(readTunnelOnlySetting(p), false);
  fs.writeFileSync(p, '{not json');
  assert.equal(readTunnelOnlySetting(p), false);
  const service = new RemoteAccessService({ dataPath: p, cipher, resolveBinary: () => null });
  await service.ensureInitialized();
  assert.equal(readTunnelOnlySetting(p), false);
  await service.updateSettings({ tunnelOnly: true });
  assert.equal(readTunnelOnlySetting(p), true);
});


// ---------------------------------------------------------------------------
// Optional: the real bg-wg binary, when it has been built (npm run build:wg)
// ---------------------------------------------------------------------------

const REAL_BINARY = path.join(HERE, '..', '..', 'wg-sidecar', 'dist', process.platform === 'win32' ? 'bg-wg.exe' : 'bg-wg');

test('FR-WG-001 AC-1 AC-2 AC-4 FR-WG-002 AC-5: the real bg-wg starts, takes peers and stops', {
  skip: fs.existsSync(REAL_BINARY) ? false : `real sidecar not built at ${REAL_BINARY}`,
}, async () => {
  const dir = tempDir();
  const service = new RemoteAccessService({
    dataPath: path.join(dir, 'remote-access.json'),
    cipher,
    resolveBinary: () => REAL_BINARY,
    proxyPort: () => 2222,
    statusPollMs: 60_000,
  });
  services.push(service);
  await service.ensureInitialized();
  const port = 40000 + Math.floor(Math.random() * 20000);
  const s = await service.updateSettings({ endpointHost: 'vpn.example.com', listenPort: port, enabled: true });
  assert.equal(s.state, 'running', s.error ?? '');
  const dev = await service.addDevice('iPhone');
  await service.refreshPeerStatus();
  assert.equal(service.getStatus().devices[0].lastHandshakeAt, null);
  await service.removeDevice(dev.device.id);
  assert.equal(service.getStatus().state, 'running');
  const off = await service.updateSettings({ enabled: false });
  assert.equal(off.state, 'off');
});
