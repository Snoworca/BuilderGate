// SEC-BGSTAB-004 AC-9 to AC-14 (#504): the cookie a completed login leaves, and what it is worth.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express, { type Response as ExpressResponse } from 'express';
import { generateSync } from 'otplib';
import { admitAuthAttempt, currentAuthDelayMs, recordAuthFailure, resetAuthThrottleForTests, TOTP_ACCOUNT_KEY } from '../middleware/authAttemptThrottle.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';
import { PasskeyService } from '../services/PasskeyService.js';
import { TOTPService } from '../services/TOTPService.js';
import { createAuthRoutes } from './authRoutes.js';

const PASSWORD = 'local-test-only';
const SECRET = 'device-cookie-secret';
const ADDRESS = '127.0.0.1';
const DAY_MS = 24 * 60 * 60 * 1000;

interface Answer { status: number; body: any; setCookie: string[] }
interface Harness {
  auth: AuthService;
  clock: { now: number };
  post: (route: string, body?: unknown, headers?: Record<string, string>) => Promise<Answer>;
  login: (cookie?: string, password?: string) => Promise<Answer>;
  code: () => string;
}

async function harness(options: { totp?: boolean; bypass?: 'localhostPasswordOnly' | 'externalOnly' }, run: (h: Harness) => Promise<void>): Promise<void> {
  resetAuthThrottleForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-device-cookie-'));
  const crypto = new CryptoService('device-cookie-test');
  const clock = { now: Date.now() };
  const auth = new AuthService(
    { password: PASSWORD, durationMs: 1_800_000, jwtSecret: SECRET, localhostPasswordOnly: options.bypass === 'localhostPasswordOnly' },
    crypto, { now: () => clock.now },
  );
  let totp: TOTPService | undefined;
  if (options.totp) {
    totp = new TOTPService({ enabled: true, issuer: 'T', accountName: 'a' }, crypto, path.join(dir, 'totp.secret'));
    totp.initialize();
  }
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRoutes({
    getAuthService: () => auth, getTOTPService: () => totp, getTwoFactorExternalOnly: () => options.bypass === 'externalOnly',
    getBootstrapSetupService: () => { throw new Error('unused'); }, getRequestIp: () => ADDRESS,
    getPasskeyService: () => new PasskeyService({ dataPath: path.join(dir, 'passkeys.json') }),
  }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, ADDRESS, resolve));
  const { port } = server.address() as AddressInfo;
  const post: Harness['post'] = async (route, body, headers = {}) => {
    const res = await fetch(`http://${ADDRESS}:${port}/api/auth/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: await res.json(), setCookie: res.headers.getSetCookie() };
  };
  try {
    await run({
      auth, clock, post,
      login: (cookie, password = PASSWORD) => post('login', { password }, cookie ? { cookie } : {}),
      code: () => generateSync({ secret: (totp as unknown as { secret: string }).secret }),
    });
  } finally {
    server.closeAllConnections();
    server.close();
    auth.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    resetAuthThrottleForTests();
  }
}

/** The name=value a browser would send back. */
const cookieOf = (answer: Answer): string => {
  assert.equal(answer.setCookie.length, 1);
  return answer.setCookie[0].split(';')[0];
};
const deviceIdOf = (cookie: string) => cookie.split('=')[1].split('.')[0];
const holdPlace = (key: string) => admitAuthAttempt(key, new EventEmitter() as unknown as ExpressResponse, async () => {});
/** What a running attack leaves: no place at this address, none in the server and the longest delay everywhere. */
async function underAttack(): Promise<void> {
  for (let i = 0; i < 500; i += 1) { recordAuthFailure(ADDRESS); recordAuthFailure(TOTP_ACCOUNT_KEY); }
  for (let i = 0; i < 4; i += 1) { await holdPlace(ADDRESS); await holdPlace(TOTP_ACCOUNT_KEY); }
  for (let i = 0; i < 192; i += 1) await holdPlace(`attacker-${i}`); // 200 with the eight above
}

test('SEC-BGSTAB-004 AC-9: a finished login leaves a device cookie that only this server reads', () => harness({}, async ({ login }) => {
  const [cookie] = (await login()).setCookie;
  for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/api/auth']) assert.ok(cookie.split('; ').includes(attribute), attribute);
  assert.match(cookie, /; Max-Age=[1-9]\d+/);
  assert.equal((await login(undefined, 'wrong')).setCookie.length, 0);
}));

test('SEC-BGSTAB-004 AC-9: during an attack the device that logged in before gets in, another one is refused', () => harness({}, async ({ login }) => {
  const cookie = cookieOf(await login());
  await underAttack();
  assert.equal((await login()).status, 429);
  const started = Date.now();
  assert.equal((await login(`other=1; ${cookie}`)).status, 200);
  assert.ok(Date.now() - started < 400, 'without the delay the attacker built up');
}));

test('SEC-BGSTAB-004 AC-9: with 2FA the cookie comes after the code, and both steps then pass during an attack', () => harness({ totp: true }, async ({ auth, login, post, code }) => {
  const first = await login();
  assert.equal(first.status, 202);
  assert.equal(first.setCookie.length, 0, 'the password alone is not a login');
  const done = await post('verify', { tempToken: first.body.tempToken, otpCode: code() });
  assert.equal(done.status, 200);
  const cookie = cookieOf(done);
  await underAttack();
  const again = await login(cookie);
  assert.equal(again.status, 202, 'the cookie does not replace the second factor');
  const started = Date.now();
  const wrong = await post('verify', { tempToken: again.body.tempToken, otpCode: '000000' }, { cookie });
  assert.equal(wrong.status, 401, 'the code is checked');
  assert.ok(Date.now() - started < 400);
  assert.equal(auth.verifyToken(cookie.split('=')[1]).valid, false);
}));

test('SEC-BGSTAB-004 AC-9: whoever knows the password cannot take the room for unfinished logins from a known device', () => harness({ totp: true }, async ({ login, post, code }) => {
  const cookie = cookieOf(await post('verify', { tempToken: (await login()).body.tempToken, otpCode: code() }));
  while ((await login()).status === 202); // the attacker leaves them all open
  const started = [];
  for (let i = 0; i < 5; i += 1) started.push(await login(cookie));
  assert.deepEqual(started.map(({ status }) => status), [202, 202, 202, 202, 202]);
  assert.equal((await login()).status, 500, 'and the device took no place of the others');
  const refusedAs = async (answer: Answer) => (await post('verify', { tempToken: answer.body.tempToken, otpCode: '000000' }, { cookie })).body.error?.code;
  assert.equal(await refusedAs(started[0]), 'INVALID_TEMP_TOKEN', 'a device keeps its last four');
  assert.notEqual(await refusedAs(started[1]), 'INVALID_TEMP_TOKEN');
}));

test('SEC-BGSTAB-004 AC-10: the cookie is no login and its wrong passwords count on the device alone', () => harness({}, async ({ auth, login, post }) => {
  const cookie = cookieOf(await login());
  assert.equal((await post('refresh', {}, { cookie })).status, 401);
  assert.equal((await post('refresh', {}, { authorization: `Bearer ${cookie.split('=')[1]}` })).status, 401);
  for (let i = 0; i < 6; i += 1) assert.equal((await login(cookie, 'wrong')).status, 401);
  assert.equal(currentAuthDelayMs(ADDRESS), 0);
  assert.ok(currentAuthDelayMs(`device:${auth.knownDevice(cookie)}`) > 0);
  assert.equal((await login(cookie)).status, 200);
  assert.equal(currentAuthDelayMs(`device:${auth.knownDevice(cookie)}`), 0);
}));

test('SEC-BGSTAB-004 AC-11: one device keeps one id, however often it logs in or refreshes', () => harness({}, async ({ login, post, clock }) => {
  const first = await login();
  const cookie = cookieOf(first);
  clock.now += DAY_MS;
  const again = cookieOf(await login(cookie));
  assert.equal(deviceIdOf(again), deviceIdOf(cookie));
  assert.notEqual(again, cookie, 'the time it lasts starts again');
  assert.notEqual(deviceIdOf(cookieOf(await login())), deviceIdOf(cookie), 'a login without the cookie is a new device');
}));

test('SEC-BGSTAB-004 AC-12: a refresh gives the cookie to a screen that has none, always the same one for one login', () => harness({}, async ({ auth, post }) => {
  const { token } = auth.issueToken(); // a passkey login, or the screen that just changed the password
  const refreshed = await post('refresh', {}, { authorization: `Bearer ${token}` });
  const cookie = cookieOf(refreshed);
  const twice = await post('refresh', {}, { authorization: `Bearer ${refreshed.body.token}` });
  assert.equal(deviceIdOf(cookieOf(twice)), deviceIdOf(cookie), 'refreshing without the cookie collects no second device');
  assert.equal((await post('refresh', {}, { authorization: `Bearer ${twice.body.token}`, cookie })).setCookie.length, 0);
}));

test('SEC-BGSTAB-004 AC-13: a password change, the end of its time or a changed byte makes the cookie worthless', () => harness({}, async ({ auth, clock, login }) => {
  const cookie = cookieOf(await login());
  assert.notEqual(auth.knownDevice(cookie), null);
  assert.equal(auth.knownDevice(undefined), null);
  const [name, value] = cookie.split('=');
  const [id, generation, expires, mac] = value.split('.');
  for (const forged of [
    [id.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')), generation, expires, mac], [id, generation, `${expires}0`, mac],
    [id, generation, expires, ''], [id, generation, expires, mac.slice(1)], [id, generation, expires], [''],
  ]) assert.equal(auth.knownDevice(`${name}=${forged.join('.')}`), null, forged.join('.'));

  const otherServer = new AuthService({ password: PASSWORD, durationMs: 1_800_000, jwtSecret: 'another' }, new CryptoService('x'));
  assert.equal(otherServer.knownDevice(cookie), null);
  assert.notEqual(otherServer.deviceCookie(otherServer.issueToken().payload).split('=')[0], name, 'two servers on one host keep their own cookies');
  otherServer.destroy();

  clock.now += 91 * DAY_MS;
  assert.equal(auth.knownDevice(cookie), null, 'expired');
  const fresh = cookieOf(await login());
  assert.notEqual(auth.knownDevice(fresh), null);
  auth.replaceAllLogins();
  assert.equal(auth.knownDevice(fresh), null, 'older than the password');
}));

for (const [name, options] of Object.entries({
  'without 2FA': {}, 'with externalOnly': { totp: true, bypass: 'externalOnly' }, 'with localhostPasswordOnly': { totp: true, bypass: 'localhostPasswordOnly' },
} as const)) {
  test(`SEC-BGSTAB-004 AC-14: a login ${name} clears the failures of its address`, () => harness(options, async ({ login }) => {
    for (let i = 0; i < 6; i += 1) recordAuthFailure(ADDRESS);
    assert.ok(currentAuthDelayMs(ADDRESS) > 0);
    assert.equal((await login()).status, 200);
    assert.equal(currentAuthDelayMs(ADDRESS), 0);
  }));
}
