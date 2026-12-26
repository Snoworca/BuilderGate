// FR-TGS-002 AC-3, FR-DEC-006 AC-3, FR-SBOARD-001 AC-2: what is in front of a terminal, asked of the operating system.
// Linux, also inside WSL: the kernel names the process group in front (tpgid). Windows: the processes under the shell, from
// the process list. macOS: the process list too, which names the group in front there. Elsewhere, and when WSL cannot be
// read, the command line of the shell counts (commandLine).
import { readFileSync, readlinkSync } from 'node:fs';
import { descendantsOf, detectAgentFromProcesses, exeName, type ProcessInfo } from '../agentSession/agentSessionResolver.js';
import { RUNNERS, runsProgram, SHELLS } from '../agentSession/commandProgram.js';
import { pidsOnTerminal } from '../agentSession/terminalOutputs.js';
import { commandLineOf, isTerminalFile, parseProcStat, type TerminalProcess } from '../agentSession/wslProcesses.js';

export interface SessionFront {
  /** relay: a program with another shell behind it. looking: the process list is being read. */
  is: 'shell' | 'program' | 'relay' | 'looking';
  /** Of our four kinds, or the program that the tab was opened with. */
  agent: string | null;
  /** The program is an editor or a pager, also one that an agent opened and waits for. */
  editor?: true;
}

const RELAYS: ReadonlySet<string> = new Set(['ssh', 'mosh', 'mosh-client', 'telnet', 'tmux', 'tmux: client', 'screen', 'docker', 'podman', 'kubectl', 'wsl', 'su', 'sudo', 'script']);
const AGENTS: ReadonlySet<string> = new Set(['claude', 'codex', 'hermes', 'opencode']);
/** They take every key while an agent that opened them waits. */
const EDITORS: ReadonlySet<string> = new Set(['vi', 'vim', 'vim.basic', 'vim.tiny', 'nvim', 'nano', 'pico', 'emacs', 'emacsclient', 'hx', 'helix', 'micro', 'joe', 'mcedit', 'editor', 'less', 'more', 'most', 'pager']);
const CONSOLE_HOSTS: ReadonlySet<string> = new Set(['conhost', 'openconsole']);
/** A list older than this does not show that it is safe to type. */
const TYPING_LIST_MS = 3_000;
/** For showing; the search for waiting editors reads the list every 20 seconds. */
const SHOWN_LIST_MS = 45_000;
/** Nothing else reads WSL regularly, so showing a tab with WSL behind it does. */
const SHOWN_WSL_EVERY_MS = 20_000;
/** On macOS the list takes some ten milliseconds, so showing a tab keeps it new. */
const SHOWN_MACOS_EVERY_MS = 3_000;
const GROUP_MAX = 100;
const REST_PER_READ = 3;
/** Where another program is in front, that seldom changes soon. */
const OTHER_PROGRAM_REST_MS = 60_000;
/** What was not asked for so long is a new request. */
const REQUEST_ENDS_MS = 60_000;

const nameOf = ({ name }: ProcessInfo): string => exeName(name.replace(/^-/, ''));
/** Only a program that runs others counts by its arguments: an editor may have a file of that name open. */
const mayBeAgent = (row: ProcessInfo): boolean => AGENTS.has(nameOf(row)) || RUNNERS.has(nameOf(row)) || RUNNERS.has(exeName((row.commandLine ?? '').split(' ')[0]));

function frontOf(rows: readonly ProcessInfo[], own: readonly string[]): SessionFront {
  const agent = detectAgentFromProcesses(rows.filter(mayBeAgent))?.agent ?? own.find((program) => rows.some((row) => runsProgram(row, program)));
  if (agent) return { is: 'program', agent };
  const programs = rows.map(nameOf).filter((name) => !SHELLS.has(name) && !CONSOLE_HOSTS.has(name));
  // On Windows nothing tells which of several programs has the terminal; git opens a pager for what it shows.
  if (programs.some((name) => EDITORS.has(name)) && programs.every((name) => EDITORS.has(name) || name === 'git')) return { is: 'program', agent: null, editor: true };
  return { is: programs.length === 0 ? 'shell' : programs.some((name) => RELAYS.has(name)) ? 'relay' : 'program', agent: null };
}

function fromProc(read: () => string): string {
  try {
    return read();
  } catch {
    return ''; // the process has ended, or is another user's
  }
}

const procFile = (file: string): string => fromProc(() => readFileSync('/proc/' + file, 'utf8'));

function linuxProcess(pid: number): TerminalProcess | null {
  const process = parseProcStat(procFile(`${pid}/stat`));
  return process && {
    ...process, commandLine: commandLineOf(procFile(`${pid}/cmdline`)),
    ...(isTerminalFile(fromProc(() => readlinkSync(`/proc/${pid}/fd/1`))) ? { onTerminal: true as const } : {}),
  };
}

type GroupProcess = ProcessInfo & Pick<TerminalProcess, 'onTerminal'>;

// @req FR-MSG-004 AC-1 FR-TGS-002 AC-3
/** The group is named after its first process, which is what was started; an editor that it opened is in front of it. */
function frontOfGroup(group: number, rows: readonly GroupProcess[], own: readonly string[]): SessionFront | undefined {
  if (rows.length === 0) return undefined;
  if (rows.some((row) => row.onTerminal && EDITORS.has(nameOf(row)))) return { is: 'program', agent: null, editor: true };
  const leader = rows.filter(({ pid }) => pid === group);
  return leader.length > 0 && frontOf(leader, own).agent ? frontOf(leader, own) : frontOf(rows, own);
}

function frontOnLinux(shellPid: number, own: readonly string[]): SessionFront | undefined {
  const shell = linuxProcess(shellPid);
  if (!shell || !(shell.groupInFront > 0)) return undefined;
  const leader = linuxProcess(shell.groupInFront);
  const rows: TerminalProcess[] = leader ? [leader] : [];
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

/** macOS names a script after the shell that runs it, Linux after its file. */
function namedAsScript(row: GroupProcess): GroupProcess {
  const script = SHELLS.has(nameOf(row)) ? /^\S+\s+([^-\s]\S*)/.exec(row.commandLine ?? '')?.[1] : undefined;
  return script ? { ...row, name: script } : row;
}

// @req FR-TGS-002 AC-9
/** On macOS the list has the process groups. */
function frontInGroups(shellPid: number, processes: readonly GroupProcess[], own: readonly string[]): SessionFront | undefined {
  const group = processes.find(({ pid }) => pid === shellPid)?.groupInFront ?? 0;
  return group > 0 ? frontOfGroup(group, processes.filter((row) => row.group === group).map(namedAsScript), own) : undefined;
}

// @req FR-TGS-002 AC-9
/** Marks the editors that another program in front opened on its terminal. When that cannot be told, they count: they would take what is typed. */
async function withEditorsOnTerminal(processes: ProcessInfo[], outputs: PidsOnTerminal): Promise<GroupProcess[]> {
  const editors = processes.filter((row) => row.group !== undefined && row.group === row.groupInFront && row.pid !== row.group && EDITORS.has(nameOf(row))).map(({ pid }) => pid);
  if (editors.length === 0) return processes;
  const onTerminal = await outputs(editors).catch(() => new Set(editors));
  return processes.map((row) => (onTerminal.has(row.pid) ? { ...row, onTerminal: true as const } : row));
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
  private last: { at: number; tookMs: number; value: T | null; count: number } | null = null;
  /** Of the reads started so far. */
  started = 0;
  private running: Promise<T> | null = null;
  /** When a read is due that somebody waits for. */
  private dueAt: number | null = null;

  constructor(private readonly deps: { name: string; read: () => Promise<T>; now: () => number; wait: (ms: number) => Promise<void>; onLooked: () => void }) {}

  /** after: the count of `started` past which a read must have begun. */
  isNew(after = 0): boolean {
    return this.last !== null && this.last.count > after && this.deps.now() - this.last.at <= TYPING_LIST_MS;
  }

  /** Whether it was new when the other read began. */
  wasNewFor(other: SharedRead<unknown>, after = 0): boolean {
    return this.last !== null && this.last.count > after && other.last !== null && this.last.at >= other.last.at - other.last.tookMs - TYPING_LIST_MS;
  }

  /** undefined when it was not read lately, or could not be. */
  value(maxAgeMs: number): T | undefined {
    return this.last !== null && this.deps.now() - this.last.at <= maxAgeMs ? this.last.value ?? undefined : undefined;
  }

  readonly read = (): Promise<T> => {
    this.running ??= this.readNow().finally(() => {
      this.running = null;
      if (this.dueAt === null) return;
      this.dueAt = null;
      this.deps.onLooked();
    });
    return this.running;
  };

  private async readNow(): Promise<T> {
    const from = this.deps.now();
    this.started += 1;
    const count = this.started;
    const keep = (value: T | null) => { this.last = { at: this.deps.now(), tookMs: this.deps.now() - from, value, count }; };
    try {
      const value = await this.deps.read();
      keep(value);
      return value;
    } catch (error) {
      keep(null);
      throw error;
    }
  }

  // @req FR-MSG-004 AC-9
  /**
   * onLooked follows the next read, whoever asked for it. A text held for long asks again and again, so its reads rest for
   * some times the length of the last one; restMs null: read at once.
   */
  want(restMs: number | null): void {
    const { last } = this;
    const due = last === null || restMs === null ? this.deps.now() : last.at + Math.max(last.tookMs * REST_PER_READ, restMs);
    if (this.running || due <= this.deps.now()) {
      this.dueAt = due;
      if (!this.running) void this.readOrWarn();
    } else if (this.dueAt === null || due < this.dueAt) {
      this.dueAt = due;
      void this.deps.wait(due - this.deps.now()).then(() => { if (this.dueAt === due) void this.readOrWarn(); });
    }
  }

  /** Reads again when that was not done for this long. */
  keepWithin(ageMs: number): void {
    if (!this.running && (this.last === null || this.deps.now() - this.last.at >= ageMs)) void this.readOrWarn();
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
  /** An agent may be in front in a moment, so another program there does not make the looks rarer. */
  soon?: boolean;
}

/** Of these processes, those that write to a terminal. */
type PidsOnTerminal = (pids: readonly number[]) => Promise<ReadonlySet<number>>;

export interface SessionFrontReaderDeps {
  listProcesses: () => Promise<ProcessInfo[]>;
  /** The processes of each running WSL distribution. */
  readWslProcesses?: () => Promise<TerminalProcess[][]>;
  /** Asked on macOS only. */
  pidsOnTerminal?: PidsOnTerminal;
  /** What a text waited for has been read. */
  onLooked?: () => void;
  platform?: NodeJS.Platform;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

const LOOKING: SessionFront = { is: 'looking', agent: null };
const isOtherProgram = (front: SessionFront | undefined): boolean => front !== undefined && front.agent === null && front.is !== 'shell';

export class SessionFrontReader {
  private readonly platform: NodeJS.Platform;
  /** The process list tells what is in front. */
  private readonly usesList: boolean;
  private readonly list: SharedRead<ProcessInfo[]>;
  private readonly wsl: SharedRead<TerminalProcess[][]>;
  private readonly commandLines = new Map<string, { line: string; prompt: number }>();
  /** The terminals into which a text is to be typed, with what the last look said. */
  private readonly requests = new Map<string, { askedAt: number; answered: boolean; isNew?: boolean; front?: SessionFront }>();
  /** The reads that had begun when askAnew was called. */
  private readonly anewAfter = new Map<string, { list: number; wsl: number }>();
  /** The reads that had begun when a text was last typed into a terminal: they tell nothing of what it did. */
  private readonly typedAfter = new Map<string, { list: number; wsl: number }>();
  private readonly now: () => number;
  /** Reads the process list, and keeps it for the questions here. */
  readonly listProcesses: () => Promise<ProcessInfo[]>;

  constructor({ listProcesses, readWslProcesses = async () => [], pidsOnTerminal: outputs = pidsOnTerminal, onLooked = () => {}, platform = process.platform, now = Date.now,
    wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }) }: SessionFrontReaderDeps) {
    this.platform = platform;
    this.usesList = platform === 'win32' || platform === 'darwin';
    this.now = now;
    this.list = new SharedRead({ name: 'the process list', read: platform === 'darwin' ? async () => withEditorsOnTerminal(await listProcesses(), outputs) : listProcesses, now, wait, onLooked });
    this.wsl = new SharedRead({ name: 'WSL', read: readWslProcesses, now, wait, onLooked });
    this.listProcesses = this.list.read;
  }

  /** For showing, from what was read lately; undefined when it cannot be told. */
  read(terminal: TerminalRef): SessionFront | undefined {
    if (this.platform === 'linux') return terminal.pid === null ? undefined : frontOnLinux(terminal.pid, terminal.programs ?? []);
    if (!this.usesList) return undefined;
    if (this.platform === 'darwin') this.list.keepWithin(SHOWN_MACOS_EVERY_MS);
    const listed = this.frontInList(terminal, SHOWN_LIST_MS);
    if (terminal.inWsl || (listed?.throughWsl && listed.front.is === 'relay')) this.wsl.keepWithin(SHOWN_WSL_EVERY_MS);
    const shown = this.frontKnown(terminal, SHOWN_LIST_MS);
    // An agent may have started since.
    return shown?.is === 'shell' && !(terminal.inWsl ? this.wsl : this.list).isNew() ? undefined : shown;
  }

  // @req FR-TGS-002 AC-3
  // @req FR-MSG-004 AC-6 AC-9
  /** As it is now, for typing: 'looking' until it was read again. */
  readForTyping(terminal: TerminalRef): SessionFront | undefined {
    if (!this.usesList) return this.read(terminal);
    const now = this.now();
    const before = this.requests.get(terminal.id);
    const request = before && now - before.askedAt < REQUEST_ENDS_MS ? before : { askedAt: now, answered: false };
    request.askedAt = now;
    this.requests.set(terminal.id, request);
    const seen = this.frontForTyping(terminal);
    if ('front' in seen) return Object.assign(request, { answered: true, ...seen }).front;
    if (!request.answered) {
      seen.lookAt.want(null);
      return LOOKING;
    }
    // A list that somebody else asked for may be newer than the last answer.
    const newest = this.frontKnown(terminal, Infinity);
    const stillOther = isOtherProgram(newest);
    const restMs = stillOther && !terminal.soon ? OTHER_PROGRAM_REST_MS : 0;
    seen.lookAt.want(isOtherProgram(request.front) && !stillOther ? null : restMs);
    return restMs > 0 && newest?.is === 'program' ? newest : LOOKING;
  }

  // @req FR-MCP-002 AC-11
  /** The next question about the terminal is a new request, which is read for at once. */
  askAnew(id: string): void {
    this.requests.delete(id);
    this.anewAfter.set(id, { list: this.list.started, wsl: this.wsl.started });
  }

  // @req FR-MCP-002 AC-11
  /** Whether the last answer of readForTyping came from a read that began after askAnew, not from one that was under way. */
  isLookNew(id: string): boolean {
    return !this.usesList || this.requests.get(id)?.isNew === true;
  }

  // @req FR-MSG-004 AC-9
  // @req FR-MSG-004 AC-1
  /** A text was typed into the terminal. It may have ended the agent, and the next one is a new request. */
  typed(id: string): void {
    this.typedAfter.set(id, { list: this.list.started, wsl: this.wsl.started });
    this.askAnew(id);
  }

  /** What the last lists say, however new they are. */
  private frontKnown(terminal: TerminalRef, maxAgeMs: number): SessionFront | undefined {
    const inWsl = this.frontInWsl(terminal, maxAgeMs);
    if (terminal.inWsl) return inWsl;
    const front = this.frontInList(terminal, maxAgeMs)?.front;
    return front?.is === 'relay' ? inWsl ?? front : front;
  }

  /** What is in front, or what must be read to tell it. */
  private frontForTyping(terminal: TerminalRef): { front: SessionFront | undefined; isNew: boolean } | { lookAt: SharedRead<unknown> } {
    const after = this.typedAfter.get(terminal.id);
    const anew = this.anewAfter.get(terminal.id);
    const wslIsNew = this.wsl.isNew(after?.wsl);
    const inWsl = this.frontInWsl(terminal, TYPING_LIST_MS);
    if (terminal.inWsl) return wslIsNew ? { front: inWsl, isNew: this.wsl.isNew(anew?.wsl) } : { lookAt: this.wsl };
    // An agent in Windows may have started a server with wsl, so WSL is asked only when the list shows none.
    const listed = this.frontInList(terminal, SHOWN_LIST_MS);
    const behindWsl = listed?.throughWsl === true && listed.front.agent === null;
    if (!this.list.isNew(after?.list) && !(behindWsl && wslIsNew && this.list.wasNewFor(this.wsl, after?.list))) return { lookAt: this.list };
    if (!behindWsl) return { front: listed?.front, isNew: this.list.isNew(anew?.list) };
    if (!wslIsNew) return { lookAt: this.wsl };
    return { front: inWsl ?? (this.wsl.value(TYPING_LIST_MS) ? listed.front : undefined), isNew: this.wsl.isNew(anew?.wsl) };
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
    if (this.platform === 'darwin') {
      const front = frontInGroups(pid, processes, programs);
      return front && { front, throughWsl: false };
    }
    const rows = descendantsOf(pid, processes);
    return { front: frontOf(rows, programs), throughWsl: rows.some((row) => nameOf(row) === 'wsl') };
  }
}
