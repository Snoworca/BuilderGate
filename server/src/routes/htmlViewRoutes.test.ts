// SEC-MDE-002 (#141), FR-MDE-028 AC-5, AC-6: the HTML view token route and the token-addressed,
// unauthenticated file route, over real HTTP on a real temporary folder, behind the application's
// own security headers so the route's overrides are what the browser would see.
// Run: cwd=server/, npx tsx --test src/routes/htmlViewRoutes.test.ts
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import express, { type RequestHandler } from 'express';
import { FileService } from '../services/FileService.js';
import { createInstallationFileGuard } from '../services/installationFiles.js';
import { HtmlViewTokenStore, type HtmlViewClientRequest } from '../services/HtmlViewTokenStore.js';
import { createHtmlViewRoutes, HTML_VIEW_BLOB_CSP, HTML_VIEW_BLOB_PATH } from './htmlViewRoutes.js';
import { Readable } from 'node:stream';
import { createSecurityHeadersMiddleware } from '../middleware/securityHeaders.js';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { initRepo } from '../services/git/testRepo.js';
import type { FileManagerConfig } from '../types/file.types.js';

const SESSION = 'session-html';
const OTHER = 'session-other';
const SANDBOX = 'sandbox allow-scripts allow-forms allow-modals allow-popups';
// SEC-BGSTAB-007 AC-7: the page's own origin, inline code and data; no other address.
const PAGE_CSP = `sandbox allow-scripts allow-forms allow-modals; frame-ancestors 'self'; default-src 'self' data: blob:; connect-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'self' 'unsafe-inline' data: blob:; form-action 'self'`;

interface Res { status: number; headers: IncomingHttpHeaders; body: Buffer }

interface Ctx {
  cwd: string;
  outside: string;
  clock: { now: number };
  store: HtmlViewTokenStore;
  /** Runs while a file is being checked. */
  checks: { before?: () => void };
  /** user: the JWT subject, or null for no Authorization at all. */
  send: (method: string, url: string, options?: { body?: unknown; raw?: { data: Buffer; type: string }; user?: string | null; dest?: string; address?: string; origin?: string }) => Promise<Res>;
  issue: (filePath: string, user?: string) => Promise<{ token: string; url: string; baseUrl: string }>;
}

async function withApp(run: (ctx: Ctx) => Promise<void>, fileConfig: Partial<FileManagerConfig> = {}): Promise<void> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bg-html-view-')));
  const cwd = path.join(root, 'site');
  const outside = path.join(root, 'outside');
  await fs.mkdir(cwd);
  await fs.mkdir(outside);
  const sessionManager = {
    getSession: (id: string): unknown => (id === SESSION || id === OTHER ? { id } : null),
    getPtyPid: (): number | null => null,
    getInitialCwd: (): string | null => cwd,
    getCwdFilePath: (): string | null => null,
  };
  const service = new FileService(sessionManager as never, {
    maxFileSize: 1024, maxDirectoryEntries: 100, blockedExtensions: ['.exe'], blockedPaths: ['.ssh'], cwdCacheTtlMs: 1000,
    ...fileConfig,
  });
  const clock = { now: 1_000_000 };
  const store = new HtmlViewTokenStore({ now: () => clock.now });
  // A stand-in for the JWT middleware: the subject comes from a test header.
  const auth: RequestHandler = (req, res, next) => {
    const user = req.header('x-test-user');
    if (!user) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED' } });
      return;
    }
    (req as unknown as { user: { sub: string } }).user = { sub: user };
    next();
  };
  // The BuilderGate installation, checked out inside the session folder as it is for its developers.
  const app_ = path.join(cwd, 'app');
  const checks: Ctx['checks'] = {};
  const guard = createInstallationFileGuard({
    configPath: path.join(app_, 'config.json5'), folders: [path.join(app_, 'data'), path.join(app_, 'certs')], files: [path.join(app_, 'runtime', 'totp.secret')],
  });
  const isInstallationFile = (file: string): Promise<boolean> => { checks.before?.(); return guard(file); };
  const routes = createHtmlViewRoutes(service, store, { auth, isInstallationFile });
  const app = express();
  // The fixture listens on a pipe, which has no address: the test names one.
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { configurable: true, value: req.header('x-test-address') ?? '192.168.0.10' });
    next();
  });
  app.use(createSecurityHeadersMiddleware({ enableHSTS: true }));
  app.use(express.json());
  app.use('/api/sessions', auth, routes.sessionRouter);
  app.use('/api/html-view', routes.viewRouter);
  try {
    await withLocalHttpServer(app, async (fixture) => {
      const send: Ctx['send'] = (method, url, options = {}) => new Promise<Res>((resolve, reject) => {
        const payload: string | Buffer | undefined = options.raw ? options.raw.data : options.body === undefined ? undefined : JSON.stringify(options.body);
        const headers: Record<string, string> = {};
        if (payload !== undefined) {
          headers['content-type'] = options.raw ? options.raw.type : 'application/json';
          headers['content-length'] = String(Buffer.byteLength(payload));
        }
        const user = options.user === undefined ? 'alice' : options.user;
        if (user !== null) headers['x-test-user'] = user;
        if (options.dest !== undefined) headers['sec-fetch-dest'] = options.dest;
        if (options.address !== undefined) headers['x-test-address'] = options.address;
        if (options.origin !== undefined) headers.origin = options.origin;
        const req = request({ socketPath: fixture.endpoint, agent: false, method, path: url, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        // The server may answer an oversized body before reading it all and close the connection.
        req.on('error', (err) => (String((err as NodeJS.ErrnoException).code).match(/EPIPE|ECONNRESET/) ? undefined : reject(err)));
        req.end(payload);
      });
      const issue: Ctx['issue'] = async (filePath, user = 'alice') => {
        const res = await send('POST', `/api/sessions/${SESSION}/files/html-view`, { body: { path: filePath }, user });
        assert.equal(res.status, 200, res.body.toString());
        return JSON.parse(res.body.toString()) as { token: string; url: string; baseUrl: string };
      };
      await run({ cwd, outside, clock, store, checks, send, issue });
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const json = (res: Res) => JSON.parse(res.body.toString('utf8')) as Record<string, any>;
const code = (res: Res) => json(res).error?.code;

async function seedSite(cwd: string): Promise<void> {
  await fs.mkdir(path.join(cwd, 'report', 'assets'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'report', '보고서 1.html'), '<!doctype html><link rel="stylesheet" href="assets/s.css"><script src="assets/a.js"></script>');
  await fs.writeFile(path.join(cwd, 'report', 'assets', 's.css'), 'body{}');
  await fs.writeFile(path.join(cwd, 'report', 'assets', 'a.js'), 'console.log(1)');
  await fs.writeFile(path.join(cwd, 'report', 'assets', 'm.mjs'), 'export {}');
  await fs.writeFile(path.join(cwd, 'report', 'assets', 'd.json'), '{}');
  await fs.writeFile(path.join(cwd, 'report', 'assets', 'i.svg'), '<svg/>');
  await fs.writeFile(path.join(cwd, 'report', 'assets', 'p.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await fs.writeFile(path.join(cwd, 'report', 'assets', 'f.woff2'), Buffer.from('wOF2'));
  await fs.writeFile(path.join(cwd, 'report', 'assets', 'w.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d]));
  await fs.writeFile(path.join(cwd, 'report', 'assets', 'n.txt'), 'note');
  await fs.writeFile(path.join(cwd, 'report', 'assets', 'blob.xyz'), 'unknown');
  await fs.writeFile(path.join(cwd, 'index.htm'), '<p>root</p>');
  await fs.mkdir(path.join(cwd, '.ssh'));
  await fs.writeFile(path.join(cwd, '.ssh', 'id_rsa'), 'secret');
  await fs.writeFile(path.join(cwd, 'report', 'tool.exe'), 'MZ');
}

test('SEC-MDE-002 AC-1: the token route checks the file and answers a token, its URL and the folder URL', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    const issued = await issue('report/보고서 1.html');
    assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(issued.url, `/api/html-view/${issued.token}/report/${encodeURIComponent('보고서 1.html')}`);
    assert.equal(issued.baseUrl, `/api/html-view/${issued.token}/report/`);
    const rootFile = await issue(path.join(cwd, 'index.htm'));
    assert.equal(rootFile.baseUrl, `/api/html-view/${rootFile.token}/`);

    const refused: Array<[string, number, string]> = [
      // SEC-FOP-003 AC-4: outside the session folder with the setting off.
      ['../outside.html', 403, 'OUTSIDE_SESSION_FOLDER'],
      ['.ssh/id_rsa', 403, 'PATH_BLOCKED'],
      ['missing.html', 404, 'PATH_NOT_FOUND'],
      ['report', 400, 'NOT_A_FILE'],
      ['report/assets/a.js', 400, 'INVALID_INPUT'],
    ];
    for (const [p, status, expected] of refused) {
      const res = await send('POST', `/api/sessions/${SESSION}/files/html-view`, { body: { path: p } });
      assert.equal(res.status, status, `${p}: ${res.body.toString()}`);
      assert.equal(code(res), expected, p);
    }
    const noAuth = await send('POST', `/api/sessions/${SESSION}/files/html-view`, { body: { path: 'index.htm' }, user: null });
    assert.equal(noAuth.status, 401);
  });
});

test('SEC-MDE-002 AC-2, FR-MDE-028 AC-6: the page and its relative resources load without a JWT, typed by extension', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    const { url, baseUrl } = await issue('report/보고서 1.html');
    const page = await send('GET', url, { user: null });
    assert.equal(page.status, 200, page.body.toString());
    assert.match(String(page.headers['content-type']), /^text\/html; charset=utf-8/);
    assert.match(page.body.toString(), /assets\/s\.css/);
    const types: Record<string, RegExp> = {
      's.css': /^text\/css/, 'a.js': /^text\/javascript/, 'm.mjs': /^text\/javascript/, 'd.json': /^application\/json/,
      'i.svg': /^image\/svg\+xml/, 'p.png': /^image\/png/, 'f.woff2': /^font\/woff2/, 'w.wasm': /^application\/wasm/,
      'n.txt': /^text\/plain/, 'blob.xyz': /^application\/octet-stream/,
    };
    for (const [name, type] of Object.entries(types)) {
      const res = await send('GET', `${baseUrl}assets/${name}`, { user: null });
      assert.equal(res.status, 200, name);
      assert.match(String(res.headers['content-type']), type, name);
    }
    // A query string is the page's own business; the file is the same.
    assert.equal((await send('GET', `${baseUrl}assets/s.css?v=3`, { user: null })).status, 200);
    // Anything under the session folder, not only the page's folder.
    assert.equal((await send('GET', `${baseUrl}../index.htm`, { user: null })).status, 200);
  });
});

test('SEC-MDE-002 AC-2: missing files and folders answer 404 without a listing; refused paths answer 403', async (t: TestContext) => {
  await withApp(async ({ cwd, outside, send, issue }) => {
    await seedSite(cwd);
    await fs.writeFile(path.join(outside, 'secret.txt'), 'outside');
    const { token } = await issue('report/보고서 1.html');
    const base = `/api/html-view/${token}`;
    const cases: Array<[string, number]> = [
      [`${base}/report/nope.css`, 404],
      [`${base}/report/assets`, 404],
      [`${base}/report/assets/`, 404],
      [`${base}/`, 404],
      [`${base}/.ssh/id_rsa`, 403],
      [`${base}/report/tool.exe`, 403],
      [`${base}/report/TOOL.EXE`, 403],
      // Win32 opens tool.exe for these spellings.
      [`${base}/report/tool.exe.`, 403],
      [`${base}/report/tool.exe%20`, 403],
      [`${base}/report/tool.exe::$DATA`, 403],
      [`${base}/%2e%2e/outside/secret.txt`, 403],
      [`${base}/report/..%2f..%2foutside%2fsecret.txt`, 403],
      [`${base}/report/%00.css`, 403],
    ];
    try {
      await fs.symlink(outside, path.join(cwd, 'escape'), 'junction');
      cases.push([`${base}/escape/secret.txt`, 403]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
      t.diagnostic('junction needs privilege; the link case is skipped');
    }
    for (const [url, status] of cases) {
      const res = await send('GET', url, { user: null });
      assert.equal(res.status, status, `${url}: ${res.body.toString()}`);
      assert.doesNotMatch(res.body.toString(), /outside|secret|s\.css/, `${url} leaks nothing`);
    }
  });
});

test('SEC-MDE-002 AC-3: every response of the view route carries the sandbox CSP and the isolation headers', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    const { url, baseUrl, token } = await issue('report/보고서 1.html');
    const responses = [
      await send('GET', url, { user: null }),
      await send('GET', `${baseUrl}assets/a.js`, { user: null }),
      await send('GET', `${baseUrl}missing.css`, { user: null }),
      await send('GET', `/api/html-view/${token}/.ssh/id_rsa`, { user: null }),
      await send('GET', '/api/html-view/not-a-token/x.html', { user: null }),
    ];
    for (const res of responses) {
      const csp = String(res.headers['content-security-policy']);
      assert.equal(csp, PAGE_CSP);
      assert.doesNotMatch(csp, /allow-same-origin/);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
      assert.equal(res.headers['x-frame-options'], undefined, 'framing is governed by frame-ancestors here');
      // The sandboxed page has an opaque origin; its resource loads are cross-origin.
      assert.equal(res.headers['cross-origin-resource-policy'], 'cross-origin');
      assert.equal(res.headers['access-control-allow-origin'], undefined, 'no grant without a destination that needs one');
    }
  });
});

test('SEC-MDE-002 AC-3: the application keeps frame-ancestors none elsewhere and allows frame-src self', async () => {
  await withApp(async ({ cwd, send }) => {
    await seedSite(cwd);
    const res = await send('POST', `/api/sessions/${SESSION}/files/html-view`, { body: { path: 'index.htm' } });
    const csp = String(res.headers['content-security-policy']);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /frame-src 'self'/);
    assert.equal(res.headers['x-frame-options'], 'DENY');
  });
});

test('SEC-MDE-002 AC-4: a token is reused, expires 30 minutes after its last use, and DELETE revokes it', async () => {
  await withApp(async ({ cwd, clock, send, issue }) => {
    await seedSite(cwd);
    const { url, token } = await issue('report/보고서 1.html');
    for (let i = 0; i < 3; i += 1) {
      clock.now += 29 * 60_000; // each use keeps it alive
      assert.equal((await send('GET', url, { user: null })).status, 200, `use ${i}`);
    }
    clock.now += 30 * 60_000 + 1;
    const expired = await send('GET', url, { user: null });
    assert.equal(expired.status, 404);
    assert.equal(code(expired), 'HTML_VIEW_TOKEN_INVALID');

    const fresh = await issue('report/보고서 1.html');
    assert.equal((await send('DELETE', `/api/html-view/${fresh.token}`, { user: null })).status, 401, 'revoking needs the JWT');
    assert.equal((await send('DELETE', `/api/html-view/${fresh.token}`, { user: 'mallory' })).status, 404, 'another user cannot revoke it');
    assert.equal((await send('DELETE', `/api/html-view/${fresh.token}`)).status, 204);
    const revoked = await send('GET', fresh.url, { user: null });
    assert.equal(revoked.status, 404);
    assert.equal(code(revoked), 'HTML_VIEW_TOKEN_INVALID');
    assert.equal((await send('DELETE', `/api/html-view/${fresh.token}`)).status, 404);
    assert.equal(code(await send('GET', '/api/html-view/garbage/a.html', { user: null })), 'HTML_VIEW_TOKEN_INVALID');
    void token;
  });
});

test('SEC-MDE-002 AC-5: requests are recorded per token with their result, the last 500 kept, read with the JWT of its session', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    const { url, baseUrl, token } = await issue('report/보고서 1.html');
    await send('GET', url, { user: null });
    await send('GET', `${baseUrl}assets/s.css`, { user: null });
    await send('GET', `${baseUrl}assets/none.png`, { user: null });
    await send('GET', `/api/html-view/${token}/.ssh/id_rsa`, { user: null });
    const res = await send('GET', `/api/sessions/${SESSION}/files/html-view/${token}/resources`);
    assert.equal(res.status, 200, res.body.toString());
    const entries = json(res).entries as Array<{ path: string; result: string; at: string }>;
    assert.deepEqual(entries.map((e) => [e.path, e.result]), [
      ['report/보고서 1.html', 'loaded'],
      ['report/assets/s.css', 'loaded'],
      ['report/assets/none.png', 'not-found'],
      ['.ssh/id_rsa', 'blocked'],
    ]);
    assert.match(entries[0].at, /^\d{4}-\d{2}-\d{2}T/);

    for (let i = 0; i < 520; i += 1) await send('GET', `${baseUrl}assets/x${i}.css`, { user: null });
    const capped = json(await send('GET', `/api/sessions/${SESSION}/files/html-view/${token}/resources`)).entries as Array<{ path: string }>;
    assert.equal(capped.length, 500);
    assert.equal(capped[capped.length - 1].path, 'report/assets/x519.css');

    assert.equal((await send('GET', `/api/sessions/${OTHER}/files/html-view/${token}/resources`)).status, 404, 'another session');
    assert.equal((await send('GET', `/api/sessions/${SESSION}/files/html-view/${token}/resources`, { user: 'mallory' })).status, 404, 'another user');
    assert.equal((await send('GET', `/api/sessions/${SESSION}/files/html-view/${token}/resources`, { user: null })).status, 401);
  });
});

test('SEC-MDE-002 AC-6: an unsaved draft is stored per token and served for the page path with ?draft, with the same headers', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    const { url, baseUrl, token } = await issue('report/보고서 1.html');
    const draftUrl = `/api/sessions/${SESSION}/files/html-view/${token}/draft`;
    const first = await send('PUT', draftUrl, { raw: { data: Buffer.from('<h1>초안 1</h1><script>1</script>', 'utf8'), type: 'text/plain; charset=utf-8' } });
    assert.equal(first.status, 200, first.body.toString());
    const n1 = json(first).draft as number;
    assert.equal(typeof n1, 'number');
    const second = await send('PUT', draftUrl, { raw: { data: Buffer.from('<h1>초안 2</h1>', 'utf8'), type: 'application/octet-stream' } });
    const n2 = json(second).draft as number;
    assert.ok(n2 > n1, 'the number grows');

    const served = await send('GET', `${url}?draft=${n2}`, { user: null });
    assert.equal(served.status, 200);
    assert.equal(served.body.toString('utf8'), '<h1>초안 2</h1>');
    assert.equal(served.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(served.headers['content-security-policy'], PAGE_CSP);
    assert.equal(served.headers['cache-control'], 'no-store');
    assert.equal(served.headers['x-frame-options'], undefined);
    // Only the latest draft is kept; an older or unknown number gets the latest.
    assert.equal((await send('GET', `${url}?draft=${n1}`, { user: null })).body.toString('utf8'), '<h1>초안 2</h1>');
    assert.equal((await send('GET', `${url}?draft=999`, { user: null })).body.toString('utf8'), '<h1>초안 2</h1>');
    // Without ?draft the saved file; relative resources stay files, ?draft or not.
    assert.match((await send('GET', url, { user: null })).body.toString(), /assets\/s\.css/);
    assert.equal((await send('GET', `${baseUrl}assets/s.css?draft=${n2}`, { user: null })).body.toString(), 'body{}');
  });
});

test('SEC-MDE-002 AC-6: a draft over 10 MiB is refused with 413; only the token owner in its session may store one', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    const { token, url } = await issue('report/보고서 1.html');
    const draftUrl = `/api/sessions/${SESSION}/files/html-view/${token}/draft`;
    const big = await send('PUT', draftUrl, { raw: { data: Buffer.alloc(10 * 1024 * 1024 + 1, 0x61), type: 'text/plain' } });
    assert.equal(big.status, 413);
    assert.equal(code(big), 'FILE_TOO_LARGE');
    const exact = await send('PUT', draftUrl, { raw: { data: Buffer.alloc(10 * 1024 * 1024, 0x61), type: 'text/plain' } });
    assert.equal(exact.status, 200, 'the limit itself is allowed');

    const raw = { data: Buffer.from('<p>x</p>'), type: 'text/plain' };
    assert.equal((await send('PUT', draftUrl, { raw, user: 'mallory' })).status, 404, 'another user');
    assert.equal((await send('PUT', `/api/sessions/${OTHER}/files/html-view/${token}/draft`, { raw })).status, 404, 'another session');
    assert.equal((await send('PUT', draftUrl, { raw, user: null })).status, 401);
    assert.equal((await send('PUT', draftUrl, { raw: { data: Buffer.from([0xff, 0xfe, 0x00]), type: 'text/plain' } })).status, 400, 'not UTF-8');
    assert.equal((await send('PUT', draftUrl, { body: { html: 'x' } })).status, 415, 'JSON is not a draft body');
    void url;
  });
});

test('SEC-MDE-002 AC-6: revoking or expiring the token drops its draft', async () => {
  await withApp(async ({ cwd, clock, send, issue }) => {
    await seedSite(cwd);
    const a = await issue('report/보고서 1.html');
    await send('PUT', `/api/sessions/${SESSION}/files/html-view/${a.token}/draft`, { raw: { data: Buffer.from('<p>a</p>'), type: 'text/plain' } });
    assert.equal((await send('DELETE', `/api/html-view/${a.token}`)).status, 204);
    const gone = await send('GET', `${a.url}?draft=1`, { user: null });
    assert.equal(gone.status, 404);
    assert.equal(code(gone), 'HTML_VIEW_TOKEN_INVALID');
    assert.equal((await send('PUT', `/api/sessions/${SESSION}/files/html-view/${a.token}/draft`, { raw: { data: Buffer.from('x'), type: 'text/plain' } })).status, 404);

    const b = await issue('report/보고서 1.html');
    await send('PUT', `/api/sessions/${SESSION}/files/html-view/${b.token}/draft`, { raw: { data: Buffer.from('<p>b</p>'), type: 'text/plain' } });
    clock.now += 30 * 60_000 + 1;
    assert.equal((await send('GET', `${b.url}?draft=1`, { user: null })).status, 404);
  });
});

test('SEC-MDE-002 AC-7: hidden segments are refused unless they lie on the page file\'s own folder path', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    await fs.writeFile(path.join(cwd, '.env'), 'SECRET=1');
    await fs.mkdir(path.join(cwd, '.git'));
    await fs.writeFile(path.join(cwd, '.git', 'config'), '[core]');
    await fs.writeFile(path.join(cwd, 'report', '.npmrc'), 'token');
    await fs.mkdir(path.join(cwd, '.buildergate', 'mcp-docs', '.hidden'), { recursive: true });
    await fs.mkdir(path.join(cwd, '.buildergate', 'other'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.buildergate', 'mcp-docs', 'a.html'), '<p>a</p>');
    await fs.writeFile(path.join(cwd, '.buildergate', 'mcp-docs', 'x.css'), 'x{}');
    await fs.writeFile(path.join(cwd, '.buildergate', 'other', 'y.css'), 'y{}');
    await fs.writeFile(path.join(cwd, '.buildergate', 'mcp-docs', '.hidden', 'z.css'), 'z{}');

    const page = await issue('report/보고서 1.html');
    const base = `/api/html-view/${page.token}`;
    for (const p of ['.env', '.git/config', 'report/.npmrc', 'report/../.env', '.buildergate/mcp-docs/x.css']) {
      const res = await send('GET', `${base}/${p}`, { user: null });
      assert.equal(res.status, 403, p);
      assert.equal(code(res), 'PATH_BLOCKED', p);
    }
    assert.equal((await send('GET', `${base}/report/assets/s.css`, { user: null })).status, 200);

    const doc = await issue('.buildergate/mcp-docs/a.html');
    const docBase = `/api/html-view/${doc.token}`;
    assert.equal((await send('GET', doc.url, { user: null })).status, 200, 'the page itself');
    assert.equal((await send('GET', `${docBase}/.buildergate/mcp-docs/x.css`, { user: null })).status, 200, 'a sibling on the same hidden path');
    assert.equal((await send('GET', `${docBase}/.buildergate/other/y.css`, { user: null })).status, 200, '.buildergate is on the page path');
    for (const p of ['.buildergate/mcp-docs/.hidden/z.css', '.env', '.git/config']) {
      const res = await send('GET', `${docBase}/${p}`, { user: null });
      assert.equal(res.status, 403, p);
      assert.equal(code(res), 'PATH_BLOCKED', p);
    }
    const log = json(await send('GET', `/api/sessions/${SESSION}/files/html-view/${page.token}/resources`)).entries as Array<{ path: string; result: string }>;
    assert.ok(log.some((e) => e.path === '.env' && e.result === 'blocked'));
  });
});

async function seedInstallation(cwd: string): Promise<string[]> {
  const app = path.join(cwd, 'app');
  const files = {
    'config.json5': 'top secret', 'config.json5.bak': 'top secret', 'config.other.json5': 'top secret', 'config_win.json5': 'top secret', 'master.key': 'top secret',
    'data/passkeys.json': 'top secret', 'data/messenger/keys.json': 'top secret', 'certs/self-signed.key': 'top secret', 'runtime/totp.secret': 'top secret',
    'page.html': '<p>app page</p>', 'package.json': '{}', 'docs/data/chart.json': '{}',
  };
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(app, name)), { recursive: true });
    await fs.writeFile(path.join(app, name), text);
  }
  return Object.entries(files).filter(([, text]) => text === 'top secret').map(([name]) => name);
}

test('SEC-BGSTAB-007 AC-6: a page beside the installation cannot load its config, backup, master key, data or certs', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    const secrets = await seedInstallation(cwd);
    const { token, url, baseUrl } = await issue('app/page.html');
    for (const name of [...secrets, 'data', 'certs', 'data/not-there.json']) {
      const res = await send('GET', `${baseUrl}${name}`, { user: null });
      assert.notEqual(res.status, 200, name);
      assert.doesNotMatch(res.body.toString(), /top secret/, name);
      if (secrets.includes(name)) assert.equal(code(res), 'PATH_BLOCKED', name);
    }
    for (const name of ['package.json', 'docs/data/chart.json']) assert.equal((await send('GET', `${baseUrl}${name}`, { user: null })).status, 200, name);
    assert.equal((await send('GET', url, { user: null })).status, 200);
    const log = json(await send('GET', `/api/sessions/${SESSION}/files/html-view/${token}/resources`)).entries as Array<{ path: string; result: string }>;
    assert.ok(log.some((e) => e.path === 'app/master.key' && e.result === 'blocked'));
  });
});

test('SEC-BGSTAB-007 AC-6: no other spelling, link or stream reaches those files', async (t: TestContext) => {
  await withApp(async ({ cwd, send, issue }) => {
    const secrets = await seedInstallation(cwd);
    const app = path.join(cwd, 'app');
    const spellings = secrets.flatMap((name) => [name.toUpperCase(), `${name}.`, `${name}%20`, `${name}::$DATA`, `docs/../${name}`, name.replace(/\//g, '%5C'), name.replace(/\//g, '//')]);
    await fs.mkdir(path.join(cwd, 'links'));
    const link = async (from: string, to: string, type: 'junction' | 'file' | 'hard') => {
      try {
        if (type === 'hard') await fs.link(from, to);
        else await fs.symlink(from, to, type);
        return true;
      } catch (err) {
        if (!['EPERM', 'ENOTSUP'].includes(String((err as NodeJS.ErrnoException).code))) throw err;
        t.diagnostic(`${type} links need a privilege here; skipped`);
        return false;
      }
    };
    if (await link(app, path.join(cwd, 'links', 'app'), 'junction')) spellings.push(...secrets.map((name) => `../links/app/${name}`));
    if (await link(path.join(app, 'data'), path.join(cwd, 'links', 'd'), 'junction')) spellings.push('../links/d/passkeys.json');
    if (await link(path.join(app, 'config.json5'), path.join(cwd, 'links', 'soft.txt'), 'file')) spellings.push('../links/soft.txt');
    if (await link(path.join(app, 'master.key'), path.join(cwd, 'links', 'hard.txt'), 'hard')) spellings.push('../links/hard.txt');
    // The 8.3 names the volume gave them, where it makes any.
    for (const name of ['config.json5', 'config.json5.bak', 'data/passkeys.json', 'certs/self-signed.key', 'runtime/totp.secret']) {
      const base = path.posix.basename(name).replace(/\./g, '').slice(0, 6);
      const ext = path.extname(name).slice(1, 4);
      for (const n of [1, 2, 3]) spellings.push(path.posix.join(path.posix.dirname(name), `${base}~${n}.${ext}`));
    }
    const { baseUrl } = await issue('app/page.html');
    for (const spelling of spellings) {
      const res = await send('GET', `${baseUrl}${spelling}`, { user: null });
      assert.notEqual(res.status, 200, spelling);
      assert.doesNotMatch(res.body.toString(), /top secret/, spelling);
    }
  });
});

test('SEC-BGSTAB-007 AC-6: an HTML file among those files gets no token', async () => {
  await withApp(async ({ cwd, send }) => {
    await seedInstallation(cwd);
    await fs.writeFile(path.join(cwd, 'app', 'data', 'x.html'), '<p>x</p>');
    const res = await send('POST', `/api/sessions/${SESSION}/files/html-view`, { body: { path: 'app/data/x.html' } });
    assert.equal(res.status, 403);
    assert.equal(code(res), 'PATH_BLOCKED');
  });
});

test('SEC-BGSTAB-007 AC-6: a hidden file is refused through a link as well; the pnpm store keeps loading', async (t: TestContext) => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    await fs.mkdir(path.join(cwd, '.private'));
    await fs.writeFile(path.join(cwd, '.private', 'x.css'), 'x{}');
    const store = path.join(cwd, 'node_modules', '.pnpm', 'lib@1', 'node_modules', 'lib');
    await fs.mkdir(store, { recursive: true });
    await fs.writeFile(path.join(store, 'lib.js'), 'lib');
    try {
      await fs.symlink(path.join(cwd, '.private'), path.join(cwd, 'shown'), 'junction');
      await fs.symlink(store, path.join(cwd, 'node_modules', 'lib'), 'junction');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
      t.skip('links need a privilege here');
      return;
    }
    const { baseUrl } = await issue('index.htm');
    assert.equal(code(await send('GET', `${baseUrl}shown/x.css`, { user: null })), 'PATH_BLOCKED');
    assert.equal((await send('GET', `${baseUrl}node_modules/lib/lib.js`, { user: null })).status, 200);
  });
});

test('SEC-BGSTAB-007 AC-7: the page policy names no address but its own origin, and keeps inline code and data', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    const { url } = await issue('index.htm');
    const csp = String((await send('GET', url, { user: null })).headers['content-security-policy']);
    const directives = new Map(csp.split(';').map((part) => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
    // Every fetch without a directive of its own falls back to default-src; forms do not.
    for (const name of ['default-src', 'script-src', 'style-src', 'form-action']) {
      const values = directives.get(name) ?? [];
      assert.ok(values.includes("'self'"), name);
      assert.deepEqual(values.filter((v) => !v.startsWith("'") && v !== 'data:' && v !== 'blob:'), [], `${name} allows no other address`);
    }
    for (const name of ['script-src', 'style-src']) assert.ok(directives.get(name)!.includes("'unsafe-inline'"), name);
    // The page reads no file: fetch, XMLHttpRequest, WebSocket and beacons reach nothing, its own folder included.
    assert.deepEqual(directives.get('connect-src'), ["'none'"]);
    assert.equal(directives.get('sandbox')!.includes('allow-same-origin'), false);
    // A page that reads the folder could put what it read in the address of a window it opens.
    assert.equal(directives.get('sandbox')!.some((v) => v.startsWith('allow-popups')), false, 'no new window');
    assert.equal(new Set(csp.split(';').map((part) => part.trim().split(' ')[0])).size, csp.split(';').length, 'a repeated directive would be ignored');
  });
});

test('SEC-BGSTAB-007 AC-7: only a module script, a stylesheet and a font are granted to the opaque origin, each with its own type', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    await fs.writeFile(path.join(cwd, 'report', 'assets', 't.vtt'), 'WEBVTT');
    const { url, baseUrl, token } = await issue('report/보고서 1.html');
    await send('PUT', `/api/sessions/${SESSION}/files/html-view/${token}/draft`, { raw: { data: Buffer.from('<p>draft</p>'), type: 'text/plain' } });
    const granted = new Map([['script', ['a.js', 'm.mjs']], ['style', ['s.css']], ['font', ['f.woff2']]]);
    const files = ['a.js', 'm.mjs', 's.css', 'f.woff2', 'd.json', 'n.txt', 'p.png', 'i.svg', 't.vtt', 'w.wasm', 'blob.xyz', 'missing.js'].map((name) => [name, `${baseUrl}assets/${name}`]);
    files.push(['page', url], ['draft', `${url}?draft=1`]);
    // What a browser names for fetch, a CORS image, a text track, JSON and text modules, workers, XSLT and documents; and none.
    for (const dest of ['script', 'style', 'font', undefined, 'empty', 'image', 'track', 'json', 'text', 'worker', 'audioworklet', 'xslt', 'video', 'document', 'iframe']) {
      for (const [name, target] of files) {
        const res = await send('GET', target, { user: null, dest });
        const expected = granted.get(dest ?? '')?.includes(name) ? '*' : undefined;
        assert.equal(res.headers['access-control-allow-origin'], expected, `${dest} ${name}`);
      }
    }
  });
});

test('SEC-FOP-002 AC-7: an HTML file in a sibling worktree gets a token scoped to that worktree', async () => {
  await withApp(async ({ cwd, outside, send, issue }) => {
    const repo = initRepo(cwd);
    repo.commit('init', { 'README.md': '# site' });
    repo.git('worktree', 'add', '-q', '-b', 'wt1', '../site-1');
    // Untracked, so only the session folder has it.
    await fs.writeFile(path.join(cwd, 'only-main.css'), 'main{}');
    const sibling = path.join(path.dirname(cwd), 'site-1');
    await fs.mkdir(path.join(sibling, 'docs'), { recursive: true });
    await fs.writeFile(path.join(sibling, 'docs', 'design.html'), '<p>design</p>');
    await fs.writeFile(path.join(sibling, 'docs', 'style.css'), 'wt{}');

    const view = await issue(path.join(sibling, 'docs', 'design.html'));
    assert.equal(view.url, `/api/html-view/${view.token}/docs/design.html`);
    assert.equal((await send('GET', view.url, { user: null })).body.toString(), '<p>design</p>');
    assert.equal((await send('GET', `${view.baseUrl}style.css`, { user: null })).status, 200);
    // The session folder's files are not under this token's root.
    assert.equal((await send('GET', `/api/html-view/${view.token}/only-main.css`, { user: null })).status, 404);
    // A folder outside every worktree is still refused (SEC-FOP-003 AC-4: setting off).
    await fs.writeFile(path.join(outside, 'x.html'), '<p>x</p>');
    const refused = await send('POST', `/api/sessions/${SESSION}/files/html-view`, { body: { path: path.join(outside, 'x.html') } });
    assert.equal(refused.status, 403);
    assert.equal(code(refused), 'OUTSIDE_SESSION_FOLDER');
  });
});

test('SEC-FOP-003 AC-6: with the setting on, an HTML file outside the session folder is scoped to its own folder', async () => {
  await withApp(async ({ cwd, outside, send }) => {
    const pageDir = path.join(outside, 'docs');
    await fs.mkdir(path.join(pageDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(pageDir, 'page.html'), '<p>outside</p>');
    await fs.writeFile(path.join(pageDir, 'assets', 's.css'), 'body{}');
    await fs.writeFile(path.join(outside, 'up.css'), 'up{}');
    await fs.writeFile(path.join(cwd, 'in-session.css'), 'session{}');

    const res = await send('POST', `/api/sessions/${SESSION}/files/html-view`, { body: { path: path.join(pageDir, 'page.html') } });
    assert.equal(res.status, 200, res.body.toString());
    const view = json(res) as { token: string; url: string; baseUrl: string; outside?: boolean };
    assert.equal(view.outside, true);
    assert.equal(view.url, `/api/html-view/${view.token}/page.html`);
    assert.equal(view.baseUrl, `/api/html-view/${view.token}/`);
    assert.equal((await send('GET', view.url, { user: null })).body.toString(), '<p>outside</p>');
    assert.equal((await send('GET', `${view.baseUrl}assets/s.css`, { user: null })).status, 200);
    // The parent folder and the session folder are outside this token's root.
    const up = await send('GET', `${view.baseUrl}../up.css`, { user: null });
    assert.equal(up.status, 403);
    const upEncoded = await send('GET', `${view.baseUrl}..%2Fup.css`, { user: null });
    assert.equal(upEncoded.status, 403);
    assert.equal((await send('GET', `${view.baseUrl}in-session.css`, { user: null })).status, 404);
  }, { allowOutsideSessionFiles: true });
});

test('SEC-FOP-003 AC-2: an HTML file in the session folder carries no outside field', async () => {
  await withApp(async ({ cwd, send }) => {
    await fs.writeFile(path.join(cwd, 'index.html'), '<p>in</p>');
    const res = await send('POST', `/api/sessions/${SESSION}/files/html-view`, { body: { path: 'index.html' } });
    assert.equal(res.status, 200);
    assert.equal('outside' in json(res), false);
  }, { allowOutsideSessionFiles: true });
});

// FR-MSG-039 AC-3: a blob-source token serves one room file through a port; no session folder is involved.
const BLOB_ROOM = 'rm_decide';
/** What the fixture's pipe gives the route as well. */
const NO_ADDRESS = { socket: {}, headers: {} } as unknown as HtmlViewClientRequest;
const BLOB_ID = 'b'.repeat(64);
const BLOB_HTML = Buffer.from('<!doctype html><html><body><script type="application/json" id="bgdr-request">{}</script></body></html>');

async function withBlobApp(run: (ctx: { store: HtmlViewTokenStore; get: (url: string, method?: string) => Promise<Res>; released: () => number }) => Promise<void>): Promise<void> {
  const store = new HtmlViewTokenStore();
  let released = 0;
  const blobs = {
    openRoomFile: async (roomId: string, fileId: string): Promise<Record<string, unknown>> => (roomId === BLOB_ROOM && fileId === BLOB_ID
      ? { ok: true, size: BLOB_HTML.length, read: () => Readable.from([BLOB_HTML]), release: () => { released += 1; } }
      : { ok: false, code: 'FILE_NOT_FOUND' }),
  };
  const auth: RequestHandler = (_req, _res, next) => next();
  const routes = createHtmlViewRoutes({} as FileService, store, { auth, blobs, isInstallationFile: async () => false });
  const app = express();
  app.use(createSecurityHeadersMiddleware({ enableHSTS: true }));
  app.use('/api/html-view', routes.viewRouter);
  await withLocalHttpServer(app, async (fixture) => {
    const get = (url: string, method = 'GET') => new Promise<Res>((resolve, reject) => {
      const req = request({ socketPath: fixture.endpoint, agent: false, method, path: url }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    await run({ store, get, released: () => released });
  });
}

test('FR-MSG-039 AC-3: a blob-source token answers its one document with nosniff, the sandbox CSP and a CSP that reaches no network', async () => {
  await withBlobApp(async ({ store, get, released }) => {
    assert.equal(HTML_VIEW_BLOB_PATH, 'decision.html');
    const token = store.issue({ kind: 'blob', userId: 'u', roomId: BLOB_ROOM, id: BLOB_ID }, NO_ADDRESS);
    const res = await get(`/api/html-view/${token}/${HTML_VIEW_BLOB_PATH}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.equals(BLOB_HTML), true);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['content-security-policy'], HTML_VIEW_BLOB_CSP);
    assert.equal(HTML_VIEW_BLOB_CSP, `${SANDBOX}; frame-ancestors 'self'; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'`);
    assert.equal(res.headers['x-frame-options'], undefined);
    // The client may have the whole body before the route's own cleanup runs.
    for (let i = 0; i < 100 && released() === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(released(), 1, 'the opened file is released');
  });
});

test('FR-MSG-039 AC-3: any other path under a blob-source token is 404, and a file that is gone is 404', async () => {
  await withBlobApp(async ({ store, get }) => {
    const token = store.issue({ kind: 'blob', userId: 'u', roomId: BLOB_ROOM, id: BLOB_ID }, NO_ADDRESS);
    for (const tail of ['', '/', '/style.css', '/sub/decision.html', '/decision.html/x', '/..%2Fdecision.html']) {
      const res = await get(`/api/html-view/${token}${tail}`);
      assert.equal(res.status, 404, tail);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', tail);
      assert.equal(res.body.includes('bgdr-request'), false, tail);
    }
    const gone = store.issue({ kind: 'blob', userId: 'u', roomId: BLOB_ROOM, id: 'c'.repeat(64) }, NO_ADDRESS);
    assert.equal((await get(`/api/html-view/${gone}/${HTML_VIEW_BLOB_PATH}`)).status, 404);
  });
});

test('SEC-BGSTAB-008 AC-7: a link asked for before a password change is not issued after it', async () => {
  await withApp(async ({ cwd, send, store, checks }) => {
    await seedSite(cwd);
    checks.before = () => store.clear(); // the password changes while the file is being checked
    const res = await send('POST', `/api/sessions/${SESSION}/files/html-view`, { body: { path: 'index.htm' } });
    assert.equal(res.status, 401, res.body.toString());
    assert.equal(json(res).token, undefined);
  });
});

test('SEC-BGSTAB-007 AC-8: the page address opens nothing on another device; the tab learns there that it needs a new token', async () => {
  await withApp(async ({ cwd, send, issue }) => {
    await seedSite(cwd);
    const { url, baseUrl, token } = await issue('report/보고서 1.html');
    const other = '192.168.0.11';
    for (const target of [url, `${url}?draft=1`, `${baseUrl}assets/a.js`]) {
      const res = await send('GET', target, { user: null, address: other });
      assert.equal(res.status, 404, target);
      assert.equal(code(res), 'HTML_VIEW_TOKEN_INVALID');
    }
    const own = `/api/sessions/${SESSION}/files/html-view/${token}`;
    assert.equal(code(await send('GET', `${own}/resources`, { address: other })), 'HTML_VIEW_TOKEN_INVALID');
    assert.equal(code(await send('PUT', `${own}/draft`, { address: other, raw: { data: Buffer.from('x'), type: 'text/plain' } })), 'HTML_VIEW_TOKEN_INVALID');
    assert.deepEqual(json(await send('GET', `${own}/resources`)).entries, [], 'the refused requests are not in the list');
    // A sandboxed page asks for its fonts and module scripts with the opaque origin.
    assert.equal((await send('GET', `${baseUrl}assets/f.woff2`, { user: null, dest: 'font', origin: 'null' })).status, 200);
    assert.equal((await send('GET', url, { user: null, address: '::ffff:192.168.0.10' })).status, 200);
    assert.equal((await send('DELETE', `/api/html-view/${token}`, { address: other })).status, 204, 'the login that asked for it may still end it');
  });
});
