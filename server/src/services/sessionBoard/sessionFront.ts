// FR-TGS-002 AC-3, FR-DEC-006 AC-3, FR-SBOARD-001 AC-2: what is in front of a terminal, asked of the operating system.
// Linux, also inside WSL: the kernel names the process group in front (tpgid). Windows: the processes under the shell, from
// the process list. Elsewhere, and when WSL cannot be read, the command line of the shell counts (commandLine).
import { readFileSync } from 'node:fs';
import { descendantsOf, detectAgentFromProcesses, exeName, type ProcessInfo } from '../agentSession/agentSessionResolver.js';
import { RUNNERS, runsProgram, SHELLS } from '../agentSession/commandProgram.js';
import { commandLineOf, parseProcStat, type TerminalProcess } from '../agentSession/wslProcesses.js';

export interface SessionFront {
  /** relay: a program with another shell behind it. looking: the process list is being read. */
  is: 'shell' | 'program' | 'relay' | 'looking';
  /** Of our four kinds, or the program that the tab was opened with. */
  agent: string | null;
}

const RELAYS: ReadonlySet<string> = new Set(['ssh', 'mosh', 'mosh-client', 'telnet', 'tmux', 'tmux: client', 'screen', 'docker', 'podman', 'kubectl', 'wsl', 'su', 'sudo', 'script']);
const AGENTS: ReadonlySet<string> = new Set(['claude', 'codex', 'hermes', 'opencode']);
const CONSOLE_HOSTS: ReadonlySet<string> = new Set(['conhost', 'openconsole']);
/** A list older than this does not show that it is safe to type. */
const TYPING_LIST_MS = 3_000;
/** For showing; the search for waiting editors reads the list every 20 seconds. */
const SHOWN_LIST_MS = 45_000;
/** Nothing else reads WSL regularly, so showing a tab with WSL behind it does. */
const SHOWN_WSL_EVERY_MS = 20_000;
const GROUP_MAX = 100;
const PAUSE_PER_READ = 3;

const nameOf = ({ name }: ProcessInfo): string => exeName(name.replace(/^-/, ''));
/** Only a program that runs others counts by its arguments: an editor may have a file of that name open. */
const mayBeAgent = (row: ProcessInfo): boolean => AGENTS.has(nameOf(row)) || RUNNERS.has(nameOf(row)) || RUNNERS.has(exeName((row.commandLine ?? '').split(' ')[0]));

function frontOf(rows: readonly ProcessInfo[], own: readonly string[]): SessionFront {
  const agent = detectAgentFromProcesses(rows.filter(mayBeAgent))?.agent ?? own.find((program) => rows.some((row) => runsProgram(row, program)));
  if (agent) return { is: 'program', agent };
  const programs = rows.map(nameOf).filter((name) => !SHELLS.has(name) && !CONSOLE_HOSTS.has(name));
  return { is: programs.length === 0 ? 'shell' : programs.some((name) => RELAYS.has(name)) ? 'relay' : 'program', agent: null };
}

function procFile(file: string): string {
  try {
    return readFileSync('/proc/' + file, 'utf8');
  } catch {
    return ''; // the process has ended
  }
}

function linuxProcess(pid: number): TerminalProcess | null {
  const process = parseProcStat(procFile(`${pid}/stat`));
  return process && { ...process, commandLine: commandLineOf(procFile(`${pid}/cmdline`)) };
}

/** The group is named after its first process, which is what was started. */
function frontOfGroup(group: number, rows: readonly ProcessInfo[], own: readonly string[]): SessionFront | undefined {
  if (rows.length === 0) return undefined;
  const leader = rows.filter(({ pid }) => pid === group);
  return leader.length > 0 && frontOf(leader, own).agent ? frontOf(leader, own) : frontOf(rows, own);
}

function frontOnLinux(shellPid: number, own: readonly string[]): SessionFront | undefined {
  const shell = linuxProcess(shellPid);
  if (!shell || !(shell.groupInFront > 0)) return undefined;
  const leader = linuxProcess(shell.groupInFront);
  const rows: ProcessInfo[] = leader ? [leader] : [];
  const parents = [leader?.pid ?? shellPid];
  for (let index = 0; index < parents.length && index < GROUP_MAX; index += 1) {
    for (const pid of procFile(`${parents[index]}/task/${parents[index]}/children`).split(' ').filter(Boolean).map(Number)) {
      const child = linuxProcess(pid);
      if (child?.group === shell.groupInFront) rows.push(child);
      if (child && (child.group === shell.groupInFront || !leader)) parents.push(pid);
    }
  }
  return frontOfGroup(shell.groupInFront, rows, own);
}

/** Everything started in the shell has its id too, also in a terminal of its own (tmux), so the first one counts. */
function frontInDistribution(rows: readonly TerminalProcess[], { id, programs = [] }: TerminalRef): SessionFront | undefined {
  const own = rows.filter((row) => row.terminalId === id && row.tty !== 0);
  const pids = new Set(own.map(({ pid }) => pid));
  const [shell] = own.filter(({ ppid }) => !pids.has(ppid)).sort((a, b) => a.startedAt - b.startedAt);
  if (!shell || !(shell.groupInFront > 0)) return undefined;
  return frontOfGroup(shell.groupInFront, rows.filter(({ group, tty }) => group === shell.groupInFront && tty === shell.tty), programs);
}

/** One slow read shared by all who ask, kept with its time. */
class SharedRead<T> {
  private last: { at: number; tookMs: number; value: T | null } | null = null;
  private running: Promise<T> | null = null;
  private wanted = false;

  constructor(private readonly deps: { name: string; read: () => Promise<T>; now: () => number; wait: (ms: number) => Promise<void>; onLooked: () => void }) {}

  isNew(): boolean {
    return this.last !== null && this.deps.now() - this.last.at <= TYPING_LIST_MS;
  }

  /** Whether it was new when the other read began. */
  wasNewFor(other: SharedRead<unknown>): boolean {
    return this.last !== null && other.last !== null && this.last.at >= other.last.at - other.last.tookMs - TYPING_LIST_MS;
  }

  /** undefined when it was not read lately, or could not be. */
  value(maxAgeMs: number): T | undefined {
    return this.last !== null && this.deps.now() - this.last.at <= maxAgeMs ? this.last.value ?? undefined : undefined;
  }

  readonly read = (): Promise<T> => {
    this.running ??= this.readNow().finally(() => { this.running = null; });
    return this.running;
  };

  private async readNow(): Promise<T> {
    const from = this.deps.now();
    const keep = (value: T | null) => { this.last = { at: this.deps.now(), tookMs: this.deps.now() - from, value }; };
    try {
      const value = await this.deps.read();
      keep(value);
      return value;
    } catch (error) {
      keep(null);
      throw error;
    }
  }

  /** onLooked follows. A text held for long asks again and again, so a slow read is followed by a pause. */
  async want(): Promise<void> {
    if (this.wanted) return;
    this.wanted = true;
    const { last } = this;
    const pauseMs = last === null ? 0 : last.at + last.tookMs * PAUSE_PER_READ - this.deps.now();
    if (pauseMs > 0 && !this.running) await this.deps.wait(pauseMs);
    await this.readOrWarn();
    this.wanted = false;
    this.deps.onLooked();
  }

  /** Reads again when that was not done for this long. */
  keepWithin(ageMs: number): void {
    if (!this.running && !this.wanted && (this.last === null || this.deps.now() - this.last.at >= ageMs)) void this.readOrWarn();
  }

  private readonly readOrWarn = (): Promise<unknown> =>
    this.read().catch((error) => console.warn(`[SessionFront] ${this.deps.name} could not be read:`, error instanceof Error ? error.message : error));
}

/** The terminal of a session. */
export interface TerminalRef {
  /** Of its shell, or of wsl.exe. */
  pid: number | null;
  /** TERMINAL_ID_ENV in its environment. */
  id: string;
  inWsl: boolean;
  /** An agent of another name than our four kinds is known by one of these. */
  programs?: readonly string[];
}

export interface SessionFrontReaderDeps {
  listProcesses: () => Promise<ProcessInfo[]>;
  /** The processes of each running WSL distribution. */
  readWslProcesses?: () => Promise<TerminalProcess[][]>;
  /** What a text waited for has been read. */
  onLooked?: () => void;
  platform?: NodeJS.Platform;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

const LOOKING: SessionFront = { is: 'looking', agent: null };

export class SessionFrontReader {
  private readonly platform: NodeJS.Platform;
  private readonly list: SharedRead<ProcessInfo[]>;
  private readonly wsl: SharedRead<TerminalProcess[][]>;
  private readonly commandLines = new Map<string, { line: string; prompt: number }>();
  /** Reads the process list, and keeps it for the questions here. */
  readonly listProcesses: () => Promise<ProcessInfo[]>;

  constructor({ listProcesses, readWslProcesses = async () => [], onLooked = () => {}, platform = process.platform, now = Date.now,
    wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }) }: SessionFrontReaderDeps) {
    this.platform = platform;
    this.list = new SharedRead({ name: 'the process list', read: listProcesses, now, wait, onLooked });
    this.wsl = new SharedRead({ name: 'WSL', read: readWslProcesses, now, wait, onLooked });
    this.listProcesses = this.list.read;
  }

  /** For showing, from what was read lately; undefined when it cannot be told. */
  read(terminal: TerminalRef): SessionFront | undefined {
    if (this.platform === 'linux') return terminal.pid === null ? undefined : frontOnLinux(terminal.pid, terminal.programs ?? []);
    if (this.platform !== 'win32') return undefined;
    const inWsl = this.frontInWsl(terminal, SHOWN_LIST_MS);
    const listed = this.frontInList(terminal, SHOWN_LIST_MS);
    const front = terminal.inWsl ? inWsl : listed?.front;
    if (terminal.inWsl || (listed?.throughWsl && front?.is === 'relay')) this.wsl.keepWithin(SHOWN_WSL_EVERY_MS);
    const shown = front?.is === 'relay' ? inWsl ?? front : front;
    // An agent may have started since.
    return shown?.is === 'shell' && !(terminal.inWsl ? this.wsl : this.list).isNew() ? undefined : shown;
  }

  // @req FR-TGS-002 AC-3
  /** As it is now, for typing: 'looking' until it was read again. */
  readForTyping(terminal: TerminalRef): SessionFront | undefined {
    if (this.platform !== 'win32') return this.read(terminal);
    const inWsl = this.frontInWsl(terminal, TYPING_LIST_MS);
    if (terminal.inWsl) return this.wsl.isNew() ? inWsl : this.look(this.wsl);
    // An agent in Windows may have started a server with wsl, so WSL is asked only when the list shows none.
    const listed = this.frontInList(terminal, SHOWN_LIST_MS);
    const behindWsl = listed?.throughWsl === true && listed.front.agent === null;
    if (!this.list.isNew() && !(behindWsl && this.wsl.isNew() && this.list.wasNewFor(this.wsl))) return this.look(this.list);
    if (!behindWsl) return listed?.front;
    if (!this.wsl.isNew()) return this.look(this.wsl);
    return inWsl ?? (this.wsl.value(TYPING_LIST_MS) ? listed.front : undefined);
  }

  private look(source: SharedRead<unknown>): SessionFront {
    void source.want();
    return LOOKING;
  }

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

  private frontInWsl(terminal: TerminalRef, maxAgeMs: number): SessionFront | undefined {
    for (const rows of this.wsl.value(maxAgeMs) ?? []) {
      const front = frontInDistribution(rows, terminal);
      if (front) return front;
    }
    return undefined;
  }

  private frontInList({ pid, programs = [] }: TerminalRef, maxAgeMs: number): { front: SessionFront; throughWsl: boolean } | undefined {
    const processes = this.list.value(maxAgeMs);
    if (!processes || pid === null) return undefined;
    const rows = descendantsOf(pid, processes);
    return { front: frontOf(rows, programs), throughWsl: rows.some((row) => nameOf(row) === 'wsl') };
  }
}
