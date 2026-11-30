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
