// SEC-MCP-007 AC-2: reading the process list of Windows takes seconds, and the caller of a webhook waits for its answer. The
// search for waiting editors reads it every 20 seconds anyway: an agent in the last one that still runs is still in front.
import { descendantsOf, type ProcessInfo } from '../agentSession/agentSessionResolver.js';
import { SessionFrontReader, type SessionFront, type TerminalRef } from './sessionFront.js';

/** Windows gives the number of an ended process to a new one, so an older list does not count. */
const LIST_COUNTS_MS = 60_000;

/** False also for a process that this server may not ask about. */
function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0); // sends nothing
    return true;
  } catch {
    return false;
  }
}

export interface LastProcessesDeps {
  listProcesses: () => Promise<ProcessInfo[]>;
  platform?: NodeJS.Platform;
  now?: () => number;
  isRunning?: (pid: number) => boolean;
}

export class LastProcesses {
  private last: { from: number; rows: ProcessInfo[] } | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: LastProcessesDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Reads the process list, and keeps it. */
  readonly listProcesses = async (): Promise<ProcessInfo[]> => {
    const from = this.now();
    const rows = await this.deps.listProcesses();
    this.last = { from, rows };
    return rows;
  };

  /**
   * What the last list shows in front, without what has ended since. Only an agent in it tells something: what was started
   * since is not in it. Undefined where another list tells, or when the shell showed a prompt (at promptAt) since that list.
   */
  readonly front = async (terminal: TerminalRef, promptAt: number): Promise<SessionFront | undefined> => {
    const { platform = process.platform, isRunning = isProcessRunning } = this.deps;
    if (platform !== 'win32' || !this.last || terminal.pid === null) return undefined;
    const { from, rows } = this.last;
    if (promptAt >= from || this.now() - from > LIST_COUNTS_MS) return undefined;
    const running = descendantsOf(terminal.pid, rows).filter(({ pid }) => isRunning(pid));
    const reader = new SessionFrontReader({ platform, listProcesses: async () => running });
    await reader.listProcesses();
    return reader.read(terminal);
  };
}
