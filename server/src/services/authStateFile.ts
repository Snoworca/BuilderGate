/**
 * SEC-BGSTAB-008, SEC-BGSTAB-006: what has to outlive a restart for a revoked login to stay revoked and
 * a used TOTP code to stay used. It holds ids, times and a salted hash of the password, no token and no key.
 */
import { randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { writeOwnerOnlyFileSync } from '../utils/ownerOnlyFile.js';

export const DEFAULT_AUTH_STATE_PATH = './data/auth-state.json';

const authStateSchema = z.object({
  version: z.literal(1),
  /** Raised by every password change; a token of another generation is refused. */
  generation: z.number().int().min(0),
  /** Login id -> the time (s) from which none of its tokens can be valid any more. */
  endedLogins: z.record(z.string(), z.number()),
  /** Token id -> its own expiry (s) and, for a refreshed token, the end (ms) of its grace. */
  revokedTokens: z.record(z.string(), z.object({ expiresAt: z.number(), from: z.number().optional() })),
  /** The time steps of the last TOTP codes that passed, and a fingerprint of the secret they belong to. */
  totpSteps: z.object({ secretId: z.string(), steps: z.array(z.number().int().min(0)) }).optional(),
  /** The password these logins were made with (markPassword). */
  password: z.object({ salt: z.string(), hash: z.string() }).optional(),
});

export type AuthState = z.infer<typeof authStateSchema>;
export type PasswordMark = NonNullable<AuthState['password']>;

/** Slow, so that the file is of little use for guessing the password. With other values here everyone logs in once more. */
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

/** Tells whether the password is still the same, without giving it away. @req SEC-BGSTAB-008 AC-10 */
export function markPassword(password: string, salt = randomBytes(16).toString('base64')): PasswordMark {
  return { salt, hash: scryptSync(password, salt, 32, SCRYPT).toString('base64') };
}

export function isMarkOf(mark: PasswordMark, password: string): boolean {
  return markPassword(password, mark.salt).hash === mark.hash;
}

/**
 * A missing file is a first start. A file that cannot be read says nothing about which tokens were
 * revoked, so it starts a generation no earlier token carries: everyone logs in once more.
 * @req SEC-BGSTAB-008 AC-3
 */
export function readAuthState(statePath: string, nowSeconds: number): AuthState {
  const empty = { version: 1 as const, endedLogins: {}, revokedTokens: {} };
  if (!fs.existsSync(statePath)) return { ...empty, generation: 0 };
  try {
    return authStateSchema.parse(JSON.parse(fs.readFileSync(statePath, 'utf-8')));
  } catch (error) {
    console.warn(`[Auth] ${statePath} could not be read, so every login has to be made again:`, (error as Error).message);
    const state = { ...empty, generation: nowSeconds };
    writeAuthState(statePath, state);
    return state;
  }
}

/** The state already holds in memory; a failed write only means it may not outlive a restart. */
export function writeAuthState(statePath: string, state: AuthState): void {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    writeOwnerOnlyFileSync(statePath, JSON.stringify(state));
  } catch (error) {
    console.error(`[Auth] ${statePath} could not be written; revoked logins and used TOTP codes may come back after a restart:`, (error as Error).message);
  }
}
