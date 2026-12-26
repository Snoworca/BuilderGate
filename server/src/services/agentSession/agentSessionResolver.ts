// FR-AITUI-006 — the running agent's current session id, read from the records
// the agent keeps for itself. Nothing here sends input to an agent or stops it.
//
// Every record layout below was measured on 2026-09-26 (Claude Code 2.1.281,
// Codex CLI 0.157, OpenCode 1.3.13, Hermes Agent 0.21.5). They are internal
// formats, so every reader fails soft: an unreadable record is "not found",
// never an error the save has to handle.

import { open as openAsync, readdir as readdirAsync, readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import { loadSqlite } from '../../utils/nodeSqlite.js';

export type AgentKind = 'claude' | 'codex' | 'hermes' | 'opencode';
export const AGENT_KINDS: readonly AgentKind[] = ['claude', 'codex', 'hermes', 'opencode'];
export type ResolveConfidence = 'exact' | 'estimated';

export interface AgentRoots {
  claudeHome: string;
  codexHome: string;
  opencodeData: string;
  hermesHome: string;
  /**
   * FR-AITUI-020: \\wsl.localhost\<distro> when the homes are a WSL user's, read from Windows.
   * Windows cannot see Linux processes or locks, so they are read from the distro's /proc.
   */
  wslRoot?: string;
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
  createdAtMs?: number;
  commandLine?: string;
  /** Its process group and the one in front of its terminal, where the list tells them (macOS). */
  group?: number;
  groupInFront?: number;
}

export interface AgentOutputHint {
  agent: AgentKind;
  sessionId: string;
  source: string;
  atMs: number;
}

export interface TabAgentContext {
  tabId: string;
  cwd: string | null;
  /** What BuilderGate already believes runs there (foreground app hint). */
  agent: AgentKind | null;
  /** When the agent command was submitted in the tab. */
  agentStartedAtMs?: number;
  ptyPid?: number | null;
  outputHint?: AgentOutputHint | null;
  recoveryCommand?: string | null;
}

export interface ResolvedAgentSession {
  agent: AgentKind;
  sessionId: string;
  method: string;
  confidence: ResolveConfidence;
}

export interface ResolveEnv {
  roots: AgentRoots;
  processes?: ProcessInfo[];
  isPidAlive?: (pid: number) => boolean;
  isFileLocked?: (filePath: string) => boolean | Promise<boolean>;
  claimedSessionIds?: ReadonlySet<string>;
  /**
   * NFR-AITUI-001 / FR-AITUI-016 AC-7: the agents' records read once, without
   * blocking, for every tab of one save. Absent, each read happens on the spot
   * (still without blocking, PERF-BGSTAB-025).
   */
  cache?: AgentStateCache;
}

/** The Claude and Codex records one save shares across its tabs (loadAgentStateCache). */
export interface AgentStateCache {
  claude: ClaudeEntry[];
  /** Codex threads whose writer lock is held, i.e. open right now. */
  codexLive: string[];
  codexThreads: Map<string, CodexThread | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAUDE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u;
const HERMES_ID = /^\d{8}_\d{6}_[0-9a-f]{6}$/;
const OPENCODE_ID = /^ses_[0-9A-Za-z]{26}$/;

/** FR-AITUI-006 AC-7: only ids of the agent's own shape ever reach a shell. */
export function isValidAgentSessionId(agent: AgentKind, id: string): boolean {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return false;
  switch (agent) {
    case 'claude':
      return UUID.test(id) || CLAUDE_NAME.test(id);
    case 'codex':
      return UUID.test(id);
    case 'hermes':
      return HERMES_ID.test(id);
    case 'opencode':
      return OPENCODE_ID.test(id);
    default:
      return false;
  }
}

/** Compares a tab's cwd with the one an agent recorded. */
export function normalizeCwdForCompare(cwd: string): string {
  let value = cwd.trim();
  if (value.startsWith('\\\\?\\')) value = value.slice(4);
  value = value.replace(/\\/g, '/');
  if (value.length > 1) value = value.replace(/\/+$/, '');
  if (/^[a-zA-Z]:/.test(value) || value.startsWith('//')) value = value.toLowerCase();
  return value;
}

function sameCwd(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return normalizeCwdForCompare(a) === normalizeCwdForCompare(b);
}

interface ProcessTree {
  createdAt: ReadonlyMap<number, number | null | undefined>;
  byParent: ReadonlyMap<number, readonly ProcessInfo[]>;
}

/** Many tabs ask about one list of thousands of processes. */
const trees = new WeakMap<readonly ProcessInfo[], ProcessTree>();

function treeOf(processes: readonly ProcessInfo[]): ProcessTree {
  const known = trees.get(processes);
  if (known) return known;
  const createdAt = new Map<number, number | null | undefined>();
  const byParent = new Map<number, ProcessInfo[]>();
  for (const proc of processes) {
    createdAt.set(proc.pid, proc.createdAtMs);
    const list = byParent.get(proc.ppid);
    if (list) list.push(proc);
    else byParent.set(proc.ppid, [proc]);
  }
  const tree = { createdAt, byParent };
  trees.set(processes, tree);
  return tree;
}

/**
 * Windows gives the number of an ended parent to a new process; a child older than its parent is not its child.
 * `processes` must not be changed afterwards.
 */
export function descendantsOf(rootPid: number, processes: readonly ProcessInfo[]): ProcessInfo[] {
  const { createdAt, byParent } = treeOf(processes);
  const out: ProcessInfo[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const child of byParent.get(pid) ?? []) {
      if (seen.has(child.pid) || (child.createdAtMs ?? Infinity) < (createdAt.get(pid) ?? 0)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

export function exeName(name: string): string {
  return path.basename(name.replace(/\\/g, '/')).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

/** The agent in a PTY's process tree: native executables first, then wrappers. */
export function detectAgentFromProcesses(processes: readonly ProcessInfo[]): { agent: AgentKind; process: ProcessInfo } | null {
  for (const proc of processes) {
    const name = exeName(proc.name);
    if (name === 'claude') return { agent: 'claude', process: proc };
    if (name === 'codex') return { agent: 'codex', process: proc };
    if (name === 'opencode') return { agent: 'opencode', process: proc };
    if (name === 'hermes') return { agent: 'hermes', process: proc };
  }
  for (const proc of processes) {
    const cmd = (proc.commandLine ?? '').toLowerCase().replace(/\\/g, '/');
    if (!cmd) continue;
    if (/@anthropic-ai\/claude-code|\/claude(\.exe)?(\s|$)/.test(cmd)) return { agent: 'claude', process: proc };
    if (/@openai\/codex|\/codex(\.js|\.exe)?(\s|$)/.test(cmd)) return { agent: 'codex', process: proc };
    if (/\/opencode(-ai\/|(\.exe)?["\s]|(\.exe)?$)/.test(cmd)) return { agent: 'opencode', process: proc };
    if (/\/hermes(\.exe)?(["\s]|$)|\shermes_cli\b/.test(cmd)) return { agent: 'hermes', process: proc };
  }
  return null;
}

export function agentFromCommand(command: string | null | undefined): AgentKind | null {
  if (!command) return null;
  const name = exeName(command.trim().split(/\s+/)[0] ?? '');
  if (name.includes('opencode')) return 'opencode';
  if (name.includes('claude')) return 'claude';
  if (name.includes('codex')) return 'codex';
  if (name.includes('hermes')) return 'hermes';
  return null;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function pickNearest<T>(items: T[], at: (item: T) => number, anchor: number | undefined): T {
  if (anchor === undefined) {
    return items.reduce((best, item) => (at(item) > at(best) ? item : best));
  }
  return items.reduce((best, item) => (Math.abs(at(item) - anchor) < Math.abs(at(best) - anchor) ? item : best));
}

// ---------------------------------------------------------------------------
// Claude Code: <home>/sessions/<pid>.json, rewritten on every session switch
// and removed when the process exits.
// ---------------------------------------------------------------------------

interface ClaudeEntry { pid: number; sessionId: string; cwd: string; startedAt: number }

function claudeEntryOf(text: string): ClaudeEntry | null {
  try {
    const data = JSON.parse(text) as Partial<ClaudeEntry>;
    if (typeof data.pid === 'number' && typeof data.sessionId === 'string') {
      return { pid: data.pid, sessionId: data.sessionId, cwd: String(data.cwd ?? ''), startedAt: Number(data.startedAt ?? 0) };
    }
  } catch { /* partly written or foreign file */ }
  return null;
}

async function claudeEntries(env: ResolveEnv): Promise<ClaudeEntry[]> {
  return env.cache ? env.cache.claude : readClaudeEntriesAsync(env.roots);
}

/** Whether a recorded pid runs: in the WSL distro's /proc for WSL roots (FR-AITUI-020). */
function pidAliveProbe(env: ResolveEnv): (pid: number) => Promise<boolean> {
  if (env.isPidAlive) {
    const isPidAlive = env.isPidAlive;
    return async (pid) => isPidAlive(pid);
  }
  const wslRoot = env.roots.wslRoot;
  if (wslRoot) {
    // A WSL restart leaves the pid files behind and hands their pids out again, so the
    // process must also be a Claude (the native binary, or the npm package under node).
    return (pid) => (Number.isInteger(pid) && pid > 0
      ? readFileAsync(path.join(wslRoot, 'proc', String(pid), 'cmdline'), 'utf8').then((cmd) => /claude/i.test(cmd), () => false)
      : Promise.resolve(false));
  }
  return async (pid) => defaultIsPidAlive(pid);
}

async function liveClaudeEntries(entries: ClaudeEntry[], env: ResolveEnv): Promise<ClaudeEntry[]> {
  const isAlive = pidAliveProbe(env);
  const alive = await Promise.all(entries.map((entry) => isAlive(entry.pid)));
  return entries.filter((_, index) => alive[index]);
}

async function resolveClaude(ctx: TabAgentContext, env: ResolveEnv, treePids: ReadonlySet<number> | null): Promise<ResolvedAgentSession | null> {
  const claimed = env.claimedSessionIds ?? new Set<string>();
  const entries = (await claudeEntries(env)).filter((entry) => isValidAgentSessionId('claude', entry.sessionId));
  if (treePids) {
    const inTree = entries.find((entry) => treePids.has(entry.pid));
    if (inTree) return { agent: 'claude', sessionId: inTree.sessionId, method: 'claude-pid-file', confidence: 'exact' };
  }
  const inCwd = await liveClaudeEntries(entries.filter((entry) => !claimed.has(entry.sessionId) && sameCwd(entry.cwd, ctx.cwd)), env);
  if (inCwd.length === 0) return null;
  if (inCwd.length === 1) return { agent: 'claude', sessionId: inCwd[0].sessionId, method: 'claude-pid-file', confidence: 'exact' };
  const anchor = ctx.agentStartedAtMs;
  const afterLaunch = anchor === undefined ? inCwd : inCwd.filter((entry) => entry.startedAt >= anchor - 2000);
  const pool = afterLaunch.length > 0 ? afterLaunch : inCwd;
  const best = pickNearest(pool, (entry) => entry.startedAt, anchor);
  return { agent: 'claude', sessionId: best.sessionId, method: 'claude-pid-file', confidence: 'estimated' };
}

// `claude agents` prints 8 hex digits; anything shorter is taken as a session name.
const ATTACH_ID_PREFIX = /^[0-9a-f]{8}[0-9a-f-]{0,28}$/i;

/**
 * #242 (FR-AITUI-016 AC-9 / FR-AITUI-014 AC-9): the session `claude attach <target>` shows.
 * The attach client writes no pid file of its own; the background session it shows does,
 * under its full id, which starts with the short id `claude agents` prints. A session that
 * has ended has no running pid file left, so its id is read from its transcript.
 */
export async function findClaudeAttachSession(target: string, env: ResolveEnv): Promise<{ sessionId: string; live: boolean; cwd?: string } | null> {
  if (!ATTACH_ID_PREFIX.test(target)) return null;
  const wanted = target.toLowerCase();
  const matches = (sessionId: string) => UUID.test(sessionId) && sessionId.toLowerCase().startsWith(wanted);
  try {
    const recorded = (await claudeEntries(env)).filter((entry) => matches(entry.sessionId));
    const running = await liveClaudeEntries(recorded, env);
    const live = [...new Set(running.map((entry) => entry.sessionId))];
    if (live.length === 1) return { sessionId: live[0], live: true, cwd: running[0].cwd };
    if (live.length > 1) return null;
    const transcripts = new Set<string>();
    const projects = path.join(env.roots.claudeHome, 'projects');
    for (const folder of await safeReaddirAsync(projects)) {
      for (const file of await safeReaddirAsync(path.join(projects, folder))) {
        const id = file.endsWith('.jsonl') ? file.slice(0, -'.jsonl'.length) : '';
        if (matches(id)) transcripts.add(id);
      }
    }
    return transcripts.size === 1 ? { sessionId: [...transcripts][0], live: false } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Codex: <home>/thread-writer-locks/<thread>.lock is held while the thread is
// open; the thread's rollout starts with a session_meta line carrying its cwd.
// ---------------------------------------------------------------------------

interface CodexThread {
  id: string;
  cwd: string;
  createdAt: number;
  /** 'cli' for a terminal launch; 'vscode' and others come from editor integrations. */
  source?: string;
  /**
   * Launched from a terminal. Codex 0.157+ records its terminal UI's threads as source 'vscode'
   * too (measured 2026-10-26: every 0.157-0.164 TUI thread), so originator 'codex-tui' decides.
   */
  terminal: boolean;
  /** When its writer lock was taken (the lock file's time): later than createdAt after /resume. */
  lockedAtMs?: number;
}

function codexThreadOf(id: string, head: string): CodexThread | null {
  const firstLine = head.split('\n', 1)[0] ?? '';
  try {
    const record = JSON.parse(firstLine) as {
      timestamp?: string;
      payload?: { cwd?: string; timestamp?: string; parent_thread_id?: unknown; source?: unknown; originator?: unknown };
    };
    const cwd = record.payload?.cwd;
    if (typeof cwd !== 'string') return null;
    // FR-AITUI-006: a subagent's thread (spawned by a session, locked in the same cwd) is not
    // a session to resume on its own; counting it turned the parent into a guess.
    const source = record.payload?.source;
    const isSubagent = typeof record.payload?.parent_thread_id === 'string'
      || (typeof source === 'object' && source !== null && 'subagent' in source);
    if (isSubagent) return null;
    const createdAt = Date.parse(record.payload?.timestamp ?? record.timestamp ?? '') || 0;
    const terminal = source === 'cli' || record.payload?.originator === 'codex-tui';
    return { id, cwd, createdAt, terminal, ...(typeof source === 'string' ? { source } : {}) };
  } catch {
    return null;
  }
}

/** The open Codex threads, from the save's shared cache or read on the spot. */
async function liveCodexThreads(env: ResolveEnv): Promise<CodexThread[]> {
  const state = env.cache ?? await readCodexStateAsync(env.roots, env.isFileLocked ?? await lockProbeFor(env.roots));
  return state.codexLive
    .map((id) => state.codexThreads.get(id) ?? null)
    .filter((thread): thread is CodexThread => thread !== null);
}

/** A Codex CLI process: the native binary or its npm wrapper (not the desktop app's app-server). */
function isCodexProcess(proc: ProcessInfo): boolean {
  const cmd = (proc.commandLine ?? '').toLowerCase().replace(/\\/g, '/');
  if (/\bapp-server\b/.test(cmd)) return false;
  return exeName(proc.name) === 'codex' || /@openai\/codex|\/codex(\.js|\.exe)?"?(\s|$)/.test(cmd);
}

/** The thread a Codex in this tab was started to reopen (`codex [flags] resume [flags] <id>`), if any. */
function codexResumeId(processes: readonly ProcessInfo[]): string | null {
  for (const proc of processes) {
    if (!isCodexProcess(proc)) continue;
    const tokens = ((proc.commandLine ?? '').match(/"[^"]*"|\S+/g) ?? []).map((t) => t.replace(/^"|"$/g, ''));
    const at = tokens.indexOf('resume');
    if (at < 0) continue;
    // The first id after `resume`; flags and their values (-m gpt-5) are skipped.
    const id = tokens.slice(at + 1).find((t) => UUID.test(t));
    if (id) return id.toLowerCase();
  }
  return null;
}

/**
 * How far a process start may read later than the lock it took: Linux derives the start from
 * `ps` elapsed whole seconds after the listing returns (processList.ts), so it runs late.
 */
const LOCK_CLOCK_SLACK_MS = 5000;

async function resolveCodex(
  ctx: TabAgentContext,
  env: ResolveEnv,
  tree: readonly ProcessInfo[] | null,
  agentProcess: ProcessInfo | null,
): Promise<ResolvedAgentSession | null> {
  const claimed = env.claimedSessionIds ?? new Set<string>();
  const threads = (await liveCodexThreads(env)).filter((thread) => !claimed.has(thread.id));
  const sameDir = threads.filter((thread) => sameCwd(thread.cwd, ctx.cwd));
  // FR-AITUI-006 AC-8: Codex 0.164 takes a reopened thread's writer lock only when it next
  // writes, so an idle `codex resume <id>` tab has no lock. Its command line names the thread.
  const resumed = tree ? codexResumeId(agentProcess ? [agentProcess, ...tree] : tree) : null;
  if (resumed && !claimed.has(resumed)) {
    if (threads.some((thread) => thread.id === resumed)) {
      return { agent: 'codex', sessionId: resumed, method: 'codex-command-line', confidence: 'exact' };
    }
    const fromCommandLine: ResolvedAgentSession = { agent: 'codex', sessionId: resumed, method: 'codex-command-line', confidence: 'estimated' };
    // A thread in this folder whose lock was taken after this Codex started is the tab's own
    // next thread (/new, /resume) unless another Codex started after this one could own it.
    const startedAt = agentProcess?.createdAtMs ?? ctx.agentStartedAtMs;
    if (startedAt === undefined) return fromCommandLine;
    const later = sameDir.filter((thread) => thread.terminal && thread.id !== resumed && (thread.lockedAtMs ?? thread.createdAt) > startedAt);
    if (later.length === 0) return fromCommandLine;
    const inTree = new Set(tree?.map((proc) => proc.pid));
    const laterCodex = (env.processes ?? []).some((proc) => !inTree.has(proc.pid) && isCodexProcess(proc) && (proc.createdAtMs ?? 0) > startedAt);
    if (laterCodex) return fromCommandLine;
  }
  // A BuilderGate tab is a terminal: when a terminal-launched thread is there, an editor
  // integration's thread in the same folder is not this tab's.
  // FR-AITUI-021 AC-1: a writer lock is taken only after the Codex holding it started, so a thread
  // locked before this tab's Codex started belongs to another one (an idle Codex holds no lock).
  const ownStart = agentProcess?.createdAtMs;
  const possible = ownStart === undefined
    ? sameDir
    : sameDir.filter((thread) => (thread.lockedAtMs ?? thread.createdAt) >= ownStart - LOCK_CLOCK_SLACK_MS);
  const fromTerminal = possible.filter((thread) => thread.terminal);
  const inCwd = fromTerminal.length > 0 ? fromTerminal : possible;
  if (inCwd.length === 0) return null;
  if (inCwd.length === 1) return { agent: 'codex', sessionId: inCwd[0].id, method: 'codex-writer-lock', confidence: 'exact' };
  const best = pickNearest(inCwd, (thread) => thread.createdAt, ctx.agentStartedAtMs);
  return { agent: 'codex', sessionId: best.id, method: 'codex-writer-lock', confidence: 'estimated' };
}

// ---------------------------------------------------------------------------
// OpenCode: one log per process, named by its UTC start; every prompt writes a
// `service=session.prompt session.id=ses_…` (or `sessionID=`) line.
// ---------------------------------------------------------------------------

function parseOpencodeLogStart(file: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})\.log$/.exec(file);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
}

const OPENCODE_PROMPT = /service=session\.prompt\b[^\n]*?\b(?:session\.id|sessionID)=(ses_[0-9A-Za-z]{26})/g;

async function resolveOpenCode(ctx: TabAgentContext, env: ResolveEnv, agentProcess: ProcessInfo | null): Promise<ResolvedAgentSession | null> {
  const anchor = agentProcess?.createdAtMs ?? ctx.agentStartedAtMs;
  if (anchor === undefined) return null;
  const exact = agentProcess?.createdAtMs !== undefined;
  const dir = path.join(env.roots.opencodeData, 'log');
  const logs = (await safeReaddirAsync(dir))
    .map((file) => ({ file, start: parseOpencodeLogStart(file) }))
    .filter((log): log is { file: string; start: number } => log.start !== null && Math.abs(log.start - anchor) <= 60_000);
  if (logs.length === 0) return null;
  const log = pickNearest(logs, (item) => item.start, anchor);
  const text = await readTailAsync(path.join(dir, log.file), 2 * 1024 * 1024);
  let last: string | null = null;
  for (const match of text.matchAll(OPENCODE_PROMPT)) last = match[1];
  if (!last || (env.claimedSessionIds?.has(last) ?? false)) return null;
  return { agent: 'opencode', sessionId: last, method: 'opencode-process-log', confidence: exact ? 'exact' : 'estimated' };
}

// ---------------------------------------------------------------------------
// Hermes: no per-process record. The session id shows on screen (banner,
// resume line, exit hint) and v0.21's state.db records each session's cwd.
// ---------------------------------------------------------------------------

async function resolveHermes(ctx: TabAgentContext, env: ResolveEnv): Promise<ResolvedAgentSession | null> {
  const hint = ctx.outputHint;
  if (hint && hint.agent === 'hermes' && isValidAgentSessionId('hermes', hint.sessionId)) {
    return { agent: 'hermes', sessionId: hint.sessionId, method: hint.source, confidence: 'estimated' };
  }
  if (!ctx.cwd) return null;
  try {
    const sqlite = await loadSqlite();
    if (!sqlite) return null;
    const db = new sqlite.DatabaseSync(path.join(env.roots.hermesHome, 'state.db'), { readOnly: true });
    try {
      const row = db.prepare(
        "SELECT id FROM sessions WHERE source = 'cli' AND cwd = ? ORDER BY COALESCE(last_activity_at, started_at) DESC LIMIT 1",
      ).get(ctx.cwd) as { id?: string } | undefined;
      const id = row?.id;
      if (typeof id === 'string' && isValidAgentSessionId('hermes', id) && !(env.claimedSessionIds?.has(id) ?? false)) {
        return { agent: 'hermes', sessionId: id, method: 'hermes-state-db', confidence: 'estimated' };
      }
    } finally {
      db.close();
    }
  } catch { /* no db, old schema without cwd, or no node:sqlite */ }
  return null;
}

// ---------------------------------------------------------------------------
// FR-AITUI-013 AC-1: the other live sessions in a folder, for the user to pick
// from when the answer above is a guess or missing. Claude and Codex keep a
// per-session live record; Hermes and OpenCode do not, so they offer none.
// ---------------------------------------------------------------------------

export interface AgentSessionCandidate {
  sessionId: string;
  startedAtMs: number;
}

const MAX_CANDIDATES = 5;

export async function listAgentSessionCandidates(agent: AgentKind, cwd: string | null, env: ResolveEnv): Promise<AgentSessionCandidate[]> {
  if (!cwd) return [];
  try {
    if (agent === 'claude') {
      const matching = (await claudeEntries(env))
        .filter((entry) => isValidAgentSessionId('claude', entry.sessionId) && sameCwd(entry.cwd, cwd));
      return (await liveClaudeEntries(matching, env))
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, MAX_CANDIDATES)
        .map((entry) => ({ sessionId: entry.sessionId, startedAtMs: entry.startedAt }));
    }
    if (agent === 'codex') {
      return (await liveCodexThreads(env))
        .filter((thread) => sameCwd(thread.cwd, cwd))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, MAX_CANDIDATES)
        .map((thread) => ({ sessionId: thread.id, startedAtMs: thread.createdAt }));
    }
  } catch { /* unreadable roots: no candidates */ }
  return [];
}

// ---------------------------------------------------------------------------

export async function resolveAgentSession(ctx: TabAgentContext, env: ResolveEnv): Promise<ResolvedAgentSession | null> {
  const tree = typeof ctx.ptyPid === 'number' && env.processes ? descendantsOf(ctx.ptyPid, env.processes) : null;
  const detected = tree ? detectAgentFromProcesses(tree) : null;
  const agent = detected?.agent
    ?? ctx.agent
    ?? agentFromCommand(ctx.recoveryCommand)
    ?? ctx.outputHint?.agent
    ?? null;
  if (!agent) return null;
  const agentProcess = detected && detected.agent === agent ? detected.process : null;
  const treePids = tree ? new Set(tree.map((proc) => proc.pid)) : null;

  let result: ResolvedAgentSession | null = null;
  try {
    switch (agent) {
      case 'claude':
        result = await resolveClaude(ctx, env, treePids);
        break;
      case 'codex':
        result = await resolveCodex(ctx, env, tree, agentProcess);
        break;
      case 'opencode':
        result = await resolveOpenCode(ctx, env, agentProcess);
        break;
      case 'hermes':
        result = await resolveHermes(ctx, env);
        break;
    }
  } catch {
    result = null;
  }

  if (!result && ctx.outputHint && ctx.outputHint.agent === agent) {
    result = { agent, sessionId: ctx.outputHint.sessionId, method: ctx.outputHint.source, confidence: 'estimated' };
  }
  if (!result || !isValidAgentSessionId(result.agent, result.sessionId)) return null;
  return result;
}

// ---------------------------------------------------------------------------
// NFR-AITUI-001: the same records, read once per save with non-blocking I/O.
// Each await hands the event loop back, so terminal output keeps flowing while
// a save with many tabs reads hundreds of record files. PERF-BGSTAB-025: the
// readers above use these too, so no record is ever read synchronously.
// ---------------------------------------------------------------------------

async function safeReaddirAsync(dir: string): Promise<string[]> {
  try {
    return await readdirAsync(dir);
  } catch {
    return [];
  }
}

async function readHeadAsync(filePath: string, bytes: number): Promise<string> {
  let handle: Awaited<ReturnType<typeof openAsync>> | null = null;
  try {
    handle = await openAsync(filePath, 'r');
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readTailAsync(filePath: string, bytes: number): Promise<string> {
  let handle: Awaited<ReturnType<typeof openAsync>> | null = null;
  try {
    handle = await openAsync(filePath, 'r');
    const size = (await handle.stat()).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * FR-AITUI-020: a WSL thread's lock is a Linux lock, invisible to a Windows read of the file.
 * The distro's /proc/locks lists every held lock by inode, which Windows sees unchanged.
 */
async function lockProbeFor(roots: AgentRoots): Promise<(filePath: string) => Promise<boolean>> {
  if (!roots.wslRoot) return defaultIsFileLockedAsync;
  const held = new Set<string>();
  try {
    const text = await readFileAsync(path.join(roots.wslRoot, 'proc', 'locks'), 'utf8');
    for (const line of text.split('\n')) {
      const inode = /\s\w+:\w+:(\d+)\s/.exec(line)?.[1];
      if (inode) held.add(inode);
    }
  } catch { /* unreadable: nothing is known to be held */ }
  if (held.size === 0) return async () => false;
  return (filePath) => statAsync(filePath, { bigint: true }).then((st) => held.has(String(st.ino)), () => false);
}

/** Codex holds each open thread's lock file exclusively; on Windows a read of a held one fails. */
async function defaultIsFileLockedAsync(filePath: string): Promise<boolean> {
  if (process.platform !== 'win32') return true;
  let handle: Awaited<ReturnType<typeof openAsync>> | null = null;
  try {
    handle = await openAsync(filePath, 'r');
    await handle.read(Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch {
    return true;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function indexCodexRolloutsAsync(codexHome: string, wanted: ReadonlySet<string>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const root = path.join(codexHome, 'sessions');
  const years = (await safeReaddirAsync(root)).filter((name) => /^\d{4}$/.test(name)).sort().reverse();
  for (const year of years) {
    for (const month of (await safeReaddirAsync(path.join(root, year))).sort().reverse()) {
      for (const day of (await safeReaddirAsync(path.join(root, year, month))).sort().reverse()) {
        for (const file of await safeReaddirAsync(path.join(root, year, month, day))) {
          const match = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(file);
          if (match && wanted.has(match[1]) && !found.has(match[1])) {
            found.set(match[1], path.join(root, year, month, day, file));
          }
        }
        if (found.size === wanted.size) return found;
      }
    }
  }
  return found;
}

async function readClaudeEntriesAsync(roots: AgentRoots): Promise<ClaudeEntry[]> {
  const claudeDir = path.join(roots.claudeHome, 'sessions');
  const claude: ClaudeEntry[] = [];
  for (const file of await safeReaddirAsync(claudeDir)) {
    if (!/^\d+\.json$/.test(file)) continue;
    try {
      const entry = claudeEntryOf(await readFileAsync(path.join(claudeDir, file), 'utf8'));
      if (entry) claude.push(entry);
    } catch { /* removed meanwhile */ }
  }
  return claude;
}

async function readCodexStateAsync(
  roots: AgentRoots,
  isLocked: (filePath: string) => boolean | Promise<boolean>,
): Promise<Pick<AgentStateCache, 'codexLive' | 'codexThreads'>> {
  const lockDir = path.join(roots.codexHome, 'thread-writer-locks');
  const codexLive: string[] = [];
  for (const file of await safeReaddirAsync(lockDir)) {
    const id = /^([0-9a-f-]{36})\.lock$/i.exec(file)?.[1];
    if (typeof id === 'string' && UUID.test(id) && await isLocked(path.join(lockDir, file))) codexLive.push(id);
  }
  const codexThreads = new Map<string, CodexThread | null>();
  if (codexLive.length > 0) {
    const rollouts = await indexCodexRolloutsAsync(roots.codexHome, new Set(codexLive));
    for (const id of codexLive) {
      const rollout = rollouts.get(id);
      const thread = rollout ? codexThreadOf(id, await readHeadAsync(rollout, 64 * 1024)) : null;
      if (thread) {
        const lockedAtMs = await statAsync(path.join(lockDir, `${id}.lock`)).then((st) => st.mtimeMs, () => undefined);
        if (lockedAtMs !== undefined) thread.lockedAtMs = lockedAtMs;
      }
      codexThreads.set(id, thread);
    }
  }
  return { codexLive, codexThreads };
}

export async function loadAgentStateCache(
  roots: AgentRoots,
  options: { isFileLocked?: (filePath: string) => boolean | Promise<boolean> } = {},
): Promise<AgentStateCache> {
  const claude = await readClaudeEntriesAsync(roots);
  const codex = await readCodexStateAsync(roots, options.isFileLocked ?? await lockProbeFor(roots));
  return { claude, ...codex };
}
