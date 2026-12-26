// FR-DEC-001 AC-1: the REST routes are thin callers of DecisionService. Served over withLocalHttpServer's
// pipe/socket, so no TCP port is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createDecisionFrameRoutes, createDecisionRoutes, DECISION_FAILURE_STATUS, DECISION_ROUTE_ERROR_CODES } from './decisionRoutes.js';
import { createSecurityHeadersMiddleware } from '../middleware/securityHeaders.js';
import { DECISION_FRAME_TOKEN_TTL_MS, DecisionFrameTokens } from '../services/decision/decisionFrameTokens.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';
import { startDecisionFeature, type DecisionFeature } from '../services/decision/decisionFeature.js';
import { decisionDataPaths, openDecisionDatabase } from '../services/decision/decisionDatabase.js';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';
import type { DecisionService } from '../services/decision/DecisionService.js';
import { decisionExportFileName } from '../services/decision/decisionExportHtml.js';
import { createHash } from 'node:crypto';
import { buildDecisionHtmlDocument, DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE, decisionHtmlFramePolicy } from '../services/decision/decisionHtmlFrame.js';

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
  app.use('/api/decisions', createDecisionRoutes(() => service, new DecisionFrameTokens()));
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

/** Marks a request's delivery as delivered, through a second connection to the feature's decisions.db. */
async function markDelivered(cwd: string, id: string): Promise<void> {
  const opened = await openDecisionDatabase(decisionDataPaths(cwd).database);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  try {
    assert.equal(Number(db.prepare("UPDATE decision_requests SET delivery_state = 'delivered' WHERE id = ?").run(id).changes), 1);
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
        const submitted = await call('POST', '/api/decisions/DR-0001/submit', { requestVersion: 1 });
        assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
        assert.equal(submitted.json.decision.status, 'decided');
        const dismissed = await call('POST', '/api/decisions/DR-0002/dismiss');
        assert.equal(dismissed.status, 200);
        assert.equal(dismissed.json.decision.status, 'dismissed');
      });
      assert.equal(direct.saveDraft('DR-0001', draft).ok, true);
      assert.equal(direct.submit('DR-0001', { requestVersion: 1 }).ok, true);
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
      const conflict = await call('POST', '/api/decisions/DR-0001/submit', { requestVersion: 1 });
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
      const submitted = await call('POST', '/api/decisions/DR-0001/submit', { ...draft, requestVersion: 1 });
      assert.equal(submitted.status, 500);
      assert.equal(submitted.json.error.code, 'DECISION_DOCUMENT_UNAVAILABLE');
    });
    const listed = service.list('all') as { ok: true; decisions: Array<{ id: string; status: string; revision: number }> };
    assert.deepEqual(listed.decisions.map((row) => [row.id, row.status, row.revision]), [['DR-0001', 'pending', 0]]);
  });
});

test('FR-DEC-005 AC-2 AC-6 IR-DEC-001 AC-3 PUT draft answers previewText in the uiLang the client sent, the same text the submitted decision formats to', async () => {
  await withFeature(async (service) => {
    service.register({ body, requester });
    await withRoutes(service, async (call) => {
      const ko = await call('PUT', '/api/decisions/DR-0001/draft', { ...draft, uiLang: 'ko' });
      assert.equal(ko.status, 200, JSON.stringify(ko.json));
      assert.ok(String(ko.json.previewText).startsWith('[BuilderGate 결정 요청 DR-0001 답변] Login persistence'), ko.json.previewText);
      const en = await call('PUT', '/api/decisions/DR-0001/draft', { ...draft, uiLang: 'en' });
      assert.equal(en.status, 200, JSON.stringify(en.json));
      assert.ok(String(en.json.previewText).startsWith('[BuilderGate decision request DR-0001 answer] Login persistence'), en.json.previewText);
      assert.equal((await call('POST', '/api/decisions/DR-0001/submit', { uiLang: 'en', requestVersion: 1 })).status, 200);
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
      assert.equal((await call('POST', '/api/decisions/DR-0001/submit', { uiLang: 'ko', requestVersion: 1 })).status, 200);
    });
    const typed = service.resultText('DR-0001');
    assert.equal(typed.ok, true, JSON.stringify(typed));
    assert.ok((typed as { ok: true; text: string }).text.startsWith('[BuilderGate 결정 요청 DR-0001 답변] Login persistence'));
  });
});

test('FR-DEC-006 AC-3 AC-4 AC-9 AC-10 the delivery routes report the delivery and drive Retry, Choose another session, Record only and Cancel and edit', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-decision-delivery-routes-'));
  const signals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: true, replayPending: false, busy: false };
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
        const submitted = await call('POST', '/api/decisions/' + id + '/submit', { ...draft, pressEnter: false, requestVersion: 1 });
        assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
      }
      await ready.service.deliveriesSettled();
      const held = await call('GET', '/api/decisions/DR-0001/delivery');
      assert.equal(held.status, 200, JSON.stringify(held.json));
      assert.equal(held.json.delivery.state, 'waiting');
      assert.equal(held.json.delivery.reason, 'AWAITING_INPUT');
      assert.equal(typeof held.json.delivery.elapsedMs, 'number');
      assert.deepEqual(held.json.delivery.actions, ['copy-text', 'choose-session', 'record-only', 'cancel-and-edit']);
      assert.equal(held.json.decision.id, 'DR-0001');
      const retired = await call('POST', '/api/decisions/DR-0001/delivery', { action: 'insert-now' });
      assert.deepEqual([retired.status, retired.json.error.code], [409, 'DECISION_STATE_CONFLICT'], 'FR-DEC-006 AC-4: Insert now is not offered any more');
      const moved = await call('POST', '/api/decisions/DR-0002/delivery', { action: 'choose-session', sessionKey: 'nowhere' });
      assert.equal(moved.status, 400, JSON.stringify(moved.json));
      const recorded = await call('POST', '/api/decisions/DR-0002/delivery', { action: 'record-only' });
      assert.equal(recorded.status, 200, JSON.stringify(recorded.json));
      assert.equal(recorded.json.delivery.state, 'recorded');
      const retry = await call('POST', '/api/decisions/DR-0002/delivery', { action: 'retry' });
      assert.equal(retry.status, 409, 'nothing to retry');
      assert.equal(retry.json.decision.deliveryState, 'recorded');
      signals.awaitingInput = false;
      ready.service.retryHeldDeliveries();
      await ready.service.deliveriesSettled();
      signals.awaitingInput = true;
      assert.deepEqual(pasted, ['A']);
      const losing = await call('DELETE', '/api/decisions/DR-0001/delivery');
      assert.equal(losing.status, 409, 'a delivered result cannot be cancelled');
      assert.equal(losing.json.decision.deliveryState, 'delivered', 'the losing cancel receives the current state');
      assert.equal((await call('GET', '/api/decisions/DR-0404/delivery')).status, 404);
      assert.equal((await call('POST', '/api/decisions/DR-0001/delivery', { action: 'explode' })).status, 400);
    });
    assert.equal(ready.service.register({ body: body.replace('Login', 'Relogin'), requester }).ok, true);
    assert.equal(ready.service.submit('DR-0003', { ...draft, requestVersion: 1 }).ok, true);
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

test('IR-DEC-001 AC-1 behind the real authMiddleware the five decision routes answer 401 without a valid token and are served with one', async () => {
  await withFeature(async (service) => {
    service.register({ body, requester });
    service.register({ body: body.replace('Login', 'Logout'), requester });
    const authService = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'decision-routes-auth-jwt-secret' }, new CryptoService('decision-routes-auth-test'));
    const app = express();
    app.use(express.json());
    app.use('/api/decisions', createAuthMiddleware(() => authService), createDecisionRoutes(() => service, new DecisionFrameTokens()));
    const { token } = authService.issueToken();
    const routes: Array<[string, string, unknown]> = [
      ['GET', '/api/decisions', undefined],
      ['GET', '/api/decisions/DR-0001', undefined],
      ['PUT', '/api/decisions/DR-0001/draft', draft],
      ['POST', '/api/decisions/DR-0001/submit', { requestVersion: 1 }],
      ['POST', '/api/decisions/DR-0002/dismiss', undefined],
    ];
    await withLocalHttpServer(app, async (fixture) => {
      const call = async (method: string, p: string, data: unknown, authorization?: string) => (await fixture.request({
        method, path: p,
        headers: { ...(authorization ? { authorization } : {}), ...(data === undefined ? {} : { 'content-type': 'application/json' }) },
        body: data === undefined ? undefined : JSON.stringify(data),
      })).statusCode;
      for (const [method, p, data] of routes) {
        for (const authorization of [undefined, 'Bearer not-a-jwt', 'Bearer bg_mcp_fixed_access_key']) {
          assert.equal(await call(method, p, data, authorization), 401, `${method} ${p} with ${String(authorization)}`);
        }
      }
      assert.equal(storedState(service, 'DR-0001').status, 'pending', 'nothing changed without a token');
      assert.equal(storedState(service, 'DR-0001').draft.length, 0, 'no draft stored without a token');
      for (const [method, p, data] of routes) {
        assert.equal(await call(method, p, data, `Bearer ${token}`), 200, `${method} ${p} with a token`);
      }
    });
  });
  const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  assert.match(index, /app\.use\('\/api\/decisions', authMiddleware, createDecisionRoutes\(/, 'index.ts mounts the decision routes behind the JWT middleware');
});

test('IR-DEC-001 AC-6 behind the real authMiddleware POST correction-preview answers {previewText} of the correction from the delivery formatter and writes nothing', async () => {
  await withFeature(async (service, cwd) => {
    service.register({ body, requester });
    assert.equal(service.submit('DR-0001', { ...draft, requestVersion: 1 }).ok, true);
    await service.deliveriesSettled();
    await markDelivered(cwd, 'DR-0001');
    const authService = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'decision-routes-auth-jwt-secret' }, new CryptoService('decision-routes-auth-test'));
    const app = express();
    app.use(express.json());
    app.use('/api/decisions', createAuthMiddleware(() => authService), createDecisionRoutes(() => service, new DecisionFrameTokens()));
    const { token } = authService.issueToken();
    const correction = { answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }], uiLang: 'en', expectedRevision: 1 };
    const before = JSON.stringify(storedState(service, 'DR-0001'));
    await withLocalHttpServer(app, async (fixture) => {
      const post = async (data: unknown, authorization?: string) => {
        const response = await fixture.request({
          method: 'POST', path: '/api/decisions/DR-0001/correction-preview',
          headers: { ...(authorization ? { authorization } : {}), 'content-type': 'application/json' },
          body: JSON.stringify(data),
        });
        return { status: response.statusCode, json: response.body ? JSON.parse(response.body) : null };
      };
      assert.equal((await post(correction)).status, 401, 'no preview without a token');
      const previewed = await post(correction, `Bearer ${token}`);
      assert.equal(previewed.status, 200, JSON.stringify(previewed.json));
      assert.deepEqual(Object.keys(previewed.json), ['previewText']);
      assert.ok(String(previewed.json.previewText).startsWith('[BuilderGate decision request DR-0001 correction]'), previewed.json.previewText);
      assert.equal(JSON.stringify(storedState(service, 'DR-0001')), before, 'the preview wrote nothing');
    });
    assert.equal(service.submit('DR-0001', { ...correction, requestVersion: 1 }).ok, true);
    const typed = service.resultText('DR-0001');
    assert.equal(typed.ok, true, JSON.stringify(typed));
    assert.ok((typed as { ok: true; text: string }).text.startsWith('[BuilderGate decision request DR-0001 correction]'));
  });
});

test('IR-DEC-001 AC-2 every error code a decision route answers has an apiError key in both catalogs, and none is DECISION_MISMATCH', async () => {
  const catalog = (lang: string) => JSON.parse(readFileSync(new URL(`../../../frontend/public/locales/messages.${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
  for (const lang of ['en', 'ko']) {
    const messages = catalog(lang);
    assert.deepEqual(DECISION_ROUTE_ERROR_CODES.filter((code) => typeof messages[`apiError.${code}`] !== 'string'), [], `${lang} lacks apiError keys`);
  }
  assert.equal(DECISION_ROUTE_ERROR_CODES.includes('DECISION_MISMATCH' as never), false, 'apiError.DECISION_MISMATCH keeps its own meaning');
  const literalCodes = (relative: string) => [...readFileSync(new URL(relative, import.meta.url), 'utf8').matchAll(/code:\s*'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1]);
  const written = new Set([...literalCodes('./decisionRoutes.ts'), ...literalCodes('../services/decision/DecisionService.ts')]);
  assert.ok(written.size > 0, 'the code literals were found');
  assert.deepEqual([...written].filter((code) => !DECISION_ROUTE_ERROR_CODES.includes(code as never)), [], 'every code the routes or the service can answer is listed');
  const answered = new Set<string>();
  await withFeature(async (service, cwd) => {
    service.register({ body, requester });
    service.register({ body: body.replace('Login', 'Logout'), requester });
    await withRoutes(service, async (call) => {
      for (const [method, p, data] of [
        ['GET', '/api/decisions/DR-0042', undefined],
        ['GET', '/api/decisions?status=bogus', undefined],
        ['PUT', '/api/decisions/DR-0001/draft', { answers: [{ itemNo: 1, selectedOptionKeys: ['nope'] }] }],
        ['PUT', '/api/decisions/DR-0001/draft', { overallNote: 'n'.repeat(2001) }],
        ['POST', '/api/decisions/DR-0001/delivery', { action: 'explode' }],
      ] as const) {
        const failed = await call(method, p, data);
        assert.ok(failed.status >= 400, `${method} ${p}`);
        answered.add(failed.json.error.code);
      }
      assert.equal((await call('POST', '/api/decisions/DR-0002/dismiss')).status, 200);
      answered.add((await call('POST', '/api/decisions/DR-0002/submit', { requestVersion: 1 })).json.error.code);
    });
    await loseBody(cwd, 'DR-0001');
    await withRoutes(service, async (call) => { answered.add((await call('GET', '/api/decisions/DR-0001')).json.error.code); });
  });
  await withRoutes(undefined, async (call) => { answered.add((await call('GET', '/api/decisions')).json.error.code); });
  assert.deepEqual([...answered].filter((code) => !DECISION_ROUTE_ERROR_CODES.includes(code as never)), [], 'every answered code is listed');
});

test('IR-DEC-001 AC-4 PUT draft and POST submit refuse a note longer than 2,000 characters and an answer that does not fit its item, and store nothing', async () => {
  await withFeature(async (service) => {
    service.register({ body, requester });
    await withRoutes(service, async (call) => {
      for (const [p, data, code] of [
        ['/api/decisions/DR-0001/draft', { ...draft, overallNote: 'n'.repeat(2001) }, 'DECISION_NOTE_TOO_LONG'],
        ['/api/decisions/DR-0001/submit', { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'], note: 'n'.repeat(2001) }] }, 'DECISION_NOTE_TOO_LONG'],
        ['/api/decisions/DR-0001/draft', { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie', 'local'] }] }, 'DECISION_ANSWER_INVALID'],
        ['/api/decisions/DR-0001/submit', { requestVersion: 1, answers: [{ itemNo: 2, selectedOptionKeys: ['cookie'] }] }, 'DECISION_ANSWER_INVALID'],
      ] as const) {
        const refused = await call(p.endsWith('draft') ? 'PUT' : 'POST', p, data);
        assert.equal(refused.status, 400, `${p} ${JSON.stringify(refused.json)}`);
        assert.equal(refused.json.error.code, code, p);
      }
      const kept = await call('PUT', '/api/decisions/DR-0001/draft', { ...draft, overallNote: 'n'.repeat(2000) });
      assert.equal(kept.status, 200, JSON.stringify(kept.json).slice(0, 300));
    });
    const stored = storedState(service, 'DR-0001');
    assert.equal(stored.status, 'pending');
    assert.equal(stored.overallNote, 'n'.repeat(2000), 'only the draft within the limits was stored');
  });
});

test('IR-DEC-001 AC-8 PUT draft, POST submit and POST correction-preview answer 400 DECISION_TEXT_TOO_LONG for a text answer over the item maxLength in code points, and store nothing', async () => {
  const astral = '\u{1F600}';
  const limited = JSON.stringify({ title: 'Text limit', items: [{ title: 'Notice', type: 'text', maxLength: 5 }] });
  const answers = (text: string) => ({ answers: [{ itemNo: 1, selectedOptionKeys: [], text }] });
  await withFeature(async (service, cwd) => {
    service.register({ body: limited, requester });
    await withRoutes(service, async (call) => {
      const pending = JSON.stringify(storedState(service, 'DR-0001'));
      for (const over of ['abcdef', astral.repeat(6)]) {
        for (const [method, p] of [['PUT', '/api/decisions/DR-0001/draft'], ['POST', '/api/decisions/DR-0001/submit']] as const) {
          const refused = await call(method, p, { ...answers(over), requestVersion: 1 });
          assert.equal(refused.status, 400, p + ' ' + JSON.stringify(refused.json));
          assert.equal(refused.json.error.code, 'DECISION_TEXT_TOO_LONG', p);
          assert.equal(JSON.stringify(storedState(service, 'DR-0001')), pending, p + ' stores nothing');
        }
      }
      const kept = await call('PUT', '/api/decisions/DR-0001/draft', answers(astral.repeat(5)));
      assert.equal(kept.status, 200, 'five astral characters fit maxLength 5: ' + JSON.stringify(kept.json).slice(0, 300));
      assert.equal((await call('POST', '/api/decisions/DR-0001/submit', { ...answers('abcde'), requestVersion: 1 })).status, 200);
      await markDelivered(cwd, 'DR-0001');
      const decided = JSON.stringify(storedState(service, 'DR-0001'));
      for (const p of ['/api/decisions/DR-0001/correction-preview', '/api/decisions/DR-0001/submit']) {
        const refused = await call('POST', p, { expectedRevision: 1, uiLang: 'en', requestVersion: 1, ...answers(astral.repeat(6)) });
        assert.equal(refused.status, 400, p + ' ' + JSON.stringify(refused.json));
        assert.equal(refused.json.error.code, 'DECISION_TEXT_TOO_LONG', p);
        assert.equal(JSON.stringify(storedState(service, 'DR-0001')), decided, p + ' stores nothing');
      }
    });
  });
});

test('IR-DEC-006 AC-8: the six export and import codes answer 400, 409, 409, 413, 413 and 409', () => {
  const codes = ['DECISION_RESULT_UNREADABLE', 'DECISION_RESULT_OTHER_REQUEST', 'DECISION_RESULT_STALE', 'DECISION_RESULT_TOO_LARGE', 'DECISION_EXPORT_TOO_LARGE', 'DECISION_EXPORT_NO_FOLDER'] as const;
  assert.deepEqual(codes.map((code) => DECISION_FAILURE_STATUS[code]), [400, 409, 409, 413, 413, 409]);
  for (const code of codes) assert.ok(DECISION_ROUTE_ERROR_CODES.includes(code), code);
});

// IR-DEC-006: the export and import routes.
type Raw = { status: number; headers: Record<string, string | string[] | undefined>; text: string };
async function withRawRoutes(service: DecisionService, run: (post: (path: string, data?: unknown) => Promise<Raw>) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '8mb' }));
  app.use('/api/decisions', createDecisionRoutes(() => service, new DecisionFrameTokens()));
  await withLocalHttpServer(app, async (fixture) => {
    await run(async (p, data = {}) => {
      const response = await fixture.request({ method: 'POST', path: p, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
      return { status: response.statusCode, headers: response.headers, text: response.body };
    });
  });
}
const MERMAID = 'graph TD; A-->B';
const exportBody = JSON.stringify({
  title: '로그인 유지', lang: 'en', background: 'Why.\n\n```mermaid\n' + MERMAID + '\n```\n\n```mermaid\ngraph LR; X-->Y\n```',
  items: [{ key: 'store', title: 'Store', type: 'single', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local' }] }],
});
const importText = (id: string, docHash: string, over: Record<string, unknown> = {}): string => 'Summary for people.\n-----\nBGDR1:'
  + Buffer.from(JSON.stringify({ v: 1, id, hash: docHash, by: 'Kim Lee', at: '2026-12-05T01:02:03.000Z', lang: 'en',
    answers: [{ itemNo: 1, itemKey: 'store', selectedOptionKeys: ['cookie'], otherText: null, text: null, note: 'safer', via: 'user' }], overallNote: null, ...over }), 'utf8').toString('base64url') + ';';

test('IR-DEC-006 AC-1 AC-2: POST export answers the file of the one builder as an attachment with its headers and stores nothing', async () => {
  await withFeature(async (service) => {
    const made = service.register({ body: exportBody, requester });
    assert.equal(made.ok, true, JSON.stringify(made));
    const before = JSON.stringify(storedState(service, 'DR-0001'));
    const diagrams = [{ sourceHash: createHash('sha256').update(MERMAID, 'utf8').digest('hex'), svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>drawn-in-the-browser</text></svg>' }];
    await withRawRoutes(service, async (post) => {
      const answered = await post('/api/decisions/DR-0001/export', { theme: 'dark', uiLang: 'ko', diagrams });
      assert.equal(answered.status, 200, answered.text.slice(0, 300));
      assert.equal(answered.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(answered.headers['cache-control'], 'no-store');
      const disposition = String(answered.headers['content-disposition']);
      const fileName = decisionExportFileName('DR-0001', '로그인 유지');
      assert.match(disposition, /^attachment;/);
      assert.ok(disposition.includes("filename*=UTF-8''" + encodeURIComponent(fileName)), disposition);
      assert.doesNotMatch(disposition, /[^\x20-\x7e]/, 'the header is ASCII; the name travels as RFC 5987 filename*');
      assert.deepEqual([answered.headers['x-decision-diagrams-drawn'], answered.headers['x-decision-diagrams-as-source']], ['1', '1']);
      const built = service.exportHtml('DR-0001', { theme: 'dark', lang: 'ko', diagrams });
      assert.ok(built.ok);
      assert.equal(answered.text, built.file.html, 'the document of the one builder, at the request time');
      assert.ok(answered.text.startsWith('<!doctype html>') && answered.text.includes('drawn-in-the-browser'));
      assert.equal((await post('/api/decisions/DR-0001/export')).status, 200, 'theme, uiLang and diagrams are optional');
      const invalid = await post('/api/decisions/DR-0001/export', { theme: 'sepia' });
      assert.deepEqual([invalid.status, JSON.parse(invalid.text).error.code], [400, 'DECISION_INVALID']);
      assert.equal((await post('/api/decisions/DR-0404/export')).status, 404);
    });
    assert.equal(JSON.stringify(storedState(service, 'DR-0001')), before, 'nothing is stored');
  });
});

test('IR-DEC-006 AC-3 AC-9: POST export answers the file for a pending, decided, cancelled, dismissed and superseded request, 413 above 5 MiB and DECISION_DOCUMENT_UNAVAILABLE only for a lost body', async () => {
  await withFeature(async (service, cwd) => {
    for (const title of ['Pending', 'Decided', 'Cancelled', 'Dismissed', 'Superseded', 'Lost']) assert.equal(service.register({ body: body.replace('Login persistence', title), requester }).ok, true, title);
    assert.equal(service.submit('DR-0002', { ...draft, requestVersion: 1 }).ok, true);
    assert.equal(service.cancel('DR-0003').ok, true);
    assert.equal(service.dismiss('DR-0004').ok, true);
    assert.equal(service.register({ body: body.replace('Login persistence', 'Replacing'), requester, replacesId: 'DR-0005' }).ok, true);
    await loseBody(cwd, 'DR-0006');
    const big = Array.from({ length: 6 }, (_, index) => 'graph TD; A-->B' + index);
    assert.equal(service.register({ body: JSON.stringify({ ...JSON.parse(body), title: 'Big', background: big.map((source) => '```mermaid\n' + source + '\n```').join('\n\n') }), requester }).ok, true);
    await withRawRoutes(service, async (post) => {
      for (const [id, status] of [['DR-0001', 'pending'], ['DR-0002', 'decided'], ['DR-0003', 'cancelled'], ['DR-0004', 'dismissed'], ['DR-0005', 'superseded']] as const) {
        assert.equal(storedState(service, id).status, status);
        const answered = await post('/api/decisions/' + id + '/export', { theme: 'light' });
        assert.equal(answered.status, 200, status + ': ' + answered.text.slice(0, 200));
        assert.ok(answered.text.startsWith('<!doctype html>'), status);
      }
      const lost = await post('/api/decisions/DR-0006/export');
      assert.deepEqual([lost.status, JSON.parse(lost.text).error.code], [500, 'DECISION_DOCUMENT_UNAVAILABLE']);
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>' + 'x'.repeat(999_000) + '</text></svg>';
      const tooLarge = await post('/api/decisions/DR-0008/export', { diagrams: big.map((source) => ({ sourceHash: createHash('sha256').update(source, 'utf8').digest('hex'), svg })) });
      assert.deepEqual([tooLarge.status, JSON.parse(tooLarge.text).error.code], [413, 'DECISION_EXPORT_TOO_LARGE']);
      assert.equal(tooLarge.headers['content-disposition'], undefined, 'no file is answered');
    });
  });
});

test('IR-DEC-006 AC-4 AC-5 AC-6 AC-7 FR-DEC-007 AC-9: the import routes stage as the user, fill the draft and discard, and none of them decides', async () => {
  await withFeature(async (service) => {
    const made = service.register({ body: exportBody, requester });
    assert.ok(made.ok);
    const { id, docHash } = made.decision;
    await withRoutes(service, async (call) => {
      const staged = await call('POST', '/api/decisions/' + id + '/import', { result: importText(id, docHash) });
      assert.equal(staged.status, 200, JSON.stringify(staged.json));
      assert.deepEqual(Object.keys(staged.json).sort(), ['checks', 'decidedAt', 'decidedBy', 'previewText', 'staged']);
      assert.deepEqual([staged.json.staged, staged.json.decidedBy, staged.json.decidedAt], [true, 'Kim Lee', '2026-12-05T01:02:03.000Z']);
      assert.ok(Array.isArray(staged.json.checks) && staged.json.checks.every((entry: { ok: boolean }) => entry.ok === true));
      assert.match(staged.json.previewText, /^\[BuilderGate decision request DR-0001 answer\]/);
      assert.equal(staged.json.previewText.includes('Summary for people'), false, 'the preview is server text, not the summary of the file');
      assert.deepEqual([storedState(service, id).stagedImport?.stagedBy, storedState(service, id).draft.length], ['user', 0]);

      const filled = await call('POST', '/api/decisions/' + id + '/import/fill');
      assert.equal(filled.status, 200, JSON.stringify(filled.json));
      assert.deepEqual([filled.json.decision.status, filled.json.decision.revision, filled.json.decision.draft.length, filled.json.decision.stagedImport.filled], ['pending', 0, 1, true]);

      const discarded = await call('DELETE', '/api/decisions/' + id + '/import');
      assert.equal(discarded.status, 200, JSON.stringify(discarded.json));
      assert.equal(discarded.json.decision.stagedImport, null);
      const state = storedState(service, id);
      assert.deepEqual([state.status, state.revision, state.decidedAt, state.deliveryState, state.answers.length], ['pending', 0, null, 'none', 0], 'still pending: no import route decides');

      const unreadable = await call('POST', '/api/decisions/' + id + '/import', { result: 'no machine line' });
      assert.deepEqual([unreadable.status, unreadable.json.error.code], [400, 'DECISION_RESULT_UNREADABLE']);
      const missing = await call('POST', '/api/decisions/' + id + '/import', {});
      assert.deepEqual([missing.status, missing.json.error.code], [400, 'DECISION_RESULT_UNREADABLE']);
      const other = await call('POST', '/api/decisions/' + id + '/import', { result: importText('DR-0777', docHash) });
      assert.deepEqual([other.status, other.json.error.code], [409, 'DECISION_RESULT_OTHER_REQUEST']);
      const stale = await call('POST', '/api/decisions/' + id + '/import', { result: importText(id, 'c'.repeat(64)) });
      assert.deepEqual([stale.status, stale.json.error.code], [409, 'DECISION_RESULT_STALE']);
      const tooLarge = await call('POST', '/api/decisions/' + id + '/import', { result: 'x'.repeat(70_000) + importText(id, docHash) });
      assert.deepEqual([tooLarge.status, tooLarge.json.error.code], [413, 'DECISION_RESULT_TOO_LARGE']);
      const nothingStaged = await call('POST', '/api/decisions/' + id + '/import/fill');
      assert.deepEqual([nothingStaged.status, nothingStaged.json.error.code], [409, 'DECISION_STATE_CONFLICT']);

      assert.equal(service.dismiss(id).ok, true);
      for (const [method, route, data] of [['POST', '/import', { result: importText(id, docHash) }], ['POST', '/import/fill', undefined], ['DELETE', '/import', undefined]] as const) {
        const refused = await call(method, '/api/decisions/' + id + route, data);
        assert.deepEqual([refused.status, refused.json.error.code, refused.json.decision.status], [409, 'DECISION_STATE_CONFLICT', 'dismissed'], method + ' ' + route);
      }
    });
  });
});

// @req SEC-DEC-004 AC-1 AC-2 AC-3 AC-4
// @req FR-DEC-003 AC-23
/** The two routers as index.ts mounts them: the issuing route behind the JWT, the frame route without it, the app headers on both. */
async function withFrameRoutes(service: DecisionService, run: (fixture: { request: (method: string, p: string, token?: string) => Promise<{ status: number; headers: Record<string, unknown>; body: string }> }, tokens: DecisionFrameTokens, clock: { now: number }) => Promise<void>): Promise<void> {
  const authService = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'decision-frame-auth-jwt-secret' }, new CryptoService('decision-frame-auth-test'));
  const clock = { now: 5_000_000 };
  const tokens = new DecisionFrameTokens({ now: () => clock.now });
  const app = express();
  app.use(createSecurityHeadersMiddleware());
  app.use(express.json());
  app.use('/api/decisions', createAuthMiddleware(() => authService), createDecisionRoutes(() => service, tokens));
  app.use('/api/decision-frames', createDecisionFrameRoutes(() => service, tokens));
  await withLocalHttpServer(app, async (fixture) => {
    await run({
      request: async (method, p, bearer) => {
        const response = await fixture.request({ method, path: p, headers: bearer === undefined ? {} : { authorization: 'Bearer ' + bearer } });
        return { status: response.statusCode, headers: response.headers as Record<string, unknown>, body: response.body };
      },
    }, tokens, clock);
  });
}
const scriptSrcOf = (policy: unknown) => String(policy ?? '').split(';').map((part) => part.trim()).find((part) => part.startsWith('script-src ')) ?? '';

test('SEC-DEC-004 AC-1: frame tokens are issued only to a JWT request, name the request, and the window REST answers carry no frame documents', async () => {
  await withFeature(async (service) => {
    const html = '<p onclick="go()">Hi</p>';
    assert.equal(service.register({ body, requester }).ok, true);
    assert.equal(service.register({ body: JSON.stringify({ ...JSON.parse(body), backgroundHtml: html }), requester }).ok, true);
    assert.equal(service.register({ body: JSON.stringify({ ...JSON.parse(body), backgroundHtml: '<p>plain</p>' }), requester }).ok, true);
    const authService = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'decision-frame-auth-jwt-secret' }, new CryptoService('decision-frame-auth-test'));
    const tokens = new DecisionFrameTokens();
    const app = express();
    app.use(express.json());
    app.use('/api/decisions', createAuthMiddleware(() => authService), createDecisionRoutes(() => service, tokens));
    const { token: jwt } = authService.issueToken();
    await withLocalHttpServer(app, async (fixture) => {
      const call = async (method: string, p: string, bearer?: string, data?: unknown) => {
        const headers: Record<string, string> = bearer === undefined ? {} : { authorization: 'Bearer ' + bearer };
        if (data !== undefined) headers['content-type'] = 'application/json';
        const response = await fixture.request({ method, path: p, headers, body: data === undefined ? undefined : JSON.stringify(data) });
        return { status: response.statusCode, json: response.body ? JSON.parse(response.body) : null };
      };
      assert.equal((await call('POST', '/api/decisions/DR-0002/background-frame')).status, 401, 'no JWT, no token');
      const none = await call('POST', '/api/decisions/DR-0001/background-frame', jwt);
      assert.deepEqual([none.status, none.json.frame], [200, null], 'a request without backgroundHtml has no frame');
      const scripted = await call('POST', '/api/decisions/DR-0002/background-frame', jwt);
      assert.equal(scripted.status, 200);
      assert.equal(scripted.json.frame.scripted, true);
      assert.deepEqual(tokens.use(scripted.json.frame.blocked, 'DR-0002'), { requestId: 'DR-0002', scripts: false });
      assert.deepEqual(tokens.use(scripted.json.frame.allowed, 'DR-0002'), { requestId: 'DR-0002', scripts: true });
      const plain = await call('POST', '/api/decisions/DR-0003/background-frame', jwt);
      assert.deepEqual([plain.json.frame.scripted, plain.json.frame.allowed], [false, null], 'nothing to allow');
      assert.equal((await call('POST', '/api/decisions/DR-0099/background-frame', jwt)).status, 404);
      const got = await call('GET', '/api/decisions/DR-0002', jwt);
      assert.equal('backgroundFrame' in got.json.decision, false, 'no documents in the REST answer');
      assert.equal(got.json.decision.request.backgroundHtml, html, 'the stored HTML as it is');
      const saved = await call('PUT', '/api/decisions/DR-0002/draft', jwt, draft);
      assert.equal(saved.status, 200);
      assert.equal('backgroundFrame' in saved.json.decision, false, 'nor in the draft save answer');
    });
  });
});

test('SEC-DEC-004 AC-1 AC-3 AC-4: the frame route serves the shared document with its own CSP header, frame-ancestors self and same-origin framing', async () => {
  await withFeature(async (service) => {
    const html = '<p onclick="go()">Hi</p><script>x()</script>';
    assert.equal(service.register({ body: JSON.stringify({ ...JSON.parse(body), backgroundHtml: html }), requester }).ok, true);
    await withFrameRoutes(service, async (fixture, tokens) => {
      const blocked = tokens.issue({ requestId: 'DR-0001', scripts: false });
      const allowed = tokens.issue({ requestId: 'DR-0001', scripts: true });
      const shown = await fixture.request('GET', '/api/decision-frames/DR-0001/' + blocked);
      assert.equal(shown.status, 200);
      assert.match(String(shown.headers['content-type']), /^text\/html/);
      assert.equal(shown.body, buildDecisionHtmlDocument(html, { scripts: false }), 'the one shared builder');
      assert.equal(shown.headers['content-security-policy'], decisionHtmlFramePolicy(false) + "; frame-ancestors 'self'; sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox",
        'opened outside its frame (a popup of its own address), the document still runs in an opaque origin');
      assert.equal(scriptSrcOf(shown.headers['content-security-policy']), 'script-src ' + DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE, 'only the height script');
      assert.equal(shown.headers['x-frame-options'], 'SAMEORIGIN', 'the app DENY is eased for this answer only');
      assert.equal(shown.headers['cache-control'], 'no-store');
      const open = await fixture.request('GET', '/api/decision-frames/DR-0001/' + allowed);
      assert.equal(open.body, buildDecisionHtmlDocument(html, { scripts: true }));
      assert.equal(scriptSrcOf(open.headers['content-security-policy']), "script-src 'unsafe-inline'", 'no hash or nonce beside it');
      assert.match(String(open.headers['content-security-policy']), /default-src 'none'/);
      assert.match(String(open.headers['content-security-policy']), /frame-ancestors 'self'/);
      assert.match(String(open.headers['content-security-policy']), /; sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox$/, 'never allow-same-origin');
    });
  });
});

test('SEC-DEC-004 AC-1: the frame route refuses an unknown, expired or other-request token, and needs no JWT for a good one', async () => {
  await withFeature(async (service) => {
    for (const n of [1, 2]) assert.equal(service.register({ body: JSON.stringify({ ...JSON.parse(body), backgroundHtml: '<p>' + n + '</p>' }), requester }).ok, true);
    await withFrameRoutes(service, async (fixture, tokens, clock) => {
      const token = tokens.issue({ requestId: 'DR-0002', scripts: false });
      assert.equal((await fixture.request('GET', '/api/decision-frames/DR-0001/' + token)).status, 404, 'another request');
      assert.equal((await fixture.request('GET', '/api/decision-frames/DR-0002/unknown-token')).status, 404);
      assert.equal((await fixture.request('GET', '/api/decision-frames/DR-0002/' + token)).status, 200, 'no Authorization header needed');
      clock.now += DECISION_FRAME_TOKEN_TTL_MS;
      const expired = await fixture.request('GET', '/api/decision-frames/DR-0002/' + token);
      assert.equal(expired.status, 404, 'expired');
      assert.equal(expired.headers['x-frame-options'], 'DENY', 'a refusal keeps the app framing rule');
    });
  });
});

test('SEC-DEC-004 AC-1: index.ts mounts the frame route without the JWT, sharing one token store with the issuing route', () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  assert.match(source, /const decisionFrames = new DecisionFrameTokens\(\);/);
  assert.match(source, /app\.use\('\/api\/decisions', authMiddleware, createDecisionRoutes\([^\n]*, decisionFrames\)\);/);
  assert.match(source, /app\.use\('\/api\/decision-frames', createDecisionFrameRoutes\([^\n]*, decisionFrames\)\);/);
});

test('IR-DEC-008 AC-1 AC-2 AC-3 AC-6 AC-7 the batch routes: the plan, a start that answers at once with its exclusions, its progress, stop, and an unknown batch', { timeout: 20_000 }, async () => {
  await withFeature(async (service) => {
    assert.equal(service.register({ body, requester }).ok, true);
    await withRoutes(service, async (call) => {
      assert.equal((await call('POST', '/api/decisions/DR-0001/submit', { ...draft, requestVersion: 1 })).status, 200);
      // With no terminal connected nothing is attempted, so the waiting delivery is typing soon and the batch excludes it.
      const listed = await call('GET', '/api/decisions?status=all');
      assert.equal(listed.json.decisions[0].batchExclusion, 'TYPING_SOON');
      assert.equal(listed.json.decisions[0].batchAction, null);
      const plan = await call('GET', '/api/decisions/delivery/batch/plan');
      assert.equal(plan.status, 200, JSON.stringify(plan.json));
      assert.deepEqual(plan.json.plan.map((item: { id: string; exclusion: string; targetSessionKey: string }) => [item.id, item.exclusion, item.targetSessionKey]), [['DR-0001', 'TYPING_SOON', 'A']]);
      assert.ok(typeof plan.json.plan[0].firstLine === 'string' && plan.json.plan[0].firstLine !== '');
      assert.deepEqual(plan.json.running, [], 'IR-DEC-008 AC-2: the plan lists the running batches, none here');
      const startedBatch = await call('POST', '/api/decisions/delivery/batch', { ids: ['DR-0001'], modes: { A: 'after-previous' } });
      assert.equal(startedBatch.status, 200, JSON.stringify(startedBatch.json));
      assert.deepEqual(startedBatch.json.batch.items, []);
      assert.deepEqual(startedBatch.json.batch.excluded, [{ id: 'DR-0001', exclusion: 'TYPING_SOON' }]);
      const batchId = startedBatch.json.batch.id as string;
      const progress = await call('GET', '/api/decisions/delivery/batch/' + encodeURIComponent(batchId));
      assert.equal(progress.status, 200);
      assert.equal(progress.json.batch.done, true);
      const stopped = await call('POST', '/api/decisions/delivery/batch/' + encodeURIComponent(batchId) + '/stop');
      assert.equal(stopped.status, 200);
      assert.equal(stopped.json.batch.stopped, true);
      const invalid = await call('POST', '/api/decisions/delivery/batch', { ids: 'DR-0001' });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.json.error.code, 'DECISION_INVALID');
      const missing = await call('GET', '/api/decisions/delivery/batch/nope');
      assert.equal(missing.status, 404);
      assert.equal(missing.json.error.code, 'DECISION_BATCH_NOT_FOUND');
      assert.equal((await call('POST', '/api/decisions/delivery/batch/nope/stop')).status, 404);
    });
  });
  assert.equal(DECISION_FAILURE_STATUS.DECISION_BATCH_NOT_FOUND, 404);
  assert.ok(DECISION_ROUTE_ERROR_CODES.includes('DECISION_BATCH_NOT_FOUND'));
});
