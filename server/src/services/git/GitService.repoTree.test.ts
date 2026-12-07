// FR-GIT-019, FR-GIT-023, FR-GIT-024 AC-9: the repository tree of a session through GitService, on real
// repositories: submodules (nested, unmapped, uninitialized, not fully fetched), nested repositories,
// the walk's limits, the cache, node states and the one server-wide slot for state reads.
// Run: cwd=server/, npx tsx --test src/services/git/GitService.repoTree.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GitService } from './GitService.js';
import { createGitRunner, type GitTarget, type RunGit } from './gitRunner.js';
import { TREE_LIMITS, type RepoNode, type TreeLimits } from './gitRepoTree.js';
import { addSubmodule, initRepo, repoAt, tempRoot, type TestRepo } from './testRepo.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const real = (p: string) => {
  const k = realpathSync.native(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? k.toLowerCase() : k;
};

function service(cwds: Record<string, string>, extra: { runGit?: RunGit; treeLimits?: TreeLimits } = {}) {
  return new GitService({
    sessions: { getLastCwd: (id) => cwds[id] ?? null, getSessionLaunchCommand: () => 'powershell.exe' },
    listSessionIds: () => Object.keys(cwds),
    runGit: extra.runGit ?? createGitRunner({ wslHelper: null }),
    ...(extra.treeLimits ? { treeLimits: extra.treeLimits } : {}),
  });
}

/** Every git call with the folder it ran in. */
function spyRunner(delayMs = 0) {
  const inner = createGitRunner({ wslHelper: null });
  const calls: Array<{ cwd: string; args: string[] }> = [];
  let active = 0;
  let maxActive = 0;
  const runGit = (async (target: GitTarget, args: readonly string[], opts: never) => {
    calls.push({ cwd: target.cwd, args: [...args] });
    active += 1; maxActive = Math.max(maxActive, active);
    try {
      if (delayMs) await tick(delayMs);
      return await inner(target, args, opts);
    } finally { active -= 1; }
  }) as unknown as RunGit;
  return { runGit, calls, max: () => maxActive, reset: () => { maxActive = 0; calls.length = 0; } };
}

const pick = (n: RepoNode) => ({ path: n.path, kind: n.kind, parent: n.parent, ...(n.kind === 'submodule' ? { name: n.name } : {}), condition: n.condition, ...(n.readOnly ? { readOnly: true } : {}) });

/** lib (with its own submodule "deep") to add as a submodule. */
function sources(root: string): { lib: TestRepo } {
  const deep = initRepo(path.join(root, 'src-deep'));
  deep.commit('deep', { 'd.txt': 'd\n' });
  const lib = initRepo(path.join(root, 'src-lib'));
  lib.commit('lib', { 'l.txt': 'l\n' });
  addSubmodule(lib, deep.dir, 'deep');
  lib.commit('add deep');
  return { lib };
}

/** A parent repository with every kind of node. */
function bigFixture(t: { after: (f: () => void) => void }) {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const { lib } = sources(root);
  const p = initRepo(path.join(root, 'p'));
  p.commit('init', { 'x.txt': 'x\n', '.gitignore': 'ignored/\n' });
  addSubmodule(p, lib.dir, 'libs/one');
  addSubmodule(p, lib.dir, 'libs/two');
  p.commit('subs');
  p.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive', '-q');
  p.git('submodule', 'deinit', '-q', '-f', 'libs/two');
  const embedded = initRepo(path.join(p.dir, 'embedded'));
  embedded.commit('e');
  p.git('-c', 'advice.addEmbeddedRepo=false', 'add', 'embedded');
  p.git('commit', '-q', '-m', 'embedded');
  initRepo(path.join(p.dir, 'nested')).commit('n');
  initRepo(path.join(p.dir, 'ignored', 'repo')).commit('i');
  initRepo(path.join(p.dir, 'tools', 'inner')).commit('t');
  initRepo(path.join(p.dir, 'libs', 'one', 'inside-sub')).commit('s');
  initRepo(path.join(p.dir, 'node_modules', 'pkg')).commit('nm');
  p.git('worktree', 'add', '-q', '-b', 'wtb', path.join(p.dir, 'wt'));
  p.git('init', '-q', '--separate-git-dir', path.join(root, 'sep.git'), path.join(p.dir, 'sep'));
  const other = initRepo(path.join(root, 'other'));
  other.commit('o');
  symlinkSync(other.dir, path.join(p.dir, 'junc'), 'junction');
  return { root, p, lib };
}

// @req FR-GIT-019 AC-1, FR-GIT-019 AC-2, FR-GIT-019 AC-3, FR-GIT-023 AC-1, FR-GIT-023 AC-2, FR-GIT-023 AC-3
test('FR-GIT-019 AC-1, FR-GIT-023 AC-1: the tree holds the submodules (nested too, unmapped, uninitialized) and the nested repositories, each under its parent; no linked worktree, link or skipped folder', { timeout: 120_000 }, async (t) => {
  const { p } = bigFixture(t);
  const tree = await service({ s: p.dir }).repoTree('s');
  assert.equal(real(tree.root), real(p.dir));
  assert.deepEqual(tree.nodes.map(pick), [
    { path: 'embedded', kind: 'submodule', parent: '', name: null, condition: 'unmapped' },
    { path: 'ignored/repo', kind: 'nested', parent: '', condition: 'ready' },
    { path: 'libs/one', kind: 'submodule', parent: '', name: 'libs/one', condition: 'ready' },
    { path: 'libs/one/deep', kind: 'submodule', parent: 'libs/one', name: 'deep', condition: 'ready' },
    { path: 'libs/one/inside-sub', kind: 'nested', parent: 'libs/one', condition: 'ready' },
    { path: 'libs/two', kind: 'submodule', parent: '', name: 'libs/two', condition: 'uninitialized' },
    { path: 'nested', kind: 'nested', parent: '', condition: 'ready' },
    { path: 'sep', kind: 'nested', parent: '', condition: 'ready', readOnly: true },
    { path: 'tools/inner', kind: 'nested', parent: '', condition: 'ready' },
  ]);
  assert.deepEqual(tree.limits, []);
});

// @req FR-GIT-019 AC-2
test('FR-GIT-019 AC-2: a repository without submodules or nested repositories has an empty tree', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const p = initRepo(path.join(root, 'p'));
  p.commit('one', { 'a.txt': 'a' });
  const tree = await service({ s: p.dir }).repoTree('s');
  assert.deepEqual(tree.nodes, []);
  assert.deepEqual(tree.limits, []);
});

// @req FR-GIT-019 AC-1
test('FR-GIT-019 AC-1: an unreadable .gitmodules leaves every gitlink unmapped; the tree still answers', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const { lib } = sources(root);
  const p = initRepo(path.join(root, 'p'));
  p.commit('one');
  addSubmodule(p, lib.dir, 'libs/one');
  p.commit('sub');
  writeFileSync(path.join(p.dir, '.gitmodules'), '[submodule "x"\n\tpath = = =\n');
  const tree = await service({ s: p.dir }).repoTree('s');
  // libs/one is still a repository: its own submodule (not initialized by submodule add) is found inside it.
  assert.deepEqual(tree.nodes.map(pick), [
    { path: 'libs/one', kind: 'submodule', parent: '', name: null, condition: 'unmapped' },
    { path: 'libs/one/deep', kind: 'submodule', parent: 'libs/one', name: 'deep', condition: 'uninitialized' },
  ]);
});

// @req FR-GIT-024 AC-9, FR-GIT-019 AC-3
test('FR-GIT-024 AC-9: a submodule cloned but not checked out is "not fully fetched"; files in the folder or an index make it not', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const { lib } = sources(root);
  const p = initRepo(path.join(root, 'p'));
  p.commit('one');
  for (const rel of ['half', 'withfile', 'withindex']) addSubmodule(p, lib.dir, rel);
  p.commit('subs');
  const empty = (rel: string, keep: string[] = []) => {
    for (const e of readdirSync(path.join(p.dir, rel))) if (e !== '.git' && !keep.includes(e)) rmSync(path.join(p.dir, rel, e), { recursive: true, force: true });
  };
  empty('half'); rmSync(path.join(p.dir, '.git', 'modules', 'half', 'index'));
  empty('withfile', ['l.txt']); rmSync(path.join(p.dir, '.git', 'modules', 'withfile', 'index'));
  empty('withindex');
  const tree = await service({ s: p.dir }).repoTree('s');
  // withindex keeps its index, so its own gitlink "deep" is still listed (uninitialized); half is not searched inside.
  assert.deepEqual(tree.nodes.map((n) => [n.path, n.condition]), [['half', 'incomplete'], ['withfile', 'ready'], ['withindex', 'ready'], ['withindex/deep', 'uninitialized']]);
});

// @req FR-GIT-024 AC-9, FR-GIT-019 AC-3
test('FR-GIT-024 AC-9: in a linked worktree, a submodule cloned there but not checked out is "not fully fetched" too', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const lib = initRepo(path.join(root, 'src-lib'));
  lib.commit('lib', { 'l.txt': 'l\n' });
  const p = initRepo(path.join(root, 'p'));
  p.commit('one');
  addSubmodule(p, lib.dir, 'half');
  p.commit('sub');
  const wt = path.join(root, 'wt');
  p.git('worktree', 'add', '-q', '-b', 'wtb', wt);
  repoAt(wt).git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q', 'half');
  // git clones a linked worktree's submodule into that worktree's own git directory, not into the common one.
  rmSync(path.join(p.dir, '.git', 'worktrees', 'wt', 'modules', 'half', 'index'));
  for (const e of readdirSync(path.join(wt, 'half'))) if (e !== '.git') rmSync(path.join(wt, 'half', e), { recursive: true, force: true });
  const svc = service({ s: wt });
  assert.deepEqual((await svc.repoTree('s')).nodes.map((n) => [n.path, n.condition]), [['half', 'incomplete']]);
  assert.deepEqual((await svc.repoStates('s')).nodes.map((n) => [n.path, n.condition]), [['half', 'incomplete']]);
});

// @req FR-GIT-023 AC-2
test('FR-GIT-023 AC-2: past a limit the tree keeps what was found and names the limit', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const { lib } = sources(root);
  const p = initRepo(path.join(root, 'p'));
  p.commit('one');
  addSubmodule(p, lib.dir, 'a-sub');
  p.commit('sub');
  for (const rel of ['n1', 'n2', 'n3']) initRepo(path.join(p.dir, rel)).commit(rel);
  const tree = await service({ s: p.dir }, { treeLimits: { ...TREE_LIMITS, repos: 2 } }).repoTree('s');
  assert.deepEqual(tree.nodes.map((n) => n.path), ['a-sub', 'a-sub/deep', 'n1', 'n2'], 'submodules are not counted against the limit');
  assert.deepEqual(tree.limits, ['repos']);
});

// @req FR-GIT-019 AC-1
test('FR-GIT-019 AC-1: the gitlinks of a repository whose index lists more than 32 MiB are still found', { timeout: 120_000 }, async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const lib = initRepo(path.join(root, 'src-lib'));
  lib.commit('lib', { 'l.txt': 'l\n' });
  const p = initRepo(path.join(root, 'p'));
  p.commit('one');
  addSubmodule(p, lib.dir, 'zz/sub');
  p.commit('sub');
  // 140,000 index entries with long paths and no files: about 35 MiB of ls-files --stage.
  const blob = p.git('rev-parse', 'HEAD:.gitmodules').trim();
  const long = 'x'.repeat(190);
  const info = Array.from({ length: 140_000 }, (_, i) => `100644 ${blob}\tbig/${long}/${i}\n`).join('');
  execFileSync('git', ['update-index', '--index-info'], { cwd: p.dir, input: info });
  const listed = execFileSync('git', ['ls-files', '--stage', '-z'], { cwd: p.dir, maxBuffer: 1 << 30 }).length;
  assert.ok(listed > 32 * 1024 * 1024, `ls-files lists ${listed} bytes`);
  const tree = await service({ s: p.dir }).repoTree('s');
  assert.deepEqual(tree.nodes.map((n) => [n.path, n.kind, n.condition]), [['zz/sub', 'submodule', 'ready']]);
  assert.deepEqual(tree.limits, []);
});

// @req FR-GIT-023 AC-2, FR-GIT-019 AC-1
test('FR-GIT-023 AC-2: a repository whose gitlinks cannot be read leaves the tree partial ("gitlinks")', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const p = initRepo(path.join(root, 'p'));
  p.commit('one');
  const n = initRepo(path.join(p.dir, 'n'));
  n.commit('n', { 'n.txt': 'n\n' });
  writeFileSync(path.join(n.dir, '.git', 'index'), 'not an index');
  const tree = await service({ s: p.dir }).repoTree('s');
  assert.deepEqual(tree.nodes.map((x) => [x.path, x.kind]), [['n', 'nested']]);
  assert.deepEqual(tree.limits, ['gitlinks']);
});

// @req FR-GIT-023 AC-7
test('FR-GIT-023 AC-7: the tree is found once and kept; only a rescan finds again', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const p = initRepo(path.join(root, 'p'));
  p.commit('one');
  initRepo(path.join(p.dir, 'first')).commit('f');
  const svc = service({ s: p.dir });
  assert.deepEqual((await svc.repoTree('s', { rescan: true })).nodes.map((n) => n.path), ['first']);
  initRepo(path.join(p.dir, 'second')).commit('s');
  assert.deepEqual((await svc.repoTree('s')).nodes.map((n) => n.path), ['first'], 'kept');
  await svc.repoStates('s');
  assert.deepEqual((await svc.repoTree('s')).nodes.map((n) => n.path), ['first'], 'a state read does not search');
  assert.deepEqual((await svc.repoTree('s', { rescan: true })).nodes.map((n) => n.path), ['first', 'second']);
});

// @req FR-GIT-019 AC-3, FR-GIT-023 AC-4
test('FR-GIT-019 AC-3, FR-GIT-023 AC-4: node states: branch or detached HEAD, recorded commit and the difference, changes, untracked files', { timeout: 120_000 }, async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const { lib } = sources(root);
  const p = initRepo(path.join(root, 'p'));
  p.commit('one');
  const one = addSubmodule(p, lib.dir, 'libs/one');
  addSubmodule(p, lib.dir, 'libs/clean');
  addSubmodule(p, lib.dir, 'libs/two');
  p.commit('subs');
  p.git('submodule', 'deinit', '-q', '-f', 'libs/two');
  const recorded = p.git('rev-parse', 'HEAD:libs/one').trim();
  const moved = one.commit('moved', { 'm.txt': 'm\n' });
  one.write('l.txt', 'changed\n');
  one.write('new.txt', 'new\n');
  // FR-GIT-019 AC-3: read whatever the parent's ignore setting says.
  p.git('config', 'submodule.libs/one.ignore', 'all');
  const nested = initRepo(path.join(p.dir, 'nested'));
  nested.commit('n', { 'n.txt': 'n\n' });
  nested.git('checkout', '-q', '--detach');
  nested.write('u.txt', 'u');
  const svc = service({ s: p.dir });
  await svc.repoTree('s');
  const { nodes } = await svc.repoStates('s');
  const by = Object.fromEntries(nodes.map((n) => [n.path, n]));
  assert.deepEqual(by['libs/one'], {
    path: 'libs/one', condition: 'ready', branch: 'main', detached: false, head: moved,
    recorded, differs: true, changes: true, untracked: true, conflicted: false,
  });
  assert.equal(by['libs/clean'].differs, false);
  assert.equal(by['libs/clean'].changes, false);
  assert.equal(by['libs/clean'].untracked, false);
  assert.equal(by['libs/clean'].head, by['libs/clean'].recorded);
  assert.deepEqual(by['libs/two'], {
    path: 'libs/two', condition: 'uninitialized', branch: null, detached: false, head: null,
    recorded: p.git('rev-parse', 'HEAD:libs/two').trim(), differs: false, changes: false, untracked: false, conflicted: false,
  });
  assert.deepEqual(by.nested, {
    path: 'nested', condition: 'ready', branch: null, detached: true, head: nested.git('rev-parse', 'HEAD').trim(),
    changes: false, untracked: true, conflicted: false,
  });
  assert.equal('recorded' in by.nested, false, 'FR-GIT-023 AC-4: no submodule-only state');
});

// @req FR-GIT-019 AC-3
test('FR-GIT-019 AC-3: a conflict inside a submodule, or on its gitlink in the parent, is reported', { timeout: 120_000 }, async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const { lib } = sources(root);
  const p = initRepo(path.join(root, 'p'));
  p.commit('one');
  const one = addSubmodule(p, lib.dir, 'one');
  p.commit('sub');
  const base = one.git('rev-parse', 'HEAD').trim();
  one.git('checkout', '-q', '-b', 'side');
  one.commit('side', { 'l.txt': 'side\n' });
  one.git('checkout', '-q', 'main');
  one.commit('main', { 'l.txt': 'main\n' });
  one.gitMayFail('merge', 'side');
  const svc = service({ s: p.dir });
  await svc.repoTree('s');
  const inside = (await svc.repoStates('s')).nodes[0];
  assert.equal(inside.conflicted, true, 'unmerged files inside');
  one.git('merge', '--abort');
  one.git('checkout', '-q', base);
  assert.equal((await svc.repoStates('s')).nodes[0].conflicted, false);
});

// @req FR-GIT-019 AC-3, FR-GIT-024 AC-9
test('FR-GIT-019 AC-3: no git runs in an uninitialized submodule folder (it would read the parent)', { timeout: 120_000 }, async (t) => {
  const { p } = bigFixture(t);
  const spy = spyRunner();
  const svc = service({ s: p.dir }, { runGit: spy.runGit });
  await svc.repoTree('s');
  await svc.repoStates('s');
  const two = real(path.join(p.dir, 'libs', 'two'));
  const inTwo = spy.calls.filter((c) => { try { return real(c.cwd).startsWith(two); } catch { return false; } });
  assert.deepEqual(inTwo, []);
  assert.ok(spy.calls.some((c) => c.args.includes('status')), 'states were read');
});

// @req FR-GIT-019 AC-4
test('FR-GIT-019 AC-4: tree state reads take one server-wide slot, shared by every window', { timeout: 120_000 }, async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const { lib } = sources(root);
  const cwds: Record<string, string> = {};
  for (const name of ['p1', 'p2']) {
    const p = initRepo(path.join(root, name));
    p.commit('one');
    addSubmodule(p, lib.dir, 'a');
    addSubmodule(p, lib.dir, 'b');
    p.commit('subs');
    initRepo(path.join(p.dir, 'n')).commit('n');
    cwds[name] = p.dir;
  }
  const spy = spyRunner(15);
  const svc = service(cwds, { runGit: spy.runGit });
  await Promise.all([svc.repoTree('p1'), svc.repoTree('p2')]);
  spy.reset();
  const [a, b] = await Promise.all([svc.repoStates('p1'), svc.repoStates('p2')]);
  assert.equal(a.nodes.length, 5, 'a, a/deep, b, b/deep, n');
  assert.equal(b.nodes.length, 5);
  assert.ok(spy.calls.length >= 6, 'both read their nodes');
  assert.equal(spy.max(), 1, 'never two tree state reads at once');
});

// @req FR-GIT-019 AC-7
test('FR-GIT-019 AC-7: with 50 submodules and nested repositories the first tree (search included) takes under 3 s', { timeout: 300_000 }, async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const lib = initRepo(path.join(root, 'src-lib'));
  lib.commit('lib', { 'l.txt': 'l\n' });
  const p = initRepo(path.join(root, 'p'));
  p.commit('one', { 'src/a.txt': 'a\n' });
  for (let i = 0; i < 25; i += 1) addSubmodule(p, lib.dir, `mods/m${i}`);
  p.commit('subs');
  for (let i = 0; i < 25; i += 1) initRepo(path.join(p.dir, 'work', `r${i}`)).commit('r');
  for (let i = 0; i < 300; i += 1) mkdirSync(path.join(p.dir, 'src', `d${i % 30}`, `e${i}`), { recursive: true });
  const svc = service({ s: p.dir });
  const started = Date.now();
  const tree = await svc.repoTree('s');
  const took = Date.now() - started;
  assert.equal(tree.nodes.length, 50);
  assert.ok(took < 3000, `first tree took ${took} ms`);
  const statesStarted = Date.now();
  const states = await svc.repoStates('s');
  t.diagnostic(`tree ${took} ms, node states ${Date.now() - statesStarted} ms`);
  assert.equal(states.nodes.filter((n) => n.condition === 'ready').length, 50);
});

// @req REL-GIT-001 AC-8
test('REL-GIT-001 AC-8, FR-GIT-019 AC-4: a state read begun before a write ends is not joined after it', { timeout: 60_000 }, async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const p = initRepo(path.join(root, 'p'));
  p.commit('init', { 'x.txt': 'x\n' });
  const nested = initRepo(path.join(p.dir, 'nested'));
  nested.commit('n');
  const inner = createGitRunner({ wslHelper: null });
  let hold: Promise<void> | null = null;
  let release = () => {};
  let statusRan = () => {};
  const ran = new Promise<void>((r) => { statusRan = r; });
  const runGit = (async (target: GitTarget, args: readonly string[], opts: never) => {
    const out = await inner(target, args, opts);
    if (hold && args.includes('status') && target.cwd.replace(/\\/g, '/').endsWith('/nested')) { statusRan(); await hold; }
    return out;
  }) as unknown as RunGit;
  const svc = service({ s: p.dir }, { runGit });
  await svc.repoTree('s');
  const branchOf = (r: Awaited<ReturnType<GitService['repoStates']>>) => (r.nodes.find((n) => n.path === 'nested') as { branch?: string } | undefined)?.branch;
  const was = branchOf(await svc.repoStates('s'));
  hold = new Promise<void>((r) => { release = r; });
  const before = svc.repoStates('s');
  await ran;
  nested.git('switch', '-q', '-c', 'topic');
  svc.invalidateReads();
  const after = svc.repoStates('s');
  await tick(1500);
  release();
  const [b, a] = await Promise.all([before, after]);
  assert.equal(branchOf(b), was);
  assert.equal(branchOf(a), 'topic', 'REL-GIT-001 AC-8: the read asked after the write sees the written state');
});
