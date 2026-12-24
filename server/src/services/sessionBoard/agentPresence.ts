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
  // What is in front is known, and an editor or a pager is no agent, whatever was seen or registered before.
  if (front?.is === 'program') return front.agent !== null && (SEEN_ON_SCREEN.has(front.agent) || (isRegistered(seen) && seen.agentStatus !== 'completed'));
  if (seen.foregroundAppId) return true;
  // Back at the prompt the choice of an ended agent can still stand on the screen, so it counts only during a command.
  if (runningCommand && seen.awaitingInput) return true;
  return !front && Boolean(runningCommand) && endsWithAgent(runningCommand ?? '');
}

// @req FR-DEC-006 AC-3
// @req FR-TGS-002 AC-3
/** The agent of a session and what it does; null when none is there, whatever kind was registered for the tab. */
export function presentAgent(seen: AgentSignals, activity: string | undefined): { kind: string; status: string } | null {
  if (!isAgentSession(seen)) return null;
  return detectSessionAgent(seen, seen, activity) ?? { kind: 'unknown', status: activity ?? 'running' };
}

/** What else is known of the tab. */
export type AgentHistory = AgentSignals & { lastSeenAt?: string; agentWasSeen?: boolean };

/** How long an agent opened over MCP may take until it is seen. */
const AGENT_START_MS = 2 * 60_000;

// @req FR-TGS-002 AC-3
/** Whether one is there is being asked of the operating system. */
export const isAgentLookedFor = (seen: AgentSignals): boolean => seen.front?.is === 'looking' && !isAgentSession(seen);

// @req FR-TGS-002 AC-3
/** None was seen yet, but one may be in a moment. Its status may stay so for good, so it counts only for a while. */
export function isAgentStarting(seen: AgentHistory, now = Date.now()): boolean {
  // Opened with a first prompt it is ready at once; then what its command runs before it tells.
  const opened = seen.agentStatus === 'starting' || (seen.agentStatus === 'ready' && seen.front?.is === 'program');
  return opened && !seen.agentWasSeen && now - Date.parse(seen.lastSeenAt ?? '') < AGENT_START_MS;
}

// @req FR-TGS-002 AC-3
/** An agent was registered and the shell is not known to be in front, but nothing shows that the agent is. */
export const isAgentUnsure = (seen: AgentSignals): boolean => isRegistered(seen) && seen.front?.is !== 'shell' && seen.front?.is !== 'looking' && !isAgentSession(seen);

/** A text may be typed only when it is 'here'. looking: asked of the operating system now. awaited: may be there in a moment, or cannot be told. */
export type AgentPresence = 'here' | 'looking' | 'awaited' | 'none';

// @req FR-MSG-004 AC-1 AC-6
// @req FR-LOOP-008 AC-11
/** mayReturn: a restart may still bring the agent back. */
export function agentPresence(seen: AgentHistory, mayReturn = false, now = Date.now()): AgentPresence {
  if (isAgentSession(seen)) return 'here';
  if (isAgentLookedFor(seen)) return 'looking';
  return mayReturn || isAgentStarting(seen, now) || isAgentUnsure(seen) ? 'awaited' : 'none';
}

// @req FR-MCP-002 AC-11
/**
 * What would take a message for an agent: an agent, a program that may be one nobody registered ('other'), or neither ('away').
 * null: cannot be told, or not yet. opening: open_agent starts one there now. detected: the agent on the screen counts too;
 * right after a restart it does not, because the restore names it before it has started.
 */
export function messageTaker(seen: AgentSignals, opening: boolean, detected: boolean): 'agent' | 'other' | 'away' | null {
  if (seen.front?.editor) return 'away';
  if (opening) return 'agent';
  if (!detected && seen.front?.is === 'looking') return null;
  if (isAgentSession(seen)) return 'agent';
  if (seen.front?.is === 'shell') return 'away';
  if (seen.front?.is !== 'program') return null;
  return detected && seen.foregroundAppId ? 'agent' : 'other';
}
