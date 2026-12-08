// FR-GIT-015 ~ FR-GIT-018, SEC-GIT-002, REL-GIT-001: branch list, create, switch and delete through
// GitService, on real repositories with a local bare remote.
// Run: cwd=server/, npx tsx --test src/services/git/GitService.branches.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitService } from './GitService.js';
import { createGitRunner, GitError, type GitErrorCode, type RunGit } from './gitRunner.js';
import { initBare, initRepo, repoAt, tempRoot, type TestRepo } from './testRepo.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await tick(10);
  }
}
const isCode = (code: GitErrorCode) => (e: unknown) => e instanceof GitError && e.code === code;
const samePath = (a: string | null | undefined, b: string) => !!a && (process.platform === 'win32'
  ? realpathSync.native(a).toLowerCase() === realpathSync.native(b).toLowerCase()
  : realpathSync.native(a) === realpathSync.native(b));

interface Fixture { root: string; remote: string; r: TestRepo; service: GitService; calls: string[][]; cwds: Record<string, string> }

/** main (pushed, upstream origin/main) in a repository with a local bare remote. */
function fixture(
  t: { after: (f: () => void) => void },
  extra: { agents?: Record<string, { name: string; agentRunning: boolean }>; failRead?: (args: readonly string[]) => GitError | undefined } = {},
): Fixture {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const remote = initBare(path.join(root, 'remote.git'));
  const r = initRepo(path.join(root, 'r'));
  r.commit('one', { 'a.txt': 'a\n' });
  r.git('remote', 'add', 'origin', remote);
  r.git('push', '-q', '-u', 'origin', 'main');
  const cwds: Record<string, string> = { s1: r.dir };
  const calls: string[][] = [];
  const real = createGitRunner({ wslHelper: null });
  const counting = ((target, args, opts) => {
    calls.push([...args]);
    const failure = extra.failRead?.(args);
    return failure ? Promise.reject(failure) : real(target, args, opts);
  }) as RunGit;
  const service = new GitService({
    sessions: { getLastCwd: (id) => cwds[id] ?? null, getSessionLaunchCommand: () => 'powershell.exe' },
    listSessionIds: () => Object.keys(cwds),
    sessionAgent: (id) => (cwds[id] ? extra.agents?.[id] ?? { name: id, agentRunning: false } : null),
    runGit: counting,
  });
  return { root, remote, r, service, calls, cwds };
}

async function settle(service: GitService, sessionId: string, jobId: string) {
  await until(() => service.writeJob(sessionId, jobId).state !== 'running');
  return service.writeJob(sessionId, jobId);
}

// @req FR-GIT-015 AC-2, FR-GIT-015 AC-4, FR-GIT-015 AC-5, FR-GIT-015 AC-6
test('FR-GIT-015: the branch list has locals with upstream state, remotes without origin/HEAD, other worktrees; one for-each-ref and the worktree list', async (t) => {
  const { root, r, service, calls, cwds } = fixture(t);
  r.git('switch', '-q', '-c', 'feat');
  r.commit('two', { 'b.txt': 'b\n' });
  r.git('push', '-q', '-u', 'origin', 'feat');
  r.commit('three', { 'b.txt': 'b2\n' });
  r.git('switch', '-q', 'main');
  r.git('branch', 'gone');
  r.git('config', 'branch.gone.remote', 'origin');
  r.git('config', 'branch.gone.merge', 'refs/heads/deleted');
  r.git('remote', 'set-head', 'origin', 'main');
  const wt = path.join(root, 'wt');
  r.git('worktree', 'add', '-q', wt, '-b', 'wtb');
  cwds.s2 = wt;
  const main = r.git('rev-parse', 'HEAD').trim();

  const list = await service.branches('s1');
  assert.deepEqual(list.head, { branch: 'main', detached: false, sha: main });
  assert.deepEqual(list.local.map((b) => b.name), ['feat', 'gone', 'main', 'wtb']);
  const by = Object.fromEntries(list.local.map((b) => [b.name, b]));
  assert.deepEqual(by.main.upstream, { ref: 'refs/remotes/origin/main', name: 'origin/main', gone: false, ahead: 0, behind: 0 });
  assert.equal(by.main.current, true);
  assert.deepEqual([by.feat.upstream?.ahead, by.feat.upstream?.behind, by.feat.subject], [1, 0, 'three']);
  assert.equal(by.gone.upstream?.gone, true, 'upstream configured, tracking ref missing');
  assert.ok(samePath(by.wtb.worktree, wt), String(by.wtb.worktree));
  assert.equal(by.main.worktree, null);
  assert.ok(by.main.time > 1_000_000_000);
  assert.deepEqual(list.remote.map((b) => b.name), ['origin/feat', 'origin/main']);

  calls.length = 0;
  await service.branches('s1');
  assert.deepEqual(calls.map((c) => c[0]).sort(), ['for-each-ref', 'worktree'], 'one for-each-ref and the worktree list');

  const fromWorktree = await service.branches('s2');
  const byWt = Object.fromEntries(fromWorktree.local.map((b) => [b.name, b]));
  assert.equal(byWt.wtb.current, true);
  assert.ok(samePath(byWt.main.worktree, r.dir), 'main is checked out in the main folder');

  r.git('switch', '-q', '--detach', 'HEAD');
  service.invalidateReads();
  const detached = await service.branches('s1');
  assert.deepEqual(detached.head, { branch: null, detached: true, sha: main });
  assert.equal(detached.local.some((b) => b.current), false);
});

const head = (r: TestRepo) => r.git('rev-parse', 'HEAD').trim();
const sym = (r: TestRepo) => r.gitMayFail('symbolic-ref', '-q', 'HEAD').trim();
const ignoreCase = (r: TestRepo) => r.gitMayFail('config', '--bool', 'core.ignorecase').trim() === 'true';
async function run(service: GitService, start: Promise<{ jobId: string }>, sessionId = 's1') {
  const { jobId } = await start;
  return settle(service, sessionId, jobId);
}

// @req FR-GIT-016 AC-2, FR-GIT-016 AC-3, SEC-GIT-002 AC-1, REL-GIT-001 AC-5
test('FR-GIT-016 AC-3: a branch is made at the start sha; refused names write nothing and say why', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'prev');
  r.git('switch', '-q', 'main');
  r.git('branch', 'feat/x');
  r.git('branch', 'solo');
  const create = (name: string) => run(service, service.createBranch('s1', { name, start: h, startSha: h, head: h }));
  const ok = await create('  new-one  ');
  assert.deepEqual([ok.state, ok.result], ['succeeded', { branch: 'new-one', sha: h, switched: false }]);
  assert.equal(r.git('rev-parse', 'refs/heads/new-one').trim(), h);
  assert.equal(sym(r), 'refs/heads/main', 'not switched');
  const refsBefore = r.git('for-each-ref', 'refs/heads');
  const bad: Array<[string, GitErrorCode]> = [
    ['-x', 'BRANCH_NAME_INVALID'], ['a..b', 'BRANCH_NAME_INVALID'], ['x.lock', 'BRANCH_NAME_INVALID'],
    ['@{-1}', 'BRANCH_NAME_INVALID'], ['0123456789abcdef0123456789abcdef01234567', 'BRANCH_NAME_INVALID'], ['F'.repeat(64), 'BRANCH_NAME_INVALID'],
    ['main', 'BRANCH_EXISTS'], ['feat', 'BRANCH_NAME_CONFLICT'], ['solo/sub', 'BRANCH_NAME_CONFLICT'],
  ];
  if (ignoreCase(r)) bad.push(['MAIN', 'BRANCH_EXISTS'], ['Feat', 'BRANCH_NAME_CONFLICT']);
  for (const [name, code] of bad) {
    const st = await create(name);
    assert.deepEqual([st.state, st.error?.code], ['failed', code], name);
  }
  assert.equal(r.git('for-each-ref', 'refs/heads'), refsBefore, 'no refused name made a branch');
  const stale = await run(service, service.createBranch('s1', { name: 'late', start: 'refs/heads/solo', startSha: 'f'.repeat(40), head: h }));
  assert.deepEqual([stale.state, stale.error?.code], ['failed', 'STALE'], 'REL-GIT-001 AC-2: the start moved');
  const noCommit = await run(service, service.createBranch('s1', { name: 'nowhere', start: 'e'.repeat(40), startSha: 'e'.repeat(40), head: h }));
  assert.deepEqual([noCommit.state, noCommit.error?.code], ['failed', 'COMMIT_NOT_FOUND']);
});

// @req FR-GIT-016 AC-5
test('FR-GIT-016 AC-5: a remote start point becomes the upstream; when that fails the branch stays and the failure is reported', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  r.commit('two', { 'b.txt': 'b\n' });
  r.git('push', '-q', 'origin', 'feat');
  r.git('switch', '-q', 'main');
  r.git('branch', '-D', 'feat');
  const f = r.git('rev-parse', 'refs/remotes/origin/feat').trim();
  const st = await run(service, service.createBranch('s1', { name: 'mine', start: 'refs/remotes/origin/feat', startSha: f, head: h }));
  assert.equal(st.state, 'succeeded');
  assert.deepEqual(st.result, { branch: 'mine', sha: f, switched: false, upstream: { ref: 'refs/remotes/origin/feat', set: true } });
  assert.deepEqual([r.git('config', 'branch.mine.remote').trim(), r.git('config', 'branch.mine.merge').trim()], ['origin', 'refs/heads/feat']);
  r.git('update-ref', 'refs/remotes/nowhere/x', h);
  const orphan = await run(service, service.createBranch('s1', { name: 'orphan', start: 'refs/remotes/nowhere/x', startSha: h, head: h }));
  assert.equal(orphan.state, 'succeeded');
  const result = orphan.result as { upstream: { set: boolean; error?: string } };
  assert.equal(result.upstream.set, false);
  assert.ok(result.upstream.error, 'git says why');
  assert.equal(r.git('rev-parse', 'refs/heads/orphan').trim(), h, 'the branch stays');
});

// @req FR-GIT-016 AC-4, FR-GIT-017 AC-4
test('FR-GIT-016 AC-4: make-and-switch switches to the new branch; a refused switch makes no branch; a tag of the same name is no obstacle', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('tag', 'v1');
  const check = await service.switchCheck('s1', null);
  const st = await run(service, service.createBranch('s1', { name: 'v1', start: h, startSha: h, head: h, switch: { token: check.token, mode: 'clean' } }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(st.result, { branch: 'v1', sha: h, switched: true, head: { ref: 'refs/heads/v1', sha: h } });
  assert.equal(sym(r), 'refs/heads/v1');
  r.git('switch', '-q', '-c', 'other');
  const o = r.commit('other a', { 'a.txt': 'other\n' });
  r.git('switch', '-q', 'v1');
  r.write('a.txt', 'mine\n');
  const busy = await service.switchCheck('s1', null);
  assert.equal(busy.changes.total, 1);
  const refused = await run(service, service.createBranch('s1', { name: 'from-other', start: 'refs/heads/other', startSha: o, head: h, switch: { token: busy.token, mode: 'carry' } }));
  assert.deepEqual([refused.state, refused.error?.code, refused.error?.data?.files], ['failed', 'WOULD_OVERWRITE', ['a.txt']]);
  assert.equal(r.gitMayFail('rev-parse', '-q', '--verify', 'refs/heads/from-other').trim(), '', 'no branch was made');
  assert.equal(r.git('show', 'HEAD:a.txt'), 'a\n');
});

// @req FR-GIT-017 AC-3, FR-GIT-017 AC-11, REL-GIT-001 AC-5, SEC-GIT-002 AC-6
test('FR-GIT-017 AC-3: with no change and no agent the switch runs; the result is read from HEAD', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('two', { 'a.txt': 'a2\n', 'b.txt': 'b\n' });
  r.git('switch', '-q', 'main');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  assert.deepEqual(check.changes, { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, total: 0 });
  assert.deepEqual(check.target, { ref: 'refs/heads/feat', sha: f, branch: 'feat', branchSha: f, create: false, upstream: null, upstreamDiffers: false, worktree: null });
  assert.deepEqual([check.head, check.operation, check.detachedUnreachable, check.agents, check.submodules], [{ ref: 'refs/heads/main', sha: h }, null, false, [], []]);
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(st.result, { branch: 'feat', head: { ref: 'refs/heads/feat', sha: f } });
  assert.equal(sym(r), 'refs/heads/feat');
  assert.equal(r.git('show', 'HEAD:a.txt'), 'a2\n');
});

// @req FR-GIT-017 AC-3, FR-GIT-017 AC-4
test('FR-GIT-017 AC-3/AC-4: changes are counted with untracked folders expanded and nested repositories left out; carried, or refused with the files', async (t) => {
  const { r, service } = fixture(t);
  r.commit('c', { 'c.txt': 'c\n' });
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('feat a', { 'a.txt': 'feat\n' });
  r.git('switch', '-q', 'main');
  r.write('c.txt', 'c changed\n');
  r.write('s.txt', 's\n');
  r.git('add', 's.txt');
  r.write('u/one.txt', '1');
  r.write('u/deep/two.txt', '2');
  initRepo(path.join(r.dir, 'nest')).commit('nested');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  assert.deepEqual(check.changes, { staged: 1, unstaged: 1, untracked: 2, conflicted: 0, total: 4 });
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'carry' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.equal(sym(r), 'refs/heads/feat');
  assert.equal(r.git('diff', '--cached', '--name-only').trim(), 's.txt', 'the staged file came along');
  r.write('a.txt', 'local\n');
  const again = await service.switchCheck('s1', 'refs/heads/main');
  const refused = await run(service, service.switchBranch('s1', { ref: 'refs/heads/main', sha: h, head: f, token: again.token, mode: 'carry' }));
  assert.deepEqual([refused.state, refused.error?.code, refused.error?.data?.files], ['failed', 'WOULD_OVERWRITE', ['a.txt']]);
  assert.equal(sym(r), 'refs/heads/feat', 'nothing changed');
});

// @req FR-GIT-017 AC-5
test('FR-GIT-017 AC-5: an ignored file the target branch tracks is not overwritten; the switch is refused with it', async (t) => {
  const { r, service } = fixture(t);
  r.commit('ignore', { '.gitignore': 'secret.env\n' });
  const h = head(r);
  r.git('switch', '-q', '-c', 'tracked');
  r.write('secret.env', 'theirs\n');
  r.git('add', '-f', 'secret.env');
  r.git('commit', '-q', '-m', 'track it');
  const tr = head(r);
  r.git('switch', '-q', 'main');
  r.write('secret.env', 'mine\n');
  const check = await service.switchCheck('s1', 'refs/heads/tracked');
  assert.equal(check.changes.total, 0, 'an ignored file is not a change');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/tracked', sha: tr, head: h, token: check.token, mode: 'clean' }));
  assert.deepEqual([st.state, st.error?.code, st.error?.data?.files], ['failed', 'WOULD_OVERWRITE', ['secret.env']]);
  assert.equal(sym(r), 'refs/heads/main');
  assert.equal(readFileSync(path.join(r.dir, 'secret.env'), 'utf8'), 'mine\n', 'the ignored file is intact');
});

// @req FR-GIT-017 AC-4
test('FR-GIT-017 AC-4: stash-then-switch stashes untracked files too, names the branch and time, reports the stash sha and does not apply it; nothing to stash makes no stash', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('feat a', { 'a.txt': 'feat\n' });
  r.git('switch', '-q', 'main');
  const empty = await service.switchCheck('s1', 'refs/heads/feat');
  const plain = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: empty.token, mode: 'stash' }));
  assert.equal(plain.state, 'succeeded', JSON.stringify(plain.error));
  assert.equal((plain.result as { stash?: unknown }).stash, undefined);
  assert.equal(r.gitMayFail('rev-parse', '-q', '--verify', 'refs/stash').trim(), '', 'no stash for nothing');
  r.git('switch', '-q', 'main');
  service.invalidateReads();
  r.write('a.txt', 'mine\n');
  r.write('new.txt', 'untracked\n');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  assert.equal(check.changes.total, 2);
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'stash' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  const result = st.result as { branch: string; stash: { sha: string; message: string } };
  assert.equal(result.branch, 'feat');
  assert.equal(result.stash.sha, r.git('rev-parse', 'refs/stash').trim(), 'the sha, not stash@{n}');
  assert.match(result.stash.message, /\bmain\b/);
  assert.match(result.stash.message, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  assert.equal(sym(r), 'refs/heads/feat');
  assert.equal(readFileSync(path.join(r.dir, 'a.txt'), 'utf8'), 'feat\n', 'not applied again');
  assert.equal(existsSync(path.join(r.dir, 'new.txt')), false, 'the untracked file went into the stash');
  assert.equal(r.git('stash', 'list').trim().split('\n').length, 1);
});

// @req FR-GIT-017 AC-4
test('FR-GIT-017 AC-4: a stash that leaves a change behind blocks the switch and reports the stash it made', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('feat b', { 'b.txt': 'b\n' });
  r.git('switch', '-q', 'main');
  // The untracked .gitignore hides x.log; once it is stashed, x.log is a change.
  r.write('.gitignore', 'x.log\n');
  r.write('x.log', 'log\n');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  assert.equal(check.changes.total, 1);
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'stash' }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'STASH_FAILED']);
  assert.equal((st.error?.data?.stash as { sha: string }).sha, r.git('rev-parse', 'refs/stash').trim());
  assert.equal(sym(r), 'refs/heads/main', 'not switched');
});

// @req FR-GIT-017 AC-3, REL-GIT-001 AC-2
test('FR-GIT-017 AC-3: a state other than the one the screen saw is not switched to (STALE); a choice that does not fit the changes is refused', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('feat b', { 'b.txt': 'b\n' });
  r.git('switch', '-q', 'main');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  r.write('late.txt', 'appeared after the check\n');
  const changed = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'clean' }));
  assert.deepEqual([changed.state, changed.error?.code], ['failed', 'STALE']);
  const again = await service.switchCheck('s1', 'refs/heads/feat');
  const clean = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: again.token, mode: 'clean' }));
  assert.deepEqual([clean.state, clean.error?.code], ['failed', 'INVALID_INPUT'], 'changes need carry or stash');
  const moved = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: h, head: h, token: again.token, mode: 'carry' }));
  assert.deepEqual([moved.state, moved.error?.code], ['failed', 'STALE'], 'the target is not at the sha the screen saw');
  assert.equal(sym(r), 'refs/heads/main');
});

// @req FR-GIT-017 AC-6
test('FR-GIT-017 AC-6: a merge or bisect in progress, or a conflicted file, blocks the switch', async (t) => {
  const { r, service } = fixture(t);
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('feat a', { 'a.txt': 'feat\n' });
  r.git('switch', '-q', 'main');
  r.commit('main a', { 'a.txt': 'main\n' });
  r.gitMayFail('merge', 'feat');
  const h = head(r);
  const merging = await service.switchCheck('s1', 'refs/heads/feat');
  assert.equal(merging.operation, 'merge');
  assert.equal(merging.changes.conflicted, 1);
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: merging.token, mode: 'carry' }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'OPERATION_IN_PROGRESS']);
  r.git('merge', '--abort');
  // A conflict without an operation: a stash applied over a change.
  r.write('a.txt', 'stashed\n');
  r.git('stash', '-q');
  r.commit('main a2', { 'a.txt': 'main2\n' });
  r.gitMayFail('stash', 'apply');
  const h2 = head(r);
  const conflicted = await service.switchCheck('s1', 'refs/heads/feat');
  assert.deepEqual([conflicted.operation, conflicted.changes.conflicted], [null, 1]);
  const st2 = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h2, token: conflicted.token, mode: 'carry' }));
  assert.deepEqual([st2.state, st2.error?.code], ['failed', 'CONFLICTED_FILES']);
  r.git('checkout', '-q', 'HEAD', '--', 'a.txt');
  r.git('bisect', 'start');
  service.invalidateReads();
  assert.equal((await service.switchCheck('s1', 'refs/heads/feat')).operation, 'bisect');
  r.git('bisect', 'reset');
});

// @req FR-GIT-017 AC-7
test('FR-GIT-017 AC-7: a detached HEAD at a commit nothing else holds is reported; the switch goes on with the confirmed token', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '--detach');
  assert.equal((await service.switchCheck('s1', 'refs/heads/main')).detachedUnreachable, false, 'main holds it');
  const lone = r.commit('lone');
  service.invalidateReads();
  const check = await service.switchCheck('s1', 'refs/heads/main');
  assert.deepEqual([check.head, check.detachedUnreachable], [{ ref: null, sha: lone }, true]);
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/main', sha: h, head: lone, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.equal(sym(r), 'refs/heads/main');
});

// @req FR-GIT-017 AC-8
test('FR-GIT-017 AC-8: sessions in this worktree that run an agent are named, the session itself included; another worktree\'s are not', async (t) => {
  const { root, r, service, cwds } = fixture(t, {
    agents: { s1: { name: 'Claude', agentRunning: true }, s2: { name: 'Codex', agentRunning: true }, s3: { name: 'Gemini', agentRunning: true }, s4: { name: 'idle', agentRunning: false } },
  });
  const h = head(r);
  r.git('branch', 'feat');
  r.write('sub/keep.txt', 'k\n');
  r.commit('sub folder');
  const h2 = head(r);
  const wt = path.join(root, 'wt');
  r.git('worktree', 'add', '-q', wt, '-b', 'wtb');
  Object.assign(cwds, { s2: path.join(r.dir, 'sub'), s3: wt, s4: r.dir });
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  assert.deepEqual(check.agents, [{ sessionId: 's1', name: 'Claude' }, { sessionId: 's2', name: 'Codex' }]);
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: h, head: h2, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
});

// @req FR-GIT-017 AC-9, FR-GIT-018 AC-1
test('FR-GIT-017 AC-9: a branch checked out in another worktree is not switched to; the path is reported', async (t) => {
  const { root, r, service } = fixture(t);
  const h = head(r);
  const wt = path.join(root, 'wt');
  r.git('worktree', 'add', '-q', wt, '-b', 'wtb');
  const check = await service.switchCheck('s1', 'refs/heads/wtb');
  assert.ok(samePath(check.target?.worktree, wt), String(check.target?.worktree));
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/wtb', sha: h, head: h, token: check.token, mode: 'clean' }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'BRANCH_CHECKED_OUT']);
  assert.ok(samePath(st.error?.data?.worktree as string, wt));
  assert.equal(sym(r), 'refs/heads/main');
});

// @req FR-GIT-017 AC-2
test('FR-GIT-017 AC-2: a remote branch makes a local branch that tracks it, under the name checks; an existing local branch with another upstream is reported', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  for (const b of ['feat', 'other', 'x/y']) {
    r.git('switch', '-q', '-c', b);
    r.commit(b);
    r.git('push', '-q', 'origin', b);
  }
  r.git('switch', '-q', 'main');
  r.git('branch', '-D', '-q', 'feat', 'x/y');
  r.git('branch', '-q', '--set-upstream-to=origin/main', 'other');
  r.git('branch', 'x');
  const f = r.git('rev-parse', 'refs/remotes/origin/feat').trim();
  const check = await service.switchCheck('s1', 'refs/remotes/origin/feat');
  assert.deepEqual(check.target, { ref: 'refs/remotes/origin/feat', sha: f, branch: 'feat', branchSha: null, create: true, upstream: null, upstreamDiffers: false, worktree: null });
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/remotes/origin/feat', sha: f, head: h, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(st.result, { branch: 'feat', head: { ref: 'refs/heads/feat', sha: f }, upstream: { ref: 'refs/remotes/origin/feat', set: true } });
  assert.equal(r.git('config', 'branch.feat.merge').trim(), 'refs/heads/feat');
  const o = r.git('rev-parse', 'refs/remotes/origin/other').trim();
  const existing = await service.switchCheck('s1', 'refs/remotes/origin/other');
  assert.deepEqual(
    [existing.target?.create, existing.target?.branchSha, existing.target?.upstream, existing.target?.upstreamDiffers],
    [false, r.git('rev-parse', 'refs/heads/other').trim(), 'refs/remotes/origin/main', true],
  );
  const st2 = await run(service, service.switchBranch('s1', { ref: 'refs/remotes/origin/other', sha: o, head: f, token: existing.token, mode: 'clean' }));
  assert.equal(st2.state, 'succeeded', JSON.stringify(st2.error));
  assert.equal((st2.result as { upstreamDiffers?: boolean }).upstreamDiffers, true);
  assert.equal(sym(r), 'refs/heads/other');
  await assert.rejects(service.switchCheck('s1', 'refs/remotes/origin/x/y'), isCode('BRANCH_NAME_CONFLICT'));
  await assert.rejects(service.switchCheck('s1', 'refs/remotes/origin/nope'), isCode('BRANCH_NOT_FOUND'));
});

// @req FR-GIT-017 AC-11, REL-GIT-001 AC-5
test('FR-GIT-017 AC-11: HEAD moved but a post-checkout hook failed: switched, with the hook output', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('branch', 'feat');
  const hooks = path.join(r.dir, '.git', 'hooks');
  r.git('config', 'core.hooksPath', hooks.replace(/\\/g, '/'));
  const hook = path.join(hooks, 'post-checkout');
  writeFileSync(hook, '#!/bin/sh\necho hook-said-no >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: h, head: h, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.match((st.result as { hookError: string }).hookError, /hook-said-no/);
  assert.equal(sym(r), 'refs/heads/feat');
});

// @req FR-GIT-017 AC-11
test('FR-GIT-017 AC-11: a file whose content does not survive the line-ending attributes is no false positive (a status would flag it)', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  r.write('crlf.txt', 'a\r\nb\r\n');
  r.git('add', 'crlf.txt');
  r.git('commit', '-q', '-m', 'crlf in the blob');
  r.write('.gitattributes', '*.txt text\n');
  r.git('add', '.gitattributes');
  r.git('commit', '-q', '-m', 'attributes');
  const f = head(r);
  // git itself now takes crlf.txt for a change (what this test is about): leave it by force.
  r.git('switch', '-q', '--discard-changes', 'main');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.equal((st.result as { notUpdated?: string[] }).notUpdated, undefined);
  // Control: the work tree file put through the clean side (what a status compares) is not the blob.
  assert.notEqual(r.git('hash-object', 'crlf.txt').trim(), r.git('rev-parse', 'HEAD:crlf.txt').trim());
});

/**
 * Holds files open the way an editor or virus scanner does: others may not delete or replace them,
 * and with share None not even read them.
 */
async function holdOpen(files: ReadonlyArray<readonly [string, 'Read' | 'None']>): Promise<() => Promise<void>> {
  const script = files.map(([, share], i) => `$f${i} = [System.IO.File]::Open($env:BG_HOLD${i}, 'Open', 'Read', '${share}')`).join('; ')
    + "; [Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); [void][Console]::In.ReadLine()";
  const env: Record<string, string | undefined> = { ...process.env };
  files.forEach(([f], i) => { env[`BG_HOLD${i}`] = f; });
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    ps.stdout.on('data', (c: Buffer) => { out += c.toString(); if (out.includes('ready')) resolve(); });
    ps.on('error', reject);
    ps.on('exit', (code) => reject(new Error(`the holder exited (${code})`)));
  });
  return async () => {
    if (ps.exitCode !== null) return;
    const exited = new Promise((res) => ps.once('exit', res));
    ps.stdin.end('\n');
    const timer = setTimeout(() => ps.kill(), 10_000);
    await exited;
    clearTimeout(timer);
  };
}

// @req FR-GIT-017 AC-11
test('FR-GIT-017 AC-11: on Windows a file another process holds open is not replaced or removed while git exits 0: switched, with those files, even one that cannot be read', { skip: process.platform !== 'win32' }, async (t) => {
  const { r, service } = fixture(t);
  r.commit('held files', { 'locked.txt': 'old\n', 'gone.txt': 'g\n', 'held.txt': 'h\n', 'free.txt': 'free\n' });
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  r.write('locked.txt', 'new\n');
  r.write('free.txt', 'free2\n');
  r.git('rm', '-q', 'gone.txt', 'held.txt');
  r.git('commit', '-q', '-am', 'change them');
  const f = head(r);
  r.git('switch', '-q', 'main');
  // Not racily clean: git would read a file to tell whether it changed, and held.txt cannot be read.
  const old = new Date(Date.now() - 10_000);
  for (const name of ['locked.txt', 'gone.txt', 'held.txt', 'free.txt']) utimesSync(path.join(r.dir, name), old, old);
  r.git('update-index', '-q', '--refresh');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  const release = await holdOpen([[path.join(r.dir, 'locked.txt'), 'Read'], [path.join(r.dir, 'gone.txt'), 'Read'], [path.join(r.dir, 'held.txt'), 'None']]);
  let st: Awaited<ReturnType<typeof settle>>;
  try {
    st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'clean' }));
    assert.equal(readFileSync(path.join(r.dir, 'locked.txt'), 'utf8'), 'old\n', 'the scenario: the held file kept its old content');
  } finally {
    await release();
  }
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.equal(sym(r), 'refs/heads/feat');
  assert.deepEqual((st.result as { notUpdated?: string[] }).notUpdated, ['gone.txt', 'held.txt', 'locked.txt']);
});

// @req FR-GIT-017 AC-10, FR-GIT-017 AC-4
test('FR-GIT-017 AC-10: the switch does not enter submodules and lists the ones left at another commit; AC-4: a submodule change blocks stash', async (t) => {
  const { root, r, service } = fixture(t);
  const sub = initRepo(path.join(root, 'subsrc'));
  const s1 = sub.commit('s1', { 's.txt': '1\n' });
  sub.commit('s2', { 's.txt': '2\n' });
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.dir, 'sub');
  r.git('commit', '-q', '-m', 'add sub');
  const m = head(r);
  r.git('switch', '-q', '-c', 'feat');
  repoAt(path.join(r.dir, 'sub')).git('checkout', '-q', s1);
  r.git('add', 'sub');
  r.git('commit', '-q', '-m', 'sub at s1');
  const f = head(r);
  const check = await service.switchCheck('s1', 'refs/heads/main');
  assert.equal(check.changes.total, 0);
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/main', sha: m, head: f, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual((st.result as { submodules?: string[] }).submodules, ['sub']);
  assert.equal(repoAt(path.join(r.dir, 'sub')).git('rev-parse', 'HEAD').trim(), s1, 'the submodule was not touched');
  const blocked = await service.switchCheck('s1', 'refs/heads/feat');
  assert.deepEqual(blocked.submodules, ['sub']);
  const st2 = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: m, token: blocked.token, mode: 'stash' }));
  assert.deepEqual([st2.state, st2.error?.code, st2.error?.data?.submodules], ['failed', 'STASH_SUBMODULES', ['sub']]);
  assert.equal(r.gitMayFail('rev-parse', '-q', '--verify', 'refs/stash').trim(), '', 'checked before any stash');
});

// @req FR-GIT-018 AC-1, FR-GIT-018 AC-2, FR-GIT-018 AC-3, FR-GIT-018 AC-4, FR-GIT-018 AC-6
test('FR-GIT-018 AC-2 ~ AC-6: the delete check counts commits no other ref has, shows the newest five or the last commit, the upstream and the base name; refuses the current branch and another worktree\'s', async (t) => {
  const { root, r, service } = fixture(t);
  r.git('switch', '-q', '-c', 'feat');
  const pushed = r.commit('pushed');
  r.git('push', '-q', '-u', 'origin', 'feat');
  r.git('switch', '-q', '-c', 'solo');
  const solo: string[] = [];
  for (let i = 1; i <= 6; i += 1) solo.push(r.commit(`solo ${i}`));
  r.git('switch', '-q', 'feat');
  const feat = await service.deleteCheck('s1', 'solo');
  assert.deepEqual([feat.name, feat.sha, feat.unique, feat.upstream, feat.base], ['solo', solo[5], 6, null, false]);
  assert.deepEqual(feat.commits.map((c) => c.sha), solo.slice(1).reverse(), 'the newest five');
  const zero = await service.deleteCheck('s1', 'main');
  assert.deepEqual([zero.unique, zero.commits.length, zero.base], [0, 1, true], 'main is named like the base origin/main');
  assert.deepEqual([zero.upstream?.ref, zero.upstream?.gone], ['refs/remotes/origin/main', false]);
  r.git('switch', '-q', 'main');
  service.invalidateReads();
  const kept = await service.deleteCheck('s1', 'feat');
  assert.deepEqual([kept.unique, kept.commits.map((c) => c.sha)], [0, [pushed]], 'origin/feat holds its commit');
  await assert.rejects(service.deleteCheck('s1', 'main'), isCode('BRANCH_IS_CURRENT'));
  const wt = path.join(root, 'wt');
  r.git('worktree', 'add', '-q', wt, '-b', 'wtb');
  await assert.rejects(service.deleteCheck('s1', 'wtb'), (e: unknown) => isCode('BRANCH_CHECKED_OUT')(e) && samePath((e as GitError).data?.worktree as string, wt));
  await assert.rejects(service.deleteCheck('s1', 'nope'), isCode('BRANCH_NOT_FOUND'));
});

// @req FR-GIT-018 AC-5, FR-GIT-018 AC-7, SEC-GIT-002 AC-2, REL-GIT-001 AC-2
test('FR-GIT-018 AC-5/AC-7: deleted with -D only as confirmed; restored with its sha and upstream configuration, not over a branch made since', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  r.commit('pushed');
  r.git('push', '-q', '-u', 'origin', 'feat');
  const f = r.commit('not pushed');
  r.git('switch', '-q', 'main');
  const check = await service.deleteCheck('s1', 'feat');
  assert.equal(check.unique, 1);
  const wrongSha = await run(service, service.deleteBranch('s1', { name: 'feat', sha: h, unique: 1, head: h }));
  assert.deepEqual([wrongSha.state, wrongSha.error?.code], ['failed', 'STALE'], 'the branch is not at the sha the screen saw');
  const wrongCount = await run(service, service.deleteBranch('s1', { name: 'feat', sha: f, unique: 0, head: h }));
  assert.deepEqual([wrongCount.state, wrongCount.error?.code], ['failed', 'STALE'], 'confirmed as if nothing would be lost');
  assert.equal(r.git('rev-parse', 'refs/heads/feat').trim(), f);
  const del = await run(service, service.deleteBranch('s1', { name: 'feat', sha: f, unique: 1, head: h }));
  assert.equal(del.state, 'succeeded', JSON.stringify(del.error));
  assert.deepEqual(del.result, { branch: 'feat', sha: f, upstream: { remote: 'origin', merge: 'refs/heads/feat' } });
  assert.equal(r.gitMayFail('rev-parse', '-q', '--verify', 'refs/heads/feat').trim(), '');
  const back = await run(service, service.restoreBranch('s1', { name: 'feat', sha: f, head: h, upstream: { remote: 'origin', merge: 'refs/heads/feat' } }));
  assert.equal(back.state, 'succeeded', JSON.stringify(back.error));
  assert.deepEqual(back.result, { branch: 'feat', sha: f, upstream: { remote: 'origin', merge: 'refs/heads/feat', set: true } });
  assert.deepEqual([r.git('rev-parse', 'refs/heads/feat').trim(), r.git('config', 'branch.feat.remote').trim(), r.git('config', 'branch.feat.merge').trim()], [f, 'origin', 'refs/heads/feat']);
  const taken = await run(service, service.restoreBranch('s1', { name: 'feat', sha: h, head: h, upstream: null }));
  assert.deepEqual([taken.state, taken.error?.code], ['failed', 'BRANCH_EXISTS']);
  assert.equal(r.git('rev-parse', 'refs/heads/feat').trim(), f, 'the branch made since is kept');
});

// @req REL-GIT-001 AC-1
test('REL-GIT-001 AC-1: a branch write while another write holds the repository is refused (REPO_BUSY)', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  let open!: () => void;
  const gate = new Promise<void>((res) => { open = res; });
  const holder = await service.startWrite('s1', { kind: 'test', confirmAbort: true, run: async () => { await gate; } });
  await assert.rejects(service.createBranch('s1', { name: 'x', start: h, startSha: h, head: h }), isCode('REPO_BUSY'));
  await assert.rejects(service.deleteBranch('s1', { name: 'main', sha: h, unique: 0, head: h }), isCode('REPO_BUSY'));
  open();
  await settle(service, 's1', holder.jobId);
  const st = await run(service, service.createBranch('s1', { name: 'x', start: h, startSha: h, head: h }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
});

// @req FR-GIT-017 AC-4, REL-GIT-001 AC-3
test('FR-GIT-017 AC-4: a stash git made before it failed on a lock is reported with the failure (GIT_LOCKED); nothing is switched', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('feat b', { 'b.txt': 'b\n' });
  r.git('switch', '-q', 'main');
  r.write('a.txt', 'mine\n');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  // stash push saves the stash, then its reset --hard cannot lock HEAD (git 2.45, measured).
  const lock = path.join(r.dir, '.git', 'HEAD.lock');
  writeFileSync(lock, '');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'stash' }));
  rmSync(lock);
  assert.deepEqual([st.state, st.error?.code], ['failed', 'GIT_LOCKED']);
  assert.equal((st.kept?.stash as { sha?: string } | undefined)?.sha, r.git('rev-parse', 'refs/stash').trim());
  assert.equal(sym(r), 'refs/heads/main', 'not switched');
});

// @req FR-GIT-017 AC-4, REL-GIT-001 AC-4
test('FR-GIT-017 AC-4: a stash made before a switch that was stopped is reported with the stop', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('config', 'filter.slow.clean', 'cat');
  r.git('config', 'filter.slow.smudge', 'sleep 4; cat');
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('a slow file', { '.gitattributes': '*.slow filter=slow\n', 'x.slow': 'x\n' });
  r.git('switch', '-q', 'main');
  r.write('a.txt', 'mine\n');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  const { jobId } = await service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'stash' });
  await until(() => service.writeJob('s1', jobId).step === 'switch');
  service.abortWriteJob('s1', jobId, true);
  const st = await settle(service, 's1', jobId);
  assert.equal(st.state, 'aborted');
  assert.equal((st.kept?.stash as { sha?: string } | undefined)?.sha, r.git('rev-parse', 'refs/stash').trim());
});

// @req REL-GIT-001 AC-2, FR-GIT-017 AC-2
test('REL-GIT-001 AC-2: a remote branch whose local branch moved after the check is not switched to (STALE)', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('feat 1');
  r.git('push', '-q', '-u', 'origin', 'feat');
  r.git('switch', '-q', 'main');
  const check = await service.switchCheck('s1', 'refs/remotes/origin/feat');
  assert.equal(check.target?.branchSha, f);
  r.git('branch', '-f', 'feat', h);
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/remotes/origin/feat', sha: f, head: h, token: check.token, mode: 'clean' }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'STALE']);
  assert.equal(sym(r), 'refs/heads/main');
});

// @req FR-GIT-016 AC-3
test('FR-GIT-016 AC-3: a read that fails for another reason than git saying no is that failure, not an invalid name', async (t) => {
  const { r, service } = fixture(t, { failRead: (args) => (args[0] === 'check-ref-format' ? new GitError('GIT_TIMEOUT') : undefined) });
  r.git('switch', '-q', '-c', 'feat');
  r.commit('feat');
  r.git('push', '-q', 'origin', 'feat');
  r.git('switch', '-q', 'main');
  r.git('branch', '-D', '-q', 'feat');
  await assert.rejects(service.switchCheck('s1', 'refs/remotes/origin/feat'), isCode('GIT_TIMEOUT'));
});

// @req FR-GIT-015 AC-4, FR-GIT-017 AC-2
test('FR-GIT-015 AC-4: only <remote>/HEAD is left out; a remote branch whose name ends in /HEAD is listed and can be switched to', async (t) => {
  const { r, service } = fixture(t);
  r.git('branch', 'feature/HEAD');
  r.git('push', '-q', 'origin', 'feature/HEAD');
  r.git('branch', '-D', '-q', 'feature/HEAD');
  r.git('remote', 'set-head', 'origin', 'main');
  const list = await service.branches('s1');
  assert.deepEqual(list.remote.map((b) => b.name), ['origin/feature/HEAD', 'origin/main']);
  assert.equal((await service.switchCheck('s1', 'refs/remotes/origin/feature/HEAD')).target?.branch, 'feature/HEAD');
  await assert.rejects(service.switchCheck('s1', 'refs/remotes/origin/HEAD'), isCode('BRANCH_NOT_FOUND'));
});

// @req FR-GIT-017 AC-6
test('FR-GIT-017 AC-6: a cherry-pick of several commits that stopped and was committed by hand still blocks the switch', async (t) => {
  const { r, service } = fixture(t);
  r.git('switch', '-q', '-c', 'src');
  const c1 = r.commit('c1', { 'a.txt': 'src\n' });
  const c2 = r.commit('c2', { 'b.txt': 'b\n' });
  r.git('switch', '-q', 'main');
  r.commit('m1', { 'a.txt': 'main\n' });
  r.gitMayFail('cherry-pick', c1, c2);
  r.write('a.txt', 'resolved\n');
  r.git('add', 'a.txt');
  r.git('commit', '-q', '--no-edit');
  assert.equal(r.gitMayFail('rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD').trim(), '', 'the scenario: only the sequence is left');
  const h = head(r);
  const check = await service.switchCheck('s1', 'refs/heads/src');
  assert.equal(check.operation, 'cherryPick');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/src', sha: c2, head: h, token: check.token, mode: 'clean' }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'OPERATION_IN_PROGRESS']);
  r.git('cherry-pick', '--quit');
});

// @req FR-GIT-017 AC-11, REL-GIT-001 AC-5
test('FR-GIT-017 AC-11: a hook that fails on a lock after HEAD moved is a hook error, not a failed switch', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('branch', 'feat');
  const hooks = path.join(r.dir, '.git', 'hooks');
  r.git('config', 'core.hooksPath', hooks.replace(/\\/g, '/'));
  const hook = path.join(hooks, 'post-checkout');
  const lock = path.join(r.dir, '.git', 'index.lock').replace(/\\/g, '/');
  writeFileSync(hook, '#!/bin/sh\necho "fatal: Unable to create \'' + lock + '\': File exists." >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: h, head: h, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.match((st.result as { hookError?: string }).hookError ?? '', /index\.lock/);
  assert.equal(sym(r), 'refs/heads/feat');
});

// @req FR-GIT-017 AC-11
test('FR-GIT-017 AC-11: a name whose case alone changed is no false positive where the file system ignores case', async (t) => {
  const { r, service } = fixture(t);
  if (!ignoreCase(r)) { t.skip('this file system keeps case'); return; }
  r.commit('readme', { 'Readme.md': 'r\n' });
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  r.git('mv', 'Readme.md', 'README.md');
  r.git('commit', '-q', '-m', 'case');
  const f = head(r);
  r.git('switch', '-q', 'main');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.equal((st.result as { notUpdated?: string[] }).notUpdated, undefined);
  assert.equal(readFileSync(path.join(r.dir, 'README.md'), 'utf8'), 'r\n');
});

// @req FR-GIT-017 AC-11
test('FR-GIT-017 AC-11: paths a sparse checkout leaves out are no false positive', async (t) => {
  const { r, service } = fixture(t);
  r.commit('two folders', { 'a/x.txt': 'x\n', 'b/y.txt': 'y\n' });
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('change both', { 'a/x.txt': 'x2\n', 'b/y.txt': 'y2\n' });
  r.git('switch', '-q', 'main');
  r.git('sparse-checkout', 'set', 'a');
  const h = head(r);
  assert.equal(existsSync(path.join(r.dir, 'b')), false, 'the scenario: b/ is left out');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.equal((st.result as { notUpdated?: string[] }).notUpdated, undefined);
  assert.equal(readFileSync(path.join(r.dir, 'a', 'x.txt'), 'utf8'), 'x2\n');
});

// @req FR-GIT-017 AC-11
test('FR-GIT-017 AC-11: in a sparse partial clone the check fetches nothing: its end marker is no object name, and left-out paths read no blob', async (t) => {
  const { root, remote, r, service, cwds } = fixture(t);
  r.commit('two folders', { 'a/x.txt': 'x\n', 'b/y.txt': 'y\n' });
  r.git('push', '-q', 'origin', 'main');
  r.git('switch', '-q', '-c', 'feat');
  r.commit('change both', { 'a/x.txt': 'x2\n', 'b/y.txt': 'y2\n' });
  r.git('push', '-q', 'origin', 'feat');
  repoAt(remote).git('config', 'uploadpack.allowFilter', 'true');
  const pcDir = path.join(root, 'pc');
  repoAt(root).git('clone', '-q', '--filter=blob:none', '--sparse', pathToFileURL(remote).href, pcDir);
  const pc = repoAt(pcDir);
  pc.git('sparse-checkout', 'set', 'a');
  pc.git('switch', '-q', 'feat');
  pc.git('switch', '-q', 'main');
  // From here on every fetch leaves a mark and fails.
  writeFileSync(path.join(root, 'up.sh'), '#!/bin/sh\necho x >> "$(dirname "$0")/fetched"\nexit 1\n');
  pc.git('config', 'remote.origin.uploadpack', "sh '" + path.join(root, 'up.sh').replace(/\\/g, '/') + "'");
  cwds.s2 = pcDir;
  const h = head(pc);
  const f = pc.git('rev-parse', 'refs/heads/feat').trim();
  const check = await service.switchCheck('s2', 'refs/heads/feat');
  const st = await run(service, service.switchBranch('s2', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'clean' }), 's2');
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.equal((st.result as { notUpdated?: string[] }).notUpdated, undefined);
  assert.equal(readFileSync(path.join(pcDir, 'a', 'x.txt'), 'utf8').replace(/\r\n/g, '\n'), 'x2\n');
  assert.equal(existsSync(path.join(root, 'fetched')), false, 'nothing was fetched');
});

// @req FR-GIT-017 AC-11, REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a stop during the check after a switch ends its git and the filter git started at once; FR-GIT-017 AC-11: the switch is reported as not checked', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  // Slow only once the switch is over: its post-checkout hook leaves a mark.
  r.git('config', 'filter.late.clean', 'cat');
  r.git('config', 'filter.late.smudge', 'if [ -e .git/switched ]; then touch .git/filtering; sleep 5; touch .git/slept; fi; cat');
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('a filtered file', { '.gitattributes': '*.late filter=late\n', 'x.late': 'x\n' });
  r.git('switch', '-q', 'main');
  const hooks = path.join(r.dir, '.git', 'hooks');
  r.git('config', 'core.hooksPath', hooks.replace(/\\/g, '/'));
  const hook = path.join(hooks, 'post-checkout');
  writeFileSync(hook, '#!/bin/sh\ntouch .git/switched\n');
  chmodSync(hook, 0o755);
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  const { jobId } = await service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'clean' });
  // Stop while cat-file runs the filter, not during an earlier read.
  await until(() => existsSync(path.join(r.dir, '.git', 'filtering')));
  assert.equal(service.writeJob('s1', jobId).step, 'verify');
  const stoppedAt = Date.now();
  service.abortWriteJob('s1', jobId, true);
  const st = await settle(service, 's1', jobId);
  const took = Date.now() - stoppedAt;
  assert.ok(took < 3000, 'ended ' + took + ' ms after the stop (the filter sleeps 5 s)');
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.equal((st.result as { unverified?: boolean }).unverified, true);
  assert.equal(sym(r), 'refs/heads/feat');
  // The filter would mark the end of its sleep: it ended with git.
  await tick(Math.max(0, stoppedAt + 7000 - Date.now()));
  assert.equal(existsSync(path.join(r.dir, '.git', 'slept')), false, 'the filter outlived the stop');
});

// @req FR-GIT-018 AC-2
test('FR-GIT-018 AC-2: a file named like the branch ref does not confuse the delete check', async (t) => {
  const { r, service } = fixture(t);
  r.git('branch', 'side');
  r.write('refs/heads/side', 'not a ref\n');
  const check = await service.deleteCheck('s1', 'side');
  assert.deepEqual([check.name, check.unique, check.commits.length], ['side', 0, 1]);
});

// @req SEC-GIT-002 AC-6
test('SEC-GIT-002 AC-6: a branch write that fails still logs its branch and the sha before it', async (t) => {
  const { r, service } = fixture(t);
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: unknown) => { lines.push(String(line)); });
  const h = head(r);
  r.git('branch', 'feat');
  const logged = (id: string) => lines.filter((l) => l.startsWith('[git-write] '))
    .map((l) => JSON.parse(l.slice('[git-write] '.length)) as Record<string, unknown>)
    .find((o) => o.job === id && o.state);
  const sw = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: h, head: h, token: '0'.repeat(20), mode: 'clean' }));
  const del = await run(service, service.deleteBranch('s1', { name: 'feat', sha: h, unique: 5, head: h }));
  const make = await run(service, service.createBranch('s1', { name: 'feat', start: h, startSha: h, head: h }));
  assert.deepEqual([sw.error?.code, del.error?.code, make.error?.code], ['STALE', 'STALE', 'BRANCH_EXISTS']);
  const pick = (o?: Record<string, unknown>) => [o?.kind, o?.state, o?.error, o?.branch, o?.before];
  assert.deepEqual(pick(logged(sw.id)), ['branch-switch', 'failed', 'STALE', 'feat', h]);
  assert.deepEqual(pick(logged(del.id)), ['branch-delete', 'failed', 'STALE', 'feat', h]);
  assert.deepEqual(pick(logged(make.id)), ['branch-create', 'failed', 'BRANCH_EXISTS', 'feat', null]);
});

// @req FR-GIT-016 AC-5, FR-GIT-018 AC-7, REL-GIT-001 AC-5
test('FR-GIT-016 AC-5, FR-GIT-018 AC-7: a lock that stops only the upstream keeps the branch made and reports the upstream as not set', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('switch', '-q', '-c', 'feat');
  r.commit('two', { 'b.txt': 'b\n' });
  r.git('push', '-q', 'origin', 'feat');
  r.git('switch', '-q', 'main');
  r.git('branch', '-D', '-q', 'feat');
  const f = r.git('rev-parse', 'refs/remotes/origin/feat').trim();
  // Another git holds the configuration: the branch can be made, its upstream not written.
  const lock = path.join(r.dir, '.git', 'config.lock');
  writeFileSync(lock, '');
  const made = await run(service, service.createBranch('s1', { name: 'mine', start: 'refs/remotes/origin/feat', startSha: f, head: h }));
  const back = await run(service, service.restoreBranch('s1', { name: 'again', sha: f, head: h, upstream: { remote: 'origin', merge: 'refs/heads/feat' } }));
  rmSync(lock);
  assert.equal(made.state, 'succeeded', JSON.stringify(made.error));
  assert.deepEqual((made.result as { upstream?: unknown }).upstream, { ref: 'refs/remotes/origin/feat', set: false, error: 'GIT_LOCKED' });
  assert.equal(back.state, 'succeeded', JSON.stringify(back.error));
  assert.deepEqual((back.result as { upstream?: unknown }).upstream, { remote: 'origin', merge: 'refs/heads/feat', set: false, error: 'GIT_LOCKED' });
  assert.deepEqual([r.git('rev-parse', 'refs/heads/mine').trim(), r.git('rev-parse', 'refs/heads/again').trim()], [f, f], 'the branches stay');
});

// @req FR-GIT-017 AC-11
test('FR-GIT-017 AC-11: a file that becomes a folder of the same name is not reported as not changed', async (t) => {
  const { r, service } = fixture(t);
  const h = r.commit('x is a file', { x: 'x\n' });
  r.git('switch', '-q', '-c', 'feat');
  r.git('rm', '-q', 'x');
  const f = r.commit('x is a folder', { 'x/y': 'y\n' });
  r.git('switch', '-q', 'main');
  const check = await service.switchCheck('s1', 'refs/heads/feat');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/feat', sha: f, head: h, token: check.token, mode: 'clean' }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.equal((st.result as { notUpdated?: string[] }).notUpdated, undefined);
  assert.equal(readFileSync(path.join(r.dir, 'x', 'y'), 'utf8'), 'y\n');
});

// @req FR-GIT-017 AC-11
test('FR-GIT-017 AC-11: a switch to the branch HEAD is on that git refuses on a lock fails, since HEAD did not change', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  const check = await service.switchCheck('s1', 'refs/heads/main');
  const lock = path.join(r.dir, '.git', 'index.lock');
  writeFileSync(lock, '');
  const st = await run(service, service.switchBranch('s1', { ref: 'refs/heads/main', sha: h, head: h, token: check.token, mode: 'clean' }));
  rmSync(lock);
  assert.equal(st.state, 'failed', JSON.stringify(st.result));
  assert.equal(st.error?.code, 'GIT_LOCKED');
});

// @req FR-GIT-018 AC-7
test('FR-GIT-018 AC-7: an upstream configuration no fetch refspec maps (a single-branch clone) is kept and restored', async (t) => {
  const { r, service } = fixture(t);
  const h = head(r);
  r.git('config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
  r.git('branch', 'feat');
  r.git('config', 'branch.feat.remote', 'origin');
  r.git('config', 'branch.feat.merge', 'refs/heads/feat');
  const check = await service.deleteCheck('s1', 'feat');
  const del = await run(service, service.deleteBranch('s1', { name: 'feat', sha: check.sha, unique: check.unique, head: h }));
  assert.equal(del.state, 'succeeded', JSON.stringify(del.error));
  const upstream = (del.result as { upstream: { remote: string; merge: string } | null }).upstream;
  assert.deepEqual(upstream, { remote: 'origin', merge: 'refs/heads/feat' });
  const back = await run(service, service.restoreBranch('s1', { name: 'feat', sha: check.sha, head: h, upstream }));
  assert.equal(back.state, 'succeeded', JSON.stringify(back.error));
  assert.deepEqual((back.result as { upstream?: unknown }).upstream, { remote: 'origin', merge: 'refs/heads/feat', set: true });
  assert.deepEqual([r.git('config', 'branch.feat.remote').trim(), r.git('config', 'branch.feat.merge').trim()], ['origin', 'refs/heads/feat']);
});
