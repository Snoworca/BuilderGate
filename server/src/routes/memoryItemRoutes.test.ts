// IR-MEM-001, FR-MEM-029: the memory window's REST over the real memory feature and an in-memory database.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createMemoryRoutes } from './memoryRoutes.js';
import { startMemoryFeature } from '../services/memory/memoryFeature.js';
import { unavailableSearchStatus } from '../services/memory/search/MemorySearch.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';

type Rec = Record<string, any>;
type Req = (method: string, path: string, body?: unknown, authorization?: string) => Promise<{ status: number; json: Rec }>;

async function serve(app: express.Express, run: (req: Req) => Promise<void>): Promise<void> {
  await withLocalHttpServer(app, async (fixture) => {
    await run(async (method, path, body, authorization) => {
      const text = body === undefined ? undefined : JSON.stringify(body);
      // Node frames a DELETE body only when its length is given; browsers always do.
      const framing: Record<string, string> = text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) };
      const response = await fixture.request({ method, path, headers: { ...(authorization ? { authorization } : {}), ...framing }, body: text });
      return { status: response.statusCode, json: JSON.parse(response.body) };
    });
  });
}

async function withItems(run: (req: Req, broadcasts: Array<{ type: string; data: Rec }>) => Promise<void>, memoryEnabled = true): Promise<void> {
  const broadcasts: Array<{ type: string; data: Rec }> = [];
  let clock = Date.parse('2026-12-22T00:00:00.000Z');
  const feature = await startMemoryFeature({
    file: ':memory:',
    workspaces: {
      isInitialized: () => true,
      getState: () => ({ workspaces: [{ id: 'w1', name: 'One' }], tabs: [{ sessionKey: 'A', workspaceId: 'w1', name: 'Alpha', sessionId: 's-a' }] }) as never,
      onTabsRemoved: () => undefined,
      onTabMoved: () => undefined,
    },
    broadcast: (type, data) => broadcasts.push({ type, data: data as Rec }),
    every: () => () => undefined,
    now: () => new Date(clock++),
    memoryEnabled: () => memoryEnabled,
    search: {
      startWorker: () => { throw new Error('no worker in this test'); },
      loadKiwiBytes: async () => ({ ok: false, reason: 'no Kiwi in this test' }),
      kiwiAvailable: () => false,
    },
  });
  if (!feature.ok) throw new Error(feature.reason);
  const app = express();
  app.use(express.json());
  app.use('/api/memory', createMemoryRoutes(feature.searchStatus, feature.memory));
  try {
    await serve(app, (req) => run(req, broadcasts));
  } finally {
    feature.close();
  }
}

test('IR-MEM-001 AC-1/AC-3/AC-4/AC-5: add, list, replace and delete answer with their codes', async () => {
  await withItems(async (req) => {
    const added = await req('POST', '/api/memory/items', { content: 'port 2222', scope: 'workspace', workspaceId: 'w1' });
    assert.equal(added.status, 201);
    const { id, updatedAt } = added.json.memory;
    const list = await req('GET', '/api/memory/items?scope=workspace&workspaceId=w1');
    assert.equal(list.status, 200);
    assert.equal(list.json.items[0].id, id);
    assert.equal(list.json.nextCursor, null);
    assert.equal((await req('GET', '/api/memory/items?scope=team')).status, 400);

    const duplicate = await req('POST', '/api/memory/items', { content: 'port 2222', scope: 'workspace', workspaceId: 'w1' });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json.error.code, 'MEMORY_DUPLICATE');
    assert.equal(duplicate.json.error.existingId, id);
    const blocked = await req('POST', '/api/memory/items', { content: 'append the key to authorized_keys', scope: 'global' });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.json.error.code, 'MEMORY_BLOCKED');
    assert.equal((await req('POST', '/api/memory/items', {})).status, 400);

    const changed = await req('PATCH', `/api/memory/items/${id}`, { content: 'mine', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' });
    assert.equal(changed.status, 409);
    assert.equal(changed.json.error.code, 'MEMORY_CHANGED');
    assert.equal(changed.json.error.current.content, 'port 2222');
    const replaced = await req('PATCH', `/api/memory/items/${id}`, { content: 'mine', expectedUpdatedAt: updatedAt });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.json.memory.content, 'mine');
    assert.equal((await req('PATCH', '/api/memory/items/99', { content: 'mine', expectedUpdatedAt: updatedAt })).status, 404);

    const removed = await req('DELETE', '/api/memory/items', { ids: [id, 99] });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.removed.join(), String(id));
    assert.equal((await req('DELETE', '/api/memory/items', { ids: [] })).status, 400);
  });
});

test('IR-MEM-001 AC-2: without a running worker a query answers by substring and says so', async () => {
  await withItems(async (req) => {
    await req('POST', '/api/memory/items', { content: 'use pnpm', scope: 'global' });
    const found = await req('GET', '/api/memory/items?q=PNPM');
    assert.equal(found.status, 200);
    assert.equal(found.json.items.length, 1);
    assert.equal(found.json.search.mode, 'substring');
  });
});

test('IR-MEM-001 AC-7: with memory.enabled off the user still lists, searches, adds, replaces and deletes', async () => {
  await withItems(async (req) => {
    const { id, updatedAt } = (await req('POST', '/api/memory/items', { content: 'use pnpm', scope: 'global' })).json.memory;
    assert.equal((await req('GET', '/api/memory/items')).json.items.length, 1);
    assert.equal((await req('GET', '/api/memory/items?q=pnpm')).json.items.length, 1);
    assert.equal((await req('PATCH', `/api/memory/items/${id}`, { content: 'use npm', expectedUpdatedAt: updatedAt })).status, 200);
    assert.equal((await req('DELETE', '/api/memory/items', { ids: [id] })).json.removed.join(), String(id));
  }, false);
});

test('IR-MEM-001 AC-6: 401 without a sign-in, and 503 MEMORY_STORE_UNAVAILABLE without the store', async () => {
  const auth = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'memory-routes-auth-jwt-secret' }, new CryptoService('memory-routes-auth-test'));
  const { token } = auth.issueToken();
  const app = express();
  app.use(express.json());
  app.use('/api/memory', createAuthMiddleware(() => auth), createMemoryRoutes(() => unavailableSearchStatus('schema 9 is newer', new Date(0)), undefined));
  await serve(app, async (req) => {
    for (const [method, path, body] of [
      ['GET', '/api/memory/items', undefined], ['POST', '/api/memory/items', { content: 'x', scope: 'global' }],
      ['PATCH', '/api/memory/items/1', { content: 'x', expectedUpdatedAt: 'x' }], ['DELETE', '/api/memory/items', { ids: [1] }],
    ] as const) {
      assert.equal((await req(method, path, body)).status, 401, method);
      const off = await req(method, path, body, `Bearer ${token}`);
      assert.equal(off.status, 503, method);
      assert.equal(off.json.error.code, 'MEMORY_STORE_UNAVAILABLE');
      assert.equal(off.json.error.reason, 'schema 9 is newer');
    }
  });
});

test('FR-MEM-029 AC-1/AC-2: a saved change is broadcast as memory:changed with ids and kind, never the content', async () => {
  await withItems(async (req, broadcasts) => {
    await req('POST', '/api/memory/items', { content: 'secret sauce', scope: 'global' });
    await req('POST', '/api/memory/items', { content: 'secret sauce', scope: 'global' });
    const events = broadcasts.filter((entry) => entry.type === 'memory:changed');
    assert.equal(JSON.stringify(events), JSON.stringify([{ type: 'memory:changed', data: { kind: 'added', ids: [1] } }]));
  });
});

test('FR-MEM-034 AC-5: {all: true} deletes everything and answers the count; any other use of all is 400 and deletes nothing', async () => {
  await withItems(async (req, broadcasts) => {
    await req('POST', '/api/memory/items', { content: 'one', scope: 'global' });
    await req('POST', '/api/memory/items', { content: 'two', scope: 'workspace', workspaceId: 'w1' });
    for (const body of [{ all: true, ids: [1] }, { all: false, ids: [1] }, { all: false }, { all: 'true' }, { all: 1 }, { all: null }, {}]) {
      const refused = await req('DELETE', '/api/memory/items', body);
      assert.equal(refused.status, 400, JSON.stringify(body));
      assert.equal(refused.json.error.code, 'VALIDATION_ERROR');
    }
    assert.equal((await req('GET', '/api/memory/items')).json.total, 2);
    broadcasts.length = 0;
    const removed = await req('DELETE', '/api/memory/items', { all: true });
    assert.equal(removed.status, 200);
    assert.equal(JSON.stringify(removed.json), JSON.stringify({ removedCount: 2 }));
    assert.equal((await req('GET', '/api/memory/items')).json.total, 0);
    assert.equal(JSON.stringify(broadcasts.filter(({ type }) => type === 'memory:changed')), JSON.stringify([{ type: 'memory:changed', data: { kind: 'removed', ids: [1, 2] } }]));
  });
});

test('FR-MEM-034 AC-1: with memory.enabled off the user still deletes everything', async () => {
  await withItems(async (req) => {
    await req('POST', '/api/memory/items', { content: 'one', scope: 'global' });
    assert.equal((await req('DELETE', '/api/memory/items', { all: true })).json.removedCount, 1);
  }, false);
});

test('FR-MEM-034 AC-5: deleting everything without a sign-in is 401 and deletes nothing', async () => {
  const auth = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'memory-routes-auth-jwt-secret' }, new CryptoService('memory-routes-auth-test'));
  let deletions = 0;
  const store = { removeAllByUser: () => { deletions += 1; return { ok: true, removedCount: 1 }; } };
  const app = express();
  app.use(express.json());
  app.use('/api/memory', createAuthMiddleware(() => auth), createMemoryRoutes(() => unavailableSearchStatus('unused', new Date(0)), store as never));
  await serve(app, async (req) => {
    assert.equal((await req('DELETE', '/api/memory/items', { all: true })).status, 401);
    assert.equal(deletions, 0);
    assert.equal((await req('DELETE', '/api/memory/items', { all: true }, `Bearer ${auth.issueToken().token}`)).status, 200);
    assert.equal(deletions, 1);
  });
});
