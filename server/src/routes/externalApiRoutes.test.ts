// SEC-MCP-005, IR-MCP-007, IR-MCP-008, OBS-MCP-002: the external API and its token routes over HTTP.
// Served over withLocalHttpServer's pipe/socket, no TCP port.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';
import { createExternalApiCallRecord } from '../services/externalApi/externalApiCallRecord.js';
import { openExternalApiTokenStore } from '../services/externalApi/externalApiTokenStore.js';
import { createExternalSessionApi, type ExternalSession } from '../services/externalApi/externalSessionApi.js';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createExternalApiRoutes } from './externalApiRoutes.js';
import { createExternalApiTokenRoutes } from './externalApiTokenRoutes.js';

type Rec = Record<string, any>;
interface Answer { status: number; headers: Rec; json: Rec }
interface Fixture {
  /** A call of the external API with this Authorization value. */
  external(method: string, path: string, auth?: string, body?: unknown): Promise<Answer>;
  /** A call of the token management routes, as the signed-in user unless auth is given. */
  manage(method: string, path: string, body?: unknown, auth?: string): Promise<Answer>;
  issue(body?: Rec): Promise<{ token: string; id: string }>;
  jwt: string;
  file: string;
  delivered: Rec[];
  clock: { now: number };
}

const EXTERNAL = '/api/external/v1';
const MANAGE = '/api/mcp-control/external-api';
const DAY = 86_400_000;
const lead: ExternalSession = {
  sessionKey: 'k-lead', sessionId: 's-lead', name: 'Boss', workspaceId: 'w1', workspaceName: 'Main', live: true, agentStatus: 'ready', lastActivityAt: null,
};

async function withApi(run: (fixture: Fixture) => Promise<void>, stored?: string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bg-ext-api-'));
  const file = path.join(dir, 'tokens.json');
  if (stored !== undefined) await writeFile(file, stored);
  const clock = { now: Date.parse('2026-12-22T00:00:00.000Z') };
  const now = () => clock.now;
  const delivered: Rec[] = [];
  const store = await openExternalApiTokenStore({ file, now });
  const calls = createExternalApiCallRecord();
  const api = createExternalSessionApi({
    sessions: () => [lead],
    roles: () => ({ leadSessionKey: () => 'k-lead', roleOf: () => 'lead' }),
    board: () => undefined,
    readText: () => 'secret screen',
    bracketedPaste: () => false,
    deliver: async (delivery) => {
      if (String(delivery.prompt).includes('explode')) throw new Error('boom ' + String(delivery.prompt));
      delivered.push(delivery);
      return { ok: true, status: 'delivered' };
    },
  });
  const authService = new AuthService({ password: 'unused-password', durationMs: 60_000, jwtSecret: 'external-api-routes-jwt-secret' }, new CryptoService('external-api-routes-test'));
  const external = createExternalApiRoutes({ store: () => store, api, calls, now });
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  // What a dual-stack listener reports for an IPv4 caller.
  app.use((req, _res, next) => { Object.defineProperty(req, 'ip', { value: '::ffff:127.0.0.1' }); next(); });
  // As in index.ts: the error handler of the body parser is registered before the routes.
  app.use(EXTERNAL, external.onError);
  app.use(EXTERNAL, external.router);
  app.use(MANAGE, createAuthMiddleware(authService), createExternalApiTokenRoutes({ store: () => store, calls, workspaces: () => [{ id: 'w1', name: 'Main' }] }));
  const jwt = authService.issueToken().token;
  try {
    await withLocalHttpServer(app, async (server) => {
      const send = async (method: string, url: string, auth: string | undefined, body: unknown): Promise<Answer> => {
        const response = await server.request({
          method,
          path: url,
          headers: { ...(auth && { authorization: auth }), ...(body !== undefined && { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        });
        return { status: response.statusCode, headers: response.headers, json: response.body ? JSON.parse(response.body) : {} };
      };
      const manage: Fixture['manage'] = (method, url, body, auth = 'Bearer ' + jwt) => send(method, MANAGE + url, auth, body);
      await run({
        external: (method, url, auth, body) => send(method, EXTERNAL + url, auth, body),
        manage,
        issue: async (body = { name: 'ci' }) => {
          const answer = await manage('POST', '/tokens', body);
          assert.equal(answer.status, 201);
          return { token: answer.json.token, id: answer.json.details.id };
        },
        jwt, file, delivered, clock,
      });
    });
  } finally {
    // The last use is saved in the background; wait for it before its folder goes.
    await store.touch('flush');
    await rm(dir, { recursive: true, force: true });
  }
}

test('SEC-MCP-005 AC-1 AC-2: the token is in the issue answer only, and no answer may be cached', async () => {
  await withApi(async ({ manage, issue, external, file }) => {
    const { token } = await issue();
    await external('POST', '/sessions/input', 'Bearer ' + token, { prompt: 'use ' + token });
    const listed = await manage('GET', '/tokens');
    assert.equal(listed.headers['cache-control'], 'no-store');
    assert.equal(listed.json.tokens[0].last4, token.slice(-4));
    assert.deepEqual(listed.json.workspaces, [{ id: 'w1', name: 'Main' }]);
    for (const text of [JSON.stringify(listed.json), JSON.stringify((await manage('GET', '/calls')).json), await readFile(file, 'utf8')]) {
      assert.equal(text.includes(token.slice(4, 24)), false);
    }
  });
});

test('SEC-MCP-005 AC-3: a rotated token answers at once and the old one is refused', async () => {
  await withApi(async ({ manage, issue, external }) => {
    const first = await issue();
    const rotated = await manage('POST', '/tokens/' + first.id + '/rotate');
    assert.equal(rotated.status, 200);
    assert.equal((await external('GET', '/sessions', 'Bearer ' + first.token)).json.error.code, 'TOKEN_INVALID');
    assert.equal((await external('GET', '/sessions', 'Bearer ' + rotated.json.token)).status, 200);
    assert.equal((await manage('POST', '/tokens/nope/rotate')).status, 404);
  });
});

test('SEC-MCP-005 AC-4: missing, wrong, expired and revoked tokens are 401 with their own code and touch no session', async () => {
  await withApi(async ({ manage, issue, external, delivered, clock }) => {
    const expiring = await issue({ name: 'a', expiresInDays: 7 });
    const revoked = await issue({ name: 'b' });
    assert.equal((await manage('POST', '/tokens/' + revoked.id + '/revoke')).json.details.revokedAt !== null, true);
    clock.now += 8 * DAY;
    const cases: Array<[string | undefined, string]> = [
      [undefined, 'TOKEN_INVALID'], ['Bearer bgx_nope', 'TOKEN_INVALID'], ['Bearer', 'TOKEN_INVALID'],
      ['Bearer ' + expiring.token, 'TOKEN_EXPIRED'], ['Bearer ' + revoked.token, 'TOKEN_REVOKED'],
    ];
    for (const [auth, code] of cases) {
      const answer = await external('POST', '/sessions/input', auth, { prompt: 'hi' });
      assert.equal(answer.status, 401);
      assert.equal(answer.json.error.code, code);
    }
    assert.equal(delivered.length, 0);
    assert.equal((await manage('POST', '/tokens/' + revoked.id + '/rotate')).status, 409);
  });
});

test('SEC-MCP-005 AC-5: a browser login, another key, or a token in the query string only is TOKEN_INVALID', async () => {
  await withApi(async ({ external, issue, jwt, delivered }) => {
    const { token } = await issue();
    const calls = [
      external('POST', '/sessions/input', 'Bearer ' + jwt, { prompt: 'hi' }),
      external('POST', '/sessions/input', 'Bearer bgmcp_something', { prompt: 'hi' }),
      external('POST', '/sessions/input?token=' + token, undefined, { prompt: 'hi' }),
      external('POST', '/sessions/input?access_token=' + token, 'Basic ' + token, { prompt: 'hi' }),
    ];
    for (const answer of await Promise.all(calls)) {
      assert.equal(answer.status, 401);
      assert.equal(answer.json.error.code, 'TOKEN_INVALID');
    }
    assert.equal(delivered.length, 0);
  });
});

test('SEC-MCP-005 AC-6: the management routes refuse an external token and an unsigned caller', async () => {
  await withApi(async ({ manage, issue }) => {
    const { token, id } = await issue({ name: 'ci', scopes: ['session:input', 'session:read', 'session:control'] });
    for (const auth of ['Bearer ' + token, '']) {
      for (const [method, url] of [['GET', '/tokens'], ['POST', '/tokens'], ['POST', '/tokens/' + id + '/rotate'], ['POST', '/tokens/' + id + '/revoke'], ['GET', '/calls']]) {
        assert.equal((await manage(method, url, method === 'POST' ? { name: 'x' } : undefined, auth)).status, 401, method + url);
      }
    }
    assert.equal((await manage('GET', '/tokens')).json.tokens.length, 1);
  });
});

test('SEC-MCP-005 AC-6: index.ts serves the management routes behind the web login', async () => {
  const source = await readFile(new URL('../index.ts', import.meta.url), 'utf8');
  assert.equal(source.includes("app.use('/api/mcp-control/external-api', authMiddleware, createExternalApiTokenRoutes("), true);
  const bodyErrors = source.indexOf("app.use('/api/external/v1', ((err");
  assert.equal(bodyErrors > 0 && bodyErrors < source.indexOf("console.error('[Error]', err.message)"), true);
});

test('SEC-MCP-005 AC-7: a token over its own minute limit gets 429 with Retry-After; another token does not', async () => {
  await withApi(async ({ external, issue, clock }) => {
    const slow = await issue({ name: 'slow', ratePerMinute: 1 });
    const other = await issue({ name: 'other' });
    assert.equal((await external('GET', '/sessions', 'Bearer ' + slow.token)).status, 200);
    const refused = await external('GET', '/sessions', 'Bearer ' + slow.token);
    assert.equal(refused.status, 429);
    assert.equal(refused.json.error.code, 'RATE_LIMITED');
    assert.equal(refused.headers['retry-after'], '60');
    assert.equal((await external('GET', '/sessions', 'Bearer ' + other.token)).status, 200);
    clock.now += 60_000;
    assert.equal((await external('GET', '/sessions', 'Bearer ' + slow.token)).status, 200);
  });
});

test('SEC-MCP-005 AC-8: with a broken token file both the API and the issue answer 503 and the file stays', async () => {
  await withApi(async ({ external, manage, file }) => {
    for (const answer of [
      await external('GET', '/sessions', 'Bearer bgx_any'),
      await manage('GET', '/tokens'),
      await manage('POST', '/tokens', { name: 'ci' }),
    ]) {
      assert.equal(answer.status, 503);
      assert.equal(answer.json.error.code, 'EXTERNAL_API_UNAVAILABLE');
    }
    assert.equal(await readFile(file, 'utf8'), '{ broken');
  }, '{ broken');
});

test('IR-MCP-007 AC-1 AC-3: input over HTTP answers 202; malformed and oversized bodies keep the API error shape', async () => {
  await withApi(async ({ external, issue, delivered }) => {
    const auth = 'Bearer ' + (await issue()).token;
    const sent = await external('POST', '/sessions/input', auth, { prompt: 'hi' });
    assert.equal(sent.status, 202);
    assert.equal(sent.json.routedTo, 'lead');
    assert.equal(delivered.length, 1);
    const malformed = await external('POST', '/sessions/input', auth, '{"prompt": "a');
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json.error.code, 'VALIDATION_ERROR');
    const huge = await external('POST', '/sessions/input', auth, { prompt: 'x'.repeat(2_000_000) });
    assert.equal(huge.status, 413);
    assert.equal(huge.json.error.code, 'PROMPT_TOO_LARGE');
    const unsigned = await external('POST', '/sessions/input', undefined, '{"prompt": "a');
    assert.equal(unsigned.status, 401);
    assert.equal(delivered.length, 1);
  });
});

test('IR-MCP-008 AC-1 AC-3 AC-4: the read and control paths answer, with a session name in the URL', async () => {
  await withApi(async ({ external, issue, delivered }) => {
    const auth = 'Bearer ' + (await issue({ name: 'ops', scopes: ['session:read', 'session:control'] })).token;
    assert.equal((await external('GET', '/sessions', auth)).json.sessions[0].name, 'Boss');
    assert.equal((await external('GET', '/sessions/boss', auth)).json.session.sessionKey, 'k-lead');
    assert.equal((await external('GET', '/sessions/Boss/output?lines=5', auth)).json.text, 'secret screen');
    assert.equal((await external('GET', '/sessions/Boss/output?lines=0', auth)).status, 400);
    assert.equal((await external('POST', '/sessions/Boss/control', auth, { action: 'interrupt' })).status, 200);
    assert.equal(delivered[0].keys[0].name, 'ctrl+c');
  });
});

test('IR-MCP-008 AC-5: there is no call to create or close a session', async () => {
  await withApi(async ({ external, issue, delivered }) => {
    const auth = 'Bearer ' + (await issue({ name: 'ops', scopes: ['session:input', 'session:read', 'session:control'] })).token;
    for (const [method, url] of [['POST', '/sessions'], ['DELETE', '/sessions/Boss'], ['POST', '/sessions/Boss/close'], ['PUT', '/sessions/Boss'], ['GET', '/']]) {
      const answer = await external(method, url, auth, method.startsWith('P') ? {} : undefined);
      assert.equal(answer.status, 404, method + url);
      assert.equal(answer.json.error.code, 'NOT_FOUND');
      assert.equal((await external(method, url)).status, 401);
    }
    assert.equal(delivered.length, 0);
  });
});

test('OBS-MCP-002 AC-1 AC-3: every call of a known token is recorded, newest first; an unknown token leaves nothing', async () => {
  await withApi(async ({ external, manage, issue }) => {
    const { token, id } = await issue({ name: 'ci', scopes: ['session:input'], ratePerMinute: 4 });
    const auth = 'Bearer ' + token;
    const sent = await external('POST', '/sessions/input', auth, { prompt: 'hi' });
    await external('GET', '/sessions', auth);
    await external('POST', '/sessions/input', auth, '{"prompt": "a');
    await external('POST', '/sessions/input', auth, { prompt: 'explode' });
    await external('GET', '/sessions/Boss', auth);
    await manage('POST', '/tokens/' + id + '/revoke');
    await external('GET', '/sessions/Boss/output', auth);
    await external('GET', '/sessions', 'Bearer bgx_unknown');
    const { calls } = (await manage('GET', '/calls')).json;
    assert.deepEqual(calls.map((call: Rec) => call.kind + ' ' + call.code), [
      'output TOKEN_REVOKED', 'status RATE_LIMITED', 'input INTERNAL_ERROR', 'input VALIDATION_ERROR', 'list SCOPE_DENIED', 'input OK',
    ]);
    const first = calls[5];
    assert.equal(first.tokenId, id);
    assert.equal(first.tokenName, 'ci');
    assert.equal(first.at, '2026-12-22T00:00:00.000Z');
    assert.equal(first.status, 202);
    assert.deepEqual(first.session, { sessionKey: 'k-lead', name: 'Boss' });
    assert.equal(first.byLead, true);
    assert.equal(first.assignmentId, sent.json.assignmentId);
    assert.equal(typeof first.sourceIp, 'string');
  });
});

test('SEC-MCP-005 AC-2: an unexpected failure answers 500 without its message and logs no prompt', async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    await withApi(async ({ external, issue }) => {
      const { token } = await issue();
      const answer = await external('POST', '/sessions/input', 'Bearer ' + token, { prompt: 'explode ' + token });
      assert.equal(answer.status, 500);
      assert.equal(answer.json.error.code, 'INTERNAL_ERROR');
      assert.equal(JSON.stringify(answer.json).includes('boom'), false);
      assert.equal(logged.join('\n').includes(token.slice(4, 20)), false);
    });
  } finally {
    console.error = original;
  }
});

test('IR-MCP-007 AC-8: a URL that cannot be decoded answers 400 in the API error shape, and still needs a token', async () => {
  await withApi(async ({ external, issue, manage }) => {
    const auth = 'Bearer ' + (await issue()).token;
    for (const [method, url] of [['GET', '/sessions/%ZZ'], ['GET', '/sessions/%ZZ/output'], ['POST', '/sessions/%ZZ/control']]) {
      const answer = await external(method, url, auth, method === 'POST' ? { action: 'enter' } : undefined);
      assert.equal(`${answer.status} ${answer.json.error.code} ${answer.json.error.message}`, '400 VALIDATION_ERROR The URL cannot be decoded', url);
      assert.equal((await external(method, url)).status, 401);
    }
    const [row] = (await manage('GET', '/calls')).json.calls;
    assert.equal(`${row.kind} ${row.code} ${row.count}`, 'control VALIDATION_ERROR 3');
  });
});

test('OBS-MCP-002 AC-1: an IPv4 caller is recorded by its IPv4 address', async () => {
  await withApi(async ({ external, issue, manage }) => {
    const auth = 'Bearer ' + (await issue()).token;
    await external('GET', '/sessions', auth);
    assert.equal((await manage('GET', '/calls')).json.calls[0].sourceIp, '127.0.0.1');
  });
});
