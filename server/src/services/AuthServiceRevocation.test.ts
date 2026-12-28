// SEC-BGSTAB-008: a password change and a logout end the logins they are meant to end, also after a restart.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { AuthService } from './AuthService.js';
import { CryptoService } from './CryptoService.js';
import { authSchema } from '../schemas/config.schema.js';
import { ErrorCode } from '../utils/errors.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SECRET = 'revocation-test-secret';

const created: AuthService[] = [];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-auth-state-'));
after(() => {
  for (const auth of created) auth.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

let files = 0;
const newStateFile = () => path.join(dir, `${files += 1}`, 'auth-state.json');

function service(options: { statePath?: string; auth?: Record<string, unknown>; clock?: { now: number } } = {}) {
  const clock = options.clock ?? { now: Date.now() };
  const auth = new AuthService(
    authSchema.parse({ jwtSecret: SECRET, ...options.auth }),
    new CryptoService('test-machine'),
    { now: () => clock.now, statePath: options.statePath },
  );
  created.push(auth);
  return { auth, clock };
}

const refused = { valid: false, error: ErrorCode.TOKEN_REVOKED };

test('SEC-BGSTAB-008 AC-1: a password change refuses every earlier token and gives a new one', () => {
  const { auth } = service();
  const phone = auth.issueToken();
  const laptop = auth.issueToken();
  const phoneRefreshed = auth.refreshToken(phone.token);
  assert.ok(phoneRefreshed);

  const kept = auth.replaceAllLogins();

  for (const old of [phone, laptop, phoneRefreshed]) {
    assert.deepEqual(auth.verifyToken(old.token), refused);
    assert.equal(auth.refreshToken(old.token), null, 'a refused token cannot be refreshed into a new one');
    assert.equal(auth.isLoginActive(old.payload), false);
  }
  assert.equal(auth.verifyToken(kept.token).valid, true);
  assert.equal(auth.isLoginActive(kept.payload), true);
});

test('SEC-BGSTAB-008 AC-2: a logout ends the whole login, however often and wherever it was refreshed, and no other login', () => {
  const { auth } = service();
  const first = auth.issueToken();
  const here = auth.refreshToken(first.token);
  const elsewhere = auth.refreshToken(first.token);
  assert.ok(here && elsewhere);
  const elsewhereAgain = auth.refreshToken(elsewhere.token);
  assert.ok(elsewhereAgain);
  const otherLogin = auth.issueToken();

  auth.endLogin(here.payload);

  for (const token of [first, here, elsewhere, elsewhereAgain]) {
    assert.deepEqual(auth.verifyToken(token.token), refused);
    assert.equal(auth.isLoginActive(token.payload), false);
  }
  assert.equal(auth.verifyToken(otherLogin.token).valid, true);
  assert.equal(auth.isLoginActive(otherLogin.payload), true);
});

test('SEC-BGSTAB-008 AC-3: what was revoked stays revoked after a restart, and the rest stays valid', () => {
  const statePath = newStateFile();
  const { auth, clock } = service({ statePath, auth: { refreshGraceSeconds: 180 } });
  const beforeChange = auth.issueToken();
  const current = auth.replaceAllLogins();
  const loggedOut = auth.issueToken();
  auth.endLogin(loggedOut.payload);
  const refreshed = auth.refreshToken(current.token);
  assert.ok(refreshed);

  const restarted = service({ statePath, clock }).auth;
  assert.deepEqual(restarted.verifyToken(beforeChange.token), refused, 'older than the password');
  assert.deepEqual(restarted.verifyToken(loggedOut.token), refused, 'logged out');
  assert.equal(restarted.verifyToken(current.token).valid, true, 'the grace of a refreshed token goes on (REL-BGSTAB-045)');
  assert.equal(restarted.verifyToken(refreshed.token).valid, true);
  clock.now += 180_000;
  assert.deepEqual(restarted.verifyToken(current.token), refused, 'the grace ends when it would have');
  assert.equal(restarted.verifyToken(refreshed.token).valid, true);
});

test('SEC-BGSTAB-008 AC-3: a damaged state file refuses the tokens it can no longer judge', () => {
  const statePath = newStateFile();
  const { auth, clock } = service({ statePath });
  const old = auth.issueToken();
  auth.endLogin(old.payload);
  fs.writeFileSync(statePath, '{ broken');

  const restarted = service({ statePath, clock }).auth;
  assert.deepEqual(restarted.verifyToken(old.token), refused);
  const next = restarted.issueToken();
  assert.equal(service({ statePath, clock }).auth.verifyToken(next.token).valid, true, 'a login after the damage survives the next restart');
});

test('SEC-BGSTAB-008 AC-3: the state file forgets a login once none of its tokens can still be valid', () => {
  const statePath = newStateFile();
  const { auth, clock } = service({ statePath });
  auth.endLogin(auth.issueToken().payload);
  clock.now += 31 * DAY_MS;
  const recent = auth.issueToken();
  auth.endLogin(recent.payload);
  const stored = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as { endedLogins: Record<string, number> };
  assert.deepEqual(Object.keys(stored.endedLogins), [recent.payload.sid]);
});

test('SEC-BGSTAB-008 AC-4: a refresh ends no login, so a connection opened with the old token stays', () => {
  const { auth, clock } = service();
  let notified = 0;
  auth.onLoginsEnded(() => { notified += 1; });
  const opened = auth.issueToken();
  let token = opened.token;
  for (let i = 0; i < 5; i += 1) {
    clock.now += 600_000;
    const next = auth.refreshToken(token);
    assert.ok(next);
    token = next.token;
  }
  assert.equal(auth.verifyToken(opened.token).valid, false, 'the first token itself is past its grace');
  assert.equal(auth.isLoginActive(opened.payload), true);
  assert.equal(notified, 0);
});

test('SEC-BGSTAB-008 AC-5: refreshing carries a login 30 days from the login and no further', () => {
  const { auth, clock } = service();
  const start = clock.now;
  let current = auth.issueToken();
  while (clock.now < start + 29 * DAY_MS) {
    clock.now += DAY_MS;
    const next = auth.refreshToken(current.token);
    assert.ok(next, `day ${(clock.now - start) / DAY_MS}`);
    current = next;
  }
  assert.equal(current.expiresIn, DAY_MS, 'the browser is told the life that is left');
  clock.now = start + 30 * DAY_MS;
  assert.equal(auth.refreshToken(current.token), null);
  assert.equal(auth.verifyToken(current.token).valid, false, 'the login is over, not only its renewal');
  assert.equal(auth.verifyToken(auth.issueToken().token).valid, true, 'logging in again works');
});

test('SEC-BGSTAB-008 AC-6: a token from before the upgrade counts as generation 0', () => {
  const statePath = newStateFile();
  const { auth, clock } = service({ statePath });
  const iat = Math.floor(clock.now / 1000);
  const legacyPayload = { sub: 'admin', iat, exp: iat + 7 * 24 * 60 * 60, jti: 'legacy-token' };
  const legacy = jwt.sign(legacyPayload, SECRET, { algorithm: 'HS256' });

  assert.equal(auth.verifyToken(legacy).valid, true, 'the login survives the upgrade');
  const refreshed = auth.refreshToken(legacy);
  assert.ok(refreshed);
  assert.equal(auth.verifyToken(refreshed.token).valid, true);

  auth.endLogin(refreshed.payload);
  assert.deepEqual(auth.verifyToken(legacy), refused, 'a logout reaches the token the login began with');

  const other = jwt.sign({ ...legacyPayload, jti: 'legacy-other' }, SECRET, { algorithm: 'HS256' });
  assert.equal(auth.verifyToken(other).valid, true);
  auth.replaceAllLogins();
  assert.deepEqual(auth.verifyToken(other), refused, 'a password change ends generation 0');
});

test('SEC-BGSTAB-008 AC-7: a password change is announced once it holds; a logout is not a password change', () => {
  const { auth } = service();
  const old = auth.issueToken();
  const seen: boolean[] = [];
  auth.onPasswordChanged(() => { seen.push(auth.verifyToken(old.token).valid); });
  auth.endLogin(auth.issueToken().payload);
  assert.deepEqual(seen, []);
  auth.replaceAllLogins();
  assert.deepEqual(seen, [false]);
});

const SWEEP_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;

test('SEC-BGSTAB-008 AC-8: a login whose last token ran out is announced as ended', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { auth, clock } = service({ auth: { durationMs: 1_800_000 } });
  const ended: boolean[] = [];
  const left = auth.issueToken();
  auth.onLoginsEnded(() => { ended.push(auth.isLoginActive(left.payload)); });
  const pass = (ms: number) => { for (let i = 0; i < ms; i += SWEEP_MS) { clock.now += SWEEP_MS; t.mock.timers.tick(SWEEP_MS); } };
  pass(1_500_000);
  assert.deepEqual(ended, []);
  assert.equal(auth.isLoginActive(left.payload), true);
  pass(SWEEP_MS);
  assert.deepEqual(ended, [false]);
  pass(1_800_000);
  assert.equal(ended.length, 1, 'once');
});

test('SEC-BGSTAB-008 AC-8: a login that goes on refreshing ends after 30 days and not before', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { auth, clock } = service({ auth: { durationMs: 7 * DAY_MS } });
  const opened = auth.issueToken();
  const start = clock.now;
  let endedAt = 0;
  auth.onLoginsEnded(() => { endedAt ||= clock.now; });
  let current = opened;
  while (endedAt === 0 && clock.now < start + 31 * DAY_MS) {
    clock.now += HOUR_MS;
    current = auth.refreshToken(current.token) ?? current;
    t.mock.timers.tick(SWEEP_MS);
  }
  assert.ok(endedAt >= start + 30 * DAY_MS - 1000 && endedAt <= start + 30 * DAY_MS + HOUR_MS, String((endedAt - start) / DAY_MS));
  assert.equal(auth.isLoginActive(opened.payload), false);
});

test('SEC-BGSTAB-008 AC-8: after a restart the login of a token that was presented ends too, and a later token of it still counts', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { auth, clock } = service({ auth: { durationMs: 1_800_000 } });
  const first = auth.issueToken();
  clock.now += 600_000;
  const second = auth.refreshToken(first.token);
  assert.ok(second);
  const restarted = service({ clock }).auth;
  let ended = 0;
  restarted.onLoginsEnded(() => { ended += 1; });
  assert.equal(restarted.verifyToken(first.token).valid, true);
  clock.now = first.payload.exp * 1000;
  assert.equal(restarted.isLoginActive(first.payload), false);
  assert.equal(restarted.verifyToken(second.token).valid, true, 'a token this process has not seen yet');
  assert.equal(restarted.isLoginActive(first.payload), true);
  t.mock.timers.tick(SWEEP_MS);
  assert.equal(ended, 0);
  clock.now = second.payload.exp * 1000;
  t.mock.timers.tick(SWEEP_MS);
  assert.equal(ended, 1);
});

for (const [how, password] of [['edited in the config file', 'second-password'], ['taken out by --reset-password', '']] as const) {
  test(`SEC-BGSTAB-008 AC-10: a password ${how} while the server was down ends every login at the next start, once`, () => {
    const statePath = newStateFile();
    const { auth, clock } = service({ statePath, auth: { password: 'first-password' } });
    const old = auth.issueToken();
    assert.equal(service({ statePath, clock, auth: { password: 'first-password' } }).auth.verifyToken(old.token).valid, true, 'a restart alone ends nothing');

    const changed = service({ statePath, clock, auth: { password } }).auth;
    assert.deepEqual(changed.verifyToken(old.token), refused);
    const next = changed.issueToken();
    assert.equal(service({ statePath, clock, auth: { password } }).auth.verifyToken(next.token).valid, true, 'the start after that ends nothing');
  });
}

test('SEC-BGSTAB-008 AC-10: a password changed while the server runs ends the logins then, and not again at the next start', () => {
  const statePath = newStateFile();
  const { auth, clock } = service({ statePath, auth: { password: 'first-password' } });
  auth.updateRuntimeConfig({ password: 'second-password' });
  const kept = auth.replaceAllLogins();
  assert.equal(service({ statePath, clock, auth: { password: 'second-password' } }).auth.verifyToken(kept.token).valid, true);
  assert.deepEqual(service({ statePath, clock, auth: { password: 'first-password' } }).auth.verifyToken(kept.token), refused, 'an old config put back is a change too');
});

test('SEC-BGSTAB-008 AC-10: a change that was taken back because it could not be stored ends nothing at the next start', () => {
  const statePath = newStateFile();
  const { auth, clock } = service({ statePath, auth: { password: 'first-password' } });
  const mine = auth.issueToken();
  auth.updateRuntimeConfig({ password: 'second-password' });
  auth.updateRuntimeConfig({ password: 'first-password' });
  auth.endLogin(auth.issueToken().payload); // writes the file
  assert.equal(service({ statePath, clock, auth: { password: 'first-password' } }).auth.verifyToken(mine.token).valid, true);
});

test('SEC-BGSTAB-008 AC-10: an installation that remembers no password yet keeps its logins, and remembers it from then on', () => {
  for (const state of [undefined, { version: 1, generation: 3, endedLogins: {}, revokedTokens: {} }]) {
    const statePath = newStateFile();
    fs.mkdirSync(path.dirname(statePath));
    if (state) fs.writeFileSync(statePath, JSON.stringify(state));
    const clock = { now: Date.now() };
    const iat = Math.floor(clock.now / 1000);
    const before = jwt.sign({ sub: 'admin', iat, exp: iat + 3600, jti: 'before', gen: state?.generation }, SECRET, { algorithm: 'HS256' });
    assert.equal(service({ statePath, clock, auth: { password: 'first-password' } }).auth.verifyToken(before).valid, true);
    assert.deepEqual(service({ statePath, clock, auth: { password: 'second-password' } }).auth.verifyToken(before), refused);
  }
});

test('SEC-BGSTAB-008 AC-10: the state file holds a salted value of the password, never the same one twice', () => {
  const stored = [newStateFile(), newStateFile()].map((statePath) => {
    service({ statePath, auth: { password: 'first-password' } });
    const text = fs.readFileSync(statePath, 'utf-8');
    assert.equal(text.includes('first-password'), false);
    return (JSON.parse(text) as { password: { salt: string; hash: string } }).password;
  });
  assert.notEqual(stored[0].salt, stored[1].salt);
  assert.notEqual(stored[0].hash, stored[1].hash);
});
