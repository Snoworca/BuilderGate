// SEC-GIT-001, FR-GIT-001..008, FR-GIT-015..018, FR-GIT-022, FR-GIT-024, REL-GIT-001 AC-4/AC-7, SEC-GIT-002 AC-1/AC-3: the git routes over real HTTP on real repositories.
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
import { addSubmodule, initBare, initRepo, repoAt, tempRoot, type TestRepo } from '../services/git/testRepo.js';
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

// @req FR-GIT-015 AC-2, FR-GIT-016 AC-2, FR-GIT-017 AC-3, FR-GIT-018 AC-5, FR-GIT-018 AC-7, REL-GIT-001 AC-7, SEC-GIT-002 AC-3
test('FR-GIT-015 ~ FR-GIT-018: branch reads take GET; create, switch, delete and restore take POST and answer a job id', async (t) => {
  const { r, sha } = sample(t);
  await withService({ s1: r.dir }, async (_service, call) => {
    const list = await call('GET', '/api/sessions/s1/git/branches');
    assert.deepEqual([list.status, list.body.local.map((b: { name: string }) => b.name)], [200, ['main']]);
    const made = await call('POST', '/api/sessions/s1/git/branches', { name: 'feat', start: sha, startSha: sha, head: sha });
    assert.equal(made.status, 200);
    const madeSt = await settled(call, `/api/sessions/s1/git/jobs/${made.body.jobId}`);
    assert.deepEqual([madeSt.body.kind, madeSt.body.state, madeSt.body.result.branch], ['branch-create', 'succeeded', 'feat']);
    const check = await call('GET', '/api/sessions/s1/git/branches/switch-check?ref=refs/heads/feat');
    assert.deepEqual([check.status, check.body.changes.total], [200, 1]);
    const sw = await call('POST', '/api/sessions/s1/git/branches/switch', { ref: 'refs/heads/feat', sha, head: sha, token: check.body.token, mode: 'carry' });
    const swSt = await settled(call, `/api/sessions/s1/git/jobs/${sw.body.jobId}`);
    assert.deepEqual([swSt.body.state, swSt.body.result.branch], ['succeeded', 'feat'], JSON.stringify(swSt.body));
    const delCheck = await call('GET', '/api/sessions/s1/git/branches/delete-check?name=main');
    assert.deepEqual([delCheck.status, delCheck.body.unique], [200, 0]);
    const del = await call('POST', '/api/sessions/s1/git/branches/delete', { name: 'main', sha, unique: 0, head: sha });
    const delSt = await settled(call, `/api/sessions/s1/git/jobs/${del.body.jobId}`);
    assert.deepEqual([delSt.body.state, delSt.body.result], ['succeeded', { branch: 'main', sha, upstream: null }]);
    const back = await call('POST', '/api/sessions/s1/git/branches/restore', { name: 'main', sha, head: sha, upstream: null });
    const backSt = await settled(call, `/api/sessions/s1/git/jobs/${back.body.jobId}`);
    assert.deepEqual([backSt.body.state, r.git('rev-parse', 'refs/heads/main').trim()], ['succeeded', sha]);
    const current = await call('GET', '/api/sessions/s1/git/branches/delete-check?name=feat');
    assert.deepEqual([current.status, current.body.error.code], [409, 'BRANCH_IS_CURRENT']);
    const wt = path.join(path.dirname(r.dir), 'wt');
    r.git('worktree', 'add', '-q', wt, '-b', 'wtb');
    const elsewhere = await call('GET', '/api/sessions/s1/git/branches/delete-check?name=wtb');
    assert.deepEqual([elsewhere.status, elsewhere.body.error.code], [409, 'BRANCH_CHECKED_OUT']);
    assert.ok(elsewhere.body.error.data.worktree, 'the screen shows the worktree path (FR-GIT-018 AC-1)');
    for (const p of ['/api/sessions/s1/git/branches/switch', '/api/sessions/s1/git/branches/delete', '/api/sessions/s1/git/branches/restore']) {
      assert.equal((await call('GET', p)).status, 404, `no GET route writes: ${p}`);
    }
  });
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: branch request bodies and queries are checked before any job starts', async (t) => {
  const { r, sha } = sample(t);
  await withService({ s1: r.dir }, async (_service, call) => {
    const create = { name: 'x', start: sha, startSha: sha, head: sha };
    const sw = { ref: 'refs/heads/main', sha, head: sha, token: '0123456789abcdef0123', mode: 'carry' };
    const del = { name: 'main', sha, unique: 0, head: sha };
    const restore = { name: 'main', sha, head: sha, upstream: null };
    const bad: Array<[string, string, unknown]> = [
      ['POST', '/api/sessions/s1/git/branches', {}],
      ['POST', '/api/sessions/s1/git/branches', { ...create, name: 5 }],
      ['POST', '/api/sessions/s1/git/branches', { ...create, name: 'a\nb' }],
      ['POST', '/api/sessions/s1/git/branches', { ...create, start: '--orphan' }],
      ['POST', '/api/sessions/s1/git/branches', { ...create, start: 'refs/tags/v1' }],
      ['POST', '/api/sessions/s1/git/branches', { ...create, start: sha.slice(0, 7) }],
      ['POST', '/api/sessions/s1/git/branches', { ...create, startSha: 'HEAD' }],
      ['POST', '/api/sessions/s1/git/branches', { ...create, head: 'main' }],
      ['POST', '/api/sessions/s1/git/branches', { ...create, switch: { token: 'x', mode: 'carry' } }],
      ['POST', '/api/sessions/s1/git/branches', { ...create, switch: { token: sw.token, mode: 'force' } }],
      ['POST', '/api/sessions/s1/git/branches/switch', { ...sw, ref: 'main' }],
      ['POST', '/api/sessions/s1/git/branches/switch', { ...sw, ref: '--detach' }],
      ['POST', '/api/sessions/s1/git/branches/switch', { ...sw, sha: undefined }],
      ['POST', '/api/sessions/s1/git/branches/switch', { ...sw, token: undefined }],
      ['POST', '/api/sessions/s1/git/branches/switch', { ...sw, mode: 'discard' }],
      ['POST', '/api/sessions/s1/git/branches/delete', { ...del, name: '-D' }],
      ['POST', '/api/sessions/s1/git/branches/delete', { ...del, unique: -1 }],
      ['POST', '/api/sessions/s1/git/branches/delete', { ...del, unique: '0' }],
      ['POST', '/api/sessions/s1/git/branches/restore', { ...restore, upstream: 'origin' }],
      ['POST', '/api/sessions/s1/git/branches/restore', { ...restore, upstream: { remote: 1, merge: 'refs/heads/main' } }],
      ['GET', '/api/sessions/s1/git/branches/switch-check?ref=--all', undefined],
      ['GET', '/api/sessions/s1/git/branches/switch-check?ref=refs/heads/main&ref=refs/heads/x', undefined],
      ['GET', '/api/sessions/s1/git/branches/delete-check', undefined],
      ['GET', '/api/sessions/s1/git/branches/delete-check?name=-x', undefined],
    ];
    for (const [method, p, body] of bad) {
      const res = await call(method, p, body);
      assert.deepEqual([res.status, res.body?.error?.code], [400, 'INVALID_INPUT'], `${method} ${p} ${JSON.stringify(body)}`);
    }
    assert.equal(r.git('for-each-ref', '--format=%(refname)', 'refs/heads').trim(), 'refs/heads/main', 'nothing was written');
  });
});

// @req SEC-GIT-002 AC-1, FR-GIT-016 AC-3, FR-GIT-017 AC-4, FR-GIT-017 AC-6, FR-GIT-017 AC-9, FR-GIT-018 AC-1
test('FR-GIT-016 ~ FR-GIT-018: branch errors answer their own status', () => {
  assert.deepEqual(
    [GIT_ERROR_STATUS.GIT_TOO_OLD, GIT_ERROR_STATUS.BRANCH_NAME_INVALID, GIT_ERROR_STATUS.BRANCH_EXISTS, GIT_ERROR_STATUS.BRANCH_NAME_CONFLICT,
      GIT_ERROR_STATUS.BRANCH_NOT_FOUND, GIT_ERROR_STATUS.BRANCH_CHECKED_OUT, GIT_ERROR_STATUS.BRANCH_IS_CURRENT, GIT_ERROR_STATUS.OPERATION_IN_PROGRESS,
      GIT_ERROR_STATUS.CONFLICTED_FILES, GIT_ERROR_STATUS.WOULD_OVERWRITE, GIT_ERROR_STATUS.STASH_SUBMODULES, GIT_ERROR_STATUS.STASH_FAILED],
    [503, 400, 409, 409, 404, 409, 409, 409, 409, 409, 409, 409],
  );
});

// @req FR-GIT-022 AC-3, FR-GIT-022 AC-5, FR-GIT-022 AC-6, FR-GIT-022 AC-9, REL-GIT-001 AC-7, SEC-GIT-002 AC-1, SEC-GIT-002 AC-3
test('FR-GIT-022: the remote delete check takes GET; delete, restore and the remote-tracking cleanup take POST and answer a job id; inputs are checked first', async (t) => {
  const { r, sha } = sample(t);
  const remote = initBare(path.join(path.dirname(r.dir), 'remote.git'));
  r.git('remote', 'add', 'origin', remote.replace(/\\/g, '/'));
  r.git('push', '-q', 'origin', 'main', 'HEAD:refs/heads/feat');
  const ref = 'refs/remotes/origin/feat';
  const base = '/api/sessions/s1/git/branches/';
  await withService({ s1: r.dir }, async (_service, call) => {
    const check = await call('GET', base + 'remote-delete-check?ref=' + ref);
    assert.deepEqual([check.status, check.body.remote, check.body.name, check.body.sha, check.body.unique], [200, 'origin', 'feat', sha, 0]);
    const del = await call('POST', base + 'remote-delete', { ref, sha, head: sha });
    assert.equal(del.status, 200);
    const delSt = await settled(call, '/api/sessions/s1/git/jobs/' + del.body.jobId);
    assert.deepEqual([delSt.body.kind, delSt.body.state, delSt.body.result], ['remote-branch-delete', 'succeeded', { remote: 'origin', branch: 'feat', sha }]);
    const back = await call('POST', base + 'remote-restore', { ref, sha, head: sha });
    const backSt = await settled(call, '/api/sessions/s1/git/jobs/' + back.body.jobId);
    assert.deepEqual([backSt.body.kind, backSt.body.state], ['remote-branch-restore', 'succeeded'], JSON.stringify(backSt.body));
    repoAt(remote).git('update-ref', '-d', 'refs/heads/feat');
    const gone = await call('POST', base + 'remote-delete', { ref, sha, head: sha });
    const goneSt = await settled(call, '/api/sessions/s1/git/jobs/' + gone.body.jobId);
    assert.deepEqual([goneSt.body.state, goneSt.body.error.code, goneSt.body.error.data.trackingRef], ['failed', 'REMOTE_GONE', ref]);
    const prune = await call('POST', base + 'remote-prune', { ref, sha, head: sha });
    const pruneSt = await settled(call, '/api/sessions/s1/git/jobs/' + prune.body.jobId);
    assert.deepEqual([pruneSt.body.kind, pruneSt.body.state], ['remote-branch-prune', 'succeeded']);
    assert.equal(r.gitMayFail('rev-parse', '-q', '--verify', ref).trim(), '');
    for (const p of ['remote-delete', 'remote-restore', 'remote-prune']) {
      assert.equal((await call('GET', base + p)).status, 404, 'no GET route writes: ' + p);
    }
    const body = { ref, sha, head: sha };
    const bad: Array<[string, string, unknown]> = [
      ['GET', base + 'remote-delete-check', undefined],
      ['GET', base + 'remote-delete-check?ref=refs/heads/main', undefined],
      ['GET', base + 'remote-delete-check?ref=--all', undefined],
      ['GET', base + 'remote-delete-check?ref=' + ref + '&ref=' + ref, undefined],
      ['POST', base + 'remote-delete', { ...body, ref: 'refs/heads/feat' }],
      ['POST', base + 'remote-delete', { ...body, ref: 'origin/feat' }],
      ['POST', base + 'remote-delete', { ...body, ref: 'refs/remotes/origin/a b' }],
      ['POST', base + 'remote-delete', { ...body, sha: sha.slice(0, 7) }],
      ['POST', base + 'remote-delete', { ...body, head: 'main' }],
      ['POST', base + 'remote-restore', { ...body, sha: 'HEAD' }],
      ['POST', base + 'remote-prune', { ...body, ref: undefined }],
    ];
    for (const [method, p, b] of bad) {
      const res = await call(method, p, b);
      assert.deepEqual([res.status, res.body?.error?.code], [400, 'INVALID_INPUT'], method + ' ' + p + ' ' + JSON.stringify(b));
    }
  });
});

// @req FR-GIT-022 AC-2, FR-GIT-022 AC-6, FR-GIT-022 AC-7
test('FR-GIT-022: remote branch errors answer their own status', () => {
  assert.deepEqual(
    [GIT_ERROR_STATUS.REMOTE_DEFAULT_BRANCH, GIT_ERROR_STATUS.REMOTE_DEFAULT_UNKNOWN, GIT_ERROR_STATUS.REMOTE_AUTH_FAILED, GIT_ERROR_STATUS.REMOTE_PERMISSION_DENIED,
      GIT_ERROR_STATUS.REMOTE_REJECTED, GIT_ERROR_STATUS.REMOTE_CHANGED, GIT_ERROR_STATUS.REMOTE_GONE, GIT_ERROR_STATUS.REMOTE_BRANCH_ALIAS, GIT_ERROR_STATUS.REMOTE_PARTIAL],
    [409, 502, 502, 502, 409, 409, 409, 409, 502],
  );
});

// @req FR-GIT-019 AC-1, FR-GIT-019 AC-3, FR-GIT-019 AC-4, FR-GIT-020 AC-1, FR-GIT-020 AC-4, FR-GIT-020 AC-7, FR-GIT-023 AC-7
test('FR-GIT-019, FR-GIT-020 AC-4: the tree and its states take GET (rescan=1 finds again); the reads and branch routes act on the node given as repo', { timeout: 120_000 }, async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const lib = initRepo(path.join(root, 'lib'));
  const libHead = lib.commit('lib', { 'l.txt': 'l\n' });
  const p = initRepo(path.join(root, 'p'));
  p.commit('one', { 'a.txt': 'a\n' });
  const one = addSubmodule(p, lib.dir, 'one');
  p.commit('sub');
  one.git('switch', '-q', '-c', 'topic');
  const topic = one.commit('topic', { 't.txt': 't\n' });
  one.write('l.txt', 'changed\n');
  await withService({ s1: p.dir }, async (_service, call) => {
    const api = '/api/sessions/s1/git';
    const tree = await call('GET', `${api}/repos`);
    assert.equal(tree.status, 200);
    assert.deepEqual(tree.body.nodes.map((n: any) => [n.path, n.kind, n.condition]), [['one', 'submodule', 'ready']]);
    const laterHead = initRepo(path.join(p.dir, 'later')).commit('l');
    assert.deepEqual((await call('GET', `${api}/repos`)).body.nodes.map((n: any) => n.path), ['one'], 'kept');
    assert.deepEqual((await call('GET', `${api}/repos?rescan=1`)).body.nodes.map((n: any) => n.path), ['later', 'one']);
    const state = await call('GET', `${api}/repos/state`);
    assert.equal(state.status, 200);
    assert.deepEqual(state.body.nodes.map((n: any) => [n.path, n.head]), [['later', laterHead], ['one', topic]]);

    const q = 'repo=one';
    assert.equal((await call('GET', `${api}/summary?${q}`)).body.head, topic);
    assert.equal((await call('GET', `${api}/summary`)).body.branch, 'main', 'without repo: the session repository');
    assert.deepEqual((await call('GET', `${api}/status?${q}`)).body.files.map((f: any) => f.path), ['l.txt']);
    assert.equal((await call('GET', `${api}/log?${q}`)).body.commits[0].sha, topic);
    assert.equal((await call('GET', `${api}/commit/${libHead}?${q}`)).body.message, 'lib');
    assert.equal((await call('GET', `${api}/commit/${libHead}`)).status, 404, 'not a commit of the session repository');
    assert.match(JSON.stringify((await call('GET', `${api}/diff?src=unstaged&path=l.txt&${q}`)).body.hunks), /changed/);
    assert.deepEqual((await call('GET', `${api}/compare?${q}`)).body.commits, [topic]);
    assert.deepEqual((await call('GET', `${api}/branches?${q}`)).body.local.map((b: any) => b.name), ['main', 'topic']);
    assert.equal((await call('GET', `${api}/branches/switch-check?ref=refs/heads/main&${q}`)).status, 200);
    assert.equal((await call('GET', `${api}/branches/delete-check?name=main&${q}`)).status, 200);
    const made = await call('POST', `${api}/branches`, { name: 'sub-x', start: topic, startSha: topic, head: topic, repo: 'one' });
    assert.equal(made.status, 200);
    assert.equal((await settled(call, `${api}/jobs/${made.body.jobId}`)).body.state, 'succeeded');
    assert.equal(one.git('rev-parse', 'refs/heads/sub-x').trim(), topic);
    assert.equal(p.gitMayFail('rev-parse', '--verify', '-q', 'refs/heads/sub-x').trim(), '', 'not in the session repository');
  });
});

// @req FR-GIT-020 AC-4, FR-GIT-020 AC-7
test('FR-GIT-020 AC-4, AC-7: every read and branch route hands repo to the service; a node the tree does not hold answers 404 REPO_NODE_NOT_FOUND', async (t) => {
  const { r, sha } = sample(t);
  await withService({ s1: r.dir }, async (_service, call) => {
    const api = '/api/sessions/s1/git';
    const q = 'repo=nope';
    const gets = [`summary?${q}`, `status?${q}`, `log?${q}`, `commit/${sha}?${q}`, `diff?src=unstaged&path=a.txt&${q}`, `compare?${q}`,
      `branches?${q}`, `branches/switch-check?ref=refs/heads/main&${q}`, `branches/delete-check?name=main&${q}`,
      `branches/remote-delete-check?ref=refs/remotes/origin/main&${q}`];
    for (const p of gets) {
      const res = await call('GET', `${api}/${p}`);
      assert.deepEqual([res.status, res.body?.error?.code], [404, 'REPO_NODE_NOT_FOUND'], p);
    }
    const remote = { ref: 'refs/remotes/origin/main', sha, head: sha, repo: 'nope' };
    const posts: Array<[string, unknown]> = [
      ['branches', { name: 'x', start: sha, startSha: sha, head: sha, repo: 'nope' }],
      ['branches/switch', { ref: 'refs/heads/main', sha, head: sha, token: '0123456789abcdef0123', mode: 'carry', repo: 'nope' }],
      ['branches/delete', { name: 'main', sha, unique: 0, head: sha, repo: 'nope' }],
      ['branches/restore', { name: 'main', sha, head: sha, upstream: null, repo: 'nope' }],
      ['branches/remote-delete', remote], ['branches/remote-restore', remote], ['branches/remote-prune', remote],
    ];
    for (const [p, body] of posts) {
      const res = await call('POST', `${api}/${p}`, body);
      assert.deepEqual([res.status, res.body?.error?.code], [404, 'REPO_NODE_NOT_FOUND'], p);
    }
  });
});

// @req SEC-GIT-002 AC-1, FR-GIT-020 AC-4
test('SEC-GIT-002 AC-1: repo is a path inside the session repository, checked before any git runs', async (t) => {
  const { r, sha } = sample(t);
  await withService({ s1: r.dir }, async (_service, call) => {
    const api = '/api/sessions/s1/git';
    for (const v of ['', '/etc', 'C:/x', 'a\\b', '../x', 'a/../../x', '-x', 'x\0y', 'a'.repeat(5000)]) {
      for (const p of ['summary', 'status', 'log', 'branches']) {
        const res = await call('GET', `${api}/${p}?repo=${encodeURIComponent(v)}`);
        assert.deepEqual([res.status, res.body?.error?.code], [400, 'INVALID_INPUT'], `${p} ${JSON.stringify(v.slice(0, 20))}`);
      }
    }
    const twice = await call('GET', `${api}/summary?repo=a&repo=b`);
    assert.deepEqual([twice.status, twice.body?.error?.code], [400, 'INVALID_INPUT']);
    for (const v of [5, '', '../x', ['a'], null]) {
      const res = await call('POST', `${api}/branches`, { name: 'x', start: sha, startSha: sha, head: sha, repo: v });
      assert.deepEqual([res.status, res.body?.error?.code], [400, 'INVALID_INPUT'], JSON.stringify(v));
    }
    assert.equal(r.git('for-each-ref', '--format=%(refname)', 'refs/heads').trim(), 'refs/heads/main', 'nothing was written');
  });
});

// @req FR-GIT-020 AC-5, FR-GIT-023 AC-1
test('FR-GIT-020 AC-5, FR-GIT-023 AC-1: a node that is gone answers 404, a write on a read-only one 409', () => {
  assert.deepEqual([GIT_ERROR_STATUS.REPO_NODE_NOT_FOUND, GIT_ERROR_STATUS.REPO_READ_ONLY], [404, 409]);
});

// @req FR-GIT-024 AC-1, FR-GIT-024 AC-2, FR-GIT-024 AC-4, FR-GIT-024 AC-8, REL-GIT-001 AC-7, SEC-GIT-002 AC-1, SEC-GIT-002 AC-3
test('FR-GIT-024: the submodule check takes GET; the update takes POST and answers a job id; inputs are checked first', { timeout: 120_000 }, async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const lib = initRepo(path.join(root, 'lib'));
  const libHead = lib.commit('lib', { 'l.txt': 'l\n' });
  const p = initRepo(path.join(root, 'p'));
  p.commit('one', { 'a.txt': 'a\n' });
  const one = addSubmodule(p, lib.dir, 'one');
  p.commit('sub');
  const moved = one.commit('moved', { 'm.txt': 'm\n' });
  await withService({ s1: p.dir }, async (_service, call) => {
    const api = '/api/sessions/s1/git/submodules';
    const all = await call('GET', `${api}/check?all=1`);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.deepEqual(all.body.targets.map((x: any) => [x.path, x.condition, x.recorded, x.head, x.branch]), [['one', 'ready', libHead, moved, 'main']]);
    const node = await call('GET', `${api}/check?repo=one`);
    assert.deepEqual([node.status, node.body.repo, node.body.targets.length], [200, '', 1]);
    const up = await call('POST', `${api}/update`, { all: false, recursive: true, token: node.body.token, repo: 'one' });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const st = await settled(call, `/api/sessions/s1/git/jobs/${up.body.jobId}`);
    assert.deepEqual([st.body.kind, st.body.state, st.body.result?.submodules.map((r: any) => [r.path, r.outcome, r.branch])], ['submodule-update', 'succeeded', [['one', 'success', 'main']]], JSON.stringify(st.body));
    assert.deepEqual([st.body.done, st.body.total], [1, 1]);
    assert.equal(one.git('rev-parse', 'HEAD').trim(), libHead);
    assert.equal(one.git('rev-parse', 'refs/heads/main').trim(), moved, 'the branch stays');
    assert.equal((await call('GET', `${api}/update`)).status, 404, 'no GET route writes');
    const gone = await call('GET', `${api}/check?repo=nope`);
    assert.deepEqual([gone.status, gone.body?.error?.code], [404, 'REPO_NODE_NOT_FOUND']);
    const goneUp = await call('POST', `${api}/update`, { all: false, recursive: false, token: node.body.token, repo: 'nope' });
    assert.deepEqual([goneUp.status, goneUp.body?.error?.code], [404, 'REPO_NODE_NOT_FOUND']);
    const body = { all: true, recursive: false, token: all.body.token };
    const bad: Array<[string, string, unknown]> = [
      ['GET', `${api}/check`, undefined],
      ['GET', `${api}/check?repo=../x`, undefined],
      ['GET', `${api}/check?repo=a&repo=b`, undefined],
      ['POST', `${api}/update`, { ...body, all: 'yes' }],
      ['POST', `${api}/update`, { ...body, all: undefined }],
      ['POST', `${api}/update`, { ...body, recursive: 1 }],
      ['POST', `${api}/update`, { ...body, recursive: undefined }],
      ['POST', `${api}/update`, { ...body, token: 'abc' }],
      ['POST', `${api}/update`, { ...body, token: undefined }],
      ['POST', `${api}/update`, { ...body, repo: '../x' }],
      ['POST', `${api}/update`, { ...body, all: false }],
    ];
    for (const [method, url, b] of bad) {
      const res = await call(method, url, b);
      assert.deepEqual([res.status, res.body?.error?.code], [400, 'INVALID_INPUT'], method + ' ' + url + ' ' + JSON.stringify(b));
    }
  });
});

// @req FR-GIT-024 AC-3, FR-GIT-024 AC-4, FR-GIT-024 AC-8, FR-GIT-019 AC-5
test('FR-GIT-024, FR-GIT-019 AC-5: a node not fully fetched and the reasons of a submodule answer 409', () => {
  assert.deepEqual(
    [GIT_ERROR_STATUS.REPO_NODE_INCOMPLETE, GIT_ERROR_STATUS.SUBMODULE_CHANGES, GIT_ERROR_STATUS.SUBMODULE_UPDATE_NONE, GIT_ERROR_STATUS.SUBMODULE_UNREACHABLE,
      GIT_ERROR_STATUS.SUBMODULE_COMMIT_MISSING, GIT_ERROR_STATUS.SUBMODULE_NOT_UPDATED],
    [409, 409, 409, 409, 409, 409],
  );
});
