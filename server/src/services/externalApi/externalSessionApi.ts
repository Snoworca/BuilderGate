import type { AgentSessionMeta } from '../sessionBoard/sessionDesk.js';
import type { ExternalApiTokenView } from './externalApiTokenStore.js';

export type ExternalCallKind = ExternalCall['kind'];

/** One open terminal tab, alive or not. */
export interface ExternalSession {
  sessionKey: string;
  sessionId: string;
  name: string;
  terminalTitle?: string;
  workspaceId: string;
  workspaceName: string;
  live: boolean;
  agentStatus: string;
  lastActivityAt: string | null;
}

export type ExternalCall =
  | { kind: 'input'; body: unknown }
  | { kind: 'list' }
  | { kind: 'status'; session: string }
  | { kind: 'output'; session: string; lines?: unknown }
  | { kind: 'control'; session: string; body: unknown };

/** What a call leaves in the call record beside the token and the result. @req OBS-MCP-002 */
export interface ExternalCallTrace {
  session?: { sessionKey: string; name: string };
  byLead?: boolean;
  assignmentId?: string;
  promptHash?: string;
  promptPreview?: string;
  lineCount?: number;
  action?: string;
}

export interface ExternalCallAnswer {
  status: number;
  body: Record<string, unknown>;
  trace: ExternalCallTrace;
}

export interface ExternalSessionApiDeps {
  sessions: () => ExternalSession[];
  /** undefined while the role store is off. */
  roles: () => { leadSessionKey(): string | null; roleOf(sessionKey: string): string | null } | undefined;
  /** undefined while the session board is off. */
  board: () => { get(sessionKey: string): AgentSessionMeta | undefined } | undefined;
  readText: (sessionId: string, lines: number) => string | null;
  bracketedPaste: (sessionId: string) => boolean;
  /** The gateway delivery the MCP tools use. */
  deliver: (delivery: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export interface ExternalSessionApi {
  call(token: ExternalApiTokenView, request: ExternalCall, sourceIp: string): Promise<ExternalCallAnswer>;
}

export function createExternalSessionApi(_deps: ExternalSessionApiDeps): ExternalSessionApi {
  return { call: async () => ({ status: 0, body: {}, trace: {} }) };
}
