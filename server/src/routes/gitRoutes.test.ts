// SEC-GIT-001, FR-GIT-001..008, REL-GIT-001 AC-4/AC-7, SEC-GIT-002 AC-3: the git routes over real HTTP on real repositories.
// Run: cwd=server/, npm run test:git
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createGitRoutes, GIT_ERROR_STATUS } from './gitRoutes.js';
import { GitService } from '../services/git/GitService.js';
import { createGitRunner } from '../services/git/gitRunner.js';
import { initRepo, tempRoot, type TestRepo } from '../services/git/testRepo.js';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';

async function withRoutes(cwd: string, run: (get: (p: string) => Promise<{ status: number; body: any }>) => Promise<void>) {
  const service = new GitService({
    sessions: { getLastCwd: (id) => (id === 's1' ? cwd : null), getSessionLaunchCommand: () => 'powershell.exe' },
    runGit: createGitRunner(),
  });
  const app = express();
  app.use('/api/sessions', createGitRoutes(service));
  await withLocalHttpServer(app, async (fx) => {
    await run(async (p) => {
      const r = await fx.request({ method: 'GET', path: p });
      return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
    });
  });
}

function sample(t: { after: (f: () => void) => void }): { r: TestRepo; sha: string } {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one', { 'a.txt': 'a\n' });
  const sha = r.commit('two', { 'a.txt': 'a\nb\n' });
  r.write('a.txt', 'a\nb\nc\n');
  return { r, sha };
}

// @req FR-GIT-001
test('FR-GIT-001..007: every route answers for a repository session', async (t) => {
  const { r, sha } = sample(t);
  await withRoutes(r.dir, async (get) => {
    const summary = await get('/api/sessions/s1/git/summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.body.repo, true);
    assert.equal(summary.body.counts.unstaged, 1);
    const status = await get('/api/sessions/s1/git/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.files[0].path, 'a.txt');
    const log = await get('/api/sessions/s1/git/log?scope=head&limit=1');
    assert.equal(log.status, 200);
    assert.equal(log.body.commits[0].sha, sha);
    assert.equal(log.body.hasMore, true);
    const commit = await get(`/api/sessions/s1/git/commit/${sha}`);
    assert.equal(commit.status, 200);
    assert.deepEqual(commit.body.files.map((f: { path: string }) => f.path), ['a.txt']);
    const diff = await get('/api/sessions/s1/git/diff?src=unstaged&path=a.txt');
    assert.equal(diff.status, 200);
    assert.ok(diff.body.hunks.length > 0);
    const cmp = await get('/api/sessions/s1/git/compare');
    assert.equal(cmp.status, 404);
    assert.equal(cmp.body.error.code, 'BASE_NOT_FOUND');
  });
});

// @req SEC-GIT-001
test('SEC-GIT-001: inputs are validated before git runs', async (t) => {
  const { r } = sample(t);
  await withRoutes(r.dir, async (get) => {
    const bad: Array<[string, string]> = [
      ['/api/sessions/s1/git/log?scope=everything', 'INVALID_INPUT'],
      ['/api/sessions/s1/git/log?limit=abc', 'INVALID_INPUT'],
      ['/api/sessions/s1/git/log?after=--all', 'INVALID_INPUT'],
      ['/api/sessions/s1/git/commit/--output=x', 'INVALID_INPUT'],
      ['/api/sessions/s1/git/diff?src=nope&path=a.txt', 'INVALID_INPUT'],
      ['/api/sessions/s1/git/diff?src=unstaged', 'PATH_OUTSIDE_REPO'],
      ['/api/sessions/s1/git/diff?src=unstaged&path=../x', 'PATH_OUTSIDE_REPO'],
      ['/api/sessions/s1/git/diff?src=unstaged&path=-x', 'PATH_OUTSIDE_REPO'],
      ['/api/sessions/s1/git/diff?src=unstaged&path=a.txt&origPath=../y', 'PATH_OUTSIDE_REPO'],
      ['/api/sessions/s1/git/diff?src=commit&path=a.txt', 'INVALID_INPUT'],
    ];
    for (const [p, code] of bad) {
      const res = await get(p);
      assert.equal(res.status, 400, p);
      assert.equal(res.body.error.code, code, p);
    }
    const missing = await get('/api/sessions/nope/git/summary');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'SESSION_NOT_FOUND');
    const unknownSha = await get('/api/sessions/s1/git/commit/0123456789abcdef');
    assert.equal(unknownSha.body.error.code, 'COMMIT_NOT_FOUND');
  });
});

// @req SEC-GIT-001
test('SEC-GIT-001: fsmonitor, external diff and textconv set by the repository do not run; a clean filter does (residual risk)', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  const marker = (name: string) => path.join(r.dir, `${name}.marker`);
  const script = (name: string, body: string) => {
    r.write(`.hooks/${name}.sh`, `#!/bin/sh\necho x > "${marker(name).replace(/\\/g, '/')}"\n${body}\n`);
    return `sh ${path.join(r.dir, '.hooks', `${name}.sh`).replace(/\\/g, '/')}`;
  };
  r.write('.gitattributes', '*.txt diff=marker\n*.dat filter=mark\n');
  r.commit('init', { 'a.txt': 'a\n', 'b.dat': 'b\n' });
  r.git('config', 'core.fsmonitor', script('fsmonitor', 'exit 1'));
  r.git('config', 'diff.external', script('external', 'exit 0'));
  r.git('config', 'diff.marker.textconv', script('textconv', 'cat "$1"'));
  r.git('config', 'filter.mark.clean', script('clean', 'cat'));
  r.write('a.txt', 'a\nchanged\n');
  r.write('b.dat', 'b\nchanged\n');

  // Control: plain git runs what the repository configured.
  r.gitMayFail('status');
  r.gitMayFail('diff');
  r.gitMayFail('diff', '--no-ext-diff', '--textconv', '--', 'a.txt');
  const control = ['fsmonitor', 'external', 'textconv', 'clean'].filter((n) => existsSync(marker(n)));
  for (const n of ['fsmonitor', 'external', 'textconv', 'clean']) rmSync(marker(n), { force: true });
  r.gitMayFail('update-index', '--really-refresh');
  for (const n of ['fsmonitor', 'external', 'textconv', 'clean']) rmSync(marker(n), { force: true });
  r.write('a.txt', 'a\nchanged again\n');
  r.write('b.dat', 'b\nchanged again\n');

  await withRoutes(r.dir, async (get) => {
    assert.equal((await get('/api/sessions/s1/git/summary')).status, 200);
    assert.equal((await get('/api/sessions/s1/git/status')).status, 200);
    assert.equal((await get('/api/sessions/s1/git/diff?src=unstaged&path=a.txt')).status, 200);
    assert.equal((await get('/api/sessions/s1/git/diff?src=unstaged&path=b.dat')).status, 200);
  });
  for (const n of ['fsmonitor', 'external', 'textconv']) {
    assert.ok(control.includes(n), `control: plain git must run the configured ${n} (otherwise this check proves nothing); ran: ${control.join(', ')}`);
    assert.equal(existsSync(marker(n)), false, `${n} must not run`);
  }
  // Measured residual risk: status normalises the working tree file through the clean filter.
  assert.equal(existsSync(marker('clean')), true, 'the clean filter runs (documented residual risk, SEC-GIT-001 AC-3)');
});

type Call = (method: string, p: string, body?: unknown) => Promise<{ status: number; body: any }>;

async function withService(cwds: Record<string, string>, run: (service: GitService, call: Call) => Promise<void>) {
  const service = new GitService({
    sessions: { getLastCwd: (id) => cwds[id] ?? null, getSessionLaunchCommand: () => 'powershell.exe' },
    runGit: createGitRunner(),
  });
  const app = express();
  app.use(express.json());
  app.use('/api/sessions', createGitRoutes(service));
  await withLocalHttpServer(app, async (fx) => {
    await run(service, async (method, p, body) => {
      const r = await fx.request({
        method, path: p,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let parsed: unknown = r.body;
      try { parsed = r.body ? JSON.parse(r.body) : null; } catch { /* not JSON: Express's own 404 page */ }
      return { status: r.statusCode, body: parsed };
    });
  });
}

async function settled(call: Call, url: string): Promise<{ status: number; body: any }> {
  for (let i = 0; ; i += 1) {
    const res = await call('GET', url);
    if (res.body?.state !== 'running' || i > 1000) return res;
    await new Promise((r) => setTimeout(r, 10));
  }
}

// @req REL-GIT-001 AC-7
test('REL-GIT-001 AC-7: a write job is read by its id, only from the session that started it', async (t) => {
  const { r } = sample(t);
  await withService({ s1: r.dir, s2: r.dir }, async (service, call) => {
    const { jobId } = await service.startWrite('s1', { kind: 'test', confirmAbort: true, run: async () => 'ok' });
    const st = await settled(call, `/api/sessions/s1/git/jobs/${jobId}`);
    assert.equal(st.status, 200);
    assert.deepEqual([st.body.id, st.body.kind, st.body.state, st.body.result], [jobId, 'test', 'succeeded', 'ok']);
    const other = await call('GET', `/api/sessions/s2/git/jobs/${jobId}`);
    assert.deepEqual([other.status, other.body.error.code], [404, 'JOB_NOT_FOUND']);
    const none = await call('GET', '/api/sessions/s1/git/jobs/not-a-job');
    assert.deepEqual([none.status, none.body.error.code], [404, 'JOB_NOT_FOUND']);
  });
});

// @req REL-GIT-001 AC-4, SEC-GIT-002 AC-3
test('REL-GIT-001 AC-4: a local write stops over HTTP only with confirm: true; SEC-GIT-002 AC-3: the stop takes POST only', async (t) => {
  const { r } = sample(t);
  await withService({ s1: r.dir }, async (service, call) => {
    let open!: () => void;
    const gate = new Promise<void>((res) => { open = res; });
    const { jobId } = await service.startWrite('s1', { kind: 'switch', confirmAbort: true, run: async (w) => { await gate; await w.git(w.target, ['branch', 'never']); } });
    const url = `/api/sessions/s1/git/jobs/${jobId}/abort`;
    assert.equal((await call('GET', url)).status, 404, 'no GET route stops a job');
    const noConfirm = await call('POST', url);
    assert.deepEqual([noConfirm.status, noConfirm.body.error.code], [400, 'INVALID_INPUT']);
    const wrongType = await call('POST', url, { confirm: 'yes' });
    assert.deepEqual([wrongType.status, wrongType.body.error.code], [400, 'INVALID_INPUT']);
    const ok = await call('POST', url, { confirm: true });
    assert.deepEqual([ok.status, ok.body.state, ok.body.abortable], [200, 'running', false]);
    open();
    const st = await settled(call, `/api/sessions/s1/git/jobs/${jobId}`);
    assert.equal(st.body.state, 'aborted');
    assert.equal(r.gitMayFail('rev-parse', '-q', '--verify', 'refs/heads/never').trim(), '', 'nothing ran after the stop');
  });
});

// @req REL-GIT-001 AC-1, REL-GIT-001 AC-2, REL-GIT-001 AC-3, SEC-GIT-002 AC-1
test('REL-GIT-001: write errors answer their own status: busy, locked, stale and not-top-level 409; an unknown job 404', () => {
  assert.deepEqual(
    [GIT_ERROR_STATUS.REPO_BUSY, GIT_ERROR_STATUS.GIT_LOCKED, GIT_ERROR_STATUS.STALE, GIT_ERROR_STATUS.NOT_TOPLEVEL, GIT_ERROR_STATUS.JOB_NOT_FOUND],
    [409, 409, 409, 409, 404],
  );
});

// @req SEC-GIT-002 AC-3
test('SEC-GIT-002 AC-3: the git routes, write jobs included, are mounted behind authMiddleware', () => {
  const index = readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf8');
  assert.match(index, /app\.use\('\/api\/sessions', authMiddleware, createGitRoutes\(gitService\)\);/);
});
