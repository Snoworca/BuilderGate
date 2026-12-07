/**
 * Passkey (WebAuthn) store and ceremonies.
 * @req FR-PASSKEY-001 AC-1 AC-2 AC-3 AC-4 AC-8
 * @req FR-PASSKEY-002 AC-2 AC-3 AC-4
 *
 * Credentials and the passkey name live in data/passkeys.json. Challenges live in memory only:
 * each one is single-use (taken out of the map on its first verification, success or failure)
 * and expires after five minutes. A restart drops pending ceremonies, which only means the
 * user presses the button again.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { publishStoreAtomically } from '../utils/atomicStoreWrite.js';
import { AppError, ErrorCode } from '../utils/errors.js';

export const DEFAULT_PASSKEY_NAME = 'BuilderGate';
export const PASSKEY_NAME_MAX_LENGTH = 64;
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_DATA_PATH = './data/passkeys.json';
const MAX_PENDING_CHALLENGES = 1000;
const RP_NAME = 'BuilderGate';

interface StoredPasskey {
  id: string;
  publicKey: string;
  counter: number;
  rpId: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  transports?: AuthenticatorTransportFuture[];
}

interface PasskeyFile {
  version: 1;
  name?: string;
  userId?: string;
  /** FR-PASSKEY-002: absent in stores written before the option existed, which means off. */
  passkeyOnly?: boolean;
  credentials: StoredPasskey[];
}

export interface PasskeySummary {
  id: string;
  name: string;
  rpId: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface RelyingParty {
  rpId: string;
  origin: string;
}

interface PendingChallenge {
  challenge: string;
  kind: 'register' | 'login';
  rpId: string;
  expiresAt: number;
}

interface PasskeyServiceOptions {
  dataPath?: string;
  now?: () => number;
}

export class PasskeyService {
  private readonly dataFilePath: string;
  private readonly now: () => number;
  private credentials: StoredPasskey[] = [];
  private name = DEFAULT_PASSKEY_NAME;
  private userId = '';
  private passkeyOnly = false;
  private readonly challenges = new Map<string, PendingChallenge>();
  private mutationChain: Promise<void> = Promise.resolve();

  constructor(options: PasskeyServiceOptions = {}) {
    this.dataFilePath = path.resolve(options.dataPath ?? DEFAULT_DATA_PATH);
    this.now = options.now ?? Date.now;
  }

  private initialized: Promise<void> | null = null;

  /** Loads the store once; every route awaits this so the service can be created lazily. */
  ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      this.initialized = this.initialize().catch((error) => {
        this.initialized = null;
        throw error;
      });
    }
    return this.initialized;
  }

  async initialize(): Promise<void> {
    await fs.mkdir(path.dirname(this.dataFilePath), { recursive: true });
    try {
      const file = JSON.parse(await fs.readFile(this.dataFilePath, 'utf-8')) as PasskeyFile;
      if (file.version !== 1 || !Array.isArray(file.credentials)) throw new Error('Invalid passkey file format');
      this.credentials = file.credentials.filter(isStoredPasskey);
      this.name = normalizePasskeyName(file.name) ?? DEFAULT_PASSKEY_NAME;
      this.userId = typeof file.userId === 'string' && file.userId ? file.userId : '';
      this.passkeyOnly = file.passkeyOnly === true && this.credentials.length > 0;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        // A corrupt store must not lock the operator out: password login still works and
        // passkeys can be registered again. Keep the unreadable file aside for inspection.
        console.warn('[Passkey] Could not read passkeys.json, starting empty:', error?.message);
        await fs.rename(this.dataFilePath, `${this.dataFilePath}.corrupt-${this.now()}`).catch(() => undefined);
      }
      this.credentials = [];
    }
    if (!this.userId) {
      this.userId = crypto.randomBytes(16).toString('base64url');
      await this.flush();
    }
  }

  getName(): string {
    return this.name;
  }

  async setName(raw: unknown): Promise<string> {
    const name = normalizePasskeyName(raw);
    if (name === null) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, `Passkey name must be 1-${PASSKEY_NAME_MAX_LENGTH} characters`);
    }
    await this.mutate(() => { this.name = name; });
    return name;
  }

  isPasskeyOnly(): boolean {
    return this.passkeyOnly;
  }

  // @req FR-PASSKEY-002 AC-2
  async setPasskeyOnly(raw: unknown): Promise<boolean> {
    if (typeof raw !== 'boolean') {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'passkeyOnly must be true or false');
    }
    await this.mutate(() => {
      if (raw && this.credentials.length === 0) throw new AppError(ErrorCode.PASSKEY_REQUIRED);
      this.passkeyOnly = raw;
    });
    return this.passkeyOnly;
  }

  list(): PasskeySummary[] {
    return this.credentials.map(toSummary);
  }

  hasCredentialsFor(rpId: string): boolean {
    return this.credentials.some((credential) => credential.rpId === rpId);
  }

  async remove(id: string): Promise<boolean> {
    let removed = false;
    await this.mutate(() => {
      const next = this.credentials.filter((credential) => credential.id !== id);
      removed = next.length !== this.credentials.length;
      // @req FR-PASSKEY-002 AC-3
      if (removed && next.length === 0 && this.passkeyOnly) throw new AppError(ErrorCode.PASSKEY_LAST_REQUIRED);
      this.credentials = next;
    });
    return removed;
  }

  async createRegistrationOptions(rp: RelyingParty): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: rp.rpId,
      userID: Buffer.from(this.userId, 'base64url'),
      userName: this.name,
      userDisplayName: this.name,
      attestationType: 'none',
      excludeCredentials: this.credentials
        .filter((credential) => credential.rpId === rp.rpId)
        .map((credential) => ({ id: credential.id, transports: credential.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    return { challengeId: this.rememberChallenge(options.challenge, 'register', rp.rpId), options };
  }

  async finishRegistration(challengeId: unknown, rp: RelyingParty, response: unknown): Promise<PasskeySummary> {
    const pending = this.takeChallenge(challengeId, 'register', rp.rpId);
    if (!pending) throw new AppError(ErrorCode.PASSKEY_VERIFICATION_FAILED);
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpId,
        requireUserVerification: true,
      });
    } catch (error: any) {
      console.warn(`[Passkey] Registration rejected: ${error?.message}`);
      throw new AppError(ErrorCode.PASSKEY_VERIFICATION_FAILED);
    }
    if (!verification.verified || !verification.registrationInfo) {
      throw new AppError(ErrorCode.PASSKEY_VERIFICATION_FAILED);
    }
    const { credential } = verification.registrationInfo;
    if (this.credentials.some((existing) => existing.id === credential.id)) {
      throw new AppError(ErrorCode.PASSKEY_VERIFICATION_FAILED, 'This passkey is already registered');
    }
    const stored: StoredPasskey = {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      rpId: rp.rpId,
      name: this.name,
      createdAt: new Date(this.now()).toISOString(),
      lastUsedAt: null,
      ...(credential.transports ? { transports: credential.transports } : {}),
    };
    await this.mutate(() => { this.credentials = [...this.credentials, stored]; });
    return toSummary(stored);
  }

  async createLoginOptions(rp: RelyingParty): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    // No allowCredentials: the browser offers the discoverable passkeys it holds for this RP ID,
    // so the login screen does not reveal which credentials exist.
    const options = await generateAuthenticationOptions({ rpID: rp.rpId, userVerification: 'required' });
    return { challengeId: this.rememberChallenge(options.challenge, 'login', rp.rpId), options };
  }

  /** Returns true only for a fully verified assertion. Never throws for a bad assertion. */
  async finishLogin(challengeId: unknown, rp: RelyingParty, response: unknown): Promise<boolean> {
    const pending = this.takeChallenge(challengeId, 'login', rp.rpId);
    if (!pending) return false;
    const credentialId = (response as { id?: unknown } | null)?.id;
    const stored = this.credentials.find((credential) => credential.id === credentialId && credential.rpId === rp.rpId);
    if (!stored) return false;
    try {
      const verification = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpId,
        credential: {
          id: stored.id,
          publicKey: Buffer.from(stored.publicKey, 'base64url'),
          counter: stored.counter,
          transports: stored.transports,
        },
        requireUserVerification: true,
      });
      if (!verification.verified) return false;
      const newCounter = verification.authenticationInfo.newCounter;
      await this.mutate(() => {
        this.credentials = this.credentials.map((credential) => credential.id === stored.id
          ? { ...credential, counter: newCounter, lastUsedAt: new Date(this.now()).toISOString() }
          : credential);
      });
      return true;
    } catch (error: any) {
      console.warn(`[Passkey] Login assertion rejected: ${error?.message}`);
      return false;
    }
  }

  private rememberChallenge(challenge: string, kind: PendingChallenge['kind'], rpId: string): string {
    const now = this.now();
    for (const [id, pending] of this.challenges) {
      if (pending.expiresAt <= now) this.challenges.delete(id);
    }
    while (this.challenges.size >= MAX_PENDING_CHALLENGES) {
      const oldest = this.challenges.keys().next().value;
      if (oldest === undefined) break;
      this.challenges.delete(oldest);
    }
    const id = crypto.randomUUID();
    this.challenges.set(id, { challenge, kind, rpId, expiresAt: now + PASSKEY_CHALLENGE_TTL_MS });
    return id;
  }

  private takeChallenge(challengeId: unknown, kind: PendingChallenge['kind'], rpId: string): PendingChallenge | null {
    if (typeof challengeId !== 'string') return null;
    const pending = this.challenges.get(challengeId);
    if (!pending) return null;
    this.challenges.delete(challengeId);
    if (pending.kind !== kind || pending.rpId !== rpId || pending.expiresAt <= this.now()) return null;
    return pending;
  }

  private async mutate(change: () => void): Promise<void> {
    const run = this.mutationChain.then(async () => {
      change();
      await this.flush();
    });
    this.mutationChain = run.catch(() => undefined);
    await run;
  }

  private async flush(): Promise<void> {
    const file: PasskeyFile = {
      version: 1, name: this.name, userId: this.userId, passkeyOnly: this.passkeyOnly, credentials: this.credentials,
    };
    try {
      await publishStoreAtomically(this.dataFilePath, JSON.stringify(file, null, 2));
    } catch (error: any) {
      console.error('[Passkey] Flush failed:', error?.message);
      throw new AppError(ErrorCode.CONFIG_PERSIST_FAILED, 'Failed to persist passkeys');
    }
  }
}

export function normalizePasskeyName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name.length < 1 || name.length > PASSKEY_NAME_MAX_LENGTH) return null;
  return name;
}

function toSummary(credential: StoredPasskey): PasskeySummary {
  return {
    id: credential.id,
    name: credential.name,
    rpId: credential.rpId,
    createdAt: credential.createdAt,
    lastUsedAt: credential.lastUsedAt,
  };
}

function isStoredPasskey(value: unknown): value is StoredPasskey {
  const v = value as StoredPasskey;
  return !!v && typeof v.id === 'string' && typeof v.publicKey === 'string' && typeof v.counter === 'number'
    && typeof v.rpId === 'string' && typeof v.name === 'string' && typeof v.createdAt === 'string';
}

let defaultPasskeyService: PasskeyService | null = null;

/** The process-wide store at ./data/passkeys.json, created on first use. */
export function getDefaultPasskeyService(): PasskeyService {
  if (!defaultPasskeyService) defaultPasskeyService = new PasskeyService();
  return defaultPasskeyService;
}
