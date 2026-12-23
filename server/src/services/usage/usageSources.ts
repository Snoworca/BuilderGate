// FR-USAGE-001 / FR-USAGE-003: where usage is read from on this machine — the server's own homes
// and, on Windows, the WSL user's home over \\wsl.localhost — and how the Claude relay is put in
// and taken out of each Claude config folder.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { agentRootsForCwd, defaultAgentRoots } from '../agentSession/agentRoots.js';
import type { AgentRoots } from '../agentSession/agentSessionResolver.js';
import { CLAUDE_RELAY_STATE_FILE, CLAUDE_USAGE_FILE, installClaudeRelay, readClaudeUsage, relayStatus, uninstallClaudeRelay, type ClaudeConfigRef } from './claudeUsageRelay.js';
import { createCodexUsageReader, type CodexHomeRef } from './codexUsageReader.js';
import { installClaudeCompactHook, uninstallClaudeCompactHook } from '../sessionBoard/claudeCompactHook.js';
import type { ClaudeCollectionDirStatus, ClaudeCompactHookDirStatus } from './UsageLimitsService.js';
import type { UsageReading, UsageSource } from './usageModel.js';

/** `\\wsl.localhost\<distro>\home\dev\.claude` → `/home/dev/.claude`; null for a Windows path. */
export function uncToLinuxPath(uncPath: string): string | null {
  const match = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)$/iu.exec(uncPath);
  return match ? match[1].replace(/\\/g, '/') : null;
}

/** The node an existing statusline command runs with, so the relay runs where it did. */
export function nodeCommandFrom(command: string | null | undefined): string {
  const first = /^\s*('[^']*'|"[^"]*"|\S+)/u.exec(command ?? '')?.[1] ?? '';
  const bare = first.replace(/^['"]|['"]$/g, '');
  return /(^|[\\/])node(\.exe)?$/iu.test(bare) ? first : 'node';
}

export interface Locations {
  codex: CodexHomeRef[];
  claude: ClaudeConfigRef[];
}

/** `wsl.exe -l --running -q` prints UTF-16 unless WSL_UTF8 is set. */
export function parseRunningDistros(output: Buffer): string[] {
  const text = output.includes(0) ? output.toString('utf16le') : output.toString('utf8');
  return text.replace(/^﻿/u, '').split(/\r?\n/u).map((name) => name.trim()).filter(Boolean);
}

export interface WslUsageProbe {
  /** The distributions running now; listing them starts none. */
  runningDistros(): Promise<string[]>;
  /** The WSL user's homes; this asks a distribution, so it is called only while one runs. */
  homeRoots(): Promise<AgentRoots | null>;
}

const defaultWslProbe: WslUsageProbe = {
  runningDistros: () => new Promise((resolve) => {
    execFile('wsl.exe', ['-l', '--running', '-q'], { encoding: 'buffer', timeout: 8000, windowsHide: true }, (error, stdout) => {
      resolve(error ? [] : parseRunningDistros(stdout));
    });
  }),
  homeRoots: () => agentRootsForCwd('/'),
};

/**
 * FR-USAGE-008: reading \\wsl.localhost of a stopped distribution starts it, and each start
 * launches WSLg, whose window takes the focus from the app in use. A stopped one is skipped.
 */
export function createUsageLocations(deps: { platform: NodeJS.Platform; local: AgentRoots; wsl: WslUsageProbe }): () => Promise<Locations> {
  const { platform, local, wsl } = deps;
  return async () => {
    const localSource: UsageSource = platform === 'win32' ? 'windows' : 'local';
    const out: Locations = {
      codex: [{ codexHome: local.codexHome, source: localSource }],
      claude: [{ configDir: local.claudeHome, source: localSource }],
    };
    if (platform !== 'win32') return out;
    const running = await wsl.runningDistros().catch(() => [] as string[]);
    if (running.length === 0) return out;
    const roots = await wsl.homeRoots().catch(() => null);
    const distro = /^\\\\[^\\]+\\([^\\]+)/u.exec(roots?.wslRoot ?? '')?.[1]?.toLowerCase();
    if (roots && distro && running.some((name) => name.toLowerCase() === distro) && roots.codexHome !== local.codexHome) {
      out.codex.push({ codexHome: roots.codexHome, source: 'wsl' });
      out.claude.push({ configDir: roots.claudeHome, source: 'wsl' });
    }
    return out;
  };
}

/** FR-USAGE-008 AC-3: while WSL is not read, its last readings stand in for it. */
export function holdWslReadings(held: readonly UsageReading[], fresh: UsageReading[], wslRead: boolean): UsageReading[] {
  return wslRead ? fresh : [...fresh, ...held];
}

const exists = (dir: string) => fs.stat(dir).then((stat) => stat.isDirectory(), () => false);

async function originalCommand(configDir: string): Promise<string | null> {
  const read = async (file: string) => JSON.parse(await fs.readFile(path.join(configDir, file), 'utf8').catch(() => 'null'));
  const state = await read(CLAUDE_RELAY_STATE_FILE).catch(() => null);
  if (state?.original?.command) return state.original.command;
  const settings = await read('settings.json').catch(() => null);
  return typeof settings?.statusLine?.command === 'string' ? settings.statusLine.command : null;
}

/** `/home/dev/x` under the WSL share this config folder is on: `\\wsl.localhost\Ubuntu\home\dev\x`. */
function linuxToUnc(linuxPath: string, uncConfigDir: string): string | null {
  const root = /^(\\\\wsl(?:\.localhost|\$)\\[^\\]+)/iu.exec(uncConfigDir)?.[1];
  return root ? `${root}${linuxPath.replace(/\//g, '\\')}` : null;
}

const run = (file: string, args: string[]) => new Promise<boolean>((resolve) => {
  execFile(file, args, { timeout: 8000, windowsHide: true }, (error) => resolve(!error));
});

/**
 * Whether Claude Code can start the relay with this node; without it the statusline would vanish.
 * A path is checked on disk; a bare `node` is looked up where Claude Code runs.
 */
async function defaultNodeExists(ref: ClaudeConfigRef, nodeCommand: string): Promise<boolean> {
  const bare = nodeCommand.replace(/^['"]|['"]$/g, '');
  if (bare !== 'node') {
    const target = ref.source === 'wsl' ? linuxToUnc(bare, ref.configDir) : bare;
    return target ? fs.stat(target).then(() => true, () => false) : false;
  }
  const [file, args] = bareNodeLookup(ref, process.platform, process.env.SHELL);
  return run(file, args);
}

/**
 * FR-USAGE-003 AC-1: how to look up a bare `node` the way that Claude finds it. Claude Code runs in
 * a terminal whose login profile set PATH (nvm, ~/.local/opt/node, ...); the daemon may have been
 * started without it. So outside Windows the lookup goes through a login shell, as for WSL.
 */
export function bareNodeLookup(ref: ClaudeConfigRef, platform: NodeJS.Platform, shell: string | undefined): [string, string[]] {
  if (ref.source === 'wsl') {
    // The distro is the one the folder is on.
    const distro = wslDistroOf(ref.configDir);
    return ['wsl.exe', [...(distro ? ['-d', distro] : []), '-e', 'bash', '-lc', 'command -v node']];
  }
  if (platform === 'win32') return ['where', ['node']];
  return [shell || 'bash', ['-lc', 'command -v node']];
}

/**
 * FR-USAGE-005 AC-5: watches one file for changes; returns what stops watching. While canRead
 * answers false the file is not touched.
 */
export type PollFile = (file: string, intervalMs: number, onChange: () => void, canRead?: () => boolean) => () => void;

/** With the read delay this keeps a new record on screen within 2 seconds. */
export const USAGE_POLL_MS = 1000;

/**
 * @req FR-USAGE-005 AC-5: stat polling, because change events do not arrive over \\wsl.localhost.
 * The guard is asked before every look (FR-USAGE-008). The timer never keeps the server from exiting.
 */
export const pollFileByStat: PollFile = (file, intervalMs, onChange, canRead) => {
  let last: string | null = null;
  let busy = false;
  const look = async () => {
    if (canRead && !canRead()) return;
    const stat = await fs.stat(file).catch(() => null);
    const mark = stat ? `${stat.mtimeMs}:${stat.size}` : '';
    if (last !== null && mark !== last) onChange();
    last = mark;
  };
  const tick = () => {
    if (busy) return;
    busy = true;
    void look().catch(() => { /* the next tick looks again */ }).finally(() => { busy = false; });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick(); // the baseline, so a write before the first interval is a change
  return () => clearInterval(timer);
};

/** `\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude` → `Ubuntu`; null for a Windows path. */
function wslDistroOf(configDir: string): string | null {
  return /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)/iu.exec(configDir)?.[1] ?? null;
}

const isWslCommand = (command: string) => /(^|[\\/])wsl(\.exe)?$/iu.test(command.replace(/^['"]|['"]$/g, ''));

/** How a terminal session's shell was started. */
export interface ShellLaunch {
  command: string;
  args: readonly string[];
}

/**
 * The distribution a session runs in: the -d/--distribution name, null for the default one, and
 * undefined when it is not a WSL session or the name cannot be told.
 */
function launchDistro(launch: ShellLaunch): string | null | undefined {
  if (!isWslCommand(launch.command)) return undefined;
  const at = launch.args.findIndex((arg) => arg === '-d' || arg === '--distribution');
  if (at < 0) return null;
  return launch.args[at + 1] || undefined;
}

/**
 * @req FR-USAGE-005 AC-5 FR-USAGE-008: whether a live session keeps this distribution running, so
 * reading its files cannot start it. A session in the default distribution counts only when the
 * default is known to be this one; anything unclear counts as not held.
 */
export function sessionsHoldDistro(launches: readonly ShellLaunch[], distro: string, defaultDistro: string | null): boolean {
  const same = (name: string | null) => name !== null && name.toLowerCase() === distro.toLowerCase();
  return launches.some((launch) => {
    const held = launchDistro(launch);
    return held === null ? same(defaultDistro) : held !== undefined && same(held);
  });
}

export interface UsageSourcesDeps {
  locations?: () => Promise<Locations>;
  nodeExists?: (ref: ClaudeConfigRef, nodeCommand: string) => Promise<boolean>;
  pollFile?: PollFile;
  /** FR-USAGE-005 AC-5: whether a live BuilderGate session holds this WSL distribution. */
  wslHeld?: (distro: string) => boolean;
  /** FR-USAGE-005 AC-5: calls the listener as each BuilderGate session starts; returns what unsubscribes. */
  shellStarts?: (listener: (launch: ShellLaunch) => void) => () => void;
  /** Runs fn after ms; returns what cancels it. A fake clock in tests. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

/**
 * FR-USAGE-005 AC-5: when the rereads after a WSL session start are asked for. A distribution the tab
 * boots takes seconds to show as running; the service reads 500 ms after each ask, so about 0.5, 3
 * and 10 seconds after the start. A fixed few, never per tick.
 */
export const WSL_START_REREAD_MS: readonly number[] = [0, 2500, 9500];

const scheduleTimer = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export function createUsageSources(deps: UsageSourcesDeps = {}) {
  const codex = createCodexUsageReader();
  const locations = deps.locations ?? createUsageLocations({ platform: process.platform, local: defaultAgentRoots(), wsl: defaultWslProbe });
  const nodeExists = deps.nodeExists ?? defaultNodeExists;
  const pollFile = deps.pollFile ?? pollFileByStat;
  const wslHeld = deps.wslHeld ?? (() => false);
  const schedule = deps.schedule ?? scheduleTimer;
  let heldWsl: UsageReading[] = [];
  // @req FR-USAGE-005 AC-5: the relay files of the folders the last read reached are watched. A WSL
  // file is looked at only while a BuilderGate session holds its distribution (FR-USAGE-008): no
  // wsl.exe runs on this path, and a held distribution cannot be started by the stat.
  let onUsageChange: (() => void) | null = null;
  let claudeRead: ClaudeConfigRef[] = [];
  const polls = new Map<string, () => void>();
  // @req FR-USAGE-005 AC-5: the tries after a WSL session start; the first read that lists the WSL
  // folder (and so watches it) cancels the rest. A later start begins the tries again.
  let retries: Array<() => void> = [];
  const stopRetries = () => {
    for (const cancel of retries) cancel();
    retries = [];
  };
  const rereadUntilWslWatched = () => {
    stopRetries();
    retries = WSL_START_REREAD_MS.map((ms) => schedule(() => {
      if (claudeRead.some((ref) => ref.source === 'wsl')) stopRetries();
      else onUsageChange?.();
    }, ms));
  };
  const syncPolls = () => {
    const wanted = new Map(onUsageChange ? claudeRead.map((ref) => [path.join(ref.configDir, CLAUDE_USAGE_FILE), ref] as const) : []);
    for (const [file, stop] of polls) {
      if (wanted.has(file)) continue;
      stop();
      polls.delete(file);
    }
    for (const [file, ref] of wanted) {
      if (polls.has(file)) continue;
      const distro = ref.source === 'wsl' ? wslDistroOf(ref.configDir) : null;
      if (ref.source === 'wsl' && !distro) continue;
      polls.set(file, pollFile(file, USAGE_POLL_MS, () => onUsageChange?.(), distro ? () => wslHeld(distro) : undefined));
    }
  };
  /** Changes each Claude folder that exists; a failure is kept for its folder and the rest go on. */
  const changeClaudeFolders = async <T extends object>(change: (ref: ClaudeConfigRef) => Promise<T>, failed: T) => {
    const results: Array<{ configDir: string; source: UsageSource; error?: string } & T> = [];
    for (const { configDir, source } of (await locations()).claude) {
      if (!(await exists(configDir))) continue;
      try {
        results.push({ configDir, source, ...(await change({ configDir, source })) });
      } catch (error) {
        results.push({ configDir, source, ...failed, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  };
  /** How the Claude of this folder runs a script in it: the folder as Claude sees it and a node that is there. */
  const scriptLaunch = async (ref: ClaudeConfigRef) => {
    const commandPath = ref.source === 'wsl' ? uncToLinuxPath(ref.configDir) : ref.configDir.replace(/\\/g, '/');
    if (!commandPath) throw new Error('the WSL path could not be mapped');
    const nodeCommand = nodeCommandFrom(await originalCommand(ref.configDir));
    if (!(await nodeExists(ref, nodeCommand))) throw new Error(`node was not found for this Claude (${nodeCommand}); its settings were left as they are`);
    return { configDir: ref.configDir, commandPath, nodeCommand };
  };
  return {
    watchUsage(onChange: () => void): () => void {
      onUsageChange = onChange;
      syncPolls();
      // @req FR-USAGE-005 AC-5: a WSL session may start a distribution the last read skipped; one
      // reread puts its folder in the watch list without waiting for the interval.
      const unsubscribe = deps.shellStarts?.((launch) => {
        if (isWslCommand(launch.command)) rereadUntilWslWatched();
      });
      return () => {
        unsubscribe?.();
        stopRetries();
        onUsageChange = null;
        syncPolls();
      };
    },
    async readReadings(): Promise<UsageReading[]> {
      const where = await locations();
      claudeRead = where.claude;
      syncPolls();
      const [codexReadings, claudeReadings] = await Promise.all([
        codex.read(where.codex).catch(() => []),
        readClaudeUsage(where.claude).catch(() => []),
      ]);
      const fresh = [...claudeReadings, ...codexReadings];
      const wslRead = where.claude.some((ref) => ref.source === 'wsl');
      if (wslRead) heldWsl = fresh.filter((reading) => reading.source === 'wsl');
      return holdWslReadings(heldWsl, fresh, wslRead);
    },
    async setClaudeCollection(on: boolean): Promise<ClaudeCollectionDirStatus[]> {
      return changeClaudeFolders(async (ref) => {
        if (on) await installClaudeRelay(await scriptLaunch(ref));
        else await uninstallClaudeRelay(ref.configDir);
        return relayStatus(ref.configDir);
      }, { installed: false, drifted: false });
    },
    // @req FR-SBOARD-013 AC-2 AC-3
    async setClaudeCompactHook(on: boolean): Promise<ClaudeCompactHookDirStatus[]> {
      return changeClaudeFolders(async (ref) => {
        if (on) await installClaudeCompactHook(await scriptLaunch(ref));
        else await uninstallClaudeCompactHook(ref.configDir);
        return { installed: on };
      }, { installed: false });
    },
    async claudeCollectionStatus(): Promise<ClaudeCollectionDirStatus[]> {
      const results: ClaudeCollectionDirStatus[] = [];
      for (const ref of (await locations()).claude) {
        if (!(await exists(ref.configDir))) continue;
        results.push({ configDir: ref.configDir, source: ref.source, ...(await relayStatus(ref.configDir).catch(() => ({ installed: false, drifted: false }))) });
      }
      return results;
    },
  };
}
