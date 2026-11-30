// @req FR-PASSKEY-001 AC-1 AC-2 AC-3 AC-6
// @req FR-PASSKEY-002 AC-1 AC-2 AC-3 AC-4
// The WebAuthn ceremonies, kept free of fetch and of the browser library so they can be tested
// with plain functions. A prompt the user dismisses is not an error worth showing.
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser';
import type { LoginResponse } from '../types';

export interface PasskeyStatus {
  supported: boolean;
  available: boolean;
  /** FR-PASSKEY-002. Absent from older servers, which means off. */
  passkeyOnly?: boolean;
}

export interface PasskeySummary {
  id: string;
  name: string;
  rpId: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type PasskeyLoginResult =
  | { status: 'ok'; expiresIn: number }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

export type PasskeyRegistrationResult =
  | { status: 'ok'; passkey: PasskeySummary }
  | { status: 'cancelled' }
  | { status: 'duplicate' }
  | { status: 'error'; message: string };

export function shouldOfferPasskeyLogin(status: PasskeyStatus | null, browserSupportsWebAuthn: boolean): boolean {
  return browserSupportsWebAuthn && !!status?.supported && !!status.available;
}

export interface PasskeyLoginMethods {
  password: boolean;
  passkey: boolean;
  /** Passkey-only is on but this host or browser cannot run a passkey, so nothing can sign in. */
  passkeyUnreachable: boolean;
}

// @req FR-PASSKEY-002 AC-1 AC-4
export function passkeyLoginMethods(status: PasskeyStatus | null, browserSupportsWebAuthn: boolean): PasskeyLoginMethods {
  const passkey = shouldOfferPasskeyLogin(status, browserSupportsWebAuthn);
  const passkeyOnly = status?.passkeyOnly === true;
  return { password: !passkeyOnly, passkey, passkeyUnreachable: passkeyOnly && !passkey };
}

// @req FR-PASSKEY-002 AC-2: turning it on needs a passkey; turning it off is always allowed.
export function passkeyOnlySwitchState(passkeyCount: number, passkeyOnly: boolean): { disabled: boolean; needsPasskey: boolean } {
  const needsPasskey = !passkeyOnly && passkeyCount === 0;
  return { disabled: needsPasskey, needsPasskey };
}

// @req FR-PASSKEY-002 AC-3
export function canRemovePasskey(passkeyCount: number, passkeyOnly: boolean): boolean {
  return !passkeyOnly || passkeyCount > 1;
}

function errorName(error: unknown): string | undefined {
  const e = error as { name?: string; cause?: { name?: string } } | null;
  return e?.name ?? e?.cause?.name;
}

function isCancelled(error: unknown): boolean {
  const name = errorName(error);
  return name === 'NotAllowedError' || name === 'AbortError';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runPasskeyLogin(deps: {
  getOptions: () => Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }>;
  authenticate: (options: PublicKeyCredentialRequestOptionsJSON) => Promise<AuthenticationResponseJSON>;
  verify: (challengeId: string, response: AuthenticationResponseJSON) => Promise<LoginResponse>;
  storage: { setToken: (token: string, expiresIn: number) => void };
}): Promise<PasskeyLoginResult> {
  try {
    const { challengeId, options } = await deps.getOptions();
    let response: AuthenticationResponseJSON;
    try {
      response = await deps.authenticate(options);
    } catch (error) {
      if (isCancelled(error)) return { status: 'cancelled' };
      throw error;
    }
    const result = await deps.verify(challengeId, response);
    if (!result.token || !result.expiresIn) return { status: 'error', message: 'Invalid response' };
    deps.storage.setToken(result.token, result.expiresIn);
    return { status: 'ok', expiresIn: result.expiresIn };
  } catch (error) {
    return { status: 'error', message: messageOf(error) };
  }
}

export async function runPasskeyRegistration(deps: {
  getOptions: () => Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }>;
  register: (options: PublicKeyCredentialCreationOptionsJSON) => Promise<RegistrationResponseJSON>;
  verify: (challengeId: string, response: RegistrationResponseJSON) => Promise<{ passkey: PasskeySummary }>;
}): Promise<PasskeyRegistrationResult> {
  try {
    const { challengeId, options } = await deps.getOptions();
    let response: RegistrationResponseJSON;
    try {
      response = await deps.register(options);
    } catch (error) {
      if (isCancelled(error)) return { status: 'cancelled' };
      if (errorName(error) === 'InvalidStateError') return { status: 'duplicate' };
      throw error;
    }
    const { passkey } = await deps.verify(challengeId, response);
    return { status: 'ok', passkey };
  } catch (error) {
    return { status: 'error', message: messageOf(error) };
  }
}
