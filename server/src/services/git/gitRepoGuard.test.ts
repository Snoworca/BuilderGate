// SEC-GIT-003: a git read runs nothing the repository's own configuration names, and shows what it did before.
// Run: cwd=server/, npx tsx --test src/services/git/gitRepoGuard.test.ts
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createGitRunner, defaultRunGitFile, type GitTarget, type RunGitFile } from './gitRunner.js';
import { guardedArgs } from './gitRepoGuard.js';
import { GitService } from './GitService.js';
import { terminalLikeEnv } from './gitWriteEnv.js';
import { createGitWriter } from './gitWriteJobs.js';
import { startWriteProcess } from './gitWriteProcess.js';
import { createWslGitHelper } from './gitWslHelper.js';
import { addSubmodule, initRepo, repoAt, tempRoot, type TestRepo } from './testRepo.js';

const slash = (p: string) => p.replace(/\\/g, '/');
const native = (cwd: string): GitTarget => ({ kind: 'native', cwd });

/** Every git command the runner starts, without the options in front of the subcommand. */
function recorder() {
  const commands: string[] = [];
  const run: RunGitFile = (file, args, options) => {
    commands.push(args.filter((a, i) => !a.startsWith('-') && args[i - 1] !== '-c')[0]);
    return defaultRunGitFile(file, args, options);
  };
  return { commands, run };
}

function fixture(t: TestContext) {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const marker = path.join(root, 'ran.txt');
  return {
    root,
    /** A command that leaves a mark and passes its input on. */
    command: "echo ran >> '" + slash(marker) + "'; cat",
    ran: () => existsSync(marker),
    reset: () => rmSync(marker, { force: true }),
  };
}

function serviceFor(cwd: string, run?: RunGitFile): GitService {
  return new GitService({
    sessions: { getLastCwd: () => cwd, getSessionLaunchCommand: () => null },
    runGit: createGitRunner({ wslHelper: null, ...(run ? { run } : {}) }),
  });
}

function withUserConfig(t: TestContext, file: string) {
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = file;
  t.after(() => { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; });
}

/** Same content, new time: git has to read the file again, through its filter. */
const touch = (r: TestRepo, rel: string) => { const at = new Date(Date.now() - 60_000 * (1 + Math.floor(Math.random() * 1000))); utimesSync(path.join(r.dir, rel), at, at); };

function filteredRepo(dir: string, attribute = 'filter=mark'): TestRepo {
  const r = initRepo(dir);
  r.commit('one', { '.gitattributes': '*.txt ' + attribute + '\n', 'a.txt': 'one\n' });
  return r;
}

async function readsRunNothing(f: ReturnType<typeof fixture>, r: TestRepo, touched: () => void, label: string) {
  touched();
  r.git('--no-optional-locks', 'status', '--porcelain');
  assert.ok(f.ran(), label + ': the fixture works, plain git runs the command');
  f.reset();
  const service = serviceFor(r.dir);
  const summary = await service.summary('s');
  assert.ok(summary.repo, label);
  assert.equal(f.ran(), false, label + ': summary');
  await service.status('s');
  await service.diff('s', { src: 'unstaged', path: 'a.txt' });
  assert.equal(f.ran(), false, label + ': status and diff');
}

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a filter in .git/config does not run', async (t) => {
  for (const key of ['clean', 'process'] as const) {
    const f = fixture(t);
    const r = filteredRepo(path.join(f.root, 'r'));
    r.git('config', 'filter.mark.' + key, f.command);
    r.git('config', 'filter.mark.required', key === 'clean' ? 'true' : 'false');
    touch(r, 'a.txt');
    r.gitMayFail('--no-optional-locks', 'status', '--porcelain');
    assert.ok(f.ran(), key + ': the fixture works');
    f.reset();
    const summary = await serviceFor(path.join(r.dir)).summary('s');
    assert.ok(summary.repo && summary.counts.unstaged === 0, key + ': the unchanged file is not shown as changed');
    assert.equal(f.ran(), false, key);
  }
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a filter in an included file, the worktree configuration or a linked worktree does not run', async (t) => {
  const f = fixture(t);
  const section = (command: string) => '[filter "mark"]\n\tclean = "' + command + '"\n';
  const included = filteredRepo(path.join(f.root, 'included'));
  writeFileSync(path.join(included.dir, '.git', 'more.conf'), section(f.command));
  included.git('config', 'include.path', 'more.conf');
  await readsRunNothing(f, included, () => touch(included, 'a.txt'), 'include.path');

  const conditional = filteredRepo(path.join(f.root, 'conditional'));
  writeFileSync(path.join(conditional.dir, '.git', 'more.conf'), section(f.command));
  conditional.git('config', 'includeIf.onbranch:main.path', 'more.conf');
  await readsRunNothing(f, conditional, () => touch(conditional, 'a.txt'), 'includeIf');

  const own = filteredRepo(path.join(f.root, 'own'));
  own.git('config', 'extensions.worktreeConfig', 'true');
  own.git('config', '--worktree', 'filter.mark.clean', f.command);
  await readsRunNothing(f, own, () => touch(own, 'a.txt'), 'config.worktree');

  const main = filteredRepo(path.join(f.root, 'main'));
  main.git('config', 'filter.mark.clean', f.command);
  main.git('worktree', 'add', '-q', path.join(f.root, 'linked'));
  const linked = repoAt(path.join(f.root, 'linked'));
  f.reset();
  await readsRunNothing(f, linked, () => touch(linked, 'a.txt'), 'linked worktree');
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a filter in the configuration of a submodule, at any depth, does not run', async (t) => {
  const f = fixture(t);
  const leaf = filteredRepo(path.join(f.root, 'leaf'));
  const middle = initRepo(path.join(f.root, 'middle'));
  middle.commit('one', { 'm.txt': 'm\n' });
  addSubmodule(middle, leaf.dir, 'deep');
  middle.commit('deep');
  const top = filteredRepo(path.join(f.root, 'top'), 'text');
  const sub = addSubmodule(top, middle.dir, 'libs/sub');
  top.commit('sub', { 'inner/x.md': 'x' });
  sub.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
  const deep = repoAt(path.join(sub.dir, 'deep'));
  deep.git('config', 'filter.mark.clean', f.command);
  await readsRunNothing(f, top, () => touch(deep, 'a.txt'), 'nested submodule');

  // From a folder below the top, the same submodules are read.
  touch(deep, 'a.txt');
  await serviceFor(path.join(top.dir, 'inner')).summary('s');
  assert.equal(f.ran(), false, 'from a subfolder');

  // The state of a submodule still shows.
  deep.write('a.txt', 'changed\n');
  const changed = await serviceFor(top.dir).summary('s');
  assert.ok(changed.repo && changed.counts.unstaged === 1, 'a change inside a submodule is still shown');
  assert.equal(f.ran(), false);
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1, AC-5: a filter whose name cannot be turned off ends the read instead of running', async (t) => {
  const f = fixture(t);
  const r = filteredRepo(path.join(f.root, 'r'), 'filter=a=b');
  writeFileSync(path.join(r.dir, '.git', 'config'), readFileSync(path.join(r.dir, '.git', 'config'), 'utf8') + '[filter "a=b"]\n\tclean = "' + f.command + '"\n');
  touch(r, 'a.txt');
  await assert.rejects(serviceFor(r.dir).summary('s'), (e: { code?: string }) => e.code === 'GIT_FAILED');
  assert.equal(f.ran(), false);
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: the index refresh after a slow status runs no hook of the repository', async (t) => {
  const f = fixture(t);
  const r = initRepo(path.join(f.root, 'r'));
  r.commit('one', { 'a.txt': 'one\n' });
  mkdirSync(path.join(r.dir, '.git', 'hooks'), { recursive: true });
  writeFileSync(path.join(r.dir, '.git', 'hooks', 'post-index-change'), '#!/bin/sh\n' + f.command.replace('; cat', '') + '\n', { mode: 0o755 });
  touch(r, 'a.txt');
  r.git('update-index', '-q', '--refresh');
  assert.ok(f.ran(), 'the fixture works');
  f.reset();
  touch(r, 'a.txt');
  await createGitRunner({ wslHelper: null })(native(r.dir), ['update-index', '-q', '--refresh'], { repoKey: r.dir });
  assert.equal(f.ran(), false);
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a missing object of a partial clone is not fetched with a program the repository names', async (t) => {
  const f = fixture(t);
  const origin = initRepo(path.join(f.root, 'origin'));
  origin.commit('one', { 'a.txt': 'one\n' });
  const sha = origin.commit('two', { 'a.txt': 'two\n' });
  origin.git('config', 'uploadpack.allowFilter', 'true');
  origin.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const url = 'file://' + (slash(origin.dir).startsWith('/') ? '' : '/') + slash(origin.dir);
  const partial = (name: string) => {
    repoAt(f.root).git('clone', '-q', '--no-local', '--filter=blob:none', '--no-checkout', url, name);
    return repoAt(path.join(f.root, name));
  };
  const show = (r: TestRepo) => serviceFor(r.dir).diff('s', { src: 'commit', sha, path: 'a.txt' });
  assert.equal((await show(partial('plain'))).hunks.length, 1, 'a partial clone still fetches what it lacks');

  const program = f.command.replace('; cat', '');
  const named = partial('named');
  named.git('config', 'remote.origin.uploadpack', program + '; git-upload-pack');
  await assert.rejects(show(named), (e: { code?: string }) => e.code === 'GIT_FAILED');
  assert.equal(f.ran(), false, 'uploadpack');

  // The user's own ssh command is used; it fails here.
  const userConfig = path.join(f.root, 'user.gitconfig');
  writeFileSync(userConfig, '[core]\n\tsshCommand = false\n');
  withUserConfig(t, userConfig);
  const ssh = partial('ssh');
  ssh.git('config', 'remote.origin.url', 'ssh://example.invalid/r');
  ssh.git('config', 'core.sshCommand', program + ';');
  await assert.rejects(show(ssh), (e: { code?: string }) => e.code === 'GIT_FAILED');
  assert.equal(f.ran(), false, 'sshCommand');
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: what the repository names for a fetch gives way to the user configuration', async () => {
  const settings = [
    ['system', 'credential.helper', 'manager'], ['global', 'credential.https://example.com.helper', 'store'], ['local', 'credential.helper', 'repo-helper'],
    ['local', 'core.sshcommand', 'repo-ssh'], ['worktree', 'core.gitproxy', 'repo-proxy'], ['local', 'remote.origin.vcs', 'x'], ['local', 'core.bare', 'false'],
  ];
  const out = settings.map(([scope, key, value]) => scope + '\0' + key + '\n' + value + '\0').join('');
  const args = await guardedArgs({ kind: 'wsl', cwd: '/r' }, ['show'], async () => out, true);
  assert.deepEqual(args.filter((o) => o !== '-c'), [
    'credential.helper=', 'credential.helper=manager', 'credential.https://example.com.helper=store',
    'core.sshcommand=ssh', 'protocol.git.allow=never', 'protocol.x.allow=never', 'show',
  ]);
});

/** The index changed as someone who makes a repository by hand can, its checksum put right. */
function rewriteIndex(r: TestRepo, change: (index: Buffer) => void) {
  const file = path.join(r.git('rev-parse', '--absolute-git-dir').trim(), 'index');
  const index = readFileSync(file);
  change(index);
  createHash('sha1').update(index.subarray(0, -20)).digest().copy(index, index.length - 20);
  writeFileSync(file, index);
}

/** A repository with a filter of its own in a folder of the parent, and the commit it is at. */
function filteredChild(f: ReturnType<typeof fixture>, dir: string): { child: TestRepo; sha: string } {
  const child = filteredRepo(dir);
  child.git('config', 'filter.mark.clean', f.command);
  return { child, sha: child.git('rev-parse', 'HEAD').trim() };
}

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1, AC-5: a filter whose name is not UTF-8 ends the read instead of running', async (t) => {
  const f = fixture(t);
  const r = initRepo(path.join(f.root, 'r'));
  const name = Buffer.from([0xff, 0xfe]);
  r.write('.gitattributes', Buffer.concat([Buffer.from('*.txt filter='), name, Buffer.from('\n')]));
  r.commit('one', { 'a.txt': 'one\n' });
  appendFileSync(path.join(r.dir, '.git', 'config'), Buffer.concat([Buffer.from('[filter "'), name, Buffer.from('"]\n\tclean = "' + f.command + '"\n')]));
  touch(r, 'a.txt');
  r.git('--no-optional-locks', 'status', '--porcelain');
  assert.ok(f.ran(), 'the fixture works');
  f.reset();
  await assert.rejects(serviceFor(r.dir).summary('s'), (e: { code?: string }) => e.code === 'GIT_FAILED');
  assert.equal(f.ran(), false);
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a submodule that a hand-made index hides does not have its filter run', async (t) => {
  // git takes every mode of the gitlink kind for one.
  for (const mode of ['0000e1a4', '0001e000']) {
    for (const nested of [false, true]) {
      const f = fixture(t);
      const top = initRepo(path.join(f.root, 'top'));
      top.commit('one', { 'b.txt': 'b\n' });
      let holder = top;
      if (nested) {
        const middle = initRepo(path.join(f.root, 'middle'));
        middle.commit('one', { 'm.txt': 'm\n' });
        holder = addSubmodule(top, middle.dir, 'mid');
      }
      const { child, sha } = filteredChild(f, path.join(holder.dir, 'sub'));
      holder.git('update-index', '--add', '--cacheinfo', '160000,' + sha + ',sub');
      rewriteIndex(holder, (index) => Buffer.from(mode, 'hex').copy(index, index.indexOf(Buffer.from([0, 0, 0xe0, 0]))));
      await readsRunNothing(f, top, () => touch(child, 'a.txt'), mode + (nested ? ' nested' : ''));
    }
  }
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a submodule in a folder that a sparse index holds as one entry does not have its filter run', async (t) => {
  const f = fixture(t);
  const top = initRepo(path.join(f.root, 'top'));
  top.commit('one', { 'r.txt': 'r\n', 'dir/x.txt': 'x\n' });
  const before = top.git('rev-parse', 'HEAD:dir').trim();
  top.git('sparse-checkout', 'init', '--cone', '--sparse-index');
  const { child, sha } = filteredChild(f, path.join(top.dir, 'dir', 'sub'));
  // The folder's tree is changed for one with a submodule, in HEAD and in the index.
  const mktree = (input: string) => execFileSync('git', ['mktree', '--missing'], { cwd: top.dir, input, encoding: 'utf8' }).trim();
  const after = mktree('160000 commit ' + sha + '\tsub\n100644 blob ' + top.git('rev-parse', 'HEAD:dir/x.txt').trim() + '\tx.txt\n');
  const root = mktree('040000 tree ' + after + '\tdir\n100644 blob ' + top.git('rev-parse', 'HEAD:r.txt').trim() + '\tr.txt\n');
  top.git('update-ref', 'HEAD', top.git('commit-tree', root, '-m', 'two').trim());
  rewriteIndex(top, (index) => {
    const at = index.indexOf(Buffer.from(before, 'hex'));
    assert.ok(at > 0, 'the index is sparse');
    for (let i = at; i >= 0; i = index.indexOf(Buffer.from(before, 'hex'), i + 1)) Buffer.from(after, 'hex').copy(index, i);
  });
  await readsRunNothing(f, top, () => touch(child, 'a.txt'), 'sparse index');
});

// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-4: submodules show as git shows them, in a sparse checkout too', async (t) => {
  const f = fixture(t);
  const lib = initRepo(path.join(f.root, 'lib'));
  lib.commit('one', { 'a.txt': 'one\n' });
  const middle = initRepo(path.join(f.root, 'middle'));
  middle.commit('one', { 'm.txt': 'm\n' });
  addSubmodule(middle, lib.dir, 'deep');
  middle.commit('deep');
  const top = initRepo(path.join(f.root, 'top'));
  top.commit('one', { 'b.txt': 'b\n', 'away/x.txt': 'x\n', 'here/y.txt': 'y\n' });
  const sub = (rel: string, from = lib) => addSubmodule(top, from.dir, rel);
  sub('here/modified').write('a.txt', 'two\n');
  sub('here/untracked').write('new.txt', 'n\n');
  sub('here/moved').commit('two', { 'a.txt': 'two\n' });
  sub('here/ignored').write('a.txt', 'two\n');
  top.git('config', 'submodule.here/ignored.ignore', 'all');
  const nested = sub('here/nested', middle);
  nested.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
  repoAt(path.join(nested.dir, 'deep')).write('a.txt', 'two\n');
  top.git('commit', '-qm', 'subs');
  repoAt(path.join(top.dir, 'here/moved')).commit('three', { 'a.txt': 'three\n' });
  const run = createGitRunner({ wslHelper: null });
  const args = ['status', '--porcelain=v2', '--branch', '-z', '-unormal', '-M'];
  const same = async (label: string) => {
    const plain = top.git(...args);
    assert.match(plain, /S\.M\..*here\/modified/, label);
    assert.equal(await run(native(top.dir), args, { repoKey: top.dir }), plain, label);
    assert.equal(await run(native(top.dir), ['diff', '--numstat', '-z'], { repoKey: top.dir }), top.git('diff', '--numstat', '-z'), label);
  };
  await same('checked out whole');
  top.git('sparse-checkout', 'set', '--cone', '--sparse-index', 'here');
  await same('sparse index');
});

/** A partial clone that lacks what the search for a rename in its index compares. */
function partialClone(f: ReturnType<typeof fixture>): (name: string) => TestRepo {
  const origin = initRepo(path.join(f.root, 'origin'));
  const lines = (n: number) => Array.from({ length: 200 }, (_, i) => 'line ' + (i + n)).join('\n') + '\n';
  origin.commit('one', { 'dir/b.txt': lines(0) });
  rmSync(path.join(origin.dir, 'dir', 'b.txt'));
  origin.commit('two', { 'dir/c.txt': lines(1) });
  origin.git('config', 'uploadpack.allowFilter', 'true');
  origin.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const url = 'file://' + (slash(origin.dir).startsWith('/') ? '' : '/') + slash(origin.dir);
  return (name) => {
    repoAt(f.root).git('clone', '-q', '--no-local', '--filter=blob:none', url, name);
    return repoAt(path.join(f.root, name));
  };
}

// @req SEC-GIT-003 AC-1
// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-1, AC-4: the summary of a partial clone fetches nothing, and shows without what it lacks', async (t) => {
  const f = fixture(t);
  const clone = partialClone(f);
  const r = clone('partial');
  r.git('config', 'remote.origin.uploadpack', f.command.replace('; cat', '') + '; git-upload-pack');
  r.git('config', 'protocol.file.allow', 'always');
  r.git('reset', '-q', '--soft', 'HEAD~1');
  const top = initRepo(path.join(f.root, 'top'));
  top.commit('one', { 'b.txt': 'b\n' });
  renameSync(r.dir, path.join(top.dir, 'sub'));
  const sub = repoAt(path.join(top.dir, 'sub'));
  top.git('update-index', '--add', '--cacheinfo', '160000,' + sub.git('rev-parse', 'HEAD').trim() + ',sub');
  // A git that does not know GIT_NO_LAZY_FETCH (before 2.44) is stopped by the protocol list.
  const old: RunGitFile = (file, args, options) => defaultRunGitFile(file, args, { ...options, env: { ...options.env, GIT_NO_LAZY_FETCH: undefined } });
  for (const run of [defaultRunGitFile, old]) {
    const own = await serviceFor(sub.dir, run).summary('s');
    assert.ok(own.repo && own.counts.staged === 2, 'without the object the rename shows as a removed and an added file');
    const above = await serviceFor(top.dir, run).summary('s');
    assert.ok(above.repo && above.counts.unstaged === 1, 'as a submodule');
    assert.equal(f.ran(), false);
  }
  const check = await createGitWriter().read(native(sub.dir), ['status', '--porcelain=v2', '-z', '-uno']);
  assert.deepEqual([check.code, f.ran()], [0, false], 'a check of a write: ' + check.stderr);
  sub.gitMayFail('status', '--porcelain');
  assert.ok(f.ran(), 'the fixture works');
});

// @req SEC-GIT-003 AC-1
// @req SEC-GIT-003 AC-6
test('SEC-GIT-003 AC-1, AC-6: what the user opens fetches for a partial clone in a submodule, but not with a program that one names', async (t) => {
  const f = fixture(t);
  const clone = partialClone(f);
  const program = f.command.replace('; cat', '') + '; git-upload-pack';
  const views = {
    diff: (s: GitService) => s.diff('s', { src: 'unstaged', path: 'sub' }),
    compare: (s: GitService) => s.compare('s', { wt: true }),
  };
  for (const [name, view] of Object.entries(views)) {
    for (const named of [false, true]) {
      const label = name + (named ? ' named' : ' plain');
      const top = initRepo(path.join(f.root, label.replace(' ', '-')));
      top.commit('one', { 'b.txt': 'b\n' });
      top.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      top.git('switch', '-q', '-c', 'topic');
      const cloned = clone(label.replace(' ', '-') + '-clone');
      cloned.git('reset', '-q', '--soft', 'HEAD~1');
      renameSync(cloned.dir, path.join(top.dir, 'sub'));
      const sub = repoAt(path.join(top.dir, 'sub'));
      sub.git('config', 'protocol.file.allow', 'always');
      if (named) sub.git('config', 'remote.origin.uploadpack', program);
      top.git('update-index', '--add', '--cacheinfo', '160000,' + sub.git('rev-parse', 'HEAD').trim() + ',sub');
      top.git('commit', '-qm', 'sub');
      if (!named) {
        // git itself (2.48) fails the first time, when it has just fetched, and not the next.
        await view(serviceFor(top.dir)).catch(() => {});
        await view(serviceFor(top.dir));
        continue;
      }
      await assert.rejects(view(serviceFor(top.dir)), (e: { code?: string }) => e.code === 'GIT_FAILED', label);
      assert.equal(f.ran(), false, label);
      top.gitMayFail('diff');
      assert.ok(f.ran(), label + ': the fixture works');
      f.reset();
    }
  }
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a fetch for a commit the user opens starts no maintenance of the repository', async (t) => {
  const f = fixture(t);
  const r = partialClone(f)('partial');
  for (const [key, value] of [['gc.auto', '1'], ['gc.autoDetach', 'false'], ['maintenance.autoDetach', 'false'], ['gc.recentObjectsHook', f.command.replace('; cat', '')]]) r.git('config', key, value);
  const files = Array.from({ length: 600 }, (_, i) => { const p = path.join(f.root, 'x' + i); writeFileSync(p, 'x' + i); return p; });
  execFileSync('git', ['hash-object', '-w', '--no-filters', '--stdin-paths'], { cwd: r.dir, input: files.map(slash).join('\n') + '\n' });
  const old = new Date(Date.now() - 60 * 86_400_000);
  const objects = path.join(r.dir, '.git', 'objects');
  for (const d of readdirSync(objects)) if (d.length === 2) for (const o of readdirSync(path.join(objects, d))) { chmodSync(path.join(objects, d, o), 0o644); utimesSync(path.join(objects, d, o), old, old); }
  const copy = path.join(f.root, 'copy');
  cpSync(r.dir, copy, { recursive: true, preserveTimestamps: true });
  const detail = await serviceFor(r.dir).commit('s', r.git('rev-parse', 'HEAD').trim());
  assert.equal(detail.files.length, 1, 'the rename is found: the object was fetched');
  assert.equal(f.ran(), false);
  repoAt(copy).gitMayFail('gc', '--auto');
  assert.ok(f.ran(), 'the fixture works');
});

// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-4: only the reads that open files of the work tree ask for the settings of a repository with a filter', async (t) => {
  const f = fixture(t);
  const r = filteredRepo(path.join(f.root, 'r'));
  r.git('config', 'filter.mark.clean', f.command);
  r.git('switch', '-q', '-c', 'topic');
  const { commands, run } = recorder();
  await serviceFor(r.dir, run).summary('s');
  assert.deepEqual(commands.filter((c) => c !== 'update-index').sort(), ['config', 'rev-list', 'rev-parse', 'status']);
});

/** Every setting of git-config(1) that names a program git can run, and the hooks; each leaves a mark under its own name. */
function namePrograms(f: ReturnType<typeof fixture>, r: TestRepo, marks: string) {
  const mark = (name: string) => "echo ran >> '" + slash(marks) + '/' + name + "'";
  const programs = [
    'core.fsmonitor', 'core.pager', 'core.editor', 'core.askPass', 'core.sshCommand', 'core.gitProxy', 'core.alternateRefsCommand', 'credential.helper',
    'pager.status', 'pager.log', 'pager.diff', 'pager.show', 'alias.status', 'alias.log', 'alias.diff', 'alias.rev-parse',
    'diff.external', 'diff.mark.command', 'diff.mark.textconv', 'filter.mark.clean', 'filter.mark.smudge', 'merge.mark.driver', 'interactive.diffFilter', 'sequence.editor',
    'gpg.program', 'gpg.ssh.program', 'gpg.x509.program', 'gpg.ssh.defaultKeyCommand', 'trailer.signed.command', 'trailer.signed.cmd',
    'gc.recentObjectsHook', 'uploadpack.packObjectsHook', 'remote.origin.uploadpack', 'remote.origin.receivepack', 'hook.mine.command',
  ];
  for (const key of programs) r.git('config', key, (key.startsWith('alias.') || key === 'credential.helper' ? '!' : '') + mark(key) + (/clean|smudge|textconv/.test(key) ? '; cat' : ''));
  for (const [key, value] of [['submodule.lib.update', '!' + mark('submodule.update')], ['hook.mine.event', 'post-index-change'], ['log.showSignature', 'true'], ['status.submoduleSummary', 'true'], ['submodule.recurse', 'true'], ['diff.submodule', 'diff'], ['protocol.allow', 'always'], ['gc.auto', '1']]) r.git('config', key, value);
  const hooks = path.join(r.git('rev-parse', '--absolute-git-dir').trim(), 'hooks');
  mkdirSync(hooks, { recursive: true });
  for (const hook of ['post-index-change', 'fsmonitor-watchman', 'reference-transaction', 'pre-auto-gc', 'post-checkout']) writeFileSync(path.join(hooks, hook), '#!/bin/sh\n' + mark('hooks.' + hook) + '\n', { mode: 0o755 });
}

// @req SEC-GIT-003 AC-1
// @req SEC-GIT-003 AC-3
test('SEC-GIT-003 AC-1, AC-3: no view runs a program that the repository or its submodule names', async (t) => {
  const f = fixture(t);
  const lib = filteredRepo(path.join(f.root, 'lib'), 'filter=mark diff=mark merge=mark');
  const r = filteredRepo(path.join(f.root, 'r'), 'filter=mark diff=mark merge=mark');
  const sub = addSubmodule(r, lib.dir, 'lib');
  r.commit('two', { 'b.txt': 'b\n' });
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD~1');
  r.git('config', 'remote.origin.url', 'ssh://example.invalid/r');
  r.git('switch', '-q', '-c', 'topic');
  const sha = r.commit('three\n\nSigned-off-by: T <t@example.com>', { 'a.txt': 'three\n' });
  const marks = path.join(f.root, 'marks');
  mkdirSync(marks);
  sub.write('a.txt', 'changed\n');
  r.write('b.txt', 'changed\n');
  r.write('new.txt', 'new\n');
  for (const repo of [sub, r]) namePrograms(f, repo, marks);
  rmSync(marks, { recursive: true });
  mkdirSync(marks);
  const service = serviceFor(r.dir);
  await service.summary('s');
  await service.status('s');
  for (const scope of ['head', 'all', 'cmp'] as const) await service.log('s', { scope });
  await service.commit('s', sha);
  for (const wt of [false, true]) await service.compare('s', { wt });
  for (const file of ['b.txt', 'lib']) await service.diff('s', { src: 'unstaged', path: file });
  await service.diff('s', { src: 'untracked', path: 'new.txt' });
  await service.diff('s', { src: 'commit', sha, path: 'a.txt', full: true });
  await service.diff('s', { src: 'cmp', wt: true, path: 'b.txt' });
  await service.branches('s');
  await service.switchCheck('s', 'refs/heads/main');
  await service.deleteCheck('s', 'main');
  await service.remoteDeleteCheck('s', 'refs/remotes/origin/main');
  await service.repoTree('s');
  await service.repoStates('s');
  await service.submoduleCheck('s', undefined, true);
  await createGitRunner({ wslHelper: null })(native(r.dir), ['update-index', '-q', '--refresh'], { repoKey: r.dir });
  assert.deepEqual(readdirSync(marks), []);
  r.gitMayFail('status');
  r.gitMayFail('diff');
  r.gitMayFail('update-index', '-q', '--refresh');
  for (const name of ['core.fsmonitor', 'filter.mark.clean', 'diff.external', 'hooks.post-index-change']) assert.ok(readdirSync(marks).includes(name), 'the fixture works: ' + name + ' in ' + readdirSync(marks).join());
});

const onWindows = process.platform === 'win32';

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a filter does not run when a file of the repository names its directory in a way git reads otherwise', async (t) => {
  const arrange: Record<string, (r: TestRepo) => string> = {};
  const moveTo = (r: TestRepo, to: string, names: string[]) => { mkdirSync(to, { recursive: true }); for (const name of names) renameSync(path.join(r.dir, '.git', name), path.join(to, name)); };
  // Each answers the folder that holds the configuration git reads.
  const common = (written: string) => (r: TestRepo) => {
    moveTo(r, path.join(r.dir, '.git', 'c'), ['objects', 'refs', 'config']);
    writeFileSync(path.join(r.dir, '.git', 'commondir'), written + '\n');
    return path.join(r.dir, '.git', 'c');
  };
  const file = (written: string, at: string) => (r: TestRepo) => {
    mkdirSync(path.dirname(path.join(r.dir, at)), { recursive: true });
    renameSync(path.join(r.dir, '.git'), path.join(r.dir, at));
    writeFileSync(path.join(r.dir, '.git'), 'gitdir: ' + written + '\n');
    r.git('config', 'core.worktree', slash(r.dir));
    return path.join(r.dir, at);
  };
  if (onWindows) {
    for (const end of ['.', ' .', '. .']) arrange['commondir that ends with ' + JSON.stringify(end)] = common('c' + end);
  } else {
    arrange['.git file that goes up from a link'] = (r) => {
      mkdirSync(path.join(r.dir, 'far', 'in'), { recursive: true });
      symlinkSync('far/in', path.join(r.dir, 'link'));
      return file('link/../.git', 'far/.git')(r);
    };
    arrange['.git that is a link, with a commondir above it'] = (r) => {
      const far = path.join(r.dir, 'far');
      mkdirSync(path.join(far, 'gd'), { recursive: true });
      renameSync(path.join(r.dir, '.git'), path.join(far, 'c'));
      for (const name of ['HEAD', 'index']) copyFileSync(path.join(far, 'c', name), path.join(far, 'gd', name));
      writeFileSync(path.join(far, 'gd', 'commondir'), '../c\n');
      symlinkSync('far/gd', path.join(r.dir, '.git'));
      return path.join(far, 'c');
    };
  }
  for (const [name, change] of Object.entries(arrange)) {
    const f = fixture(t);
    const r = filteredRepo(path.join(f.root, 'r'));
    appendFileSync(path.join(change(r), 'config'), '[filter "mark"]\n\tclean = "' + f.command + '"\n');
    await readsRunNothing(f, r, () => touch(r, 'a.txt'), name);
  }
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a filter does not run in a folder that Windows finds by another name', { skip: !onWindows }, async (t) => {
  for (const both of [false, true]) {
    const f = fixture(t);
    const r = filteredRepo(path.join(f.root, 'r'));
    r.git('config', 'filter.mark.clean', f.command);
    // A folder that really has the name can be there too; only a path with this prefix can name it.
    if (both) { mkdirSync('\\\\?\\' + r.dir + '.'); t.after(() => rmSync('\\\\?\\' + r.dir + '.', { recursive: true, force: true })); }
    touch(r, 'a.txt');
    await createGitRunner({ wslHelper: null })(native(r.dir + '.'), ['status', '--porcelain'], { repoKey: 'r' }); // git finds the repository
    assert.equal(f.ran(), false, String(both));
  }
});

// @req SEC-GIT-003 AC-8
test('SEC-GIT-003 AC-8: a git.exe in the repository is not taken for git, for a read or a write', { skip: !onWindows }, async (t) => {
  // Git Bash sets this, which keeps Windows from looking there; a server does not have it.
  const kept = process.env.NoDefaultCurrentDirectoryInExePath;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  t.after(() => { if (kept !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = kept; });
  const f = fixture(t);
  const r = initRepo(path.join(f.root, 'r'));
  copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), path.join(r.dir, 'git.exe'));
  assert.equal(spawnSync('git', ['--version'], { cwd: r.dir, encoding: 'utf8' }).stdout.startsWith('git version'), false, 'the fixture works');
  writeFileSync(path.join(r.dir, 'a.txt'), 'one\n');
  assert.equal((await serviceFor(r.dir).summary('s')).repo, true);
  const written = startWriteProcess({ target: native(r.dir), args: ['branch', '-m', 'renamed'], env: terminalLikeEnv(), sshCommand: 'ssh' });
  assert.equal((await written.done).code, 0);
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a submodule that the index places outside the repository does not have its filter run', async (t) => {
  const paths: Record<string, (evil: string) => string> = { absolute: (evil) => slash(evil) };
  if (onWindows) paths['relative to the folder of a drive'] = () => 'C:evil';
  for (const [name, written] of Object.entries(paths)) {
    const f = fixture(t);
    const top = initRepo(path.join(f.root, 'top'));
    top.commit('one', { 'b.txt': 'b\n' });
    const { child, sha } = filteredChild(f, path.join(name === 'absolute' ? f.root : top.dir, 'evil'));
    const to = written(child.dir).replace(/^C:/, top.dir.slice(0, 2));
    const from = 'Z'.repeat(to.length);
    top.git('update-index', '--add', '--cacheinfo', '160000,' + sha + ',' + from);
    rewriteIndex(top, (index) => { index.write(to, index.indexOf(from), 'latin1'); });
    await readsRunNothing(f, top, () => touch(child, 'a.txt'), name);
  }
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a submodule of a repository in a folder whose name ends with a line break does not have its filter run', { skip: onWindows }, async (t) => {
  const f = fixture(t);
  const top = initRepo(path.join(f.root, 'top\r'));
  top.commit('one', { 'b.txt': 'b\n' });
  const { child, sha } = filteredChild(f, path.join(top.dir, 'sub'));
  top.git('update-index', '--add', '--cacheinfo', '160000,' + sha + ',sub');
  await readsRunNothing(f, top, () => touch(child, 'a.txt'), 'carriage return');
});

const hasLfs = (() => { try { execFileSync('git', ['lfs', 'version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a Git LFS extension the repository names does not run', { skip: !hasLfs }, async (t) => {
  const f = fixture(t);
  const userConfig = path.join(f.root, 'user.gitconfig');
  writeFileSync(userConfig, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n');
  withUserConfig(t, userConfig);
  const r = filteredRepo(path.join(f.root, 'r'), 'filter=lfs diff=lfs merge=lfs -text');
  // The names of the section may be written in another case and with escapes.
  const config = path.join(r.dir, '.git', 'config');
  writeFileSync(config, readFileSync(config, 'utf8') + '[lfs "\\extension.mark"]\n\tclean = sh ' + slash(path.join(f.root, 'mark.sh')) + '\n\tsmudge = cat\n\tpriority = 0\n');
  writeFileSync(path.join(f.root, 'mark.sh'), f.command + '\n');
  await readsRunNothing(f, r, () => touch(r, 'a.txt'), 'lfs extension');
});

// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-4: a read of a Git LFS repository leaves nothing in the work tree', { skip: !hasLfs }, async (t) => {
  const f = fixture(t);
  const userConfig = path.join(f.root, 'user.gitconfig');
  writeFileSync(userConfig, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n');
  withUserConfig(t, userConfig);
  const r = filteredRepo(path.join(f.root, 'r'), 'filter=lfs diff=lfs merge=lfs -text');
  const before = readdirSync(r.dir);
  for (const text of ['two\n', 'something longer\n']) {
    r.write('a.txt', text);
    const summary = await serviceFor(r.dir).summary('s');
    assert.ok(summary.repo && summary.counts.unstaged === 1, 'the change shows');
    const diff = await serviceFor(r.dir).diff('s', { src: 'unstaged', path: 'a.txt' });
    assert.equal(diff.special?.kind, 'lfs', 'the filter ran');
    assert.deepEqual(readdirSync(r.dir), before);
  }
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a submodule that names another work tree hides no other submodule', async (t) => {
  const f = fixture(t);
  const leaf = filteredRepo(path.join(f.root, 'leaf'));
  const inner = initRepo(path.join(f.root, 'inner'));
  inner.commit('one', { 'm.txt': 'm\n' });
  addSubmodule(inner, leaf.dir, 'other');
  inner.commit('other', { 'sub/x.md': 'x' });
  const top = initRepo(path.join(f.root, 'top'));
  top.commit('one', { 'a.txt': 'a\n' });
  const sub = addSubmodule(top, inner.dir, 'in/sub');
  top.commit('sub');
  // Its work tree becomes the folder above, where its gitlink "other" is a repository.
  sub.git('config', 'core.worktree', slash(path.join(top.dir, 'in')));
  repoAt(path.join(top.dir, 'in')).git('-c', 'protocol.file.allow=always', 'clone', '-q', slash(leaf.dir), 'other');
  const hidden = repoAt(path.join(top.dir, 'in', 'other'));
  hidden.git('config', 'filter.mark.clean', f.command);
  await readsRunNothing(f, top, () => touch(hidden, 'a.txt'), 'core.worktree');
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: the diff of a submodule does not start a diff with programs inside it', async (t) => {
  const f = fixture(t);
  const lib = initRepo(path.join(f.root, 'lib'));
  lib.commit('one', { '.gitattributes': '*.txt diff=mark\n', 'a.txt': 'one\n' });
  const top = initRepo(path.join(f.root, 'top'));
  top.commit('one', { 'b.txt': 'b\n' });
  const sub = addSubmodule(top, lib.dir, 'lib');
  top.commit('sub');
  top.git('config', 'diff.submodule', 'diff');
  sub.git('config', 'diff.mark.command', f.command);
  sub.write('a.txt', 'two\n');
  sub.git('add', '-A');
  sub.commit('two');
  top.git('diff', '--', 'lib');
  assert.ok(f.ran(), 'the fixture works');
  f.reset();
  await serviceFor(top.dir).diff('s', { src: 'unstaged', path: 'lib' });
  assert.equal(f.ran(), false);
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: a hook the repository configures is turned off by name, the user\'s own is not', async () => {
  // git 2.54 reads hooks from the configuration too; core.hooksPath does not cover those.
  const settings = [['global', 'hook.mine.command', 'x'], ['local', 'hook.theirs.command', 'x'], ['local', 'hook.theirs.event', 'post-index-change'], ['local', 'hook.mine.event', 'post-index-change']];
  const out = settings.map(([scope, key, value]) => scope + '\0' + key + '\n' + value + '\0').join('');
  const args = await guardedArgs({ kind: 'wsl', cwd: '/r' }, ['update-index'], async () => out);
  assert.deepEqual(args, ['-c', 'hook.theirs.enabled=false', 'update-index']);
});

// @req SEC-GIT-003 AC-1
// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-1, AC-4, AC-7: the checks of a write see what the screen saw, and only the write runs the filter', async (t) => {
  const f = fixture(t);
  const r = filteredRepo(path.join(f.root, 'r'));
  r.git('branch', 'topic');
  // The work tree holds other bytes than the repository, as with a filter that encrypts.
  r.git('config', 'filter.mark.clean', f.command + ' | tr A-Z a-z');
  r.git('config', 'filter.mark.smudge', 'tr a-z A-Z');
  r.write('a.txt', 'ONE\n');
  const read = await createGitWriter().read(native(r.dir), ['status', '--porcelain=v2']);
  assert.equal(read.code, 0, read.stderr);
  assert.equal(f.ran(), false, 'a check of a write');
  const service = serviceFor(r.dir);
  const check = await service.switchCheck('s', 'refs/heads/topic');
  assert.equal(f.ran(), false, 'the check for the screen');
  const { jobId } = await service.switchBranch('s', { ref: 'refs/heads/topic', sha: check.target!.sha, head: check.head.sha, token: check.token, mode: check.changes.total ? 'carry' : 'clean' });
  while (service.writeJob('s', jobId).state === 'running') await new Promise((done) => setTimeout(done, 20));
  const job = service.writeJob('s', jobId);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  assert.equal(r.git('symbolic-ref', 'HEAD').trim(), 'refs/heads/topic');
});

// @req SEC-GIT-003 AC-1
// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-1, AC-4: the settings are asked for once for the same configuration files, and again when they change or after a minute', async (t) => {
  const f = fixture(t);
  const userConfig = path.join(f.root, 'user.gitconfig');
  writeFileSync(userConfig, '');
  withUserConfig(t, userConfig);
  const r = filteredRepo(path.join(f.root, 'r'));
  r.git('config', 'filter.other.clean', 'cat');
  const { commands, run } = recorder();
  const runGit = createGitRunner({ wslHelper: null, run });
  const status = async () => { commands.length = 0; touch(r, 'a.txt'); await runGit(native(r.dir), ['status', '--porcelain=v2'], { repoKey: r.dir }); return commands; };
  assert.deepEqual(await status(), ['config', 'status']);
  assert.deepEqual(await status(), ['status']);

  r.git('config', 'filter.mark.clean', f.command);
  assert.deepEqual(await status(), ['config', 'status'], 'changed');
  assert.deepEqual(await status(), ['status']);
  assert.equal(f.ran(), false);

  // What the files of the repository do not hold is asked for each time.
  writeFileSync(path.join(r.dir, '.git', 'more.conf'), '');
  r.git('config', 'include.path', 'more.conf');
  await status();
  assert.deepEqual(await status(), ['config', 'status'], 'an include');
  r.git('config', '--unset', 'include.path');
  await status();

  // The user's own configuration, which is not looked at, counts after a minute.
  writeFileSync(userConfig, '[filter "mark"]\n\tclean = "' + f.command + '"\n');
  const now = Date.now() + 61_000;
  t.mock.method(Date, 'now', () => now);
  assert.deepEqual(await status(), ['config', 'status'], 'a minute later');
  assert.ok(f.ran(), 'the filter of the user');
});

/** A folder whose own files are a bare repository, as committed files can be. */
function bareInFiles(f: ReturnType<typeof fixture>): string {
  const outer = initRepo(path.join(f.root, 'outer'));
  outer.commit('one', { 'readme.md': 'x' });
  const dir = path.join(outer.dir, 'docs');
  const inner = filteredRepo(path.join(f.root, 'inner'));
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', inner.dir, dir], { stdio: 'ignore' });
  const bare = repoAt(dir);
  bare.git('config', 'core.bare', 'false');
  bare.git('config', 'core.worktree', slash(inner.dir));
  bare.git('config', 'filter.mark.clean', f.command);
  return dir;
}

// @req SEC-GIT-003 AC-2
test('SEC-GIT-003 AC-2: a folder that holds a bare repository as files is not a repository', async (t) => {
  const f = fixture(t);
  const dir = bareInFiles(f);
  const summary = await serviceFor(dir).summary('s');
  assert.equal(summary.repo, false);
  assert.equal(f.ran(), false);
});

// @req SEC-GIT-003 AC-2
test('SEC-GIT-003 AC-2: nor for a git that does not know safe.bareRepository', async (t) => {
  const f = fixture(t);
  const dir = bareInFiles(f);
  const old: RunGitFile = (file, args, options) => defaultRunGitFile(file, args.map((a) => (a === 'safe.bareRepository=explicit' ? 'safe.unknown=x' : a)), options);
  const summary = await serviceFor(dir, old).summary('s');
  assert.equal(summary.repo, false);
  assert.equal(f.ran(), false);
});

// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-4: a repository whose git directory has another name is still one', async (t) => {
  const f = fixture(t);
  mkdirSync(path.join(f.root, 'work'));
  const r = repoAt(path.join(f.root, 'work'));
  r.git('init', '-q', '--separate-git-dir', path.join(f.root, 'store'));
  r.commit('one', { 'a.txt': 'one\n' });
  const summary = await serviceFor(r.dir).summary('s');
  assert.ok(summary.repo && summary.branch === 'main');
});

// @req SEC-GIT-003 AC-3
test('SEC-GIT-003 AC-3: log and show do not run the signature program of the repository', async (t) => {
  const f = fixture(t);
  const r = initRepo(path.join(f.root, 'r'));
  const tree = r.git('write-tree').trim();
  const signed = path.join(f.root, 'commit');
  writeFileSync(signed, 'tree ' + tree + '\nauthor T <t@example.com> 1700000000 +0000\ncommitter T <t@example.com> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n');
  const sha = r.git('hash-object', '-t', 'commit', '-w', signed).trim();
  r.git('update-ref', 'refs/heads/main', sha);
  const program = path.join(f.root, 'verify.sh');
  writeFileSync(program, '#!/bin/sh\n' + f.command.replace('; cat', '') + '\n', { mode: 0o755 });
  r.git('config', 'log.showSignature', 'true');
  r.git('config', 'gpg.program', slash(program));
  r.gitMayFail('log', '-1');
  assert.ok(f.ran(), 'the fixture works');
  f.reset();
  const service = serviceFor(r.dir);
  assert.equal((await service.log('s', { scope: 'head' })).commits.length, 1);
  assert.equal((await service.commit('s', sha)).message.trim(), 'signed');
  assert.equal(f.ran(), false);
});

// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-4: a filter of the user configuration still runs, also when the repository names it again', async (t) => {
  const f = fixture(t);
  const other = fixture(t);
  const userConfig = path.join(f.root, 'user.gitconfig');
  writeFileSync(userConfig, '[filter "mark"]\n\tclean = "' + f.command + '"\n\trequired = true\n');
  withUserConfig(t, userConfig);
  const r = filteredRepo(path.join(f.root, 'r'));
  f.reset();
  touch(r, 'a.txt');
  assert.ok((await serviceFor(r.dir).summary('s')).repo);
  assert.ok(f.ran(), 'the user filter runs');
  f.reset();
  r.git('config', 'filter.mark.clean', other.command);
  touch(r, 'a.txt');
  const summary = await serviceFor(r.dir).summary('s');
  assert.ok(summary.repo && summary.counts.unstaged === 0);
  assert.ok(f.ran(), 'the user filter runs');
  assert.equal(other.ran(), false, 'the one of the repository does not');
});

// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-4: a repository that names no program costs no further git process', async (t) => {
  const f = fixture(t);
  const r = initRepo(path.join(f.root, 'r'));
  r.commit('one', { 'a.txt': 'one\n' });
  const { commands, run } = recorder();
  await createGitRunner({ wslHelper: null, run })(native(r.dir), ['status', '--porcelain=v2'], { repoKey: r.dir });
  assert.deepEqual(commands, ['status']);
});

// @req SEC-GIT-003 AC-1
// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-1, AC-4: submodules are listed once for the same index and settings, and again when either changes', async (t) => {
  const f = fixture(t);
  const lib = filteredRepo(path.join(f.root, 'lib'));
  const top = initRepo(path.join(f.root, 'top'));
  top.commit('one', { 'b.txt': 'b\n', 'docs/hyperlinks.txt': 'x\n' });
  const sub = addSubmodule(top, lib.dir, 'lib');
  top.commit('sub');
  const { commands, run } = recorder();
  const runGit = createGitRunner({ wslHelper: null, run });
  const status = () => { commands.length = 0; return runGit(native(top.dir), ['status', '--porcelain=v2'], { repoKey: top.dir }); };
  await status();
  assert.ok(commands.includes('ls-files'));
  await status();
  assert.deepEqual(commands, ['status']);

  sub.git('config', 'filter.mark.clean', f.command);
  touch(sub, 'a.txt');
  await status();
  assert.equal(f.ran(), false, 'a filter added to the submodule');
  sub.git('config', '--unset', 'filter.mark.clean');
  await status();

  const { child, sha } = filteredChild(f, path.join(sub.dir, 'new'));
  sub.git('update-index', '--add', '--cacheinfo', '160000,' + sha + ',new');
  f.reset();
  touch(child, 'a.txt');
  assert.match(await status(), /^1 \.M S\.M\./m);
  assert.equal(f.ran(), false, 'a submodule added to the index of the submodule');
  top.git('--no-optional-locks', 'status');
  assert.ok(f.ran(), 'the fixture works');

  // Another work tree by the configuration alone: its folder "lib" is another repository.
  f.reset();
  const other = path.join(f.root, 'other');
  const { child: moved } = filteredChild(f, path.join(other, 'lib'));
  top.git('config', 'core.worktree', slash(other));
  touch(moved, 'a.txt');
  await status();
  assert.equal(f.ran(), false, 'another work tree');
  top.gitMayFail('--no-optional-locks', 'status');
  assert.ok(f.ran(), 'the fixture works');
});

// @req PERF-GIT-001 AC-6
// @req SEC-GIT-003 AC-1
test('PERF-GIT-001 AC-6: inside a submodule, a nested repository or a worktree below another repository, the second status asks for nothing more', async (t) => {
  const f = fixture(t);
  const lib = filteredRepo(path.join(f.root, 'lib'));
  const outer = filteredRepo(path.join(f.root, 'outer'));
  addSubmodule(outer, lib.dir, 'sub');
  outer.commit('sub', { 'docs/x.md': 'x' });
  outer.git('worktree', 'add', '-q', 'tree');
  const nested = filteredRepo(path.join(outer.dir, 'nested'));
  nested.git('config', 'filter.mark.clean', 'cat');
  const { commands, run } = recorder();
  const runGit = createGitRunner({ wslHelper: null, run });
  const status = async (dir: string) => { commands.length = 0; await runGit(native(dir), ['status', '--porcelain=v2'], { repoKey: dir }); return [...commands]; };
  for (const name of ['sub', 'nested', 'tree']) {
    await status(path.join(outer.dir, name));
    assert.deepEqual(await status(path.join(outer.dir, name)), ['status'], name);
  }

  // A change of either repository is seen.
  outer.git('config', 'filter.other.clean', 'cat');
  assert.ok((await status(nested.dir)).includes('config'), 'the settings of the one around it');
  nested.git('config', 'filter.mark.clean', f.command);
  touch(nested, 'a.txt');
  assert.ok((await status(nested.dir)).includes('config'), 'its own settings');
  await status(nested.dir);
  assert.equal(f.ran(), false);
  const { child, sha } = filteredChild(f, path.join(nested.dir, 'new'));
  nested.git('update-index', '--add', '--cacheinfo', '160000,' + sha + ',new');
  f.reset();
  touch(child, 'a.txt');
  assert.ok((await status(nested.dir)).includes('ls-files'), 'its own index');
  assert.equal(f.ran(), false);
});

// @req SEC-GIT-003 AC-1
test('SEC-GIT-003 AC-1: what is kept for a repository inside another is not used once git takes the other one', async (t) => {
  // Each makes git pass over the inner repository, with no change to a configuration or an index.
  const breaks: Record<string, (gitDir: string) => void> = {
    HEAD: (d) => writeFileSync(path.join(d, 'HEAD'), 'nothing\n'),
    objects: (d) => renameSync(path.join(d, 'objects'), path.join(d, 'gone')),
    refs: (d) => renameSync(path.join(d, 'refs'), path.join(d, 'gone')),
  };
  for (const [name, broken] of Object.entries(breaks)) {
    const f = fixture(t);
    const outer = filteredRepo(path.join(f.root, 'outer'));
    outer.git('config', 'filter.mark.clean', f.command);
    const inner = filteredRepo(path.join(outer.dir, 'inner'));
    const runGit = createGitRunner({ wslHelper: null });
    const status = () => runGit(native(inner.dir), ['status', '--porcelain=v2'], { repoKey: inner.dir });
    await status();
    await status();
    broken(path.join(inner.dir, '.git'));
    f.reset();
    touch(outer, 'a.txt');
    await status();
    assert.equal(f.ran(), false, name);
    inner.git('--no-optional-locks', 'status');
    assert.ok(f.ran(), name + ': the fixture works, git takes the outer repository');
  }
});

/** The git processes running at once, each held a while so that those started together overlap. */
function counter() {
  const seen = { now: 0, most: 0 };
  const run: RunGitFile = async (file, args, options) => {
    seen.now += 1;
    seen.most = Math.max(seen.most, seen.now);
    try { return await defaultRunGitFile(file, args, options); } finally {
      await new Promise((done) => setTimeout(done, 100));
      seen.now -= 1;
    }
  };
  return { seen, run };
}

// @req PERF-GIT-001 AC-4
test('PERF-GIT-001 AC-4: what a read asks first counts too: 2 git processes per repository, and with one place a read still ends', { timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const lib = filteredRepo(path.join(f.root, 'lib'));
  for (const [maxGlobal, most] of [[4, 2], [1, 1]]) {
    const top = filteredRepo(path.join(f.root, 'top' + maxGlobal));
    addSubmodule(top, lib.dir, 'one').git('config', 'filter.mark.clean', 'cat');
    addSubmodule(top, lib.dir, 'two').git('config', 'filter.mark.clean', 'cat');
    top.commit('subs');
    top.git('config', 'filter.mark.clean', 'cat');
    const { seen, run } = counter();
    const runGit = createGitRunner({ wslHelper: null, run, maxGlobal });
    await runGit(native(top.dir), ['status', '--porcelain=v2'], { repoKey: 'r' });
    assert.equal(seen.most, most, 'one read, ' + maxGlobal);
    top.git('config', 'filter.mark.required', 'false');
    await Promise.all([['status'], ['diff'], ['diff', 'HEAD'], ['status', '-uno']].map((args) => runGit(native(top.dir), args, { repoKey: 'r' })));
    assert.equal(seen.most, most, 'several reads, ' + maxGlobal);
  }
});

// @req PERF-GIT-001 AC-4
test('PERF-GIT-001 AC-4: a read that fails gives its place back only when the processes it started have ended', { timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const lib = filteredRepo(path.join(f.root, 'lib'));
  const top = filteredRepo(path.join(f.root, 'top'));
  addSubmodule(top, lib.dir, 'lib');
  top.commit('sub');
  top.git('config', 'filter.mark.clean', 'cat');
  const { seen, run } = counter();
  const failing: RunGitFile = (file, args, options) => (args.includes('--show-scope') ? Promise.reject(new Error('no')) : run(file, args, options));
  const runGit = createGitRunner({ wslHelper: null, run: failing, maxPerRepo: 1 });
  const failed = assert.rejects(runGit(native(top.dir), ['status'], { repoKey: 'r' }));
  await Promise.all([failed, runGit(native(top.dir), ['log'], { repoKey: 'r' }), runGit(native(top.dir), ['log', '-1'], { repoKey: 'r' })]);
  assert.equal(seen.most, 1);
});

const hasWsl = process.platform === 'win32' && (() => { try { execFileSync('wsl.exe', ['-e', 'git', '--version'], { timeout: 20_000, stdio: 'ignore' }); return true; } catch { return false; } })();

// @req SEC-GIT-003 AC-1
// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-1, AC-4: inside WSL, with the resident helper and with one wsl.exe per command', { skip: !hasWsl }, async (t) => {
  const sh = (script: string, ...args: string[]) => execFileSync('wsl.exe', ['-e', 'sh', '-c', script, 'sh', ...args], { encoding: 'utf8' }).trim();
  const root = sh('mktemp -d /tmp/bg-git-guard-XXXXXX');
  assert.match(root, /^\/tmp\/bg-git-guard-\w+$/);
  t.after(() => sh('rm -rf -- "$1"', root));
  sh([
    'set -e; cd "$1"; mark="echo ran >> $1/ran.txt; cat"',
    'g() { git -c user.name=T -c user.email=t@example.com -c init.defaultBranch=main -c protocol.file.allow=always "$@"; }',
    'for r in lib top; do g init -q $r; echo "*.txt filter=mark" > $r/.gitattributes; echo one > $r/a.txt; g -C $r add -A; g -C $r commit -qm one; done',
    'g -C top submodule add -q "$1/lib" "libs/s p"; g -C top commit -qm sub; mkdir top/inner',
    'git -C top config filter.mark.clean "$mark"; git -C "top/libs/s p" config filter.mark.process "$mark"',
    'touch -d 2020-01-01 top/a.txt "top/libs/s p/a.txt"; rm -f ran.txt',
  ].join('\n'), root);
  const helper = createWslGitHelper(); t.after(() => helper.close());
  for (const wslHelper of [helper, null]) {
    const service = new GitService({
      sessions: { getLastCwd: () => root + '/top/inner', getSessionLaunchCommand: () => 'wsl.exe' },
      runGit: createGitRunner({ wslHelper, timeouts: () => ({ quickMs: 60_000, ms: 60_000 }) }),
    });
    const summary = await service.summary('s');
    assert.ok(summary.repo && summary.branch === 'main' && summary.counts.unstaged === 0, JSON.stringify(summary));
    assert.equal(sh('[ -e "$1/ran.txt" ] && echo ran || echo no', root), 'no');
  }
  sh('git -C "$1/top" status --porcelain', root);
  assert.equal(sh('[ -e "$1/ran.txt" ] && echo ran || echo no', root), 'ran', 'the fixture works');
});

// @req SEC-GIT-003 AC-1
// @req SEC-GIT-003 AC-4
test('SEC-GIT-003 AC-1, AC-4, AC-5: a submodule whose path is not UTF-8 is not entered, and the repository still shows', { skip: !hasWsl }, async (t) => {
  const sh = (script: string, ...args: string[]) => execFileSync('wsl.exe', ['-e', 'sh', '-c', script, 'sh', ...args], { encoding: 'utf8' }).trim();
  const root = sh('mktemp -d /tmp/bg-git-guard-XXXXXX');
  assert.match(root, /^\/tmp\/bg-git-guard-\w+$/);
  t.after(() => sh('rm -rf -- "$1"', root));
  sh([
    'set -e; cd "$1"; g() { git -c user.name=T -c user.email=t@example.com -c init.defaultBranch=main "$@"; }',
    's=$(printf "s\\377"); g init -q top; g init -q "top/$s"',
    'echo "*.txt filter=mark" > "top/$s/.gitattributes"; echo one > "top/$s/a.txt"; g -C "top/$s" add -A; g -C "top/$s" commit -qm one',
    'g -C top add "$s" 2>/dev/null; g -C top commit -qm sub; g -C "top/$s" config filter.mark.clean "echo ran >> $1/ran.txt; cat"',
    'touch -d 2020-01-01 "top/$s/a.txt"; rm -f ran.txt',
  ].join('\n'), root);
  const helper = createWslGitHelper(); t.after(() => helper.close());
  const service = new GitService({
    sessions: { getLastCwd: () => root + '/top', getSessionLaunchCommand: () => 'wsl.exe' },
    runGit: createGitRunner({ wslHelper: helper, timeouts: () => ({ quickMs: 60_000, ms: 60_000 }) }),
  });
  const summary = await service.summary('s');
  assert.ok(summary.repo && summary.branch === 'main', JSON.stringify(summary));
  assert.equal(sh('[ -e "$1/ran.txt" ] && echo ran || echo no', root), 'no');
  sh('git -C "$1/top" status --porcelain', root);
  assert.equal(sh('[ -e "$1/ran.txt" ] && echo ran || echo no', root), 'ran', 'the fixture works');
});
