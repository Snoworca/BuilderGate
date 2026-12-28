// SEC-BGSTAB-004 (#504) and SEC-BGSTAB-006 (#514): the TOTP step of the login.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { generateSync } from 'otplib';
import { currentAuthDelayMs, recordAuthFailure, resetAuthThrottleForTests, TOTP_ACCOUNT_KEY } from '../middleware/authAttemptThrottle.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';
import { PasskeyService } from '../services/PasskeyService.js';
import { TOTPService } from '../services/TOTPService.js';
import { createAuthRoutes } from './authRoutes.js';

const STEP_MS = 30_000;

async function harness(run: (h: {
  auth: AuthService; totp: TOTPService; codeAt: (ms: number) => string;
  /** The temp token of a login that passed the password. */
  passPassword: (password: string) => Promise<string>;
  verify: (tempToken: string, otpCode: string) => Promise<{ status: number; body: Record<string, unknown> }>;
}) => Promise<void>): Promise<void> {
  resetAuthThrottleForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-totp-'));
  const crypto = new CryptoService('totp-route-test');
  const secretFile = path.join(dir, 'totp.secret');
  const totp = new TOTPService({ enabled: true, externalOnly: false, issuer: 'T', accountName: 'a' } as never, crypto, secretFile, { printConsoleQr: false });
  totp.initialize();
  const secret = (totp as unknown as { secret: string }).secret;
  assert.equal(typeof secret, 'string');
  const auth = new AuthService({ password: 'test-password', durationMs: 1_800_000, jwtSecret: 's', localhostPasswordOnly: false }, crypto);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRoutes({
    getAuthService: () => auth, getTOTPService: () => totp, getTwoFactorExternalOnly: () => false,
    getBootstrapSetupService: () => { throw new Error('unused'); }, getRequestIp: () => '127.0.0.1',
    getPasskeyService: () => new PasskeyService({ dataPath: path.join(dir, 'passkeys.json') }),
  }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const post = async (route: string, sent: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sent),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    await run({
      auth, totp,
      passPassword: async (password) => {
        const { status, body } = await post('login', { password });
        assert.equal(status, 202);
        return body.tempToken as string;
      },
      codeAt: (ms) => generateSync({ secret, epoch: Math.floor(ms / 1000) }),
      verify: (tempToken, otpCode) => post('verify', { tempToken, otpCode }),
    });
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    resetAuthThrottleForTests();
  }
}

test('SEC-BGSTAB-004 AC-4 AC-5: failures add up over temp tokens; an unknown temp token costs the account nothing', () => harness(async ({ totp, codeAt, verify }) => {
  const wrong = codeAt(Date.now() + 100 * STEP_MS);
  for (let i = 0; i < 6; i += 1) {
    const { tempToken } = totp.createPendingAuth();
    assert.equal((await verify(tempToken, wrong)).status, 401);
  }
  const reached = currentAuthDelayMs(TOTP_ACCOUNT_KEY);
  assert.ok(reached > 0);
  assert.equal((await verify('00000000-0000-4000-8000-000000000000', wrong)).status, 401);
  assert.equal(currentAuthDelayMs(TOTP_ACCOUNT_KEY), reached);
  const { tempToken } = totp.createPendingAuth();
  assert.equal((await verify(tempToken, codeAt(Date.now()))).status, 200);
  assert.equal(currentAuthDelayMs(TOTP_ACCOUNT_KEY), 0);
}));

test('SEC-BGSTAB-006 AC-1: a code that passed once is refused with another temp token', () => harness(async ({ totp, codeAt, verify }) => {
  const code = codeAt(Date.now());
  assert.equal((await verify(totp.createPendingAuth().tempToken, code)).status, 200);
  assert.equal((await verify(totp.createPendingAuth().tempToken, code)).status, 401);
}));

test('SEC-BGSTAB-006 AC-2 AC-3: the step of the code itself is remembered, not the time it arrived', () => harness(async ({ totp, codeAt }) => {
  const now = Date.now();
  const use = (code: string) => {
    const { tempToken } = totp.createPendingAuth();
    return totp.verifyTOTP(code, totp.getOTPData(tempToken)!).valid;
  };
  assert.equal(use(codeAt(now - STEP_MS)), true, 'the previous step is within the window');
  assert.equal(use(codeAt(now)), true, 'the step after the used one is new');
  assert.equal(use(codeAt(now + STEP_MS)), true, 'a clock that runs ahead');
  assert.equal(use(codeAt(now + STEP_MS)), false);
  assert.equal(use(codeAt(now)), false);
}));

test('SEC-BGSTAB-008 AC-11: a login that waits for its code ends with the password it was begun with', () => harness(async ({ auth, codeAt, passPassword, verify }) => {
  const begun = await passPassword('test-password');
  auth.updateRuntimeConfig({ password: 'next-password' });
  auth.replaceAllLogins();
  const code = codeAt(Date.now());
  const refused = await verify(begun, code);
  assert.equal(refused.status, 401);
  assert.equal((refused.body.error as { code: string }).code, 'INVALID_TEMP_TOKEN');
  assert.equal(currentAuthDelayMs(TOTP_ACCOUNT_KEY), 0);
  assert.equal((await verify(await passPassword('next-password'), code)).status, 200, 'the code was not used up');
}));

test('SEC-BGSTAB-008 AC-11: a password change while the code waits for its turn ends that login too', () => harness(async ({ auth, codeAt, passPassword, verify }) => {
  const begun = await passPassword('test-password');
  while (currentAuthDelayMs(TOTP_ACCOUNT_KEY) < 1000) recordAuthFailure(TOTP_ACCOUNT_KEY);
  const waiting = verify(begun, codeAt(Date.now()));
  await new Promise((resolve) => setTimeout(resolve, 300));
  auth.updateRuntimeConfig({ password: 'next-password' });
  auth.replaceAllLogins();
  assert.equal((await waiting).status, 401);
}));
