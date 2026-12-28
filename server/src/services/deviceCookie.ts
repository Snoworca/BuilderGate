/**
 * SEC-BGSTAB-004 (#504): the cookie a browser gets for a finished login, after OWASP's "device cookies".
 * It only says "somebody logged in from here before", which gives the attempts of this browser a quota
 * of their own (middleware/authAttemptThrottle.ts). It is no login and cannot be used as one: it is not a
 * JWT, and its key is derived from the JWT secret for this purpose alone.
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

const LIFETIME_SECONDS = 90 * 24 * 60 * 60;

export class DeviceCookie {
  private readonly key: Buffer;
  private readonly name: string;

  constructor(secret: string) {
    this.key = Buffer.from(hkdfSync('sha256', secret, '', 'buildergate device cookie v1', 32));
    // A browser sends one host's cookies to all its ports, so each server there needs its own name.
    this.name = `bg_device_${this.sign('name').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`;
  }

  /** The Set-Cookie value. @req SEC-BGSTAB-004 AC-9 AC-13 */
  create(deviceId: string, generation: number, nowMs: number): string {
    const claims = `${deviceId}.${generation}.${Math.floor(nowMs / 1000) + LIFETIME_SECONDS}`;
    return `${this.name}=${claims}.${this.sign(claims)}; Max-Age=${LIFETIME_SECONDS}; Path=/api/auth; HttpOnly; Secure; SameSite=Strict`;
  }

  /** The device a Cookie header names, or null without a cookie of this server, password generation and time. @req SEC-BGSTAB-004 AC-13 */
  read(cookieHeader: string | undefined, generation: number, nowMs: number): string | null {
    const prefix = `${this.name}=`;
    const value = cookieHeader?.split(';').map((pair) => pair.trim()).find((pair) => pair.startsWith(prefix))?.slice(prefix.length);
    if (!value) return null;
    const end = value.lastIndexOf('.');
    const claims = value.slice(0, Math.max(0, end));
    const given = Buffer.from(value.slice(end + 1));
    const expected = Buffer.from(this.sign(claims));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const [deviceId, cookieGeneration, expiresAt] = claims.split('.');
    return Number(cookieGeneration) === generation && Number(expiresAt) * 1000 > nowMs ? deviceId : null;
  }

  private sign(text: string): string {
    return createHmac('sha256', this.key).update(text).digest('base64url');
  }
}
