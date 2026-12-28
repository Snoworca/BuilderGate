/**
 * Starts one git write and ends it on request (REL-GIT-001 AC-4).
 *
 * Writes never go through the read runner: no concurrency cap, no worker, no resident WSL
 * helper, so a write that runs for minutes never holds up the chip or the Git window
 * (REL-GIT-001 AC-6). A write has no read time limit; only a network write ends after the
 * limit its caller gives (remote branch delete 2 min, one submodule 10 min).
 *
 * How a write is ended, so that git and every process it started end:
 * - Windows, local write: git is started directly, and abort ends its process tree by PID
 *   (taskkill /T /F). An MSYS2 child a hook started can outlive this (accepted for local writes).
 * - Windows, network write: a PowerShell helper (Add-Type, no extra executable) creates a Job
 *   Object that ends everything when closed, starts git suspended, puts it in the job and only
 *   then lets it run. "abort" on its stdin ends the job; it exits once the job has no active
 *   process. Following parent PIDs leaves MSYS2 children behind (measured); the job does not.
 *   The helper itself stays out of the job. It takes about 1 s to start, so local writes do not
 *   use it.
 * - POSIX: git is its own process group; abort sends SIGTERM to the group (git removes its own
 *   lock files on SIGTERM), then SIGKILL.
 * - WSL: env(1) sets the no-prompt variables inside WSL (WSLENV cannot carry an empty value)
 *   and git runs in a new Linux session, whose id is printed before git starts; abort sends
 *   SIGTERM to that group, then SIGKILL.
 * - A stop that has not ended the process after the grace period ends it by force: git itself
 *   (Windows, local), the helper, whose job then closes, or wsl.exe.
 *
 * A write ends when its process exits, not when its output closes: a process a hook left running
 * in the background holds the pipes for as long as it lives (measured: git exited in 0.1 s, the
 * pipes closed 10 s later), and the repository would stay locked all that time. A stop or a time
 * limit that comes after the exit changes nothing. The pipes are then drained, not closed: that
 * process may still write to them, and a closed pipe would end it (SIGPIPE, measured).
 *
 * @req REL-GIT-001 AC-3
 * @req REL-GIT-001 AC-4
 * @req REL-GIT-001 AC-6
 * @req SEC-GIT-002 AC-5
 * @req SEC-GIT-002 AC-7
 */
import { execFile as nodeExecFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gitProgram } from './gitProgram.js';
import { GitError, type GitTarget } from './gitRunner.js';
import { NO_PROMPT_ENV, WRITE_GIT_OPTIONS } from './gitWriteEnv.js';

export interface WriteProcessResult {
  /** git's exit code; null when the write was ended before it exited. */
  code: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
  /** False only when the job helper still saw processes after ending the job. */
  allEnded: boolean;
}

export interface WriteProcess {
  /** git's PID (direct start), the helper's (Windows network write) or wsl.exe's. */
  readonly pid: number | undefined;
  /** Rejects with GitError only when git could not be started at all. */
  readonly done: Promise<WriteProcessResult>;
  abort(): void;
}

export interface WriteProcessOptions {
  /** Where git runs. */
  target: GitTarget;
  /** git arguments after the write options. */
  args: readonly string[];
  /** The environment of a terminal session (terminalLikeEnv). */
  env: Record<string, string>;
  /** The ssh command with its no-prompt option (noPromptSshCommand). */
  sshCommand: string;
  network?: boolean;
  /** Network writes only: ended after this long. */
  timeoutMs?: number;
}

export interface WriteProcessDeps {
  spawn?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  /** taskkill and wsl.exe kill; failures are ignored (the process may have ended). */
  execFile?: (file: string, args: readonly string[]) => Promise<unknown>;
  /** POSIX process groups. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  platform?: NodeJS.Platform;
  /** SIGTERM, then SIGKILL after this long. */
  killGraceMs?: number;
}

/** Exit codes of the job helper; git's own exit code otherwise. */
export const JOB_HELPER_EXIT = { allEnded: 46760, notAllEnded: 46761, noGit: 46765, failed: 46766 } as const;

const JOB_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
public static class BgGitJob {
  const uint KILL_ON_JOB_CLOSE = 0x2000;
  const uint CREATE_SUSPENDED = 0x4, CREATE_UNICODE_ENVIRONMENT = 0x400, CREATE_NO_WINDOW = 0x08000000;
  [StructLayout(LayoutKind.Sequential)] struct BASIC { public long a, b; public uint LimitFlags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
  [StructLayout(LayoutKind.Sequential)] struct IOC { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct EXT { public BASIC Basic; public IOC Io; public UIntPtr p1, p2, p3, p4; }
  [StructLayout(LayoutKind.Sequential)] struct ACCT { public long a, b, c, d; public uint PageFaults, TotalProcesses, ActiveProcesses, Terminated; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct SI { public int cb; public string r, desk, title; public int x, y, w, h, cx, cy, fill, flags; public short show, r2; public IntPtr r3, hIn, hOut, hErr; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hProcess, hThread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct SA { public int n; public IntPtr sd; public int inherit; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXT i, uint l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, out ACCT i, uint l, IntPtr r);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr j, uint c);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr p, uint c);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, uint share, ref SA sa, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
  [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr p, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  class ProcWait : WaitHandle { public ProcWait(IntPtr h) { SafeWaitHandle = new SafeWaitHandle(h, false); } }
  static uint Active(IntPtr job) { ACCT a; QueryInformationJobObject(job, 1, out a, (uint)Marshal.SizeOf(typeof(ACCT)), IntPtr.Zero); return a.ActiveProcesses; }
  public static int Run(string cmdline, string cwd) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    EXT e = new EXT(); e.Basic.LimitFlags = KILL_ON_JOB_CLOSE;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref e, (uint)Marshal.SizeOf(typeof(EXT)))) { Console.Error.WriteLine("bg-job: job " + Marshal.GetLastWin32Error()); return 46766; }
    SA sa = new SA(); sa.n = Marshal.SizeOf(typeof(SA)); sa.inherit = 1;
    IntPtr nul = CreateFile("NUL", 0x80000000, 3, ref sa, 3, 0, IntPtr.Zero);
    IntPtr hOut = GetStdHandle(-11), hErr = GetStdHandle(-12);
    SetHandleInformation(hOut, 1, 1); SetHandleInformation(hErr, 1, 1);
    // git writes straight into the helper's own stdout and stderr; its stdin is NUL.
    SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); si.flags = 0x100; si.hIn = nul; si.hOut = hOut; si.hErr = hErr;
    PI pi;
    if (!CreateProcess(null, new StringBuilder(cmdline), IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, IntPtr.Zero, cwd, ref si, out pi)) {
      int err = Marshal.GetLastWin32Error(); Console.Error.WriteLine("bg-job: start " + err); return err == 2 || err == 3 ? 46765 : 46766;
    }
    CloseHandle(nul);
    if (!AssignProcessToJobObject(job, pi.hProcess)) { int err = Marshal.GetLastWin32Error(); TerminateProcess(pi.hProcess, 1); Console.Error.WriteLine("bg-job: assign " + err); return 46766; }
    ResumeThread(pi.hThread); CloseHandle(pi.hThread);
    // "abort", or the server gone (stdin closed), ends the job.
    ManualResetEvent abort = new ManualResetEvent(false);
    Thread t = new Thread(() => { try { string l; while ((l = Console.In.ReadLine()) != null) { if (l.Trim() == "abort") break; } } catch { } abort.Set(); });
    t.IsBackground = true; t.Start();
    if (WaitHandle.WaitAny(new WaitHandle[] { new ProcWait(pi.hProcess), abort }) == 0) { uint code; GetExitCodeProcess(pi.hProcess, out code); return (int)code; }
    TerminateJobObject(job, 1);
    DateTime until = DateTime.UtcNow.AddSeconds(10);
    while (Active(job) > 0 && DateTime.UtcNow < until) Thread.Sleep(20);
    return Active(job) == 0 ? 46760 : 46761;
  }
}
'@
  $cmd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
  $cwd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
  $code = [BgGitJob]::Run($cmd, $cwd)
} catch {
  [Console]::Error.WriteLine('bg-job: ' + $_)
  $code = 46766
}
exit $code
`;
const JOB_HELPER_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(JOB_HELPER_SCRIPT, 'utf16le').toString('base64')];

/**
 * Run by sh inside WSL with "env … git …" as its arguments. setsid runs as a child of the
 * outer shell, never a group leader, so it does not fork: the inner shell's PID is the new
 * group's id, printed before exec replaces it with git. setsid is never the last command: a
 * shell that runs its last command in its own place (bash 5.1+) would make it the group leader
 * wsl.exe started, and it would fork and exit at once, ending wsl.exe while git runs (measured:
 * "bash -c 'setsid sleep 3'" returns in 0.8 s). WSLENV hands the two no-prompt variables that
 * have a value on to Windows programs git starts from WSL, such as a Windows credential manager:
 * without it they see neither (measured).
 */
export const WSL_GROUP_SCRIPT = `export WSLENV="\${WSLENV:+$WSLENV:}GIT_TERMINAL_PROMPT:GCM_INTERACTIVE"; setsid sh -c 'echo $$; exec "$@"' sh "$@"; exit $?`;

const MAX_OUTPUT_BYTES = 1024 * 1024;
/** Output still in the pipes when the process exits is read for this long. */
const OUTPUT_GRACE_MS = 1000;

/** Command-line quoting that git (MSVCRT rules) reads back as the same arguments. */
export function windowsCommandLine(file: string, args: readonly string[]): string {
  const quote = (a: string) => {
    if (a && !/[\s"]/.test(a)) return a;
    let out = '"';
    let slashes = 0;
    for (const ch of a) {
      if (ch === '\\') { slashes += 1; continue; }
      out += ch === '"' ? '\\'.repeat(slashes * 2 + 1) + '"' : '\\'.repeat(slashes) + ch;
      slashes = 0;
    }
    return out + '\\'.repeat(slashes * 2) + '"';
  };
  return [file, ...args].map(quote).join(' ');
}

const defaultExecFile = (file: string, args: readonly string[]) =>
  new Promise<void>((resolve) => { nodeExecFile(file, [...args], { windowsHide: true, timeout: 30_000 }, () => resolve()); });
const defaultKill = (pid: number, signal: NodeJS.Signals) => { try { process.kill(pid, signal); } catch { /* already gone */ } };

function collect() {
  const parts = { out: [] as Buffer[], err: [] as Buffer[] };
  const size = { out: 0, err: 0 };
  const keep = (which: 'out' | 'err') => (b: Buffer) => {
    if (size[which] >= MAX_OUTPUT_BYTES) return;
    parts[which].push(b);
    size[which] += b.length;
  };
  return {
    out: keep('out'),
    err: keep('err'),
    stdout: () => Buffer.concat(parts.out).toString('utf8'),
    stderr: () => Buffer.concat(parts.err).toString('utf8'),
  };
}

/** The exit code, or the spawn error; then the pipes are drained, no longer read (see the file comment). */
function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('exit', (code: number | null) => {
      const end = () => {
        clearTimeout(grace);
        for (const s of [child.stdout, child.stderr]) {
          s?.removeAllListeners('data');
          s?.resume();
          (s as { unref?: () => void } | null)?.unref?.();
        }
        resolve(code);
      };
      const grace = setTimeout(end, OUTPUT_GRACE_MS);
      child.once('close', end);
    });
  });
}

const launchError = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT'
  ? new GitError('GIT_UNAVAILABLE')
  : new GitError('GIT_FAILED', err instanceof Error ? err.message : String(err));

export function startWriteProcess(opts: WriteProcessOptions, deps: WriteProcessDeps = {}): WriteProcess {
  const platform = deps.platform ?? process.platform;
  const gitArgs = [...WRITE_GIT_OPTIONS, ...opts.args];
  // Local writes are never ended by a timer (REL-GIT-001 AC-4).
  const limit = opts.network ? opts.timeoutMs : undefined;
  if (opts.target.kind === 'wsl') return startWsl(opts.target, gitArgs, opts, limit, deps);
  const env = { ...opts.env, ...NO_PROMPT_ENV, GIT_SSH_COMMAND: opts.sshCommand };
  if (platform === 'win32' && opts.network) return startJobHelper(windowsCommandLine(gitProgram(), gitArgs), opts.target.cwd, env, { ...deps, timeoutMs: limit });
  return startDirect(opts.target.cwd, gitArgs, env, limit, platform, deps);
}

function startDirect(cwd: string, gitArgs: string[], env: Record<string, string>, limit: number | undefined, platform: NodeJS.Platform, deps: WriteProcessDeps): WriteProcess {
  const posix = platform !== 'win32';
  const execFile = deps.execFile ?? defaultExecFile;
  const kill = deps.kill ?? defaultKill;
  const child = (deps.spawn ?? nodeSpawn)(gitProgram(), gitArgs, { cwd, env, windowsHide: true, detached: posix, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = collect();
  child.stdout?.on('data', output.out);
  child.stderr?.on('data', output.err);
  let reason: 'abort' | 'timeout' | null = null;
  let ended = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stop = (why: 'abort' | 'timeout') => {
    if (reason || ended || child.pid === undefined) return;
    reason = why;
    if (!posix) {
      void execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)]);
      grace = setTimeout(() => child.kill(), deps.killGraceMs ?? 5000);
      return;
    }
    kill(-child.pid, 'SIGTERM');
    grace = setTimeout(() => kill(-child.pid!, 'SIGKILL'), deps.killGraceMs ?? 5000);
  };
  const timer = limit ? setTimeout(() => stop('timeout'), limit) : undefined;
  child.once('exit', () => { ended = true; clearTimeout(timer); clearTimeout(grace); });
  const done = exited(child).then((code) => {
    // Whatever of the group outlived git.
    if (reason && posix && child.pid !== undefined) kill(-child.pid, 'SIGKILL');
    return { code, stdout: output.stdout(), stderr: output.stderr(), aborted: reason === 'abort', timedOut: reason === 'timeout', allEnded: true };
  }, (err) => {
    ended = true;
    clearTimeout(timer); clearTimeout(grace);
    throw launchError(err);
  });
  return { pid: child.pid, done, abort: () => stop('abort') };
}

/** Windows: runs a command line in a Job Object (see the file comment). */
export function startJobHelper(commandLine: string, cwd: string, env: Record<string, string>, deps: WriteProcessDeps & { timeoutMs?: number } = {}): WriteProcess {
  const child = (deps.spawn ?? nodeSpawn)('powershell.exe', JOB_HELPER_ARGS, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = collect();
  child.stdout?.on('data', output.out);
  child.stderr?.on('data', output.err);
  child.stdin?.on('error', () => { /* the helper already exited */ });
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  child.stdin?.write(b64(commandLine) + '\n' + b64(cwd) + '\n');
  let reason: 'abort' | 'timeout' | null = null;
  let ended = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stop = (why: 'abort' | 'timeout') => {
    if (reason || ended) return;
    reason = why;
    child.stdin?.write('abort\n');
    // The helper waits up to 10 s for the job to empty; past that it is ended, and its job with it.
    grace = setTimeout(() => child.kill(), deps.killGraceMs ?? 15_000);
  };
  const timer = deps.timeoutMs ? setTimeout(() => stop('timeout'), deps.timeoutMs) : undefined;
  child.once('exit', () => { ended = true; clearTimeout(timer); clearTimeout(grace); });
  const done = exited(child).then((code) => {
    if (code === JOB_HELPER_EXIT.noGit) throw new GitError('GIT_UNAVAILABLE');
    if (code === JOB_HELPER_EXIT.failed) throw new GitError('GIT_FAILED', output.stderr().split(/\r?\n/).find((l) => l.trim())?.trim() ?? 'job helper failed');
    const endedJob = reason !== null && (code === JOB_HELPER_EXIT.allEnded || code === JOB_HELPER_EXIT.notAllEnded);
    return {
      code: endedJob ? null : code,
      stdout: output.stdout(),
      stderr: output.stderr(),
      aborted: reason === 'abort',
      timedOut: reason === 'timeout',
      allEnded: code !== JOB_HELPER_EXIT.notAllEnded,
    };
  }, () => {
    ended = true;
    clearTimeout(timer); clearTimeout(grace);
    throw new GitError('GIT_FAILED', 'job helper did not start');
  });
  return { pid: child.pid, done, abort: () => stop('abort') };
}

function startWsl(target: Extract<GitTarget, { kind: 'wsl' }>, gitArgs: string[], opts: WriteProcessOptions, limit: number | undefined, deps: WriteProcessDeps): WriteProcess {
  const execFile = deps.execFile ?? defaultExecFile;
  const distro = target.distro ? ['-d', target.distro] : [];
  const assignments = [...Object.entries(NO_PROMPT_ENV).map(([k, v]) => k + '=' + v), 'GIT_SSH_COMMAND=' + opts.sshCommand];
  const child = (deps.spawn ?? nodeSpawn)('wsl.exe', [...distro, '-e', 'sh', '-c', WSL_GROUP_SCRIPT, 'sh', 'env', ...assignments, 'git', '-C', target.cwd, ...gitArgs], {
    env: opts.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = collect();
  let pgid: number | null = null;
  let head = Buffer.alloc(0);
  let reason: 'abort' | 'timeout' | null = null;
  let ended = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let force: ReturnType<typeof setTimeout> | undefined;
  const signal = (sig: 'TERM' | 'KILL') => (pgid ? execFile('wsl.exe', [...distro, '-e', 'kill', '-' + sig, '--', '-' + pgid]) : Promise.resolve());
  const terminate = () => {
    void signal('TERM');
    grace = setTimeout(() => { void signal('KILL'); }, deps.killGraceMs ?? 5000);
  };
  child.stdout?.on('data', (b: Buffer) => {
    if (pgid !== null) { output.out(b); return; }
    head = Buffer.concat([head, b]);
    const nl = head.indexOf(0x0a);
    if (nl < 0) return;
    pgid = Number(head.subarray(0, nl).toString('latin1').trim()) || null;
    if (head.length > nl + 1) output.out(head.subarray(nl + 1));
    if (reason && !ended) terminate();
  });
  child.stderr?.on('data', output.err);
  const stop = (why: 'abort' | 'timeout') => {
    if (reason || ended) return;
    reason = why;
    if (pgid) terminate();
    // No group id came, or the group's end did not end wsl.exe.
    force = setTimeout(() => child.kill(), (deps.killGraceMs ?? 5000) * 2);
  };
  const timer = limit ? setTimeout(() => stop('timeout'), limit) : undefined;
  child.once('exit', () => { ended = true; clearTimeout(timer); clearTimeout(grace); clearTimeout(force); });
  const done = exited(child).then(async (code) => {
    // Whatever of the group outlived git.
    if (reason) await signal('KILL');
    const stderr = output.stderr();
    if (code === 127 && /^env: .*git.*: No such file or directory/m.test(stderr)) throw new GitError('GIT_UNAVAILABLE');
    return { code, stdout: output.stdout(), stderr, aborted: reason === 'abort', timedOut: reason === 'timeout', allEnded: true };
  }, (err) => {
    ended = true;
    clearTimeout(timer); clearTimeout(grace); clearTimeout(force);
    throw launchError(err);
  });
  return { pid: child.pid, done, abort: () => stop('abort') };
}

/**
 * REL-GIT-001 AC-3: the lock file another process holds, when git failed on one. gitDirs: the git
 * directory and the common directory of the repository.
 */
export function lockedPath(stderr: string, gitDirs: readonly string[] = []): string | null {
  // "Unable to create '<path>.lock': File exists." (translations keep the quoted path). git names a
  // lock by its absolute path, in a .git directory or in the git directories of the repository,
  // which need not be called .git (--separate-git-dir, a bare repository's worktrees). Any other
  // quoted *.lock path is a file of the project: "unable to unlink old 'yarn.lock'", or a hook's
  // own error on '/r/yarn.lock'.
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const dirs = gitDirs.filter(Boolean).map((d) => norm(d) + '/');
  for (const m of stderr.matchAll(/'([^'\r\n]+\.lock)'/g)) {
    if (!/^(?:[A-Za-z]:)?[\\/]/.test(m[1])) continue;
    if (/(^|[\\/])\.git([\\/]|$)/.test(m[1]) || dirs.some((d) => norm(m[1]).startsWith(d))) return m[1];
  }
  const config = /could not lock config file (.+?): File exists/.exec(stderr);
  return config ? config[1] + '.lock' : null;
}

/**
 * REL-GIT-001 AC-4: lock files in these git directories (index.lock, HEAD.lock, config.lock,
 * packed-refs.lock, shallow.lock, refs/**.lock). Reported, never removed.
 */
export async function findLockFiles(dirs: readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name.endsWith('.lock')) found.add(p);
      else if (e.isDirectory() && depth > 0) await walk(p, depth - 1);
    }
  };
  for (const dir of new Set(dirs)) {
    await walk(dir, 0);
    await walk(path.join(dir, 'refs'), 32);
  }
  return [...found].sort();
}
