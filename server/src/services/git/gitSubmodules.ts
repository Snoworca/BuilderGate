/**
 * Submodule init and update (FR-GIT-024): what the confirmation shows, and the job that brings each
 * submodule to the commit its parent records. GitService runs it on the write base: every git of a
 * submodule is a network write, under that submodule's time limit and on Windows in a Job Object
 * (REL-GIT-001 AC-4), and asks for no credentials (SEC-GIT-002 AC-7).
 *
 * - One git process per step of one submodule, so a failure stays with its submodule (AC-4). One not
 *   initialized is cloned and checked out by `submodule update --init --checkout -- <path>` in its
 *   parent. An initialized one is switched to the recorded commit (detached), which refuses to
 *   overwrite ignored files or to swap a folder for a file, as submodule update would not (git 2.45,
 *   measured); a recorded commit it lacks is fetched first from its remote, then by its sha.
 * - git's --recursive is not used. After a submodule succeeds, the job goes down to its own
 *   submodules, checking each right before it runs (AC-3) and taking its lock without waiting
 *   (REL-GIT-001 AC-1); one that would need a confirmation, or that another write holds, is skipped.
 * - A submodule cloned but not checked out (AC-9) is filled by a checkout -f with its git directory
 *   named, only while its folder holds nothing but .git: the one forced command (SEC-GIT-002 AC-2).
 * - The result is the state read again, not git's exit code (AC-8, REL-GIT-001 AC-5).
 * - The user's settings stay as they are (AC-5): a submodule from a local path needs the user's own
 *   protocol.file.allow, as in a terminal. Credentials in URLs never leave the job (redacted).
 *
 * @req FR-GIT-024 AC-2
 * @req FR-GIT-024 AC-3
 * @req FR-GIT-024 AC-4
 * @req FR-GIT-024 AC-5
 * @req FR-GIT-024 AC-6
 * @req FR-GIT-024 AC-7
 * @req FR-GIT-024 AC-8
 * @req FR-GIT-024 AC-9
 * @req SEC-GIT-002 AC-1
 * @req SEC-GIT-002 AC-2
 * @req REL-GIT-001 AC-1
 * @req REL-GIT-001 AC-2
 * @req REL-GIT-001 AC-4
 * @req REL-GIT-001 AC-5
 */

import { createHash } from 'node:crypto';
import { gitMessage, overwriteList, STATUS_ARGS, UNTRACKED_ARGS, workTreeState, type AgentSession } from './gitBranches.js';
import { remoteFailureCode } from './gitRemoteBranches.js';
import { listSubmodules, submoduleFolder, treeTools, type SubmoduleEntry, type SubmoduleFolder, type TreeContext, type TreeTools } from './gitRepoTree.js';
import { GitError, type GitErrorCode } from './gitRunner.js';
import type { ExecResult, WriteGitResult, WriteRunOptions } from './gitWriteJobs.js';

/** REL-GIT-001 AC-4: the time limit of one submodule's init or update. */
export const SUBMODULE_TIMEOUT_MS = 10 * 60_000;

/** FR-GIT-024 AC-2, AC-3: a submodule the job is to bring to its recorded commit, as checked now. */
export interface SubmoduleTarget {
  /** From the session repository's top folder. */
  path: string;
  name: string;
  /** The commit the parent's index records; null when the gitlink is in conflict. */
  recorded: string | null;
  condition: SubmoduleFolder['condition'];
  /** Initialized: HEAD, and the branch it is on (left where it is, AC-3). */
  head?: string | null;
  branch?: string | null;
  /** AC-3: HEAD is a commit no ref has, lost when HEAD moves: the screen confirms. */
  unreachable?: true;
  /** AC-3: why it is left out. */
  skip?: GitErrorCode;
}

export interface SubmoduleCheck {
  /** The repository whose submodules these are: '' for the session repository. */
  repo: string;
  targets: SubmoduleTarget[];
  /** AC-2: sessions in this work tree or a target's that run a coding agent (FR-GIT-017 AC-8). */
  agents: AgentSession[];
  /** REL-GIT-001 AC-2: what the screen confirmed; the job runs only on the same check. */
  token: string;
}

/** recursive: AC-2's "submodules of submodules too". */
export interface SubmoduleRequest { all: boolean; recursive: boolean; token: string }

export interface SubmoduleResult {
  path: string;
  name: string;
  outcome: 'success' | 'skipped' | 'failed';
  reason?: GitErrorCode;
  /** git's message, credentials removed. */
  message?: string;
  /** WOULD_OVERWRITE: the files git would not overwrite. */
  files?: string[];
  recorded: string | null;
  /** HEAD read again after the run. */
  head?: string | null;
  /** AC-3: the branch HEAD was on; it stays where it was. */
  branch?: string;
  /** AC-9: cloned but not checked out: the screen offers to fetch it again. */
  incomplete?: true;
  /** AC-8: its own submodules not at the commit it records. */
  differing?: string[];
}

/** How the check reaches the tree: its files and git in its folders, and the server's own reads. */
export interface SubmoduleReads {
  tree: TreeContext;
  /** The operation in progress in a repository (merge, rebase, ...), from its git directory. */
  operation(dir: string, gitDir: string): Promise<string | null>;
  /** FR-GIT-017 AC-8: sessions running a coding agent whose repository is top, or inside one of the folders. */
  agents(top: string, folders: readonly string[]): Promise<AgentSession[]>;
}

/** What the job does besides: writes in a folder of the tree, the reads of its checks, its status. */
export interface SubmoduleJob extends SubmoduleReads {
  git(dir: string, args: readonly string[], opts: WriteRunOptions): Promise<WriteGitResult>;
  read(dir: string, args: readonly string[]): Promise<ExecResult>;
  step(name: string): void;
  progress(done: number, total: number, current: string): void;
  keep(fields: Record<string, unknown>): void;
  note(fields: Record<string, string | number | null>): void;
  tryLock(key: string): boolean;
  readonly signal: AbortSignal;
  now(): number;
}

/** `git config --null` output (--list, --get-regexp): a submodule's name to its value of variable. */
export function parseSubmoduleSetting(out: string, variable: string): Map<string, string> {
  const values = new Map<string, string>();
  const suffix = '.' + variable;
  for (const rec of out.split('\0')) {
    const nl = rec.indexOf('\n');
    const key = nl < 0 ? rec : rec.slice(0, nl);
    if (key.startsWith('submodule.') && key.endsWith(suffix) && key.length > 10 + suffix.length) values.set(key.slice(10, -suffix.length), nl < 0 ? '' : rec.slice(nl + 1));
  }
  return values;
}

const MISSING = /did not contain|not our ref|unadvertised object|couldn't find remote ref/i;

/** AC-4, AC-6, AC-8: why a submodule failed, from git's message. */
export function submoduleFailure(stderr: string): { reason: GitErrorCode; files?: string[] } {
  if (MISSING.test(stderr)) return { reason: 'SUBMODULE_COMMIT_MISSING' };
  const files = overwriteList(stderr);
  if (files.length) return { reason: 'WOULD_OVERWRITE', files };
  return { reason: remoteFailureCode(stderr) };
}

/** skip: nothing was run in the work tree (AC-3). */
interface Failure { reason: GitErrorCode; message?: string; files?: string[]; skip?: true }
const failureOf = (res: WriteGitResult): Failure => ({ ...submoduleFailure(res.stderr), ...(gitMessage(res.stderr) ? { message: gitMessage(res.stderr) } : {}) });

const UPDATE_KEYS = ['--null', '--get-regexp', '^submodule\\..*\\.update$'];

/**
 * AC-3: whether a submodule of the repository at rel has update none: the repository's settings
 * first (.git/config, as git reads them), then .gitmodules (the work tree's, else the index's, else HEAD's).
 */
async function updateNone(tree: TreeContext, t: TreeTools, rel: string): Promise<(name: string) => boolean> {
  const dir = t.abs(rel);
  // Exit 1: none set.
  const own = parseSubmoduleSetting(await tree.git(dir, ['config', ...UPDATE_KEYS]).catch(() => ''), 'update');
  let modules = new Map<string, string>();
  const sources = (await t.exists(t.join(dir, '.gitmodules'))) ? [['-f', '.gitmodules']] : [['--blob', ':.gitmodules'], ['--blob', 'HEAD:.gitmodules']];
  for (const source of sources) {
    const out = await tree.git(dir, ['config', ...source, '--null', '--list']).catch(() => null);
    if (out !== null) { modules = parseSubmoduleSetting(out, 'update'); break; }
  }
  return (name) => (own.get(name) ?? modules.get(name)) === 'none';
}

/** AC-3: a submodule checked right before it runs. No git runs in a folder without a repository of its own. */
async function checkTarget(r: SubmoduleReads, e: SubmoduleEntry, folder: SubmoduleFolder, none: (name: string) => boolean): Promise<SubmoduleTarget> {
  const target: SubmoduleTarget = { path: e.path, name: e.name, recorded: e.recorded, condition: folder.condition };
  if (folder.linked) return { ...target, skip: 'REPO_NODE_NOT_FOUND' };
  if (folder.readOnly) return { ...target, skip: 'REPO_READ_ONLY' };
  if (none(e.name)) return { ...target, skip: 'SUBMODULE_UPDATE_NONE' };
  if (e.recorded === null) return { ...target, skip: 'CONFLICTED_FILES' };
  // SEC-GIT-002 AC-2: git checks out over what is in the folder when its git directory is left (a deinit; git 2.45, measured). Looked at without git.
  if (folder.condition === 'uninitialized') return (await treeTools(r.tree).empty(e.path)) ? target : { ...target, skip: 'WOULD_OVERWRITE' };
  if (folder.condition !== 'ready') return target;
  const git = (args: readonly string[]) => r.tree.git(folder.dir, args);
  // AC-8: its own submodules are not its changes; they are checked when the job goes down to them.
  const [statusZ, untrackedZ, operation] = await Promise.all([git([...STATUS_ARGS, '--ignore-submodules=all']), git(UNTRACKED_ARGS), r.operation(folder.dir, folder.gitDir)]);
  const state = workTreeState(statusZ, untrackedZ);
  const ready: SubmoduleTarget = { ...target, head: state.head.sha, branch: state.head.ref ? state.head.ref.replace(/^refs\/heads\//, '') : null };
  if (operation) return { ...ready, skip: 'OPERATION_IN_PROGRESS' };
  if (state.changes.total) return { ...ready, skip: 'SUBMODULE_CHANGES' };
  // rev-list prints the commit only when no branch, remote-tracking ref or tag has it (FR-GIT-017 AC-7).
  const sha = state.head.sha;
  if (!state.head.ref && sha && sha !== e.recorded && (await git(['rev-list', '-n', '1', sha, '--not', '--branches', '--remotes', '--tags', '--'])).trim()) return { ...ready, unreachable: true };
  return ready;
}

function submoduleToken(c: Omit<SubmoduleCheck, 'token'>): string {
  const state = [
    c.repo, c.targets.map((x) => [x.path, x.name, x.recorded, x.condition, x.head ?? null, x.branch ?? null, !!x.unreachable, x.skip ?? null]),
    c.agents.map((a) => a.sessionId).sort(),
  ];
  return createHash('sha1').update(JSON.stringify(state)).digest('hex').slice(0, 20);
}

/** The parent's git directory and its submodules: all, or only the one at that path in it. */
async function parentOf(tree: TreeContext, t: TreeTools, parent: string, only: string | null): Promise<{ parentGitDir: string; entries: SubmoduleEntry[] }> {
  const parentGitDir = parent ? (await t.dotGit(parent))?.gitDir : tree.gitDir;
  if (!parentGitDir) throw new GitError('REPO_NODE_NOT_FOUND');
  const entries = await listSubmodules(tree, parent, only ?? undefined);
  if (only !== null && !entries.length) throw new GitError('REPO_NODE_NOT_FOUND');
  return { parentGitDir, entries };
}

interface Snapshot { check: SubmoduleCheck; parentGitDir: string; entries: SubmoduleEntry[]; none: (name: string) => boolean }

async function snapshot(r: SubmoduleReads, parent: string, only: string | null): Promise<Snapshot> {
  const t = treeTools(r.tree);
  const { parentGitDir, entries } = await parentOf(r.tree, t, parent, only);
  const none = await updateNone(r.tree, t, parent);
  const targets = await Promise.all(entries.map(async (e) => checkTarget(r, e, await submoduleFolder(r.tree, e.path, parentGitDir, e.name), none)));
  const agents = await r.agents(t.abs(parent), entries.map((e) => t.abs(e.path)));
  const check = { repo: parent, targets, agents };
  return { check: { ...check, token: submoduleToken(check) }, parentGitDir, entries, none };
}

/** AC-2, AC-3: what the confirmation shows, for the submodules of the repository at parent (only: the one at that path in it). */
export async function submoduleSnapshot(r: SubmoduleReads, parent: string, only: string | null): Promise<SubmoduleCheck> {
  return (await snapshot(r, parent, only)).check;
}

/** REL-GIT-001 AC-1: the keys a job takes when it starts: those of the submodules it starts with. */
export async function submoduleKeys(tree: TreeContext, parent: string, only: string | null): Promise<string[]> {
  const t = treeTools(tree);
  const { parentGitDir, entries } = await parentOf(tree, t, parent, only);
  return Promise.all(entries.map(async (e) => (await submoduleFolder(tree, e.path, parentGitDir, e.name)).key));
}

/** SEC-GIT-002 AC-1: a remote `git remote` lists: the current branch's, else origin, else the only one. */
async function remoteOf(job: SubmoduleJob, dir: string): Promise<string | null> {
  const list = (await job.read(dir, ['remote'])).stdout.replace(/\r/g, '').split('\n').filter((n) => n && !n.startsWith('-'));
  const branch = (await job.read(dir, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim();
  const own = branch ? (await job.read(dir, ['config', '--get', `branch.${branch}.remote`])).stdout.trim() : '';
  if (own && list.includes(own)) return own;
  if (list.includes('origin')) return 'origin';
  return list.length === 1 ? list[0] : null;
}

type Net = (dir: string, args: readonly string[], opts?: WriteRunOptions) => Promise<WriteGitResult>;

/** AC-4: the recorded commit, fetched from the remote and then by its sha when the submodule lacks it; null once it is there. */
async function fetchMissing(job: SubmoduleJob, dir: string, sha: string, net: Net): Promise<Failure | null> {
  const has = async () => (await job.read(dir, ['rev-parse', '-q', '--verify', sha + '^{commit}'])).code === 0;
  if (await has()) return null;
  const remote = await remoteOf(job, dir);
  if (!remote) return { reason: 'SUBMODULE_COMMIT_MISSING' };
  job.step('fetch');
  const first = await net(dir, ['fetch', '--no-recurse-submodules', remote]);
  if (await has()) return null;
  // The remote could not be read: its own reason; a failed sign-in is not tried again (AC-6).
  if (first.code !== 0) return failureOf(first);
  const second = await net(dir, ['fetch', '--no-recurse-submodules', remote, sha]);
  if (await has()) return null;
  const why = submoduleFailure(second.stderr).reason;
  return { reason: why === 'REMOTE_AUTH_FAILED' ? why : 'SUBMODULE_COMMIT_MISSING', ...(gitMessage(second.stderr) ? { message: gitMessage(second.stderr) } : {}) };
}

/** Where a submodule is: its parent repository, the parent's git directory and its update settings. */
interface Place { parent: string; parentGitDir: string; none: (name: string) => boolean }

/** AC-4, AC-9: one submodule brought to its recorded commit; the failure git reported, or null. */
async function bring(job: SubmoduleJob, t: TreeTools, at: Place, e: SubmoduleEntry, folder: SubmoduleFolder, target: SubmoduleTarget, deadline: number): Promise<Failure | null> {
  const recorded = e.recorded as string;
  const net: Net = (dir, args, opts = {}) => {
    const left = deadline - job.now();
    if (left <= 0) return Promise.reject(new GitError('GIT_TIMEOUT'));
    return job.git(dir, args, { network: true, timeoutMs: left, ...opts });
  };
  if (target.condition === 'uninitialized') {
    job.step('init');
    // Cloned where git puts it: lock files a stop leaves are looked for there too. Not set up yet: the global ssh setting.
    const res = await net(t.abs(at.parent), ['--literal-pathspecs', 'submodule', 'update', '--init', '--checkout', '--', at.parent ? e.path.slice(at.parent.length + 1) : e.path], { ssh: 'global', lockDirs: [folder.gitDir] });
    return res.code === 0 ? null : failureOf(res);
  }
  const missing = await fetchMissing(job, folder.dir, recorded, net);
  if (missing) return missing;
  if (target.condition === 'incomplete') {
    // SEC-GIT-002 AC-2: forced only into a folder that holds nothing but .git, looked at again right before.
    if ((await submoduleFolder(job.tree, e.path, at.parentGitDir, e.name)).condition !== 'incomplete') return { reason: 'SUBMODULE_CHANGES', skip: true };
    job.step('checkout');
    const res = await net(folder.dir, [`--git-dir=${folder.gitDir}`, `--work-tree=${folder.dir}`, 'checkout', '-f', '--no-recurse-submodules', recorded]);
    return res.code === 0 ? null : failureOf(res);
  }
  if (target.head === recorded) return null;
  job.step('switch');
  const res = await net(folder.dir, ['switch', '--detach', '--no-overwrite-ignore', '--no-recurse-submodules', '--end-of-options', recorded]);
  return res.code === 0 ? null : failureOf(res);
}

/** AC-8, REL-GIT-001 AC-5: the result from the state read again: filled, at the recorded commit, clean (its own submodules not looked at). */
async function judge(job: SubmoduleJob, at: Place, e: SubmoduleEntry, failure: Failure | null, branch: string | undefined): Promise<SubmoduleResult> {
  job.step('verify');
  const base = { path: e.path, name: e.name, recorded: e.recorded };
  const failed = (reason: GitErrorCode, extra: Partial<SubmoduleResult> = {}): SubmoduleResult => ({ ...base, outcome: 'failed', ...failure, reason: failure?.reason ?? reason, ...extra });
  const folder = await submoduleFolder(job.tree, e.path, at.parentGitDir, e.name);
  if (folder.condition !== 'ready') return failed('SUBMODULE_NOT_UPDATED', folder.condition === 'incomplete' ? { incomplete: true } : {});
  const [statusZ, untrackedZ] = await Promise.all([job.tree.git(folder.dir, [...STATUS_ARGS, '--ignore-submodules=all']), job.tree.git(folder.dir, UNTRACKED_ARGS)]);
  const state = workTreeState(statusZ, untrackedZ);
  const head = state.head.sha;
  if (head === e.recorded && !state.changes.total) return { ...base, outcome: 'success', head, ...(branch ? { branch } : {}) };
  return failed(head === e.recorded ? 'SUBMODULE_CHANGES' : 'SUBMODULE_NOT_UPDATED', { head });
}

/** Errors that end the job, not one submodule: git cannot run, or is too old to write. */
const FATAL = new Set<GitErrorCode>(['GIT_TOO_OLD', 'GIT_UNAVAILABLE']);

/** AC-3, AC-4: a submodule checked right before it runs, then brought to its commit and judged. seen: what the screen confirmed for it. */
async function updateOne(job: SubmoduleJob, t: TreeTools, at: Place, e: SubmoduleEntry, folder: SubmoduleFolder, seen: SubmoduleTarget | undefined, limitMs: number): Promise<SubmoduleResult> {
  const base = { path: e.path, name: e.name, recorded: e.recorded };
  let failure: Failure | null;
  let branch: string | undefined;
  try {
    const target = await checkTarget(job, e, folder, at.none);
    if (target.skip) return { ...base, outcome: 'skipped', reason: target.skip };
    // AC-3: HEAD leaves a commit no ref has only as the screen confirmed it; below, that would need its own confirmation (AC-4).
    if (target.unreachable && !(seen?.unreachable && seen.head === target.head)) return { ...base, outcome: 'skipped', reason: 'SUBMODULE_UNREACHABLE' };
    if (target.branch && target.head !== e.recorded) branch = target.branch;
    failure = await bring(job, t, at, e, folder, target, job.now() + limitMs);
    if (failure?.skip) return { ...base, outcome: 'skipped', reason: failure.reason };
  } catch (err) {
    if (job.signal.aborted || !(err instanceof GitError) || FATAL.has(err.code)) throw err;
    failure = { reason: err.code, ...(err.detail ? { message: err.detail } : {}) };
  }
  try {
    return await judge(job, at, e, failure, branch);
  } catch (err) {
    if (job.signal.aborted || !(err instanceof GitError) || FATAL.has(err.code)) throw err;
    return { ...base, outcome: 'failed', ...failure, reason: failure?.reason ?? err.code };
  }
}

/** AC-8: the submodules of the one at rel that are not at the commit it records. */
async function differing(job: SubmoduleJob, t: TreeTools, rel: string): Promise<string[]> {
  const out = await job.tree.git(t.abs(rel), [...STATUS_ARGS, '--ignore-submodules=dirty']).catch(() => '');
  return workTreeState(out, '').submoduleCommits.map((p) => `${rel}/${p}`);
}

/**
 * FR-GIT-024 AC-3 ~ AC-9: the job. The check the screen confirmed is made again first (STALE when it
 * differs); then each submodule, one at a time, and with recursive, its own submodules after it.
 */
export async function submoduleJob(job: SubmoduleJob, parent: string, only: string | null, req: SubmoduleRequest, limitMs: number): Promise<{ submodules: SubmoduleResult[] }> {
  job.step('check');
  const first = await snapshot(job, parent, only);
  if (first.check.token !== req.token) throw new GitError('STALE');
  const t = treeTools(job.tree);
  const confirmed = new Map(first.check.targets.map((x) => [x.path, x]));
  const results: SubmoduleResult[] = [];
  let done = 0;
  let total = first.entries.length;
  const visit = async (e: SubmoduleEntry, at: Place, top: boolean): Promise<void> => {
    job.signal.throwIfAborted();
    job.progress(done, total, e.path);
    job.step('check');
    const folder = await submoduleFolder(job.tree, e.path, at.parentGitDir, e.name);
    // REL-GIT-001 AC-1: a repository found on the way down is taken without waiting, or skipped.
    const result = job.tryLock(folder.key)
      ? await updateOne(job, t, at, e, folder, top ? confirmed.get(e.path) : undefined, limitMs)
      : { path: e.path, name: e.name, outcome: 'skipped' as const, reason: 'REPO_BUSY' as const, recorded: e.recorded };
    results.push(result);
    done += 1;
    job.keep({ submodules: results });
    job.progress(done, total, e.path);
    if (result.outcome !== 'success') return;
    if (req.recursive) {
      const children = await listSubmodules(job.tree, e.path);
      total += children.length;
      const below: Place = { parent: e.path, parentGitDir: folder.gitDir, none: await updateNone(job.tree, t, e.path) };
      for (const c of children) await visit(c, below, false);
    }
    const off = await differing(job, t, e.path);
    if (off.length) result.differing = off;
  };
  const top: Place = { parent, parentGitDir: first.parentGitDir, none: first.none };
  for (const e of first.entries) await visit(e, top, true);
  const count = (o: SubmoduleResult['outcome']) => results.filter((r) => r.outcome === o).length;
  job.note({ submodules: results.length, succeeded: count('success'), skipped: count('skipped'), failed: count('failed') });
  return { submodules: results };
}
