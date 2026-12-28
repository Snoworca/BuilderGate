// FR-PASSKEY-001: passkey (WebAuthn) login. The responses below are produced by a real P-256
// software authenticator and verified by the real library, so a broken check fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { resolveRelyingParty } from './passkeyRoutes.js';
import { createAuthRoutes } from './authRoutes.js';
import { PasskeyService } from '../services/PasskeyService.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';
import { AppError, ErrorCode } from '../utils/errors.js';
import { clearAuthFailures, currentAuthDelayMs } from '../middleware/authAttemptThrottle.js';

// ---------------------------------------------------------------------------
// Minimal CBOR encoder (only what attestation objects and COSE keys need)
// ---------------------------------------------------------------------------
function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 0x100) return Buffer.from([(major << 5) | 24, value]);
  if (value < 0x10000) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(value, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(value, 1); return b;
}
function cbor(value: unknown): Buffer {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === 'string') { const s = Buffer.from(value, 'utf8'); return Buffer.concat([cborHead(3, s.length), s]); }
  if (value instanceof Uint8Array) return Buffer.concat([cborHead(2, value.length), Buffer.from(value)]);
  if (value instanceof Map) {
    const parts = [cborHead(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error(`cbor: unsupported ${typeof value}`);
}

const b64url = (buf: Uint8Array | string) => Buffer.from(buf).toString('base64url');
const sha256 = (data: Uint8Array | string) => crypto.createHash('sha256').update(data).digest();

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

class SoftAuthenticator {
  readonly credentialId = crypto.randomBytes(32);
  private readonly keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  private counter = 0;

  private coseKey(): Buffer {
    const jwk = this.keys.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    return cbor(new Map<number, unknown>([
      [1, 2], [3, -7], [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ]));
  }

  register(options: { challenge: string }, origin: string, rpId: string, flags = FLAG_UP | FLAG_UV) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }));
    const idLen = Buffer.alloc(2); idLen.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([
      sha256(rpId), Buffer.from([flags | FLAG_AT]), Buffer.alloc(4),
      Buffer.alloc(16), idLen, this.credentialId, this.coseKey(),
    ]);
    const attestationObject = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return {
      id: b64url(this.credentialId), rawId: b64url(this.credentialId), type: 'public-key',
      response: { clientDataJSON: b64url(clientDataJSON), attestationObject: b64url(attestationObject), transports: ['internal'] },
      clientExtensionResults: {},
    };
  }

  assert(options: { challenge: string }, origin: string, rpId: string, opts: { flags?: number; tamper?: boolean } = {}) {
    this.counter += 1;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false }));
    const counter = Buffer.alloc(4); counter.writeUInt32BE(this.counter);
    const authData = Buffer.concat([sha256(rpId), Buffer.from([opts.flags ?? (FLAG_UP | FLAG_UV)]), counter]);
    let signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), this.keys.privateKey);
    if (opts.tamper) signature = crypto.sign('sha256', Buffer.from('something else'), this.keys.privateKey);
    return {
      id: b64url(this.credentialId), rawId: b64url(this.credentialId), type: 'public-key',
      response: { clientDataJSON: b64url(clientDataJSON), authenticatorData: b64url(authData), signature: b64url(signature) },
      clientExtensionResults: {},
    };
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
const HOST = 'localhost:2222';
const ORIGIN = `https://${HOST}`;
const RP_ID = 'localhost';

async function harness(now: () => number = Date.now) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passkey-test-'));
  const dataPath = path.join(dir, 'passkeys.json');
  const authService = new AuthService(
    { password: 'test-password', durationMs: 1800000, jwtSecret: 'test-jwt-secret', localhostPasswordOnly: false },
    new CryptoService('passkey-route-test-key-32-bytes!'),
  );
  const passkeyService = new PasskeyService({ dataPath, now });
  await passkeyService.initialize();
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRoutes({
    getAuthService: () => authService,
    getTOTPService: () => undefined,
    getTwoFactorExternalOnly: () => false,
    getBootstrapSetupService: () => ({
      getStatus: () => ({ setupRequired: false, requesterAllowed: false, allowPolicy: 'configured' as const }),
      bootstrapPassword: () => { throw new AppError(ErrorCode.BOOTSTRAP_NOT_REQUIRED); },
    }),
    getRequestIp: () => '127.0.0.1',
    getPasskeyService: () => passkeyService,
  }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const token = authService.issueToken().token;

  async function call(method: string, urlPath: string, body?: unknown, opts: { host?: string; auth?: boolean } = {}) {
    const headers: Record<string, string> = { Host: opts.host ?? HOST };
    if (opts.auth) headers.Authorization = `Bearer ${token}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload) headers['Content-Type'] = 'application/json';
    return new Promise<{ status: number; body: any; cookies: string[] }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          // a non-JSON body (an unmounted route's HTML 404) must fail the assertion, not hang the test
          let body: any = {};
          try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw }; }
          resolve({ status: res.statusCode ?? 0, body, cookies: res.headers['set-cookie'] ?? [] });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function register(authenticator: SoftAuthenticator) {
    const opts = await call('POST', '/api/auth/passkey/register/options', {}, { auth: true });
    assert.equal(opts.status, 200, JSON.stringify(opts.body));
    const response = authenticator.register(opts.body.options, ORIGIN, RP_ID);
    return call('POST', '/api/auth/passkey/register/verify', { challengeId: opts.body.challengeId, response }, { auth: true });
  }

  async function loginOptions(host = HOST) {
    return call('POST', '/api/auth/passkey/login/options', {}, { host });
  }

  const close = () => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); clearAuthFailures('127.0.0.1'); };
  return { call, register, loginOptions, close, authService, passkeyService, dataPath };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
test('FR-PASSKEY-001 AC-1: registration requires UV and a discoverable credential, stores it, and excludes it next time', async () => {
  const h = await harness();
  try {
    const opts = await h.call('POST', '/api/auth/passkey/register/options', {}, { auth: true });
    assert.equal(opts.status, 200);
    assert.equal(opts.body.options.rp.id, RP_ID);
    assert.equal(opts.body.options.authenticatorSelection.residentKey, 'required');
    assert.equal(opts.body.options.authenticatorSelection.userVerification, 'required');
    assert.equal(opts.body.options.user.name, 'BuilderGate');
    assert.equal(opts.body.options.user.displayName, 'BuilderGate');

    const authenticator = new SoftAuthenticator();
    const response = authenticator.register(opts.body.options, ORIGIN, RP_ID);
    const done = await h.call('POST', '/api/auth/passkey/register/verify', { challengeId: opts.body.challengeId, response }, { auth: true });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal(done.body.passkey.name, 'BuilderGate');
    assert.equal(done.body.passkey.rpId, RP_ID);

    const stored = JSON.parse(fs.readFileSync(h.dataPath, 'utf8'));
    assert.equal(stored.credentials.length, 1);
    assert.equal(stored.credentials[0].id, b64url(authenticator.credentialId));
    assert.equal(typeof stored.credentials[0].publicKey, 'string');
    assert.equal(stored.credentials[0].rpId, RP_ID);
    assert.equal(typeof stored.credentials[0].createdAt, 'string');

    const again = await h.call('POST', '/api/auth/passkey/register/options', {}, { auth: true });
    assert.deepEqual(again.body.options.excludeCredentials.map((c: { id: string }) => c.id), [b64url(authenticator.credentialId)]);
  } finally { h.close(); }
});

test('FR-PASSKEY-001 AC-1: a registration without user verification is refused', async () => {
  const h = await harness();
  try {
    const opts = await h.call('POST', '/api/auth/passkey/register/options', {}, { auth: true });
    const response = new SoftAuthenticator().register(opts.body.options, ORIGIN, RP_ID, FLAG_UP);
    const done = await h.call('POST', '/api/auth/passkey/register/verify', { challengeId: opts.body.challengeId, response }, { auth: true });
    assert.equal(done.status, 400);
    assert.equal(done.body.error.code, 'PASSKEY_VERIFICATION_FAILED');
    assert.equal(h.passkeyService.list().length, 0);
  } finally { h.close(); }
});

test('FR-PASSKEY-001 AC-2: status is unavailable until a passkey exists; a verified assertion yields a normal token', async () => {
  const h = await harness();
  try {
    const before = await h.call('GET', '/api/auth/passkey/status');
    assert.deepEqual(before.body, { supported: true, available: false, passkeyOnly: false });

    const authenticator = new SoftAuthenticator();
    assert.equal((await h.register(authenticator)).status, 201);

    const after = await h.call('GET', '/api/auth/passkey/status');
    assert.deepEqual(after.body, { supported: true, available: true, passkeyOnly: false });
    // a passkey registered for another host does not light up the button here
    const elsewhere = await h.call('GET', '/api/auth/passkey/status', undefined, { host: 'example.test' });
    assert.deepEqual(elsewhere.body, { supported: true, available: false, passkeyOnly: false });

    const opts = await h.loginOptions();
    assert.equal(opts.status, 200);
    assert.equal(opts.body.options.rpId, RP_ID);
    assert.equal(opts.body.options.userVerification, 'required');
    const response = authenticator.assert(opts.body.options, ORIGIN, RP_ID);
    const login = await h.call('POST', '/api/auth/passkey/login/verify', { challengeId: opts.body.challengeId, response });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.success, true);
    assert.equal(login.body.expiresIn, h.authService.getSessionDuration());
    assert.equal(h.authService.verifyToken(login.body.token).valid, true);
    assert.equal(typeof h.passkeyService.list()[0].lastUsedAt, 'string');
    // SEC-BGSTAB-004 AC-9: a finished passkey login makes this browser a known device, as a password login does.
    assert.notEqual(h.authService.knownDevice(login.cookies[0]?.split(';')[0]), null, 'no device cookie');
  } finally { h.close(); }
});

test('FR-PASSKEY-001 AC-3: every mismatched or replayed assertion is refused without a token', async () => {
  let clock = Date.now();
  const h = await harness(() => clock);
  try {
    const authenticator = new SoftAuthenticator();
    assert.equal((await h.register(authenticator)).status, 201);

    async function attempt(build: (opts: { challenge: string }) => unknown, challengeId?: string) {
      const opts = await h.loginOptions();
      const response = build(opts.body.options);
      return h.call('POST', '/api/auth/passkey/login/verify', { challengeId: challengeId ?? opts.body.challengeId, response });
    }

    const cases: Array<[string, () => Promise<{ status: number; body: any }>]> = [
      ['wrong origin', () => attempt((o) => authenticator.assert(o, 'https://evil.example', RP_ID))],
      ['wrong rp id', () => attempt((o) => authenticator.assert(o, ORIGIN, 'evil.example'))],
      ['no user verification', () => attempt((o) => authenticator.assert(o, ORIGIN, RP_ID, { flags: FLAG_UP }))],
      ['bad signature', () => attempt((o) => authenticator.assert(o, ORIGIN, RP_ID, { tamper: true }))],
      ['unknown credential', () => attempt((o) => new SoftAuthenticator().assert(o, ORIGIN, RP_ID))],
      ['unknown challenge id', () => attempt((o) => authenticator.assert(o, ORIGIN, RP_ID), crypto.randomUUID())],
    ];
    for (const [label, run] of cases) {
      const res = await run();
      assert.equal(res.status, 401, label);
      assert.equal(res.body.error.code, 'PASSKEY_VERIFICATION_FAILED', label);
      assert.equal(res.body.token, undefined, label);
    }

    // six failures feed the shared login throttle (#61); the success below clears it again
    assert.ok(currentAuthDelayMs('127.0.0.1') > 0, 'failures were not counted by the login throttle');

    // replay: a challenge is single-use even after a success
    const opts = await h.loginOptions();
    const ok = await h.call('POST', '/api/auth/passkey/login/verify', { challengeId: opts.body.challengeId, response: authenticator.assert(opts.body.options, ORIGIN, RP_ID) });
    assert.equal(ok.status, 200);
    const replay = await h.call('POST', '/api/auth/passkey/login/verify', { challengeId: opts.body.challengeId, response: authenticator.assert(opts.body.options, ORIGIN, RP_ID) });
    assert.equal(replay.status, 401, 'replayed challenge');

    // a failed attempt also burns the challenge
    const burnt = await h.loginOptions();
    await h.call('POST', '/api/auth/passkey/login/verify', { challengeId: burnt.body.challengeId, response: authenticator.assert(burnt.body.options, ORIGIN, RP_ID, { tamper: true }) });
    const retry = await h.call('POST', '/api/auth/passkey/login/verify', { challengeId: burnt.body.challengeId, response: authenticator.assert(burnt.body.options, ORIGIN, RP_ID) });
    assert.equal(retry.status, 401, 'challenge reused after a failure');

    // expiry: five minutes
    const stale = await h.loginOptions();
    clock += 5 * 60 * 1000 + 1;
    const late = await h.call('POST', '/api/auth/passkey/login/verify', { challengeId: stale.body.challengeId, response: authenticator.assert(stale.body.options, ORIGIN, RP_ID) });
    assert.equal(late.status, 401, 'expired challenge');

  } finally { h.close(); }
});

test('FR-PASSKEY-001 AC-4: management requires a token, hides the public key, and a deleted passkey cannot log in', async () => {
  const h = await harness();
  try {
    for (const [method, url] of [
      ['POST', '/api/auth/passkey/register/options'],
      ['POST', '/api/auth/passkey/register/verify'],
      ['GET', '/api/auth/passkey/credentials'],
      ['DELETE', '/api/auth/passkey/credentials/abc'],
      ['PUT', '/api/auth/passkey/name'],
    ] as const) {
      const res = await h.call(method, url, method === 'GET' || method === 'DELETE' ? undefined : {});
      assert.equal(res.status, 401, `${method} ${url}`);
    }

    const authenticator = new SoftAuthenticator();
    assert.equal((await h.register(authenticator)).status, 201);
    const list = await h.call('GET', '/api/auth/passkey/credentials', undefined, { auth: true });
    assert.equal(list.status, 200);
    assert.equal(list.body.passkeys.length, 1);
    assert.equal(list.body.passkeys[0].name, 'BuilderGate');
    assert.equal('publicKey' in list.body.passkeys[0], false);
    assert.equal('counter' in list.body.passkeys[0], false);

    const id = list.body.passkeys[0].id;
    assert.equal((await h.call('DELETE', `/api/auth/passkey/credentials/${id}`, undefined, { auth: true })).status, 204);
    assert.equal((await h.call('DELETE', `/api/auth/passkey/credentials/${id}`, undefined, { auth: true })).status, 404);

    const opts = await h.loginOptions();
    const res = await h.call('POST', '/api/auth/passkey/login/verify', { challengeId: opts.body.challengeId, response: authenticator.assert(opts.body.options, ORIGIN, RP_ID) });
    assert.equal(res.status, 401);
  } finally { h.close(); }
});

test('FR-PASSKEY-001 AC-5: password login is unchanged with and without passkeys', async () => {
  const h = await harness();
  try {
    const plain = await h.call('POST', '/api/auth/login', { password: 'test-password' });
    assert.equal(plain.status, 200);
    assert.equal(typeof plain.body.token, 'string');
    assert.equal((await h.register(new SoftAuthenticator())).status, 201);
    const withPasskey = await h.call('POST', '/api/auth/login', { password: 'test-password' });
    assert.equal(withPasskey.status, 200);
    assert.equal(typeof withPasskey.body.token, 'string');
    assert.equal((await h.call('POST', '/api/auth/login', { password: 'wrong' })).status, 401);
  } finally { h.close(); }
});

test('FR-PASSKEY-001 AC-6: an IP-address host cannot use passkeys', async () => {
  const h = await harness();
  try {
    for (const host of ['127.0.0.1:2222', '192.168.0.10:2002', '[::1]:2222']) {
      const status = await h.call('GET', '/api/auth/passkey/status', undefined, { host });
      assert.deepEqual(status.body, { supported: false, available: false, passkeyOnly: false }, host);
      const login = await h.loginOptions(host);
      assert.equal(login.status, 400, host);
      assert.equal(login.body.error.code, 'PASSKEY_UNSUPPORTED_HOST', host);
      const reg = await h.call('POST', '/api/auth/passkey/register/options', {}, { host, auth: true });
      assert.equal(reg.status, 400, host);
      assert.equal(reg.body.error.code, 'PASSKEY_UNSUPPORTED_HOST', host);
    }
  } finally { h.close(); }
});

test('FR-PASSKEY-001 AC-1: the store survives a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passkey-store-'));
  try {
    const dataPath = path.join(dir, 'passkeys.json');
    const first = new PasskeyService({ dataPath });
    await first.initialize();
    assert.equal(first.list().length, 0);
    fs.writeFileSync(dataPath, JSON.stringify({ version: 1, credentials: [{
      id: 'abc', publicKey: 'AAAA', counter: 3, rpId: 'localhost', name: 'Key', createdAt: '2026-11-30T00:00:00.000Z', lastUsedAt: null, transports: ['internal'],
    }] }));
    const second = new PasskeyService({ dataPath });
    await second.initialize();
    assert.equal(second.list().length, 1);
    assert.equal(second.hasCredentialsFor('localhost'), true);
    assert.equal(second.hasCredentialsFor('example.test'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('FR-PASSKEY-001 AC-8: the passkey name defaults to BuilderGate, can be changed, and applies to new passkeys only', async () => {
  const h = await harness();
  try {
    const initial = await h.call('GET', '/api/auth/passkey/credentials', undefined, { auth: true });
    assert.equal(initial.body.name, 'BuilderGate');
    assert.equal((await h.register(new SoftAuthenticator())).status, 201);

    for (const bad of ['', '   ', 'x'.repeat(65)]) {
      const res = await h.call('PUT', '/api/auth/passkey/name', { name: bad }, { auth: true });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    const renamed = await h.call('PUT', '/api/auth/passkey/name', { name: '  내 맥북  ' }, { auth: true });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.name, '내 맥북');

    const opts = await h.call('POST', '/api/auth/passkey/register/options', {}, { auth: true });
    assert.equal(opts.body.options.user.name, '내 맥북');
    assert.equal(opts.body.options.user.displayName, '내 맥북');
    const second = new SoftAuthenticator();
    const done = await h.call('POST', '/api/auth/passkey/register/verify', { challengeId: opts.body.challengeId, response: second.register(opts.body.options, ORIGIN, RP_ID) }, { auth: true });
    assert.equal(done.body.passkey.name, '내 맥북');

    const list = await h.call('GET', '/api/auth/passkey/credentials', undefined, { auth: true });
    assert.equal(list.body.name, '내 맥북');
    assert.deepEqual(list.body.passkeys.map((p: { name: string }) => p.name).sort(), ['BuilderGate', '내 맥북'].sort());

    const stored = JSON.parse(fs.readFileSync(h.dataPath, 'utf8'));
    assert.equal(stored.name, '내 맥북');
    const reloaded = new PasskeyService({ dataPath: h.dataPath });
    await reloaded.initialize();
    assert.equal(reloaded.getName(), '내 맥북');
  } finally { h.close(); }
});

test('FR-PASSKEY-001 AC-6: the relying party comes from the Host name and refuses IP addresses', () => {
  assert.deepEqual(resolveRelyingParty('localhost:2222'), { rpId: 'localhost', origin: 'https://localhost:2222' });
  assert.deepEqual(resolveRelyingParty('Gate.Example.COM'), { rpId: 'gate.example.com', origin: 'https://gate.example.com' });
  for (const host of [undefined, '', '127.0.0.1', '10.0.0.5:2002', '[::1]:2222', '[fe80::1]', 'bad host', '.example.com']) {
    assert.equal(resolveRelyingParty(host), null, String(host));
  }
});

// ---------------------------------------------------------------------------
// FR-PASSKEY-002: passkey-only mode turns password login off
// ---------------------------------------------------------------------------
function countPasswordChecks(authService: AuthService): { count: number } {
  const counter = { count: 0 };
  const original = authService.validatePassword.bind(authService);
  authService.validatePassword = (password: string) => { counter.count += 1; return original(password); };
  return counter;
}

test('FR-PASSKEY-002 AC-2: passkey-only cannot be turned on without a registered passkey', async () => {
  const h = await harness();
  try {
    assert.equal((await h.call('PUT', '/api/auth/passkey/settings', { passkeyOnly: true })).status, 401, 'settings need a token');
    for (const bad of [{}, { passkeyOnly: 'yes' }, { passkeyOnly: 1 }]) {
      const res = await h.call('PUT', '/api/auth/passkey/settings', bad, { auth: true });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    const refused = await h.call('PUT', '/api/auth/passkey/settings', { passkeyOnly: true }, { auth: true });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'PASSKEY_REQUIRED');
    assert.equal((await h.call('GET', '/api/auth/passkey/status')).body.passkeyOnly, false);

    assert.equal((await h.register(new SoftAuthenticator())).status, 201);
    const on = await h.call('PUT', '/api/auth/passkey/settings', { passkeyOnly: true }, { auth: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.deepEqual(on.body, { passkeyOnly: true });
    assert.deepEqual((await h.call('GET', '/api/auth/passkey/status')).body, { supported: true, available: true, passkeyOnly: true });
    assert.equal((await h.call('GET', '/api/auth/passkey/credentials', undefined, { auth: true })).body.passkeyOnly, true);

    assert.equal(JSON.parse(fs.readFileSync(h.dataPath, 'utf8')).passkeyOnly, true);
    const reloaded = new PasskeyService({ dataPath: h.dataPath });
    await reloaded.initialize();
    assert.equal(reloaded.isPasskeyOnly(), true);
  } finally { h.close(); }
});

test('FR-PASSKEY-002 AC-1: while on, password login is refused before the password is checked', async () => {
  const h = await harness();
  try {
    const authenticator = new SoftAuthenticator();
    assert.equal((await h.register(authenticator)).status, 201);
    assert.equal((await h.call('PUT', '/api/auth/passkey/settings', { passkeyOnly: true }, { auth: true })).status, 200);
    const checks = countPasswordChecks(h.authService);

    for (const password of ['test-password', 'wrong']) {
      const res = await h.call('POST', '/api/auth/login', { password });
      assert.equal(res.status, 403, password);
      assert.equal(res.body.error.code, 'PASSWORD_LOGIN_DISABLED', password);
      assert.equal(res.body.token, undefined, password);
    }
    assert.equal(checks.count, 0, 'the password must not be checked, so the answer does not reveal whether it was right');
    assert.equal(currentAuthDelayMs('127.0.0.1'), 0, 'a refused password-login is not a guess and must not slow the passkey button');

    // the login screen learns it from the public status, also on an IP host where passkeys cannot run
    assert.equal((await h.call('GET', '/api/auth/passkey/status')).body.passkeyOnly, true);
    assert.deepEqual((await h.call('GET', '/api/auth/passkey/status', undefined, { host: '192.168.0.10:2002' })).body,
      { supported: false, available: false, passkeyOnly: true });

    // a passkey still logs in
    const opts = await h.loginOptions();
    const login = await h.call('POST', '/api/auth/passkey/login/verify', { challengeId: opts.body.challengeId, response: authenticator.assert(opts.body.options, ORIGIN, RP_ID) });
    assert.equal(login.status, 200, JSON.stringify(login.body));
  } finally { h.close(); }
});

test('FR-PASSKEY-002 AC-3: while on, the last passkey cannot be deleted', async () => {
  const h = await harness();
  try {
    assert.equal((await h.register(new SoftAuthenticator())).status, 201);
    assert.equal((await h.register(new SoftAuthenticator())).status, 201);
    assert.equal((await h.call('PUT', '/api/auth/passkey/settings', { passkeyOnly: true }, { auth: true })).status, 200);
    const [first, second] = h.passkeyService.list();

    assert.equal((await h.call('DELETE', `/api/auth/passkey/credentials/${first.id}`, undefined, { auth: true })).status, 204);
    const refused = await h.call('DELETE', `/api/auth/passkey/credentials/${second.id}`, undefined, { auth: true });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'PASSKEY_LAST_REQUIRED');
    assert.deepEqual(h.passkeyService.list().map((p) => p.id), [second.id]);
    // an unknown id is still a 404, not a 409
    assert.equal((await h.call('DELETE', '/api/auth/passkey/credentials/nope', undefined, { auth: true })).status, 404);

    const off = await h.call('PUT', '/api/auth/passkey/settings', { passkeyOnly: false }, { auth: true });
    assert.deepEqual(off.body, { passkeyOnly: false });
    assert.equal((await h.call('DELETE', `/api/auth/passkey/credentials/${second.id}`, undefined, { auth: true })).status, 204);
  } finally { h.close(); }
});

test('FR-PASSKEY-002 AC-4: off by default, and off leaves password login and deletion as they were', async () => {
  const h = await harness();
  try {
    assert.equal(h.passkeyService.isPasskeyOnly(), false);
    assert.deepEqual((await h.call('GET', '/api/auth/passkey/status')).body, { supported: true, available: false, passkeyOnly: false });
    assert.equal((await h.register(new SoftAuthenticator())).status, 201);
    const checks = countPasswordChecks(h.authService);
    assert.equal((await h.call('POST', '/api/auth/login', { password: 'test-password' })).status, 200);
    assert.equal((await h.call('POST', '/api/auth/login', { password: 'wrong' })).status, 401);
    assert.equal(checks.count, 2);
    const [only] = h.passkeyService.list();
    assert.equal((await h.call('DELETE', `/api/auth/passkey/credentials/${only.id}`, undefined, { auth: true })).status, 204);
  } finally { h.close(); }

  // a store written before this option existed loads as off
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passkey-legacy-'));
  try {
    const dataPath = path.join(dir, 'passkeys.json');
    fs.writeFileSync(dataPath, JSON.stringify({ version: 1, credentials: [] }));
    const legacy = new PasskeyService({ dataPath });
    await legacy.initialize();
    assert.equal(legacy.isPasskeyOnly(), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('SEC-BGSTAB-004 AC-1: the passkey login refuses attempts beyond the open limit', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./passkeyRoutes.ts', import.meta.url), 'utf8');
  for (const route of ['/login/options', '/login/verify']) assert.ok(source.includes(`router.post('${route}', throttle,`), route);
});
