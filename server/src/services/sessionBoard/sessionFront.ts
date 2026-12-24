// FR-TGS-002 AC-3, FR-DEC-006 AC-3, FR-SBOARD-001 AC-2: what is in front of a terminal, asked of the operating system.
// Linux: the kernel names the process group in front (tpgid). Windows: the processes under the shell, from the process list.
// Elsewhere, and for a WSL shell on Windows, it cannot be asked; there the command line of the shell counts (commandLine).
import { readFileSync } from 'node:fs';
import { descendantsOf, detectAgentFromProcesses, exeName, type AgentKind, type ProcessInfo } from '../agentSession/agentSessionResolver.js';

export interface SessionFront {
  /** relay: a program with another shell behind it. looking: the process list is being read. */
  is: 'shell' | 'program' | 'relay' | 'looking';
  agent: AgentKind | null;
}

const SHELLS: ReadonlySet<string> = new Set(['bash', 'zsh', 'sh', 'dash', 'ash', 'fish', 'ksh', 'csh', 'tcsh', 'nu', 'login', 'pwsh', 'powershell', 'cmd']);
const RELAYS: ReadonlySet<string> = new Set(['ssh', 'mosh', 'mosh-client', 'telnet', 'tmux', 'tmux: client', 'screen', 'docker', 'podman', 'kubectl', 'wsl', 'su', 'sudo', 'script']);
const RUNNERS: ReadonlySet<string> = new Set([...SHELLS, 'node', 'bun', 'deno', 'npm', 'npx', 'python', 'python3']);
const AGENTS: ReadonlySet<string> = new Set(['claude', 'codex', 'hermes', 'opencode']);
const CONSOLE_HOSTS: ReadonlySet<string> = new Set(['conhost', 'openconsole']);
/** A list older than this does not show that it is safe to type. */
const TYPING_LIST_MS = 3_000;
/** For showing; the search for waiting editors reads the list every 20 seconds. */
const SHOWN_LIST_MS = 45_000;
const GROUP_MAX = 100;

const nameOf = ({ name }: ProcessInfo): string => exeName(name.replace(/^-/, ''));
/** Only a program that runs others counts by its arguments: an editor may have a file of that name open. */
const mayBeAgent = (row: ProcessInfo): boolean => AGENTS.has(nameOf(row)) || RUNNERS.has(nameOf(row)) || RUNNERS.has(exeName((row.commandLine ?? '').split(' ')[0]));

function frontOf(rows: readonly ProcessInfo[]): SessionFront {
  const agent = detectAgentFromProcesses(rows.filter(mayBeAgent))?.agent ?? null;
  if (agent) return { is: 'program', agent };
  const programs = rows.map(nameOf).filter((name) => !SHELLS.has(name) && !CONSOLE_HOSTS.has(name));
  return { is: programs.length === 0 ? 'shell' : programs.some((name) => RELAYS.has(name)) ? 'relay' : 'program', agent: null };
}

interface LinuxProcess extends ProcessInfo { group: number; groupInFront: number }

function procFile(file: string): string {
  try {
    return readFileSync('/proc/' + file, 'utf8');
  } catch {
    return ''; // the process has ended
  }
}

function linuxProcess(pid: number): LinuxProcess | null {
  const stat = procFile(`${pid}/stat`);
  const end = stat.lastIndexOf(')');
  if (end < 0) return null;
  const [, ppid, group, , , groupInFront] = stat.slice(end + 2).split(' ').map(Number);
  return { pid, ppid, name: stat.slice(stat.indexOf('(') + 1, end), commandLine: procFile(`${pid}/cmdline`).split('\0').join(' ').trim(), group, groupInFront };
}

function frontOnLinux(shellPid: number): SessionFront | undefined {
  const shell = linuxProcess(shellPid);
  if (!shell || !(shell.groupInFront > 0)) return undefined;
  const leader = linuxProcess(shell.groupInFront);
  const seen = leader && frontOf([leader]);
  if (seen?.agent) return seen;
  const rows: ProcessInfo[] = leader ? [leader] : [];
  const parents = [leader?.pid ?? shellPid];
  for (let index = 0; index < parents.length && index < GROUP_MAX; index += 1) {
    for (const pid of procFile(`${parents[index]}/task/${parents[index]}/children`).split(' ').filter(Boolean).map(Number)) {
      const child = linuxProcess(pid);
      if (child?.group === shell.groupInFront) rows.push(child);
      if (child && (child.group === shell.groupInFront || !leader)) parents.push(pid);
    }
  }
  return rows.length > 0 ? frontOf(rows) : undefined;
}

export interface SessionFrontReaderDeps {
  listProcesses: () => Promise<ProcessInfo[]>;
  /** A list that a text waited for has come. */
  onLooked?: () => void;
  platform?: NodeJS.Platform;
  now?: () => number;
}

export class SessionFrontReader {
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private list: { at: number; processes: readonly ProcessInfo[] | null } | null = null;
  private looking = false;
  private readonly commandLines = new Map<string, { line: string; prompt: number }>();

  constructor(private readonly deps: SessionFrontReaderDeps) {
    this.platform = deps.platform ?? process.platform;
    this.now = deps.now ?? Date.now;
  }

  /** For showing; undefined when it cannot be told. shellPid: null for a shell the operating system here does not see. */
  read(shellPid: number | null): SessionFront | undefined {
    if (shellPid === null) return undefined;
    if (this.platform === 'linux') return frontOnLinux(shellPid);
    if (this.platform !== 'win32') return undefined;
    const front = this.inList(shellPid, SHOWN_LIST_MS);
    // An agent may have started since the list was read.
    return front?.is === 'shell' && !this.isListNew() ? undefined : front;
  }

  /** As it is now, for typing: 'looking' until a new process list has come. */
  readForTyping(shellPid: number | null): SessionFront | undefined {
    if (shellPid === null || this.platform !== 'win32') return this.read(shellPid);
    if (this.isListNew()) return this.inList(shellPid, TYPING_LIST_MS);
    void this.look();
    return { is: 'looking', agent: null };
  }

  /** Reads the process list, and keeps it for the questions here. */
  readonly listProcesses = async (): Promise<ProcessInfo[]> => {
    const processes = await this.deps.listProcesses();
    this.list = { at: this.now(), processes };
    return processes;
  };

  /**
   * The command line the shell is in. The server knows the last line typed, which may have gone to the program in front;
   * the first one seen since the last prompt is that of the shell. prompt: the time of that prompt.
   */
  commandLine(sessionId: string, lastTyped: string | null, prompt: number): string | null {
    if (lastTyped === null) {
      this.commandLines.delete(sessionId);
      return null;
    }
    const known = this.commandLines.get(sessionId);
    if (known?.prompt === prompt) return known.line;
    this.commandLines.set(sessionId, { line: lastTyped, prompt });
    return lastTyped;
  }

  private isListNew(): boolean {
    return this.list !== null && this.now() - this.list.at <= TYPING_LIST_MS;
  }

  private inList(shellPid: number, maxAgeMs: number): SessionFront | undefined {
    const { list } = this;
    if (!list?.processes || this.now() - list.at > maxAgeMs) return undefined;
    return frontOf(descendantsOf(shellPid, list.processes));
  }

  private async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    await this.listProcesses().catch((error) => {
      console.warn('[SessionFront] the process list could not be read:', error instanceof Error ? error.message : error);
      this.list = { at: this.now(), processes: null };
    });
    this.looking = false;
    this.deps.onLooked?.();
  }
}
