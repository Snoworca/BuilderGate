// FR-DEC-001 AC-1: the REST routes are thin callers of DecisionService. Served over withLocalHttpServer's
// pipe/socket, so no TCP port is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createDecisionRoutes, DECISION_FAILURE_STATUS, DECISION_ROUTE_ERROR_CODES } from './decisionRoutes.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';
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

test('IR-DEC-001 AC-1 behind the real authMiddleware the five decision routes answer 401 without a valid token and are served with one', async () => {
  await withFeature(async (service) => {
    service.register({ body, requester });
    service.register({ body: body.replace('Login', 'Logout'), requester });
    const authService = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'decision-routes-auth-jwt-secret' }, new CryptoService('decision-routes-auth-test'));
    const app = express();
    app.use(express.json());
    app.use('/api/decisions', createAuthMiddleware(() => authService), createDecisionRoutes(() => service));
    const { token } = authService.issueToken();
    const routes: Array<[string, string, unknown]> = [
      ['GET', '/api/decisions', undefined],
      ['GET', '/api/decisions/DR-0001', undefined],
      ['PUT', '/api/decisions/DR-0001/draft', draft],
      ['POST', '/api/decisions/DR-0001/submit', {}],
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
    assert.equal(service.submit('DR-0001', draft).ok, true);
    await service.deliveriesSettled();
    await markDelivered(cwd, 'DR-0001');
    const authService = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'decision-routes-auth-jwt-secret' }, new CryptoService('decision-routes-auth-test'));
    const app = express();
    app.use(express.json());
    app.use('/api/decisions', createAuthMiddleware(() => authService), createDecisionRoutes(() => service));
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
    assert.equal(service.submit('DR-0001', correction).ok, true);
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
      answered.add((await call('POST', '/api/decisions/DR-0002/submit', {})).json.error.code);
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
        ['/api/decisions/DR-0001/submit', { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'], note: 'n'.repeat(2001) }] }, 'DECISION_NOTE_TOO_LONG'],
        ['/api/decisions/DR-0001/draft', { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie', 'local'] }] }, 'DECISION_ANSWER_INVALID'],
        ['/api/decisions/DR-0001/submit', { answers: [{ itemNo: 2, selectedOptionKeys: ['cookie'] }] }, 'DECISION_ANSWER_INVALID'],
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
          const refused = await call(method, p, answers(over));
          assert.equal(refused.status, 400, p + ' ' + JSON.stringify(refused.json));
          assert.equal(refused.json.error.code, 'DECISION_TEXT_TOO_LONG', p);
          assert.equal(JSON.stringify(storedState(service, 'DR-0001')), pending, p + ' stores nothing');
        }
      }
      const kept = await call('PUT', '/api/decisions/DR-0001/draft', answers(astral.repeat(5)));
      assert.equal(kept.status, 200, 'five astral characters fit maxLength 5: ' + JSON.stringify(kept.json).slice(0, 300));
      assert.equal((await call('POST', '/api/decisions/DR-0001/submit', answers('abcde'))).status, 200);
      await markDelivered(cwd, 'DR-0001');
      const decided = JSON.stringify(storedState(service, 'DR-0001'));
      for (const p of ['/api/decisions/DR-0001/correction-preview', '/api/decisions/DR-0001/submit']) {
        const refused = await call('POST', p, { expectedRevision: 1, uiLang: 'en', ...answers(astral.repeat(6)) });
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
