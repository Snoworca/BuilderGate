// FR-GIT-020, FR-GIT-019 AC-6, FR-GIT-021 AC-2, SEC-GIT-002 AC-1: the Git window's reads and branch work
// on a node of the repository tree (an initialized submodule or a nested repository), on real
// repositories: which paths the server takes as a node, and the rows that lead to one.
// Run: cwd=server/, npx tsx --test src/services/git/GitService.repoTarget.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { GitService } from './GitService.js';
import { createGitRunner, GitError, type GitErrorCode, type GitTarget, type RunGit } from './gitRunner.js';
import { addSubmodule, initRepo, repoAt, tempRoot, type TestRepo } from './testRepo.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await tick(10);
  }
}
const isCode = (code: GitErrorCode) => (e: unknown) => e instanceof GitError && e.code === code;
const real = (p: string) => {
  const k = realpathSync.native(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? k.toLowerCase() : k;
};
const under = (dir: string) => (c: { cwd: string }) => {
  try { return real(c.cwd) === real(dir) || real(c.cwd).startsWith(real(dir) + '/'); } catch { return false; }
};
const head = (r: TestRepo) => r.git('rev-parse', 'HEAD').trim();

/** Every git call with the folder it ran in. */
function spyRunner() {
  const inner = createGitRunner({ wslHelper: null });
  const calls: Array<{ cwd: string; args: string[] }> = [];
  const runGit = ((target: GitTarget, args: readonly string[], opts: never) => {
    calls.push({ cwd: target.cwd, args: [...args] });
    return inner(target, args, opts);
  }) as unknown as RunGit;
  return { runGit, calls };
}

function service(cwds: Record<string, string>, runGit?: RunGit, now?: () => number) {
  return new GitService({
    sessions: { getLastCwd: (id) => cwds[id] ?? null, getSessionLaunchCommand: () => 'powershell.exe' },
    listSessionIds: () => Object.keys(cwds),
    runGit: runGit ?? createGitRunner({ wslHelper: null }),
    now,
  });
}

async function settle(svc: GitService, sessionId: string, start: Promise<{ jobId: string }>) {
  const { jobId } = await start;
  await until(() => svc.writeJob(sessionId, jobId).state !== 'running');
  return svc.writeJob(sessionId, jobId);
}

/**
 * p with libs/one (an initialized submodule), libs/two (not initialized), embedded (a gitlink no
 * .gitmodules names), nested (a nested repository), sep (nested, its git directory outside p:
 * read-only) and wt (a linked worktree of p).
 */
function fixture(t: { after: (f: () => void) => void }) {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const lib = initRepo(path.join(root, 'src-lib'));
  lib.commit('lib', { 'l.txt': 'l\n' });
  const p = initRepo(path.join(root, 'p'));
  p.commit('init', { 'x.txt': 'x\n' });
  const one = addSubmodule(p, lib.dir, 'libs/one');
  addSubmodule(p, lib.dir, 'libs/two');
  const subs = p.commit('subs');
  p.git('submodule', 'deinit', '-q', '-f', 'libs/two');
  const embedded = initRepo(path.join(p.dir, 'embedded'));
  embedded.commit('e');
  p.git('-c', 'advice.addEmbeddedRepo=false', 'add', 'embedded');
  p.git('commit', '-q', '-m', 'embedded');
  const nested = initRepo(path.join(p.dir, 'nested'));
  nested.commit('n', { 'n.txt': 'n\n' });
  p.git('init', '-q', '--separate-git-dir', path.join(root, 'sep.git'), path.join(p.dir, 'sep'));
  const sep = repoAt(path.join(p.dir, 'sep'));
  sep.commit('s');
  p.git('worktree', 'add', '-q', '-b', 'wtb', path.join(p.dir, 'wt'));
  return { root, p, one, nested, sep, subs };
}

// @req FR-GIT-020 AC-1, FR-GIT-020 AC-4
test('FR-GIT-020 AC-1, AC-4: summary, status, log, commit, diff and compare read the selected node', { timeout: 120_000 }, async (t) => {
  const { p, one, nested } = fixture(t);
  const oneHead = head(one);
  one.write('l.txt', 'changed\n');
  nested.git('switch', '-q', '-c', 'topic');
  const topic = nested.commit('topic', { 't.txt': 't\n' });
  const svc = service({ s: p.dir });
  await svc.repoTree('s');

  const sum = await svc.summary('s', 'libs/one');
  assert.ok(sum.repo);
  assert.equal(real(sum.root), real(one.dir));
  assert.equal(sum.head, oneHead);
  const parent = await svc.summary('s');
  assert.ok(parent.repo);
  assert.equal(real(parent.root), real(p.dir), 'without a node: the session repository');

  assert.deepEqual((await svc.status('s', 'libs/one')).files.map((f) => [f.path, f.area]), [['l.txt', 'unstaged']]);
  assert.equal((await svc.log('s', { scope: 'head' }, 'libs/one')).commits[0].sha, oneHead);
  assert.equal((await svc.commit('s', oneHead, 'libs/one')).message, 'lib');
  await assert.rejects(svc.commit('s', oneHead), isCode('COMMIT_NOT_FOUND'), 'not a commit of the session repository');
  assert.match(JSON.stringify((await svc.diff('s', { src: 'unstaged', path: 'l.txt' }, 'libs/one')).hunks), /changed/);
  const cmp = await svc.compare('s', { wt: false }, 'nested');
  assert.equal(cmp.base.ref, 'main');
  assert.deepEqual(cmp.commits, [topic]);
});

// @req FR-GIT-020 AC-4
test('FR-GIT-020 AC-4: the summary is asked for once and kept per session and node', { timeout: 120_000 }, async (t) => {
  const { p, one } = fixture(t);
  const spy = spyRunner();
  // A summary is kept for a second: a still clock, so a slow git does not end it.
  const svc = service({ s: p.dir }, spy.runGit, () => 1_000);
  await svc.repoTree('s');
  const statusIn = (dir: string) => spy.calls.filter((c) => c.args.includes('status') && real(c.cwd) === real(dir)).length;
  const [a, b, c] = await Promise.all([svc.summary('s', 'libs/one'), svc.summary('s', 'libs/one'), svc.summary('s')]);
  assert.equal(a, b, 'one request for the node');
  assert.notEqual(a, c);
  assert.equal(statusIn(one.dir), 1);
  assert.equal(statusIn(p.dir), 1);
  assert.equal(await svc.summary('s', 'libs/one'), a, 'kept (PERF-GIT-001 AC-6)');
  assert.equal(statusIn(one.dir), 1);
});

// @req SEC-GIT-002 AC-1, FR-GIT-020 AC-4, FR-GIT-019 AC-3, FR-GIT-019 AC-5
test('SEC-GIT-002 AC-1, FR-GIT-020 AC-4: only an initialized submodule or a nested repository of the tree is taken', { timeout: 120_000 }, async (t) => {
  const { p } = fixture(t);
  const spy = spyRunner();
  const svc = service({ s: p.dir }, spy.runGit);
  await svc.repoTree('s');
  for (const rel of ['libs/one', 'nested', 'sep']) assert.equal((await svc.summary('s', rel)).repo, true, rel);
  for (const rel of ['libs/two', 'embedded', 'wt', 'libs', 'x.txt', 'nope', 'libs/one/', './nested', 'nested/..', '../p']) {
    await assert.rejects(svc.summary('s', rel), isCode('REPO_NODE_NOT_FOUND'), rel);
    await assert.rejects(svc.branches('s', rel), isCode('REPO_NODE_NOT_FOUND'), rel);
  }
  assert.deepEqual(spy.calls.filter(under(path.join(p.dir, 'libs', 'two'))), [], 'no git in an uninitialized folder');
});

// @req FR-GIT-020 AC-5, SEC-GIT-002 AC-1
test('FR-GIT-020 AC-5: a node that went away, lost its initialization or became a link is refused', { timeout: 120_000 }, async (t) => {
  const { root, p, nested } = fixture(t);
  const spy = spyRunner();
  const svc = service({ s: p.dir }, spy.runGit);
  await svc.repoTree('s');
  // Picked and read first: git's answer for each folder is kept, so only the check on each call can refuse.
  for (const rel of ['libs/one', 'nested', 'sep']) assert.equal((await svc.summary('s', rel)).repo, true, rel);

  p.git('submodule', 'deinit', '-q', '-f', 'libs/one');
  spy.calls.length = 0;
  await assert.rejects(svc.summary('s', 'libs/one'), isCode('REPO_NODE_NOT_FOUND'));
  await assert.rejects(svc.status('s', 'libs/one'), isCode('REPO_NODE_NOT_FOUND'));
  assert.deepEqual(spy.calls.filter(under(path.join(p.dir, 'libs', 'one'))), [], 'no git in the emptied folder');
  p.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q', 'libs/one');
  assert.equal((await svc.summary('s', 'libs/one')).repo, true, 'initialized again: taken again');

  const away = path.join(root, 'nested-away');
  // A background index refresh (PERF-GIT-001 AC-5) can hold the folder for a moment on Windows.
  for (let i = 0; ; i += 1) {
    try { renameSync(nested.dir, away); break; } catch (e) { if (i > 50) throw e; await tick(100); }
  }
  symlinkSync(away, nested.dir, 'junction');
  await assert.rejects(svc.summary('s', 'nested'), isCode('REPO_NODE_NOT_FOUND'), 'reached through a link');

  await rm(path.join(p.dir, 'sep'), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  await assert.rejects(svc.summary('s', 'sep'), isCode('REPO_NODE_NOT_FOUND'), 'gone');
});

// @req FR-GIT-019 AC-5, FR-GIT-024 AC-9
test('FR-GIT-019 AC-5: a submodule not fully fetched is refused by the reads and the branch writes, looked at on every call', { timeout: 120_000 }, async (t) => {
  const { p, one } = fixture(t);
  const oneHead = head(one);
  const spy = spyRunner();
  const svc = service({ s: p.dir }, spy.runGit);
  await svc.repoTree('s');
  assert.equal((await svc.summary('s', 'libs/one')).repo, true, 'picked while it was ready');
  for (const e of readdirSync(one.dir)) if (e !== '.git') rmSync(path.join(one.dir, e), { recursive: true, force: true });
  rmSync(path.join(p.dir, '.git', 'modules', 'libs', 'one', 'index'));
  await assert.rejects(svc.summary('s', 'libs/one'), isCode('REPO_NODE_INCOMPLETE'));
  await assert.rejects(svc.status('s', 'libs/one'), isCode('REPO_NODE_INCOMPLETE'));
  await assert.rejects(svc.log('s', { scope: 'head' }, 'libs/one'), isCode('REPO_NODE_INCOMPLETE'));
  await assert.rejects(svc.branches('s', 'libs/one'), isCode('REPO_NODE_INCOMPLETE'));
  await assert.rejects(svc.switchCheck('s', null, 'libs/one'), isCode('REPO_NODE_INCOMPLETE'));
  await assert.rejects(svc.createBranch('s', { name: 'x', start: oneHead, startSha: oneHead, head: oneHead }, 'libs/one'), isCode('REPO_NODE_INCOMPLETE'));
  assert.equal(one.gitMayFail('rev-parse', '-q', '--verify', 'refs/heads/x').trim(), '', 'nothing written');
  const tree = await svc.repoTree('s', { rescan: true });
  assert.equal(tree.nodes.find((n) => n.path === 'libs/one')?.condition, 'incomplete');
  await assert.rejects(svc.summary('s', 'libs/one'), isCode('REPO_NODE_INCOMPLETE'), 'found again: still refused');
  assert.equal((await svc.summary('s', 'nested')).repo, true, 'the other nodes stay');
});

// @req FR-GIT-020 AC-7, SEC-GIT-002 AC-1
test('FR-GIT-020 AC-7: branch list, create and switch work on the selected node and leave the session repository alone', { timeout: 120_000 }, async (t) => {
  const { p, one, nested } = fixture(t);
  const oneHead = head(one);
  nested.git('branch', 'topic');
  const n = head(nested);
  const branchesOf = (r: TestRepo) => r.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim();
  const before = branchesOf(p);
  const svc = service({ s: p.dir });
  await svc.repoTree('s');

  const list = await svc.branches('s', 'libs/one');
  assert.deepEqual(list.local.map((b) => b.name), ['main']);
  assert.equal(list.head.sha, oneHead);
  const made = await settle(svc, 's', svc.createBranch('s', { name: 'sub-feat', start: oneHead, startSha: oneHead, head: oneHead }, 'libs/one'));
  assert.equal(made.state, 'succeeded', JSON.stringify(made.error));
  assert.equal(one.git('rev-parse', '--verify', '-q', 'refs/heads/sub-feat').trim(), oneHead);

  const check = await svc.switchCheck('s', 'refs/heads/topic', 'nested');
  const switched = await settle(svc, 's', svc.switchBranch('s', { ref: 'refs/heads/topic', sha: n, head: n, token: check.token, mode: 'clean' }, 'nested'));
  assert.equal(switched.state, 'succeeded', JSON.stringify(switched.error));
  assert.equal(nested.git('symbolic-ref', '--short', 'HEAD').trim(), 'topic');

  assert.equal(branchesOf(p), before, 'the session repository has no new branch');
  assert.equal(p.git('symbolic-ref', '--short', 'HEAD').trim(), 'main');
});

// @req FR-GIT-015 AC-2, FR-GIT-015 AC-5, FR-GIT-020 AC-7
test('FR-GIT-015 AC-2, AC-5: a submodule\'s branch list reads its own HEAD, detached or on a branch no other worktree holds', { timeout: 120_000 }, async (t) => {
  const { root, p, one } = fixture(t);
  const h = head(one);
  const svc = service({ s: p.dir });
  await svc.repoTree('s');
  // git worktree list names a submodule's main worktree by its git directory (.git/modules/<name>).
  const onBranch = await svc.branches('s', 'libs/one');
  const main = onBranch.local.find((b) => b.name === 'main');
  assert.equal(main?.current, true);
  assert.equal(main?.worktree, null, 'checked out in this folder, not in another worktree');
  one.git('switch', '-q', '--detach', 'HEAD');
  svc.invalidateReads();
  const detached = await svc.branches('s', 'libs/one');
  assert.deepEqual(detached.head, { branch: null, detached: true, sha: h });
  assert.equal(detached.local.find((b) => b.name === 'main')?.worktree, null);
  // A linked worktree of the submodule is not its main worktree, though both share the git directory's common part.
  const linked = path.join(root, 'sub-wt');
  one.git('switch', '-q', 'main');
  one.git('worktree', 'add', '-q', '-b', 'subwt', linked);
  const fromLinked = await service({ w: linked }).branches('w');
  const byName = Object.fromEntries(fromLinked.local.map((b) => [b.name, b]));
  assert.equal(byName.subwt?.current, true);
  assert.equal(byName.subwt?.worktree, null);
  assert.equal(byName.main?.current, false);
  assert.ok(byName.main?.worktree, 'main is checked out in the submodule folder');
});

// @req REL-GIT-001 AC-6, FR-GIT-020 AC-7
test('REL-GIT-001 AC-6: a branch write on a node starts while every read is stuck, and asks the read runner for nothing', { timeout: 120_000 }, async (t) => {
  const { p, one } = fixture(t);
  const oneHead = head(one);
  const inner = createGitRunner({ wslHelper: null });
  let stuck = false;
  let stuckReads = 0;
  const runGit = ((target: GitTarget, args: readonly string[], opts: never) => {
    if (!stuck) return inner(target, args, opts);
    stuckReads += 1;
    return new Promise(() => {});
  }) as unknown as RunGit;
  const svc = service({ s: p.dir }, runGit);
  await svc.repoTree('s');
  // When a write ends, what the reads kept is dropped (REL-GIT-001 AC-8): the next write cannot lean on it.
  const first = await settle(svc, 's', svc.createBranch('s', { name: 'w1', start: oneHead, startSha: oneHead, head: oneHead }, 'libs/one'));
  assert.equal(first.state, 'succeeded', JSON.stringify(first.error));
  stuck = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const second = await Promise.race([
    settle(svc, 's', svc.createBranch('s', { name: 'w2', start: oneHead, startSha: oneHead, head: oneHead }, 'libs/one')),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the node write waited on the read runner')), 10_000); }),
  ]).finally(() => clearTimeout(timer));
  assert.equal(second.state, 'succeeded', JSON.stringify(second.error));
  assert.equal(stuckReads, 0, 'the node write asked the read runner for nothing');
  assert.equal(one.git('rev-parse', '--verify', '-q', 'refs/heads/w2').trim(), oneHead);
  assert.throws(() => p.git('rev-parse', '--verify', '-q', 'refs/heads/w2'));
});

// @req FR-GIT-023 AC-1, SEC-GIT-002 AC-1
test('FR-GIT-023 AC-1: a nested repository whose git directory is outside the session repository is read, never written', { timeout: 120_000 }, async (t) => {
  const { p, sep } = fixture(t);
  const s = head(sep);
  const svc = service({ s: p.dir });
  await svc.repoTree('s');
  assert.equal((await svc.branches('s', 'sep')).head.sha, s);
  await assert.rejects(svc.createBranch('s', { name: 'no', start: s, startSha: s, head: s }, 'sep'), isCode('REPO_READ_ONLY'));
  await assert.rejects(svc.deleteBranch('s', { name: 'main', sha: s, unique: 0, head: s }, 'sep'), isCode('REPO_READ_ONLY'));
  assert.equal(sep.git('for-each-ref', '--format=%(refname)', 'refs/heads').trim(), 'refs/heads/main');
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: a write on a node runs only where git reports that node as the top folder', { timeout: 120_000 }, async (t) => {
  const { root, p, one } = fixture(t);
  const elsewhere = initRepo(path.join(root, 'elsewhere'));
  elsewhere.commit('e');
  const h = head(one);
  const svc = service({ s: p.dir });
  await svc.repoTree('s');
  assert.equal((await svc.summary('s', 'libs/one')).repo, true);
  // The submodule's git directory now names another repository's folder as its work tree.
  one.git('config', 'core.worktree', elsewhere.dir);
  await assert.rejects(svc.createBranch('s', { name: 'stray', start: h, startSha: h, head: h }, 'libs/one'), isCode('NOT_TOPLEVEL'));
  await assert.rejects(service({ s: p.dir }).summary('s', 'libs/one'), isCode('REPO_NODE_NOT_FOUND'), 'looked at afresh, the read is refused too');
  await tick(200);
  for (const r of [elsewhere, p, one]) assert.equal(r.gitMayFail('rev-parse', '--verify', '-q', 'refs/heads/stray').trim(), '', r.dir);
});

// @req FR-GIT-019 AC-6, FR-GIT-021 AC-2
test('FR-GIT-019 AC-6, FR-GIT-021 AC-2: change and commit rows that are a submodule or a nested repository say which', { timeout: 120_000 }, async (t) => {
  const { p, one, subs } = fixture(t);
  one.commit('moved', { 'm.txt': 'm\n' });
  p.write('x.txt', 'changed\n');
  initRepo(path.join(one.dir, 'inside')).commit('i');
  const svc = service({ s: p.dir });
  await svc.repoTree('s');
  const rows = (files: Array<{ path: string; node?: string }>) => files.map((f) => [f.path, f.node ?? null]);
  assert.deepEqual(rows((await svc.status('s')).files), [
    ['libs/one', 'submodule'], ['x.txt', null], ['nested/', 'nested'], ['sep/', 'nested'], ['wt/', null],
  ]);
  assert.deepEqual(rows((await svc.status('s', 'libs/one')).files), [['inside/', 'nested']]);
  assert.deepEqual(rows((await svc.commit('s', subs)).files), [['.gitmodules', null], ['libs/one', 'submodule'], ['libs/two', 'submodule']]);
});
