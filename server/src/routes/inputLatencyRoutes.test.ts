// OBS-BGSTAB-012 AC-6 (#327): the browser's input latency summary reaches the server log.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createInputLatencyRoutes } from './inputLatencyRoutes.js';
import { LATENCY_BUCKET_BOUNDS_MS } from '../services/inputLatencyTelemetry.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';

function report(overrides: Record<string, unknown> = {}) {
  const counts = new Array(LATENCY_BUCKET_BOUNDS_MS.length + 1).fill(0);
  counts[7] = 2; // (33, 50]
  return {
    v: 1,
    windowMs: 60_000,
    mobile: true,
    bounds: [...LATENCY_BUCKET_BOUNDS_MS],
    counts,
    max: 48,
    echoCounts: new Array(LATENCY_BUCKET_BOUNDS_MS.length + 1).fill(0),
    echoMax: 0,
    inputs: 2,
    inputWithoutOutput: 0,
    nextOutputLateOver30s: 0,
    queuedLocally: 0,
    submitRejected: 0,
    compositions: 0,
    compositionStuck: 0,
    compositionCommitMissing: 0,
    compositionCommitLate: 0,
    ...overrides,
  };
}

async function postAll(bodies: unknown[], options: { now?: () => number; maxReportsPerMinute?: number; headers?: Record<string, string>; auth?: boolean } = {}) {
  const lines: string[] = [];
  const app = express();
  app.use(express.json());
  const routes = createInputLatencyRoutes({ log: line => lines.push(line), now: options.now, maxReportsPerMinute: options.maxReportsPerMinute });
  if (options.auth) {
    const authService = new AuthService({ password: 'unused-password', durationMs: 60000, jwtSecret: 'input-latency-routes-jwt-secret' }, new CryptoService('input-latency-routes-test'));
    app.use('/api/telemetry/input-latency', createAuthMiddleware(() => authService), routes);
  } else {
    app.use('/api/telemetry/input-latency', routes);
  }
  const statuses: number[] = [];
  let responseBody = '';
  await withLocalHttpServer(app, async (fixture) => {
    for (const body of bodies) {
      const response = await fixture.request({
        method: 'POST',
        path: '/api/telemetry/input-latency',
        headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
        body: JSON.stringify(body),
      });
      statuses.push(response.statusCode);
      responseBody = response.body;
    }
  });
  return { statuses, responseBody, lines };
}

async function post(body: unknown) {
  const { statuses, responseBody, lines } = await postAll([body]);
  return { status: statuses[0], responseBody, lines };
}

test('OBS-BGSTAB-012 AC-6: a valid report is logged as one [InputLatency] browser line and answered 204', async () => {
  const { status, lines } = await post(report());
  assert.equal(status, 204);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[InputLatency\] \{/);
  const parsed = JSON.parse(lines[0].slice('[InputLatency] '.length));
  assert.equal(parsed.source, 'browser');
  assert.equal(parsed.mobile, true);
  assert.equal(typeof parsed.remote, 'string');
  assert.deepEqual(parsed.inputToNextOutputMs, { count: 2, p50: 48, p95: 48, p99: 48, max: 48 });
  assert.equal(parsed.inputToMatchedEchoMs.count, 0);
  assert.equal(parsed.droppedReports, 0);
  assert.equal(parsed.inputs, 2);
});

test('OBS-BGSTAB-012 AC-6: a malformed report is refused with 400 and nothing is logged', async () => {
  const { status, responseBody, lines } = await post(report({ counts: [1] }));
  assert.equal(status, 400);
  assert.equal(JSON.parse(responseBody).error.code, 'INVALID_INPUT_LATENCY_REPORT');
  assert.deepEqual(lines, []);
});

test('OBS-BGSTAB-012 AC-6: past the per-minute cap reports are refused with 429 and counted on the next logged line', async () => {
  const now = 0;
  const { statuses, lines } = await postAll([report(), report(), report(), report()], {
    now: () => now,
    maxReportsPerMinute: 2,
  });
  assert.deepEqual(statuses, [204, 204, 429, 429]);
  assert.equal(lines.length, 2);
});

test('OBS-BGSTAB-012 AC-6: the dropped count is carried by the next accepted report of the same router', async () => {
  let now = 0;
  const lines: string[] = [];
  const app = express();
  app.use(express.json());
  app.use('/r', createInputLatencyRoutes({ log: line => lines.push(line), now: () => now, maxReportsPerMinute: 1 }));
  const statuses: number[] = [];
  await withLocalHttpServer(app, async (fixture) => {
    for (const at of [0, 10, 20, 60_000]) {
      now = at;
      const response = await fixture.request({ method: 'POST', path: '/r', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report()) });
      statuses.push(response.statusCode);
    }
  });
  assert.deepEqual(statuses, [204, 429, 429, 204]);
  assert.equal(JSON.parse(lines[0].slice('[InputLatency] '.length)).droppedReports, 0);
  assert.equal(JSON.parse(lines[1].slice('[InputLatency] '.length)).droppedReports, 2);
});

test('OBS-BGSTAB-012 AC-6: without a valid token the route answers 401 and logs nothing', async () => {
  const { statuses, lines } = await postAll([report()], { auth: true });
  assert.equal(statuses[0], 401);
  assert.deepEqual(lines, []);
  const forged = await postAll([report()], { auth: true, headers: { authorization: 'Bearer not-a-token' } });
  assert.equal(forged.statuses[0], 401);
  assert.deepEqual(forged.lines, []);
});
