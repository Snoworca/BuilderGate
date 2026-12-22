import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openExternalApiTokenStore, type ExternalApiTokenStore, type IssuedToken } from './externalApiTokenStore.js';

const DAY = 86_400_000;
const START = Date.parse('2026-12-22T00:00:00.000Z');

async function withStore(run: (ctx: { store: ExternalApiTokenStore; file: string; clock: { now: number }; reopen: () => Promise<ExternalApiTokenStore> }) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bg-ext-token-'));
  const file = path.join(dir, 'external-api-tokens.json');
  const clock = { now: START };
  const open = () => openExternalApiTokenStore({ file, now: () => clock.now });
  try {
    await run({ store: await open(), file, clock, reopen: open });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const issued = (result: { ok: boolean }): IssuedToken => {
  assert.equal(result.ok, true);
  return result as unknown as IssuedToken;
};

test('SEC-MCP-005 AC-1: a name alone issues input and read, 90 days, every session and 60 a minute', async () => {
  await withStore(async ({ store }) => {
    const { token, view } = issued(await store.issue({ name: 'ci' }));
    assert.equal(/^bgx_[A-Za-z0-9_-]{43}$/.test(token), true);
    assert.deepEqual(view.scopes, ['session:input', 'session:read']);
    assert.equal(view.expiresAt, new Date(START + 90 * DAY).toISOString());
    assert.equal(view.workspaceIds, null);
    assert.equal(view.ratePerMinute, 60);
    assert.notEqual(issued(await store.issue({ name: 'ci' })).token, token);
  });
});

test('SEC-MCP-005 AC-1: the chosen scopes, expiry, workspaces and rate are kept; anything outside the choices is refused', async () => {
  await withStore(async ({ store }) => {
    const { view } = issued(await store.issue({ name: 'bot', scopes: ['session:control'], expiresInDays: null, workspaceIds: ['w1'], ratePerMinute: 5 }));
    assert.deepEqual(view.scopes, ['session:control']);
    assert.equal(view.expiresAt, null);
    assert.deepEqual(view.workspaceIds, ['w1']);
    assert.equal(view.ratePerMinute, 5);
    for (const bad of [
      { name: '' }, { name: ' [] ' }, { name: 5 }, { name: 'x'.repeat(65) },
      { name: 'a', scopes: [] }, { name: 'a', scopes: ['session:delete'] }, { name: 'a', scopes: 'session:input' },
      { name: 'a', expiresInDays: 0 }, { name: 'a', expiresInDays: 1.5 }, { name: 'a', expiresInDays: '90' }, { name: 'a', expiresInDays: 1e9 },
      { name: 'a', workspaceIds: [] }, { name: 'a', workspaceIds: [1] },
      { name: 'a', ratePerMinute: 0 }, { name: 'a', ratePerMinute: 601 },
    ]) {
      assert.equal((await store.issue(bad) as { code?: string }).code, 'VALIDATION_ERROR', JSON.stringify(bad));
    }
    assert.equal(store.list().length, 1);
  });
});

test('SEC-MCP-005 AC-2: the file and the list hold the hash or the last four characters, never the token', async () => {
  await withStore(async ({ store, file }) => {
    const { token } = issued(await store.issue({ name: 'ci' }));
    const text = await readFile(file, 'utf8');
    assert.equal(text.includes(token), false);
    assert.equal(text.includes(token.slice(4)), false);
    assert.equal(text.includes(createHash('sha256').update(token).digest('hex')), true);
    const listed = JSON.stringify(store.list());
    assert.equal(listed.includes(token.slice(4)), false);
    assert.equal(listed.includes(createHash('sha256').update(token).digest('hex')), false);
    assert.equal(store.list()[0].last4, token.slice(-4));
  });
});

test('SEC-MCP-005 AC-3: rotating refuses the old token at once and keeps name, scopes, expiry period and range', async () => {
  await withStore(async ({ store, clock, reopen }) => {
    const first = issued(await store.issue({ name: 'ci', scopes: ['session:read'], expiresInDays: 7, workspaceIds: ['w1'], ratePerMinute: 9 }));
    clock.now += 10 * DAY;
    const second = issued(await store.rotate(first.view.id));
    assert.equal(store.authenticate(first.token).status, 'invalid');
    assert.equal(store.authenticate(second.token).status, 'ok');
    assert.equal(second.view.id, first.view.id);
    assert.equal(second.view.name, 'ci');
    assert.deepEqual(second.view.scopes, ['session:read']);
    assert.deepEqual(second.view.workspaceIds, ['w1']);
    assert.equal(second.view.ratePerMinute, 9);
    assert.equal(second.view.expiresAt, new Date(clock.now + 7 * DAY).toISOString());
    const reopened = await reopen();
    assert.equal(reopened.authenticate(first.token).status, 'invalid');
    assert.equal(reopened.authenticate(second.token).status, 'ok');
    assert.equal((await store.rotate('nope') as { code?: string }).code, 'EXTERNAL_TOKEN_NOT_FOUND');
  });
});

test('SEC-MCP-005 AC-4: wrong, expired and revoked tokens are told apart, and a revoked token cannot be rotated back', async () => {
  await withStore(async ({ store, clock }) => {
    const expiring = issued(await store.issue({ name: 'a', expiresInDays: 7 }));
    const revoked = issued(await store.issue({ name: 'b', expiresInDays: 7 }));
    assert.equal((await store.revoke(revoked.view.id)).ok, true);
    assert.equal(store.authenticate('bgx_wrong').status, 'invalid');
    assert.equal(store.authenticate(expiring.token).status, 'ok');
    assert.equal(store.authenticate(revoked.token).status, 'revoked');
    clock.now += 7 * DAY;
    assert.equal(store.authenticate(expiring.token).status, 'expired');
    assert.equal(store.authenticate(revoked.token).status, 'revoked');
    assert.equal((await store.rotate(revoked.view.id) as { code?: string }).code, 'EXTERNAL_TOKEN_REVOKED');
  });
});

test('SEC-MCP-005 AC-8: an unreadable or malformed file is left as it is and the store answers unavailable', async () => {
  await withStore(async ({ file, reopen }) => {
    for (const broken of ['{ not json', '[]', '{"version":1,"tokens":[{"id":"a"}]}', '{"version":2,"tokens":[]}']) {
      await writeFile(file, broken);
      const store = await reopen();
      assert.equal(store.available, false, broken);
      assert.equal((await store.issue({ name: 'ci' }) as { code?: string }).code, 'EXTERNAL_API_UNAVAILABLE');
      assert.equal(await readFile(file, 'utf8'), broken);
    }
  });
});

test('SEC-MCP-005 AC-8: a token whose record could not be saved is not issued', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bg-ext-token-'));
  try {
    const store = await openExternalApiTokenStore({ file: path.join(dir, 'f.json'), now: () => START, publish: async () => { throw new Error('ENOSPC'); } });
    assert.equal((await store.issue({ name: 'ci' }) as { code?: string }).code, 'EXTERNAL_API_UNAVAILABLE');
    assert.equal(store.list().length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('FR-MCP-036 AC-3: the last use is listed at once and survives a restart to the minute', async () => {
  await withStore(async ({ store, clock, reopen }) => {
    const { view } = issued(await store.issue({ name: 'ci' }));
    assert.equal(view.lastUsedAt, null);
    await store.touch(view.id);
    const firstUse = new Date(clock.now).toISOString();
    clock.now += 5_000;
    await store.touch(view.id);
    assert.equal(store.list()[0].lastUsedAt, new Date(clock.now).toISOString());
    assert.equal((await reopen()).list()[0].lastUsedAt, firstUse);
  });
});
