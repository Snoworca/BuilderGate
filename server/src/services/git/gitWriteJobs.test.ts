// REL-GIT-001, SEC-GIT-002: the repository write lock, the checks before a write and the write jobs.
// Run: cwd=server/, npx tsx --test src/services/git/gitWriteJobs.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gitProgram } from './gitProgram.js';
import { GitError, type GitErrorCode, type GitTarget } from './gitRunner.js';
import { createGitWriter, GitWriteJobs, RepoWriteLocks, writeLockKey, type ExecRead, type GitWriter, type RefState, type RepoDirs, type WriteContext } from './gitWriteJobs.js';
import type { WriteProcess, WriteProcessResult } from './gitWriteProcess.js';
import { initRepo, repoAt, tempRoot } from './testRepo.js';

const native = (cwd: string): GitTarget => ({ kind: 'native', cwd });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await tick(10);
  }
}
const isCode = (code: GitErrorCode, detail?: string) => (e: unknown) => e instanceof GitError && e.code === code && (detail === undefined || e.detail === detail);
const quiet = () => {};
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const STATE: RefState = { head: { ref: 'refs/heads/main', sha: SHA_A }, refs: {} };
const slash = (p: string) => p.replace(/\\/g, '/');
const same = (a: string, b: string) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
const killPid = (pid: number) => { try { process.kill(pid); } catch { /* gone */ } };

interface FakeRun { target: GitTarget; args: readonly string[]; network?: boolean; timeoutMs?: number; sshCommand: string; aborted: boolean; finish: (r?: Partial<WriteProcessResult>) => void }

/** A writer that runs nothing: each start is a process the test ends. */
function fakeWriter(over: Partial<GitWriter> = {}): { writer: GitWriter; runs: FakeRun[] } {
  const runs: FakeRun[] = [];
  const dirs = async (t: GitTarget): Promise<RepoDirs> => ({ toplevel: t.cwd, gitDir: t.cwd + '/.git', commonDir: t.cwd + '/.git', key: t.cwd + '/.git' });
  const writer: GitWriter = {
    repo: dirs,
    checkTopLevel: dirs,
    checkRemote: async () => {},
    readRefs: async () => STATE,
    assertUnchanged: async () => STATE,
    sshCommand: async () => 'ssh -o BatchMode=yes',
    checkVersion: async () => {},
    read: async () => ({ code: 0, stdout: '', stderr: '' }),
    start: (target, args, opts): WriteProcess => {
      let finish!: FakeRun['finish'];
      const done = new Promise<WriteProcessResult>((resolve) => {
        finish = (r = {}) => resolve({ code: 0, stdout: '', stderr: '', aborted: false, timedOut: false, allEnded: true, ...r });
      });
      const run: FakeRun = { target, args, ...opts, aborted: false, finish };
      runs.push(run);
      return { pid: 1, done, abort: () => { run.aborted = true; finish({ code: null, aborted: true }); } };
    },
    ...over,
  };
  return { writer, runs };
}

// @req REL-GIT-001 AC-1
test('REL-GIT-001 AC-1: the lock key is the git common directory, normalized; case is ignored on Windows only', () => {
  assert.equal(writeLockKey(native('D:\\R'), 'D:\\R\\.git', 'win32'), 'd:/r/.git');
  assert.equal(writeLockKey(native('d:/r/sub'), 'd:/r/sub/../.git/', 'win32'), 'd:/r/.git');
  assert.equal(writeLockKey(native('/r'), '/r/./.git/', 'linux'), '/r/.git');
  assert.notEqual(writeLockKey(native('/r'), '/R/.git', 'linux'), writeLockKey(native('/r'), '/r/.git', 'linux'));
  assert.equal(writeLockKey({ kind: 'wsl', cwd: '/home/u/r', distro: 'Ubuntu' }, '/home/u/r/.git/', 'win32'), 'wsl:Ubuntu:/home/u/r/.git');
  assert.notEqual(writeLockKey({ kind: 'wsl', cwd: '/r', distro: 'A' }, '/r/.git', 'win32'), writeLockKey({ kind: 'wsl', cwd: '/r', distro: 'B' }, '/r/.git', 'win32'));
  assert.notEqual(writeLockKey({ kind: 'wsl', cwd: '/r' }, '/R/.git', 'win32'), writeLockKey({ kind: 'wsl', cwd: '/r' }, '/r/.git', 'win32'), 'Linux paths keep their case');
});

// @req REL-GIT-001 AC-1
test('REL-GIT-001 AC-1: keys are taken all at once or not at all; a held key refuses without waiting', () => {
  const locks = new RepoWriteLocks();
  const first = locks.acquire(['k2', 'k1', 'k1']);
  assert.ok(first);
  assert.equal(locks.acquire(['k3', 'k1']), null, 'k1 is held');
  const third = locks.acquire(['k3']);
  assert.ok(third, 'the refused request took nothing');
  first();
  first();
  const again = locks.acquire(['k1', 'k2']);
  assert.ok(again, 'released, and a second release changes nothing');
  assert.equal(locks.acquire(['k3']), null);
});

// @req REL-GIT-001 AC-7
test('REL-GIT-001 AC-7: a write returns its job id at once; the status shows the step, the progress and the result', async () => {
  const { writer, runs } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const g = gate();
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'test', target: native('/r'), keys: ['k1'], confirmAbort: true,
    run: async (w) => {
      w.step('prepare');
      w.progress(1, 3);
      await g.p;
      const r = await w.git(w.target, ['branch', 'x']);
      w.step('check');
      return { exit: r.code };
    },
  });
  assert.match(jobId, /^[0-9a-f-]{36}$/);
  const st = jobs.get('s1', jobId);
  assert.deepEqual([st.state, st.kind, st.step, st.done, st.total, st.abortable, st.confirmAbort], ['running', 'test', 'prepare', 1, 3, true, true]);
  assert.equal(typeof st.startedAt, 'number');
  g.open();
  await until(() => runs.length === 1);
  runs[0].finish({ code: 0 });
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const end = jobs.get('s1', jobId);
  assert.deepEqual([end.state, end.step, end.abortable], ['succeeded', 'check', false]);
  assert.deepEqual(end.result, { exit: 0 });
  assert.equal(typeof end.endedAt, 'number');
});

// @req REL-GIT-001 AC-7, FR-GIT-024 AC-7
test('REL-GIT-001 AC-7, FR-GIT-024 AC-7: a submodule job shows the step, the submodule it is on and how many are done', async () => {
  const { writer } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const g = gate();
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'submodule-update', target: native('/r'), keys: ['k1'], confirmAbort: true,
    run: async (w) => { w.step('fetch'); w.progress(1, 3, 'libs/two'); await g.p; },
  });
  const st = jobs.get('s1', jobId);
  assert.deepEqual([st.step, st.done, st.total, st.current], ['fetch', 1, 3, 'libs/two']);
  g.open();
  await until(() => jobs.get('s1', jobId).state !== 'running');
});

// @req REL-GIT-001 AC-1
test('REL-GIT-001 AC-1: a write on a repository another write holds is refused at once, from any session; the end frees it', async () => {
  const { writer } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const g = gate();
  const first = jobs.start({ sessionId: 's1', kind: 'test', target: native('/r'), keys: ['k1', 'k2'], confirmAbort: true, run: () => g.p });
  assert.throws(() => jobs.start({ sessionId: 's2', kind: 'test', target: native('/wt'), keys: ['k2'], confirmAbort: true, run: async () => {} }), isCode('REPO_BUSY'));
  const other = jobs.start({ sessionId: 's2', kind: 'test', target: native('/q'), keys: ['k3'], confirmAbort: true, run: async () => {} });
  await until(() => jobs.get('s2', other.jobId).state !== 'running');
  g.open();
  await until(() => jobs.get('s1', first.jobId).state !== 'running');
  const again = jobs.start({ sessionId: 's2', kind: 'test', target: native('/r'), keys: ['k1'], confirmAbort: true, run: async () => {} });
  await until(() => jobs.get('s2', again.jobId).state === 'succeeded');
});

// @req REL-GIT-001 AC-7
test('REL-GIT-001 AC-7: a job is seen and stopped only from the session that started it', async () => {
  const { writer } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const g = gate();
  const { jobId } = jobs.start({ sessionId: 's1', kind: 'test', target: native('/r'), keys: ['k1'], confirmAbort: false, run: () => g.p });
  assert.throws(() => jobs.get('s2', jobId), isCode('JOB_NOT_FOUND'));
  assert.throws(() => jobs.abort('s2', jobId, true), isCode('JOB_NOT_FOUND'));
  assert.throws(() => jobs.get('s1', '00000000-0000-0000-0000-000000000000'), isCode('JOB_NOT_FOUND'));
  assert.equal(jobs.get('s1', jobId).state, 'running');
  g.open();
  await until(() => jobs.get('s1', jobId).state !== 'running');
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: stopping a local write needs the confirmation; git ends, the state is read again, then the lock is freed', async () => {
  const order: string[] = [];
  const reread = gate();
  const after: RefState = { head: { ref: 'refs/heads/main', sha: SHA_B }, refs: { 'refs/heads/x': null } };
  const { writer, runs } = fakeWriter({
    readRefs: async (_t, refs) => { order.push('read ' + (refs ?? []).join(',')); await reread.p; return after; },
  });
  const jobs = new GitWriteJobs({ writer, log: quiet, onFinished: (keys) => { order.push('finished ' + keys.join(',')); } });
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'switch', target: native('/r'), keys: ['k1'], confirmAbort: true, refs: ['refs/heads/x'],
    run: async (w) => { await w.git(w.target, ['switch', 'x']); return 'done'; },
  });
  await until(() => runs.length === 1);
  assert.throws(() => jobs.abort('s1', jobId, false), isCode('INVALID_INPUT', 'confirm'));
  assert.equal(runs[0].aborted, false);
  assert.equal(jobs.abort('s1', jobId, true).abortable, false);
  await until(() => order.length === 1);
  assert.equal(runs[0].aborted, true);
  assert.throws(() => jobs.start({ sessionId: 's2', kind: 'x', target: native('/r'), keys: ['k1'], confirmAbort: true, run: async () => {} }), isCode('REPO_BUSY'), 'held until the state is read again');
  assert.equal(jobs.get('s1', jobId).state, 'running');
  reread.open();
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const st = jobs.get('s1', jobId);
  assert.equal(st.state, 'aborted');
  assert.deepEqual(st.after, after);
  assert.deepEqual(order, ['read refs/heads/x', 'finished k1']);
  const next = jobs.start({ sessionId: 's2', kind: 'x', target: native('/r'), keys: ['k1'], confirmAbort: true, run: async () => {} });
  await until(() => jobs.get('s2', next.jobId).state !== 'running');
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a network write stops without the confirmation, and no git runs after a stop', async () => {
  const { writer, runs } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'remote', target: native('/r'), keys: ['k1'], confirmAbort: false,
    run: async (w) => {
      try { await w.git(w.target, ['push'], { network: true, timeoutMs: 120_000 }); } catch { /* a job that tries to go on */ }
      await w.git(w.target, ['branch', 'after']);
    },
  });
  await until(() => runs.length === 1);
  assert.deepEqual([runs[0].network, runs[0].timeoutMs, runs[0].sshCommand], [true, 120_000, 'ssh -o BatchMode=yes']);
  jobs.abort('s1', jobId, false);
  await until(() => jobs.get('s1', jobId).state !== 'running');
  assert.equal(jobs.get('s1', jobId).state, 'aborted');
  assert.equal(runs.length, 1, 'nothing ran after the stop');
});

// @req REL-GIT-001 AC-3
test("REL-GIT-001 AC-3: git failing on another process's lock fails the job with GIT_LOCKED and the path, without a retry", async () => {
  const { writer, runs } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const { jobId } = jobs.start({ sessionId: 's1', kind: 'branch', target: native('/r'), keys: ['k1'], confirmAbort: true, run: (w) => w.git(w.target, ['branch', 'x']) });
  await until(() => runs.length === 1);
  runs[0].finish({ code: 128, stderr: "fatal: cannot lock ref 'refs/heads/x': Unable to create '/r/.git/refs/heads/x.lock': File exists.\n" });
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const st = jobs.get('s1', jobId);
  assert.equal(st.state, 'failed');
  assert.deepEqual(st.error, { code: 'GIT_LOCKED', detail: '/r/.git/refs/heads/x.lock' });
  assert.equal(runs.length, 1);

  // Any other failure goes back to the job, which decides from what it reads again (AC-5).
  const second = jobs.start({ sessionId: 's1', kind: 'branch', target: native('/r'), keys: ['k1'], confirmAbort: true, run: async (w) => (await w.git(w.target, ['branch', 'x'])).code });
  await until(() => runs.length === 2);
  runs[1].finish({ code: 1, stderr: 'error: something else\n' });
  await until(() => jobs.get('s1', second.jobId).state !== 'running');
  assert.deepEqual([jobs.get('s1', second.jobId).state, jobs.get('s1', second.jobId).result], ['succeeded', 1]);

  // A hook's own error on a file of the work tree is not a lock either: git may have written.
  const third = jobs.start({ sessionId: 's1', kind: 'switch', target: native('/r'), keys: ['k1'], confirmAbort: true, run: async (w) => (await w.git(w.target, ['switch', 'feature'])).code });
  await until(() => runs.length === 3);
  runs[2].finish({ code: 1, stderr: "Error: EBUSY: resource busy or locked, open '/r/yarn.lock'\n" });
  await until(() => jobs.get('s1', third.jobId).state !== 'running');
  assert.deepEqual([jobs.get('s1', third.jobId).state, jobs.get('s1', third.jobId).result], ['succeeded', 1]);
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a write ended by its time limit reports the lock files left behind, leaves them, and reads the state again', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const gitDir = path.join(root, 'r', '.git');
  mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true });
  writeFileSync(path.join(gitDir, 'index.lock'), '');
  const { writer, runs } = fakeWriter({ checkTopLevel: async (tg) => ({ toplevel: tg.cwd, gitDir, commonDir: gitDir, key: gitDir }) });
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const { jobId } = jobs.start({ sessionId: 's1', kind: 'remote', target: native(path.join(root, 'r')), keys: ['k1'], confirmAbort: false, run: (w) => w.git(w.target, ['push'], { network: true, timeoutMs: 1000 }) });
  await until(() => runs.length === 1);
  runs[0].finish({ code: null, timedOut: true, allEnded: false });
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const st = jobs.get('s1', jobId);
  assert.deepEqual([st.state, st.error?.code, st.allEnded], ['failed', 'GIT_TIMEOUT', false]);
  assert.deepEqual(st.lockFiles, [path.join(gitDir, 'index.lock')]);
  assert.ok(existsSync(path.join(gitDir, 'index.lock')), 'left in place');
  assert.deepEqual(st.after, STATE);
});

// @req REL-GIT-001 AC-4, FR-GIT-024 AC-6
test('REL-GIT-001 AC-4, FR-GIT-024 AC-6: a git ended in the parent folder reports the lock files left in the git directories the job names besides', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const gitDir = path.join(root, 'r', '.git');
  const sub = path.join(gitDir, 'modules', 'one');
  mkdirSync(sub, { recursive: true });
  writeFileSync(path.join(sub, 'index.lock'), '');
  const { writer, runs } = fakeWriter({ checkTopLevel: async (tg) => ({ toplevel: tg.cwd, gitDir, commonDir: gitDir, key: gitDir }) });
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'submodule-update', target: native(path.join(root, 'r')), keys: ['k1'], confirmAbort: true,
    run: (w) => w.git(w.target, ['submodule', 'update'], { network: true, timeoutMs: 1000, lockDirs: [sub] }),
  });
  await until(() => runs.length === 1);
  runs[0].finish({ code: null, timedOut: true });
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const st = jobs.get('s1', jobId);
  assert.deepEqual([st.state, st.error?.code], ['failed', 'GIT_TIMEOUT']);
  assert.deepEqual(st.lockFiles, [path.join(sub, 'index.lock')]);
  assert.ok(existsSync(path.join(sub, 'index.lock')), 'left in place');
});

// @req SEC-GIT-002 AC-6
test('SEC-GIT-002 AC-6: each write leaves a log line with the kind, the repository, the arguments and the result; credentials are removed', async () => {
  const lines: string[] = [];
  const { writer, runs } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: (l) => { lines.push(l); } });
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'remoteDelete', target: native('/r'), keys: ['k1'], confirmAbort: false,
    run: async (w) => {
      w.note({ branch: 'feature', remote: 'origin', before: SHA_A });
      await w.git(w.target, ['push', 'https://user:s3cret@example.com/r.git', ':refs/heads/feature'], { network: true, timeoutMs: 120_000 });
      w.note({ after: null });
    },
  });
  await until(() => runs.length === 1);
  runs[0].finish({ code: 0 });
  await until(() => jobs.get('s1', jobId).state !== 'running');
  assert.equal(lines.length, 2);
  assert.ok(lines.every((l) => l.startsWith('[git-write] ') && !l.includes('s3cret') && !l.includes('user:')));
  const [run, end] = lines.map((l) => JSON.parse(l.slice('[git-write] '.length)));
  assert.deepEqual(run, { job: jobId, kind: 'remoteDelete', repo: '/r', args: ['push', 'https://example.com/r.git', ':refs/heads/feature'], result: 'exit 0' });
  assert.deepEqual(end, { job: jobId, kind: 'remoteDelete', repo: '/r', state: 'succeeded', branch: 'feature', remote: 'origin', before: SHA_A, after: null });
});

// @req REL-GIT-001 AC-7
test('REL-GIT-001 AC-7: a finished job is kept for 10 minutes, and at most 100 are kept', async () => {
  let now = 1_000_000;
  const { writer } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet, now: () => now });
  const ids: string[] = [];
  for (let i = 0; i < 101; i += 1) {
    const { jobId } = jobs.start({ sessionId: 's1', kind: 'test', target: native('/r'), keys: ['k1'], confirmAbort: true, run: async () => i });
    ids.push(jobId);
    await until(() => jobs.get('s1', jobId).state !== 'running');
  }
  assert.throws(() => jobs.get('s1', ids[0]), isCode('JOB_NOT_FOUND'), 'the oldest of 101 is dropped');
  assert.equal(jobs.get('s1', ids[1]).result, 1);
  now += 10 * 60_000 - 1;
  assert.equal(jobs.get('s1', ids[100]).result, 100);
  now += 2;
  assert.throws(() => jobs.get('s1', ids[100]), isCode('JOB_NOT_FOUND'));
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: every write first checks that its folder is the top of a repository, and runs nothing otherwise', async () => {
  const checked: string[] = [];
  const { writer, runs } = fakeWriter({
    checkTopLevel: async (tg) => {
      checked.push(tg.cwd);
      if (tg.cwd === '/r/mod') throw new GitError('NOT_TOPLEVEL');
      return { toplevel: tg.cwd, gitDir: '/r/.git', commonDir: '/r/.git', key: '/r/.git' };
    },
  });
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'submodule', target: native('/r'), keys: ['k1'], confirmAbort: false,
    run: async (w) => {
      await w.git(w.target, ['submodule', 'init', '--', 'mod']);
      await w.git(native('/r/mod'), ['checkout', 'x']);
    },
  });
  await until(() => runs.length === 1);
  runs[0].finish();
  await until(() => jobs.get('s1', jobId).state !== 'running');
  assert.deepEqual(checked, ['/r', '/r/mod']);
  assert.equal(runs.length, 1, 'nothing ran in the folder that is not a top level');
  assert.equal(jobs.get('s1', jobId).error?.code, 'NOT_TOPLEVEL');
});

// @req REL-GIT-001 AC-1
test("REL-GIT-001 AC-1: a job going down one level at a time takes a found repository's key without waiting, or skips it", async () => {
  const { writer } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const g = gate();
  const holder = jobs.start({ sessionId: 's2', kind: 'test', target: native('/q'), keys: ['/r/.git/modules/b'], confirmAbort: true, run: () => g.p });
  let got: boolean[] = [];
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'submodule', target: native('/r'), keys: ['/r/.git'], confirmAbort: false,
    run: async (w) => { got = [w.tryLock('/r/.git/modules/a'), w.tryLock('/r/.git/modules/b')]; },
  });
  await until(() => jobs.get('s1', jobId).state !== 'running');
  assert.deepEqual(got, [true, false]);
  const next = jobs.start({ sessionId: 's3', kind: 'test', target: native('/r/a'), keys: ['/r/.git/modules/a'], confirmAbort: true, run: async () => {} });
  g.open();
  await until(() => jobs.get('s2', holder.jobId).state !== 'running' && jobs.get('s3', next.jobId).state !== 'running');
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: git older than 2.24 writes nothing (GIT_TOO_OLD); the version is read once per target', async () => {
  const calls: string[] = [];
  const version = { native: 'git version 2.23.4\n', wsl: 'git version 2.45.1\n' };
  const exec: ExecRead = async (file, args) => {
    if (args.includes('--version')) { calls.push(file); return { code: 0, stdout: file === 'wsl.exe' ? version.wsl : version.native, stderr: '' }; }
    return { code: 0, stdout: '', stderr: '' };
  };
  const writer = createGitWriter({ platform: 'win32', exec });
  await assert.rejects(writer.checkVersion(native('C:\\r')), isCode('GIT_TOO_OLD', '2.23'));
  await assert.rejects(writer.checkVersion(native('C:\\other')), isCode('GIT_TOO_OLD'));
  await writer.checkVersion({ kind: 'wsl', cwd: '/r', distro: 'Ubuntu' });
  await writer.checkVersion({ kind: 'wsl', cwd: '/s', distro: 'Ubuntu' });
  assert.deepEqual(calls, [gitProgram(), 'wsl.exe'], 'once for native git, once for the distro');
  version.native = 'git version 2.24.0.windows.1\n';
  const fresh = createGitWriter({ platform: 'win32', exec });
  await fresh.checkVersion(native('C:\\r'));
  const unreadable = createGitWriter({ platform: 'win32', exec: async () => ({ code: 0, stdout: 'something else\n', stderr: '' }) });
  await assert.rejects(unreadable.checkVersion(native('C:\\r')), isCode('GIT_TOO_OLD'));
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: a job on a git that is too old fails with GIT_TOO_OLD before any git write starts', async () => {
  const { writer, runs } = fakeWriter({ checkVersion: async () => { throw new GitError('GIT_TOO_OLD', '2.20'); } });
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const { jobId } = jobs.start({ sessionId: 's', kind: 'switch', target: native('/r'), keys: ['k'], confirmAbort: true, run: async (w) => { await w.git(w.target, ['switch', 'x']); } });
  await until(() => jobs.get('s', jobId).state !== 'running');
  assert.deepEqual([jobs.get('s', jobId).state, jobs.get('s', jobId).error?.code], ['failed', 'GIT_TOO_OLD']);
  assert.equal(runs.length, 0);
});

// @req REL-GIT-001 AC-5, REL-GIT-001 AC-6
test('REL-GIT-001 AC-6: a job reads through the writer (not as a write); an error carries its data to the job status', async () => {
  const reads: Array<readonly string[]> = [];
  const { writer, runs } = fakeWriter({ read: async (_t, args) => { reads.push(args); return { code: 1, stdout: 'out', stderr: '' }; } });
  const lines: string[] = [];
  const jobs = new GitWriteJobs({ writer, log: (l) => { lines.push(l); } });
  const { jobId } = jobs.start({ sessionId: 's', kind: 'switch', target: native('/r'), keys: ['k'], confirmAbort: true, run: async (w) => {
    const r = await w.read(w.target, ['status', '--porcelain=v2']);
    throw new GitError('WOULD_OVERWRITE', '', { files: ['a.txt', r.stdout] });
  } });
  await until(() => jobs.get('s', jobId).state !== 'running');
  assert.deepEqual(reads, [['status', '--porcelain=v2']]);
  assert.equal(runs.length, 0, 'a read starts no write process');
  assert.deepEqual(jobs.get('s', jobId).error, { code: 'WOULD_OVERWRITE', data: { files: ['a.txt', 'out'] } });
  assert.equal(lines.filter((l) => l.includes('"args"')).length, 0, 'a read is not logged as a write');
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: the installed git is new enough for writes', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  await createGitWriter().checkVersion(native(r.dir));
});

// ---- the writer on real repositories ----

// @req REL-GIT-001 AC-1
test('REL-GIT-001 AC-1: a worktree, a subfolder, a junction and the main folder of one repository have one lock key', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'real', 'r'));
  r.commit('one');
  r.git('worktree', 'add', '-q', path.join(root, 'wt'), '-b', 'wtb');
  mkdirSync(path.join(r.dir, 'sub'));
  // A junction (a symbolic link on POSIX) to the folder above the repository.
  symlinkSync(path.join(root, 'real'), path.join(root, 'link'), 'junction');
  const other = initRepo(path.join(root, 'other'));
  other.commit('one');
  const writer = createGitWriter();
  const key = async (dir: string) => (await writer.repo(native(dir))).key;
  const main = await key(r.dir);
  assert.equal(main, writeLockKey(native(r.dir), realpathSync.native(path.join(r.dir, '.git'))));
  assert.equal(await key(path.join(root, 'wt')), main);
  assert.equal(await key(path.join(r.dir, 'sub')), main);
  assert.equal(await key(path.join(root, 'link', 'r')), main, 'reached through the junction');
  assert.equal(await key(path.join(root, 'link', 'r', 'sub')), main);
  if (process.platform === 'win32') assert.equal(await key(r.dir.toUpperCase()), main);
  assert.notEqual(await key(other.dir), main);
});

// @req REL-GIT-001 AC-1, SEC-GIT-002 AC-5
test('REL-GIT-001 AC-1: a WSL repository is read inside WSL in one process: links resolved, and the distro named even as the default', async () => {
  const calls: Array<readonly string[]> = [];
  const exec: ExecRead = async (_file, args) => { calls.push(args); return { code: 0, stdout: '/home/u/r\n/home/u/r/.git\n/home/u/r/.git\nUbuntu\n', stderr: '' }; };
  const writer = createGitWriter({ platform: 'win32', exec });
  const byDefault = await writer.repo({ kind: 'wsl', cwd: '/home/u/r/sub' });
  const byName = await writer.repo({ kind: 'wsl', cwd: '/home/u/r', distro: 'Ubuntu' });
  assert.deepEqual(byDefault, { toplevel: '/home/u/r', gitDir: '/home/u/r/.git', commonDir: '/home/u/r/.git', key: 'wsl:Ubuntu:/home/u/r/.git', distro: 'Ubuntu' }, 'FR-GIT-024: the distro, for the keys of the repositories below it');
  assert.equal(byName.key, byDefault.key, 'the default distro and the same distro by name share the key');
  assert.deepEqual(calls[0].slice(0, 3), ['-e', 'sh', '-c']);
  assert.match(calls[0][3], /pwd -P/);
  assert.match(calls[0][3], /WSL_DISTRO_NAME/);
  assert.deepEqual(calls[0].slice(-2), ['sh', '/home/u/r/sub']);
  assert.deepEqual(calls[1].slice(0, 2), ['-d', 'Ubuntu']);
  assert.ok(calls.every((a) => a.every((x) => x !== '')), 'no empty argument: wsl.exe refuses one');
  // An old WSL that does not name its distro: the target's distro, as before.
  const old = createGitWriter({ platform: 'win32', exec: async () => ({ code: 0, stdout: '/r\n/r/.git\n/r/.git\n\n', stderr: '' }) });
  assert.equal((await old.repo({ kind: 'wsl', cwd: '/r', distro: 'D' })).key, 'wsl:D:/r/.git');
  assert.equal((await old.repo({ kind: 'wsl', cwd: '/r', distro: 'D' })).distro, 'D');
  assert.equal((await old.repo({ kind: 'wsl', cwd: '/r' })).distro, undefined, 'not named anywhere: none');
  const outside = createGitWriter({ platform: 'win32', exec: async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }) });
  await assert.rejects(outside.repo({ kind: 'wsl', cwd: '/tmp' }), isCode('NOT_A_REPO'));
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: the folder of an uninitialized submodule is not the top of a repository; the repository folder is', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const sub = initRepo(path.join(root, 'subsrc'));
  sub.commit('s');
  const parent = initRepo(path.join(root, 'parent'));
  parent.commit('p');
  parent.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.dir, 'mod');
  parent.git('commit', '-q', '-m', 'add mod');
  const clone = path.join(root, 'clone');
  execFileSync('git', ['clone', '-q', parent.dir, clone], { stdio: 'ignore' });
  assert.ok(existsSync(path.join(clone, 'mod')), 'the folder of the uninitialized submodule exists');
  const writer = createGitWriter();
  await assert.rejects(writer.checkTopLevel(native(path.join(clone, 'mod'))), isCode('NOT_TOPLEVEL'));
  const dirs = await writer.checkTopLevel(native(clone));
  assert.ok(same(dirs.gitDir, path.join(clone, '.git')));
  if (process.platform === 'win32') await writer.checkTopLevel(native(clone.toUpperCase()));
  await assert.rejects(writer.checkTopLevel(native(root)), isCode('NOT_A_REPO'));
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: a remote name must be one that git remote lists', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'origin.git')]);
  r.git('remote', 'add', 'origin', path.join(root, 'origin.git'));
  const writer = createGitWriter();
  await writer.checkRemote(native(r.dir), 'origin');
  for (const bad of ['upstream', '--upload-pack=x', 'origin/main', '']) {
    await assert.rejects(writer.checkRemote(native(r.dir), bad), isCode('INVALID_INPUT', 'remote'), bad);
  }
});

// @req REL-GIT-001 AC-2, REL-GIT-001 AC-5
test('REL-GIT-001 AC-5: HEAD and the asked refs are read again after a write; AC-2: a sha other than the one the screen saw stops the write', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  const writer = createGitWriter();
  assert.deepEqual(await writer.readRefs(native(r.dir)), { head: { ref: 'refs/heads/main', sha: null }, refs: {} }, 'no commit yet');
  const one = r.commit('one');
  r.git('branch', 'x');
  r.git('branch', 'x2');
  r.git('update-ref', 'refs/heads/y/z', 'HEAD');
  assert.deepEqual(await writer.readRefs(native(r.dir), ['refs/heads/x', 'refs/heads/y', 'refs/heads/none']), {
    head: { ref: 'refs/heads/main', sha: one },
    refs: { 'refs/heads/x': one, 'refs/heads/y': null, 'refs/heads/none': null },
  });
  r.git('checkout', '-q', '--detach');
  assert.deepEqual((await writer.readRefs(native(r.dir))).head, { ref: null, sha: one });
  const seen = await writer.assertUnchanged(native(r.dir), { head: one, refs: { 'refs/heads/x': one, 'refs/heads/new': null } });
  assert.deepEqual(seen.refs, { 'refs/heads/x': one, 'refs/heads/new': null });
  await assert.rejects(writer.assertUnchanged(native(r.dir), { head: 'f'.repeat(40) }), isCode('STALE'));
  await assert.rejects(writer.assertUnchanged(native(r.dir), { refs: { 'refs/heads/x': null } }), isCode('STALE'));
  await assert.rejects(writer.assertUnchanged(native(r.dir), { refs: { 'refs/heads/new': one } }), isCode('STALE'));
});

// @req REL-GIT-001 AC-3, SEC-GIT-002 AC-6
test("REL-GIT-001 AC-3: a real git failing on another process's lock: GIT_LOCKED with the path, the lock file kept, git run once", async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  const lock = path.join(r.dir, '.git', 'refs', 'heads', 'x.lock');
  writeFileSync(lock, '');
  const lines: string[] = [];
  const jobs = new GitWriteJobs({ writer: createGitWriter(), log: (l) => { lines.push(l); } });
  const { jobId } = jobs.start({ sessionId: 's1', kind: 'branch', target: native(r.dir), keys: ['k1'], confirmAbort: true, run: (w) => w.git(w.target, ['branch', 'x']) });
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const st = jobs.get('s1', jobId);
  assert.equal(st.state, 'failed');
  assert.equal(st.error?.code, 'GIT_LOCKED');
  assert.ok(same(st.error?.detail ?? '', lock), st.error?.detail);
  assert.ok(existsSync(lock), 'the lock file is not removed');
  assert.equal(lines.filter((l) => l.includes('"args"')).length, 1, 'no retry');
});

// @req REL-GIT-001 AC-3
test('REL-GIT-001 AC-3: a lock in a git directory not named .git (--separate-git-dir) is GIT_LOCKED as well', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const gitDir = path.join(root, 'gitdirs', 'sep');
  mkdirSync(path.dirname(gitDir), { recursive: true });
  const r = repoAt(path.join(root, 'w'));
  r.git('init', '-q', '--separate-git-dir', gitDir);
  r.git('config', 'core.autocrlf', 'false');
  r.commit('one');
  const lock = path.join(gitDir, 'refs', 'heads', 'x.lock');
  writeFileSync(lock, '');
  const jobs = new GitWriteJobs({ writer: createGitWriter(), log: quiet });
  const { jobId } = jobs.start({ sessionId: 's1', kind: 'branch', target: native(r.dir), keys: ['k1'], confirmAbort: true, run: (w) => w.git(w.target, ['branch', 'x']) });
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const st = jobs.get('s1', jobId);
  assert.equal(st.error?.code, 'GIT_LOCKED', JSON.stringify(st));
  assert.ok(same(st.error?.detail ?? '', lock), st.error?.detail);
  assert.ok(existsSync(lock), 'the lock file is not removed');
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: stopping a real local write ends git, reports the index.lock it left and keeps it', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  const lock = path.join(r.dir, '.git', 'index.lock');
  const pidFile = path.join(root, 'sh.pid');
  // A hook stand-in: takes the index lock, then hangs. Aliases run from the top of the work tree.
  const pid = process.platform === 'win32' ? 'cat /proc/$$/winpid' : 'echo $$';
  const alias = '!' + pid + ' > ' + slash(pidFile) + '; touch .git/index.lock; sleep 30';
  const jobs = new GitWriteJobs({ writer: createGitWriter(), log: quiet });
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'switch', target: native(r.dir), keys: ['k1'], confirmAbort: true, refs: ['refs/heads/main'],
    run: (w) => w.git(w.target, ['-c', 'alias.slow=' + alias, 'slow']),
  });
  await until(() => existsSync(lock) && existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
  const shPid = Number(readFileSync(pidFile, 'utf8').trim());
  t.after(() => killPid(shPid));
  assert.throws(() => jobs.abort('s1', jobId, false), isCode('INVALID_INPUT', 'confirm'));
  jobs.abort('s1', jobId, true);
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const st = jobs.get('s1', jobId);
  assert.equal(st.state, 'aborted');
  assert.ok((st.lockFiles ?? []).some((f) => same(f, lock)), JSON.stringify(st.lockFiles));
  assert.ok(existsSync(lock), 'the lock file is left in place');
  assert.equal(st.after?.head.ref, 'refs/heads/main');
});

// @req SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: the ssh command is the one git would use for the repository, with the option that keeps it from asking', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const names = ['GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  t.after(() => { for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; } });
  delete process.env.GIT_SSH_COMMAND;
  delete process.env.GIT_SSH;
  const globalFile = path.join(root, 'global.gitconfig');
  writeFileSync(globalFile, '[core]\n\tsshCommand = ssh -i ~/.ssh/work\n');
  process.env.GIT_CONFIG_GLOBAL = globalFile;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const r = initRepo(path.join(root, 'r'));
  const writer = createGitWriter();
  assert.equal(await writer.sshCommand(native(r.dir), 'repo'), 'ssh -i ~/.ssh/work -o BatchMode=yes');
  r.git('config', 'core.sshCommand', 'plink -i C:/k.ppk');
  assert.equal(await writer.sshCommand(native(r.dir), 'repo'), 'plink -i C:/k.ppk -batch');
  assert.equal(await writer.sshCommand(native(r.dir), 'global'), 'ssh -i ~/.ssh/work -o BatchMode=yes', 'a repository not made yet reads the global setting');
  process.env.GIT_SSH_COMMAND = 'ssh -F cfg';
  assert.equal(await writer.sshCommand(native(r.dir), 'repo'), 'ssh -F cfg -o BatchMode=yes');
  delete process.env.GIT_SSH_COMMAND;
  r.git('config', '--unset', 'core.sshCommand');
  writeFileSync(globalFile, '');
  process.env.GIT_SSH = 'C:\\Program Files\\PuTTY\\plink.exe';
  assert.equal(await writer.sshCommand(native(r.dir), 'repo'), "'C:\\Program Files\\PuTTY\\plink.exe' -batch");
  delete process.env.GIT_SSH;
  assert.equal(await writer.sshCommand(native(r.dir), 'repo'), 'ssh -o BatchMode=yes');
  r.git('config', 'core.sshCommand', 'my-ssh --x');
  assert.equal(await writer.sshCommand(native(r.dir), 'repo'), 'my-ssh --x', 'a command of an unknown kind is left as it is');
});

// @req SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: for a repository not made yet the global ssh setting is read with the files it includes', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const names = ['GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  t.after(() => { for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; } });
  delete process.env.GIT_SSH_COMMAND;
  delete process.env.GIT_SSH;
  const included = path.join(root, 'work.gitconfig');
  writeFileSync(included, '[core]\n\tsshCommand = ssh -i ~/.ssh/work_key\n');
  const globalFile = path.join(root, 'global.gitconfig');
  writeFileSync(globalFile, '[include]\n\tpath = ' + slash(included) + '\n');
  process.env.GIT_CONFIG_GLOBAL = globalFile;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const r = initRepo(path.join(root, 'r'));
  assert.equal(await createGitWriter().sshCommand(native(r.dir), 'global'), 'ssh -i ~/.ssh/work_key -o BatchMode=yes', 'git itself would use the included key');
});

// @req SEC-GIT-002 AC-5, SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: for a WSL repository the ssh command is read inside WSL, in one process', async () => {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  let answer = '';
  const exec: ExecRead = async (file, args) => { calls.push({ file, args }); return { code: 0, stdout: answer, stderr: '' }; };
  const writer = createGitWriter({ platform: 'win32', exec });
  const wsl: GitTarget = { kind: 'wsl', cwd: '/home/u/r', distro: 'Ubuntu' };
  answer = 'gplink -i k\0';
  assert.equal(await writer.sshCommand(wsl, 'repo'), 'plink -i k -batch');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'wsl.exe');
  assert.deepEqual(calls[0].args.slice(0, 5), ['-d', 'Ubuntu', '-e', 'sh', '-c']);
  assert.deepEqual(calls[0].args.slice(-3), ['sh', '/home/u/r', 'repo'], 'no empty argument: wsl.exe refuses one');
  assert.match(calls[0].args[5], /git config --global --includes --get core\.sshCommand/, 'the global setting with the files it includes');
  answer = 'cssh -F cfg\0gplink\0';
  assert.equal(await writer.sshCommand(wsl, 'repo'), 'ssh -F cfg -o BatchMode=yes');
  answer = 's/usr/bin/ssh\0';
  assert.equal(await writer.sshCommand(wsl, 'repo'), "'/usr/bin/ssh' -o BatchMode=yes");
  answer = '';
  assert.equal(await writer.sshCommand({ kind: 'wsl', cwd: '/r' }, 'global'), 'ssh -o BatchMode=yes');
  assert.deepEqual(calls[calls.length - 1].args.slice(0, 2), ['-e', 'sh']);
  assert.equal(calls[calls.length - 1].args[calls[calls.length - 1].args.length - 1], 'global');
});

// @req SEC-GIT-002 AC-5, SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: the WSL ssh probe really runs in WSL', async (t) => {
  if (process.platform !== 'win32') { t.skip('WSL'); return; }
  const probe = await new Promise<string>((res) => execFile('wsl.exe', ['-e', 'sh', '-c', 'command -v git'], { windowsHide: true, timeout: 30_000 }, (e, so) => res(e ? '' : String(so))));
  if (!probe.trim()) { t.skip('no WSL distribution with git'); return; }
  const saved = { cmd: process.env.GIT_SSH_COMMAND, wslenv: process.env.WSLENV };
  t.after(() => {
    if (saved.cmd === undefined) delete process.env.GIT_SSH_COMMAND; else process.env.GIT_SSH_COMMAND = saved.cmd;
    if (saved.wslenv === undefined) delete process.env.WSLENV; else process.env.WSLENV = saved.wslenv;
  });
  process.env.GIT_SSH_COMMAND = "ssh -F '/tmp/a b'";
  process.env.WSLENV = [saved.wslenv, 'GIT_SSH_COMMAND'].filter(Boolean).join(':');
  assert.equal(await createGitWriter().sshCommand({ kind: 'wsl', cwd: '/tmp' }, 'repo'), "ssh -F '/tmp/a b' -o BatchMode=yes");
});

// @req REL-GIT-001 AC-1
test('REL-GIT-001 AC-1: in real WSL a repository has one key whether the session named the default distro or not', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') { t.skip('WSL'); return; }
  const name = await new Promise<string>((res) => execFile('wsl.exe', ['-e', 'sh', '-c', 'command -v git >/dev/null && printf %s "$WSL_DISTRO_NAME"'], { windowsHide: true, timeout: 30_000 }, (e, so) => res(e ? '' : String(so).trim())));
  if (!name) { t.skip('no WSL distribution with git that names itself'); return; }
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  mkdirSync(path.join(r.dir, 'sub'));
  const linux = '/mnt/' + r.dir[0].toLowerCase() + slash(r.dir.slice(2));
  const writer = createGitWriter();
  const byDefault = await writer.repo({ kind: 'wsl', cwd: linux + '/sub' });
  const byName = await writer.repo({ kind: 'wsl', cwd: linux, distro: name });
  assert.equal(byDefault.key, byName.key);
  assert.ok(byDefault.key.startsWith('wsl:' + name + ':/mnt/') && byDefault.key.endsWith('/.git'), byDefault.key);
  assert.equal(byDefault.toplevel.toLowerCase(), linux.toLowerCase());
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a job stopped between two git runs reads the state again too', async () => {
  const { writer, runs } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const g = gate();
  let waiting = false;
  const { jobId } = jobs.start({
    sessionId: 's1', kind: 'test', target: native('/r'), keys: ['k1'], confirmAbort: false, refs: ['refs/heads/x'],
    run: async (w) => { await w.git(w.target, ['one']); waiting = true; await g.p; await w.git(w.target, ['two']); },
  });
  await until(() => runs.length === 1);
  runs[0].finish();
  await until(() => waiting);
  jobs.abort('s1', jobId, false);
  g.open();
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const st = jobs.get('s1', jobId);
  assert.equal(st.state, 'aborted');
  assert.equal(runs.length, 1, 'the second git never ran');
  assert.deepEqual(st.after, STATE);
});

// @req REL-GIT-001 AC-1
test('REL-GIT-001 AC-1: a job that has ended takes no key and runs no git, so nothing stays held', { timeout: 10_000 }, async () => {
  const { writer, runs } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  let late: WriteContext | null = null;
  const { jobId } = jobs.start({ sessionId: 's1', kind: 'test', target: native('/r'), keys: ['/r/.git'], confirmAbort: true, run: async (w) => { late = w; } });
  await until(() => jobs.get('s1', jobId).state !== 'running');
  const ctx = late as unknown as WriteContext;
  assert.equal(ctx.tryLock('/q/.git'), false);
  await assert.rejects(ctx.git(native('/r'), ['branch', 'x']));
  assert.equal(runs.length, 0);
  const next = jobs.start({ sessionId: 's2', kind: 'test', target: native('/q'), keys: ['/q/.git'], confirmAbort: true, run: async () => {} });
  await until(() => jobs.get('s2', next.jobId).state !== 'running');
});

// @req FR-GIT-017 AC-4, REL-GIT-001 AC-5
test('REL-GIT-001 AC-5: what a job keeps (a stash it made) stays on its status however the job ends', async () => {
  const { writer, runs } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  const kept = { stash: { sha: SHA_B, message: 'm' } };
  const start = (key: string, run: (w: WriteContext) => Promise<unknown>) =>
    jobs.start({ sessionId: 's', kind: 'x', target: native('/' + key), keys: [key], confirmAbort: true, run }).jobId;
  const ok = start('a', async (w) => { w.keep(kept); return 'r'; });
  const failed = start('b', async (w) => { w.keep(kept); throw new GitError('GIT_LOCKED', '/b/.git/index.lock'); });
  const stopped = start('c', async (w) => { w.keep(kept); await w.git(w.target, ['switch', 'x']); });
  await until(() => runs.length === 1);
  jobs.abort('s', stopped, true);
  for (const id of [ok, failed, stopped]) await until(() => jobs.get('s', id).state !== 'running');
  assert.deepEqual([ok, failed, stopped].map((id) => [jobs.get('s', id).state, jobs.get('s', id).kept]), [
    ['succeeded', kept], ['failed', kept], ['aborted', kept],
  ]);
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a stop aborts the signal a job gives the processes it starts itself', async () => {
  const { writer } = fakeWriter();
  const jobs = new GitWriteJobs({ writer, log: quiet });
  let started = false;
  const { jobId } = jobs.start({ sessionId: 's', kind: 'x', target: native('/r'), keys: ['k'], confirmAbort: true, run: (w) => new Promise((_resolve, reject) => {
    started = true;
    w.signal.addEventListener('abort', () => reject(new Error('stopped')));
  }) });
  await until(() => started);
  jobs.abort('s', jobId, true);
  await until(() => jobs.get('s', jobId).state !== 'running', 2000);
  assert.equal(jobs.get('s', jobId).state, 'aborted');
});

// @req REL-GIT-001 AC-6
test('REL-GIT-001 AC-6: a read inside a write takes as much output as a read for the screen (32 MB)', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  const size = 9 * 1024 * 1024;
  r.write('big.txt', 'a'.repeat(size));
  const blob = r.git('hash-object', '-w', 'big.txt').trim();
  const res = await createGitWriter().read(native(r.dir), ['cat-file', 'blob', blob]);
  assert.deepEqual([res.code, res.stdout.length], [0, size]);
});
