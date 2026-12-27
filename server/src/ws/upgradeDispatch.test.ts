// SEC-BGSTAB-002 (#502): an upgrade request that is not a URL closes one socket, never the process.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { parseRequestUrl } from '../utils/requestUrl.js';
import { createUpgradeDispatcher } from './upgradeDispatch.js';

/** Sends raw request lines; answers what came back once the server closed the socket. */
export function rawUpgrade(port: number, path: string, host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    socket.setTimeout(3_000, () => { socket.destroy(); reject(new Error('the server left the socket open')); });
    socket.on('data', (chunk) => { text += chunk.toString(); });
    socket.on('error', () => {});
    socket.on('close', () => resolve(text));
    socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
  });
}

test('SEC-BGSTAB-002 AC-1: addresses that new URL() refuses are answered without an exception', () => {
  assert.equal(parseRequestUrl('*'), null);
  assert.equal(parseRequestUrl('http://['), null);
  assert.equal(parseRequestUrl('//')?.pathname, '//');
  assert.equal(parseRequestUrl('//[')?.pathname.startsWith('//'), true);
  // A second slash must not turn the path into a host: '//x/ws' is not '/ws'.
  assert.equal(parseRequestUrl('//x/ws')?.pathname, '//x/ws');
});

test('SEC-BGSTAB-002 AC-4: ordinary addresses keep their path and query', () => {
  const url = parseRequestUrl('/ws?token=a%20b&mode=unified');
  assert.equal(url?.pathname, '/ws');
  assert.equal(url?.searchParams.get('token'), 'a b');
  assert.equal(parseRequestUrl(undefined)?.pathname, '/');
});

test('SEC-BGSTAB-002 AC-1 AC-4: the dispatcher survives bad addresses and still hands over /ws', async () => {
  const taken: string[] = [];
  const server = http.createServer();
  server.on('upgrade', createUpgradeDispatcher({
    toWebSocket: (req, socket) => { taken.push(req.url ?? ''); socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); },
  }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    for (const [path, host] of [['//', 'localhost'], ['//[', 'localhost'], ['http://[', 'localhost'], ['*', 'localhost'], ['/other', 'localhost']]) {
      await rawUpgrade(port, path, host);
    }
    assert.deepEqual(taken, []);
    assert.match(await rawUpgrade(port, '/ws?token=x', '['), /^HTTP\/1\.1 401/);
    assert.match(await rawUpgrade(port, '/ws', 'localhost'), /^HTTP\/1\.1 401/);
    assert.deepEqual(taken, ['/ws?token=x', '/ws']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('SEC-BGSTAB-002 AC-1: the development proxy gets only addresses that parse', async () => {
  const proxied: string[] = [];
  const server = http.createServer();
  server.on('upgrade', createUpgradeDispatcher({
    toWebSocket: () => assert.fail('not a /ws request'),
    toDevServer: (req, socket) => { proxied.push(req.url ?? ''); socket.destroy(); },
  }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    assert.match(await rawUpgrade(port, 'http://[', 'localhost'), /^HTTP\/1\.1 400/);
    await rawUpgrade(port, '/@vite', 'localhost');
    assert.deepEqual(proxied, ['/@vite']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
