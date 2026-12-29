// FR-MCP-026: which BuilderGate session an MCP client belongs to, found from the OS instead of
// asking the user. The client end of a loopback MCP connection names a process; walking up its
// parents reaches the PTY shell of the terminal it was started in. Read-only: nothing here signals
// or stops a process.
import { execFile } from 'node:child_process';
import { detectAgentFromProcesses, type ProcessInfo } from './agentSession/agentSessionResolver.js';
import { claudeAttachTarget } from './agentSession/resumeCommand.js';

/** The two ports of one TCP connection, seen from the MCP listener. */
export interface McpConnectionPorts {
  listenerPort: number;
  clientPort: number;
}

export interface McpCallerRequest extends McpConnectionPorts {
  remoteAddress: string;
}

export interface McpCallerSessionDeps {
  findClientPid: (ports: McpConnectionPorts) => Promise<number | undefined>;
  listProcesses: () => Promise<ProcessInfo[]>;
  listShells: () => Array<{ sessionId: string; shellPid: number | null }>;
  sessionKeyFor: (sessionId: string) => string | undefined;
}

/** The terminal session a client runs in, and whether the client itself is an agent CLI. */
export interface McpCallerSession {
  sessionKey: string;
  /** The PTY session id; a new terminal under the same key gets a new token. */
  sessionId: string;
  /** AC-7: claude, codex, ... -- not a tunnel or a script that happens to run in the terminal. */
  agent: boolean;
  /** FR-MCP-033 AC-4: look again after this long instead of keeping the answer for the socket. */
  recheckAfterMs?: number;
}

/** Not bound, asked again soon: a background session with no attached tab yet (FR-MCP-033 AC-3/AC-4), or a failed lookup (FR-MCP-026 AC-9). */
export interface McpCallerRecheck {
  recheckAfterMs: number;
  sessionKey?: undefined;
  sessionId?: undefined;
  agent?: undefined;
}

// @req FR-MCP-025 AC-7
/** An agent CLI at the client end of a connection; the start time tells a reused pid. */
export interface McpCallerProcess {
  pid: number;
  startedAtMs?: number;
}

export type McpCallerProcessResolver = (request: McpCallerRequest) => Promise<McpCallerProcess | undefined>;

export type McpCallerSessionResolver = (request: McpCallerRequest) => Promise<McpCallerSession | McpCallerRecheck | undefined>;

/** FR-MCP-033 AC-4, FR-MCP-026 AC-9 */
export const BACKGROUND_ATTACH_RECHECK_MS = 10_000;

/** AC-4: how far up the parent chain a client may be from its terminal shell. */
export const MAX_ANCESTOR_STEPS = 64;

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const isLoopback = (request: McpCallerRequest): boolean => LOOPBACK.has(request.remoteAddress.toLowerCase());

/** AC-8: how long one process listing answers every lookup (it is the slow part). */
export const PROCESS_LIST_TTL_MS = 5_000;

type ClientLookupDeps = Pick<McpCallerSessionDeps, 'findClientPid' | 'listProcesses'>;

interface FoundClient {
  clientPid: number;
  client: ProcessInfo | undefined;
  /** Whether the client itself is an agent CLI. */
  agent: boolean;
  processes: ProcessInfo[];
}

function createClientLookup(deps: ClientLookupDeps): (request: McpCallerRequest) => Promise<FoundClient | undefined> {
  const listProcesses = shared(deps.listProcesses, PROCESS_LIST_TTL_MS);
  return async (request) => {
    if (!isLoopback(request)) return undefined;
    const clientPid = await deps.findClientPid(request);
    if (clientPid === undefined) return undefined;
    let processes = await listProcesses();
    // A client that started after the shared listing is not in it yet: read once more.
    if (!processes.some((info) => info.pid === clientPid)) processes = await listProcesses.fresh();
    const client = processes.find((info) => info.pid === clientPid);
    return { clientPid, client, agent: client !== undefined && detectAgentFromProcesses([client]) !== null, processes };
  };
}

// @req FR-MCP-025 AC-7
/** Only an agent CLI itself: a tunnel or proxy speaks for others, who must not share one claim. */
export function createMcpCallerProcessResolver(deps: ClientLookupDeps): McpCallerProcessResolver {
  const findClient = createClientLookup(deps);
  return async (request) => {
    try {
      const found = await findClient(request);
      if (!found?.agent) return undefined;
      const startedAtMs = found.client?.createdAtMs;
      return { pid: found.clientPid, ...(startedAtMs === undefined ? {} : { startedAtMs }) };
    } catch {
      return undefined;
    }
  };
}

export function createMcpCallerSessionResolver(deps: McpCallerSessionDeps): McpCallerSessionResolver {
  const findClient = createClientLookup(deps);
  const recheck = { recheckAfterMs: BACKGROUND_ATTACH_RECHECK_MS };
  return async (request) => {
    // AC-3: only a client on this machine has a process here.
    if (!isLoopback(request)) return undefined;
    try {
      const found = await findClient(request);
      // @req FR-MCP-026 AC-9
      if (!found?.client) return recheck;
      const { clientPid, agent, processes } = found;
      const shells = deps.listShells();
      const sessionId = findShellAncestor(processes, clientPid, shells);
      if (sessionId !== undefined) {
        const sessionKey = deps.sessionKeyFor(sessionId);
        return sessionKey ? { sessionKey, sessionId, agent } : undefined;
      }
      // @req FR-MCP-033 AC-1 AC-3 AC-4
      const backgroundId = findBackgroundClaudeSessionId(processes, clientPid);
      if (backgroundId === undefined) return undefined;
      const attachedId = findAttachedTerminal(processes, backgroundId, shells);
      const attachedKey = attachedId === undefined ? undefined : deps.sessionKeyFor(attachedId);
      if (attachedId === undefined || !attachedKey) return recheck;
      return { sessionKey: attachedKey, sessionId: attachedId, agent, ...recheck };
    } catch {
      // AC-3/AC-9: a failed lookup (a busy machine) leaves the connection on the MCP key alone, for now.
      return recheck;
    }
  };
}

/**
 * AC-8: one call in flight at a time, and its answer reused for `ttlMs`. `fresh()` starts a new
 * read unless one started after the caller's answer -- concurrent callers still share it.
 */
function shared<T>(read: () => Promise<T>, ttlMs: number): (() => Promise<T>) & { fresh: () => Promise<T> } {
  let cached: { at: number; value: Promise<T> } | undefined;
  let generation = 0;
  const start = () => {
    const value = read();
    generation += 1;
    cached = { at: Date.now(), value };
    value.catch(() => { if (cached?.value === value) cached = undefined; });
    return value;
  };
  const get = () => (!cached || Date.now() - cached.at > ttlMs ? start() : cached.value);
  const freshFrom = new Map<number, Promise<T>>();
  const fresh = () => {
    const seen = generation;
    const pending = freshFrom.get(seen);
    if (pending) return pending;
    const value = start();
    freshFrom.clear();
    freshFrom.set(seen, value);
    return value;
  };
  return Object.assign(get, { fresh });
}

/** AC-1/AC-4: the session whose shell is the client or one of its ancestors. */
export function findShellAncestor(
  processes: readonly ProcessInfo[],
  clientPid: number,
  shells: ReadonlyArray<{ sessionId: string; shellPid: number | null }>,
): string | undefined {
  const sessionByShell = new Map<number, string>();
  for (const shell of shells) if (shell.shellPid !== null) sessionByShell.set(shell.shellPid, shell.sessionId);
  const byPid = new Map<number, ProcessInfo>();
  for (const info of processes) byPid.set(info.pid, info);
  const seen = new Set<number>();
  let pid: number | undefined = clientPid;
  for (let step = 0; pid !== undefined && step <= MAX_ANCESTOR_STEPS && !seen.has(pid); step += 1) {
    const sessionId = sessionByShell.get(pid);
    if (sessionId !== undefined) return sessionId;
    seen.add(pid);
    const child = byPid.get(pid);
    const parent = child ? byPid.get(child.ppid) : undefined;
    // Review L1: Windows reuses pids. A "parent" that started after its child is another process.
    if (child?.createdAtMs !== undefined && parent?.createdAtMs !== undefined && parent.createdAtMs > child.createdAtMs) return undefined;
    pid = child?.ppid;
  }
  return undefined;
}

const SESSION_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ATTACH_PREFIX = /^[0-9a-f]{8}[0-9a-f-]{0,28}$/i;
const SCRIPT_HOSTS = new Set(['node', 'bun', 'deno']);

// @req FR-MCP-033 AC-1 AC-5
/** The session that the nearest claude process at or above the client names on its command line. */
export function findBackgroundClaudeSessionId(processes: readonly ProcessInfo[], clientPid: number): string | undefined {
  const byPid = new Map<number, ProcessInfo>();
  for (const info of processes) byPid.set(info.pid, info);
  const seen = new Set<number>();
  let info = byPid.get(clientPid);
  for (let step = 0; info && step <= MAX_ANCESTOR_STEPS && !seen.has(info.pid); step += 1) {
    seen.add(info.pid);
    if (detectAgentFromProcesses([info])?.agent === 'claude') {
      const named = namedSessionId(claudeArgs(info.commandLine ?? ''));
      if (named !== undefined) return named;
    }
    const parent = byPid.get(info.ppid);
    if (parent?.createdAtMs !== undefined && info.createdAtMs !== undefined && parent.createdAtMs > info.createdAtMs) return undefined;
    info = parent;
  }
  return undefined;
}

// @req FR-MCP-033 AC-1 AC-7 AC-8
/**
 * The claude daemon starts a new session with `--session-id <UUID>`, and one that had ended with
 * `--resume <transcript path>`. `--resume` counts only on the pty host the daemon starts, which has
 * the options of its session: a claude that a session or another terminal runs may resume any
 * session, and would act as the tab of that one. A fork gets a new id, which `--resume` does not tell.
 */
function namedSessionId(args: readonly string[]): string | undefined {
  const started = optionValue(args, ['--session-id']);
  if (started !== undefined && SESSION_UUID.test(started)) return started.toLowerCase();
  if (args[0] !== '--bg-pty-host' || args.includes('--fork-session')) return undefined;
  const resumed = optionValue(args, ['--resume', '-r']);
  if (resumed === undefined) return undefined;
  const file = resumed.split(/[\\/]/).pop() ?? '';
  const id = /\.jsonl$/i.test(file) ? file.slice(0, -'.jsonl'.length) : resumed;
  return SESSION_UUID.test(id) ? id.toLowerCase() : undefined;
}

function optionValue(words: readonly string[], names: readonly string[]): string | undefined {
  const at = words.findIndex((word) => names.includes(word.split('=', 1)[0]));
  if (at === -1) return undefined;
  const equals = words[at].indexOf('=');
  return equals === -1 ? words[at + 1] : words[at].slice(equals + 1);
}

// @req FR-MCP-033 AC-1 AC-2 AC-3 AC-5
/** The terminal whose shell runs `claude attach <prefix of sessionId>`; the one attached last wins. */
export function findAttachedTerminal(
  processes: readonly ProcessInfo[],
  sessionId: string,
  shells: ReadonlyArray<{ sessionId: string; shellPid: number | null }>,
): string | undefined {
  const wanted = sessionId.toLowerCase();
  let best: { terminal: string; at: number } | undefined;
  for (const info of processes) {
    const target = attachTargetOf(info);
    if (!target || !ATTACH_PREFIX.test(target) || !wanted.startsWith(target.toLowerCase())) continue;
    const terminal = findShellAncestor(processes, info.pid, shells);
    if (terminal === undefined) continue;
    const at = info.createdAtMs ?? Number.NEGATIVE_INFINITY;
    if (!best || at >= best.at) best = { terminal, at };
  }
  return best?.terminal;
}

function attachTargetOf(info: ProcessInfo): string | null {
  if (detectAgentFromProcesses([info])?.agent !== 'claude' || !info.commandLine) return null;
  return claudeAttachTarget(claudeArgs(info.commandLine));
}

/** The arguments of a claude command line, without the executable or the script host and its script. */
function claudeArgs(commandLine: string): string[] {
  const words = splitCommandLine(commandLine);
  return words.slice(SCRIPT_HOSTS.has(baseName(words[0] ?? '')) ? 2 : 1);
}

function baseName(file: string): string {
  return (file.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
}

/** A quote after an odd number of backslashes is text, as Windows programs read their command line. */
function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  let current = '';
  let quoted = false;
  let started = false;
  let backslashes = 0;
  for (const char of line) {
    const escaped = backslashes % 2 === 1;
    backslashes = char === '\\' ? backslashes + 1 : 0;
    if (char === '"' && escaped) { current = `${current.slice(0, -1)}"`; continue; }
    if (char === '"') { quoted = !quoted; started = true; continue; }
    if (!quoted && /\s/.test(char)) {
      if (started) words.push(current);
      current = '';
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) words.push(current);
  return words;
}

/** `netstat -ano -p TCP` (Windows): the row whose local end is the client port and remote end the listener. */
export function parseNetstatClientPid(text: string, ports: McpConnectionPorts): number | undefined {
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*TCP\s+(\S+)\s+(\S+)\s+ESTABLISHED\s+(\d+)\s*$/iu.exec(line);
    if (match && portOf(match[1]!) === ports.clientPort && portOf(match[2]!) === ports.listenerPort) {
      return Number(match[3]);
    }
  }
  return undefined;
}

/** `ss -Htnp` (Linux): the row whose local end is the client port and peer end the listener. */
export function parseSsClientPid(text: string, ports: McpConnectionPorts): number | undefined {
  for (const line of text.split('\n')) {
    const match = /^\S+\s+\d+\s+\d+\s+(\S+)\s+(\S+)\s+.*?pid=(\d+)/u.exec(line);
    if (match && portOf(match[1]!) === ports.clientPort && portOf(match[2]!) === ports.listenerPort) {
      return Number(match[3]);
    }
  }
  return undefined;
}

// @req FR-MCP-026 AC-1 AC-3
/** `lsof -Fpn` (macOS): a line p<pid>, then n<local>-><remote> for each connection. Both ends are on this machine. */
export function parseLsofClientPid(text: string, ports: McpConnectionPorts): number | undefined {
  let pid: number | undefined;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    const match = /^n(\S+)->(\S+)$/u.exec(line);
    if (!match || portOf(match[1]!) !== ports.clientPort || portOf(match[2]!) !== ports.listenerPort) continue;
    if (LOOPBACK.has(hostOf(match[2]!))) return pid;
  }
  return undefined;
}

function hostOf(address: string): string {
  return address.slice(0, address.lastIndexOf(':')).replace(/^\[|\]$/g, '').toLowerCase();
}

function portOf(address: string): number {
  return Number(address.slice(address.lastIndexOf(':') + 1));
}

interface ConnectionTable {
  read: () => Promise<string>;
  shared: () => Promise<string>;
  clientPid: (text: string, ports: McpConnectionPorts) => number | undefined;
}

function connectionTable(read: () => Promise<string>, clientPid: ConnectionTable['clientPid']): ConnectionTable {
  return { read, shared: shared(read, 1_000), clientPid };
}

// @req FR-MCP-026 AC-1 AC-8
const CONNECTION_TABLES: Partial<Record<NodeJS.Platform, ConnectionTable>> = {
  win32: connectionTable(() => run('netstat.exe', ['-ano', '-p', 'TCP'], 10_000), parseNetstatClientPid),
  linux: connectionTable(() => run('ss', ['-Htnp'], 10_000), parseSsClientPid),
  // The full path: a login service may have no /usr/sbin in its PATH.
  darwin: connectionTable(() => run('/usr/sbin/lsof', ['-w', '-nP', '-iTCP', '-sTCP:ESTABLISHED', '-Fpn'], 10_000), parseLsofClientPid),
};

/** The client pid from the OS connection table of this platform (one read shared per second, AC-8). */
export async function findClientPidFromOs(ports: McpConnectionPorts): Promise<number | undefined> {
  const table = CONNECTION_TABLES[process.platform];
  if (!table) return undefined;
  // A socket newer than the shared read is not in it yet: read once more.
  return table.clientPid(await table.shared(), ports) ?? table.clientPid(await table.read(), ports);
}

function run(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}
