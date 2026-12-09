import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { createStaticCompression, createStaticFileHandler } from './staticAssetDelivery.js';

const JS_BODY = `export const value = ${JSON.stringify('x'.repeat(8000))};\n`;
const HTML_BODY = `<!doctype html><html><body>${'<p>hello</p>'.repeat(400)}</body></html>`;
const BINARY_BODY = Buffer.alloc(8000, 7);

let root = '';
let server: http.Server;
let port = 0;

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'static-delivery-'));
  mkdirSync(path.join(root, 'assets'));
  mkdirSync(path.join(root, 'locales'));
  writeFileSync(path.join(root, 'assets', 'index-Bx1_ab9Z.js'), JS_BODY);
  writeFileSync(path.join(root, 'assets', 'index-C3dE_f4g.css'), `body{color:red}\n${'.a{margin:0}\n'.repeat(400)}`);
  writeFileSync(path.join(root, 'assets', 'index-Bx1_ab9Z.js.map'), JSON.stringify({ mappings: 'A'.repeat(8000) }));
  writeFileSync(path.join(root, 'assets', 'inter-AbCd1234.woff2'), BINARY_BODY);
  writeFileSync(path.join(root, 'index.html'), HTML_BODY);
  writeFileSync(path.join(root, 'popout.html'), HTML_BODY);
  writeFileSync(path.join(root, 'theme-boot.js'), JS_BODY);
  writeFileSync(path.join(root, 'logo.svg'), `<svg xmlns="http://www.w3.org/2000/svg">${'<g/>'.repeat(800)}</svg>`);
  writeFileSync(path.join(root, 'icon-192.png'), BINARY_BODY);
  writeFileSync(path.join(root, 'locales', 'messages.en.json'), JSON.stringify({ k: 'v'.repeat(8000) }));

  const app = express();
  app.use(createStaticCompression());
  app.use(createStaticFileHandler(root));
  app.get('*', (_req, res) => res.sendFile(path.join(root, 'index.html')));
  server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

interface Fetched { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

function get(urlPath: string, acceptEncoding?: string): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1', port, path: urlPath,
      headers: { accept: 'text/html', ...(acceptEncoding ? { 'accept-encoding': acceptEncoding } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

function decode(res: Fetched): string {
  const enc = res.headers['content-encoding'];
  if (enc === 'br') return zlib.brotliDecompressSync(res.body).toString('utf8');
  if (enc === 'gzip') return zlib.gunzipSync(res.body).toString('utf8');
  return res.body.toString('utf8');
}

test('PERF-BGSTAB-033 AC-1: a hashed js asset goes out as br when the browser accepts br and gzip', async () => {
  const res = await get('/assets/index-Bx1_ab9Z.js', 'gzip, deflate, br');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], 'br');
  assert.equal(decode(res), JS_BODY);
  assert.ok(res.body.length < JS_BODY.length / 4, `compressed ${res.body.length} of ${JS_BODY.length}`);
});

test('PERF-BGSTAB-033 AC-1: gzip when the browser accepts only gzip', async () => {
  const res = await get('/assets/index-Bx1_ab9Z.js', 'gzip');
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(decode(res), JS_BODY);
});

test('PERF-BGSTAB-033 AC-1: no encoding when the browser sends no Accept-Encoding', async () => {
  const res = await get('/assets/index-Bx1_ab9Z.js');
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.body.toString('utf8'), JS_BODY);
});

test('PERF-BGSTAB-033 AC-1: css, html, json, svg, map and the SPA fallback are compressed', async () => {
  for (const urlPath of [
    '/assets/index-C3dE_f4g.css', '/index.html', '/popout.html', '/locales/messages.en.json',
    '/logo.svg', '/assets/index-Bx1_ab9Z.js.map', '/theme-boot.js', '/some/spa/route',
  ]) {
    const res = await get(urlPath, 'br, gzip');
    assert.equal(res.status, 200, urlPath);
    assert.equal(res.headers['content-encoding'], 'br', urlPath);
    assert.match(String(res.headers.vary ?? ''), /accept-encoding/i, urlPath);
  }
});

test('PERF-BGSTAB-033 AC-2: hashed files under /assets/ are cached as immutable for a year', async () => {
  for (const urlPath of ['/assets/index-Bx1_ab9Z.js', '/assets/index-C3dE_f4g.css', '/assets/inter-AbCd1234.woff2', '/assets/index-Bx1_ab9Z.js.map']) {
    const res = await get(urlPath, 'br');
    assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable', urlPath);
  }
});

test('PERF-BGSTAB-033 AC-3: index.html, popout.html, the SPA fallback and unhashed files keep revalidating', async () => {
  for (const urlPath of ['/index.html', '/popout.html', '/some/spa/route', '/theme-boot.js', '/logo.svg', '/locales/messages.en.json', '/icon-192.png']) {
    const res = await get(urlPath, 'br');
    const cacheControl = String(res.headers['cache-control'] ?? '');
    assert.doesNotMatch(cacheControl, /immutable/, urlPath);
    assert.match(cacheControl, /max-age=0|no-cache/, urlPath);
  }
});

test('PERF-BGSTAB-033 AC-4: images and fonts are not recompressed', async () => {
  for (const urlPath of ['/icon-192.png', '/assets/inter-AbCd1234.woff2']) {
    const res = await get(urlPath, 'br, gzip');
    assert.equal(res.status, 200, urlPath);
    assert.equal(res.headers['content-encoding'], undefined, urlPath);
    assert.deepEqual(res.body, BINARY_BODY, urlPath);
  }
});
