// SEC-MSG-002 AC-2 AC-3 AC-4 AC-6 AC-9: the file grant -- a signed token bound to room, file and asking node, valid
// 10 minutes on the injected clock and spent by its first use. No disk, no network, no real clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFileGrants, FILE_GRANT_TTL_MS, signFileGrant, verifyFileGrant, type FileGrantClaims } from './fileGrant.js';

const SECRET = Buffer.alloc(32, 7);
const OTHER_SECRET = Buffer.alloc(32, 8);
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

function grants(start = 1_000_000) {
  const clock = { now: start };
  let n = 0;
  const service = createFileGrants({ secret: () => SECRET, now: () => clock.now, randomJti: () => `jti-${++n}` });
  return { service, clock };
}

const decode = (token: string) => JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8')) as Record<string, unknown>;

test('SEC-MSG-002 AC-2 AC-9: a grant is base64url {v, room, id, node, jti, exp} plus an HMAC-SHA256, valid 10 minutes, with no field about a person', () => {
  const { service, clock } = grants();
  const { token, exp } = service.issue({ room: 'rm_1', id: A, node: 'bob' });
  assert.equal(exp, clock.now + FILE_GRANT_TTL_MS);
  assert.equal(FILE_GRANT_TTL_MS, 600_000);
  const parts = token.split('.');
  assert.equal(parts.length, 2);
  assert.match(parts[0]!, /^[A-Za-z0-9_-]+$/u);
  assert.equal(Buffer.from(parts[1]!, 'base64url').length, 32, 'an HMAC-SHA256');
  const claims = decode(token);
  assert.deepEqual(Object.keys(claims).sort(), ['exp', 'id', 'jti', 'node', 'room', 'v']);
  assert.deepEqual(claims, { v: 1, room: 'rm_1', id: A, node: 'bob', jti: 'jti-1', exp });
  const verified = verifyFileGrant(SECRET, token, clock.now);
  assert.equal(verified.ok, true);
});

test('SEC-MSG-002 AC-3: an expired grant is refused', () => {
  const { service, clock } = grants();
  const { token } = service.issue({ room: 'rm_1', id: A, node: 'bob' });
  clock.now += FILE_GRANT_TTL_MS;
  assert.deepEqual(service.spend(token, { room: 'rm_1', id: A }), { ok: false, code: 'GRANT_EXPIRED' });
});

test('SEC-MSG-002 AC-3: an altered grant is refused, whether the claims or the MAC changed or another key signed it', () => {
  const { service, clock } = grants();
  const { token } = service.issue({ room: 'rm_1', id: A, node: 'bob' });
  const [payload, mac] = token.split('.') as [string, string];
  const claims = decode(token);
  const otherClaims = Buffer.from(JSON.stringify({ ...claims, id: B })).toString('base64url');
  const flipped = Buffer.from(mac, 'base64url');
  flipped[0] = flipped[0]! ^ 1;
  for (const altered of [
    `${otherClaims}.${mac}`,
    `${payload}.${flipped.toString('base64url')}`,
    `${payload}.${mac.slice(0, 10)}`,
    signFileGrant(OTHER_SECRET, claims as unknown as FileGrantClaims),
    'not a token',
    '',
  ]) {
    assert.deepEqual(service.spend(altered, { room: 'rm_1', id: B }), { ok: false, code: 'GRANT_INVALID' }, altered.slice(0, 20));
  }
  assert.equal(verifyFileGrant(SECRET, `${otherClaims}.${mac}`, clock.now).ok, false);
});

test('SEC-MSG-002 AC-3: a grant for another room or another file is refused', () => {
  const { service } = grants();
  const { token } = service.issue({ room: 'rm_1', id: A, node: 'bob' });
  assert.deepEqual(service.spend(token, { room: 'rm_2', id: A }), { ok: false, code: 'GRANT_MISMATCH' });
  assert.deepEqual(service.spend(token, { room: 'rm_1', id: B }), { ok: false, code: 'GRANT_MISMATCH' });
  assert.deepEqual(service.spend(token, { room: 'rm_1', id: A }), { ok: true, node: 'bob' }, 'a refused try does not spend it');
});

test('SEC-MSG-002 AC-4: a grant is spent by its first use; a second use is refused', () => {
  const { service } = grants();
  const { token } = service.issue({ room: 'rm_1', id: A, node: 'bob' });
  assert.deepEqual(service.spend(token, { room: 'rm_1', id: A }), { ok: true, node: 'bob' });
  assert.deepEqual(service.spend(token, { room: 'rm_1', id: A }), { ok: false, code: 'GRANT_SPENT' });
});

test('SEC-MSG-002 AC-4: a grant whose node is not the node its jti was issued to is refused', () => {
  const { service, clock } = grants();
  const { token } = service.issue({ room: 'rm_1', id: A, node: 'bob' });
  const claims = decode(token) as unknown as FileGrantClaims;
  const forged = signFileGrant(SECRET, { ...claims, node: 'mallory', exp: clock.now + 1_000 });
  assert.deepEqual(service.spend(forged, { room: 'rm_1', id: A }), { ok: false, code: 'GRANT_SPENT' });
  assert.deepEqual(service.spend(token, { room: 'rm_1', id: A }), { ok: true, node: 'bob' });
});

test('SEC-MSG-002 AC-4: a jti not issued by this server is refused even when signed with its key', () => {
  const { service, clock } = grants();
  const forged = signFileGrant(SECRET, { v: 1, room: 'rm_1', id: A, node: 'bob', jti: 'never-issued', exp: clock.now + 1_000 });
  assert.deepEqual(service.spend(forged, { room: 'rm_1', id: A }), { ok: false, code: 'GRANT_SPENT' });
});

test('SEC-MSG-002 AC-4: issued jtis are kept until exp and no longer', () => {
  const { service, clock } = grants();
  for (let i = 0; i < 5; i += 1) service.issue({ room: 'rm_1', id: A, node: 'bob' });
  assert.equal(service.pending(), 5);
  clock.now += FILE_GRANT_TTL_MS + 1;
  service.issue({ room: 'rm_1', id: A, node: 'bob' });
  assert.equal(service.pending(), 1);
});
