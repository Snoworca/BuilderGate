// The OS process table, read once per save so a tab's agent can be found
// under its PTY shell (FR-AITUI-006 AC-1). Read-only: nothing here signals
// or stops a process.

import { execFile } from 'node:child_process';
import type { ProcessInfo } from './agentSessionResolver.js';

const WINDOWS_QUERY = [
  'Get-CimInstance Win32_Process |',
  'Select-Object ProcessId,ParentProcessId,Name,CommandLine,',
  "@{n='Created';e={ if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 } }} |",
  'ConvertTo-Json -Compress -Depth 2',
].join(' ');

export function parseWindowsProcessJson(text: string): ProcessInfo[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as unknown;
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const out: ProcessInfo[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const pid = Number(record.ProcessId);
    const ppid = Number(record.ParentProcessId);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const created = Number(record.Created);
    out.push({
      pid,
      ppid,
      name: String(record.Name ?? ''),
      ...(created > 0 ? { createdAtMs: created } : {}),
      ...(typeof record.CommandLine === 'string' ? { commandLine: record.CommandLine } : {}),
    });
  }
  return out;
}

/**
 * A ps `etime` value (`[[dd-]hh:]mm:ss`) in seconds. Linux procps and BSD ps
 * (macOS) both print it; `etimes` exists only in procps (#487).
 */
export function parseEtime(value: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value);
  if (!match) return undefined;
  const [, days = '0', hours = '0', minutes, seconds] = match;
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

/**
 * `ps -eo pid=,comm=`. `comm` is the last column so macOS prints it whole: a
 * full path that may contain spaces, cut to 16 characters in any other column.
 */
export function parsePsCommandNames(text: string): Map<number, string> {
  const names = new Map<number, string>();
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    if (match) names.set(Number(match[1]), match[2]);
  }
  return names;
}

/** `ps -eo pid=,ppid=[,pgid=,tpgid=],etime=,args=`, named from {@link parsePsCommandNames}. */
export function parsePsOutput(text: string, nowMs: number, names: ReadonlyMap<number, string> = new Map()): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)\s+(-?\d+)\s+)?(\S+)\s*(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const elapsedSeconds = parseEtime(match[5]);
    const commandLine = match[6];
    out.push({
      pid,
      ppid: Number(match[2]),
      ...(match[3] === undefined ? {} : { group: Number(match[3]), groupInFront: Number(match[4]) }),
      ...(elapsedSeconds === undefined ? {} : { createdAtMs: nowMs - elapsedSeconds * 1000 }),
      name: names.get(pid) ?? commandLine.split(/\s+/)[0] ?? '',
      commandLine,
    });
  }
  return out;
}

type RunCommand = (file: string, args: string[], timeoutMs: number) => Promise<string>;

export interface ListProcessesOptions {
  platform?: NodeJS.Platform;
  run?: RunCommand;
  now?: () => number;
}

function runCommand(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function listWindowsProcesses(run: RunCommand): Promise<ProcessInfo[]> {
  const stdout = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], 20_000);
  return parseWindowsProcessJson(stdout);
}

// @req FR-TGS-002 AC-9
/** Only macOS is asked for the process groups: Linux reads them from /proc when it needs them. */
async function listPsProcesses(run: RunCommand, now: () => number, withGroups: boolean): Promise<ProcessInfo[]> {
  const [names, table] = await Promise.all([
    run('ps', ['-eo', 'pid=,comm='], 10_000),
    run('ps', ['-eo', withGroups ? 'pid=,ppid=,pgid=,tpgid=,etime=,args=' : 'pid=,ppid=,etime=,args='], 10_000),
  ]);
  return parsePsOutput(table, now(), parsePsCommandNames(names));
}

export async function listProcesses(options: ListProcessesOptions = {}): Promise<ProcessInfo[]> {
  const run = options.run ?? runCommand;
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    return listWindowsProcesses(run);
  } else {
    return listPsProcesses(run, options.now ?? Date.now, platform === 'darwin');
  }
}
