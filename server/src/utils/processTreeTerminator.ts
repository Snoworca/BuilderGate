import { execFile } from 'child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'fs';
import { realpath } from 'fs/promises';
import type { SessionProcessMetadata, SessionCleanupStatus } from '../types/ws-protocol.js';

export type ProcessTreeTerminationMethod =
  | 'pty-kill-only'
  | 'windows-verified-tree-kill'
  | 'posix-process-group'
  | 'posix-leaf-first'
  | 'wsl-process-group'
  | 'observe';

export interface ProcessInfoSnapshot {
  pid: number;
  running: boolean;
  startIdentity?: string | null;
  cwd?: string | null;
  commandLine?: string | null;
  executablePath?: string | null;
  processGroupId?: number | null;
  childPids?: number[];
}

export interface ProcessTreeInspection {
  status: Exclude<SessionCleanupStatus, 'observed' | 'not-started'>;
  rootPid: number | null;
  verifiedRootPid: number | null;
  descendantPids: number[];
  remainingPids: number[];
  unverifiedPids: number[];
  method: ProcessTreeTerminationMethod;
  processGroupId?: number | null;
  message?: string;
}

export interface TerminateOptions {
  gracefulWaitMs: number;
  forceWaitMs: number;
  descendantSampleLimit: number;
}

export interface ProcessTreeTerminationResult {
  status: Exclude<SessionCleanupStatus, 'observed' | 'not-started'>;
  rootPid: number | null;
  terminatedPids: number[];
  remainingPids: number[];
  unverifiedPids: number[];
  method: ProcessTreeTerminationMethod;
  message?: string;
}

export interface ProcessTreeTerminator {
  inspect(metadata: SessionProcessMetadata, options?: Partial<TerminateOptions>): Promise<ProcessTreeInspection>;
  terminate(metadata: SessionProcessMetadata, options: TerminateOptions): Promise<ProcessTreeTerminationResult>;
}

interface ProcessTreeTerminatorDeps {
  execFileFn?: typeof execFile;
    /** Budget for the Windows process query; see DEFAULT_PROCESS_INFO_TIMEOUT_MS. */
    processInfoTimeoutMs?: number;
  killFn?: (pid: number, signal?: NodeJS.Signals | number) => void;
  processInfoProvider?: (pid: number) => Promise<ProcessInfoSnapshot>;
  /**
   * Answers "is this one PID still alive" for post-kill verification.
   *
   * PERF-BGSTAB-016 AC-3: this used to go through `processInfoProvider`, whose
   * Windows implementation enumerates every process on the machine. Measured on
   * a 1289-process host that enumeration costs 3.0-3.6s, and the verification
   * ran one per sampled descendant, so a session close reached 16.8s for three
   * descendants and 32.8s for eight. Liveness is a one-PID question and is
   * answered directly. No kill decision is taken from this probe: it only
   * decides what gets reported as a surviving descendant.
   */
  processLivenessProbe?: (pid: number) => boolean | Promise<boolean>;
  platform?: NodeJS.Platform;
}

/**
 * Backoff between post-signal liveness re-checks; see inspectUntilSettled.
 *
 * It grows because a re-check is not free: on POSIX each one walks all of
 * /proc, and on Windows each one spawns a shell. A fixed short interval would
 * turn a surviving process into dozens of full scans.
 */
const TERMINATION_SETTLE_INITIAL_POLL_MS = 10;
const TERMINATION_SETTLE_MAX_POLL_MS = 100;

const DEFAULT_TERMINATE_OPTIONS: TerminateOptions = {
  gracefulWaitMs: 750,
  forceWaitMs: 1500,
  descendantSampleLimit: 64,
};

function normalizePid(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function normalizePids(values: unknown, limit: number): number[] {
  if (!Array.isArray(values)) {
    return [];
  }
  const pids: number[] = [];
  for (const value of values) {
    const pid = normalizePid(value);
    if (pid !== null && !pids.includes(pid)) {
      pids.push(pid);
    }
    if (pids.length >= limit) {
      break;
    }
  }
  return pids;
}

function pathMatchesIfAvailable(expected: string, actual: string | null | undefined, platform: NodeJS.Platform): boolean {
  if (!actual) {
    return true;
  }
  const normalize = (value: string) => value.replace(/\\/g, '/');
  const left = normalize(expected);
  const right = normalize(actual);
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function requiresCwdVerification(platform: NodeJS.Platform): boolean {
  return platform !== 'win32';
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface ProcStat {
  ppid: number | null;
  processGroupId: number | null;
  startTicks: string | null;
}

function readLinuxProcStat(pid: number): ProcStat | null {
  const statPath = `/proc/${pid}/stat`;
  if (!existsSync(statPath)) {
    return null;
  }

  try {
    const raw = readFileSync(statPath, 'utf8');
    const commandEnd = raw.lastIndexOf(')');
    if (commandEnd < 0 || commandEnd + 2 >= raw.length) {
      return null;
    }
    const fields = raw.slice(commandEnd + 2).trim().split(/\s+/);
    const parseNumber = (value: string | undefined): number | null => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
    };

    return {
      ppid: parseNumber(fields[1]),
      processGroupId: parseNumber(fields[2]),
      startTicks: fields[19] ?? null,
    };
  } catch {
    return null;
  }
}

function readLinuxCwd(pid: number): string | null {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

function listLinuxDescendants(rootPid: number, limit: number): number[] {
  const byParent = new Map<number, number[]>();
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number(entry);
    const stat = readLinuxProcStat(pid);
    if (!stat?.ppid) {
      continue;
    }
    const children = byParent.get(stat.ppid) ?? [];
    children.push(pid);
    byParent.set(stat.ppid, children);
  }

  const descendants: number[] = [];
  const queue = [...(byParent.get(rootPid) ?? [])];
  while (queue.length > 0 && descendants.length < limit) {
    const pid = queue.shift() as number;
    if (pid === rootPid || descendants.includes(pid)) {
      continue;
    }
    descendants.push(pid);
    queue.push(...(byParent.get(pid) ?? []));
  }
  return descendants;
}

function readPosixProcessInfo(pid: number): ProcessInfoSnapshot {
  const stat = readLinuxProcStat(pid);
  if (!stat) {
    return {
      pid,
      running: isProcessRunning(pid),
      startIdentity: null,
      cwd: null,
      processGroupId: null,
      childPids: [],
    };
  }

  return {
    pid,
    running: true,
    startIdentity: stat.startTicks ? `procfs:${pid}:${stat.startTicks}` : null,
    cwd: readLinuxCwd(pid),
    processGroupId: stat.processGroupId,
    childPids: listLinuxDescendants(pid, 256),
  };
}

/**
 * FR-BGSTAB-046 (#118): macOS has no /proc, so the same facts come from `ps`
 * and `lsof`. Every query is an async execFile with a timeout, never a sync
 * spawn: the server's event loop must not wait on a process table read.
 *
 * Absolute paths because a daemon's PATH is not guaranteed to contain
 * /usr/sbin. `LC_ALL=C` because `lstart` is locale-formatted, and the capture
 * and the verification must produce byte-identical strings.
 */
const DARWIN_PS = '/bin/ps';
const DARWIN_LSOF = '/usr/sbin/lsof';
const DARWIN_IDENTITY_SOURCE = 'darwin';
const DARWIN_DESCENDANT_LIMIT = 256;

interface DarwinProcStat {
  processGroupId: number | null;
  zombie: boolean;
  lstart: string;
}

function runDarwinQuery(
  execFileFn: typeof execFile,
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFileFn(
        file,
        args,
        { shell: false, timeout: timeoutMs, env: { ...process.env, LC_ALL: 'C' } },
        (error, stdout) => {
          resolve(error ? null : String(stdout));
        },
      );
    } catch {
      resolve(null);
    }
  });
}

// @req FR-BGSTAB-046 AC-1
export function parseDarwinProcStat(raw: string): DarwinProcStat | null {
  // `ps -o pgid=,ppid=,stat=,lstart=`: lstart goes last because it contains
  // spaces ("Wed Dec  9 20:36:29 2026").
  const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*?)\s*$/m.exec(String(raw ?? ''));
  if (!match) {
    return null;
  }
  return {
    processGroupId: normalizePid(Number(match[1])),
    zombie: match[3].startsWith('Z'),
    lstart: match[4].replace(/\s+/g, ' '),
  };
}

function darwinIdentity(pid: number, lstart: string): string {
  return `${DARWIN_IDENTITY_SOURCE}:${pid}:${lstart}`;
}

async function readDarwinProcStat(
  pid: number,
  execFileFn: typeof execFile,
  timeoutMs: number,
): Promise<DarwinProcStat | null> {
  const stdout = await runDarwinQuery(execFileFn, DARWIN_PS, ['-o', 'pgid=,ppid=,stat=,lstart=', '-p', String(pid)], timeoutMs);
  return stdout === null ? null : parseDarwinProcStat(stdout);
}

// @req FR-BGSTAB-046 AC-2
export function parseDarwinDescendants(rootPid: number, table: string, limit: number): number[] {
  const byParent = new Map<number, number[]>();
  for (const line of String(table ?? '').split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*(\S*)/.exec(line);
    if (!match) {
      continue;
    }
    // An exited process waiting to be reaped is not a process to terminate.
    if (match[3].startsWith('Z')) {
      continue;
    }
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const children = byParent.get(ppid) ?? [];
    children.push(pid);
    byParent.set(ppid, children);
  }

  const descendants: number[] = [];
  const queue = [...(byParent.get(rootPid) ?? [])];
  while (queue.length > 0 && descendants.length < limit) {
    const pid = queue.shift() as number;
    if (pid === rootPid || descendants.includes(pid)) {
      continue;
    }
    descendants.push(pid);
    queue.push(...(byParent.get(pid) ?? []));
  }
  return descendants;
}

// @req FR-BGSTAB-046 AC-2
export function parseDarwinLsofCwd(raw: string): string | null {
  // `lsof -Fn` field output: "p<pid>", "fcwd", "n<path>".
  for (const line of String(raw ?? '').split('\n')) {
    if (line.startsWith('n') && line.length > 1) {
      return line.slice(1);
    }
  }
  return null;
}

// @req FR-BGSTAB-046 AC-2
async function queryDarwinProcessInfo(
  pid: number,
  execFileFn: typeof execFile,
  timeoutMs: number,
): Promise<ProcessInfoSnapshot> {
  const [stat, table, lsof] = await Promise.all([
    readDarwinProcStat(pid, execFileFn, timeoutMs),
    runDarwinQuery(execFileFn, DARWIN_PS, ['-A', '-o', 'pid=,ppid=,stat='], timeoutMs),
    runDarwinQuery(execFileFn, DARWIN_LSOF, ['-w', '-a', '-p', String(pid), '-d', 'cwd', '-Fn'], timeoutMs),
  ]);
  if (!stat) {
    // ps found nothing or failed. Liveness falls back to a signal probe, so a
    // failed query on a live process is reported as running with no identity
    // and the caller refuses, as on Windows.
    return {
      pid,
      running: isProcessRunning(pid),
      startIdentity: null,
      cwd: null,
      processGroupId: null,
      childPids: [],
    };
  }
  if (stat.zombie) {
    return { pid, running: false, startIdentity: null, cwd: null, processGroupId: null, childPids: [] };
  }
  return {
    pid,
    running: true,
    startIdentity: darwinIdentity(pid, stat.lstart),
    cwd: lsof === null ? null : parseDarwinLsofCwd(lsof),
    processGroupId: stat.processGroupId,
    childPids: table === null ? [] : parseDarwinDescendants(pid, table, DARWIN_DESCENDANT_LIMIT),
  };
}

/**
 * Written to stdout when the process exists but its start time cannot be read.
 *
 * Reporting that case as "absent" would make `inspect` answer `completed` and
 * skip the kill entirely, leaving the tree running. It has to stay `running`
 * with a null identity so the comparison fails and the result is
 * `skipped-unverified` (FR-BGSTAB-011 AC-2).
 */
export const WINDOWS_IDENTITY_UNAVAILABLE = 'identity-unavailable';

/**
 * Distinguishes this generation of identity strings from the Win32_Process one.
 *
 * PERF-BGSTAB-013 AC-3: the two sources do not agree to the last digit --
 * measured on the same PID, CIM gave `...8052290Z` (microseconds) and
 * .NET gave `...8052293Z` (100ns ticks). Without a prefix, an identity captured
 * by the old source would be compared against the new one and never match, and
 * every session would silently degrade to `skipped-unverified` with no clue
 * why. With it, the mismatch is the same refusal but the string says which
 * generation produced it.
 */
const WINDOWS_IDENTITY_SOURCE = 'win32net';

/**
 * One script, used by both the capture and the verification.
 *
 * PERF-BGSTAB-013 AC-1/AC-2. This deliberately does not touch WMI. Measured
 * 2026-09-21 on a 1289-process host: `Get-CimInstance Win32_Process` took
 * 3.0-3.6s whether or not it was filtered to one PID, while
 * `[System.Diagnostics.Process]::GetProcessById(N).StartTime` took 0.27-0.29s
 * and a bare `powershell.exe -NoProfile 'exit 0'` took 0.41s. The cost was
 * never the enumeration size or the shell start -- it was WMI.
 *
 * `GetProcessById` throws for a process that has exited, even while another
 * handle to it is still open, so an absent answer carries the same liveness
 * meaning `Win32_Process` carried and a handle-held zombie is not mistaken for
 * a live process.
 *
 * Joined with newlines rather than "; ": the CIM script this replaces was once
 * joined with semicolons, which put one straight after `[pscustomobject]@{`,
 * broke the hash literal, and made every process report a null identity while
 * failing silently.
 */
export function buildWindowsProcessIdentityScript(pid: number): string {
  return [
    '$ErrorActionPreference = "Stop"',
    '$proc = $null',
    `try { $proc = [System.Diagnostics.Process]::GetProcessById(${pid}) } catch { }`,
    'if ($null -eq $proc) { exit 0 }',
    // Belt and braces: if the object is ever handed back for an exited process,
    // treat it as absent. A throw here (access denied) leaves $exited false and
    // falls through to the identity read, which is the conservative direction.
    '$exited = $false',
    'try { $exited = $proc.HasExited } catch { }',
    'if ($exited) { exit 0 }',
    `try { $proc.StartTime.ToUniversalTime().ToString("o") } catch { Write-Output "${WINDOWS_IDENTITY_UNAVAILABLE}" }`,
  ].join(String.fromCharCode(10));
}

export function parseWindowsProcessIdentityOutput(pid: number, raw: string): ProcessInfoSnapshot {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { pid, running: false, startIdentity: null, cwd: null, childPids: [] };
  }
  if (trimmed === WINDOWS_IDENTITY_UNAVAILABLE) {
    return { pid, running: true, startIdentity: null, cwd: null, childPids: [] };
  }
  return {
    pid,
    running: true,
    startIdentity: `${WINDOWS_IDENTITY_SOURCE}:${pid}:${trimmed}`,
    cwd: null,
    // PERF-BGSTAB-013 AC-6: Windows does not sample descendants here. The
    // verified kill walks the tree itself from the root PID, and node-pty's own
    // teardown closes the console process list natively, so enumerating
    // descendants at this point was a second and far more expensive copy of
    // work that was already being done.
    childPids: [],
  };
}

/**
 * Kills the verified root's process tree without WMI.
 *
 * PERF-BGSTAB-014 supersedes the `taskkill.exe /PID <root> /T /F` mandate in
 * FR-BGSTAB-011 AC-3. Measured 2026-09-21: `taskkill /?` returns in 0.06s but
 * `taskkill /PID N /T /F` costs 1.46-2.55s, and dropping `/T` changes nothing
 * (1.46-1.48s) -- the cost is a WMI round trip, not the tree walk. Every WMI
 * transport measured the same (CIM 2.3-3.1s, Get-WmiObject 2.4-3.3s, raw
 * ManagementObjectSearcher 2.5-2.9s), so it is WMI itself. A toolhelp snapshot
 * answers the same question and produced the *identical* descendant set as
 * Win32_Process in 4 runs out of 4 on a three-level tree, killing it in
 * 1388-1623ms against taskkill's 2401-2545ms in the same session.
 *
 * The safety content of AC-3 is kept and narrowed, not relaxed:
 * - every kill is by numeric PID, reached only by walking parent links from the
 *   *verified* root; the snapshot's executable-name field is never read,
 * - there is no image-name termination: no `/IM`, and not `Stop-Process`,
 *   which is the cmdlet that would accept a name,
 * - `windowsHide` and `shell: false` are unchanged.
 *
 * Two alternatives were measured and rejected. Killing the root alone left
 * descendants running (1 of 2 survived, 3 runs of 3). node-pty's console
 * process list is not the descendant tree -- for a live conpty session it
 * returned the querying agent and the shell while the real descendants were two
 * other PIDs -- so relying on it would leak processes silently.
 */
export function buildWindowsProcessTreeKillScript(rootPid: number, protectedPids: readonly number[] = []): string {
  for (const pid of [rootPid, ...protectedPids]) {
    if (!Number.isInteger(pid) || pid <= 0) {
      // This string is handed to a shell interpreter. Nothing but an integer.
      throw new Error(`Refusing to build a process tree kill script for a non-PID value: ${String(pid)}`);
    }
  }
  const csharp = [
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'public class BuilderGateProcessTree {',
    '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Ansi)]',
    '  public struct Entry {',
    '    public uint size; public uint usage; public uint id; public IntPtr heap;',
    '    public uint module; public uint threads; public uint parent; public int priority;',
    '    public uint flags;',
    // Required for the struct layout to match; deliberately never read.
    '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string image;',
    '  }',
    '  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint id);',
    '  [DllImport("kernel32.dll", CharSet=CharSet.Ansi)] static extern bool Process32First(IntPtr handle, ref Entry entry);',
    '  [DllImport("kernel32.dll", CharSet=CharSet.Ansi)] static extern bool Process32Next(IntPtr handle, ref Entry entry);',
    '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);',
    '  public static uint[][] Snapshot() {',
    '    var rows = new List<uint[]>();',
    '    var handle = CreateToolhelp32Snapshot(2, 0);',
    '    var entry = new Entry();',
    '    entry.size = (uint)Marshal.SizeOf(typeof(Entry));',
    '    if (Process32First(handle, ref entry)) {',
    '      do { rows.Add(new uint[] { entry.id, entry.parent }); } while (Process32Next(handle, ref entry));',
    '    }',
    '    CloseHandle(handle);',
    '    return rows.ToArray();',
    '  }',
    '}',
  ].join(String.fromCharCode(10));

  return [
    '$ErrorActionPreference = "Stop"',
    `$root = ${rootPid}`,
    'Add-Type -TypeDefinition @"',
    csharp,
    '"@',
    '$byParent = @{}',
    'foreach ($row in [BuilderGateProcessTree]::Snapshot()) {',
    '  $parent = [int]$row[1]',
    '  if (-not $byParent.ContainsKey($parent)) { $byParent[$parent] = New-Object "System.Collections.Generic.List[int]" }',
    '  [void]$byParent[$parent].Add([int]$row[0])',
    '}',
    // REL-BGSTAB-029: never the server, never this script.
    '$protected = @{}',
    ...protectedPids.map(pid => `$protected[${pid}] = $true`),
    '$protected[$PID] = $true',
    // REL-BGSTAB-029: Windows keeps a parent PID after the parent dies and hands
    // the number out again, so a parent-PID link alone can adopt an unrelated,
    // older process (observed: the server itself, under a tab shell that reused
    // its launcher's PID). A real child is created after its parent.
    'function Get-StartTicks([int]$id) { try { return [System.Diagnostics.Process]::GetProcessById($id).StartTime.ToUniversalTime().Ticks } catch { return $null } }',
    '$startOf = @{}',
    '$startOf[$root] = Get-StartTicks $root',
    '$order = New-Object "System.Collections.Generic.List[int]"',
    '$pending = New-Object "System.Collections.Generic.Queue[int]"',
    '$seen = @{}',
    '$skipped = New-Object "System.Collections.Generic.List[int]"',
    '$seen[$root] = $true',
    '$pending.Enqueue($root)',
    'while ($pending.Count -gt 0) {',
    '  $parent = $pending.Dequeue()',
    '  if ($byParent.ContainsKey($parent)) {',
    '    foreach ($child in $byParent[$parent]) {',
    '      if ($seen.ContainsKey($child)) { continue }',
    '      if ($protected.ContainsKey($child)) { $seen[$child] = $true; [void]$skipped.Add($child); continue }',
    '      $seen[$child] = $true',
    '      $childStart = Get-StartTicks $child',
    '      $parentStart = $startOf[$parent]',
    '      if ($null -eq $childStart -or ($null -ne $parentStart -and $childStart -lt $parentStart)) { [void]$skipped.Add($child); continue }',
    '      $startOf[$child] = $childStart; [void]$order.Add($child); $pending.Enqueue($child)',
    '    }',
    '  }',
    '}',
    '$killed = New-Object "System.Collections.Generic.List[int]"',
    // Leaf-first: the breadth-first order is walked backwards so a parent is
    // never removed while its own children are still being reached.
    'for ($i = $order.Count - 1; $i -ge 0; $i--) {',
    '  try { [System.Diagnostics.Process]::GetProcessById($order[$i]).Kill(); [void]$killed.Add($order[$i]) } catch { }',
    '}',
    'if (-not $protected.ContainsKey($root)) { try { [System.Diagnostics.Process]::GetProcessById($root).Kill(); [void]$killed.Add($root) } catch { } }',
    'Write-Output ("descendants=" + ($order -join ",") + " killed=" + ($killed -join ",") + " skipped=" + ($skipped -join ","))',
  ].join(String.fromCharCode(10));
}

export function parseWindowsKilledPids(raw: string): number[] {
  const match = /killed=(\S*)/.exec(String(raw ?? ''));
  if (!match) {
    return [];
  }
  const pids: number[] = [];
  for (const token of match[1].split(',')) {
    const pid = normalizePid(Number(token));
    if (pid !== null && !pids.includes(pid)) {
      pids.push(pid);
    }
  }
  return pids;
}

/**
 * The verification query must not be stricter than the capture it verifies.
 * Capture defaults to 3000ms and is configurable; this used to be a hardcoded
 * 1500ms, so on a machine where the PowerShell CIM query costs about two
 * seconds the capture succeeded and the verification always timed out — the
 * identities then disagreed and the process tree was never terminated.
 */
const DEFAULT_PROCESS_INFO_TIMEOUT_MS = 10_000;

function queryWindowsProcessInfo(
  pid: number,
  execFileFn: typeof execFile,
  timeoutMs: number,
): Promise<ProcessInfoSnapshot> {
  return new Promise((resolve) => {
    execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', buildWindowsProcessIdentityScript(pid)],
      { windowsHide: true, shell: false, timeout: timeoutMs },
      (error, stdout) => {
        if (error) {
          // The query failed, not the process. Say the identity is unknown and
          // let the caller refuse: a null identity never compares equal.
          resolve({
            pid,
            running: isProcessRunning(pid),
            startIdentity: null,
            cwd: null,
            childPids: [],
          });
          return;
        }
        resolve(parseWindowsProcessIdentityOutput(pid, String(stdout)));
      },
    );
  });
}

export async function readProcessStartIdentity(
  pid: number | null,
  platform: NodeJS.Platform = process.platform,
  execFileFn: typeof execFile = execFile,
  timeoutMs = DEFAULT_PROCESS_INFO_TIMEOUT_MS,
): Promise<string | null> {
  const normalizedPid = normalizePid(pid);
  if (normalizedPid === null || !isProcessRunning(normalizedPid)) {
    return null;
  }

  if (platform === 'win32') {
    // PERF-BGSTAB-013 AC-1: the capture and the verification run the very same
    // query. They used to be two hand-written PowerShell bodies, and every
    // historical failure of this pair came from the two drifting apart -- a
    // semicolon join that broke one of them, and a timeout that was stricter on
    // one side than the other. Sharing the implementation removes the seam.
    const snapshot = await queryWindowsProcessInfo(normalizedPid, execFileFn, timeoutMs);
    return snapshot.startIdentity ?? null;
  }

  if (platform === 'darwin') {
    // @req FR-BGSTAB-046 AC-1: same ps read and same string as the verification.
    const stat = await readDarwinProcStat(normalizedPid, execFileFn, timeoutMs);
    return stat && !stat.zombie ? darwinIdentity(normalizedPid, stat.lstart) : null;
  }

  const stat = readLinuxProcStat(normalizedPid);
  return stat?.startTicks ? `procfs:${normalizedPid}:${stat.startTicks}` : null;
}

export function createDefaultProcessInfoProvider(
  deps: {
    platform?: NodeJS.Platform;
    execFileFn?: typeof execFile;
    /** Budget for the Windows process query; see DEFAULT_PROCESS_INFO_TIMEOUT_MS. */
    processInfoTimeoutMs?: number;
  } = {},
): (pid: number) => Promise<ProcessInfoSnapshot> {
  const platform = deps.platform ?? process.platform;
  const execFileFn = deps.execFileFn ?? execFile;
  const timeoutMs = deps.processInfoTimeoutMs ?? DEFAULT_PROCESS_INFO_TIMEOUT_MS;
  return async (pid: number) => {
    const rootPid = normalizePid(pid);
    if (rootPid === null) {
      return {
        pid,
        running: false,
        startIdentity: null,
        cwd: null,
        childPids: [],
      };
    }
    if (platform === 'win32') {
      return queryWindowsProcessInfo(rootPid, execFileFn, timeoutMs);
    }
    if (platform === 'darwin') {
      return queryDarwinProcessInfo(rootPid, execFileFn, timeoutMs);
    }
    return readPosixProcessInfo(rootPid);
  };
}

export class DefaultProcessTreeTerminator implements ProcessTreeTerminator {
  private readonly execFileFn: typeof execFile;
  private readonly killFn: (pid: number, signal?: NodeJS.Signals | number) => void;
  private readonly processInfoProvider: (pid: number) => Promise<ProcessInfoSnapshot>;
  private readonly processLivenessProbe: (pid: number) => boolean | Promise<boolean>;
  private readonly platform: NodeJS.Platform;

  constructor(deps: ProcessTreeTerminatorDeps = {}) {
    this.execFileFn = deps.execFileFn ?? execFile;
    this.killFn = deps.killFn ?? process.kill.bind(process);
    this.platform = deps.platform ?? process.platform;
    this.processInfoProvider = deps.processInfoProvider ?? createDefaultProcessInfoProvider({
      platform: this.platform,
      execFileFn: this.execFileFn,
      processInfoTimeoutMs: deps.processInfoTimeoutMs,
    });
    this.processLivenessProbe = deps.processLivenessProbe ?? isProcessRunning;
  }

  async inspect(
    metadata: SessionProcessMetadata,
    options: Partial<TerminateOptions> = {},
  ): Promise<ProcessTreeInspection> {
    const rootPid = normalizePid(metadata.rootPid);
    const limit = options.descendantSampleLimit ?? DEFAULT_TERMINATE_OPTIONS.descendantSampleLimit;
    if (rootPid === null) {
      return this.skipped(null, [], 'Session root PID is unavailable');
    }
    if (!metadata.osStartIdentity) {
      return this.skipped(rootPid, [rootPid], 'Session root identity is unavailable');
    }
    if (metadata.backend === 'wsl') {
      return this.skipped(rootPid, [rootPid], 'WSL backend lacks Linux process identity for safe tree termination');
    }
    let info: ProcessInfoSnapshot;
    try {
      info = await this.processInfoProvider(rootPid);
    } catch {
      return this.skipped(rootPid, [rootPid], 'Process information provider failed');
    }
    if (!info.running) {
      return {
        status: 'completed',
        rootPid,
        verifiedRootPid: rootPid,
        descendantPids: [],
        remainingPids: [],
        unverifiedPids: [],
        method: 'observe',
        message: 'Session root process is already stopped',
      };
    }
    if (info.startIdentity !== metadata.osStartIdentity) {
      return this.skipped(rootPid, [rootPid], 'Session root identity does not match current process identity');
    }
    if (requiresCwdVerification(this.platform) && !info.cwd) {
      return this.skipped(rootPid, [rootPid], 'Session root cwd is unavailable');
    }
    if (
      !pathMatchesIfAvailable(metadata.cwd, info.cwd, this.platform)
      && !(await this.darwinPhysicalCwdMatches(metadata.cwd, info.cwd))
    ) {
      return this.skipped(rootPid, [rootPid], 'Session root cwd does not match current process cwd');
    }

    const descendantPids = normalizePids(info.childPids, limit).filter(pid => pid !== rootPid);
    return {
      status: descendantPids.length > 0 ? 'degraded' : 'completed',
      rootPid,
      verifiedRootPid: rootPid,
      descendantPids,
      remainingPids: [rootPid, ...descendantPids],
      unverifiedPids: [],
      method: 'observe',
      processGroupId: info.processGroupId ?? null,
      message: descendantPids.length > 0 ? 'Verified owned process tree has running descendants' : 'Verified root has no sampled descendants',
    };
  }

  async terminate(
    metadata: SessionProcessMetadata,
    options: TerminateOptions,
  ): Promise<ProcessTreeTerminationResult> {
    const inspection = await this.inspect(metadata, options);
    if (inspection.verifiedRootPid === null || inspection.status === 'skipped-unverified') {
      return {
        status: 'skipped-unverified',
        rootPid: inspection.rootPid,
        terminatedPids: [],
        remainingPids: inspection.remainingPids,
        unverifiedPids: inspection.unverifiedPids,
        method: 'observe',
        message: inspection.message,
      };
    }

    const rootPid = inspection.verifiedRootPid;
    if (inspection.remainingPids.length === 0) {
      return {
        status: 'completed',
        rootPid,
        terminatedPids: [],
        remainingPids: [],
        unverifiedPids: [],
        method: 'observe',
        message: inspection.message,
      };
    }

    if (this.platform === 'win32') {
      let terminatedPids: number[];
      try {
        terminatedPids = await this.terminateWindowsTree(rootPid);
      } catch (error) {
        return {
          status: 'failed',
          rootPid,
          terminatedPids: [],
          remainingPids: inspection.remainingPids.length > 0 ? inspection.remainingPids : [rootPid, ...inspection.descendantPids],
          unverifiedPids: [],
          method: 'windows-verified-tree-kill',
          message: error instanceof Error ? error.message : 'Windows process tree termination failed',
        };
      }
      const remaining = await this.inspectUntilSettled(
        metadata,
        options,
        options.gracefulWaitMs,
        inspection.descendantPids,
      );
      return {
        status: remaining.remainingPids.length > 0 || remaining.unverifiedPids.length > 0 ? 'degraded' : 'completed',
        rootPid,
        terminatedPids,
        remainingPids: remaining.remainingPids,
        unverifiedPids: remaining.unverifiedPids,
        method: 'windows-verified-tree-kill',
      };
    }

    const method = this.selectPosixMethod(inspection);
    const terminatedPids = this.signalPosixTree(rootPid, inspection.descendantPids, method, 'SIGTERM');
    // The grace period is an upper bound, not a fixed cost: a shell that exits
    // on SIGTERM in 3ms should not hold the caller for the whole budget.
    let remaining = await this.inspectUntilSettled(
      metadata,
      options,
      options.gracefulWaitMs,
      inspection.descendantPids,
    );
    if (remaining.remainingPids.length > 0 && remaining.unverifiedPids.length === 0) {
      const forcePids = this.signalPosixTree(rootPid, remaining.remainingPids.filter(pid => pid !== rootPid), method, 'SIGKILL');
      for (const pid of forcePids) {
        if (!terminatedPids.includes(pid)) {
          terminatedPids.push(pid);
        }
      }
      remaining = await this.inspectUntilSettled(
        metadata,
        options,
        options.forceWaitMs,
        inspection.descendantPids,
      );
    }
    return {
      status: remaining.remainingPids.length > 0 || remaining.unverifiedPids.length > 0 ? 'degraded' : 'completed',
      rootPid,
      terminatedPids,
      remainingPids: remaining.remainingPids,
      unverifiedPids: remaining.unverifiedPids,
      method,
    };
  }

  /**
   * @req FR-BGSTAB-046 AC-3
   * lsof reports the physical cwd, while the session's cwd comes from the
   * shell's logical $PWD; on macOS /tmp, /var and /etc are symlinks into
   * /private, so the two differ for the same directory. darwin only: Linux
   * behaviour is left exactly as it was (AC-4).
   */
  private async darwinPhysicalCwdMatches(expected: string, actual: string | null | undefined): Promise<boolean> {
    if (this.platform !== 'darwin' || !actual || !expected) {
      return false;
    }
    try {
      return (await realpath(expected)) === actual;
    } catch {
      return false;
    }
  }

  private skipped(rootPid: number | null, unverifiedPids: number[], message: string): ProcessTreeInspection {
    return {
      status: 'skipped-unverified',
      rootPid,
      verifiedRootPid: null,
      descendantPids: [],
      remainingPids: [],
      unverifiedPids,
      method: 'observe',
      message,
    };
  }

  /**
   * PERF-BGSTAB-013 AC-5/AC-7: check first, wait only if something survived.
   *
   * The wait budget is an upper bound on how long a process is given, not a
   * fixed toll every caller pays. Sleeping it outright charged the toll even
   * when the tree was already gone, which it almost always was:
   *
   * - Windows, after `taskkill /F`: root and both descendants gone 2-7ms later,
   *   6 runs out of 6, zero poll iterations. `/F` grants no grace at all, so
   *   the budget was only ever waiting on the OS to finish the teardown.
   * - Linux, after SIGTERM: `terminate()` measured 753ms end to end, of which
   *   750ms was this sleep and about 3ms was the actual work.
   *
   * Escalation semantics are unchanged: whatever is still there when the budget
   * runs out is what gets reported, and on POSIX that is what gets SIGKILLed.
   */
  private async inspectUntilSettled(
    metadata: SessionProcessMetadata,
    options: TerminateOptions,
    budgetMs: number,
    sampledDescendantPids: number[],
  ): Promise<Pick<ProcessTreeInspection, 'remainingPids' | 'unverifiedPids'>> {
    const deadline = Date.now() + Math.max(0, budgetMs);
    let observed = await this.inspectAfterDelay(metadata, 0, options, sampledDescendantPids);
    let pollMs = TERMINATION_SETTLE_INITIAL_POLL_MS;
    while (
      (observed.remainingPids.length > 0 || observed.unverifiedPids.length > 0)
      && Date.now() < deadline
    ) {
      await delayMs(Math.min(pollMs, deadline - Date.now()));
      observed = await this.inspectAfterDelay(metadata, 0, options, sampledDescendantPids);
      pollMs = Math.min(pollMs * 2, TERMINATION_SETTLE_MAX_POLL_MS);
    }
    return observed;
  }

  private async inspectAfterDelay(
    metadata: SessionProcessMetadata,
    waitMs: number,
    options: TerminateOptions,
    sampledDescendantPids: number[] = [],
  ): Promise<Pick<ProcessTreeInspection, 'remainingPids' | 'unverifiedPids'>> {
    await delayMs(waitMs);
    const after = await this.inspect(metadata, options);
    const mergeSampledDescendants = async (
      remainingPids: number[],
      unverifiedPids: number[],
    ): Promise<Pick<ProcessTreeInspection, 'remainingPids' | 'unverifiedPids'>> => {
      const remaining = [...remainingPids];
      const unverified = [...unverifiedPids];
      for (const pid of sampledDescendantPids) {
        if (remaining.includes(pid) || unverified.includes(pid)) {
          continue;
        }
        try {
          // One-PID liveness only; see `processLivenessProbe` in the deps.
          if (await this.processLivenessProbe(pid)) {
            unverified.push(pid);
          }
        } catch {
          unverified.push(pid);
        }
      }
      return {
        remainingPids: remaining,
        unverifiedPids: unverified,
      };
    };
    if (after.status === 'skipped-unverified') {
      return mergeSampledDescendants([], after.unverifiedPids);
    }
    return mergeSampledDescendants(after.remainingPids, after.unverifiedPids);
  }

  private async terminateWindowsTree(rootPid: number): Promise<number[]> {
    const stdout = await new Promise<string>((resolve, reject) => {
      this.execFileFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', buildWindowsProcessTreeKillScript(rootPid, [process.pid])],
        { windowsHide: true, shell: false, timeout: DEFAULT_PROCESS_INFO_TIMEOUT_MS },
        (error, out) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(String(out));
        },
      );
    });
    // REL-BGSTAB-029: say so when the walk refused a linked process; that is
    // the PID-reuse case the guard exists for.
    const skipped = /skipped=([\d,]+)/.exec(stdout)?.[1];
    if (skipped) {
      console.warn(`[processTreeTerminator] root ${rootPid}: left alone processes linked by a reused or protected pid: ${skipped}`);
    }
    return parseWindowsKilledPids(stdout);
  }

  private selectPosixMethod(inspection: ProcessTreeInspection): ProcessTreeTerminationMethod {
    void inspection;
    return 'posix-leaf-first';
  }

  private signalPosixTree(
    rootPid: number,
    descendantPids: number[],
    method: ProcessTreeTerminationMethod,
    signal: NodeJS.Signals,
  ): number[] {
    if (method === 'posix-process-group' || method === 'wsl-process-group') {
      this.sendSignal(-rootPid, signal);
      return [rootPid];
    }

    const leafFirst = [...descendantPids].reverse();
    for (const pid of leafFirst) {
      this.sendSignal(pid, signal);
    }
    this.sendSignal(rootPid, signal);
    return [...leafFirst, rootPid];
  }

  private sendSignal(pid: number, signal: NodeJS.Signals): void {
    try {
      this.killFn(pid, signal);
    } catch {
      // The process may have exited between inspection and signal delivery.
    }
  }
}
