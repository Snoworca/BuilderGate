import type { NextFunction, Request, Response } from 'express';
import { createErrorResponse, ErrorCode } from '../utils/errors.js';

/**
 * #61: slow down online password and TOTP guessing.
 *
 * `POST /api/auth/login` and `/api/auth/verify` had neither a rate limit nor a lockout, and
 * this product is meant to be reached remotely -- login is the gate. Without an attempt limit
 * the only defence against online guessing is password strength.
 *
 * DECISIONS, with the reasoning, because the issue asked for them rather than for code:
 *
 * DELAY, NOT LOCKOUT. A lockout is a denial-of-service lever: anyone who can reach the login
 * page can lock the operator out of their own machine by failing on purpose. A progressive
 * delay costs an attacker their throughput -- the thing online guessing depends on -- while a
 * legitimate user who mistypes once waits a moment and carries on.
 *
 * KEYED ON THE SOCKET ADDRESS, NOT X-Forwarded-For. A proxy header is attacker-controlled
 * unless the deployment is known to sit behind a trusted proxy, and this one does not know
 * that. Keying on a spoofable value would let an attacker reset their own counter per request,
 * which is worse than no throttle because it would look like protection.
 *
 * IN MEMORY, RESET ON RESTART. Stated rather than hidden: an attacker who can restart the
 * server has already won, so persistence buys nothing against this threat. It does mean a
 * crash-loop clears counters, which is a real limitation and is why the delay is capped low
 * enough to stay useful rather than relied on as the only control.
 *
 * A CAP ON ATTEMPTS IN PROGRESS (SEC-BGSTAB-004, #504). A delay alone slows only a sender who waits
 * for each answer: 2,000 requests sent together all waited the same ten seconds and were then all
 * checked. So a source may have a few attempts open, and one more is refused at once with 429. This
 * is still not a lockout -- a place is free again as soon as an attempt ends.
 *
 * A QUOTA OF ITS OWN FOR A KNOWN DEVICE (SEC-BGSTAB-004 AC-9, #504). Whoever keeps the shared places
 * full also keeps out the user behind the same address, or everyone. So a browser that finished a
 * login before shows a signed cookie (services/deviceCookie.ts), and its attempts are counted under
 * that device instead. The cookie proves no login: password and 2FA are asked for as always, and a
 * stolen one shares the places and the delay of its device. THE LIMIT: a device that never logged in
 * has no cookie and can still be refused for as long as an attack goes on.
 *
 * NO CONFIG SURFACE. #32 removed the five retired brute-force throttle keys that nothing
 * enforced -- their literal names are deliberately not repeated here, because
 * FR-BGSTAB-025 scans shipped surfaces for exactly that residue -- and the issue
 * is right that an unenforced security setting is worse than none -- an operator reading it
 * believes they are protected. Re-introducing the surface re-introduces that risk the moment a
 * later refactor drops the wiring, so the numbers live here next to the code that uses them.
 */
const WINDOW_MS = 15 * 60 * 1000;
const FREE_ATTEMPTS = 5;
const STEP_MS = 500;
const MAX_DELAY_MS = 10_000;
/** Bounded so a spray across many source addresses cannot grow this without limit. */
const MAX_TRACKED = 10_000;
/** Attempts one source, and the whole server, may have open at once. @req SEC-BGSTAB-004 AC-1 AC-2 */
const MAX_OPEN_PER_KEY = 4;
const MAX_OPEN_TOTAL = 200;
/** Devices that may have attempts open or failures at once; one more counts by its address. @req SEC-BGSTAB-004 AC-11 */
const MAX_DEVICES = 8;
const DEVICE_PREFIX = 'device:';

/** SEC-BGSTAB-004 AC-4: TOTP guesses are also counted for the one account, whatever address or temp token they use. */
export const TOTP_ACCOUNT_KEY = 'account:totp';
/** AC-11: the same count for known devices together, so that more cookies do not allow more guesses. */
const DEVICES_TOTP_KEY = `${DEVICE_PREFIX}totp`;

interface AttemptRecord { failures: number; lastFailureAt: number; }

const attempts = new Map<string, AttemptRecord>();
/** Apart from the others: a spray over many addresses must not push a device's failures out. */
const deviceAttempts = new Map<string, AttemptRecord>();
const deviceKeys = new WeakMap<Request, string>();
const openAttempts = new Map<string, number>();
let openTotal = 0;

const isDeviceKey = (key: string): boolean => key.startsWith(DEVICE_PREFIX);
const recordsOf = (key: string): Map<string, AttemptRecord> => (isDeviceKey(key) ? deviceAttempts : attempts);

/**
 * Counts this request under the device its cookie names. Null, or too many devices at once, leaves it with its address.
 * @req SEC-BGSTAB-004 AC-9 AC-11
 */
export function countByDevice(req: Request, deviceId: string | null): void {
  if (deviceId === null) return;
  const key = DEVICE_PREFIX + deviceId;
  prune(Date.now());
  const counted = new Set([...deviceAttempts.keys(), ...openAttempts.keys()].filter(isDeviceKey));
  counted.delete(DEVICES_TOTP_KEY);
  if (counted.has(key) || counted.size < MAX_DEVICES) deviceKeys.set(req, key);
}

/** The device this request is counted under, or undefined when it counts by its address. @req SEC-BGSTAB-004 AC-9 */
export function countedDevice(req: Request): string | undefined {
  return deviceKeys.get(req);
}

/** What a TOTP code of this request is counted under besides its own key. @req SEC-BGSTAB-004 AC-4 AC-9 */
export function totpAttemptKey(req: Request): string {
  return deviceKeys.has(req) ? DEVICES_TOTP_KEY : TOTP_ACCOUNT_KEY;
}

function keyFor(req: Request): string {
  const device = deviceKeys.get(req);
  if (device !== undefined) return device;
  // req.socket.remoteAddress is what the kernel saw. req.ip honours trust-proxy settings and
  // can therefore be attacker-supplied; see the header note above.
  return sourceOf(req.socket.remoteAddress ?? 'unknown');
}

/** One host usually holds a whole IPv6 /64, so its addresses are one source. */
function sourceOf(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  if (!address.includes(':')) return address;
  const [head, tail] = address.split('%')[0].toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

function prune(now: number): void {
  for (const records of [attempts, deviceAttempts]) {
    for (const [key, record] of records) {
      if (now - record.lastFailureAt > WINDOW_MS) records.delete(key);
    }
  }
  if (attempts.size <= MAX_TRACKED) return;
  // Oldest first; Map preserves insertion order, and a failure moves its key to the end.
  const excess = attempts.size - MAX_TRACKED;
  let removed = 0;
  for (const key of attempts.keys()) {
    attempts.delete(key);
    removed += 1;
    if (removed >= excess) break;
  }
}

export function currentAuthDelayMs(key: string, now = Date.now()): number {
  const record = recordsOf(key).get(key);
  if (!record) return 0;
  if (now - record.lastFailureAt > WINDOW_MS) return 0;
  const over = record.failures - FREE_ATTEMPTS;
  if (over <= 0) return 0;
  return Math.min(over * STEP_MS, MAX_DELAY_MS);
}

export function recordAuthFailure(key: string, now = Date.now()): void {
  const records = recordsOf(key);
  const record = records.get(key);
  const earlier = record && now - record.lastFailureAt <= WINDOW_MS ? record.failures : 0;
  records.delete(key);
  records.set(key, { failures: earlier + 1, lastFailureAt: now });
  prune(now);
}

export function clearAuthFailures(key: string): void {
  recordsOf(key).delete(key);
}

export function resetAuthThrottleForTests(): void {
  attempts.clear();
  deviceAttempts.clear();
  openAttempts.clear();
  openTotal = 0;
}

type Sleep = (ms: number) => Promise<void>;
const sleepFor: Sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Takes a place for one attempt until its response ends, then waits out the delay of the key.
 * False when the attempt must not go on: it was refused with 429, or its client has left.
 * @req SEC-BGSTAB-004 AC-1 AC-2 AC-3 AC-9 AC-10
 */
export async function admitAuthAttempt(key: string, res: Response, sleep: Sleep = sleepFor): Promise<boolean> {
  const open = openAttempts.get(key) ?? 0;
  const share = isDeviceKey(key) ? 0 : 1; // of the server's places; a device has its own
  if (open >= MAX_OPEN_PER_KEY || (share > 0 && openTotal >= MAX_OPEN_TOTAL)) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(currentAuthDelayMs(key) / 1000))));
    res.status(429).json(createErrorResponse(ErrorCode.RATE_LIMITED));
    return false;
  }
  openAttempts.set(key, open + 1);
  openTotal += share;
  let ended = false;
  res.once('close', () => {
    ended = true;
    openTotal = Math.max(0, openTotal - share);
    const left = (openAttempts.get(key) ?? 1) - 1;
    if (left > 0) openAttempts.set(key, left);
    else openAttempts.delete(key);
  });
  const delay = currentAuthDelayMs(key);
  if (delay > 0) await sleep(delay);
  return !ended;
}

export function createAuthAttemptThrottle(sleep: Sleep = sleepFor) {
  return async function authAttemptThrottle(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (await admitAuthAttempt(keyFor(req), res, sleep)) next();
  };
}

export const authAttemptThrottleKey = keyFor;
