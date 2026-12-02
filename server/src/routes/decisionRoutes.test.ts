// FR-DEC-001 AC-1: the REST routes are thin callers of DecisionService. Served over withLocalHttpServer's
// pipe/socket, so no TCP port is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createDecisionRoutes } from './decisionRoutes.js';
import { startDecisionFeature, type DecisionFeature } from '../services/decision/decisionFeature.js';
import { decisionDataPaths, openDecisionDatabase } from '../services/decision/decisionDatabase.js';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';
import type { DecisionService } from '../services/decision/DecisionService.js';

const body = JSON.stringify({
  title: 'Login persistence',
  items: [
    { title: 'Store', type: 'single', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local' }] },
    { title: 'Notes', type: 'text' },
  ],
});
const requester = { sessionKey: 'A', alias: 'Alpha', tabId: 't-a', agentKind: 'claude', workspaceId: 'w1', workspaceName: 'One', cwd: '/w' };
const draft = { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'], note: 'safer' }, { itemNo: 2, selectedOptionKeys: [], text: 'go' }], overallNote: 'thanks' };

type Call = (method: string, path: string, data?: unknown) => Promise<{ status: number; json: any }>;

async function withFeature(run: (service: DecisionService, cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-decision-routes-'));
  const feature = await startDecisionFeature({
    cwd,
    workspaces: { getState: () => ({ tabs: [{ sessionKey: 'A' }] }) as never, onTabsRemoved: () => undefined },
    broadcast: () => undefined,
    now: () => new Date('2026-12-02T00:00:00.000Z'),
  });
  assert.equal(feature.ok, true, JSON.stringify(feature));
  const ready = feature as Extract<DecisionFeature, { ok: true }>;
  try {
    await run(ready.service, cwd);
  } finally {
    await ready.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function withRoutes(service: DecisionService | undefined, run: (call: Call) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/decisions', createDecisionRoutes(() => service));
  await withLocalHttpServer(app, async (fixture) => {
    await run(async (method, p, data) => {
      const response = await fixture.request({
        method,
        path: p,
        headers: data === undefined ? {} : { 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      return { status: response.statusCode, json: response.body ? JSON.parse(response.body) : null };
    });
  });
}

/** What a request leaves stored. */
function storedState(service: DecisionService, id: string) {
  const got = service.get(id);
  assert.equal(got.ok, true);
  return (got as Extract<typeof got, { ok: true }>).decision;
}

/** Loses the stored body of a request, through a second connection to the feature's decisions.db. */
async function loseBody(cwd: string, id: string): Promise<void> {
  const opened = await openDecisionDatabase(decisionDataPaths(cwd).database);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  try {
    assert.equal(Number(db.prepare('UPDATE decision_requests SET request_json = NULL WHERE id = ?').run(id).changes), 1);
  } finally {
    db.close();
  }
}

test('FR-DEC-001 AC-1 DR-DEC-001 AC-4 the same draft, submit and dismiss through REST and through DecisionService leave the same stored state, with no docPath', async () => {
  await withFeature(async (viaRest) => {
    await withFeature(async (direct) => {
      for (const service of [viaRest, direct]) {
        assert.equal(service.register({ body, requester }).ok, true);
        assert.equal(service.register({ body: body.replace('Login', 'Logout'), requester }).ok, true);
      }
      await withRoutes(viaRest, async (call) => {
        const drafted = await call('PUT', '/api/decisions/DR-0001/draft', draft);
        assert.equal(drafted.status, 200, JSON.stringify(drafted.json));
        assert.equal(drafted.json.decision.status, 'pending');
        assert.equal('docPath' in drafted.json.decision, false, 'no file path in a REST answer');
        const submitted = await call('POST', '/api/decisions/DR-0001/submit', {});
        assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
        assert.equal(submitted.json.decision.status, 'decided');
        const dismissed = await call('POST', '/api/decisions/DR-0002/dismiss');
        assert.equal(dismissed.status, 200);
        assert.equal(dismissed.json.decision.status, 'dismissed');
      });
      assert.equal(direct.saveDraft('DR-0001', draft).ok, true);
      assert.equal(direct.submit('DR-0001').ok, true);
      assert.equal(direct.dismiss('DR-0002').ok, true);
      assert.deepEqual(storedState(viaRest, 'DR-0001'), storedState(direct, 'DR-0001'));
      assert.deepEqual(storedState(viaRest, 'DR-0002'), storedState(direct, 'DR-0002'));
    });
  });
});

test('FR-DEC-001 AC-1 DR-DEC-001 AC-4 GET lists and reads through DecisionService, with no docPath', async () => {
  await withFeature(async (service) => {
    service.register({ body, requester });
    await withRoutes(service, async (call) => {
      const listed = await call('GET', '/api/decisions');
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.json.decisions, (service.list() as { ok: true; decisions: unknown }).decisions);
      const all = await call('GET', '/api/decisions?status=all');
      assert.deepEqual(all.json.decisions, (service.list('all') as { ok: true; decisions: unknown }).decisions);
      const bogus = await call('GET', '/api/decisions?status=bogus');
      assert.equal(bogus.status, 400);
      assert.deepEqual(bogus.json.error.code, (service.list('bogus') as { code: string }).code);
      const got = await call('GET', '/api/decisions/DR-0001');
      assert.equal(got.status, 200);
      assert.equal('docPath' in got.json.decision, false, 'no file path in a REST answer');
      assert.deepEqual(got.json.decision.request, JSON.parse(body), 'the original request read from decisions.db');
      assert.deepEqual(got.json.decision, (service.get('DR-0001') as { ok: true; decision: unknown }).decision);
    });
  });
});

test('FR-DEC-001 AC-1 AC-10 the routes answer the service outcome: 404 unknown, 409 with the current state, 400 invalid', async () => {
  await withFeature(async (service) => {
    service.register({ body, requester });
    await withRoutes(service, async (call) => {
      const missing = await call('GET', '/api/decisions/DR-0042');
      assert.equal(missing.status, 404);
      assert.equal(missing.json.error.code, 'DECISION_NOT_FOUND');
      const invalid = await call('PUT', '/api/decisions/DR-0001/draft', { answers: [{ itemNo: 9, selectedOptionKeys: [] }] });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.json.error.code, 'DECISION_INVALID');
      assert.equal((await call('POST', '/api/decisions/DR-0001/dismiss')).status, 200);
      const conflict = await call('POST', '/api/decisions/DR-0001/submit', {});
      assert.equal(conflict.status, 409);
      assert.equal(conflict.json.error.code, 'DECISION_STATE_CONFLICT');
      assert.equal(conflict.json.decision.status, 'dismissed');
    });
  });
});

test('FR-DEC-001 AC-9 the routes answer 503 DECISION_STORE_UNAVAILABLE while the decision store is off', async () => {
  await withRoutes(undefined, async (call) => {
    for (const [method, p] of [['GET', '/api/decisions'], ['GET', '/api/decisions/DR-0001'], ['POST', '/api/decisions/DR-0001/dismiss']]) {
      const answer = await call(method, p);
      assert.equal(answer.status, 503, `${method} ${p}`);
      assert.equal(answer.json.error.code, 'DECISION_STORE_UNAVAILABLE');
    }
  });
});

test('FR-DEC-001 AC-1 DR-DEC-001 AC-4 AC-7 a request whose request_json is NULL answers DECISION_DOCUMENT_UNAVAILABLE as JSON, and a refused submit leaves it pending', async () => {
  await withFeature(async (service, cwd) => {
    service.register({ body, requester });
    await loseBody(cwd, 'DR-0001');
    await withRoutes(service, async (call) => {
      const got = await call('GET', '/api/decisions/DR-0001');
      assert.equal(got.status, 500);
      assert.equal(got.json.error.code, 'DECISION_DOCUMENT_UNAVAILABLE');
      const submitted = await call('POST', '/api/decisions/DR-0001/submit', draft);
      assert.equal(submitted.status, 500);
      assert.equal(submitted.json.error.code, 'DECISION_DOCUMENT_UNAVAILABLE');
    });
    const listed = service.list('all') as { ok: true; decisions: Array<{ id: string; status: string; revision: number }> };
    assert.deepEqual(listed.decisions.map((row) => [row.id, row.status, row.revision]), [['DR-0001', 'pending', 0]]);
  });
});

test('FR-DEC-005 AC-2 AC-6 PUT draft answers previewText in the uiLang the client sent, the same text the submitted decision formats to', async () => {
  await withFeature(async (service) => {
    service.register({ body, requester });
    await withRoutes(service, async (call) => {
      const ko = await call('PUT', '/api/decisions/DR-0001/draft', { ...draft, uiLang: 'ko' });
      assert.equal(ko.status, 200, JSON.stringify(ko.json));
      assert.ok(String(ko.json.previewText).startsWith('[BuilderGate 결정 요청 DR-0001 답변] Login persistence'), ko.json.previewText);
      const en = await call('PUT', '/api/decisions/DR-0001/draft', { ...draft, uiLang: 'en' });
      assert.equal(en.status, 200, JSON.stringify(en.json));
      assert.ok(String(en.json.previewText).startsWith('[BuilderGate decision request DR-0001 answer] Login persistence'), en.json.previewText);
      assert.equal((await call('POST', '/api/decisions/DR-0001/submit', { uiLang: 'en' })).status, 200);
      const typed = service.resultText('DR-0001');
      assert.equal(typed.ok, true, JSON.stringify(typed));
      assert.equal((typed as { ok: true; text: string }).text, en.json.previewText, 'the window preview is the text delivery types');
    });
  });
});

test('FR-DEC-005 AC-2 the uiLang sent with POST submit frames the result of a request without lang', async () => {
  await withFeature(async (service) => {
    service.register({ body, requester });
    await withRoutes(service, async (call) => {
      assert.equal((await call('PUT', '/api/decisions/DR-0001/draft', { ...draft, uiLang: 'en' })).status, 200);
      assert.equal((await call('POST', '/api/decisions/DR-0001/submit', { uiLang: 'ko' })).status, 200);
    });
    const typed = service.resultText('DR-0001');
    assert.equal(typed.ok, true, JSON.stringify(typed));
    assert.ok((typed as { ok: true; text: string }).text.startsWith('[BuilderGate 결정 요청 DR-0001 답변] Login persistence'));
  });
});

test('FR-DEC-006 AC-3 AC-4 AC-9 AC-10 the delivery routes report the delivery and drive Insert now, Retry, Choose another session, Record only and Cancel and edit', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-decision-delivery-routes-'));
  const signals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: true };
  const pasted: string[] = [];
  const feature = await startDecisionFeature({
    cwd,
    workspaces: { getState: () => ({ tabs: [{ sessionKey: 'A' }, { sessionKey: 'B' }] }) as never, onTabsRemoved: () => undefined },
    broadcast: () => undefined,
    now: () => new Date('2026-12-02T00:00:00.000Z'),
    paster: { paste: async (sessionKey) => { pasted.push(sessionKey); return { ok: true }; } },
    terminal: { read: (sessionKey) => (sessionKey === 'A' || sessionKey === 'B' ? signals : { ...signals, open: false }) },
    scheduler: { every: () => ({ stop: () => undefined }) },
  });
  assert.equal(feature.ok, true, JSON.stringify(feature));
  const ready = feature as Extract<DecisionFeature, { ok: true }>;
  try {
    assert.equal(ready.service.register({ body, requester }).ok, true);
    assert.equal(ready.service.register({ body: body.replace('Login', 'Logout'), requester }).ok, true);
    await withRoutes(ready.service, async (call) => {
      for (const id of ['DR-0001', 'DR-0002']) {
        const submitted = await call('POST', '/api/decisions/' + id + '/submit', { ...draft, pressEnter: false });
        assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
      }
      await ready.service.deliveriesSettled();
      const held = await call('GET', '/api/decisions/DR-0001/delivery');
      assert.equal(held.status, 200, JSON.stringify(held.json));
      assert.equal(held.json.delivery.state, 'waiting');
      assert.equal(held.json.delivery.reason, 'SESSION_BUSY');
      assert.equal(typeof held.json.delivery.elapsedMs, 'number');
      assert.ok(held.json.delivery.actions.includes('insert-now'));
      assert.equal(held.json.decision.id, 'DR-0001');
      const inserted = await call('POST', '/api/decisions/DR-0001/delivery', { action: 'insert-now' });
      assert.equal(inserted.status, 200, JSON.stringify(inserted.json));
      assert.equal(inserted.json.delivery.state, 'delivered');
      assert.deepEqual(pasted, ['A']);
      const moved = await call('POST', '/api/decisions/DR-0002/delivery', { action: 'choose-session', sessionKey: 'nowhere' });
      assert.equal(moved.status, 400, JSON.stringify(moved.json));
      const recorded = await call('POST', '/api/decisions/DR-0002/delivery', { action: 'record-only' });
      assert.equal(recorded.status, 200, JSON.stringify(recorded.json));
      assert.equal(recorded.json.delivery.state, 'recorded');
      const retry = await call('POST', '/api/decisions/DR-0002/delivery', { action: 'retry' });
      assert.equal(retry.status, 409, 'nothing to retry');
      assert.equal(retry.json.decision.deliveryState, 'recorded');
      const losing = await call('DELETE', '/api/decisions/DR-0001/delivery');
      assert.equal(losing.status, 409, 'a delivered result cannot be cancelled');
      assert.equal(losing.json.decision.deliveryState, 'delivered', 'the losing cancel receives the current state');
      assert.equal((await call('GET', '/api/decisions/DR-0404/delivery')).status, 404);
      assert.equal((await call('POST', '/api/decisions/DR-0001/delivery', { action: 'explode' })).status, 400);
    });
    assert.equal(ready.service.register({ body: body.replace('Login', 'Relogin'), requester }).ok, true);
    assert.equal(ready.service.submit('DR-0003', draft).ok, true);
    await ready.service.deliveriesSettled();
    await withRoutes(ready.service, async (call) => {
      const cancelled = await call('DELETE', '/api/decisions/DR-0003/delivery');
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
      assert.equal(cancelled.json.decision.status, 'pending');
      assert.equal(cancelled.json.decision.draft.length, 2, 'the answers are kept as the draft');
    });
  } finally {
    await ready.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
