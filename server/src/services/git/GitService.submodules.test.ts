// FR-GIT-024, FR-GIT-019 AC-5, SEC-GIT-002 AC-1/AC-2/AC-7, REL-GIT-001 AC-1/AC-4/AC-5/AC-7: submodule init and
// update through GitService, on real repositories with local bare remotes.
// Run: cwd=server/, npx tsx --test src/services/git/GitService.submodules.test.ts
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GitService, type GitServiceDeps } from './GitService.js';
import { createGitRunner, GitError, type GitErrorCode, type GitTarget, type RunGit, type RunGitOptions } from './gitRunner.js';
import type { SubmoduleResult } from './gitSubmodules.js';
import { createGitWriter, writeLockKey, type GitWriter, type RepoDirs, type WriteJobStatus } from './gitWriteJobs.js';
import { addSubmodule, initRepo, repoAt, tempRoot, type TestRepo } from './testRepo.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 120_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await tick(20);
  }
}
const isCode = (code: GitErrorCode) => (e: unknown) => e instanceof GitError && e.code === code;
const slash = (p: string) => p.replace(/\\/g, '/');
const norm = (p: string) => (process.platform === 'win32' ? slash(p).toLowerCase() : p);
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const headOf = (dir: string) => repoAt(dir).git('rev-parse', 'HEAD').trim();
const FILE_ALLOWED = ['[protocol "file"]', '\tallow = always'];
const FORBIDDEN = ['--recursive', '--force', '--remote', '--merge', '--rebase'];

/** The user's own git settings: a global file with these lines and no system file (no credential manager). */
function userConfig(t: TestContext, root: string, lines: string[]): string {
  const file = path.join(root, 'user.gitconfig');
  writeFileSync(file, lines.join('\n') + '\n');
  const saved = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = file;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => {
    if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.g;
    if (saved.s === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.s;
  });
  return file;
}

interface Fixture {
  root: string;
  /** The session repository: a clone of p, its submodules not initialized. */
  s: TestRepo;
  lib: TestRepo;
  libBare: string;
  svc: GitService;
  logs: string[];
  /** What p records: lib for every submodule, deep inside lib. */
  rec: { lib: string; deep: string };
  sessions: Record<string, string>;
}

/**
 * deep.git (one commit) and lib.git (lib, with deep as its submodule "deep") are local bare remotes;
 * p records lib at each of subs. The session repository s is a clone of p.
 */
function fixture(t: TestContext, opts: { subs?: string[]; deps?: Partial<GitServiceDeps>; agents?: Record<string, { name: string; agentRunning: boolean }> } = {}): Fixture {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const deepSrc = initRepo(path.join(root, 'src-deep'));
  const deep = deepSrc.commit('deep', { 'd.txt': 'd\n' });
  const deepBare = path.join(root, 'deep.git');
  repoAt(root).git('clone', '-q', '--bare', deepSrc.dir, deepBare);
  const lib = initRepo(path.join(root, 'src-lib'));
  lib.commit('lib', { 'l.txt': 'l\n' });
  addSubmodule(lib, deepBare, 'deep');
  const recLib = lib.commit('add deep');
  const libBare = path.join(root, 'lib.git');
  repoAt(root).git('clone', '-q', '--bare', lib.dir, libBare);
  lib.git('remote', 'add', 'origin', libBare);
  lib.git('fetch', '-q', 'origin');
  const p = initRepo(path.join(root, 'p'));
  p.commit('p', { 'p.txt': 'p\n' });
  for (const rel of opts.subs ?? ['libs/one', 'libs/two']) addSubmodule(p, libBare, rel);
  p.commit('subs');
  repoAt(root).git('clone', '-q', p.dir, path.join(root, 's'));
  const s = repoAt(path.join(root, 's'));
  s.git('config', 'core.autocrlf', 'false');
  const logs: string[] = [];
  t.mock.method(console, 'log', (line: unknown) => { logs.push(String(line)); });
  const sessions: Record<string, string> = { s: s.dir };
  const svc = new GitService({
    sessions: { getLastCwd: (id) => sessions[id] ?? null, getSessionLaunchCommand: () => 'powershell.exe' },
    listSessionIds: () => Object.keys(sessions),
    runGit: createGitRunner({ wslHelper: null }),
    sessionAgent: (id) => (sessions[id] ? opts.agents?.[id] ?? { name: id, agentRunning: false } : null),
    ...opts.deps,
  });
  return { root, s, lib, libBare, svc, logs, rec: { lib: recLib, deep }, sessions };
}

/** Test setup only: the submodules initialized by git itself, the file transport allowed for this command. */
function initAll(s: TestRepo, recursive = false): void {
  s.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q', ...(recursive ? ['--recursive'] : []));
}

async function settle(svc: GitService, start: Promise<{ jobId: string }>, sessionId = 's'): Promise<WriteJobStatus> {
  const { jobId } = await start;
  await until(() => svc.writeJob(sessionId, jobId).state !== 'running');
  return svc.writeJob(sessionId, jobId);
}
const results = (st: WriteJobStatus) => ((st.result ?? st.kept) as { submodules?: SubmoduleResult[] } | undefined)?.submodules ?? [];
const outcomes = (st: WriteJobStatus) => results(st).map((r) => [r.path, r.outcome, r.reason ?? null]);
function writes(logs: string[]): Array<Record<string, unknown>> {
  return logs.filter((l) => l.startsWith('[git-write] ')).map((l) => JSON.parse(l.slice('[git-write] '.length)) as Record<string, unknown>);
}
const gitRuns = (logs: string[], jobId: string) => writes(logs).filter((o) => o.job === jobId && Array.isArray(o.args)).map((o) => ({ repo: String(o.repo), args: o.args as string[] }));

// @req FR-GIT-024 AC-2, FR-GIT-024 AC-4, FR-GIT-024 AC-7, FR-GIT-024 AC-8, REL-GIT-001 AC-5, REL-GIT-001 AC-7
test('FR-GIT-024 AC-4, AC-8: every submodule is cloned and checked out by its own git, then its own submodules one level down; the parent stays as it was', { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  userConfig(t, f.root, FILE_ALLOWED);
  const parentHead = headOf(f.s.dir);
  const index = f.s.git('ls-files', '--stage');
  const check = await f.svc.submoduleCheck('s', undefined, true);
  assert.deepEqual(check.targets, [
    { path: 'libs/one', name: 'libs/one', recorded: f.rec.lib, condition: 'uninitialized' },
    { path: 'libs/two', name: 'libs/two', recorded: f.rec.lib, condition: 'uninitialized' },
  ]);
  assert.deepEqual([check.repo, check.agents], ['', []]);
  assert.match(check.token, /^[0-9a-f]{20}$/);
  const { jobId } = await f.svc.updateSubmodules('s', { all: true, recursive: true, token: check.token });
  const running = f.svc.writeJob('s', jobId);
  assert.deepEqual([running.kind, running.confirmAbort], ['submodule-update', true], 'REL-GIT-001 AC-4: the stop warns that work trees may be left half changed');
  const st = await settle(f.svc, Promise.resolve({ jobId }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(outcomes(st), [['libs/one', 'success', null], ['libs/one/deep', 'success', null], ['libs/two', 'success', null], ['libs/two/deep', 'success', null]]);
  assert.deepEqual([st.done, st.total], [4, 4], 'FR-GIT-024 AC-7: how many are done');
  for (const rel of ['libs/one', 'libs/two']) assert.equal(headOf(path.join(f.s.dir, rel)), f.rec.lib, rel);
  for (const rel of ['libs/one/deep', 'libs/two/deep']) assert.equal(headOf(path.join(f.s.dir, rel)), f.rec.deep, rel);
  assert.equal(readFileSync(path.join(f.s.dir, 'libs', 'two', 'deep', 'd.txt'), 'utf8'), 'd\n');
  assert.deepEqual(results(st).map((r) => r.head), [f.rec.lib, f.rec.deep, f.rec.lib, f.rec.deep], 'AC-8: HEAD read again');
  // AC-8: the parent's HEAD, index and files outside its submodules are as they were.
  assert.equal(headOf(f.s.dir), parentHead);
  assert.equal(f.s.git('ls-files', '--stage'), index);
  assert.equal(f.s.git('status', '--porcelain', '--ignore-submodules=none'), '');
  // AC-4: one git per submodule, in its parent, never git's own recursion.
  const runs = gitRuns(f.logs, jobId);
  const init = (rel: string) => ['--literal-pathspecs', 'submodule', 'update', '--init', '--checkout', '--', rel];
  assert.deepEqual(runs.map((r) => r.args), [init('libs/one'), init('deep'), init('libs/two'), init('deep')]);
  assert.deepEqual(runs.map((r) => norm(r.repo)), [f.s.dir, path.join(f.s.dir, 'libs', 'one'), f.s.dir, path.join(f.s.dir, 'libs', 'two')].map(norm));
  for (const a of runs.flatMap((r) => r.args)) assert.equal(FORBIDDEN.includes(a), false, a);
  const last = writes(f.logs).find((o) => o.job === jobId && o.state);
  assert.equal(last?.state, 'succeeded');
});

// @req FR-GIT-024 AC-5, SEC-GIT-002 AC-6, SEC-GIT-002 AC-7
test('FR-GIT-024 AC-5: user settings stay as they are: a local path submodule needs the user own protocol.file.allow; credentials never show', { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  const userFile = userConfig(t, f.root, []);
  writeFileSync(path.join(f.s.dir, '.gitmodules'), readFileSync(path.join(f.s.dir, '.gitmodules'), 'utf8').replace(/(\[submodule "libs\/two"\][^[]*url = ).*/, '$1https://someone:s3cret@127.0.0.1:9/lib.git'));
  const check = await f.svc.submoduleCheck('s', undefined, true);
  const st = await settle(f.svc, f.svc.updateSubmodules('s', { all: true, recursive: false, token: check.token }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  const [one, two] = results(st);
  assert.deepEqual([one.path, one.outcome, two.path, two.outcome], ['libs/one', 'failed', 'libs/two', 'failed']);
  assert.match(one.message ?? '', /transport 'file' not allowed/, 'git refused the file transport: the server did not allow it');
  assert.equal(JSON.stringify(st).includes('s3cret'), false, 'no credential in the status');
  assert.equal(JSON.stringify(st).includes('someone'), false, 'no user name in the status');
  assert.equal(f.logs.some((l) => l.includes('s3cret')), false, 'no credential in the log');
  assert.equal(f.s.gitMayFail('config', '--local', '--get-regexp', '^(protocol|url)\\.').trim(), '', 'no setting of the user changed');
  assert.equal(readFileSync(userFile, 'utf8'), '\n');
  assert.deepEqual(readdirSync(path.join(f.s.dir, 'libs', 'one')), [], 'nothing checked out');
  const again = await f.svc.submoduleCheck('s', undefined, true);
  assert.deepEqual(again.targets.map((x) => x.condition), ['uninitialized', 'uninitialized'], 'AC-9: an empty folder is not initialized: fetched again by init');
});

// @req FR-GIT-024 AC-3, FR-GIT-024 AC-4, FR-GIT-024 AC-8, SEC-GIT-002 AC-2
test('FR-GIT-024 AC-3: changes and a merge in progress are left out; a branch HEAD is left on its branch; an unreachable HEAD is confirmed', { timeout: 180_000 }, async (t) => {
  const f = fixture(t, { subs: ['libs/one', 'libs/two', 'libs/three', 'libs/four'] });
  userConfig(t, f.root, FILE_ALLOWED);
  initAll(f.s);
  const sub = (rel: string) => repoAt(path.join(f.s.dir, rel));
  sub('libs/one').write('l.txt', 'changed\n');
  const two = sub('libs/two');
  two.git('switch', '-q', '-c', 'other');
  const other = two.commit('other', { 'o.txt': 'o\n' });
  two.git('switch', '-q', '--detach', f.rec.lib);
  two.git('merge', '-q', '--no-commit', '--no-ff', other);
  const three = sub('libs/three');
  three.git('switch', '-q', '-c', 'topic');
  const topic = three.commit('topic', { 't.txt': 't\n' });
  const four = sub('libs/four');
  const lost = four.commit('lost');
  const check = await f.svc.submoduleCheck('s', undefined, true);
  const L = f.rec.lib;
  assert.deepEqual(check.targets, [
    { path: 'libs/four', name: 'libs/four', recorded: L, condition: 'ready', head: lost, branch: null, unreachable: true },
    { path: 'libs/one', name: 'libs/one', recorded: L, condition: 'ready', head: L, branch: null, skip: 'SUBMODULE_CHANGES' },
    { path: 'libs/three', name: 'libs/three', recorded: L, condition: 'ready', head: topic, branch: 'topic' },
    { path: 'libs/two', name: 'libs/two', recorded: L, condition: 'ready', head: L, branch: null, skip: 'OPERATION_IN_PROGRESS' },
  ]);
  const st = await settle(f.svc, f.svc.updateSubmodules('s', { all: true, recursive: false, token: check.token }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(outcomes(st), [
    ['libs/four', 'success', null], ['libs/one', 'skipped', 'SUBMODULE_CHANGES'], ['libs/three', 'success', null], ['libs/two', 'skipped', 'OPERATION_IN_PROGRESS'],
  ]);
  assert.equal(headOf(four.dir), L, 'the confirmed HEAD was moved');
  assert.equal(headOf(three.dir), L);
  assert.equal(three.gitMayFail('symbolic-ref', '-q', 'HEAD').trim(), '', 'AC-3: detached at the recorded commit');
  assert.equal(three.git('rev-parse', 'refs/heads/topic').trim(), topic, 'AC-3: the branch stays');
  assert.equal(results(st).find((r) => r.path === 'libs/three')?.branch, 'topic');
  assert.equal(readFileSync(path.join(f.s.dir, 'libs', 'one', 'l.txt'), 'utf8'), 'changed\n', 'changes left alone');
  assert.ok(existsSync(path.join(f.s.dir, '.git', 'modules', 'libs', 'two', 'MERGE_HEAD')), 'the merge left alone');
  const runs = gitRuns(f.logs, st.id).map((r) => r.args);
  const sw = ['switch', '--detach', '--no-overwrite-ignore', '--no-recurse-submodules', '--end-of-options', L];
  assert.deepEqual(runs, [sw, sw], 'AC-4: the recorded commit was there: no fetch');
});

// @req FR-GIT-024 AC-3, FR-GIT-024 AC-4
test('FR-GIT-024 AC-3: a submodule whose update is none is left out with its own submodules; .git/config is read before .gitmodules', { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  userConfig(t, f.root, FILE_ALLOWED);
  f.s.git('config', '-f', '.gitmodules', 'submodule.libs/one.update', 'none');
  f.s.git('config', '-f', '.gitmodules', 'submodule.libs/two.update', 'none');
  f.s.git('config', 'submodule.libs/one.update', 'checkout');
  const check = await f.svc.submoduleCheck('s', undefined, true);
  assert.deepEqual(check.targets.map((x) => [x.path, x.skip ?? null]), [['libs/one', null], ['libs/two', 'SUBMODULE_UPDATE_NONE']]);
  const st = await settle(f.svc, f.svc.updateSubmodules('s', { all: true, recursive: true, token: check.token }));
  assert.deepEqual(outcomes(st), [['libs/one', 'success', null], ['libs/one/deep', 'success', null], ['libs/two', 'skipped', 'SUBMODULE_UPDATE_NONE']]);
  assert.deepEqual(readdirSync(path.join(f.s.dir, 'libs', 'two')), []);
  // Initialized with update none in .git/config: left out too.
  f.s.git('config', 'submodule.libs/one.update', 'none');
  assert.equal((await f.svc.submoduleCheck('s', 'libs/one', false)).targets[0].skip, 'SUBMODULE_UPDATE_NONE');
});

// @req FR-GIT-024 AC-2, FR-GIT-017 AC-8, REL-GIT-001 AC-2
test('FR-GIT-024 AC-2: sessions that run an agent in the work tree or a target are named; a check the job no longer sees is STALE', { timeout: 180_000 }, async (t) => {
  const f = fixture(t, { agents: { a0: { name: 'Claude', agentRunning: true }, a1: { name: 'Codex', agentRunning: true }, a2: { name: 'Gemini', agentRunning: true }, a3: { name: 'idle', agentRunning: false } } });
  userConfig(t, f.root, FILE_ALLOWED);
  initAll(f.s);
  const other = initRepo(path.join(f.root, 'other'));
  other.commit('o');
  Object.assign(f.sessions, { a0: f.s.dir, a1: path.join(f.s.dir, 'libs', 'one'), a2: other.dir, a3: path.join(f.s.dir, 'libs', 'two') });
  const check = await f.svc.submoduleCheck('s', undefined, true);
  assert.deepEqual(check.agents, [{ sessionId: 'a0', name: 'Claude' }, { sessionId: 'a1', name: 'Codex' }]);
  const one = await f.svc.submoduleCheck('s', 'libs/two', false);
  assert.deepEqual(one.agents, [{ sessionId: 'a0', name: 'Claude' }], 'the parent work tree counts for one submodule too');
  repoAt(path.join(f.s.dir, 'libs', 'two')).commit('moved');
  const st = await settle(f.svc, f.svc.updateSubmodules('s', { all: true, recursive: false, token: check.token }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'STALE']);
  assert.deepEqual(gitRuns(f.logs, st.id), [], 'nothing ran');
});

// @req FR-GIT-024 AC-4, FR-GIT-024 AC-9, SEC-GIT-002 AC-2, REL-GIT-001 AC-5
test('FR-GIT-024 AC-4, AC-9: a missing recorded commit is fetched from the remote, then by its sha; one the remote lacks fails and is fetched again later', { timeout: 240_000 }, async (t) => {
  const f = fixture(t);
  userConfig(t, f.root, FILE_ALLOWED);
  f.s.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q', 'libs/one');
  const pushed = f.lib.commit('pushed', { 'n.txt': 'n\n' });
  f.lib.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  const local = f.lib.commit('local only', { 'z.txt': 'z\n' });
  f.s.git('update-index', '--cacheinfo', '160000,' + pushed + ',libs/one');
  f.s.git('update-index', '--cacheinfo', '160000,' + local + ',libs/two');
  f.s.git('-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'bump');
  const check = await f.svc.submoduleCheck('s', undefined, true);
  const st = await settle(f.svc, f.svc.updateSubmodules('s', { all: true, recursive: false, token: check.token }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(outcomes(st), [['libs/one', 'success', null], ['libs/two', 'failed', 'SUBMODULE_COMMIT_MISSING']]);
  assert.equal(headOf(path.join(f.s.dir, 'libs', 'one')), pushed);
  assert.equal(results(st)[1].incomplete, true, 'AC-9: cloned, not checked out: fetched again from the result');
  assert.deepEqual(gitRuns(f.logs, st.id).map((r) => r.args), [
    ['fetch', '--no-recurse-submodules', 'origin'],
    ['switch', '--detach', '--no-overwrite-ignore', '--no-recurse-submodules', '--end-of-options', pushed],
    ['--literal-pathspecs', 'submodule', 'update', '--init', '--checkout', '--', 'libs/two'],
  ]);
  await f.svc.repoTree('s', { rescan: true });
  const half = await f.svc.submoduleCheck('s', 'libs/two', false);
  assert.deepEqual(half.targets, [{ path: 'libs/two', name: 'libs/two', recorded: local, condition: 'incomplete' }]);
  const miss = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: false, token: half.token }, 'libs/two'));
  assert.deepEqual(outcomes(miss), [['libs/two', 'failed', 'SUBMODULE_COMMIT_MISSING']]);
  assert.deepEqual(gitRuns(f.logs, miss.id).map((r) => r.args), [['fetch', '--no-recurse-submodules', 'origin'], ['fetch', '--no-recurse-submodules', 'origin', local]]);
  assert.deepEqual(readdirSync(path.join(f.s.dir, 'libs', 'two')), ['.git'], 'nothing forced while the commit is missing');

  f.lib.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  const ok = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: false, token: (await f.svc.submoduleCheck('s', 'libs/two', false)).token }, 'libs/two'));
  assert.deepEqual(outcomes(ok), [['libs/two', 'success', null]]);
  const modules = path.join(f.s.dir, '.git', 'modules', 'libs', 'two');
  const runs = gitRuns(f.logs, ok.id).map((r) => r.args);
  assert.deepEqual(runs.map((a) => a.filter((x) => !x.startsWith('--git-dir=') && !x.startsWith('--work-tree='))), [['fetch', '--no-recurse-submodules', 'origin'], ['checkout', '-f', '--no-recurse-submodules', local]]);
  assert.equal(norm(runs[1][0]), norm('--git-dir=' + modules), 'SEC-GIT-002 AC-2: the git directory named');
  assert.equal(norm(runs[1][1]), norm('--work-tree=' + path.join(f.s.dir, 'libs', 'two')));
  assert.equal(headOf(path.join(f.s.dir, 'libs', 'two')), local);
  assert.equal(readFileSync(path.join(f.s.dir, 'libs', 'two', 'z.txt'), 'utf8'), 'z\n');
});

// @req FR-GIT-024 AC-9, FR-GIT-024 AC-3, SEC-GIT-002 AC-2
test('FR-GIT-024 AC-9: fetching again fills a folder holding nothing but .git; a folder with anything else is never forced', { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  userConfig(t, f.root, FILE_ALLOWED);
  f.s.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q', 'libs/one');
  const dir = path.join(f.s.dir, 'libs', 'one');
  for (const e of readdirSync(dir)) if (e !== '.git') rmSync(path.join(dir, e), { recursive: true, force: true });
  rmSync(path.join(f.s.dir, '.git', 'modules', 'libs', 'one', 'index'));
  await f.svc.repoTree('s');
  writeFileSync(path.join(dir, 'mine.txt'), 'mine\n');
  const busy = await f.svc.submoduleCheck('s', 'libs/one', false);
  assert.deepEqual([busy.targets[0].condition, busy.targets[0].skip], ['ready', 'SUBMODULE_CHANGES'], 'with a file in it, it is not "not fully fetched"');
  const st = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: false, token: busy.token }, 'libs/one'));
  assert.deepEqual(outcomes(st), [['libs/one', 'skipped', 'SUBMODULE_CHANGES']]);
  assert.deepEqual(gitRuns(f.logs, st.id), []);
  assert.equal(readFileSync(path.join(dir, 'mine.txt'), 'utf8'), 'mine\n');
  rmSync(path.join(dir, 'mine.txt'));
  const check = await f.svc.submoduleCheck('s', 'libs/one', false);
  assert.deepEqual(check.targets, [{ path: 'libs/one', name: 'libs/one', recorded: f.rec.lib, condition: 'incomplete' }], 'AC-3: not a change');
  const ok = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: false, token: check.token }, 'libs/one'));
  assert.deepEqual(outcomes(ok), [['libs/one', 'success', null]]);
  assert.deepEqual(gitRuns(f.logs, ok.id).map((r) => r.args.slice(2)), [['checkout', '-f', '--no-recurse-submodules', f.rec.lib]], 'the commit was there: no fetch');
  assert.equal(readFileSync(path.join(dir, 'l.txt'), 'utf8'), 'l\n');
  assert.equal(repoAt(dir).git('status', '--porcelain').trim(), '');
});

// @req FR-GIT-024 AC-3, SEC-GIT-002 AC-1, SEC-GIT-002 AC-2
test('FR-GIT-024 AC-3, SEC-GIT-002 AC-1, AC-2: an uninitialized submodule whose folder is not empty is left out (git would check out over it), and so is a folder that is a junction', { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  userConfig(t, f.root, FILE_ALLOWED);
  initAll(f.s);
  // A deinit leaves .git/modules/<name>: git then checks out into the folder without looking at what is in it (git 2.45, measured).
  f.s.git('submodule', 'deinit', '-q', '--', 'libs/one');
  const one = path.join(f.s.dir, 'libs', 'one');
  assert.deepEqual(readdirSync(one), []);
  writeFileSync(path.join(one, 'l.txt'), 'MINE\n');
  const two = path.join(f.s.dir, 'libs', 'two');
  rmSync(two, { recursive: true, force: true });
  const elsewhere = path.join(f.root, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, two, 'junction');
  const check = await f.svc.submoduleCheck('s', undefined, true);
  assert.deepEqual(check.targets.map((x) => [x.path, x.condition, x.skip ?? null]), [['libs/one', 'uninitialized', 'WOULD_OVERWRITE'], ['libs/two', 'uninitialized', 'REPO_NODE_NOT_FOUND']]);
  const st = await settle(f.svc, f.svc.updateSubmodules('s', { all: true, recursive: false, token: check.token }));
  assert.deepEqual(outcomes(st), [['libs/one', 'skipped', 'WOULD_OVERWRITE'], ['libs/two', 'skipped', 'REPO_NODE_NOT_FOUND']]);
  assert.equal(readFileSync(path.join(one, 'l.txt'), 'utf8'), 'MINE\n', 'nothing checked out over it');
  assert.deepEqual(readdirSync(elsewhere), [], 'nothing written through the junction');
  assert.deepEqual(gitRuns(f.logs, st.id), [], 'no git ran');
  // AC-9: an empty folder is fetched again by init.
  rmSync(path.join(one, 'l.txt'));
  const again = await f.svc.submoduleCheck('s', 'libs/one', false);
  assert.deepEqual(again.targets.map((x) => [x.condition, x.skip ?? null]), [['uninitialized', null]]);
  const ok = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: false, token: again.token }, 'libs/one'));
  assert.deepEqual(outcomes(ok), [['libs/one', 'success', null]]);
  assert.equal(headOf(one), f.rec.lib);
});

// @req FR-GIT-024 AC-9, SEC-GIT-002 AC-2
test('FR-GIT-024 AC-9, SEC-GIT-002 AC-2: the folder is looked at again right before checkout -f; a file that came while fetching is never forced over', { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  userConfig(t, f.root, FILE_ALLOWED);
  f.s.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q', 'libs/one');
  const dir = path.join(f.s.dir, 'libs', 'one');
  const modules = path.join(f.s.dir, '.git', 'modules', 'libs', 'one');
  for (const e of readdirSync(dir)) if (e !== '.git') rmSync(path.join(dir, e), { recursive: true, force: true });
  rmSync(path.join(modules, 'index'));
  const pushed = f.lib.commit('pushed', { 'n.txt': 'n\n' });
  f.lib.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  f.s.git('update-index', '--cacheinfo', '160000,' + pushed + ',libs/one');
  // Something writing into the folder while the commit is fetched: a hook the fetch runs.
  writeFileSync(path.join(modules, 'hooks', 'reference-transaction'), '#!/bin/sh\n[ "$1" = committed ] && [ ! -e l.txt ] && echo MINE > l.txt\nexit 0\n');
  const check = await f.svc.submoduleCheck('s', 'libs/one', false);
  assert.deepEqual(check.targets.map((x) => [x.condition, x.recorded]), [['incomplete', pushed]]);
  const st = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: false, token: check.token }, 'libs/one'));
  assert.deepEqual(outcomes(st), [['libs/one', 'skipped', 'SUBMODULE_CHANGES']], 'AC-3: left out, with the reason');
  assert.deepEqual(gitRuns(f.logs, st.id).map((r) => r.args), [['fetch', '--no-recurse-submodules', 'origin']], 'no checkout -f');
  assert.equal(readFileSync(path.join(dir, 'l.txt'), 'utf8').replace(/\r/g, ''), 'MINE\n');
});

// @req FR-GIT-024 AC-4, FR-GIT-017 AC-5
test('FR-GIT-024 AC-4: an ignored file in the way of the recorded commit is not overwritten: the submodule fails and names it', { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  userConfig(t, f.root, FILE_ALLOWED);
  const ignoring = f.lib.commit('ignore gen', { '.gitignore': 'gen.txt\n' });
  f.lib.write('gen.txt', 'tracked\n');
  f.lib.git('add', '-f', 'gen.txt');
  f.lib.git('commit', '-q', '-m', 'track gen');
  const tracking = f.lib.git('rev-parse', 'HEAD').trim();
  f.lib.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  initAll(f.s);
  const one = repoAt(path.join(f.s.dir, 'libs', 'one'));
  one.git('fetch', '-q', 'origin');
  one.git('switch', '-q', '--detach', ignoring);
  one.write('gen.txt', 'mine\n');
  f.s.git('update-index', '--cacheinfo', '160000,' + tracking + ',libs/one');
  const check = await f.svc.submoduleCheck('s', 'libs/one', false);
  assert.equal(check.targets[0].skip, undefined, 'an ignored file is no change');
  const st = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: false, token: check.token }, 'libs/one'));
  assert.deepEqual(outcomes(st), [['libs/one', 'failed', 'WOULD_OVERWRITE']]);
  assert.deepEqual(results(st)[0].files, ['gen.txt']);
  assert.equal(readFileSync(path.join(one.dir, 'gen.txt'), 'utf8'), 'mine\n');
  assert.equal(headOf(one.dir), ignoring);
});

// @req FR-GIT-024 AC-4, FR-GIT-024 AC-8, REL-GIT-001 AC-1
test('FR-GIT-024 AC-4, AC-8: going down, a child another write holds is skipped (REPO_BUSY), one that would need a confirmation is skipped, and children off the record are told', { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  userConfig(t, f.root, FILE_ALLOWED);
  initAll(f.s, true);
  const deepDir = path.join(f.s.dir, 'libs', 'one', 'deep');
  f.sessions.h = deepDir;
  const hold = gate();
  const held = await f.svc.startWrite('h', { kind: 'hold', confirmAbort: false, run: () => hold.p });
  const check = await f.svc.submoduleCheck('s', 'libs/one', false);
  const busy = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: true, token: check.token }, 'libs/one'));
  assert.deepEqual(outcomes(busy), [['libs/one', 'success', null], ['libs/one/deep', 'skipped', 'REPO_BUSY']]);
  hold.open();
  await until(() => f.svc.writeJob('h', held.jobId).state !== 'running');

  const moved = repoAt(deepDir).commit('moved');
  const plain = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: false, token: (await f.svc.submoduleCheck('s', 'libs/one', false)).token }, 'libs/one'));
  assert.deepEqual(outcomes(plain), [['libs/one', 'success', null]]);
  assert.deepEqual(results(plain)[0].differing, ['libs/one/deep'], 'AC-8: told apart from the result');
  const down = await settle(f.svc, f.svc.updateSubmodules('s', { all: false, recursive: true, token: (await f.svc.submoduleCheck('s', 'libs/one', false)).token }, 'libs/one'));
  assert.deepEqual(outcomes(down), [['libs/one', 'success', null], ['libs/one/deep', 'skipped', 'SUBMODULE_UNREACHABLE']]);
  assert.equal(headOf(deepDir), moved, 'a child is not moved off a commit it could lose');
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitForPid(file: string, ms = 60_000): Promise<number> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const text = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
    if (/^\d+$/.test(text)) return Number(text);
    await tick(50);
  }
  throw new Error('no pid in ' + file);
}
const killPid = (pid: number) => { try { process.kill(pid); } catch { /* gone */ } };

/** libs/one fetched over ssh by an ssh command that never answers; it writes the Windows PID of its shell. */
function hangingSsh(f: Fixture): { lines: string[]; pidFile: string } {
  const pidFile = path.join(f.root, 'ssh.pid');
  const script = path.join(f.root, 'hang-ssh.sh');
  writeFileSync(script, '#!/bin/sh\nif [ -r /proc/$$/winpid ]; then cat /proc/$$/winpid; else echo $$; fi > "' + slash(pidFile) + '"\nsleep 60\n');
  writeFileSync(path.join(f.s.dir, '.gitmodules'), readFileSync(path.join(f.s.dir, '.gitmodules'), 'utf8').replace(/(\[submodule "libs\/one"\][^[]*url = ).*/, '$1ssh://git@example.invalid/lib.git'));
  return { lines: [...FILE_ALLOWED, '[core]', "\tsshCommand = sh '" + slash(script) + "'"], pidFile };
}

// @req FR-GIT-024 AC-6, REL-GIT-001 AC-4, REL-GIT-001 AC-1, FR-GIT-024 AC-8
test('FR-GIT-024 AC-6: a submodule past its time limit is ended with every process it started and fails alone; the repositories are held until then', { timeout: 180_000 }, async (t) => {
  const f = fixture(t, { deps: { submoduleTimeoutMs: 8000 } });
  const ssh = hangingSsh(f);
  userConfig(t, f.root, ssh.lines);
  const check = await f.svc.submoduleCheck('s', undefined, true);
  const started = Date.now();
  const { jobId } = await f.svc.updateSubmodules('s', { all: true, recursive: false, token: check.token });
  const pid = await waitForPid(ssh.pidFile);
  t.after(() => killPid(pid));
  const h = headOf(f.s.dir);
  await assert.rejects(f.svc.createBranch('s', { name: 'x', start: h, startSha: h, head: h }), isCode('REPO_BUSY'), 'REL-GIT-001 AC-1: the parent is held');
  const st = await settle(f.svc, Promise.resolve({ jobId }));
  const took = Date.now() - started;
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(outcomes(st), [['libs/one', 'failed', 'GIT_TIMEOUT'], ['libs/two', 'success', null]]);
  assert.ok(took >= 8000 && took < 8000 + 60_000, 'ended by the 8 s limit: ' + took + ' ms');
  assert.equal(alive(pid), false, 'the ssh command ended with git');
  assert.equal(st.allEnded, undefined);
  assert.equal(headOf(path.join(f.s.dir, 'libs', 'two')), f.rec.lib);
  assert.equal((await settle(f.svc, f.svc.createBranch('s', { name: 'x', start: h, startSha: h, head: h }))).state, 'succeeded', 'the lock was freed');
});

// @req REL-GIT-001 AC-4, FR-GIT-024 AC-7
test('REL-GIT-001 AC-4: a submodule job stops only with the confirmation; every process ends and what finished stays on its status', { timeout: 180_000 }, async (t) => {
  const f = fixture(t, { subs: ['libs/a', 'libs/one'] });
  const ssh = hangingSsh(f);
  userConfig(t, f.root, ssh.lines);
  const check = await f.svc.submoduleCheck('s', undefined, true);
  const { jobId } = await f.svc.updateSubmodules('s', { all: true, recursive: false, token: check.token });
  const pid = await waitForPid(ssh.pidFile);
  t.after(() => killPid(pid));
  const running = f.svc.writeJob('s', jobId);
  assert.deepEqual([running.current, running.done, running.total], ['libs/one', 1, 2], 'FR-GIT-024 AC-7');
  assert.throws(() => f.svc.abortWriteJob('s', jobId, false), isCode('INVALID_INPUT'));
  f.svc.abortWriteJob('s', jobId, true);
  const st = await settle(f.svc, Promise.resolve({ jobId }));
  assert.equal(st.state, 'aborted', JSON.stringify(st.error));
  assert.equal(alive(pid), false);
  assert.deepEqual(outcomes(st), [['libs/a', 'success', null]], 'what finished before the stop');
});

// @req FR-GIT-024 AC-1, FR-GIT-019 AC-5, SEC-GIT-002 AC-1
test('FR-GIT-024 AC-1: only a mapped submodule node, or the session repository or a submodule with submodules, is taken', { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  userConfig(t, f.root, FILE_ALLOWED);
  initAll(f.s);
  const embedded = initRepo(path.join(f.s.dir, 'embedded'));
  embedded.commit('e');
  f.s.git('-c', 'advice.addEmbeddedRepo=false', 'add', 'embedded');
  const nested = initRepo(path.join(f.s.dir, 'nested'));
  nested.commit('n');
  const two = path.join(f.s.dir, 'libs', 'two');
  for (const e of readdirSync(two)) if (e !== '.git') rmSync(path.join(two, e), { recursive: true, force: true });
  rmSync(path.join(f.s.dir, '.git', 'modules', 'libs', 'two', 'index'));
  await f.svc.repoTree('s');
  await assert.rejects(f.svc.submoduleCheck('s', 'embedded', false), isCode('REPO_NODE_NOT_FOUND'), 'unmapped');
  await assert.rejects(f.svc.submoduleCheck('s', 'nope', false), isCode('REPO_NODE_NOT_FOUND'));
  await assert.rejects(f.svc.submoduleCheck('s', 'nested', false), isCode('INVALID_INPUT'), 'a nested repository is no submodule');
  await assert.rejects(f.svc.submoduleCheck('s', 'nested', true), isCode('INVALID_INPUT'), 'AC-1: no submodule items on a nested repository');
  await assert.rejects(f.svc.submoduleCheck('s', 'libs/two', true), isCode('REPO_NODE_INCOMPLETE'));
  await assert.rejects(f.svc.submoduleCheck('s', undefined, false), isCode('INVALID_INPUT'));
  assert.deepEqual((await f.svc.submoduleCheck('s', 'libs/one', true)).targets.map((x) => [x.path, x.condition]), [['libs/one/deep', 'uninitialized']]);
  assert.deepEqual((await f.svc.submoduleCheck('s', 'libs/two', false)).targets.map((x) => x.condition), ['incomplete'], 'fetched again from its own node');
  await assert.rejects(f.svc.updateSubmodules('s', { all: true, recursive: false, token: '0'.repeat(20) }, 'embedded'), isCode('REPO_NODE_NOT_FOUND'));
});

// @req REL-GIT-001 AC-1, FR-GIT-024 AC-2
test('REL-GIT-001 AC-1, FR-GIT-024 AC-2: in a WSL session of the default distro the job opens the folders the check opened, and holds each submodule under the distro name', { timeout: 120_000 }, async (t) => {
  // WSL stands in: /home/u is the temp folder and its git the host's; the writer names the distro, as WSL's does.
  const LX = '/home/u';
  let win = '';
  const toWin = (p: string) => (p === LX || p.startsWith(LX + '/') ? path.join(win, p.slice(LX.length)) : p);
  const toLx = (s: string) => s.replace(new RegExp(slash(win).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), LX);
  const nat = (x: GitTarget): GitTarget => (x.kind === 'wsl' ? { kind: 'native', cwd: toWin(x.cwd) } : x);
  const host = createGitRunner({ wslHelper: null });
  const runGit = (async (x: GitTarget, args: readonly string[], opts: RunGitOptions) => {
    const out: unknown = await host(nat(x), args, opts);
    return typeof out === 'string' ? toLx(out) : out;
  }) as RunGit;
  const real = createGitWriter();
  const named = (x: GitTarget, d: RepoDirs): RepoDirs => {
    const [toplevel, gitDir, commonDir] = [d.toplevel, d.gitDir, d.commonDir].map((p) => toLx(slash(p)));
    return { toplevel, gitDir, commonDir, key: writeLockKey({ kind: 'wsl', cwd: x.cwd, distro: 'Fake' }, commonDir, 'win32'), distro: 'Fake' };
  };
  const hold = gate();
  let held = false;
  const writer: GitWriter = {
    ...real,
    repo: async (x) => named(x, await real.repo(nat(x))),
    checkTopLevel: async (x) => named(x, await real.checkTopLevel(nat(x))),
    read: async (x, args, opts) => {
      // The job's last read for a submodule; the job holds its repositories here.
      if (args.includes('--ignore-submodules=dirty')) { held = true; await hold.p; }
      const r = await real.read(nat(x), args, opts);
      return { ...r, stdout: toLx(r.stdout) };
    },
  };
  const cwds: Record<string, string> = { w: LX + '/s', w1: LX + '/s/libs/one', w2: LX + '/s/libs/two' };
  const f = fixture(t, { deps: {
    platform: 'win32',
    sessions: { getLastCwd: (id) => cwds[id] ?? null, getSessionLaunchCommand: () => 'wsl.exe' },
    runGit, writer, wslPath: async (p) => toWin(p),
  } });
  win = realpathSync.native(f.root);
  initAll(f.s);
  const check = await f.svc.submoduleCheck('w', undefined, true);
  assert.deepEqual(check.targets.map((x) => [x.path, x.condition, x.head, x.skip ?? null]), [['libs/one', 'ready', f.rec.lib, null], ['libs/two', 'ready', f.rec.lib, null]]);
  const { jobId } = await f.svc.updateSubmodules('w', { all: true, recursive: false, token: check.token });
  try {
    await until(() => held || f.svc.writeJob('w', jobId).state !== 'running', 60_000);
    const mid = f.svc.writeJob('w', jobId);
    assert.equal(mid.state, 'running', 'FR-GIT-024 AC-2: the job sees what the check saw: ' + JSON.stringify(mid.error));
    // A write in the submodule, keyed by the writer under the distro name, waits for the job.
    await assert.rejects(f.svc.startWrite('w1', { kind: 'probe', confirmAbort: false, run: async () => null }), isCode('REPO_BUSY'));
    // REL-GIT-001 AC-1: one the job has not come to yet is held from the start.
    await assert.rejects(f.svc.startWrite('w2', { kind: 'probe', confirmAbort: false, run: async () => null }), isCode('REPO_BUSY'));
  } finally {
    hold.open();
  }
  const st = await settle(f.svc, Promise.resolve({ jobId }), 'w');
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(outcomes(st), [['libs/one', 'success', null], ['libs/two', 'success', null]]);
});
