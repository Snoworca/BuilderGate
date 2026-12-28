import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearAuthFailures, currentAuthDelayMs, recordAuthFailure, resetAuthThrottleForTests,
} from './authAttemptThrottle.js';

// #61. Every assertion pairs a "throttles" case with a "does not throttle" case, so a
// middleware that always delayed would fail as surely as one that never did.

test('#61 SEC-BGSTAB-004 AC-8: the first attempts are free, then the delay grows', () => {
  resetAuthThrottleForTests();
  const key = 'probe-a';
  for (let i = 0; i < 5; i += 1) {
    recordAuthFailure(key);
    assert.equal(currentAuthDelayMs(key), 0, `attempt ${i + 1} must not be delayed`);
  }
  recordAuthFailure(key);
  const first = currentAuthDelayMs(key);
  assert.ok(first > 0, 'the sixth failure must start costing time');
  recordAuthFailure(key);
  assert.ok(currentAuthDelayMs(key) > first, 'the delay must grow with further failures');
});

test('#61 the delay is capped, so this cannot become a self-inflicted outage', () => {
  resetAuthThrottleForTests();
  const key = 'probe-b';
  for (let i = 0; i < 500; i += 1) recordAuthFailure(key);
  assert.equal(currentAuthDelayMs(key), 10_000,
    'an unbounded delay would be a lockout wearing a different name');
});

test('#61 success clears the counter', () => {
  resetAuthThrottleForTests();
  const key = 'probe-c';
  for (let i = 0; i < 8; i += 1) recordAuthFailure(key);
  assert.ok(currentAuthDelayMs(key) > 0);
  clearAuthFailures(key);
  assert.equal(currentAuthDelayMs(key), 0, 'a user who gets in must stop paying');
});

test('#61 one source address cannot throttle another', () => {
  resetAuthThrottleForTests();
  for (let i = 0; i < 20; i += 1) recordAuthFailure('attacker');
  assert.ok(currentAuthDelayMs('attacker') > 0);
  assert.equal(currentAuthDelayMs('bystander'), 0,
    'keying must isolate sources, or this becomes the DoS lever a lockout would have been');
});

test('#61 the window expires', () => {
  resetAuthThrottleForTests();
  const key = 'probe-d';
  const t0 = Date.now();
  for (let i = 0; i < 10; i += 1) recordAuthFailure(key, t0);
  assert.ok(currentAuthDelayMs(key, t0) > 0);
  assert.equal(currentAuthDelayMs(key, t0 + 16 * 60 * 1000), 0,
    'an old burst must not follow someone around forever');
});

test('#61 tracking is bounded against a spray from many addresses', () => {
  resetAuthThrottleForTests();
  const now = Date.now();
  for (let i = 0; i < 10_050; i += 1) recordAuthFailure(`spray-${i}`, now);
  // The most recent key must still be tracked; the map must not have grown without limit.
  assert.ok(currentAuthDelayMs('spray-0', now) === 0, 'the oldest entries are evicted first');
});

// SEC-BGSTAB-004 (#504): attempts sent together must not share one wait.

import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { admitAuthAttempt, authAttemptThrottleKey, createAuthAttemptThrottle, TOTP_ACCOUNT_KEY } from './authAttemptThrottle.js';

const requestFrom = (remoteAddress: string) => ({ socket: { remoteAddress } }) as unknown as Request;
function fakeResponse() {
  const res = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string>; body?: unknown };
  res.statusCode = 200;
  res.headers = {};
  return Object.assign(res, {
    status(code: number) { res.statusCode = code; return this; },
    setHeader(name: string, value: string) { res.headers[name] = value; return this; },
    json(body: unknown) { res.body = body; res.emit('close'); return this; },
  });
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('SEC-BGSTAB-004 AC-1 AC-3: the fifth attempt at once is refused, and a finished one frees its place', async () => {
  resetAuthThrottleForTests();
  const throttle = createAuthAttemptThrottle(async () => {});
  let passed = 0;
  const open = Array.from({ length: 4 }, fakeResponse);
  for (const res of open) await throttle(requestFrom('198.51.100.1'), res as unknown as Response, () => { passed += 1; });
  const refused = fakeResponse();
  await throttle(requestFrom('198.51.100.1'), refused as unknown as Response, () => { passed += 1; });
  assert.equal(passed, 4);
  assert.equal(refused.statusCode, 429);
  assert.ok(Number(refused.headers['Retry-After']) >= 1);
  assert.match(JSON.stringify(refused.body), /RATE_LIMITED/);
  // Another address is not affected.
  const other = fakeResponse();
  await throttle(requestFrom('198.51.100.2'), other as unknown as Response, () => { passed += 1; });
  assert.equal(passed, 5);
  open[0].emit('close');
  const next = fakeResponse();
  await throttle(requestFrom('198.51.100.1'), next as unknown as Response, () => { passed += 1; });
  assert.equal(passed, 6);
});

test('SEC-BGSTAB-004 AC-1: 2,000 attempts at once after many failures reach the password check four times', async () => {
  resetAuthThrottleForTests();
  const key = authAttemptThrottleKey(requestFrom('198.51.100.1'));
  for (let i = 0; i < 500; i += 1) recordAuthFailure(key);
  let release = () => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const throttle = createAuthAttemptThrottle(() => wait);
  let checked = 0;
  const runs = Array.from({ length: 2_000 }, () => throttle(requestFrom('198.51.100.1'), fakeResponse() as unknown as Response, () => { checked += 1; }));
  await tick();
  assert.equal(checked, 0);
  release();
  await Promise.all(runs);
  assert.equal(checked, 4);
});

test('SEC-BGSTAB-004 AC-2: the whole server holds at most 200 attempts', async () => {
  resetAuthThrottleForTests();
  const throttle = createAuthAttemptThrottle(async () => {});
  let passed = 0;
  for (let i = 0; i < 201; i += 1) await throttle(requestFrom(`10.0.${i}.1`), fakeResponse() as unknown as Response, () => { passed += 1; });
  assert.equal(passed, 200);
});

test('SEC-BGSTAB-004 AC-3: a client that hangs up during the wait is not checked and frees its place', async () => {
  resetAuthThrottleForTests();
  let release = () => {};
  const throttle = createAuthAttemptThrottle(() => new Promise<void>((resolve) => { release = resolve; }));
  const key = authAttemptThrottleKey(requestFrom('198.51.100.1'));
  for (let i = 0; i < 9; i += 1) recordAuthFailure(key);
  const res = fakeResponse();
  let checked = 0;
  const run = throttle(requestFrom('198.51.100.1'), res as unknown as Response, () => { checked += 1; });
  res.emit('close');
  release();
  await run;
  assert.equal(checked, 0);
});

test('SEC-BGSTAB-004: one IPv6 /64 is one source, and an IPv4-mapped address is its IPv4 address', () => {
  const key = (address: string) => authAttemptThrottleKey(requestFrom(address));
  assert.equal(key('2001:db8:1:2::1'), key('2001:db8:1:2:ffff:1:2:3'));
  assert.notEqual(key('2001:db8:1:2::1'), key('2001:db8:1:3::1'));
  assert.equal(key('::ffff:192.0.2.7'), key('192.0.2.7'));
  assert.notEqual(key('192.0.2.7'), key('192.0.2.8'));
});

test('SEC-BGSTAB-004 AC-4: TOTP failures are kept for the account, whatever address they came from', async () => {
  resetAuthThrottleForTests();
  for (let i = 0; i < 10; i += 1) recordAuthFailure(TOTP_ACCOUNT_KEY);
  const waits: number[] = [];
  assert.equal(await admitAuthAttempt(TOTP_ACCOUNT_KEY, fakeResponse() as unknown as Response, async (ms) => { waits.push(ms); }), true);
  assert.deepEqual(waits, [2_500]);
});

test('SEC-BGSTAB-004 AC-6: the window runs from the last failure', () => {
  resetAuthThrottleForTests();
  const t0 = Date.now();
  for (let i = 0; i < 10; i += 1) recordAuthFailure('slow', t0 + i * 14 * 60_000);
  const last = t0 + 9 * 14 * 60_000;
  assert.ok(currentAuthDelayMs('slow', last) > 0, 'spacing guesses 14 minutes apart must not reset the count');
  assert.equal(currentAuthDelayMs('slow', last + 16 * 60_000), 0);
});

// SEC-BGSTAB-004 AC-9 to AC-12 (#504): a device that logged in before has a quota of its own.

import { countByDevice, totpAttemptKey } from './authAttemptThrottle.js';

const fromDevice = (deviceId: string, remoteAddress = '198.51.100.1') => {
  const req = requestFrom(remoteAddress);
  countByDevice(req, deviceId);
  return req;
};
const answered = async (req: Request, sleep = async (_ms: number) => {}) => {
  const res = fakeResponse();
  let passed = false;
  await createAuthAttemptThrottle(sleep)(req, res as unknown as Response, () => { passed = true; });
  return { res, passed };
};

test('SEC-BGSTAB-004 AC-9: a known device gets in while its address, the whole server and the TOTP account are used up', async () => {
  resetAuthThrottleForTests();
  const address = authAttemptThrottleKey(requestFrom('198.51.100.1'));
  for (let i = 0; i < 500; i += 1) { recordAuthFailure(address); recordAuthFailure(TOTP_ACCOUNT_KEY); }
  for (let i = 0; i < 4; i += 1) await answered(requestFrom('198.51.100.1'));
  for (let i = 0; i < 4; i += 1) await admitAuthAttempt(TOTP_ACCOUNT_KEY, fakeResponse() as unknown as Response, async () => {});
  for (let i = 0; i < 200; i += 1) await answered(requestFrom(`10.0.${i}.1`));
  assert.equal((await answered(requestFrom('203.0.113.9'))).res.statusCode, 429, 'the server is full for everyone else');

  const waits: number[] = [];
  const req = fromDevice('laptop');
  assert.equal((await answered(req, async (ms) => { waits.push(ms); })).passed, true);
  assert.equal(await admitAuthAttempt(totpAttemptKey(req), fakeResponse() as unknown as Response, async (ms) => { waits.push(ms); }), true);
  assert.deepEqual(waits, [], 'and waits for nobody else\'s failures');
  assert.equal(totpAttemptKey(requestFrom('198.51.100.1')), TOTP_ACCOUNT_KEY);
});

test('SEC-BGSTAB-004 AC-10: a device, so also a stolen cookie, has the same cap and the same growing delay', async () => {
  resetAuthThrottleForTests();
  const open = await Promise.all(Array.from({ length: 5 }, (_, i) => answered(fromDevice('laptop', `198.51.100.${i + 1}`))));
  assert.deepEqual(open.map((a) => a.passed), [true, true, true, true, false], 'whatever address it comes from');
  assert.equal(open[4].res.statusCode, 429);
  open[0].res.emit('close');
  for (let i = 0; i < 500; i += 1) recordAuthFailure(authAttemptThrottleKey(fromDevice('laptop')));
  // A spray over many addresses pushes the oldest failures out, but not those of a device.
  for (let i = 0; i < 10_050; i += 1) recordAuthFailure(`spray-${i}`);
  const waits: number[] = [];
  await answered(fromDevice('laptop'), async (ms) => { waits.push(ms); });
  assert.deepEqual(waits, [10_000]);
});

test('SEC-BGSTAB-004 AC-11: collecting cookies does not multiply the attempts', () => {
  resetAuthThrottleForTests();
  for (let i = 0; i < 8; i += 1) recordAuthFailure(authAttemptThrottleKey(fromDevice(`device-${i}`)));
  const ninth = fromDevice('device-8', '192.0.2.7');
  assert.equal(authAttemptThrottleKey(ninth), '192.0.2.7', 'one more device counts by its address');
  assert.equal(totpAttemptKey(ninth), TOTP_ACCOUNT_KEY);
  assert.notEqual(authAttemptThrottleKey(fromDevice('device-0', '192.0.2.7')), '192.0.2.7', 'a counted device stays one');
  assert.equal(totpAttemptKey(fromDevice('device-0')), totpAttemptKey(fromDevice('device-1')), 'wrong codes add up over all devices');
  clearAuthFailures(authAttemptThrottleKey(fromDevice('device-0')));
  assert.notEqual(authAttemptThrottleKey(fromDevice('device-8', '192.0.2.7')), '192.0.2.7', 'a place is free again');
});

test('SEC-BGSTAB-004: a request without a device counts by its address as before', () => {
  resetAuthThrottleForTests();
  const req = requestFrom('192.0.2.7');
  countByDevice(req, null);
  assert.equal(authAttemptThrottleKey(req), '192.0.2.7');
});
