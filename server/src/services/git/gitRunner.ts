/**
 * Runs git for a terminal session.
 *
 * - No shell: execFile with an argument list the server builds.
 * - Fixed options: no optional locks (an agent may hold the index), no fsmonitor,
 *   no external diff, raw paths, no colour, and nothing a repository can name to run: no hook,
 *   signature program, askpass program or ext:: transport, no bare repository found by its files.
 *   What cannot be turned off without its name (a filter) is looked up first (gitRepoGuard).
 * - No fetch of what a partial clone lacks, from an address the repository names, unless the user
 *   opened what the read shows.
 * - A session launched with wsl.exe runs git inside WSL, in the session's own
 *   (default) distro; a Windows shell standing in a \\wsl.localhost share runs that
 *   distro's git. The shell type cannot tell: on Windows the "wsl" and "bash"
 *   settings both launch wsl.exe with shellType "bash".
 * - At most 4 git processes on the server and 2 per repository, what the guard asks first
 *   included; identical requests in flight share one process.
 *
 * @req FR-GIT-001
 * @req PERF-GIT-001
 * @req SEC-GIT-001
 * @req SEC-GIT-003 AC-1
 * @req SEC-GIT-003 AC-2
 * @req SEC-GIT-003 AC-3
 * @req REL-GIT-001 AC-8
 */

import path from 'node:path';
import { GIT_QUICK_TIMEOUT_MS_DEFAULT, GIT_TIMEOUT_MS_DEFAULT } from '../../schemas/config.schema.js';
import { guardedArgs } from './gitRepoGuard.js';
import { createWorkerRunGitFile, type WorkerRunGitFile } from './gitWorkerRunner.js';
import { gitProgram } from './gitProgram.js';
import { terminalLikeEnv } from './gitWriteEnv.js';
import { createWslGitHelper, type WslGitHelper } from './gitWslHelper.js';

export type GitErrorCode =
  | 'GIT_UNAVAILABLE' | 'GIT_UNSAFE_REPO' | 'NOT_A_REPO' | 'GIT_TIMEOUT' | 'GIT_FAILED'
  | 'SESSION_NOT_FOUND' | 'NO_COMMITS' | 'SHALLOW_HISTORY' | 'COMMIT_NOT_FOUND'
  | 'PATH_OUTSIDE_REPO' | 'BASE_NOT_FOUND' | 'DIFF_TOO_LARGE' | 'INVALID_INPUT'
  // REL-GIT-001, SEC-GIT-002: writes.
  | 'REPO_BUSY' | 'GIT_LOCKED' | 'JOB_NOT_FOUND' | 'STALE' | 'NOT_TOPLEVEL' | 'GIT_TOO_OLD'
  // FR-GIT-016 ~ FR-GIT-018: branch create, switch, delete.
  | 'BRANCH_NAME_INVALID' | 'BRANCH_EXISTS' | 'BRANCH_NAME_CONFLICT' | 'BRANCH_NOT_FOUND' | 'BRANCH_CHECKED_OUT'
  | 'BRANCH_IS_CURRENT' | 'OPERATION_IN_PROGRESS' | 'CONFLICTED_FILES' | 'WOULD_OVERWRITE' | 'STASH_SUBMODULES' | 'STASH_FAILED'
  // FR-GIT-022: remote branch delete and restore.
  | 'REMOTE_DEFAULT_BRANCH' | 'REMOTE_DEFAULT_UNKNOWN' | 'REMOTE_AUTH_FAILED' | 'REMOTE_PERMISSION_DENIED' | 'REMOTE_REJECTED'
  | 'REMOTE_CHANGED' | 'REMOTE_GONE' | 'REMOTE_BRANCH_ALIAS' | 'REMOTE_PARTIAL'
  // FR-GIT-020 AC-4, AC-5: a node of the repository tree; FR-GIT-023 AC-1: one the Git window only reads;
  // FR-GIT-019 AC-5: a submodule cloned but not checked out (FR-GIT-024 AC-9).
  | 'REPO_NODE_NOT_FOUND' | 'REPO_READ_ONLY' | 'REPO_NODE_INCOMPLETE'
  // FR-GIT-024 AC-3, AC-4, AC-8: why a submodule was skipped or not brought to its recorded commit.
  | 'SUBMODULE_CHANGES' | 'SUBMODULE_UPDATE_NONE' | 'SUBMODULE_UNREACHABLE' | 'SUBMODULE_COMMIT_MISSING' | 'SUBMODULE_NOT_UPDATED';

export class GitError extends Error {
  /** data: what a write job reports with the code (file lists, a stash, a worktree path). */
  constructor(readonly code: GitErrorCode, readonly detail = '', readonly data?: Record<string, unknown>) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'GitError';
  }
}

export type GitTarget =
  | { kind: 'native'; cwd: string }
  | { kind: 'wsl'; cwd: string; distro?: string };

export const COMMON_GIT_OPTIONS: readonly string[] = [
  '--no-pager',
  '--no-optional-locks',
  '-c', 'core.quotepath=off',
  '-c', 'color.ui=never',
  '-c', 'core.fsmonitor=false',
  '-c', 'diff.external=',
  // "diff" starts a git diff inside a submodule, without --no-ext-diff and --no-textconv.
  '-c', 'diff.submodule=short',
  '-c', 'safe.bareRepository=explicit',
  '-c', 'log.showSignature=false',
  // A partial clone fetches the objects a read lacks.
  '-c', 'core.askPass=',
  '-c', 'protocol.ext.allow=never',
  // Such a fetch ends with maintenance, which runs gc.recentObjectsHook.
  '-c', 'gc.auto=0',
  '-c', 'maintenance.auto=false',
];

/**
 * A read runs post-index-change when it refreshes the index. A file in place of the folder has no hooks, and
 * Git LFS, which installs its own there, cannot make it one; Windows would take /dev/null for a folder to make.
 */
const noHooks = (kind: GitTarget['kind']) => ['-c', 'core.hooksPath=' + (kind === 'native' && process.platform === 'win32' ? process.execPath : '/dev/null')];

const GIT_ENV = { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } as const;
/** The protocol list, which goes before protocol.* of the configuration, stops a git older than GIT_NO_LAZY_FETCH (2.44). */
const NO_FETCH_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' } as const;

export interface GitCommand {
  file: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
}

/** fetch: it may fetch what a partial clone lacks. */
export function buildGitCommand(target: GitTarget, args: readonly string[], fetch = false): GitCommand {
  const fixed = { ...GIT_ENV, ...(fetch ? {} : NO_FETCH_ENV) };
  // The user's filters run from here.
  const env = { ...terminalLikeEnv(), ...fixed };
  if (target.kind === 'native') {
    return { file: gitProgram(), args: [...COMMON_GIT_OPTIONS, ...noHooks(target.kind), ...args], cwd: target.cwd, env };
  }
  // WSLENV carries these variables into the Linux side.
  const wslenv = [process.env.WSLENV, ...Object.keys(fixed)].filter(Boolean).join(':');
  return {
    file: 'wsl.exe',
    args: [...(target.distro ? ['-d', target.distro] : []), '-e', 'git', '-C', target.cwd, ...COMMON_GIT_OPTIONS, ...noHooks(target.kind), ...args],
    env: { ...env, WSLENV: wslenv },
  };
}

/**
 * A status that failed because a partial clone lacks an object, without what needs it: only the search
 * for renames reads file contents. null: another command or another failure.
 */
export function withoutRenames(args: readonly string[], stderr: unknown): string[] | null {
  if (!args.includes('status') || !/could not fetch \w+ from promisor remote/.test(String(stderr ?? ''))) return null;
  return ['-c', 'status.renames=false', ...args.filter((a) => a !== '-M')];
}

const WSL_DRIVE = /^\/mnt\/([a-zA-Z])(\/.*)?$/;
const WSL_SHARE = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(\\.*)?$/i;

export function resolveGitTarget(input: { platform: NodeJS.Platform; launchCommand: string | null; cwd: string }): GitTarget {
  const { platform, launchCommand, cwd } = input;
  if (platform === 'win32') {
    const share = WSL_SHARE.exec(cwd);
    if (share) {
      const rest = (share[2] ?? '').replace(/\\/g, '/');
      return { kind: 'wsl', cwd: rest || '/', distro: share[1] };
    }
    const launcher = launchCommand ? path.win32.basename(launchCommand).toLowerCase() : '';
    if (launcher === 'wsl.exe' && cwd.startsWith('/')) {
      // A Windows drive seen from WSL: Windows git reads it natively, Linux git goes through the
      // drive mount and re-reads every file (35 s for one status of a large repository).
      const drive = WSL_DRIVE.exec(cwd);
      if (drive) return { kind: 'native', cwd: `${drive[1].toUpperCase()}:\\${(drive[2] ?? '').replace(/^\//, '').replace(/\//g, '\\')}` };
      return { kind: 'wsl', cwd };
    }
  }
  return { kind: 'native', cwd };
}

export interface SessionGitSource {
  getLastCwd(sessionId: string): string | null;
  getSessionLaunchCommand(sessionId: string): string | null;
}

export function gitTargetForSession(sessions: SessionGitSource, sessionId: string, platform: NodeJS.Platform = process.platform): GitTarget | null {
  const cwd = sessions.getLastCwd(sessionId);
  if (!cwd) return null;
  return resolveGitTarget({ platform, launchCommand: sessions.getSessionLaunchCommand(sessionId), cwd });
}

export function classifyGitError(err: unknown): GitError {
  if (err instanceof GitError) return err;
  const e = err as { code?: unknown; killed?: boolean; signal?: unknown; stderr?: unknown; message?: string };
  const stderr = typeof e.stderr === 'string' ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString('utf8') : '';
  if (e.code === 'ENOENT' || /execvpe\(git\) failed|git: (?:command )?not found/i.test(stderr)) return new GitError('GIT_UNAVAILABLE');
  if (e.killed || e.code === 'ETIMEDOUT') return new GitError('GIT_TIMEOUT');
  if (/dubious ownership/i.test(stderr)) return new GitError('GIT_UNSAFE_REPO');
  if (/not a git repository|cannot use bare repository/i.test(stderr)) return new GitError('NOT_A_REPO');
  const first = stderr.split(/\r?\n/).find((l) => l.trim()) ?? e.message ?? '';
  return new GitError('GIT_FAILED', first.trim());
}

export interface RunGitFileOptions {
  cwd?: string;
  env: Record<string, string | undefined>;
  timeout: number;
  maxBuffer: number;
  windowsHide: true;
  encoding: 'utf8' | 'buffer';
}
export type RunGitFile = (file: string, args: readonly string[], options: RunGitFileOptions) => Promise<{ stdout: string | Buffer }>;

// PERF-GIT-001 AC-8: one worker for the whole server starts every git process, so process
// creation never blocks the event loop. It falls back to this thread if a worker cannot start.
let sharedWorkerRun: WorkerRunGitFile | null = null;
export const defaultRunGitFile: RunGitFile = (file, args, options) => {
  sharedWorkerRun ??= createWorkerRunGitFile();
  return sharedWorkerRun(file, args, options);
};
const defaultRun = defaultRunGitFile;

export interface RunGitOptions {
  /** Repository identity for the per-repository cap (the repository root, or the cwd before it is known). */
  repoKey: string;
  /** status/summary: 5 s. Everything else: 10 s. */
  quick?: boolean;
  /** Share one process with an identical request already in flight. */
  join?: boolean;
  /** REL-GIT-001 AC-8: requests of different epochs never share one (a write ended between them). */
  epoch?: number;
  raw?: boolean;
  maxBuffer?: number;
  /** The user opened what this shows (a commit, a file): what a partial clone lacks may be fetched. */
  fetch?: boolean;
  /** Filled with the run time after a slot was free (not the wait); left alone for a joined request. */
  timing?: { ms: number };
}

export interface GitRunnerOptions {
  run?: RunGitFile;
  maxGlobal?: number;
  maxPerRepo?: number;
  /** The resident WSL helper (PERF-GIT-001 AC-9); null to always start one wsl.exe per command. */
  wslHelper?: WslGitHelper | null;
  /** PERF-GIT-001 AC-11: read for every command, so a settings save applies to the next one. */
  timeouts?: () => GitTimeouts;
}

export interface GitTimeouts {
  quickMs: number;
  ms: number;
}

const DEFAULT_TIMEOUTS: GitTimeouts = { quickMs: GIT_QUICK_TIMEOUT_MS_DEFAULT, ms: GIT_TIMEOUT_MS_DEFAULT };

let sharedWslHelper: WslGitHelper | null = null;
function defaultWslHelper(): WslGitHelper | null {
  if (process.platform !== 'win32') return null;
  sharedWslHelper ??= createWslGitHelper();
  return sharedWslHelper;
}

export type RunGit = {
  (target: GitTarget, args: readonly string[], options: RunGitOptions & { raw: true }): Promise<Buffer>;
  (target: GitTarget, args: readonly string[], options: RunGitOptions): Promise<string>;
};

export function createGitRunner(options: GitRunnerOptions = {}): RunGit {
  const run = options.run ?? defaultRun;
  const wslHelper = options.wslHelper === undefined ? defaultWslHelper() : options.wslHelper;
  const maxGlobal = options.maxGlobal ?? 4;
  const maxPerRepo = options.maxPerRepo ?? 2;
  const timeouts = options.timeouts ?? (() => DEFAULT_TIMEOUTS);
  let active = 0;
  const perRepo = new Map<string, number>();
  const waiting: Array<{ repoKey: string; start: () => void }> = [];
  const inFlight = new Map<string, Promise<string | Buffer>>();

  const canStart = (repoKey: string) => active < maxGlobal && (perRepo.get(repoKey) ?? 0) < maxPerRepo;
  const pump = () => {
    for (let i = 0; i < waiting.length;) {
      if (canStart(waiting[i].repoKey)) waiting.splice(i, 1)[0].start();
      else i += 1;
    }
  };
  const take = (repoKey: string) => { active += 1; perRepo.set(repoKey, (perRepo.get(repoKey) ?? 0) + 1); };
  const acquire = (repoKey: string) => new Promise<void>((resolve) => {
    const start = () => { take(repoKey); resolve(); };
    if (canStart(repoKey)) start(); else waiting.push({ repoKey, start });
  });
  const release = (repoKey: string) => {
    active -= 1;
    const n = (perRepo.get(repoKey) ?? 1) - 1;
    if (n > 0) perRepo.set(repoKey, n); else perRepo.delete(repoKey);
    pump();
  };

  /**
   * The slot of one request, where its processes run one after another. One that would have to wait for
   * them runs beside them when another slot is free at that moment; as no slot is waited for while one
   * is held, requests cannot block each other.
   * @req PERF-GIT-001 AC-4
   */
  const openSlot = async (repoKey: string) => {
    await acquire(repoKey);
    let last: Promise<unknown> = Promise.resolve();
    let queued = 0;
    let closed = false;
    return {
      async run<T>(fn: () => Promise<T>): Promise<T> {
        // The request has failed; what still asks for it is answered to nobody.
        if (closed) throw new Error('the git request has ended');
        if (queued > 0 && canStart(repoKey)) {
          take(repoKey);
          try { return await fn(); } finally { release(repoKey); }
        }
        queued += 1;
        const mine = last.then(fn);
        last = mine.then(() => {}, () => {});
        try { return await mine; } finally { queued -= 1; }
      },
      /** After a failure a process may still run here: the slot is free when it ends. */
      close() { closed = true; void last.then(() => release(repoKey)); },
    };
  };

  const start = async (target: GitTarget, args: readonly string[], limits: { timeout: number; maxBuffer?: number; raw?: boolean; fetch?: boolean }): Promise<string | Buffer> => {
    const { timeout, maxBuffer = 32 * 1024 * 1024 } = limits;
    const encoding = limits.raw ? 'buffer' : 'utf8';
    if (target.kind === 'wsl' && wslHelper?.available(target.distro)) {
      try {
        const { stdout } = await wslHelper.run(target.distro, ['-C', target.cwd, ...COMMON_GIT_OPTIONS, ...noHooks(target.kind), ...args], { timeout, maxBuffer, encoding, fetch: limits.fetch });
        return stdout;
      } catch (err) {
        // A helper that could not start: this and later commands use one wsl.exe each.
        if (wslHelper.available(target.distro)) throw err;
      }
    }
    const cmd = buildGitCommand(target, args, limits.fetch);
    const { stdout } = await run(cmd.file, cmd.args, { cwd: cmd.cwd, env: cmd.env, timeout, maxBuffer, windowsHide: true, encoding });
    return stdout;
  };

  const execute = async (target: GitTarget, args: readonly string[], opts: RunGitOptions): Promise<string | Buffer> => {
    const slot = await openSlot(opts.repoKey);
    let started = Date.now();
    const limits = timeouts();
    const timeout = opts.quick ? limits.quickMs : limits.ms;
    try {
      const guarded = await guardedArgs(target, args, async (at, guardArgs, maxBuffer) => String(await slot.run(() => start(at, guardArgs, { timeout, maxBuffer }))), opts.fetch);
      const runOptions = { timeout, maxBuffer: opts.maxBuffer, raw: opts.raw, fetch: opts.fetch };
      return await slot.run(async () => {
        started = Date.now();
        try {
          return await start(target, guarded, runOptions);
        } catch (err) {
          const again = withoutRenames(guarded, (err as { stderr?: unknown }).stderr);
          if (!again) throw err;
          return await start(target, again, runOptions);
        }
      });
    } catch (err) {
      throw classifyGitError(err);
    } finally {
      if (opts.timing) opts.timing.ms = Date.now() - started;
      slot.close();
    }
  };

  return ((target: GitTarget, args: readonly string[], opts: RunGitOptions) => {
    if (!opts.join) return execute(target, args, opts);
    const key = JSON.stringify([target, args, !!opts.raw, opts.epoch ?? 0, !!opts.fetch]);
    const existing = inFlight.get(key);
    if (existing) return existing;
    const p = execute(target, args, opts).finally(() => inFlight.delete(key));
    inFlight.set(key, p);
    return p;
  }) as RunGit;
}
