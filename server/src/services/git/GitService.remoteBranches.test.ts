// FR-GIT-022, SEC-GIT-002 AC-1/AC-6/AC-7, REL-GIT-001 AC-1/AC-2/AC-4/AC-5/AC-7: remote branch delete, restore and
// the cleanup of the remote-tracking ref through GitService, on real repositories with local bare remotes.
// Run: cwd=server/, npx tsx --test src/services/git/GitService.remoteBranches.test.ts
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { GitService } from './GitService.js';
import { createGitRunner, GitError, type GitErrorCode } from './gitRunner.js';
import { initBare, initRepo, repoAt, tempRoot, type TestRepo } from './testRepo.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await tick(10);
  }
}
const isCode = (code: GitErrorCode) => (e: unknown) => e instanceof GitError && e.code === code;
const slash = (p: string) => p.replace(/\\/g, '/');
const FEAT = 'refs/remotes/origin/feat';

interface Fixture { root: string; remote: string; r: TestRepo; service: GitService; logs: string[]; f: string; h: string }

/**
 * main and feat pushed to a local bare remote (its HEAD: main); feat tracks origin/feat and
 * origin/HEAD points to main. The remote's hooks folder is its own, whatever the global setting.
 */
function fixture(t: TestContext, deps: { remoteBranchTimeoutMs?: number } = {}): Fixture {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const remote = initBare(path.join(root, 'remote.git'));
  repoAt(remote).git('config', 'core.hooksPath', slash(path.join(remote, 'hooks')));
  const r = initRepo(path.join(root, 'r'));
  const h = r.commit('one', { 'a.txt': 'a\n' });
  r.git('remote', 'add', 'origin', slash(remote));
  r.git('push', '-q', '-u', 'origin', 'main');
  r.git('switch', '-q', '-c', 'feat');
  const f = r.commit('two', { 'b.txt': 'b\n' });
  r.git('push', '-q', '-u', 'origin', 'feat');
  r.git('switch', '-q', 'main');
  r.git('remote', 'set-head', 'origin', 'main');
  const logs: string[] = [];
  t.mock.method(console, 'log', (line: unknown) => { logs.push(String(line)); });
  const service = new GitService({
    sessions: { getLastCwd: (id) => (id === 's1' ? r.dir : null), getSessionLaunchCommand: () => 'powershell.exe' },
    runGit: createGitRunner({ wslHelper: null }),
    ...deps,
  });
  return { root, remote, r, service, logs, f, h };
}

async function settle(service: GitService, jobId: string) {
  await until(() => service.writeJob('s1', jobId).state !== 'running');
  return service.writeJob('s1', jobId);
}
async function run(service: GitService, start: Promise<{ jobId: string }>) {
  return settle(service, (await start).jobId);
}

/** The refs of a repository (a bare remote too): name -> sha. */
function refsOf(dir: string): Record<string, string> {
  const out = repoAt(dir).git('for-each-ref', '--format=%(refname) %(objectname)');
  return Object.fromEntries(out.split(/\r?\n/).filter(Boolean).map((l) => l.split(' ') as [string, string]));
}
const tracking = (r: TestRepo) => r.gitMayFail('rev-parse', '-q', '--verify', FEAT).trim() || null;

/** SEC-GIT-002 AC-6: the job's log lines, parsed. */
function writes(logs: string[]): Array<Record<string, unknown>> {
  return logs.filter((l) => l.startsWith('[git-write] ')).map((l) => JSON.parse(l.slice('[git-write] '.length)) as Record<string, unknown>);
}
const gitRuns = (logs: string[], jobId: string) => writes(logs).filter((o) => o.job === jobId && Array.isArray(o.args)).map((o) => o.args as string[]);

function hook(dir: string, name: string, body: string): void {
  const file = path.join(dir, 'hooks', name);
  writeFileSync(file, '#!/bin/sh\n' + body + '\n');
  chmodSync(file, 0o755);
}

// @req FR-GIT-022 AC-1, FR-GIT-022 AC-2, FR-GIT-022 AC-3, SEC-GIT-002 AC-1
test('FR-GIT-022 AC-3: the first confirmation names the remote, the branch, its last commit, the local branches that track it and the commits only it has', async (t) => {
  const { remote, r, service, f } = fixture(t);
  r.git('switch', '-q', '--detach', 'feat');
  const made: string[] = [];
  for (let i = 3; i <= 9; i += 1) made.push(r.commit('t' + i));
  r.git('push', '-q', 'origin', 'HEAD:refs/heads/feat');
  r.git('switch', '-q', 'main');
  r.git('tag', 'v1', made[0]);
  r.git('branch', 'other', f);
  r.git('branch', '-q', '--set-upstream-to=origin/feat', 'other');
  const check = await service.remoteDeleteCheck('s1', FEAT);
  const { commits, ...rest } = check;
  assert.deepEqual(rest, { remote: 'origin', name: 'feat', ref: FEAT, sha: made[6], subject: 't9', upstreamOf: ['feat', 'other'], unique: 6 });
  assert.deepEqual(commits.map((c) => c.subject), ['t9', 't8', 't7', 't6', 't5'], 'the newest five of the six only this branch has');

  // AC-2: the local origin/HEAD marks its branch in the list; the count still leaves origin/HEAD out.
  r.git('remote', 'set-head', 'origin', 'feat');
  const list = await service.branches('s1');
  assert.deepEqual(list.remote.map((b) => [b.name, b.remoteDefault ?? false]), [['origin/feat', true], ['origin/main', false]]);
  assert.equal((await service.remoteDeleteCheck('s1', FEAT)).unique, 6);

  // SEC-GIT-002 AC-1: the remote is one git remote lists, the longest whose name fits.
  r.git('remote', 'add', 'team/one', slash(remote));
  r.git('fetch', '-q', 'team/one');
  const team = await service.remoteDeleteCheck('s1', 'refs/remotes/team/one/feat');
  assert.deepEqual([team.remote, team.name, team.unique, team.commits], ['team/one', 'feat', 0, []]);
  r.git('update-ref', 'refs/remotes/nowhere/x', f);
  await assert.rejects(service.remoteDeleteCheck('s1', 'refs/remotes/nowhere/x'), isCode('INVALID_INPUT'));
  await assert.rejects(service.remoteDeleteCheck('s1', 'refs/remotes/origin/HEAD'), isCode('BRANCH_NOT_FOUND'));
  await assert.rejects(service.remoteDeleteCheck('s1', 'refs/remotes/origin/none'), isCode('BRANCH_NOT_FOUND'));
});

// @req FR-GIT-022 AC-5, FR-GIT-022 AC-8, FR-GIT-022 AC-9, SEC-GIT-002 AC-2, SEC-GIT-002 AC-6, REL-GIT-001 AC-5, REL-GIT-001 AC-7
test('FR-GIT-022 AC-5/AC-8/AC-9: deleted on the remote by its full name with the seen sha as lease, a tag of the same name kept; restored with an empty lease', async (t) => {
  const { remote, r, service, logs, f, h } = fixture(t);
  repoAt(remote).git('tag', 'feat', h);
  const { jobId } = await service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h });
  const running = service.writeJob('s1', jobId);
  assert.deepEqual([running.kind, running.confirmAbort], ['remote-branch-delete', false], 'REL-GIT-001 AC-4: a network write stops without the work tree warning');
  const st = await settle(service, jobId);
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(st.result, { remote: 'origin', branch: 'feat', sha: f });
  const runs = gitRuns(logs, jobId);
  assert.deepEqual(runs.map((a) => a[0]), ['ls-remote', 'push']);
  assert.deepEqual(runs[0], ['ls-remote', '--symref', slash(remote), 'HEAD', 'refs/heads/feat']);
  assert.deepEqual(runs[1], ['push', 'origin', '--force-with-lease=refs/heads/feat:' + f, '--delete', 'refs/heads/feat']);
  const after = refsOf(remote);
  assert.equal(after['refs/heads/feat'], undefined, 'gone from the remote');
  assert.equal(after['refs/tags/feat'], h, 'the tag of the same name stays');
  assert.equal(tracking(r), null, 'AC-8: the remote-tracking ref went with it');
  assert.equal(r.git('rev-parse', 'refs/heads/feat').trim(), f, 'AC-8: the local branch stays');
  assert.equal(r.git('for-each-ref', '--format=%(upstream:track)', 'refs/heads/feat').trim(), '[gone]', 'AC-8: its upstream is gone');
  const last = writes(logs).find((o) => o.job === jobId && o.state);
  assert.deepEqual([last?.kind, last?.state, last?.remote, last?.branch, last?.before, last?.after], ['remote-branch-delete', 'succeeded', 'origin', 'feat', f, null]);

  const back = await run(service, service.restoreRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.equal(back.state, 'succeeded', JSON.stringify(back.error));
  assert.deepEqual([back.kind, back.result], ['remote-branch-restore', { remote: 'origin', branch: 'feat', sha: f }]);
  assert.deepEqual(gitRuns(logs, back.id), [['push', 'origin', '--force-with-lease=refs/heads/feat:', f + ':refs/heads/feat']]);
  assert.equal(refsOf(remote)['refs/heads/feat'], f);
  assert.equal(tracking(r), f);

  // A branch of that name made on the remote since: the restore is refused and the remote keeps it.
  assert.equal((await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }))).state, 'succeeded');
  repoAt(remote).git('update-ref', 'refs/heads/feat', h);
  const taken = await run(service, service.restoreRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([taken.state, taken.error?.code], ['failed', 'REMOTE_CHANGED']);
  assert.deepEqual(taken.error?.data?.urls, [{ url: slash(remote), sha: h }]);
  assert.equal(refsOf(remote)['refs/heads/feat'], h);

  // The name is checked before anything is pushed.
  const bad = await run(service, service.restoreRemoteBranch('s1', { ref: 'refs/remotes/origin/a..b', sha: f, head: h }));
  assert.deepEqual([bad.state, bad.error?.code], ['failed', 'BRANCH_NAME_INVALID']);
  assert.deepEqual(gitRuns(logs, bad.id), []);
});

// @req FR-GIT-022 AC-2
test('FR-GIT-022 AC-2: right before the delete every push URL is asked for its default branch; the push URL decides, not the fetch URL or the local origin/HEAD', async (t) => {
  const { root, remote, r, service, logs, f, h } = fixture(t);
  const clone = (name: string) => {
    const dir = path.join(root, name);
    repoAt(root).git('clone', '-q', '--bare', slash(remote), slash(dir));
    return dir;
  };
  const b = clone('b.git');
  const c = clone('c.git');
  const del = () => run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));

  // The fetch URL's HEAD is main, the push URL's is feat.
  repoAt(b).git('symbolic-ref', 'HEAD', 'refs/heads/feat');
  r.git('config', 'remote.origin.pushurl', slash(b));
  const one = await del();
  assert.deepEqual([one.state, one.error?.code, one.error?.data], ['failed', 'REMOTE_DEFAULT_BRANCH', { url: slash(b) }]);
  assert.deepEqual(gitRuns(logs, one.id).map((a) => a[0]), ['ls-remote'], 'nothing pushed');

  // Two push URLs: the second says feat.
  repoAt(b).git('symbolic-ref', 'HEAD', 'refs/heads/main');
  repoAt(c).git('symbolic-ref', 'HEAD', 'refs/heads/feat');
  r.git('config', '--add', 'remote.origin.pushurl', slash(c));
  const two = await del();
  assert.deepEqual([two.state, two.error?.code, two.error?.data], ['failed', 'REMOTE_DEFAULT_BRANCH', { url: slash(c) }]);
  assert.deepEqual(gitRuns(logs, two.id), [['ls-remote', '--symref', slash(b), 'HEAD', 'refs/heads/feat'], ['ls-remote', '--symref', slash(c), 'HEAD', 'refs/heads/feat']]);
  for (const dir of [remote, b, c]) assert.equal(refsOf(dir)['refs/heads/feat'], f, 'nothing deleted anywhere');

  // The fetch URL and the local origin/HEAD say feat; the only push URL says main: deleted there only.
  repoAt(remote).git('symbolic-ref', 'HEAD', 'refs/heads/feat');
  r.git('remote', 'set-head', 'origin', 'feat');
  r.git('config', '--unset-all', 'remote.origin.pushurl');
  r.git('config', 'remote.origin.pushurl', slash(b));
  const three = await del();
  assert.equal(three.state, 'succeeded', JSON.stringify(three.error));
  assert.deepEqual([refsOf(b)['refs/heads/feat'], refsOf(remote)['refs/heads/feat']], [undefined, f]);

  // A remote whose own HEAD is the branch.
  r.git('config', '--unset-all', 'remote.origin.pushurl');
  r.git('fetch', '-q', 'origin');
  const own = await del();
  assert.deepEqual([own.state, own.error?.code], ['failed', 'REMOTE_DEFAULT_BRANCH']);
  assert.equal(refsOf(remote)['refs/heads/feat'], f);
});

// @req FR-GIT-022 AC-2
test('FR-GIT-022 AC-2: when a push URL cannot tell its default branch nothing is deleted', async (t) => {
  const { root, remote, r, service, logs, f, h } = fixture(t);
  const del = () => run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  r.git('config', 'remote.origin.pushurl', slash(path.join(root, 'nope.git')));
  const missing = await del();
  assert.deepEqual([missing.state, missing.error?.code], ['failed', 'REMOTE_DEFAULT_UNKNOWN']);
  assert.match(missing.error?.detail ?? '', /does not appear to be a git repository/, 'git says why');
  r.git('config', '--unset-all', 'remote.origin.pushurl');
  // An unborn HEAD is not listed, a detached HEAD names no branch.
  repoAt(remote).git('symbolic-ref', 'HEAD', 'refs/heads/nothere');
  const unborn = await del();
  assert.deepEqual([unborn.state, unborn.error?.code], ['failed', 'REMOTE_DEFAULT_UNKNOWN']);
  repoAt(remote).git('update-ref', '--no-deref', 'HEAD', h);
  const detached = await del();
  assert.deepEqual([detached.state, detached.error?.code], ['failed', 'REMOTE_DEFAULT_UNKNOWN']);
  for (const st of [missing, unborn, detached]) assert.deepEqual(gitRuns(logs, st.id).map((a) => a[0]), ['ls-remote']);
  assert.equal(refsOf(remote)['refs/heads/feat'], f);
  assert.equal(tracking(r), f);
});

// @req FR-GIT-022 AC-5, FR-GIT-022 AC-6
test('FR-GIT-022 AC-5/AC-6: a remote branch moved since the check is refused once, read again and reported as changed; nothing local changes', async (t) => {
  const { root, remote, r, service, logs, f, h } = fixture(t);
  const other = repoAt(path.join(root, 'other'));
  repoAt(root).git('clone', '-q', slash(remote), 'other');
  other.git('switch', '-q', 'feat');
  const g = other.commit('moved');
  other.git('push', '-q', 'origin', 'feat');
  const st = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'REMOTE_CHANGED']);
  assert.deepEqual(st.error?.data, { urls: [{ url: slash(remote), sha: g }] });
  assert.match(st.error?.detail ?? '', /stale info/, "git's message as it is");
  assert.deepEqual(gitRuns(logs, st.id), [
    ['ls-remote', '--symref', slash(remote), 'HEAD', 'refs/heads/feat'],
    ['push', 'origin', '--force-with-lease=refs/heads/feat:' + f, '--delete', 'refs/heads/feat'],
    ['ls-remote', slash(remote), 'refs/heads/feat'],
  ], 'one push, then the remote is read again');
  assert.equal(refsOf(remote)['refs/heads/feat'], g);
  assert.equal(tracking(r), f, 'the local remote-tracking ref is not changed');
});

// @req FR-GIT-022 AC-6
test('FR-GIT-022 AC-6: a branch already gone from the remote is reported as gone, not confused by a longer ref or a tag; only the remote-tracking ref is then removed', async (t) => {
  const { remote, r, service, logs, f, h } = fixture(t);
  const bare = repoAt(remote);
  bare.git('update-ref', '-d', 'refs/heads/feat');
  // ls-remote refs/heads/feat lists this one too (it matches the end of a name).
  bare.git('update-ref', 'refs/heads/x/refs/heads/feat', f);
  bare.git('tag', 'feat', h);
  const st = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'REMOTE_GONE']);
  assert.deepEqual(st.error?.data, { urls: [{ url: slash(remote), sha: null }], trackingRef: FEAT });
  assert.deepEqual([refsOf(remote)['refs/heads/x/refs/heads/feat'], refsOf(remote)['refs/tags/feat']], [f, h], 'nothing else deleted');
  assert.equal(tracking(r), f);

  const stale = await run(service, service.pruneRemoteBranch('s1', { ref: FEAT, sha: h, head: h }));
  assert.deepEqual([stale.state, stale.error?.code], ['failed', 'STALE'], 'REL-GIT-001 AC-2');
  const pruned = await run(service, service.pruneRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.equal(pruned.state, 'succeeded', JSON.stringify(pruned.error));
  assert.deepEqual([pruned.kind, pruned.confirmAbort, pruned.result], ['remote-branch-prune', true, { ref: FEAT, sha: f }]);
  assert.deepEqual(gitRuns(logs, pruned.id), [['branch', '-d', '-r', '--end-of-options', 'origin/feat']]);
  assert.equal(tracking(r), null);
  assert.equal(r.git('rev-parse', 'refs/heads/feat').trim(), f, 'the local branch stays');
});

// @req FR-GIT-022 AC-6
test('FR-GIT-022 AC-6: a refusal of the remote (a protected branch) shows its message; the branch and the local refs stay', async (t) => {
  const { remote, r, service, logs, f, h } = fixture(t);
  hook(remote, 'pre-receive', 'echo "GH006: Protected branch update failed for refs/heads/feat." >&2\nexit 1');
  const st = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'REMOTE_REJECTED']);
  assert.match(st.error?.detail ?? '', /GH006: Protected branch update failed/);
  assert.match(st.error?.detail ?? '', /\[remote rejected\] feat \(pre-receive hook declined\)/);
  assert.deepEqual(st.error?.data, { urls: [{ url: slash(remote), sha: f }] });
  assert.equal(gitRuns(logs, st.id).filter((a) => a[0] === 'push').length, 1, 'no second try');
  assert.equal(refsOf(remote)['refs/heads/feat'], f);
  assert.equal(tracking(r), f);
});

/** A stand-in for ssh: upload-pack is served from a local bare repository, receive-pack is refused with this message. */
function fakeSsh(root: string, remote: string, refusal: string, exit: number): { log: string } {
  const log = path.join(root, 'ssh.log');
  const script = path.join(root, 'fake-ssh.sh');
  writeFileSync(script, [
    '#!/bin/sh',
    'for last; do :; done',
    'echo "$last" >> "' + slash(log) + '"',
    'case "$last" in',
    '  *git-upload-pack*) exec git upload-pack "' + slash(remote) + '" ;;',
    '  *git-receive-pack*) printf \'%s\\n\' "' + refusal + '" >&2; exit ' + exit + ' ;;',
    'esac',
    'exit 255',
  ].join('\n') + '\n');
  return { log };
}

// @req FR-GIT-022 AC-7, SEC-GIT-002 AC-7, SEC-GIT-002 AC-6
test('FR-GIT-022 AC-7: a failed authentication is reported as such at once, without a second try or a read again; credentials stay out of the log', async (t) => {
  const { root, remote, r, service, logs, f, h } = fixture(t);
  // No global or system configuration: no credential manager takes part.
  const emptyGlobal = path.join(root, 'empty.gitconfig');
  writeFileSync(emptyGlobal, '');
  const saved = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => {
    if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.g;
    if (saved.s === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.s;
  });
  let requests = 0;
  const server = createServer((_req, res) => { requests += 1; res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="t"' }); res.end(); });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  r.git('config', 'remote.origin.pushurl', 'http://someone:s3cret@127.0.0.1:' + port + '/r.git');
  const http = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([http.state, http.error?.code], ['failed', 'REMOTE_AUTH_FAILED'], JSON.stringify(http.error));
  assert.deepEqual(http.error?.data, { url: 'http://127.0.0.1:' + port + '/r.git' });
  assert.deepEqual(gitRuns(logs, http.id).map((a) => a[0]), ['ls-remote'], 'stopped at the first refusal');
  assert.ok(requests > 0, 'git asked the server');
  assert.equal(logs.some((l) => l.includes('s3cret')), false, 'no credential in the log');
  assert.equal(JSON.stringify(http).includes('s3cret'), false, 'no credential in the status');

  // ssh: reading works, the push is refused for the key.
  const ssh = fakeSsh(root, remote, 'git@example.invalid: Permission denied (publickey).', 255);
  r.git('config', 'core.sshCommand', "sh '" + slash(path.join(root, 'fake-ssh.sh')) + "'");
  r.git('config', 'remote.origin.pushurl', 'ssh://git@example.invalid/r.git');
  const st = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'REMOTE_AUTH_FAILED'], JSON.stringify(st.error));
  assert.match(st.error?.detail ?? '', /Permission denied \(publickey\)/);
  assert.deepEqual(gitRuns(logs, st.id).map((a) => a[0]), ['ls-remote', 'push'], 'not read again after the refusal');
  const calls = readFileSync(ssh.log, 'utf8').split(/\r?\n/).filter((l) => l.includes('git-receive-pack'));
  assert.equal(calls.length, 1, 'one push, no second try');
  assert.equal(refsOf(remote)['refs/heads/feat'], f);
  assert.equal(tracking(r), f);
});

// @req FR-GIT-022 AC-6
test('FR-GIT-022 AC-6: a push refused for missing permission is told apart from a failed authentication', async (t) => {
  const { root, remote, r, service, f, h } = fixture(t);
  fakeSsh(root, remote, 'ERROR: Permission to o/r.git denied to deploy key', 1);
  r.git('config', 'core.sshCommand', "sh '" + slash(path.join(root, 'fake-ssh.sh')) + "'");
  r.git('config', 'remote.origin.pushurl', 'ssh://git@example.invalid/r.git');
  const st = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([st.state, st.error?.code], ['failed', 'REMOTE_PERMISSION_DENIED'], JSON.stringify(st.error));
  assert.match(st.error?.detail ?? '', /Permission to o\/r\.git denied/);
  // SEC-GIT-002 AC-6: a URL leaves the server without its user part.
  assert.deepEqual(st.error?.data, { urls: [{ url: 'ssh://example.invalid/r.git', sha: f }] }, 'read again: the branch is still there');
  assert.equal(refsOf(remote)['refs/heads/feat'], f);
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitForPid(file: string, ms = 30_000): Promise<number> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const text = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
    if (/^\d+$/.test(text)) return Number(text);
    await tick(50);
  }
  throw new Error('no pid in ' + file);
}
const killPid = (pid: number) => { try { process.kill(pid); } catch { /* gone */ } };

// @req REL-GIT-001 AC-4, REL-GIT-001 AC-1, FR-GIT-022 AC-7
test('REL-GIT-001 AC-4: a remote delete past its time limit is ended with every process it started, then the state is read again; the repository is held until then', { timeout: 120_000 }, async (t) => {
  const { root, remote, r, service, f, h } = fixture(t, { remoteBranchTimeoutMs: 8000 });
  const pidFile = path.join(root, 'hook.pid');
  // The hook's shell: its Windows PID under MSYS2, its own PID elsewhere.
  hook(remote, 'pre-receive', 'if [ -r /proc/$$/winpid ]; then cat /proc/$$/winpid; else echo $$; fi > "' + slash(pidFile) + '"\nsleep 60');
  const started = Date.now();
  const { jobId } = await service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h });
  const sh = await waitForPid(pidFile);
  t.after(() => killPid(sh));
  await assert.rejects(service.createBranch('s1', { name: 'x', start: h, startSha: h, head: h }), isCode('REPO_BUSY'), 'REL-GIT-001 AC-1');
  const st = await settle(service, jobId);
  const took = Date.now() - started;
  assert.deepEqual([st.state, st.error?.code], ['failed', 'GIT_TIMEOUT'], JSON.stringify(st.error));
  assert.ok(took >= 8000 && took < 8000 + 20_000, 'ended by the 8 s limit: ' + took + ' ms');
  assert.equal(st.allEnded, undefined, 'every process of the job ended');
  assert.equal(alive(sh), false, "the hook's shell ended with git");
  assert.deepEqual(st.after?.refs, { [FEAT]: f }, 'the state was read again');
  assert.equal(refsOf(remote)['refs/heads/feat'], f);
  assert.equal((await run(service, service.createBranch('s1', { name: 'x', start: h, startSha: h, head: h }))).state, 'succeeded', 'the lock was freed');

  // A stop needs no confirmation for a network write, and ends the same way.
  writeFileSync(pidFile, '');
  const second = await service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h });
  const sh2 = await waitForPid(pidFile);
  t.after(() => killPid(sh2));
  service.abortWriteJob('s1', second.jobId, false);
  const stopped = await settle(service, second.jobId);
  assert.equal(stopped.state, 'aborted', JSON.stringify(stopped.error));
  assert.equal(alive(sh2), false);
  assert.deepEqual(stopped.after?.refs, { [FEAT]: f });
});

// @req REL-GIT-001 AC-2, SEC-GIT-002 AC-1
test('REL-GIT-001 AC-2: a remote-tracking ref or HEAD other than the screen saw, or a remote git remote does not list, pushes nothing', async (t) => {
  const { r, service, logs, f, h } = fixture(t);
  const moved = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: h, head: h }));
  const head = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: f }));
  const restoreHead = await run(service, service.restoreRemoteBranch('s1', { ref: FEAT, sha: f, head: f }));
  r.git('update-ref', 'refs/remotes/nowhere/feat', f);
  const nowhere = await run(service, service.deleteRemoteBranch('s1', { ref: 'refs/remotes/nowhere/feat', sha: f, head: h }));
  assert.deepEqual([moved, head, restoreHead, nowhere].map((s) => [s.state, s.error?.code]), [['failed', 'STALE'], ['failed', 'STALE'], ['failed', 'STALE'], ['failed', 'INVALID_INPUT']]);
  for (const s of [moved, head, restoreHead, nowhere]) assert.deepEqual(gitRuns(logs, s.id), [], 'no git write or network git ran');
  assert.equal(tracking(r), f);
});

// @req FR-GIT-022 AC-2
test('FR-GIT-022 AC-2: a branch that is a symbolic ref on the remote is not deleted: the remote would delete the branch it points to', async (t) => {
  const { remote, r, service, logs, f, h } = fixture(t);
  const bare = repoAt(remote);
  bare.git('symbolic-ref', 'refs/heads/master', 'refs/heads/main');
  bare.git('symbolic-ref', 'refs/heads/alias', 'refs/heads/feat');
  r.git('fetch', '-q', 'origin');
  const toDefault = await run(service, service.deleteRemoteBranch('s1', { ref: 'refs/remotes/origin/master', sha: h, head: h }));
  assert.deepEqual([toDefault.state, toDefault.error?.code, toDefault.error?.data], ['failed', 'REMOTE_DEFAULT_BRANCH', { url: slash(remote) }]);
  const toOther = await run(service, service.deleteRemoteBranch('s1', { ref: 'refs/remotes/origin/alias', sha: f, head: h }));
  assert.deepEqual([toOther.state, toOther.error?.code, toOther.error?.data], ['failed', 'REMOTE_BRANCH_ALIAS', { url: slash(remote), target: 'refs/heads/feat' }]);
  for (const st of [toDefault, toOther]) assert.deepEqual(gitRuns(logs, st.id).map((a) => a[0]), ['ls-remote'], 'nothing pushed');
  const after = refsOf(remote);
  assert.deepEqual([after['refs/heads/main'], after['refs/heads/feat'], after['refs/heads/master'], after['refs/heads/alias']], [h, f, h, f]);
});

// @req FR-GIT-022 AC-6, FR-GIT-022 AC-8, FR-GIT-022 AC-9
test('FR-GIT-022 AC-8: a change one push URL took and another refused is reported as partial, with the sha a restore needs', async (t) => {
  const { root, remote, r, service, f, h } = fixture(t);
  const b = path.join(root, 'b.git');
  repoAt(root).git('clone', '-q', '--bare', slash(remote), slash(b));
  r.git('config', 'remote.origin.pushurl', slash(remote));
  r.git('config', '--add', 'remote.origin.pushurl', slash(b));
  repoAt(b).git('update-ref', 'refs/heads/feat', h);
  const del = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([del.state, del.error?.code], ['failed', 'REMOTE_PARTIAL'], JSON.stringify(del.error));
  assert.deepEqual(del.error?.data, { cause: 'GIT_FAILED', sha: f, urls: [{ url: slash(remote), sha: null }, { url: slash(b), sha: h }] });
  assert.deepEqual([refsOf(remote)['refs/heads/feat'], refsOf(b)['refs/heads/feat'], tracking(r)], [undefined, h, null]);

  // The restore is taken where the branch is gone; the other URL keeps its own.
  const back = await run(service, service.restoreRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([back.state, back.error?.code], ['failed', 'REMOTE_PARTIAL'], JSON.stringify(back.error));
  assert.deepEqual(back.error?.data, { cause: 'GIT_FAILED', sha: f, urls: [{ url: slash(remote), sha: f }, { url: slash(b), sha: h }] });
  assert.deepEqual([refsOf(remote)['refs/heads/feat'], refsOf(b)['refs/heads/feat'], tracking(r)], [f, h, f]);
});

// @req FR-GIT-022 AC-7, FR-GIT-022 AC-8, SEC-GIT-002 AC-7
test('FR-GIT-022 AC-7/AC-8: a push URL that refuses the sign-in after another took the delete: partial, and the remote is not read again', async (t) => {
  const { root, remote, r, service, logs, f, h } = fixture(t);
  const b = path.join(root, 'b.git');
  repoAt(root).git('clone', '-q', '--bare', slash(remote), slash(b));
  fakeSsh(root, b, 'git@example.invalid: Permission denied (publickey).', 255);
  r.git('config', 'core.sshCommand', "sh '" + slash(path.join(root, 'fake-ssh.sh')) + "'");
  r.git('config', 'remote.origin.pushurl', slash(remote));
  r.git('config', '--add', 'remote.origin.pushurl', 'ssh://git@example.invalid/r.git');
  const st = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([st.state, st.error?.code, st.error?.data], ['failed', 'REMOTE_PARTIAL', { cause: 'REMOTE_AUTH_FAILED', sha: f }], JSON.stringify(st.error));
  assert.deepEqual(gitRuns(logs, st.id).map((a) => a[0]), ['ls-remote', 'ls-remote', 'push'], 'not read again');
  assert.deepEqual([refsOf(remote)['refs/heads/feat'], refsOf(b)['refs/heads/feat'], tracking(r)], [undefined, f, null]);
});

// @req FR-GIT-022 AC-8
test('FR-GIT-022 AC-8: deleted on the remote while no fetch refspec maps the branch: done, and the remote-tracking ref left is named', async (t) => {
  const { remote, r, service, f, h } = fixture(t);
  r.git('config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
  const st = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.equal(st.state, 'succeeded', JSON.stringify(st.error));
  assert.deepEqual(st.result, { remote: 'origin', branch: 'feat', sha: f, trackingRef: FEAT });
  assert.equal(refsOf(remote)['refs/heads/feat'], undefined);
  assert.equal(tracking(r), f);
});

// @req SEC-GIT-002 AC-1, FR-GIT-022 AC-2
test('SEC-GIT-002 AC-1: a push URL that reads as an option is never passed to git; nothing is deleted', async (t) => {
  const { remote, r, service, logs, f, h } = fixture(t);
  r.git('config', 'remote.origin.pushurl', '--upload-pack=touch pwned');
  assert.equal(r.git('remote', 'get-url', '--push', 'origin').trim(), '--upload-pack=touch pwned', 'the setup holds');
  const st = await run(service, service.deleteRemoteBranch('s1', { ref: FEAT, sha: f, head: h }));
  assert.deepEqual([st.state, st.error?.code, st.error?.data], ['failed', 'REMOTE_DEFAULT_UNKNOWN', { url: '--upload-pack=touch pwned' }]);
  assert.deepEqual(gitRuns(logs, st.id), []);
  assert.equal(refsOf(remote)['refs/heads/feat'], f);
});
