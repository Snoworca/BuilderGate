// SEC-BGSTAB-006 AC-4 to AC-6 (#514): a used code stays used after a restart and after the 2FA settings change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateSync } from 'otplib';
import type { Config } from '../types/config.types.js';
import { AuthService } from './AuthService.js';
import { CryptoService } from './CryptoService.js';
import type { TOTPService } from './TOTPService.js';
import { reconcileTotpRuntime } from './twoFactorRuntime.js';

const STEP_MS = 30_000;

/** Each start() is a server process on the same files; settings() is a saved 2FA setting in it. */
function withServer(run: (h: { start: () => { auth: AuthService; settings: (issuer: string) => TOTPService }; statePath: string; secretPath: string }) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-totp-step-'));
  const statePath = path.join(dir, 'data', 'auth-state.json');
  const secretPath = path.join(dir, 'totp.secret');
  const crypto = new CryptoService('totp-step-test');
  const started: AuthService[] = [];
  try {
    run({
      statePath, secretPath,
      start: () => {
        const auth = new AuthService({ password: 'p', durationMs: 60_000, jwtSecret: 's' }, crypto, { statePath });
        started.push(auth);
        let current: TOTPService | undefined;
        return {
          auth,
          settings: (issuer) => {
            const nextConfig = { twoFactor: { enabled: true, issuer, accountName: 'a' } } as Config;
            current = reconcileTotpRuntime({ currentService: current, nextConfig, cryptoService: crypto, secretFilePath: secretPath, usedSteps: auth }).service!;
            return current;
          },
        };
      },
    });
  } finally {
    for (const auth of started) auth.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const codeOf = (totp: TOTPService, ms = Date.now()) => generateSync({ secret: (totp as unknown as { secret: string }).secret, epoch: Math.floor(ms / 1000) });
const use = (totp: TOTPService, code: string) => totp.verifyTOTP(code, totp.getOTPData(totp.createPendingAuth().tempToken)!).valid;

test('SEC-BGSTAB-006 AC-4: a used code is refused after a restart, and the next one passes', () => withServer(({ start }) => {
  const before = start().settings('A');
  const now = Date.now();
  const code = codeOf(before, now);
  assert.equal(use(before, code), true);
  const after = start().settings('A');
  assert.equal(use(after, code), false);
  assert.equal(use(after, codeOf(after, now + STEP_MS)), true);
}));

test('SEC-BGSTAB-006 AC-4: a used code is refused after the issuer changed', () => withServer(({ start }) => {
  const { settings } = start();
  const before = settings('A');
  const code = codeOf(before);
  assert.equal(use(before, code), true);
  assert.equal(use(settings('B'), code), false);
}));

test('SEC-BGSTAB-006 AC-5: a new secret starts without the step of the old one, and the state file names no secret', () => withServer(({ start, statePath, secretPath }) => {
  const before = start().settings('A');
  const secret = (before as unknown as { secret: string }).secret;
  assert.equal(use(before, codeOf(before)), true);
  assert.equal(fs.readFileSync(statePath, 'utf-8').includes(secret), false);
  fs.rmSync(secretPath);
  const after = start().settings('A');
  assert.equal(use(after, codeOf(after)), true);
}));

test('SEC-BGSTAB-006 AC-6: a step that cannot be stored does not stop the login', () => withServer(({ start, statePath }) => {
  const { settings } = start();
  fs.mkdirSync(statePath, { recursive: true }); // a directory where the file should go
  const totp = settings('A');
  const code = codeOf(totp);
  assert.equal(use(totp, code), true);
  assert.equal(use(settings('B'), code), false, 'it still holds in this process');
}));

test('SEC-BGSTAB-006 AC-6: a step used while the clock was wrong locks nobody out after a restart', () => withServer(({ start }) => {
  const { auth, settings } = start();
  const totp = settings('A');
  const real = Date.now;
  try {
    Date.now = () => real() + 365 * 24 * 60 * 60 * 1000;
    assert.equal(use(totp, codeOf(totp)), true);
  } finally {
    Date.now = real;
  }
  auth.destroy();
  const after = start().settings('A');
  assert.equal(use(after, codeOf(after)), true);
}));
