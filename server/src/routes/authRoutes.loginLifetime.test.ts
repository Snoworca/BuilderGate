// SEC-BGSTAB-008, SEC-BGSTAB-010: the login's life as the routes carry it out.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { AuthService } from '../services/AuthService.js';
import { BootstrapSetupService } from '../services/BootstrapSetupService.js';
import { ConfigFileRepository } from '../services/ConfigFileRepository.js';
import { CryptoService } from '../services/CryptoService.js';
import { ErrorCode } from '../utils/errors.js';
import { authConfigFileContent } from '../testing/authConfigFile.js';
import { createAuthRoutes } from './authRoutes.js';

const DAY_MS = 24 * 60 * 60 * 1000;

async function withRoutes(run: (h: {
  auth: AuthService;
  clock: { now: number };
  call: (method: string, route: string, token?: string, body?: unknown) => Promise<{ status: number; body: any }>;
}) => Promise<void>, password = 'local-test-only'): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-login-lifetime-'));
  const configPath = path.join(dir, 'config.json5');
  fs.writeFileSync(configPath, authConfigFileContent(''));
  const crypto = new CryptoService('login-lifetime-test');
  const clock = { now: Date.now() };
  const auth = new AuthService({ password, durationMs: 7 * DAY_MS, jwtSecret: 'login-lifetime-secret' }, crypto, { now: () => clock.now });
  const bootstrap = new BootstrapSetupService({
    authService: auth, cryptoService: crypto, configRepository: new ConfigFileRepository(configPath), getConfiguredAllowedIps: () => [],
  });
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRoutes({
    getAuthService: () => auth, getTOTPService: () => undefined, getTwoFactorExternalOnly: () => false,
    getBootstrapSetupService: () => bootstrap, getRequestIp: (req) => req.socket.remoteAddress ?? '',
  }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth`;
  try {
    await run({
      auth, clock,
      call: async (method, route, token, body) => {
        const res = await fetch(`${base}/${route}`, {
          method, body: body === undefined ? undefined : JSON.stringify(body),
          headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        });
        return { status: res.status, body: await res.json() };
      },
    });
  } finally {
    server.closeAllConnections();
    server.close();
    auth.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('SEC-BGSTAB-010 AC-1: a token in the query is not read', async () => {
  await withRoutes(async ({ auth, call }) => {
    const { token } = auth.issueToken();
    const refused = await call('GET', `status?token=${encodeURIComponent(token)}`);
    assert.equal(refused.status, 401);
    assert.equal(refused.body.error.code, ErrorCode.MISSING_TOKEN);
    assert.equal((await call('GET', 'status', token)).status, 200);
  });
});

test('SEC-BGSTAB-008 AC-2: logging out here refuses the token another device refreshed from the same login', async () => {
  await withRoutes(async ({ auth, call }) => {
    const { token } = auth.issueToken();
    const elsewhere = (await call('POST', 'refresh', token)).body.token as string;
    const otherLogin = auth.issueToken().token;
    assert.equal((await call('POST', 'logout', token)).status, 200);
    assert.equal((await call('GET', 'status', elsewhere)).status, 401);
    assert.equal((await call('GET', 'status', otherLogin)).status, 200);
  });
});

test('SEC-BGSTAB-008 AC-5: the refresh answer tells the life that is left, and 30 days after the login it is refused', async () => {
  await withRoutes(async ({ auth, clock, call }) => {
    let token = auth.issueToken().token;
    const lives: number[] = [];
    for (let day = 6; day < 30; day += 6) {
      clock.now += 6 * DAY_MS;
      const answer = await call('POST', 'refresh', token);
      assert.equal(answer.status, 200, `day ${day}`);
      token = answer.body.token;
      lives.push(answer.body.expiresIn / DAY_MS);
    }
    assert.deepEqual(lives, [7, 7, 7, 6]);
    clock.now += 6 * DAY_MS;
    assert.equal((await call('POST', 'refresh', token)).status, 401);
  });
});

test('SEC-BGSTAB-008 AC-1: setting the first password ends the logins from before it', async () => {
  await withRoutes(async ({ auth, call }) => {
    const before = auth.issueToken().token;
    const answer = await call('POST', 'bootstrap-password', undefined, { password: 'New-local-1!', confirmPassword: 'New-local-1!' });
    assert.equal(answer.status, 201);
    assert.equal(auth.verifyToken(before).valid, false);
    assert.equal(auth.verifyToken(answer.body.token).valid, true);
  }, '');
});
