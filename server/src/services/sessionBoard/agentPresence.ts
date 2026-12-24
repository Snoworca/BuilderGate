// FR-SBOARD-001 AC-2 AC-4, FR-DEC-006 AC-3, FR-TGS-002 AC-3: whether a coding agent is in a live session right now. The
// registered kind of a tab is never taken back and may be any first word of a command, so it is never enough by itself:
// a text typed after the agent ended would be run by the shell.
import { detectSessionAgent } from '../messenger/agentDetection.js';
import type { SessionFront } from './sessionFront.js';

const SEEN_ON_SCREEN: ReadonlySet<string> = new Set(['claude', 'codex', 'hermes', 'opencode']);
const NOT_AN_AGENT: ReadonlySet<string> = new Set(['', 'terminal', 'unknown']);

// The foreground detection reads only the first word of a command line: `cd app; NAME=x claude` is no agent to it.
const AGENT_COMMAND = /^\s*(?:\w+=\S*\s+)*(?:npx\s+(?:-\S+\s+)*)?(?:\S*[\\/])?(?:claude|codex|hermes|opencode)(?:\.(?:exe|cmd|ps1))?(?=$|\s)/i;
const endsWithAgent = (commandLine: string): boolean => AGENT_COMMAND.test(commandLine.split(/&&|\|\||[;|&]/).filter((part) => part.trim() !== '').at(-1) ?? '');

export interface AgentSignals {
  foregroundAppId: string | null;
  /** The command line the shell is still in, or null at its prompt. */
  runningCommand?: string | null;
  /** The screen shows an agent's choice. */
  awaitingInput?: boolean;
  agentKind?: string;
  agentStatus?: string;
  /** What is in front of the terminal; absent where the server cannot tell. */
  front?: SessionFront;
}

const isRegistered = ({ agentKind = '' }: AgentSignals): boolean => !NOT_AN_AGENT.has(agentKind);

// @req FR-SBOARD-001 AC-1 AC-2 AC-4
export function isAgentSession(seen: AgentSignals): boolean {
  const { front, runningCommand } = seen;
  if (front?.is === 'shell') return false;
  if (seen.foregroundAppId || front?.agent) return true;
  // Back at the prompt the choice of an ended agent can still stand on the screen, so it counts only during a command.
  if (runningCommand && seen.awaitingInput) return true;
  if (!front || front.is === 'looking') return Boolean(runningCommand) && endsWithAgent(runningCommand ?? '');
  return front.is === 'program' && isRegistered(seen) && !SEEN_ON_SCREEN.has(seen.agentKind ?? '') && seen.agentStatus !== 'completed';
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
/** None is seen yet, but one may be in a moment. Its status may stay so for good, so it counts only for a while. */
export function isAgentStarting(seen: AgentSignals & { lastSeenAt?: string }, now = Date.now()): boolean {
  if (seen.front?.is === 'looking') return true;
  // Opened with a first prompt it is ready at once; then what its command runs before it tells.
  const opened = seen.agentStatus === 'starting' || (seen.agentStatus === 'ready' && seen.front?.is === 'program');
  return opened && now - Date.parse(seen.lastSeenAt ?? '') < AGENT_START_MS;
}

// @req FR-TGS-002 AC-3
/** An agent was registered and the shell is not known to be in front, but nothing shows that the agent is. */
export const isAgentUnsure = (seen: AgentSignals): boolean => isRegistered(seen) && seen.front?.is !== 'shell' && !isAgentSession(seen);
