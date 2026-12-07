// FR-GIT-019 AC-1, FR-GIT-023 AC-1, AC-2: the pieces of the repository tree: the index's gitlinks, the
// .gitmodules paths, the folder walk (in Windows and in WSL) and the git directory a folder's .git names.
// Run: cwd=server/, npx tsx --test src/services/git/gitRepoTree.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseGitlinks, parseSubmodulePaths, readDotGit, SKIPPED_DIRS, submoduleFolder, TREE_LIMITS, walkFolders, walkWsl, type TreeContext, type TreeLimits } from './gitRepoTree.js';
import { initRepo, tempRoot } from './testRepo.js';

const Z = (...records: string[]) => records.map((r) => r + '\0').join('');
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const limits = (over: Partial<TreeLimits> = {}): TreeLimits => ({ ...TREE_LIMITS, ...over });
const mk = (root: string, ...rels: string[]) => { for (const rel of rels) mkdirSync(path.join(root, rel), { recursive: true }); };
const slash = (p: string) => p.replace(/\\/g, '/');
const sameDir = (a: string, b: string) => {
  const k = (p: string) => slash(realpathSync.native(p));
  return process.platform === 'win32' ? k(a).toLowerCase() === k(b).toLowerCase() : k(a) === k(b);
};

// @req FR-GIT-019 AC-1
test('FR-GIT-019 AC-1: gitlinks are the 160000 entries of ls-files --stage, with the commit stage 0 records and a conflict', () => {
  const links = parseGitlinks(Z(
    `100644 ${A} 0\tREADME.md`,
    `160000 ${A} 0\tlibs/one`,
    `160000 ${A} 1\tlibs/two`,
    `160000 ${B} 2\tlibs/two`,
    `160000 ${A} 3\tlibs/two`,
    `160000 ${B} 0\tpath with space/x`,
  ));
  assert.deepEqual([...links], [
    ['libs/one', { sha: A, conflicted: false }],
    ['libs/two', { sha: null, conflicted: true }],
    ['path with space/x', { sha: B, conflicted: false }],
  ]);
});

// @req FR-GIT-019 AC-1
test('FR-GIT-019 AC-1: .gitmodules maps a path to its submodule name; a name may hold dots', () => {
  const names = parseSubmodulePaths(Z('submodule.one.path\nlibs/one', 'submodule.a.b.path\nlibs/a.b', 'submodule.x.url\n../x.git'));
  assert.deepEqual([...names], [['libs/one', 'one'], ['libs/a.b', 'a.b']]);
});

// @req FR-GIT-023 AC-1, FR-GIT-023 AC-2
test('FR-GIT-023 AC-1, AC-2: the walk finds folders that hold .git (a folder or a file), skips the listed folders and goes 4 levels down', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  mk(root, '.git', 'a/.git', 'x/y/z/w/.git', 'x/y/z/w/v/.git', 'f2', 'notskipped/node_modules_x/.git');
  writeFileSync(path.join(root, 'f2', '.git'), 'gitdir: ../elsewhere\n');
  for (const name of SKIPPED_DIRS) if (name !== '.git') mk(root, `${name}/r/.git`);
  const r = await walkFolders(root, { limits: limits(), now: Date.now });
  assert.deepEqual([...r.found].sort(), ['a', 'f2', 'notskipped/node_modules_x', 'x/y/z/w']);
  assert.deepEqual(r.reached, ['depth'], 'x/y/z/w/v is 5 levels down');
});

// @req FR-GIT-023 AC-2
test('FR-GIT-023 AC-2: a tree no deeper than 4 levels is walked whole: no limit is reached', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  mk(root, 'a/b/c/d/.git', 'node_modules/a/b/c/d/e/f');
  const r = await walkFolders(root, { limits: limits(), now: Date.now });
  assert.deepEqual(r.found, ['a/b/c/d']);
  assert.deepEqual(r.reached, []);
});

// @req FR-GIT-023 AC-2
test('FR-GIT-023 AC-2: links and junctions are not followed', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  mk(root, 'outside/repo/.git', 'tree/real');
  symlinkSync(path.join(root, 'outside'), path.join(root, 'tree', 'junc'), 'junction');
  try { symlinkSync(path.join(root, 'outside'), path.join(root, 'tree', 'dirlink'), 'dir'); } catch { /* a directory link needs a privilege on Windows */ }
  try { symlinkSync(path.join(root, 'outside', 'repo', '.git'), path.join(root, 'tree', 'real', '.git'), 'junction'); } catch { /* best effort */ }
  const r = await walkFolders(path.join(root, 'tree'), { limits: limits(), now: Date.now });
  assert.deepEqual(r.found, []);
  assert.deepEqual(r.reached, []);
});

// @req FR-GIT-023 AC-2
test('FR-GIT-023 AC-2: the walk stops at the folder limit, in breadth-first order, and says so', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  mk(root, 'd0/.git', 'd1/.git', 'd2/.git', 'd3/.git');
  const r = await walkFolders(root, { limits: limits({ dirs: 3 }), now: Date.now });
  assert.deepEqual(r.found, ['d0', 'd1'], 'the root and two folders are visited');
  assert.deepEqual(r.reached, ['dirs']);
  const whole = await walkFolders(root, { limits: limits({ dirs: 5 }), now: Date.now });
  assert.deepEqual(whole.reached, [], 'exactly at the limit with nothing left is not partial');
});

// @req FR-GIT-023 AC-2
test('FR-GIT-023 AC-2: the walk stops at the repository limit; folders already known (submodules) do not count', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  mk(root, 'a/.git', 'b/.git', 'c/.git', 'd/.git', 'known/.git');
  const isKnown = (rel: string) => rel === 'known' || rel === 'a';
  const r = await walkFolders(root, { limits: limits({ repos: 2 }), now: Date.now, isKnown });
  assert.deepEqual(r.found, ['b', 'c']);
  assert.deepEqual(r.reached, ['repos']);
  const exact = await walkFolders(root, { limits: limits({ repos: 3 }), now: Date.now, isKnown });
  assert.deepEqual(exact.found, ['b', 'c', 'd']);
  assert.deepEqual(exact.reached, []);
});

// @req FR-GIT-023 AC-2
test('FR-GIT-023 AC-2: the walk stops at its time limit and says so', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  mk(root, 'a/b/.git', 'c/.git');
  let clock = 0;
  const now = () => { clock += 700; return clock; };
  const r = await walkFolders(root, { limits: limits({ ms: 2_000 }), now });
  assert.deepEqual(r.reached, ['time']);
  assert.ok(!r.found.includes('a/b'), 'the deeper level was not reached');
});

// @req FR-GIT-023 AC-1
test('FR-GIT-023 AC-1: a .git folder, a .git file (relative or absolute) and a linked worktree resolve to their git directories; an empty or broken .git does not', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one', { 'a.txt': 'a' });
  r.git('worktree', 'add', '-q', '-b', 'wtb', path.join(root, 'wt'));
  initRepo(path.join(root, 'sepwt'));
  const sep = path.join(root, 'sep');
  mkdirSync(sep);
  r.git('init', '-q', '--separate-git-dir', path.join(root, 'sep.git'), sep);
  mk(root, 'empty/.git', 'broken', 'garbage');
  writeFileSync(path.join(root, 'broken', '.git'), 'gitdir: ./nowhere\n');
  writeFileSync(path.join(root, 'garbage', '.git'), 'not a gitfile\n');
  const opts = { win32: process.platform === 'win32' };

  const main = await readDotGit(slash(r.dir), opts);
  assert.ok(main);
  assert.ok(sameDir(main.gitDir, path.join(r.dir, '.git')) && sameDir(main.commonDir, path.join(r.dir, '.git')));
  assert.equal(main.linked, false);

  const wt = await readDotGit(slash(path.join(root, 'wt')), opts);
  assert.ok(wt);
  assert.equal(wt.linked, true);
  assert.ok(sameDir(wt.commonDir, path.join(r.dir, '.git')), wt.commonDir);

  const separate = await readDotGit(slash(sep), opts);
  assert.ok(separate);
  assert.equal(separate.linked, false);
  assert.ok(sameDir(separate.gitDir, path.join(root, 'sep.git')), separate.gitDir);

  for (const rel of ['empty', 'broken', 'garbage', 'none']) assert.equal(await readDotGit(slash(path.join(root, rel)), opts), null, rel);
});

async function wslTemp(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  return new Promise((res) => execFile('wsl.exe', ['-e', 'sh', '-c', 'command -v find >/dev/null && find --version >/dev/null 2>&1 && mktemp -d'], { windowsHide: true, timeout: 30_000 }, (e, so) => res(e ? null : String(so).trim() || null)));
}
const wsl = (script: string, ...args: string[]) => new Promise<void>((res, rej) => execFile('wsl.exe', ['-e', 'sh', '-c', script, 'sh', ...args], { windowsHide: true, timeout: 30_000 }, (e) => (e ? rej(e) : res())));

// @req FR-GIT-023 AC-2
test('FR-GIT-023 AC-2: a WSL repository is walked inside WSL with the same limits; links are not followed', { timeout: 60_000 }, async (t) => {
  const dir = await wslTemp();
  if (!dir) { t.skip('no WSL distribution with GNU find'); return; }
  t.after(() => wsl('rm -rf "$1"', dir));
  await wsl([
    'cd "$1"',
    'mkdir -p .git a/.git "with space/.git" x/y/z/w/.git x/y/z/w/v/.git node_modules/r/.git build/r/.git outside/repo/.git f',
    'printf "gitdir: ../elsewhere\\n" > f/.git',
    'ln -s "$1/outside" link',
  ].join(' && '), dir);
  const target = { kind: 'wsl' as const, cwd: dir };
  const r = await walkWsl(target, dir, { limits: limits(), now: Date.now });
  assert.deepEqual([...r.found].sort(), ['a', 'f', 'outside/repo', 'with space', 'x/y/z/w']);
  assert.deepEqual(r.reached, ['depth']);
  const capped = await walkWsl(target, dir, { limits: limits({ repos: 2 }), now: Date.now, isKnown: (rel) => rel === 'a' });
  assert.deepEqual(capped.found, ['f', 'with space'], 'level 1 before level 2 (outside/repo)');
  assert.deepEqual(capped.reached, ['repos']);
  const few = await walkWsl(target, dir, { limits: limits({ dirs: 2 }), now: Date.now });
  assert.deepEqual(few.found, ['a']);
  assert.deepEqual(few.reached, ['dirs']);
});

// @req SEC-GIT-002 AC-1, FR-GIT-024 AC-3
test('SEC-GIT-002 AC-1: a submodule folder that cannot be looked at (lstat fails, as over \\\\wsl.localhost for a Linux link) is taken as a link; only one not there yet is left to git', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  r.commit('one');
  mk(r.dir, 'libs/one');
  const top = slash(r.dir);
  const gitDir = top + '/.git';
  const blocked = top + '/libs/one';
  const ctx: TreeContext = {
    target: { kind: 'native', cwd: top }, root: top, gitDir, commonDir: gitDir, platform: process.platform, limits: limits(), now: Date.now,
    git: async () => { throw new Error('no git here'); },
    // A path lstat refuses (EISDIR over \\wsl.localhost, measured for a Linux link; here an invalid name).
    host: async (p) => (p === blocked ? p + '\0' : p),
  };
  assert.equal((await submoduleFolder(ctx, 'libs/one', gitDir, 'libs/one')).linked, true, 'never followed');
  const gone = await submoduleFolder(ctx, 'libs/two', gitDir, 'libs/two');
  assert.deepEqual([gone.linked, gone.condition], [false, 'uninitialized'], 'a folder not there yet: git makes it');
});
