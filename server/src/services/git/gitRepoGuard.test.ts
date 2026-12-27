// SEC-GIT-003: a git read runs nothing the repository's own configuration names, and shows what it did before.
// Run: cwd=server/, npx tsx --test src/services/git/gitRepoGuard.test.ts
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createGitRunner, defaultRunGitFile, type GitTarget, type RunGitFile } from './gitRunner.js';
import { repoGuardOptions } from './gitRepoGuard.js';
import { GitService } from './GitService.js';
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
test('SEC-GIT-003 AC-1: a filter whose name cannot be turned off ends the read instead of running', async (t) => {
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
  const options = await repoGuardOptions({ kind: 'wsl', cwd: '/r' }, ['log'], async () => out);
  assert.deepEqual(options.filter((o) => o !== '-c'), [
    'credential.helper=', 'credential.helper=manager', 'credential.https://example.com.helper=store',
    'core.sshcommand=ssh', 'protocol.git.allow=never', 'protocol.x.allow=never',
  ]);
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
  const options = await repoGuardOptions({ kind: 'wsl', cwd: '/r' }, ['log'], async () => out);
  assert.deepEqual(options, ['-c', 'hook.theirs.enabled=false']);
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
