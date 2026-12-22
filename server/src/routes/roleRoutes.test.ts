// FR-MEM-014 AC-3, FR-MEM-025 AC-13/AC-14, FR-MEM-026 AC-1: the browser's view of the role registry and
// its context-menu calls. Served over withLocalHttpServer's pipe/socket, no TCP port.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createRoleRoutes } from './roleRoutes.js';
import { openMemoryDatabase } from '../services/memory/memoryDatabase.js';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';
import { RoleRegistry, type RoleTab } from '../services/roles/RoleRegistry.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';

type Rec = Record<string, any>;
type Req = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: Rec }>;

async function withRoutes(run: (req: Req, roles: RoleRegistry) => Promise<void>, store = true) {
  const opened = await openMemoryDatabase(':memory:');
  const db = (opened as { db: SqliteDatabase }).db;
  const tabs = new Map<string, RoleTab>([
    ['A', { alias: 'Alpha', workspaceId: 'w', workspaceName: 'W', currentSessionId: 's-a' }],
    ['B', { alias: 'Beta', workspaceId: 'w', workspaceName: 'W', currentSessionId: 's-b' }],
    ['C', { alias: 'Gamma', workspaceId: 'v', workspaceName: 'V', currentSessionId: 's-c' }],
  ]);
  const roles = new RoleRegistry({ db, now: () => new Date('2026-11-30T00:00:00.000Z'), tabOf: (key) => tabs.get(key), publish: () => undefined });
  const app = express();
  app.use(express.json());
  app.use('/api/roles', createRoleRoutes(store ? roles : undefined, { now: () => new Date('2026-11-30T00:00:00.000Z') }));
  try {
    await withLocalHttpServer(app, async (fixture) => {
      await run(async (method, p, data) => {
        const response = await fixture.request({
          method, path: p,
          headers: data === undefined ? {} : { 'content-type': 'application/json' },
          body: data === undefined ? undefined : JSON.stringify(data),
        });
        const isJson = String(response.headers?.['content-type'] ?? '').includes('application/json');
        return { status: response.statusCode, json: isJson && response.body ? JSON.parse(response.body) : null };
      }, roles);
    });
  } finally {
    db.close();
  }
}

test('FR-MEM-014 AC-3, FR-MEM-025 AC-14: GET answers lead, coordinators and the server time, with no pending requests', async () => {
  await withRoutes(async (req, roles) => {
    roles.setByUser('A', 'lead');
    const got = await req('GET', '/api/roles');
    assert.equal(got.status, 200);
    assert.equal(got.json.lead.sessionKey, 'A');
    assert.deepEqual(got.json.coordinators, []);
    assert.deepEqual(Object.keys(got.json).sort(), ['coordinators', 'lead', 'serverTime']);
    assert.equal(got.json.serverTime, '2026-11-30T00:00:00.000Z');
  });
});

test('FR-MEM-025 AC-1/AC-4/AC-14: POST sets a role and answers 200 with the new snapshot', async () => {
  await withRoutes(async (req) => {
    const lead = await req('POST', '/api/roles', { sessionKey: 'A', role: 'lead' });
    assert.equal(lead.status, 200);
    assert.equal(lead.json.lead.sessionKey, 'A');
    assert.equal(lead.json.lead.registeredBy.kind, 'user');
    const coordinator = await req('POST', '/api/roles', { sessionKey: 'B', role: 'coordinator' });
    assert.equal(coordinator.status, 200);
    assert.deepEqual(coordinator.json.coordinators.map((item: Rec) => item.sessionKey), ['B']);
    assert.equal(coordinator.json.lead.sessionKey, 'A');
  });
});

test('FR-MEM-025 AC-8: POST lead on a coordinator converts it and empties its workspace seat', async () => {
  await withRoutes(async (req) => {
    await req('POST', '/api/roles', { sessionKey: 'B', role: 'coordinator' });
    const converted = await req('POST', '/api/roles', { sessionKey: 'B', role: 'lead' });
    assert.equal(converted.status, 200);
    assert.equal(converted.json.lead.sessionKey, 'B');
    assert.deepEqual(converted.json.coordinators, []);
  });
});

test('FR-MEM-025 AC-13/AC-14: POST refusals are 409 ROLE_TAKEN with the holder, 409 ROLE_ALREADY_ASSIGNED, 404 and 400', async () => {
  await withRoutes(async (req, roles) => {
    roles.setByUser('C', 'lead');
    roles.setByUser('A', 'coordinator');
    const leadTaken = await req('POST', '/api/roles', { sessionKey: 'B', role: 'lead' });
    assert.equal(leadTaken.status, 409);
    assert.equal(leadTaken.json.error.code, 'ROLE_TAKEN');
    assert.deepEqual(leadTaken.json.error.current, { sessionKey: 'C', alias: 'Gamma', workspaceId: 'v', workspaceName: 'V' });
    const second = await req('POST', '/api/roles', { sessionKey: 'B', role: 'coordinator' });
    assert.equal(`${second.status} ${second.json.coordinators.map((item: { sessionKey: string }) => item.sessionKey).join()}`, '200 A,B', 'a second coordinator is no refusal');
    const again = await req('POST', '/api/roles', { sessionKey: 'A', role: 'coordinator' });
    assert.equal(again.status, 409);
    assert.equal(again.json.error.code, 'ROLE_ALREADY_ASSIGNED');
    const leadAsCoordinator = await req('POST', '/api/roles', { sessionKey: 'C', role: 'coordinator' });
    assert.equal(leadAsCoordinator.status, 409);
    assert.equal(leadAsCoordinator.json.error.code, 'ROLE_ALREADY_ASSIGNED');
    const missing = await req('POST', '/api/roles', { sessionKey: 'nope', role: 'coordinator' });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, 'TARGET_NOT_FOUND');
    for (const body of [{ sessionKey: 'B', role: 'boss' }, { role: 'lead' }, { sessionKey: 'B' }, {}]) {
      const bad = await req('POST', '/api/roles', body);
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.equal(bad.json.error.code, 'VALIDATION_ERROR');
    }
    assert.equal(roles.leadSessionKey(), 'C');
  });
});

test('FR-MEM-025 AC-3/AC-5/AC-13/AC-14: DELETE clears a role and answers the snapshot; a role already gone is still 200', async () => {
  await withRoutes(async (req, roles) => {
    roles.setByUser('A', 'lead');
    roles.setByUser('B', 'coordinator');
    const lead = await req('DELETE', '/api/roles/A?role=lead');
    assert.equal(lead.status, 200);
    assert.equal(lead.json.lead, null);
    assert.equal(lead.json.coordinators[0].sessionKey, 'B');
    const coordinator = await req('DELETE', '/api/roles/B?role=coordinator');
    assert.equal(coordinator.status, 200);
    assert.deepEqual(coordinator.json.coordinators, []);
    for (const path of ['/api/roles/B?role=coordinator', '/api/roles/A?role=lead', '/api/roles/nope?role=lead']) {
      const idempotent = await req('DELETE', path);
      assert.equal(idempotent.status, 200, path);
      assert.deepEqual(idempotent.json, { lead: null, coordinators: [], serverTime: '2026-11-30T00:00:00.000Z' });
    }
    for (const path of ['/api/roles/B', '/api/roles/B?role=boss']) {
      const bad = await req('DELETE', path);
      assert.equal(bad.status, 400, path);
      assert.equal(bad.json.error.code, 'VALIDATION_ERROR');
    }
  });
});

test('FR-MEM-032 AC-1: GET /history answers the role history, 400 for a wrong cursor and 503 without the store', async () => {
  await withRoutes(async (req, roles) => {
    roles.setByUser('A', 'lead');
    const got = await req('GET', '/api/roles/history');
    assert.equal(got.status, 200);
    assert.equal(got.json.items.length, 1);
    assert.equal(got.json.items[0].event, 'registered');
    assert.equal(got.json.nextCursor, null);
    const bad = await req('GET', '/api/roles/history?cursor=x');
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, 'VALIDATION_ERROR');
  });
  await withRoutes(async (req) => {
    assert.equal((await req('GET', '/api/roles/history')).status, 503);
  }, false);
});

test('FR-MEM-026 AC-1: the approval decision route is gone', async () => {
  await withRoutes(async (req, roles) => {
    roles.setByUser('A', 'lead');
    const gone = await req('POST', '/api/roles/approvals/ap-1/decision', { decision: 'approve' });
    assert.equal(gone.status, 404);
    assert.equal(roles.leadSessionKey(), 'A');
  });
});

test('CON-MEM-001 AC-6: without the store the routes answer 503 MEMORY_STORE_UNAVAILABLE', async () => {
  await withRoutes(async (req) => {
    for (const [method, path, body] of [['GET', '/api/roles'], ['POST', '/api/roles', { sessionKey: 'A', role: 'lead' }], ['DELETE', '/api/roles/A?role=lead']] as const) {
      const got = await req(method, path, body);
      assert.equal(got.status, 503, `${method} ${path}`);
      assert.equal(got.json.error.code, 'MEMORY_STORE_UNAVAILABLE');
    }
  }, false);
});

test('FR-MEM-025 AC-11 (review L-4): behind the real authMiddleware, POST and DELETE without a browser login are 401 and change nothing', async () => {
  const opened = await openMemoryDatabase(':memory:');
  const db = (opened as { db: SqliteDatabase }).db;
  const tabs = new Map<string, RoleTab>([['A', { alias: 'Alpha', workspaceId: 'w', workspaceName: 'W', currentSessionId: 's-a' }]]);
  const roles = new RoleRegistry({ db, now: () => new Date('2026-11-30T00:00:00.000Z'), tabOf: (key) => tabs.get(key), publish: () => undefined });
  const authService = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'role-routes-auth-jwt-secret' }, new CryptoService('role-routes-auth-test'));
  const app = express();
  app.use(express.json());
  app.use('/api/roles', createAuthMiddleware(() => authService), createRoleRoutes(roles));
  const { token } = authService.issueToken();
  try {
    await withLocalHttpServer(app, async (fixture) => {
      const call = async (method: string, p: string, authorization?: string, body?: unknown) => (await fixture.request({
        method, path: p,
        headers: { ...(authorization ? { authorization } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })).statusCode;
      // No credentials, an MCP session token, a fixed MCP access key: none is a browser login.
      for (const authorization of [undefined, 'Bearer mcp-session-token-abc', 'Bearer bg_mcp_fixed_access_key']) {
        assert.equal(await call('POST', '/api/roles', authorization, { sessionKey: 'A', role: 'lead' }), 401, String(authorization));
        assert.equal(roles.leadSessionKey(), null);
      }
      roles.setByUser('A', 'lead');
      for (const authorization of [undefined, 'Bearer mcp-session-token-abc']) {
        assert.equal(await call('DELETE', '/api/roles/A?role=lead', authorization), 401, String(authorization));
        assert.equal(roles.leadSessionKey(), 'A');
      }
      assert.equal(await call('DELETE', '/api/roles/A?role=lead', `Bearer ${token}`), 200);
      assert.equal(roles.leadSessionKey(), null);
      assert.equal(await call('POST', '/api/roles', `Bearer ${token}`, { sessionKey: 'A', role: 'lead' }), 200);
      assert.equal(roles.leadSessionKey(), 'A');
    });
  } finally {
    db.close();
  }
});
