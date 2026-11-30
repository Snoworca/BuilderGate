// FR-MEM-009 AC-8, FR-MEM-010 AC-2/AC-4, FR-MEM-014 AC-3: the browser's view of the role registry
// and its approve/reject calls. Served over withLocalHttpServer's pipe/socket, no TCP port.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createRoleRoutes } from './roleRoutes.js';
import { openMemoryDatabase } from '../services/memory/memoryDatabase.js';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';
import { RoleRegistry, type RoleTab } from '../services/roles/RoleRegistry.js';

type Rec = Record<string, any>;

async function withRoutes(run: (req: (method: string, path: string, body?: unknown) => Promise<{ status: number; json: Rec }>, roles: RoleRegistry | undefined) => Promise<void>, store = true) {
  const opened = await openMemoryDatabase(':memory:');
  const db = (opened as { db: SqliteDatabase }).db;
  const tabs = new Map<string, RoleTab>([
    ['A', { alias: 'Alpha', workspaceId: 'w', workspaceName: 'W', currentSessionId: 's-a' }],
    ['B', { alias: 'Beta', workspaceId: 'w', workspaceName: 'W', currentSessionId: 's-b' }],
  ]);
  const now = Date.parse('2026-11-30T00:00:00.000Z');
  const roles = new RoleRegistry({
    db, now: () => new Date(now), tabOf: (key) => tabs.get(key), settings: () => ({ approvalTimeoutSeconds: 60, replacedLead: 'regular' }),
    setTimer: () => () => undefined, newApprovalId: () => 'ap-1', publish: () => undefined,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/roles', createRoleRoutes(store ? roles : undefined, { now: () => new Date(now + 15_000) }));
  try {
    await withLocalHttpServer(app, async (fixture) => {
      await run(async (method, p, data) => {
        const response = await fixture.request({
          method, path: p,
          headers: data === undefined ? {} : { 'content-type': 'application/json' },
          body: data === undefined ? undefined : JSON.stringify(data),
        });
        return { status: response.statusCode, json: response.body ? JSON.parse(response.body) : null };
      }, roles);
    });
  } finally {
    roles.close();
    db.close();
  }
}

test('FR-MEM-014 AC-3, FR-MEM-010 AC-4: GET answers the registry and the pending requests with the time left', async () => {
  await withRoutes(async (req, roles) => {
    roles!.register('A', { sessionKey: 'A', role: 'lead' });
    roles!.register('B', { sessionKey: 'B', role: 'lead', force: true });
    const got = await req('GET', '/api/roles');
    assert.equal(got.status, 200);
    assert.equal(got.json.lead.sessionKey, 'A');
    assert.deepEqual(got.json.coordinators, []);
    const [pending] = got.json.pendingApprovals as Rec[];
    assert.equal(pending.approvalId, 'ap-1');
    assert.equal(pending.remainingMs, 45_000);
    assert.equal(got.json.serverTime, '2026-11-30T00:00:15.000Z');
  });
});

test('FR-MEM-009 AC-2/AC-3, FR-MEM-010 AC-2: the first decision applies; a late one is 409 with the final state', async () => {
  await withRoutes(async (req, roles) => {
    roles!.register('A', { sessionKey: 'A', role: 'lead' });
    roles!.register('B', { sessionKey: 'B', role: 'lead', force: true });
    const approved = await req('POST', '/api/roles/approvals/ap-1/decision', { decision: 'approve' });
    assert.equal(approved.status, 200);
    assert.deepEqual(approved.json, { ok: true, state: 'approved' });
    assert.equal(roles!.leadSessionKey(), 'B');
    const late = await req('POST', '/api/roles/approvals/ap-1/decision', { decision: 'reject' });
    assert.equal(late.status, 409);
    assert.equal(late.json.error.code, 'APPROVAL_CLOSED');
    assert.equal(late.json.error.state, 'approved');
  });
});

test('FR-MEM-009 AC-8: bad decisions are 400, unknown requests 404', async () => {
  await withRoutes(async (req) => {
    assert.equal((await req('POST', '/api/roles/approvals/ap-1/decision', { decision: 'maybe' })).status, 400);
    const missing = await req('POST', '/api/roles/approvals/nope/decision', { decision: 'approve' });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, 'TARGET_NOT_FOUND');
  });
});

test('CON-MEM-001 AC-6: without the store the routes answer 503 MEMORY_STORE_UNAVAILABLE', async () => {
  await withRoutes(async (req) => {
    const got = await req('GET', '/api/roles');
    assert.equal(got.status, 503);
    assert.equal(got.json.error.code, 'MEMORY_STORE_UNAVAILABLE');
  }, false);
});
