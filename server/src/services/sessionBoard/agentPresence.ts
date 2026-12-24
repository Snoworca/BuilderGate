// FR-SBOARD-001 AC-2 AC-4: whether a coding agent is in a live session right now. The registered kind of a tab is never
// taken back, so it counts only for agents the screen detection does not know.
import { detectSessionAgent } from '../messenger/agentDetection.js';

const SEEN_ON_SCREEN: ReadonlySet<string> = new Set(['claude', 'codex', 'hermes', 'opencode']);
const NOT_AN_AGENT: ReadonlySet<string> = new Set(['', 'terminal', 'unknown']);

// The foreground detection reads only the first word of a command line: `cd app; claude` is no agent to it.
const AGENT_IN_COMMAND = /(?:^|[;&|])\s*(?:claude|codex|hermes|opencode)(?:\.(?:exe|cmd|ps1))?(?=$|[\s;&|])/i;

export interface AgentSignals {
  foregroundAppId: string | null;
  /** The command line the shell is still in, or null at its prompt. */
  runningCommand?: string | null;
  /** The screen shows an agent's choice. */
  awaitingInput?: boolean;
  agentKind?: string;
  agentStatus?: string;
}

// @req FR-SBOARD-001 AC-1 AC-2 AC-4
export function isAgentSession(seen: AgentSignals): boolean {
  if (seen.foregroundAppId) return true;
  // Back at the prompt the choice of an ended agent can still stand on the screen, so it counts only during a command.
  if (seen.runningCommand && (seen.awaitingInput || AGENT_IN_COMMAND.test(seen.runningCommand))) return true;
  const kind = seen.agentKind ?? '';
  return !NOT_AN_AGENT.has(kind) && !SEEN_ON_SCREEN.has(kind) && seen.agentStatus !== 'completed';
}

// @req FR-DEC-006 AC-3
// @req FR-TGS-002 AC-3
/** The agent of a session and what it does; null when none is there, whatever kind was registered for the tab. */
export function presentAgent(seen: AgentSignals, activity: string | undefined): { kind: string; status: string } | null {
  if (!isAgentSession(seen)) return null;
  return detectSessionAgent(seen, seen, activity) ?? { kind: 'unknown', status: activity ?? 'running' };
}

/** How long an agent opened over MCP may take until it is seen. */
const AGENT_START_MS = 2 * 60_000;

// @req FR-TGS-002 AC-3
/** The tab was opened for an agent that has not come up yet. Its status may stay so for good, so it counts only for a while. */
export function isAgentStarting(seen: AgentSignals & { lastSeenAt?: string }, now = Date.now()): boolean {
  return seen.agentStatus === 'starting' && now - Date.parse(seen.lastSeenAt ?? '') < AGENT_START_MS;
}
