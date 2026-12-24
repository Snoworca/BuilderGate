// FR-TGS-002 AC-3: the processes of the running WSL distributions, read from a Windows server, which does not list them.
// Read-only: nothing here signals a process, and a distribution that is not running is not started.
import { execFile } from 'node:child_process';
import { parseRunningDistros } from '../usage/usageSources.js';
import type { ProcessInfo } from './agentSessionResolver.js';

/** In the environment of every shell the server starts: the id of its session. WSL has no other tie to the tab. */
export const TERMINAL_ID_ENV = 'BUILDERGATE_TERMINAL_ID';

export interface TerminalProcess extends ProcessInfo {
  group: number;
  /** The process group in front of its terminal. */
  groupInFront: number;
  /** 0: it has no terminal. */
  tty: number;
  /** In clock ticks since the start of the system. */
  startedAt: number;
  /** Its output goes to a terminal; what an agent runs in the background has the terminal of the agent, but writes to a pipe. */
  onTerminal?: true;
  terminalId?: string;
}

// @req FR-TGS-002 AC-3
/** WSLENV names what wsl.exe hands on; the shells get it from the environment of the server. */
export function forwardTerminalIdToWsl(env: Record<string, string | undefined>): void {
  const names = (env.WSLENV ?? '').split(':').filter(Boolean);
  if (!names.includes(TERMINAL_ID_ENV)) env.WSLENV = [...names, TERMINAL_ID_ENV].join(':');
}

/** The content of /proc/<pid>/stat; the name in it may hold spaces and brackets. */
export function parseProcStat(stat: string): Omit<TerminalProcess, 'commandLine' | 'terminalId' | 'onTerminal'> | null {
  const end = stat.lastIndexOf(')');
  if (end < 0) return null;
  const fields = stat.slice(end + 2).split(' ').map(Number);
  const [, ppid, group, , tty, groupInFront] = fields;
  return { pid: Number.parseInt(stat, 10), ppid, name: stat.slice(stat.indexOf('(') + 1, end), group, groupInFront, tty, startedAt: fields[19] };
}

/** What /proc/<pid>/fd/1 points to. */
export const isTerminalFile = (file: string): boolean => /^\/dev\/(?:pts\/|tty|console)/.test(file);

export const commandLineOf = (cmdline: string): string => cmdline.split('\0').join(' ').trim();

/** Whole files at once instead of a loop over the processes, which would start several programs for each. */
export const WSL_PROCESSES_SCRIPT = `echo @env; grep -zaH ^${TERMINAL_ID_ENV}= /proc/[0-9]*/environ 2>/dev/null; `
  + 'echo; echo @stat; cat /proc/[0-9]*/stat 2>/dev/null; echo @cmd; grep -aH ^ /proc/[0-9]*/cmdline 2>/dev/null; '
  + 'echo; echo @out; ls -l /proc/[0-9]*/fd/1 2>/dev/null; exit 0';

export function parseWslProcesses(output: string): TerminalProcess[] {
  const [environments, rest = ''] = output.split('\n@stat\n');
  const [stats, afterStats = ''] = rest.split('@cmd\n');
  const [commands, outputs = ''] = afterStats.split('\n@out\n');
  const ids = new Map([...environments.matchAll(/\/proc\/(\d+)\/environ:[^=]+=([^\0]*)\0/g)].map(([, pid, id]) => [Number(pid), id]));
  const commandLines = new Map([...commands.matchAll(/^\/proc\/(\d+)\/cmdline:(.*)$/gm)].map(([, pid, line]) => [Number(pid), commandLineOf(line)]));
  const onTerminal = new Set([...outputs.matchAll(/ \/proc\/(\d+)\/fd\/1 -> (.*)$/gm)].flatMap(([, pid, file]) => (isTerminalFile(file) ? [Number(pid)] : [])));
  return stats.split('\n').flatMap((line) => {
    const process = parseProcStat(line);
    if (!process) return [];
    const terminalId = ids.get(process.pid);
    return [{ ...process, commandLine: commandLines.get(process.pid) ?? '', ...(onTerminal.has(process.pid) ? { onTerminal: true as const } : {}), ...(terminalId ? { terminalId } : {}) }];
  });
}

const runWsl = (args: string[]): Promise<Buffer> => new Promise((resolve, reject) => {
  execFile('wsl.exe', args, { encoding: 'buffer', timeout: 8000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
    if (error) reject(error);
    else resolve(stdout);
  });
});

// @req FR-TGS-002 AC-3
/** The processes of each running distribution; it fails when none of them could be read. */
export async function readWslProcesses(run: (args: string[]) => Promise<Buffer> = runWsl): Promise<TerminalProcess[][]> {
  // Docker's own distributions run no shell of a tab.
  const distros = parseRunningDistros(await run(['-l', '--running', '-q'])).filter((name) => !name.startsWith('docker-desktop'));
  const reads = await Promise.allSettled(distros.map((name) => run(['-d', name, '-e', 'sh', '-c', WSL_PROCESSES_SCRIPT])));
  const read = reads.flatMap((one) => (one.status === 'fulfilled' ? [parseWslProcesses(one.value.toString('utf8'))] : []));
  const failed = reads.find((one) => one.status === 'rejected');
  if (failed && read.length === 0) throw failed.reason;
  return read;
}
