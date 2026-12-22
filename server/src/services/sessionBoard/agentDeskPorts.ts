// What the agent desk needs from the role registry and the terminals.
import type { RoleSnapshot } from '../roles/RoleRegistry.js';
import type { AgentDeskPorts } from './agentDesk.js';

/** The server itself types a report: the sender was checked when it was sent. */
const SERVER_ACTOR = { type: 'session-board', sessionKey: '0', scopes: ['mcp:message.paste', 'mcp:message.submit'] };

// @req FR-SBOARD-010 AC-2
export function rolesOf(snapshot: () => RoleSnapshot | undefined): AgentDeskPorts['roles'] {
  return {
    leadSessionKey: () => snapshot()?.lead?.sessionKey ?? null,
    coordinatorsOf: (workspaceId) => (snapshot()?.coordinators ?? []).filter((role) => role.workspaceId === workspaceId).map((role) => role.sessionKey),
  };
}

const DECLARED_BUSY_LIMIT_MS = 300_000;

// @req FR-SBOARD-008 AC-7
/** The decision hold reasons for a report: an agent that forgot to say it is idle does not keep its reports for good. */
export function reportHoldReasons(reasons: readonly string[], screen: { status: string; lastActiveAt: string } | null, nowMs = Date.now()): readonly string[] {
  // Busy on an idle screen is only what the agent declared.
  const declaredOnly = reasons.length === 1 && reasons[0] === 'SESSION_BUSY' && screen?.status === 'idle';
  return declaredOnly && nowMs - Date.parse(screen.lastActiveAt) >= DECLARED_BUSY_LIMIT_MS ? [] : reasons;
}

// @req FR-SBOARD-008 AC-3 AC-5
export function reportDelivery(deliver: (delivery: Record<string, unknown>) => Promise<Record<string, unknown>>): AgentDeskPorts['deliver'] {
  return async (sessionKey, prompt, submit) => {
    try {
      const result = await deliver({ sessionKey, source: 'mcp-message-send', prompt, deliveryMode: submit ? 'submit' : 'paste', actor: SERVER_ACTOR });
      if (result.ok !== true) return 'refused';
      return result.status === 'held' ? 'held' : 'typed';
    } catch (error) {
      console.warn('[SessionBoard] could not type a report:', error);
      return 'refused';
    }
  };
}
