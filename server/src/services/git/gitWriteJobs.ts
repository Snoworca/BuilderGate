/**
 * Git writes: the repository write lock, the checks before a write and the jobs writes run in.
 *
 * - Lock: the key is the repository's git common directory, so a worktree and its main folder
 *   share one. Links, short names and the WSL distro are resolved, so all Windows paths to a
 *   repository give one key and all its paths in one WSL distro give one key (a Windows path and
 *   its WSL /mnt path give two). GitService owns the only GitWriteJobs, so there is one lock table for
 *   the whole server. A job takes all its keys at once or is refused; nothing waits for a lock.
 *   A job that has ended takes no key and runs no git.
 * - Every write first checks that its folder is the top of a repository: in the folder of an
 *   uninitialized submodule git would write to the parent repository instead.
 * - The reads that belong to a write (the checks, the refs before and after it) start git directly,
 *   like the write itself: not through the read runner's cap, the WSL read helper or the worker. They
 *   run no program the repository names, so they see what the check for the screen saw (SEC-GIT-003);
 *   the write runs the repository's hooks and filters, as the user's own git does.
 * - A job answers its id at once; its status is read by that id, only from the session that
 *   started it. A git that was ended (stop, time limit) has the lock files it left reported and
 *   kept, and the state is read again before the lock is freed.
 *
 * @req REL-GIT-001 AC-1
 * @req REL-GIT-001 AC-2
 * @req REL-GIT-001 AC-3
 * @req REL-GIT-001 AC-4
 * @req REL-GIT-001 AC-5
 * @req REL-GIT-001 AC-6
 * @req REL-GIT-001 AC-7
 * @req SEC-GIT-002 AC-1
 * @req SEC-GIT-002 AC-6
 * @req SEC-GIT-002 AC-7
 * @req SEC-GIT-003 AC-1
 * @req FR-GIT-017 AC-4
 * @req FR-GIT-024 AC-6
 * @req FR-GIT-024 AC-7
 */

import { execFile as nodeExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { guardedArgs } from './gitRepoGuard.js';
import { buildGitCommand, classifyGitError, GitError, withoutRenames, type GitErrorCode, type GitTarget } from './gitRunner.js';
import { effectiveSshCommand, noPromptSshCommand, redactCredentials, terminalLikeEnv } from './gitWriteEnv.js';
import { findLockFiles, lockedPath, startWriteProcess, type WriteProcess, type WriteProcessDeps, type WriteProcessResult } from './gitWriteProcess.js';

/** REL-GIT-001 AC-1: the lock key of a repository, from its absolute git common directory. */
export function writeLockKey(target: GitTarget, commonDir: string, platform: NodeJS.Platform = process.platform): string {
  if (target.kind === 'wsl') return 'wsl:' + (target.distro ?? '') + ':' + path.posix.resolve('/', commonDir);
  if (platform === 'win32') return path.win32.resolve(commonDir).replace(/\\/g, '/').toLowerCase();
  return path.posix.resolve(commonDir);
}

/** REL-GIT-001 AC-1: keys held by running writes. */
export class RepoWriteLocks {
  private readonly held = new Set<string>();

  /** Every key (in sorted order) or none: null when one is held. The result frees them. */
  acquire(keys: readonly string[]): (() => void) | null {
    const sorted = [...new Set(keys)].sort();
    if (sorted.some((k) => this.held.has(k))) return null;
    for (const k of sorted) this.held.add(k);
    let freed = false;
    return () => {
      if (freed) return;
      freed = true;
      for (const k of sorted) this.held.delete(k);
    };
  }
}

/** Absolute paths: host paths for a native target, Linux paths for WSL. */
export interface RepoDirs {
  toplevel: string;
  gitDir: string;
  /** Links resolved. */
  commonDir: string;
  /** REL-GIT-001 AC-1: the repository's write lock key, the same from every path to it. */
  key: string;
  /** WSL: the distro it was read in, named even when the session runs the default one (the keys of the repositories below it, FR-GIT-024). */
  distro?: string;
}
export interface RefState { head: { ref: string | null; sha: string | null }; refs: Record<string, string | null> }
export interface ExecResult { code: number | null; stdout: string; stderr: string }
/** Resolves for any exit code; rejects only when the program could not run or ran too long. */
/** maxBuffer: an output that may pass the usual 32 MiB (FR-GIT-019 AC-1: a big repository's index). */
export type ExecRead = (file: string, args: readonly string[], options: { cwd?: string; env: Record<string, string | undefined>; maxBuffer?: number }) => Promise<ExecResult>;
export interface WriteStartOptions { network?: boolean; timeoutMs?: number; sshCommand: string }

export interface GitWriter {
  repo(target: GitTarget): Promise<RepoDirs>;
  /** SEC-GIT-002 AC-1: GIT_TOO_OLD below git 2.24; read once per target (native, or a WSL distro). */
  checkVersion(target: GitTarget): Promise<void>;
  /** A read that belongs to a write (REL-GIT-001 AC-6): git started directly, any exit code resolved. */
  read(target: GitTarget, args: readonly string[], opts?: { maxBuffer?: number }): Promise<ExecResult>;
  /** SEC-GIT-002 AC-1: NOT_TOPLEVEL unless the target folder is the top of its repository. */
  checkTopLevel(target: GitTarget): Promise<RepoDirs>;
  /** SEC-GIT-002 AC-1: INVALID_INPUT ('remote') unless git remote lists the name. */
  checkRemote(target: GitTarget, name: string): Promise<void>;
  /** REL-GIT-001 AC-5: HEAD and the given full ref names as they are now (null: absent). */
  readRefs(target: GitTarget, refs?: readonly string[]): Promise<RefState>;
  /** REL-GIT-001 AC-2: STALE when HEAD or a ref differs from what the screen saw. */
  assertUnchanged(target: GitTarget, expected: { head?: string | null; refs?: Record<string, string | null> }): Promise<RefState>;
  /** SEC-GIT-002 AC-7: the ssh command git would use there ('global': a repository not made yet). */
  sshCommand(target: GitTarget, scope: 'repo' | 'global'): Promise<string>;
  start(target: GitTarget, args: readonly string[], opts: WriteStartOptions): WriteProcess;
}

const READ_TIMEOUT_MS = 60_000;

// As much output as a read for the screen takes (gitRunner): what the screen checked, a job reads again.
const defaultExec: ExecRead = (file, args, options) => new Promise((resolve, reject) => {
  nodeExecFile(file, [...args], { cwd: options.cwd, env: options.env, timeout: READ_TIMEOUT_MS, maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
    if (!err) { resolve({ code: 0, stdout, stderr }); return; }
    if (typeof err.code === 'number') { resolve({ code: err.code, stdout, stderr }); return; }
    reject(classifyGitError(Object.assign(err, { stderr })));
  });
});

// Run inside WSL: what git there would use. Variables are told apart from config by a letter.
// The scope goes as a word: wsl.exe refuses an empty argument (exit -1, measured).
const SSH_PROBE = [
  '[ "${GIT_SSH_COMMAND+x}" ] && printf \'c%s\\0\' "$GIT_SSH_COMMAND"',
  '[ "${GIT_SSH+x}" ] && printf \'s%s\\0\' "$GIT_SSH"',
  'if [ "$2" = global ]; then v=$(git config --global --includes --get core.sshCommand); else v=$(git -C "$1" config --get core.sshCommand); fi && printf \'g%s\\0\' "$v"',
  'exit 0',
].join('\n');

// Run inside WSL: the folders with links resolved, and the distro's own name, which a session
// started as the default distro does not carry. From the top folder: git before 2.13 reports
// --git-common-dir relative to it. No --no-optional-locks or --absolute-git-dir (git 2.15, 2.13).
const REPO_PROBE = [
  'export LC_ALL=C',
  'cd "$1" && t=$(git rev-parse --show-toplevel) || exit $?',
  '[ -n "$t" ] || exit 0',
  'cd "$t" && g=$(cd "$(git rev-parse --git-dir)" && pwd -P) && c=$(cd "$(git rev-parse --git-common-dir)" && pwd -P) || exit $?',
  'printf \'%s\\n%s\\n%s\\n%s\\n\' "$t" "$g" "$c" "$WSL_DISTRO_NAME"',
].join('\n');

const isAbsolute = (p: string) => p.startsWith('/') || /^[A-Za-z]:/.test(p);

/** SEC-GIT-002 AC-1: switch came in git 2.23, --end-of-options in 2.24. */
export const MIN_WRITE_GIT_VERSION: readonly [number, number] = [2, 24];

export function parseGitVersion(out: string): [number, number] | null {
  const m = /git version (\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export function createGitWriter(deps: { platform?: NodeJS.Platform; exec?: ExecRead; process?: WriteProcessDeps } = {}): GitWriter {
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExec;
  const hostPaths = platform === 'win32' ? path.win32 : path.posix;
  const git = (target: GitTarget, args: readonly string[], opts: { maxBuffer?: number } = {}) => {
    const cmd = buildGitCommand(target, args);
    return exec(cmd.file, cmd.args, { cwd: cmd.cwd, env: cmd.env, ...(opts.maxBuffer ? { maxBuffer: opts.maxBuffer } : {}) });
  };
  const failed = (r: ExecResult) => classifyGitError({ stderr: r.stderr, message: 'git exited with ' + r.code });
  const read: GitWriter['read'] = async (target, args, opts) => {
    const ask = async (at: GitTarget, asked: readonly string[], maxBuffer?: number) => {
      const r = await git(at, asked, { maxBuffer });
      // As the read runner's: a failure carries git's message.
      if (r.code !== 0) throw Object.assign(new Error('git exited with ' + r.code), { stderr: r.stderr });
      return r.stdout;
    };
    const guarded = await guardedArgs(target, args, ask).catch((err) => { throw classifyGitError(err); });
    const r = await git(target, guarded, opts);
    const again = withoutRenames(guarded, r.stderr);
    return r.code !== 0 && again ? git(target, again, opts) : r;
  };
  const versions = new Map<string, Promise<[number, number] | null>>();
  // rev-parse reports these relative to the folder it ran in when it can.
  const resolveIn = (cwd: string, p: string) => (isAbsolute(p) ? p : hostPaths.resolve(cwd, p));

  const repo = async (target: GitTarget): Promise<RepoDirs> => {
    if (target.kind === 'wsl') {
      const r = await exec('wsl.exe', [...(target.distro ? ['-d', target.distro] : []), '-e', 'sh', '-c', REPO_PROBE, 'sh', target.cwd], { env: process.env });
      if (r.code !== 0) throw failed(r);
      const [toplevel = '', gitDir = '', commonDir = '', distro = ''] = r.stdout.split('\n');
      if (!toplevel) throw new GitError('NOT_TOPLEVEL');
      const named = distro || target.distro;
      return { toplevel, gitDir, commonDir, key: writeLockKey({ ...target, distro: named }, commonDir, platform), ...(named ? { distro: named } : {}) };
    }
    const r = await git(target, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
    if (r.code !== 0) throw failed(r);
    const [toplevel = '', gitDir = '', commonDir = ''] = r.stdout.replace(/\r/g, '').split('\n');
    if (!toplevel) throw new GitError('NOT_TOPLEVEL');
    // fs/promises realpath resolves like fs.realpath.native: junctions, links and short names.
    const common = resolveIn(target.cwd, commonDir);
    const real = await fs.realpath(common).catch(() => common);
    return { toplevel, gitDir: resolveIn(target.cwd, gitDir), commonDir: real, key: writeLockKey(target, real, platform) };
  };

  const readRefs = async (target: GitTarget, refs: readonly string[] = []): Promise<RefState> => {
    const [sym, head, list] = await Promise.all([
      git(target, ['symbolic-ref', '-q', 'HEAD']),
      git(target, ['rev-parse', '-q', '--verify', 'HEAD']),
      refs.length ? git(target, ['for-each-ref', '--format=%(refname)%00%(objectname)', ...refs]) : null,
    ]);
    // Exit 1: detached HEAD, or no commit yet.
    for (const r of [sym, head]) if (r.code !== 0 && r.code !== 1) throw failed(r);
    if (list && list.code !== 0) throw failed(list);
    // A pattern also matches the refs below it (refs/heads/x matches refs/heads/x/y): exact names only.
    const found = new Map<string, string>();
    for (const line of (list?.stdout ?? '').replace(/\r/g, '').split('\n')) {
      const [name, sha] = line.split('\0');
      if (name && sha) found.set(name, sha);
    }
    return {
      head: { ref: sym.code === 0 ? sym.stdout.trim() || null : null, sha: head.code === 0 ? head.stdout.trim() || null : null },
      refs: Object.fromEntries(refs.map((ref) => [ref, found.get(ref) ?? null])),
    };
  };

  return {
    repo,
    async checkVersion(target) {
      const key = target.kind === 'wsl' ? 'wsl:' + (target.distro ?? '') : 'native';
      let version = versions.get(key);
      if (!version) {
        version = git(target, ['--version']).then((r) => (r.code === 0 ? parseGitVersion(r.stdout) : null));
        versions.set(key, version);
        // Only a version that was read is kept.
        version.then((v) => { if (!v) versions.delete(key); }, () => versions.delete(key));
      }
      const v = await version;
      const [major, minor] = MIN_WRITE_GIT_VERSION;
      if (!v || v[0] < major || (v[0] === major && v[1] < minor)) throw new GitError('GIT_TOO_OLD', v ? v.join('.') : '');
    },
    read,
    async checkTopLevel(target) {
      const dirs = await repo(target);
      // fs/promises realpath resolves like fs.realpath.native: junctions and the case on disk.
      const real = (p: string) => (target.kind === 'native' ? fs.realpath(p).catch(() => p) : Promise.resolve(p));
      const [top, dir] = await Promise.all([real(dirs.toplevel), real(target.cwd)]);
      if (writeLockKey(target, top, platform) !== writeLockKey(target, dir, platform)) throw new GitError('NOT_TOPLEVEL');
      return dirs;
    },
    async checkRemote(target, name) {
      const r = await git(target, ['remote']);
      if (r.code !== 0) throw failed(r);
      if (!name || !r.stdout.replace(/\r/g, '').split('\n').includes(name)) throw new GitError('INVALID_INPUT', 'remote');
    },
    readRefs,
    async assertUnchanged(target, expected) {
      const state = await readRefs(target, Object.keys(expected.refs ?? {}));
      if (expected.head !== undefined && expected.head !== state.head.sha) throw new GitError('STALE');
      for (const [ref, sha] of Object.entries(expected.refs ?? {})) {
        if (state.refs[ref] !== sha) throw new GitError('STALE');
      }
      return state;
    },
    async sshCommand(target, scope) {
      if (target.kind === 'wsl') {
        const r = await exec('wsl.exe', [...(target.distro ? ['-d', target.distro] : []), '-e', 'sh', '-c', SSH_PROBE, 'sh', target.cwd, scope], { env: process.env });
        if (r.code !== 0) throw failed(r);
        const values = new Map<string, string>();
        for (const part of r.stdout.split('\0')) if (part) values.set(part[0], part.slice(1));
        return noPromptSshCommand(effectiveSshCommand({ envCommand: values.get('c'), configCommand: values.get('g'), envSsh: values.get('s') }));
      }
      const env = process.env;
      let configCommand: string | undefined;
      if (env.GIT_SSH_COMMAND === undefined) {
        const r = await git(target, ['config', ...(scope === 'global' ? ['--global', '--includes'] : []), '--get', 'core.sshCommand']);
        if (r.code === 0) configCommand = r.stdout.replace(/\r?\n$/, '');
        else if (r.code !== 1) throw failed(r); // 1: not set
      }
      return noPromptSshCommand(effectiveSshCommand({ envCommand: env.GIT_SSH_COMMAND, configCommand, envSsh: env.GIT_SSH }));
    },
    start(target, args, opts) {
      return startWriteProcess(
        { target, args: [...args], env: terminalLikeEnv(), sshCommand: opts.sshCommand, network: opts.network, timeoutMs: opts.timeoutMs },
        { platform, ...deps.process },
      );
    },
  };
}

/** REL-GIT-001 AC-7: a finished job is kept this long, and at most this many. */
export const JOB_KEEP_MS = 10 * 60_000;
export const MAX_KEPT_JOBS = 100;

export type WriteJobState = 'running' | 'succeeded' | 'failed' | 'aborted';
export interface WriteJobStatus {
  id: string;
  kind: string;
  state: WriteJobState;
  step: string | null;
  /** Submodule jobs: how many are done out of how many, and the submodule being fetched (FR-GIT-024 AC-7). */
  done?: number;
  total?: number;
  current?: string;
  startedAt: number;
  endedAt?: number;
  abortable: boolean;
  /** A local write: the screen warns that the work tree may be left half changed, and confirms. */
  confirmAbort: boolean;
  result?: unknown;
  error?: { code: GitErrorCode; detail?: string; data?: Record<string, unknown> };
  /** Lock files an ended git left behind; reported, never removed. */
  lockFiles?: string[];
  /** The Job Object still had processes after the wait. */
  allEnded?: false;
  /** HEAD and the job's refs, read again after git was ended. */
  after?: RefState;
  /** What the job made that stays however it ends: the stash before a switch (FR-GIT-017 AC-4). */
  kept?: Record<string, unknown>;
}

/** lockDirs: git directories besides the folder's own where an ended git can leave lock files (a submodule cloned from its parent). */
export interface WriteRunOptions { network?: boolean; timeoutMs?: number; ssh?: 'repo' | 'global'; lockDirs?: readonly string[] }
export interface WriteGitResult { code: number | null; stdout: string; stderr: string }

export interface WriteContext {
  /** The top folder of the repository the job was started for. */
  readonly target: GitTarget;
  step(name: string): void;
  progress(done: number, total: number, current?: string): void;
  /** Fields of the job's last log line (SEC-GIT-002 AC-6): branch, before, after, remote. */
  note(fields: Record<string, string | number | null>): void;
  /** Fields of the status that stay whatever the end (FR-GIT-017 AC-4: a stash made before a failure or a stop). */
  keep(fields: Record<string, unknown>): void;
  /** Aborted by a stop (REL-GIT-001 AC-4): a step that starts its own process ends it. */
  readonly signal: AbortSignal;
  /**
   * One write. Rejects when git was ended (stop or time limit) or failed on another process's lock
   * (GIT_LOCKED); any other result, failures included, is the caller's to judge (REL-GIT-001 AC-5).
   */
  git(dir: GitTarget, args: readonly string[], opts?: WriteRunOptions): Promise<WriteGitResult>;
  /** A read for the job's checks and results: not a write, not logged, any exit code resolved. */
  read(dir: GitTarget, args: readonly string[]): Promise<ExecResult>;
  readRefs(dir: GitTarget, refs?: readonly string[]): Promise<RefState>;
  assertUnchanged(dir: GitTarget, expected: { head?: string | null; refs?: Record<string, string | null> }): Promise<RefState>;
  checkRemote(dir: GitTarget, name: string): Promise<void>;
  /** REL-GIT-001 AC-1: a repository found on the way down; false (skip it) when another write holds it. */
  tryLock(key: string): boolean;
}

export interface WriteJobSpec<T> {
  sessionId: string;
  kind: string;
  target: GitTarget;
  keys: readonly string[];
  confirmAbort: boolean;
  /** Read again, with HEAD, after git was ended. */
  refs?: readonly string[];
  run(ctx: WriteContext): Promise<T>;
}

export interface GitWriteJobsDeps {
  writer: GitWriter;
  now?: () => number;
  log?: (line: string) => void;
  /** REL-GIT-001 AC-8: the keys of every repository the job held, when it ends. */
  onFinished?: (keys: string[]) => void;
  /** Where the server opens a target's git directory (WSL paths go through \\wsl.localhost). */
  hostPath?: (target: GitTarget, p: string) => Promise<string>;
}

class WriteAborted extends Error {}

interface Job {
  sessionId: string;
  status: WriteJobStatus;
  keys: string[];
  abortRequested: boolean;
  killed: boolean;
  proc: WriteProcess | null;
  notes: Record<string, string | number | null>;
  stop: AbortController;
}

const repoName = (t: GitTarget) => (t.kind === 'wsl' ? 'wsl:' + (t.distro ?? '') + ':' + t.cwd : t.cwd);

export class GitWriteJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly locks = new RepoWriteLocks();
  private readonly writer: GitWriter;
  private readonly now: () => number;
  private readonly writeLog: (line: string) => void;
  private readonly hostPath: (target: GitTarget, p: string) => Promise<string>;

  constructor(private readonly deps: GitWriteJobsDeps) {
    this.writer = deps.writer;
    this.now = deps.now ?? Date.now;
    this.writeLog = deps.log ?? ((line) => console.log(line));
    this.hostPath = deps.hostPath ?? (async (_t, p) => p);
  }

  /** REPO_BUSY when another write holds one of the keys. */
  start<T>(spec: WriteJobSpec<T>): { jobId: string } {
    this.sweep();
    const release = this.locks.acquire(spec.keys);
    if (!release) throw new GitError('REPO_BUSY');
    const id = randomUUID();
    const job: Job = {
      sessionId: spec.sessionId,
      status: { id, kind: spec.kind, state: 'running', step: null, startedAt: this.now(), abortable: true, confirmAbort: spec.confirmAbort },
      keys: [...new Set(spec.keys)],
      abortRequested: false,
      killed: false,
      proc: null,
      notes: {},
      stop: new AbortController(),
    };
    this.jobs.set(id, job);
    void this.execute(job, spec, [release]);
    return { jobId: id };
  }

  get(sessionId: string, jobId: string): WriteJobStatus {
    this.sweep();
    return { ...this.find(sessionId, jobId).status };
  }

  /** A local write is stopped only with the screen's confirmation (INVALID_INPUT 'confirm'). */
  abort(sessionId: string, jobId: string, confirm: boolean): WriteJobStatus {
    const job = this.find(sessionId, jobId);
    if (job.status.state === 'running' && !job.abortRequested) {
      if (job.status.confirmAbort && !confirm) throw new GitError('INVALID_INPUT', 'confirm');
      job.abortRequested = true;
      job.status.abortable = false;
      job.proc?.abort();
      job.stop.abort();
    }
    return { ...job.status };
  }

  private find(sessionId: string, jobId: string): Job {
    const job = this.jobs.get(jobId);
    if (!job || job.sessionId !== sessionId) throw new GitError('JOB_NOT_FOUND');
    return job;
  }

  private sweep(): void {
    const now = this.now();
    const finished = [...this.jobs.values()].filter((j) => j.status.state !== 'running');
    let over = finished.length - MAX_KEPT_JOBS;
    for (const j of finished) {
      if (over > 0) { this.jobs.delete(j.status.id); over -= 1; continue; }
      if (now - (j.status.endedAt ?? now) >= JOB_KEEP_MS) this.jobs.delete(j.status.id);
    }
  }

  private line(fields: Record<string, unknown>): void {
    this.writeLog('[git-write] ' + redactCredentials(JSON.stringify(fields)));
  }

  private async execute<T>(job: Job, spec: WriteJobSpec<T>, releases: Array<() => void>): Promise<void> {
    const status = job.status;
    const ctx: WriteContext = {
      target: spec.target,
      step: (name) => { status.step = name; },
      progress: (done, total, current) => { Object.assign(status, { done, total, current }); },
      note: (fields) => { Object.assign(job.notes, fields); },
      keep: (fields) => { status.kept = { ...status.kept, ...fields }; },
      signal: job.stop.signal,
      git: (dir, args, opts = {}) => this.runGit(job, dir, args, opts),
      read: (dir, args) => this.writer.read(dir, args),
      readRefs: (dir, refs) => this.writer.readRefs(dir, refs),
      assertUnchanged: (dir, expected) => this.writer.assertUnchanged(dir, expected),
      checkRemote: (dir, name) => this.writer.checkRemote(dir, name),
      tryLock: (key) => {
        // Nothing would free a key taken after the end.
        if (status.state !== 'running') return false;
        if (job.keys.includes(key)) return true;
        const release = this.locks.acquire([key]);
        if (!release) return false;
        releases.push(release);
        job.keys.push(key);
        return true;
      },
    };
    let state: WriteJobState;
    let result: unknown;
    let error: WriteJobStatus['error'];
    try {
      result = await spec.run(ctx);
      // A stop that ended git is a stop, even when the job went on to finish.
      state = job.abortRequested && job.killed ? 'aborted' : 'succeeded';
    } catch (err) {
      if (job.abortRequested) {
        state = 'aborted';
      } else {
        state = 'failed';
        const e = err instanceof GitError ? err : new GitError('GIT_FAILED', err instanceof Error ? err.message : String(err));
        error = { code: e.code, ...(e.detail ? { detail: redactCredentials(e.detail) } : {}), ...(e.data ? { data: e.data } : {}) };
      }
    }
    // git was ended half way, or the steps after a stop did not run.
    if (job.killed || state === 'aborted') {
      try { status.after = await this.writer.readRefs(spec.target, spec.refs ?? []); } catch { /* reported without it */ }
    }
    try { this.deps.onFinished?.([...job.keys]); } catch (err) { console.warn('[git-write] invalidation failed:', err); }
    Object.assign(status, { state, endedAt: this.now(), abortable: false });
    if (state === 'succeeded' && result !== undefined) status.result = result;
    if (error) status.error = error;
    for (const release of releases) release();
    this.line({ job: status.id, kind: status.kind, repo: repoName(spec.target), state, ...(error ? { error: error.code } : {}), ...job.notes });
    this.sweep();
  }

  private async runGit(job: Job, dir: GitTarget, args: readonly string[], opts: WriteRunOptions): Promise<WriteGitResult> {
    if (job.abortRequested || job.status.state !== 'running') throw new WriteAborted();
    await this.writer.checkVersion(dir);
    const dirs = await this.writer.checkTopLevel(dir);
    const sshCommand = await this.writer.sshCommand(dir, opts.ssh ?? 'repo');
    if (job.abortRequested) throw new WriteAborted();
    const proc = this.writer.start(dir, args, { network: opts.network, timeoutMs: opts.timeoutMs, sshCommand });
    job.proc = proc;
    let res: WriteProcessResult;
    try {
      res = await proc.done;
    } finally {
      job.proc = null;
    }
    this.line({ job: job.status.id, kind: job.status.kind, repo: repoName(dir), args: [...args], result: res.aborted ? 'aborted' : res.timedOut ? 'timeout' : 'exit ' + res.code });
    if (res.aborted || res.timedOut) {
      job.killed = true;
      if (!res.allEnded) job.status.allEnded = false;
      // The stop or the time limit is what the job reports; a folder that cannot be read only loses the lock list.
      const found = await Promise.all([dirs.gitDir, dirs.commonDir, ...(opts.lockDirs ?? [])].map((d) => this.hostPath(dir, d))).then(findLockFiles, () => []);
      if (found.length) job.status.lockFiles = [...new Set([...(job.status.lockFiles ?? []), ...found])];
      throw res.aborted ? new WriteAborted() : new GitError('GIT_TIMEOUT');
    }
    if (res.code !== 0) {
      const lock = lockedPath(res.stderr, [dirs.gitDir, dirs.commonDir, ...(opts.lockDirs ?? [])]);
      if (lock) throw new GitError('GIT_LOCKED', lock);
    }
    return { code: res.code, stdout: res.stdout, stderr: redactCredentials(res.stderr) };
  }
}
