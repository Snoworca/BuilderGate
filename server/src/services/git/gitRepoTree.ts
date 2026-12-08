/**
 * The repository tree of a session: the session repository's submodules, found from its index and
 * .gitmodules, and the repositories in its working tree that are not submodules, found by walking
 * the folders under fixed limits.
 *
 * - Submodules come from git (the gitlinks of each index), not from the folders: a folder cannot
 *   tell an uninitialized submodule from an empty folder, or a submodule from another repository.
 * - The walk never follows a link or a junction, skips dependency folders and stops at 4 levels,
 *   10,000 folders, 50 repositories or 2 seconds, and reports the limits it reached. A WSL
 *   repository is walked inside WSL (GNU find), not over \\wsl.localhost.
 * - A folder is a repository only when its .git (a folder, or a file naming a git directory) leads
 *   to a git directory with a HEAD. Without one, git started there would read the parent instead.
 *
 * - Node states are read inside each node (its own status), so the parent's submodule.<name>.ignore
 *   hides nothing; an uninitialized submodule's folder never runs git.
 * - A node the Git window picks is looked at again each time it is used, without git: reached
 *   through no link or junction, and still a repository.
 *
 * @req FR-GIT-019 AC-1
 * @req FR-GIT-019 AC-3
 * @req FR-GIT-023 AC-1
 * @req FR-GIT-023 AC-2
 * @req FR-GIT-023 AC-4
 * @req FR-GIT-024 AC-1
 * @req FR-GIT-024 AC-3
 * @req FR-GIT-024 AC-9
 * @req REL-GIT-001 AC-1
 * @req FR-GIT-019 AC-5
 * @req FR-GIT-020 AC-4
 * @req FR-GIT-020 AC-5
 * @req SEC-GIT-002 AC-1
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseStatusV2 } from './gitParsers.js';
import { GitError, type GitErrorCode, type GitTarget } from './gitRunner.js';
import { writeLockKey } from './gitWriteJobs.js';

/**
 * FR-GIT-023 AC-2: a limit the search reached. gitlinks (FR-GIT-019 AC-1): a repository's index could not
 * be listed (too big or unreadable), so its submodules may be missing.
 */
export type TreeLimit = 'depth' | 'dirs' | 'repos' | 'time' | 'gitlinks';
export interface TreeLimits { depth: number; dirs: number; repos: number; ms: number }
/** FR-GIT-023 AC-2 */
export const TREE_LIMITS: TreeLimits = { depth: 4, dirs: 10_000, repos: 50, ms: 2_000 };
/** FR-GIT-023 AC-2: folders the walk does not enter. */
export const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  '.git', 'node_modules', 'bower_components', '.venv', 'venv', '__pycache__', '.tox', '.gradle', '.idea', '.vs',
  'dist', 'build', 'target', '.next', '.nuxt',
]);

export interface GitlinkEntry { sha: string | null; conflicted: boolean }

/** `git ls-files --stage -z`: the gitlinks (mode 160000), the commit stage 0 records, and whether the path is in conflict. */
export function parseGitlinks(out: string): Map<string, GitlinkEntry> {
  const links = new Map<string, GitlinkEntry>();
  for (const rec of out.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0 || !rec.startsWith('160000 ')) continue;
    const [, sha, stage] = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    const link = links.get(p) ?? { sha: null, conflicted: false };
    if (stage === '0') link.sha = sha; else link.conflicted = true;
    links.set(p, link);
  }
  return links;
}

/** `git config --null --get-regexp '^submodule\..*\.path$'`: a path to its submodule name. */
export function parseSubmodulePaths(out: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const rec of out.split('\0')) {
    const nl = rec.indexOf('\n');
    if (nl < 0) continue;
    const key = rec.slice(0, nl);
    if (key.startsWith('submodule.') && key.endsWith('.path')) names.set(rec.slice(nl + 1), key.slice(10, -5));
  }
  return names;
}

export interface WalkResult {
  /** Folders (relative, '/'-separated) that hold a .git, breadth first. */
  found: string[];
  reached: TreeLimit[];
}
export interface WalkOptions {
  limits: TreeLimits;
  now: () => number;
  /** Folders already in the tree (submodules): not counted against the repository limit. */
  isKnown?: (rel: string) => boolean;
}
interface WalkEntry { name: string; dir: boolean; git: boolean }

const WALK_BATCH = 16;
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Breadth first, level by level; a level's folders in name order, so a limit cuts the same place every time. */
async function walk(list: (rel: string) => Promise<WalkEntry[]>, opts: WalkOptions): Promise<WalkResult> {
  const { limits, now } = opts;
  const isKnown = opts.isKnown ?? (() => false);
  const started = now();
  const found: string[] = [];
  const reached = new Set<TreeLimit>();
  const done = (): WalkResult => ({ found, reached: [...reached] });
  let visited = 0;
  let level = [''];
  for (let depth = 0; level.length; depth += 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length;) {
      if (now() - started >= limits.ms) { reached.add('time'); return done(); }
      const room = limits.dirs - visited;
      if (room <= 0) { reached.add('dirs'); return done(); }
      const batch = level.slice(i, i + Math.min(WALK_BATCH, room));
      i += batch.length;
      visited += batch.length;
      const lists = await Promise.all(batch.map((rel) => list(rel).catch((): WalkEntry[] => [])));
      for (let k = 0; k < batch.length; k += 1) {
        const rel = batch[k];
        const entries = lists[k];
        if (rel && !isKnown(rel) && entries.some((e) => e.git)) {
          if (found.length >= limits.repos) { reached.add('repos'); return done(); }
          found.push(rel);
        }
        for (const e of entries) {
          if (!e.dir || SKIPPED_DIRS.has(e.name)) continue;
          if (depth + 1 > limits.depth) { reached.add('depth'); continue; }
          next.push(rel ? `${rel}/${e.name}` : e.name);
        }
      }
    }
    level = next.sort(byName);
  }
  return done();
}

/** FR-GIT-023 AC-2: the walk of a folder this server can read directly. */
export function walkFolders(root: string, opts: WalkOptions): Promise<WalkResult> {
  return walk(async (rel) => {
    const entries = await fs.readdir(rel ? path.join(root, ...rel.split('/')) : root, { withFileTypes: true });
    // A link or a junction is neither a directory nor a file here.
    return entries.map((e) => ({ name: e.name, dir: e.isDirectory(), git: e.name === '.git' && (e.isDirectory() || e.isFile()) }));
  }, opts);
}

// Run inside WSL: GNU find lists the folders one level past the limit (to know the last level has
// more), the .git entries, and nothing under a skipped name; it follows no link. timeout ends it.
const WSL_WALK = [
  'cd "$1" || exit 3',
  "timeout \"$2\" find . -mindepth 1 -maxdepth \"$3\" '(' -name .git '(' -type d -o -type f ')' -printf 'g%P\\0' -prune ')' -o '(' -type d '(' "
    + [...SKIPPED_DIRS].filter((n) => n !== '.git').map((n) => `-name '${n}'`).join(' -o ')
    + " ')' -prune ')' -o '(' -type d -printf 'd%P\\0' ')' 2>/dev/null",
  "printf 'x%s\\0' \"$?\"",
].join('\n');

export type ExecFile = (file: string, args: readonly string[]) => Promise<string>;
const defaultExec: ExecFile = (file, args) => new Promise((resolve, reject) => {
  execFile(file, [...args], { windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
    if (err && !stdout) reject(err); else resolve(stdout);
  });
});

/** FR-GIT-023 AC-2: a WSL repository is walked inside WSL; the same limits, applied to what find listed. */
export async function walkWsl(target: Extract<GitTarget, { kind: 'wsl' }>, root: string, opts: WalkOptions & { exec?: ExecFile }): Promise<WalkResult> {
  const exec = opts.exec ?? defaultExec;
  const secs = String(Math.max(0.1, opts.limits.ms / 1000));
  const out = await exec('wsl.exe', [...(target.distro ? ['-d', target.distro] : []), '-e', 'sh', '-c', WSL_WALK, 'sh', root, secs, String(opts.limits.depth + 1)]);
  const children = new Map<string, WalkEntry[]>();
  const add = (parent: string, entry: WalkEntry) => { const list = children.get(parent); if (list) list.push(entry); else children.set(parent, [entry]); };
  let code: number | null = null;
  for (const rec of out.split('\0')) {
    const kind = rec[0];
    const rel = rec.slice(1);
    const slashAt = rel.lastIndexOf('/');
    const parent = slashAt < 0 ? '' : rel.slice(0, slashAt);
    const name = rel.slice(slashAt + 1);
    if (kind === 'd' && rel) add(parent, { name, dir: true, git: false });
    else if (kind === 'g' && rel) add(parent, { name, dir: false, git: true });
    else if (kind === 'x') code = Number(rec.slice(1));
  }
  for (const list of children.values()) list.sort((a, b) => byName(a.name, b.name));
  const result = await walk(async (rel) => children.get(rel) ?? [], { ...opts, now: () => 0 });
  // timeout's exit code: find did not finish, so what it listed is all there is.
  if (code === 124 && !result.reached.includes('time')) result.reached.push('time');
  return result;
}

export interface DotGit {
  /** Absolute, '/'-separated. */
  gitDir: string;
  /** The common git directory: the git directory itself unless it is a linked worktree's. */
  commonDir: string;
  /** A linked worktree: the git directory names a common directory (commondir). */
  linked: boolean;
}
export interface DotGitOptions {
  /** Windows paths (native on Windows); otherwise POSIX paths (WSL, or native elsewhere). */
  win32: boolean;
  /** Where the server opens a path (WSL paths go through \\wsl.localhost). */
  host?: (p: string) => Promise<string>;
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);
const toSlash = (p: string) => p.replace(/\\/g, '/');

/**
 * FR-GIT-023 AC-1: the git directory a folder's .git leads to, or null when git would not take the
 * folder as the top of a repository (no .git, a link, a file that names no git directory, a git
 * directory without HEAD).
 */
export async function readDotGit(folder: string, opts: DotGitOptions): Promise<DotGit | null> {
  const p = opts.win32 ? path.win32 : path.posix;
  const host = opts.host ?? (async (x: string) => x);
  const dotGit = p.join(folder, '.git');
  let st;
  try { st = await fs.lstat(await host(dotGit)); } catch { return null; }
  let gitDir: string;
  if (st.isDirectory()) {
    gitDir = dotGit;
  } else if (st.isFile() && st.size <= 64 * 1024) {
    // As git reads a gitfile: "gitdir: <path>", trailing white space dropped, relative to the folder.
    const text = await fs.readFile(await host(dotGit), 'utf8').catch(() => '');
    const m = /^gitdir: (.+)$/.exec(text.replace(/\s+$/, ''));
    if (!m || m[1].includes('\n')) return null;
    gitDir = p.isAbsolute(m[1]) ? m[1] : p.resolve(folder, m[1]);
  } else {
    return null;
  }
  if (!(await exists(await host(p.join(gitDir, 'HEAD'))))) return null;
  const common = (await fs.readFile(await host(p.join(gitDir, 'commondir')), 'utf8').catch(() => '')).trim();
  const commonDir = common ? (p.isAbsolute(common) ? common : p.resolve(gitDir, common)) : gitDir;
  return { gitDir: toSlash(p.normalize(gitDir)), commonDir: toSlash(p.normalize(commonDir)), linked: !!common };
}

/**
 * FR-GIT-019 AC-3: what a node is before any status. unmapped: the parent's .gitmodules has no
 * entry for the gitlink; incomplete: cloned but not checked out (FR-GIT-024 AC-9); gone: a nested
 * repository's folder holds no repository any more.
 */
export type NodeCondition = 'ready' | 'uninitialized' | 'incomplete' | 'unmapped' | 'gone';

export interface RepoNode {
  /** Relative to the session repository's top folder, '/'-separated. */
  path: string;
  kind: 'submodule' | 'nested';
  /** The node whose work tree holds the folder; '' for the session repository. */
  parent: string;
  /** Submodule: its name in the parent's .gitmodules; null when the parent maps none (FR-GIT-019 AC-1). */
  name?: string | null;
  condition: NodeCondition;
  /** FR-GIT-023 AC-1: the git directory is outside the session repository, so it is only read. */
  readOnly?: true;
}

export interface RepoTree {
  /** The session repository's top folder, as git reports it. */
  root: string;
  /** In path order; a node's parent comes before it. */
  nodes: RepoNode[];
  /** FR-GIT-023 AC-2: the limits the search reached; empty when it saw everything. */
  limits: TreeLimit[];
  checkedAt: number;
}

export interface RepoNodeState {
  path: string;
  condition: NodeCondition;
  branch: string | null;
  detached: boolean;
  head: string | null;
  /** Submodule: the commit the parent's index records (null: none, or the gitlink is in conflict). */
  recorded?: string | null;
  /** Submodule: HEAD is not the recorded commit. */
  differs?: boolean;
  changes: boolean;
  untracked: boolean;
  conflicted: boolean;
  /** The node's status could not be read. */
  error?: GitErrorCode;
}

/** Where the tree is read: the session repository, and how the server reaches git and the files. */
export interface TreeContext {
  target: GitTarget;
  /** The session repository's top folder, git directory and common git directory (absolute). */
  root: string;
  gitDir: string;
  commonDir: string;
  platform: NodeJS.Platform;
  limits: TreeLimits;
  now: () => number;
  /** A read through the read runner, in a folder of the tree; maxBuffer: an output that may pass the runner's usual cap. */
  git: (cwd: string, args: readonly string[], opts?: { maxBuffer?: number }) => Promise<string>;
  /** Where the server opens a path. */
  host: (p: string) => Promise<string>;
}

export function treeTools(ctx: TreeContext) {
  const win32 = ctx.target.kind === 'native' && ctx.platform === 'win32';
  const p = win32 ? path.win32 : path.posix;
  const base = ctx.root.replace(/[\\/]+$/, '');
  const abs = (rel: string) => (rel ? `${base}/${rel}` : ctx.root);
  return {
    abs,
    join: (...parts: string[]) => toSlash(p.join(...parts)),
    dotGit: (rel: string) => readDotGit(abs(rel), { win32, host: ctx.host }),
    exists: async (file: string) => exists(await ctx.host(file)),
    /** FR-GIT-024 AC-9: the folder holds nothing but .git. */
    onlyDotGit: async (rel: string) => {
      let dir;
      try { dir = await fs.opendir(await ctx.host(abs(rel))); } catch { return false; }
      try {
        for (let e = await dir.read(); e; e = await dir.read()) if (e.name !== '.git') return false;
        return true;
      } finally {
        await dir.close().catch(() => {});
      }
    },
    /** FR-GIT-024 AC-3: the folder holds nothing, or is not there yet (git makes it). */
    empty: async (rel: string) => {
      let dir;
      try { dir = await fs.opendir(await ctx.host(abs(rel))); } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT'; }
      try { return !(await dir.read()); } finally { await dir.close().catch(() => {}); }
    },
    /** A folder as compared: links resolved (native), the case folded on Windows. */
    key: async (dir: string) => writeLockKey(ctx.target, ctx.target.kind === 'native' ? await fs.realpath(dir).catch(() => dir) : dir, ctx.platform),
  };
}
export type TreeTools = ReturnType<typeof treeTools>;

/** FR-GIT-019 AC-1: an index is listed whole to find its gitlinks; a big repository's list passes the read runner's usual 32 MiB. */
const INDEX_LIST_MAX = 256 * 1024 * 1024;

const SUBMODULE_PATHS = ['--null', '--get-regexp', '^submodule\\..*\\.path$'];

/** FR-GIT-019 AC-1: .gitmodules as git reads it: the work tree's file, else the index's, else HEAD's. */
async function submoduleNames(ctx: TreeContext, t: TreeTools, dir: string): Promise<Map<string, string>> {
  const sources = (await t.exists(t.join(dir, '.gitmodules'))) ? [['-f', '.gitmodules']] : [['--blob', ':.gitmodules'], ['--blob', 'HEAD:.gitmodules']];
  for (const source of sources) {
    try {
      return parseSubmodulePaths(await ctx.git(dir, ['config', ...source, ...SUBMODULE_PATHS]));
    } catch {
      // exit 1: no path in it; or no such file, or a file git cannot read: the gitlinks are unmapped.
    }
  }
  return new Map();
}

/**
 * FR-GIT-024 AC-9: cloned but not checked out: .git is there, the folder holds nothing else, the git
 * directory has no index, and git there takes the folder as its top with <parent git dir>/modules/<name>:
 * the parent's own git directory, where git clones a submodule (a linked worktree's, not the common one).
 * The checks without git come first; git runs only in a folder whose .git leads to a git directory.
 */
async function isIncomplete(ctx: TreeContext, t: TreeTools, rel: string, dot: DotGit, parentGitDir: string, name: string): Promise<boolean> {
  if (await t.exists(t.join(dot.gitDir, 'index'))) return false;
  if (!(await t.onlyDotGit(rel))) return false;
  let out: string;
  try { out = await ctx.git(t.abs(rel), ['rev-parse', '--show-toplevel', '--absolute-git-dir']); } catch { return false; }
  const [top = '', gitDir = ''] = out.replace(/\r/g, '').split('\n');
  return (await t.key(top)) === (await t.key(t.abs(rel))) && (await t.key(gitDir)) === (await t.key(t.join(parentGitDir, 'modules', name)));
}

const parentOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

/** FR-GIT-023 AC-1: whether a git directory is inside the session repository's folder, git directory or common directory. */
async function insideSession(ctx: TreeContext, t: TreeTools): Promise<(dir: string) => Promise<boolean>> {
  const bases = await Promise.all([ctx.root, ctx.gitDir, ctx.commonDir].map(t.key));
  return async (dir) => {
    const k = await t.key(dir);
    return bases.some((b) => k === b || k.startsWith(b.endsWith('/') ? b : b + '/'));
  };
}

/**
 * FR-GIT-019 AC-1, FR-GIT-023 AC-1: the submodules of every repository in the tree (from its index's
 * gitlinks and .gitmodules, down through the ones that have a repository), and the folders the walk
 * found that are neither a gitlink of the repository holding them nor a linked worktree of a
 * repository already in the tree. A walked folder is judged once the repository holding it has been
 * read, so the folders go by depth.
 */
export async function discoverTree(ctx: TreeContext): Promise<RepoTree> {
  const checkedAt = ctx.now();
  const t = treeTools(ctx);
  const nodes = new Map<string, RepoNode>();
  /** Folders whose work tree can hold more: the session's (''), submodules with a repository, nested repositories; their git dirs. */
  const repos = new Map<string, string>([['', ctx.gitDir]]);
  const commons = new Set<string>([await t.key(ctx.commonDir)]);
  const inside = await insideSession(ctx, t);
  let unreadable = false;

  const expand = async (container: string): Promise<void> => {
    const dir = t.abs(container);
    let links: Map<string, GitlinkEntry>;
    // An index that cannot be listed leaves the tree partial (FR-GIT-023 AC-2), not quietly without submodules.
    try { links = parseGitlinks(await ctx.git(dir, ['ls-files', '--stage', '-z'], { maxBuffer: INDEX_LIST_MAX })); } catch { unreadable = true; return; }
    if (!links.size) return;
    const names = await submoduleNames(ctx, t, dir);
    await Promise.all([...links.keys()].map(async (p) => {
      const rel = container ? `${container}/${p}` : p;
      const name = names.get(p) ?? null;
      const dot = await t.dotGit(rel);
      const condition: NodeCondition = name === null ? 'unmapped'
        : !dot ? 'uninitialized'
          : (await isIncomplete(ctx, t, rel, dot, repos.get(container) ?? ctx.gitDir, name)) ? 'incomplete' : 'ready';
      nodes.set(rel, { path: rel, kind: 'submodule', parent: container, name, condition, ...(dot && !(await inside(dot.gitDir)) ? { readOnly: true as const } : {}) });
      if (!dot) return;
      commons.add(await t.key(dot.commonDir));
      if (condition === 'incomplete') return;
      repos.set(rel, dot.gitDir);
      await expand(rel);
    }));
  };
  await expand('');

  const walkOptions = { limits: ctx.limits, now: ctx.now, isKnown: (rel: string) => nodes.has(rel) };
  const walked = ctx.target.kind === 'wsl'
    ? await walkWsl(ctx.target, ctx.root, walkOptions).catch((): WalkResult => ({ found: [], reached: [] }))
    : await walkFolders(await ctx.host(ctx.root), walkOptions);

  const containerOf = (rel: string) => {
    for (let p = parentOf(rel); ; p = parentOf(p)) if (p === '' || repos.has(p)) return p;
  };
  const byDepth = new Map<number, string[]>();
  for (const rel of walked.found) {
    const depth = rel.split('/').length;
    byDepth.set(depth, [...(byDepth.get(depth) ?? []), rel]);
  }
  let unread: string[] = [];
  for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
    await Promise.all(unread.map(expand));
    unread = [];
    const group = (byDepth.get(depth) ?? []).filter((rel) => !nodes.has(rel));
    const dots = await Promise.all(group.map((rel) => t.dotGit(rel)));
    for (let i = 0; i < group.length; i += 1) {
      const rel = group[i];
      const dot = dots[i];
      if (!dot) continue;
      const common = await t.key(dot.commonDir);
      // A linked worktree of a repository already in the tree is that repository.
      if (dot.linked && commons.has(common)) continue;
      commons.add(common);
      nodes.set(rel, { path: rel, kind: 'nested', parent: containerOf(rel), condition: 'ready', ...(!(await inside(dot.gitDir)) ? { readOnly: true as const } : {}) });
      repos.set(rel, dot.gitDir);
      unread.push(rel);
    }
  }
  await Promise.all(unread.map(expand));
  return { root: ctx.root, nodes: [...nodes.values()].sort((a, b) => byName(a.path, b.path)), limits: unreadable ? [...walked.reached, 'gitlinks'] : walked.reached, checkedAt };
}

/** FR-GIT-024 AC-1: a submodule of a repository: a gitlink its index records that its .gitmodules names. */
export interface SubmoduleEntry {
  /** From the session repository's top folder. */
  path: string;
  name: string;
  /** The commit stage 0 records; null when the gitlink is in conflict. */
  recorded: string | null;
}

/** FR-GIT-024 AC-1: the submodules of the repository at rel, in path order; only: the one at that path in it. */
export async function listSubmodules(ctx: TreeContext, rel: string, only?: string): Promise<SubmoduleEntry[]> {
  const t = treeTools(ctx);
  const dir = t.abs(rel);
  const links = parseGitlinks(await ctx.git(dir, ['--literal-pathspecs', 'ls-files', '--stage', '-z', ...(only === undefined ? [] : ['--', only])], { maxBuffer: INDEX_LIST_MAX }));
  if (!links.size) return [];
  const names = await submoduleNames(ctx, t, dir);
  const list: SubmoduleEntry[] = [];
  for (const [p, link] of links) {
    const name = names.get(p);
    if (name !== undefined && (only === undefined || p === only)) list.push({ path: rel ? `${rel}/${p}` : p, name, recorded: link.sha });
  }
  return list.sort((a, b) => byName(a.path, b.path));
}

/** FR-GIT-024: a submodule's folder as it is now, before the job runs anything there. */
export interface SubmoduleFolder {
  dir: string;
  /** uninitialized: no .git leading to a git directory (git there would read the parent); incomplete: AC-9. */
  condition: 'uninitialized' | 'incomplete' | 'ready';
  /** Its git directory; not initialized: where git clones it, <parent git dir>/modules/<name> (AC-9). */
  gitDir: string;
  /** REL-GIT-001 AC-1: the write lock key of the repository it is, or will be. */
  key: string;
  /** SEC-GIT-002 AC-1: a folder on the way to it is a link or a junction, or not a folder: never written. */
  linked: boolean;
  /** FR-GIT-023 AC-1: its git directory is outside the session repository. */
  readOnly: boolean;
}

/** FR-GIT-024 AC-3, AC-9, REL-GIT-001 AC-1: a submodule's folder looked at now; git runs only in one with a repository of its own. */
export async function submoduleFolder(ctx: TreeContext, rel: string, parentGitDir: string, name: string): Promise<SubmoduleFolder> {
  const t = treeTools(ctx);
  const parts = rel.split('/');
  let linked = false;
  for (let i = 1; i <= parts.length && !linked; i += 1) {
    // A folder not there yet is made by git; one lstat refuses (a Linux link over \\wsl.localhost, EISDIR) is taken as a link.
    const st = await fs.lstat(await ctx.host(t.abs(parts.slice(0, i).join('/')))).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : err));
    if (!st) break;
    linked = st instanceof Error || !st.isDirectory() || st.isSymbolicLink();
  }
  const dot = linked ? null : await t.dotGit(rel);
  const condition = !dot ? 'uninitialized' : (await isIncomplete(ctx, t, rel, dot, parentGitDir, name)) ? 'incomplete' : 'ready';
  const gitDir = dot?.gitDir ?? t.join(parentGitDir, 'modules', name);
  const inside = await insideSession(ctx, t);
  return { dir: t.abs(rel), condition, gitDir, key: await t.key(dot?.commonDir ?? gitDir), linked, readOnly: !(await inside(gitDir)) };
}

/**
 * FR-GIT-020 AC-4, AC-5, SEC-GIT-002 AC-1: a node the screen picked, looked at now without git:
 * every folder from the session repository down to it is a folder (not a link or a junction), and
 * it still has a .git leading to a git directory. Null when not: gone, no longer initialized, a link.
 * readOnly: its git directory is outside the session repository (FR-GIT-023 AC-1). incomplete: a
 * submodule cloned but not checked out (FR-GIT-024 AC-9), which cannot be picked (FR-GIT-019 AC-5);
 * git runs only in a folder that holds nothing but .git and no index.
 */
export async function checkNode(ctx: TreeContext, rel: string, node?: Pick<RepoNode, 'kind' | 'parent' | 'name'>): Promise<{ dir: string; readOnly: boolean; incomplete: boolean } | null> {
  const t = treeTools(ctx);
  const parts = rel.split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    // Over \\wsl.localhost, lstat of a Linux link fails (EISDIR, measured): refused like a link.
    const st = await fs.lstat(await ctx.host(t.abs(parts.slice(0, i).join('/')))).catch(() => null);
    if (!st || !st.isDirectory() || st.isSymbolicLink()) return null;
  }
  const dot = await t.dotGit(rel);
  if (!dot) return null;
  const parentGitDir = node?.kind === 'submodule' ? (node.parent ? (await t.dotGit(node.parent))?.gitDir : ctx.gitDir) : undefined;
  const incomplete = !!(parentGitDir && node?.name) && (await isIncomplete(ctx, t, rel, dot, parentGitDir, node.name));
  return { dir: t.abs(rel), readOnly: !(await (await insideSession(ctx, t))(dot.gitDir)), incomplete };
}

/**
 * FR-GIT-019 AC-3, AC-4, FR-GIT-023 AC-4: every node's state, each read in one turn of slot (one
 * server-wide place): the commits each parent records for its submodules, then each node's own status.
 */
export async function readNodeStates(ctx: TreeContext, tree: RepoTree, slot: <T>(fn: () => Promise<T>) => Promise<T>): Promise<RepoNodeState[]> {
  const t = treeTools(ctx);
  const children = new Map<string, string[]>();
  for (const n of tree.nodes) {
    if (n.kind !== 'submodule') continue;
    const rel = n.parent ? n.path.slice(n.parent.length + 1) : n.path;
    children.set(n.parent, [...(children.get(n.parent) ?? []), rel]);
  }
  const recorded = new Map<string, GitlinkEntry>();
  const parentGitDirs = new Map<string, string | null>();
  await Promise.all([...children].map(([parent, rels]) => slot(async () => {
    const gitDir = parent ? (await t.dotGit(parent))?.gitDir ?? null : ctx.gitDir;
    parentGitDirs.set(parent, gitDir);
    // A parent without a repository now: git in its folder would read the one above.
    if (gitDir === null) return;
    const spec = rels.join('').length < 16_000 ? ['--', ...rels] : [];
    const out = await ctx.git(t.abs(parent), ['--literal-pathspecs', 'ls-files', '--stage', '-z', ...spec], { maxBuffer: INDEX_LIST_MAX }).catch(() => '');
    for (const [p, link] of parseGitlinks(out)) recorded.set(parent ? `${parent}/${p}` : p, link);
  })));
  return Promise.all(tree.nodes.map((node) => slot(() => nodeState(ctx, t, node, recorded.get(node.path), parentGitDirs.get(node.parent) ?? null))));
}

async function nodeState(ctx: TreeContext, t: TreeTools, node: RepoNode, link: GitlinkEntry | undefined, parentGitDir: string | null): Promise<RepoNodeState> {
  const submodule = node.kind === 'submodule';
  const state: RepoNodeState = {
    path: node.path, condition: 'ready', branch: null, detached: false, head: null,
    ...(submodule ? { recorded: link?.sha ?? null, differs: false } : {}),
    changes: false, untracked: false, conflicted: !!link?.conflicted,
  };
  const dot = await t.dotGit(node.path);
  if (!submodule) state.condition = dot ? 'ready' : 'gone';
  else if (node.name == null) state.condition = 'unmapped';
  else if (!dot || !parentGitDir) state.condition = 'uninitialized';
  else if (await isIncomplete(ctx, t, node.path, dot, parentGitDir, node.name)) state.condition = 'incomplete';
  // FR-GIT-019 AC-3: no git in a folder without a repository of its own.
  if (!dot || state.condition === 'uninitialized' || state.condition === 'incomplete') return state;
  try {
    const st = parseStatusV2(await ctx.git(t.abs(node.path), ['status', '--porcelain=v2', '--branch', '-z', '-unormal', '--ignore-submodules=none']));
    state.branch = st.branch.head;
    state.detached = st.branch.detached;
    state.head = st.branch.oid;
    state.changes = st.counts.staged + st.counts.unstaged > 0;
    state.untracked = st.counts.untracked > 0;
    state.conflicted = state.conflicted || st.counts.conflicted > 0;
    if (submodule) state.differs = !!(link?.sha && state.head && state.head !== link.sha);
  } catch (err) {
    state.error = err instanceof GitError ? err.code : 'GIT_FAILED';
  }
  return state;
}
