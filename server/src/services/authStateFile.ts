/**
 * SEC-BGSTAB-008, SEC-BGSTAB-006: what has to outlive a restart for a revoked login to stay revoked and
 * a used TOTP code to stay used. It holds ids and times only, no token and no key.
 */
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
  /** The time step of the last TOTP code that passed, and a fingerprint of the secret it belongs to. */
  totpStep: z.object({ secretId: z.string(), step: z.number().int().min(0) }).optional(),
});

export type AuthState = z.infer<typeof authStateSchema>;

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
