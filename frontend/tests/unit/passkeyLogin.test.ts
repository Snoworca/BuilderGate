import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runPasskeyLogin, runPasskeyRegistration, shouldOfferPasskeyLogin } from '../../src/services/passkeyLogin.ts';

// FR-PASSKEY-001 AC-2 / AC-6 — the login screen offers a passkey only when one exists for this
// host and the browser can use it; a successful ceremony stores a normal token.

function storage() {
  const stored: Array<[string, number]> = [];
  return { stored, setToken: (token: string, expiresIn: number) => { stored.push([token, expiresIn]); } };
}

const cancelled = () => Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' });

test('FR-PASSKEY-001 AC-2 AC-6: the button needs browser support, a domain host, and a registered passkey', () => {
  assert.equal(shouldOfferPasskeyLogin({ supported: true, available: true }, true), true);
  assert.equal(shouldOfferPasskeyLogin({ supported: true, available: false }, true), false);
  assert.equal(shouldOfferPasskeyLogin({ supported: false, available: false }, true), false);
  assert.equal(shouldOfferPasskeyLogin({ supported: true, available: true }, false), false);
  assert.equal(shouldOfferPasskeyLogin(null, true), false);
});

test('FR-PASSKEY-001 AC-2: a verified assertion stores the token', async () => {
  const s = storage();
  const sent: unknown[] = [];
  const result = await runPasskeyLogin({
    getOptions: async () => ({ challengeId: 'c1', options: { challenge: 'abc' } as never }),
    authenticate: async (options) => { assert.equal((options as { challenge: string }).challenge, 'abc'); return { id: 'cred' } as never; },
    verify: async (challengeId, response) => { sent.push([challengeId, response]); return { success: true, token: 'tok', expiresIn: 1000 }; },
    storage: s,
  });
  assert.deepEqual(result, { status: 'ok', expiresIn: 1000 });
  assert.deepEqual(s.stored, [['tok', 1000]]);
  assert.deepEqual(sent, [['c1', { id: 'cred' }]]);
});

test('FR-PASSKEY-001 AC-3: a cancelled prompt is quiet; a server refusal is an error; nothing is stored', async () => {
  const s = storage();
  const quiet = await runPasskeyLogin({
    getOptions: async () => ({ challengeId: 'c1', options: {} as never }),
    authenticate: async () => { throw cancelled(); },
    verify: async () => { throw new Error('should not be called'); },
    storage: s,
  });
  assert.deepEqual(quiet, { status: 'cancelled' });

  const refused = await runPasskeyLogin({
    getOptions: async () => ({ challengeId: 'c1', options: {} as never }),
    authenticate: async () => ({ id: 'cred' }) as never,
    verify: async () => { throw new Error('The passkey could not be verified'); },
    storage: s,
  });
  assert.deepEqual(refused, { status: 'error', message: 'The passkey could not be verified' });

  const malformed = await runPasskeyLogin({
    getOptions: async () => ({ challengeId: 'c1', options: {} as never }),
    authenticate: async () => ({ id: 'cred' }) as never,
    verify: async () => ({ success: true }),
    storage: s,
  });
  assert.equal(malformed.status, 'error');
  assert.deepEqual(s.stored, []);
});

test('FR-PASSKEY-001 AC-1: registration sends the created credential back; a cancelled prompt is quiet', async () => {
  const sent: unknown[] = [];
  const ok = await runPasskeyRegistration({
    getOptions: async () => ({ challengeId: 'r1', options: { challenge: 'xyz' } as never }),
    register: async () => ({ id: 'new' }) as never,
    verify: async (challengeId, response) => { sent.push([challengeId, response]); return { passkey: { id: 'new', name: 'BuilderGate', rpId: 'localhost', createdAt: 'now', lastUsedAt: null } }; },
  });
  assert.equal(ok.status, 'ok');
  assert.deepEqual(sent, [['r1', { id: 'new' }]]);

  const quiet = await runPasskeyRegistration({
    getOptions: async () => ({ challengeId: 'r1', options: {} as never }),
    register: async () => { throw cancelled(); },
    verify: async () => { throw new Error('should not be called'); },
  });
  assert.deepEqual(quiet, { status: 'cancelled' });

  const dup = await runPasskeyRegistration({
    getOptions: async () => ({ challengeId: 'r1', options: {} as never }),
    register: async () => { throw Object.assign(new Error('already registered'), { name: 'InvalidStateError' }); },
    verify: async () => { throw new Error('should not be called'); },
  });
  assert.deepEqual(dup, { status: 'duplicate' });
});

// ---------------------------------------------------------------------------
// FR-PASSKEY-002: passkey-only mode
// ---------------------------------------------------------------------------
import { readFileSync } from 'node:fs';
import { canRemovePasskey, passkeyLoginMethods, passkeyOnlySwitchState } from '../../src/services/passkeyLogin.ts';

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('FR-PASSKEY-002 AC-1: passkey-only hides the password form and keeps only the passkey button', () => {
  assert.deepEqual(passkeyLoginMethods({ supported: true, available: true, passkeyOnly: true }, true),
    { password: false, passkey: true, passkeyUnreachable: false });
  // passkey-only on a host or browser that cannot run a passkey: nothing to sign in with, so say why
  assert.deepEqual(passkeyLoginMethods({ supported: false, available: false, passkeyOnly: true }, true),
    { password: false, passkey: false, passkeyUnreachable: true });
  assert.deepEqual(passkeyLoginMethods({ supported: true, available: true, passkeyOnly: true }, false),
    { password: false, passkey: false, passkeyUnreachable: true });
});

test('FR-PASSKEY-002 AC-4: off (or an older server, or no status yet) keeps the password form as it was', () => {
  assert.deepEqual(passkeyLoginMethods({ supported: true, available: true, passkeyOnly: false }, true),
    { password: true, passkey: true, passkeyUnreachable: false });
  assert.deepEqual(passkeyLoginMethods({ supported: true, available: false }, true),
    { password: true, passkey: false, passkeyUnreachable: false });
  assert.deepEqual(passkeyLoginMethods(null, true), { password: true, passkey: false, passkeyUnreachable: false });
});

test('FR-PASSKEY-002 AC-2: the switch cannot be turned on without a passkey, but can always be turned off', () => {
  assert.deepEqual(passkeyOnlySwitchState(0, false), { disabled: true, needsPasskey: true });
  assert.deepEqual(passkeyOnlySwitchState(1, false), { disabled: false, needsPasskey: false });
  assert.deepEqual(passkeyOnlySwitchState(1, true), { disabled: false, needsPasskey: false });
  assert.deepEqual(passkeyOnlySwitchState(0, true), { disabled: false, needsPasskey: false });
});

test('FR-PASSKEY-002 AC-3: the last passkey cannot be removed while passkey-only is on', () => {
  assert.equal(canRemovePasskey(1, true), false);
  assert.equal(canRemovePasskey(2, true), true);
  assert.equal(canRemovePasskey(1, false), true);
});

test('FR-PASSKEY-002 AC-1 AC-2 AC-3: the login form, settings card and API are wired to the helpers', () => {
  const login = source('../../src/components/Auth/LoginForm.tsx');
  assert.match(login, /passkeyLoginMethods\(/);
  assert.match(login, /methods\.password && \(/, 'the password field renders only when password login is allowed');
  assert.match(login, /data-testid="passkey-only-unreachable"/);

  const card = source('../../src/components/Settings/PasskeyCard.tsx');
  assert.match(card, /<Switch[\s\S]*?data-testid="passkey-only-switch"/);
  assert.match(card, /passkeyOnlySwitchState\(/);
  assert.match(card, /canRemovePasskey\(/);
  assert.match(card, /passkeyApi\.setPasskeyOnly\(/);
  assert.match(card, /t\('settings\.passkey\.onlyWarning'\)/, 'warns that devices without passkeys get locked out');

  const api = source('../../src/services/api.ts');
  assert.match(api, /auth\/passkey\/settings`, \{\s*method: 'PUT'/);

  const errors = source('../../src/services/apiErrorMessages.ts');
  for (const code of ['PASSWORD_LOGIN_DISABLED', 'PASSKEY_REQUIRED', 'PASSKEY_LAST_REQUIRED']) {
    assert.match(errors, new RegExp(`${code}: 'apiError\\.${code}'`), code);
  }
});
