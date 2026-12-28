// SEC-BGSTAB-009: skipping 2FA, logging in without a password and setting the first password share one
// judgement of whether the request comes from this computer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import selfsigned from 'selfsigned';
import { AuthService } from '../services/AuthService.js';
import { BootstrapSetupService } from '../services/BootstrapSetupService.js';
import { ConfigFileRepository } from '../services/ConfigFileRepository.js';
import { CryptoService } from '../services/CryptoService.js';
import { PasskeyService } from '../services/PasskeyService.js';
import { TOTPService } from '../services/TOTPService.js';
import { resetAuthThrottleForTests } from '../middleware/authAttemptThrottle.js';
import { authConfigFileContent } from '../testing/authConfigFile.js';
import { createTunnelEntrance } from '../utils/tunnelEntrance.js';
import { createAuthRoutes } from './authRoutes.js';

const PASSWORD = 'local-test-only';
type Answer = { status: number; body: any };
type Call = (method: string, route: string, body?: unknown, headers?: Record<string, string>) => Promise<Answer>;
type Bypass = 'localhostPasswordOnly' | 'externalOnly';

interface Options {
  /** No password yet: the bootstrap routes are open. */
  fresh?: boolean;
  bypass?: Bypass;
  allowedIps?: string[];
  remoteAddress?: string;
}

/** Calls the auth routes over TLS, on the server's own port or through the tunnel entrance. */
async function withAuth(options: Options, run: (direct: Call, tunnel: Call) => Promise<void>): Promise<void> {
  resetAuthThrottleForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-local-request-'));
  const configPath = path.join(dir, 'config.json5');
  fs.writeFileSync(configPath, authConfigFileContent(''));
  const crypto = new CryptoService('local-request-test');
  const authService = new AuthService({
    password: options.fresh ? '' : PASSWORD, durationMs: 1_800_000, jwtSecret: 'local-request-secret',
    localhostPasswordOnly: options.bypass === 'localhostPasswordOnly',
  }, crypto);
  const totp = new TOTPService({ enabled: true, externalOnly: false, issuer: 'T', accountName: 'a' } as never, crypto, path.join(dir, 'totp.secret'), { printConsoleQr: false });
  totp.initialize();
  const bootstrap = new BootstrapSetupService({
    authService, cryptoService: crypto, configRepository: new ConfigFileRepository(configPath),
    getConfiguredAllowedIps: () => options.allowedIps ?? [],
  });

  const app = express();
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'local-request-test' }], { keySize: 2048, algorithm: 'sha256' });
  const server = https.createServer({ key: pems.private, cert: pems.cert }, app);
  const entrance = createTunnelEntrance(server);
  app.use(express.json());
  app.use('/api/auth', createAuthRoutes({
    getAuthService: () => authService,
    getTOTPService: () => totp,
    getTwoFactorExternalOnly: () => options.bypass === 'externalOnly',
    getLocalhostNoAuth: () => true,
    getBootstrapSetupService: () => bootstrap,
    getRequestIp: (req) => options.remoteAddress ?? req.socket.remoteAddress ?? '',
    isTunnelRequest: (req) => entrance.received(req),
    getPasskeyService: () => new PasskeyService({ dataPath: path.join(dir, 'passkeys.json') }),
  }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const callOn = (port: number): Call => (method, route, body, headers = {}) => new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port, method, path: `/api/auth/${route}`, agent: false, rejectUnauthorized: false,
      headers: { host: 'localhost:2002', 'content-type': 'application/json', ...headers },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  try {
    await run(callOn((server.address() as AddressInfo).port), callOn(await entrance.port()));
  } finally {
    entrance.close();
    server.closeAllConnections();
    server.close();
    authService.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    resetAuthThrottleForTests();
  }
}

const login = (call: Call, headers?: Record<string, string>) => call('POST', 'login', { password: PASSWORD }, headers);
const localLogin = (call: Call, headers?: Record<string, string>) => call('POST', 'local-login', undefined, headers);
const firstPassword = (call: Call, headers?: Record<string, string>) =>
  call('POST', 'bootstrap-password', { password: 'New-local-1!', confirmPassword: 'New-local-1!' }, headers);

/** All three features, on a server where each of them is open to this computer. */
async function expectAll(kind: 'local' | 'remote', via: 'direct' | 'tunnel', headers?: Record<string, string>): Promise<void> {
  const note = `${via} ${JSON.stringify(headers ?? {})}`;
  for (const bypass of ['localhostPasswordOnly', 'externalOnly'] as const) {
    await withAuth({ bypass }, async (direct, tunnel) => {
      const call = via === 'direct' ? direct : tunnel;
      const answer = await login(call, headers);
      assert.equal(answer.status, kind === 'local' ? 200 : 202, `${bypass}: ${note}`);
      assert.equal(answer.body.requires2FA, kind === 'local' ? undefined : true, `${bypass}: ${note}`);
      assert.equal((await localLogin(call, headers)).status, kind === 'local' ? 200 : 403, `local login: ${note}`);
    });
  }
  await withAuth({ fresh: true }, async (direct, tunnel) => {
    const call = via === 'direct' ? direct : tunnel;
    const status = await call('GET', 'bootstrap-status', undefined, headers);
    assert.equal(status.body.requesterAllowed, kind === 'local', `bootstrap status: ${note}`);
    assert.equal((await firstPassword(call, headers)).status, kind === 'local' ? 201 : 403, `first password: ${note}`);
  });
}

test('SEC-BGSTAB-009 AC-1: a request through the built-in tunnel is remote for all three features', async () => {
  await expectAll('remote', 'tunnel');
});

test('SEC-BGSTAB-009 AC-2: a forwarding header makes a loopback request remote for all three features', async () => {
  for (const name of ['X-Forwarded-For', 'X-Forwarded-Host', 'Forwarded', 'Via']) {
    await expectAll('remote', 'direct', { [name]: '203.0.113.5' });
  }
});

test('SEC-BGSTAB-009 AC-2: a Host or Origin of another machine makes it remote for all three features', async () => {
  await expectAll('remote', 'direct', { host: 'gate.example' });
  await expectAll('remote', 'direct', { origin: 'https://gate.example' });
});

test('SEC-BGSTAB-009 AC-3: a browser on this computer that connects directly keeps all three', async () => {
  await expectAll('local', 'direct');
  await expectAll('local', 'direct', { origin: 'https://localhost:2002' });
});

test('SEC-BGSTAB-009 AC-4: an address on the allow list may still set the first password', async () => {
  await withAuth({ fresh: true, allowedIps: ['192.168.0.50'], remoteAddress: '192.168.0.50' }, async (direct) => {
    const headers = { host: '192.168.0.10:2002', origin: 'https://192.168.0.10:2002' };
    const status = await direct('GET', 'bootstrap-status', undefined, headers);
    assert.equal(status.body.allowPolicy, 'allowlist');
    assert.equal((await firstPassword(direct, headers)).status, 201);
  });
  await withAuth({ fresh: true, allowedIps: ['192.168.0.50'], remoteAddress: '192.168.0.51' }, async (direct) => {
    assert.equal((await firstPassword(direct)).status, 403);
  });
});

test('SEC-BGSTAB-009 AC-1: a loopback entry on the allow list does not let the tunnel in', async () => {
  await withAuth({ fresh: true, allowedIps: ['127.0.0.1'] }, async (_direct, tunnel) => {
    assert.equal((await firstPassword(tunnel)).status, 403);
  });
});

test('SEC-BGSTAB-009 AC-1: the tunnel entrance listens on loopback only and serves WebSocket upgrades too', async () => {
  const server = http.createServer();
  const entrance = createTunnelEntrance(server);
  let seen = false;
  server.on('upgrade', (req, socket) => { seen = entrance.received(req); socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
  try {
    const port = await entrance.port();
    assert.equal(await entrance.port(), port, 'one entrance for the life of the server');
    await new Promise<void>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, agent: false, headers: { connection: 'Upgrade', upgrade: 'websocket' } }, (res) => { res.resume(); resolve(); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(seen, true);
    assert.equal(entrance.address()?.address, '127.0.0.1');
  } finally {
    entrance.close();
  }
});
