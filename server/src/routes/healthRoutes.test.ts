// SEC-BGSTAB-014: what the server tells someone who is not logged in.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';
import { createHealthRoutes } from './healthRoutes.js';

const PUBLIC_CONFIG = { inputReliabilityMode: 'queue', terminalWireFormat: 'binary' };

async function withHealth(isLocal: boolean, run: (get: (route: string, headers?: Record<string, string>) => Promise<{ status: number; headers: Headers; body: any }>, auth: AuthService) => Promise<void>, stateGeneration: number | null = 3) {
  const auth = new AuthService({ password: 'local-test-only', durationMs: 60_000, jwtSecret: 'health-test-secret' }, new CryptoService('health-test'));
  const app = express();
  app.use(createHealthRoutes({
    isLocalRequest: () => isLocal,
    startAttemptId: stateGeneration === null ? null : 'attempt-1',
    stateGeneration,
    getProvenance: () => ({ buildId: 'build-1', rootsForeign: false }),
    getAuthService: () => auth,
    getPublicRuntimeConfig: () => PUBLIC_CONFIG,
  }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(async (route, headers = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, { headers });
      return { status: res.status, headers: res.headers, body: await res.json() };
    }, auth);
  } finally {
    server.closeAllConnections();
    server.close();
    auth.destroy();
  }
}

test('SEC-BGSTAB-014 AC-1: a remote request learns only that the server is up', async () => {
  await withHealth(false, async (get) => {
    const { status, headers, body } = await get('/health');
    assert.equal(status, 200);
    assert.deepEqual(body, { status: 'ok' });
    assert.deepEqual([...headers.keys()].filter((name) => name.startsWith('x-buildergate')), []);
  });
});

test('SEC-BGSTAB-014 AC-2: a request from this computer reads the same values as before', async () => {
  await withHealth(true, async (get) => {
    const { status, headers, body } = await get('/health');
    assert.equal(status, 200);
    assert.equal(headers.get('x-buildergate-pid'), String(process.pid));
    assert.equal(headers.get('x-buildergate-start-attempt-id'), 'attempt-1');
    assert.equal(headers.get('x-buildergate-state-generation'), '3');
    assert.ok(Date.parse(body.timestamp) > 0);
    delete body.timestamp;
    assert.deepEqual(body, {
      status: 'ok', https: true, authenticated: false, pid: process.pid,
      startAttemptId: 'attempt-1', stateGeneration: 3, buildId: 'build-1', rootsForeign: false,
    });
  });
});

test('SEC-BGSTAB-014 AC-2: without a daemon the identity fields stay null', async () => {
  await withHealth(true, async (get) => {
    const { headers, body } = await get('/health');
    assert.equal(body.startAttemptId, null);
    assert.equal(body.stateGeneration, null);
    assert.equal(headers.get('x-buildergate-start-attempt-id'), null);
    assert.equal(headers.get('x-buildergate-state-generation'), null);
  }, null);
});

test('SEC-BGSTAB-014 AC-3: the runtime config, which no login screen reads, needs a login', async () => {
  for (const isLocal of [true, false]) {
    await withHealth(isLocal, async (get, auth) => {
      const anonymous = await get('/api/runtime-config');
      assert.equal(anonymous.status, 401);
      assert.equal(JSON.stringify(anonymous.body).includes('terminalWireFormat'), false);
      const loggedIn = await get('/api/runtime-config', { authorization: `Bearer ${auth.issueToken().token}` });
      assert.equal(loggedIn.status, 200);
      assert.deepEqual(loggedIn.body, PUBLIC_CONFIG);
    });
  }
});
