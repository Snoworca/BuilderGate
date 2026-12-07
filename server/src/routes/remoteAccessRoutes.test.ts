// FR-WG-001, FR-WG-002: REST API for remote access, mounted at /api/remote-access.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createRemoteAccessRoutes } from './remoteAccessRoutes.js';
import { RemoteAccessService } from '../services/RemoteAccessService.js';
import { AuthService } from '../services/AuthService.js';
import { CryptoService } from '../services/CryptoService.js';

async function harness(binary: string | null = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-route-test-'));
  const cipher = new CryptoService('remote-access-route-test-key');
  const authService = new AuthService(
    { password: 'test-password', durationMs: 1800000, jwtSecret: 'test-jwt-secret', localhostPasswordOnly: false },
    cipher,
  );
  const service = new RemoteAccessService({ dataPath: path.join(dir, 'remote-access.json'), cipher, resolveBinary: () => binary });
  const app = express();
  app.use(express.json());
  app.use('/api/remote-access', createRemoteAccessRoutes({
    getAuthService: () => authService,
    getRemoteAccessService: () => service,
  }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const token = authService.issueToken().token;

  async function call(method: string, urlPath: string, body?: unknown, auth = true) {
    const headers: Record<string, string> = {};
    if (auth) headers.Authorization = `Bearer ${token}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload) headers['Content-Type'] = 'application/json';
    return new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : {} }));
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
  return { call, service, close: async () => { await service.stop(); server.close(); } };
}

test('FR-WG-002 AC-6: every remote-access route refuses an unauthenticated request', async () => {
  const h = await harness();
  try {
    for (const [method, url, body] of [
      ['GET', '/api/remote-access/status'],
      ['PUT', '/api/remote-access/settings', { endpointHost: 'x.example.com' }],
      ['POST', '/api/remote-access/devices', { name: 'iPhone' }],
      ['DELETE', '/api/remote-access/devices/abc'],
    ] as Array<[string, string, unknown?]>) {
      const res = await h.call(method, url, body, false);
      assert.equal(res.status, 401, `${method} ${url}`);
    }
    assert.equal(h.service.getStatus().endpointHost, '');
  } finally {
    await h.close();
  }
});

test('FR-WG-002 AC-1 AC-3 AC-4 AC-5: status, settings, device add and delete over HTTP', async () => {
  const h = await harness();
  try {
    const status = await h.call('GET', '/api/remote-access/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.enabled, false);
    assert.equal(status.body.tunnelAddress, '10.77.0.1');
    assert.equal(status.body.sidecarAvailable, false);

    const noEndpoint = await h.call('POST', '/api/remote-access/devices', { name: 'iPhone' });
    assert.equal(noEndpoint.status, 400);
    assert.equal(noEndpoint.body.error.code, 'REMOTE_ACCESS_ENDPOINT_REQUIRED');

    const settings = await h.call('PUT', '/api/remote-access/settings', { endpointHost: 'vpn.example.com', listenPort: 51821 });
    assert.equal(settings.status, 200);
    assert.equal(settings.body.endpointHost, 'vpn.example.com');
    assert.equal(settings.body.listenPort, 51821);

    const bad = await h.call('PUT', '/api/remote-access/settings', { listenPort: 22 });
    assert.equal(bad.status, 400);

    const enable = await h.call('PUT', '/api/remote-access/settings', { enabled: true });
    assert.equal(enable.status, 503);
    assert.equal(enable.body.error.code, 'REMOTE_ACCESS_SIDECAR_UNAVAILABLE');

    const created = await h.call('POST', '/api/remote-access/devices', { name: 'iPhone' });
    assert.equal(created.status, 201);
    assert.equal(created.body.device.address, '10.77.0.2');
    assert.match(created.body.config, /^\[Interface\]\nPrivateKey = /);
    assert.match(created.body.qrSvg, /^<svg/);

    const list = await h.call('GET', '/api/remote-access/status');
    assert.deepEqual(list.body.devices.map((d: any) => [d.name, d.address, d.lastHandshakeAt]), [['iPhone', '10.77.0.2', null]]);
    assert.ok(!JSON.stringify(list.body).includes('PrivateKey'));

    const del = await h.call('DELETE', `/api/remote-access/devices/${created.body.device.id}`);
    assert.equal(del.status, 204);
    const again = await h.call('DELETE', `/api/remote-access/devices/${created.body.device.id}`);
    assert.equal(again.status, 404);
    assert.equal(again.body.error.code, 'REMOTE_ACCESS_DEVICE_NOT_FOUND');

    const badName = await h.call('POST', '/api/remote-access/devices', { name: '' });
    assert.equal(badName.status, 400);
  } finally {
    await h.close();
  }
});
