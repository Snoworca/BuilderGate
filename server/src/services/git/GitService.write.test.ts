// REL-GIT-001 AC-1, AC-6, AC-7, AC-8, SEC-GIT-002 AC-1: writes started through GitService, on real repositories.
// Run: cwd=server/, npx tsx --test src/services/git/GitService.write.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GitService } from './GitService.js';
import { createGitRunner, defaultRunGitFile, GitError, type GitErrorCode, type RunGit, type RunGitFile } from './gitRunner.js';
import type { WatchRepo } from './gitRepoWatcher.js';
import { initRepo, tempRoot } from './testRepo.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await tick(10);
  }
}
const isCode = (code: GitErrorCode) => (e: unknown) => e instanceof GitError && e.code === code;
const sessions = (cwds: Record<string, string>) => ({ getLastCwd: (id: string) => cwds[id] ?? null, getSessionLaunchCommand: () => 'powershell.exe' });
const same = (a: string, b: string) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

// @req REL-GIT-001 AC-6
test('REL-GIT-001 AC-6: a write runs while every read is stuck, and never goes through the read runner', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  let reads = 0;
  const stuck = (() => { reads += 1; return new Promise(() => {}); }) as unknown as RunGit;
  const service = new GitService({ sessions: sessions({ s1: r.dir }), runGit: stuck });
  void service.summary('s1');
  assert.equal(reads, 1, 'a summary waits on the read runner');
  const { jobId } = await service.startWrite('s1', { kind: 'test', confirmAbort: true, run: async (w) => (await w.git(w.target, ['branch', 'made-by-write'])).code });
  await until(() => service.writeJob('s1', jobId).state !== 'running');
  const st = service.writeJob('s1', jobId);
  assert.deepEqual([st.state, st.result], ['succeeded', 0]);
  assert.match(r.git('rev-parse', '--verify', 'refs/heads/made-by-write'), /^[0-9a-f]{40}/);
  assert.equal(reads, 1, 'the write asked the read runner for nothing');
});

// @req REL-GIT-001 AC-1, REL-GIT-001 AC-7
test('REL-GIT-001 AC-1: sessions in a repository and in its worktree share one write lock; AC-7: each sees only its own jobs', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  r.git('worktree', 'add', '-q', path.join(root, 'wt'), '-b', 'wtb');
  const service = new GitService({ sessions: sessions({ s1: r.dir, s2: path.join(root, 'wt') }), runGit: createGitRunner({ wslHelper: null }) });
  let open!: () => void;
  const gate = new Promise<void>((res) => { open = res; });
  const first = await service.startWrite('s1', { kind: 'test', confirmAbort: true, run: () => gate });
  await assert.rejects(service.startWrite('s2', { kind: 'test', confirmAbort: true, run: async () => {} }), isCode('REPO_BUSY'));
  open();
  await until(() => service.writeJob('s1', first.jobId).state !== 'running');
  const second = await service.startWrite('s2', { kind: 'test', confirmAbort: true, run: async () => {} });
  await until(() => service.writeJob('s2', second.jobId).state !== 'running');
  assert.throws(() => service.writeJob('s1', second.jobId), isCode('JOB_NOT_FOUND'));
  assert.throws(() => service.abortWriteJob('s1', second.jobId, true), isCode('JOB_NOT_FOUND'));
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: a session standing in a subfolder writes in the top folder of its repository', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  mkdirSync(path.join(r.dir, 'sub'));
  const service = new GitService({ sessions: sessions({ s1: path.join(r.dir, 'sub') }), runGit: createGitRunner({ wslHelper: null }) });
  let top = '';
  const { jobId } = await service.startWrite('s1', { kind: 'test', confirmAbort: true, run: async (w) => { top = w.target.cwd; return (await w.git(w.target, ['branch', 'x'])).code; } });
  await until(() => service.writeJob('s1', jobId).state !== 'running');
  assert.deepEqual([service.writeJob('s1', jobId).state, service.writeJob('s1', jobId).result], ['succeeded', 0]);
  assert.ok(same(top, r.dir), top);
  await assert.rejects(service.startWrite('nobody', { kind: 'test', confirmAbort: true, run: async () => {} }), isCode('SESSION_NOT_FOUND'));
});

// @req REL-GIT-001 AC-8
test('REL-GIT-001 AC-8: when a write ends, the next summary asks git again: no 1 s reuse and no quiet-watch result', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  let now = 1_000_000;
  const real = createGitRunner({ wslHelper: null });
  let statuses = 0;
  const counting = ((target, args, opts) => { if (args[0] === 'status') statuses += 1; return real(target, args, opts); }) as RunGit;
  const quiet: WatchRepo = () => ({ takeChanged: () => false, peekChanged: () => false, failed: () => false, close: () => {} });
  const service = new GitService({ sessions: sessions({ s1: r.dir }), runGit: counting, now: () => now, watchRepo: quiet });
  const before = await service.summary('s1');
  assert.equal(before.repo && before.branch, 'main');
  await service.summary('s1');
  now += 2_000;
  await service.summary('s1');
  assert.equal(statuses, 1, 'reused: within 1 s, then from the quiet watch');
  const { jobId } = await service.startWrite('s1', { kind: 'switch', confirmAbort: true, run: async (w) => { await w.git(w.target, ['switch', '-c', 'feature']); } });
  await until(() => service.writeJob('s1', jobId).state !== 'running');
  assert.equal(service.writeJob('s1', jobId).state, 'succeeded');
  const after = await service.summary('s1');
  assert.equal(statuses, 2, 'git was asked again');
  assert.equal(after.repo && after.branch, 'feature');
});

// @req REL-GIT-001 AC-8
test('REL-GIT-001 AC-8: a summary that was running when a write ended is answered, but not kept for the next one', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  const real = createGitRunner({ wslHelper: null });
  let statuses = 0;
  let hold: Promise<void> | null = null;
  const counting = (async (target, args, opts) => {
    if (args[0] !== 'status') return real(target, args, opts);
    statuses += 1;
    const wait = hold;
    const out = await real(target, args, opts);
    if (wait) await wait;
    return out;
  }) as RunGit;
  let release!: () => void;
  hold = new Promise<void>((res) => { release = res; });
  const service = new GitService({ sessions: sessions({ s1: r.dir }), runGit: counting });
  const running = service.summary('s1');
  await until(() => statuses === 1);
  hold = null;
  const { jobId } = await service.startWrite('s1', { kind: 'switch', confirmAbort: true, run: async (w) => { await w.git(w.target, ['switch', '-c', 'feature']); } });
  await until(() => service.writeJob('s1', jobId).state !== 'running');
  release();
  const old = await running;
  assert.equal(old.repo && old.branch, 'main', 'it answers what it read');
  const fresh = await service.summary('s1');
  assert.equal(fresh.repo && fresh.branch, 'feature');
  assert.equal(statuses, 2);
});

// @req REL-GIT-001 AC-1
test('REL-GIT-001 AC-1: a session that reached the repository through a junction shares its write lock', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'real', 'r'));
  r.commit('one');
  symlinkSync(path.join(root, 'real'), path.join(root, 'link'), 'junction');
  const service = new GitService({ sessions: sessions({ s1: r.dir, s2: path.join(root, 'link', 'r') }), runGit: createGitRunner({ wslHelper: null }) });
  let open!: () => void;
  const gate = new Promise<void>((res) => { open = res; });
  const first = await service.startWrite('s1', { kind: 'test', confirmAbort: true, run: () => gate });
  try {
    await assert.rejects(service.startWrite('s2', { kind: 'test', confirmAbort: true, run: async () => {} }), isCode('REPO_BUSY'));
  } finally {
    open();
    await until(() => service.writeJob('s1', first.jobId).state !== 'running');
  }
});

// @req REL-GIT-001 AC-8
test('REL-GIT-001 AC-8: a read asked after a write ended never joins a git process begun before it, whose status is not kept either', { timeout: 60_000 }, async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  writeFileSync(path.join(r.dir, 'u.txt'), 'u\n');
  // The runner's own joining stays in place; only the first status process answers late.
  let hold: Promise<void> | null = null;
  let held = 0;
  const run: RunGitFile = async (file, args, options) => {
    const out = await defaultRunGitFile(file, args, options);
    if (hold && args.includes('status')) { const wait = hold; hold = null; held += 1; await wait; }
    return out;
  };
  let release!: () => void;
  hold = new Promise<void>((res) => { release = res; });
  t.after(() => release());
  let now = 1_000_000;
  const quiet: WatchRepo = () => ({ takeChanged: () => false, peekChanged: () => false, failed: () => false, close: () => {} });
  const service = new GitService({ sessions: sessions({ s1: r.dir }), runGit: createGitRunner({ wslHelper: null, run }), now: () => now, watchRepo: quiet });
  const old = service.summary('s1');
  await until(() => held === 1);
  const { jobId } = await service.startWrite('s1', { kind: 'add', confirmAbort: true, run: async (w) => { await w.git(w.target, ['add', 'u.txt']); } });
  await until(() => service.writeJob('s1', jobId).state !== 'running');
  assert.equal(service.writeJob('s1', jobId).state, 'succeeded');
  const fresh = await Promise.race([service.summary('s1'), tick(10_000).then(() => null)]);
  release();
  assert.ok(fresh, 'the summary asked after the write joined the status begun before it');
  assert.deepEqual(fresh.repo && [fresh.counts.staged, fresh.counts.untracked], [1, 0]);
  const before = await old;
  assert.deepEqual(before.repo && [before.counts.staged, before.counts.untracked], [0, 1], 'the old one answers what it read');
  now += 2_000; // past the 1 s reuse, within the quiet watch's trust
  const st = await service.status('s1');
  assert.deepEqual(st.files.map((f) => [f.path, f.area]), [['u.txt', 'staged']], 'not the file list of the status begun before the write');
});
