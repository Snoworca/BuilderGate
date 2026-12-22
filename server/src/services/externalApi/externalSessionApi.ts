import { searchMcpSessions } from '../McpSessionRegistryContract.js';
import type { AgentSessionMeta } from '../sessionBoard/sessionDesk.js';
import type { ExternalApiScope, ExternalApiTokenView } from './externalApiTokenStore.js';

/** The HTTP status of every code this API answers. */
const STATUS_OF = {
  VALIDATION_ERROR: 400,
  SCOPE_DENIED: 403,
  SESSION_OUT_OF_SCOPE: 403,
  TARGET_NOT_FOUND: 404,
  AMBIGUOUS_TARGET: 409,
  NO_LEAD_SESSION: 409,
  TARGET_NOT_LIVE: 409,
  MEMORY_STORE_UNAVAILABLE: 503,
} as const;

export type ExternalCallKind = ExternalCall['kind'];

/** @req IR-MCP-007 AC-6, IR-MCP-008 AC-6 */
const SCOPE_OF: Record<ExternalCallKind, ExternalApiScope> = {
  input: 'session:input',
  list: 'session:read',
  status: 'session:read',
  output: 'session:read',
  control: 'session:control',
};

const MAX_OUTPUT_LINES = 500;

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

interface Refusal { refused: keyof typeof STATUS_OF; message: string; candidates?: unknown[] }
interface Done { status: number; body: Record<string, unknown> }

/** @req FR-MCP-035, IR-MCP-007, IR-MCP-008 */
export function createExternalSessionApi(deps: ExternalSessionApiDeps): ExternalSessionApi {
  return {
    async call(token, request) {
      const trace: ExternalCallTrace = {};
      const needed = SCOPE_OF[request.kind];
      const result = token.scopes.includes(needed)
        ? await answer(token, request, trace)
        : refuse('SCOPE_DENIED', `This token does not have ${needed}`);
      if (!('refused' in result)) return { ...result, trace };
      const { refused: code, ...details } = result;
      return { status: STATUS_OF[code], body: { error: { code, ...details } }, trace };
    },
  };

  async function answer(token: ExternalApiTokenView, request: ExternalCall, trace: ExternalCallTrace): Promise<Done | Refusal> {
    if (request.kind === 'list') {
      const listed = deps.sessions().filter((session) => session.live && isInRange(token, session));
      return { status: 200, body: { sessions: listed.map(describe) } };
    }
    if (request.kind === 'input') return refuse('VALIDATION_ERROR', '');
    const session = findTarget(token, request.session, trace);
    if ('refused' in session) return session;
    if (request.kind === 'status') return { status: 200, body: { session: describe(session) } };
    return refuse('VALIDATION_ERROR', '');
  }

  /** The one session a call goes to, never another one in its place. */
  function findTarget(token: ExternalApiTokenView, name: string | undefined, trace: ExternalCallTrace): ExternalSession | Refusal {
    const session = name === undefined ? findLead() : findNamed(token, name);
    if ('refused' in session) return session;
    // @req FR-MCP-035 AC-4
    if (!isInRange(token, session)) return refuse('SESSION_OUT_OF_SCOPE', 'This token may not reach the Workspace of that session');
    // @req OBS-MCP-002 AC-1
    trace.session = idOf(session);
    trace.byLead = name === undefined;
    // @req FR-MCP-035 AC-5
    return session.live ? session : refuse('TARGET_NOT_LIVE', 'The terminal of that session is not running');
  }

  // @req FR-MCP-035 AC-3
  function findLead(): ExternalSession | Refusal {
    const roles = deps.roles();
    if (!roles) return refuse('MEMORY_STORE_UNAVAILABLE', 'The role store is off, so the lead session is unknown; name a session');
    const leadKey = roles.leadSessionKey();
    if (leadKey === null) return refuse('NO_LEAD_SESSION', 'There is no lead session; name a session');
    return deps.sessions().find(({ sessionKey }) => sessionKey === leadKey) ?? refuse('TARGET_NOT_LIVE', 'The lead session is closed');
  }

  // @req FR-MCP-035 AC-1 AC-2
  function findNamed(token: ExternalApiTokenView, name: string): ExternalSession | Refusal {
    const found = exactMatches(deps.sessions(), name);
    if (found.length === 1) return found[0];
    if (found.length === 0) return refuse('TARGET_NOT_FOUND', 'No session has exactly this key, name or terminal title');
    const refusal = refuse('AMBIGUOUS_TARGET', 'More than one session has this name; use the session key');
    if (!token.scopes.includes('session:read')) return refusal;
    const candidates = found.filter((session) => isInRange(token, session)).map((session) => ({ ...idOf(session), workspace: session.workspaceName }));
    return { ...refusal, candidates };
  }

  // @req IR-MCP-008 AC-1 AC-2
  function describe(session: ExternalSession): Record<string, unknown> {
    const { sessionKey, name, workspaceId, workspaceName, agentStatus, lastActivityAt } = session;
    const role = deps.roles()?.roleOf(sessionKey) ?? null;
    const known = { sessionKey, name, workspace: { id: workspaceId, name: workspaceName }, role, agentStatus, lastActivityAt };
    const board = deps.board();
    if (!board) return known;
    const { project = null, duty = null, goal = null, progress = null } = board.get(sessionKey) ?? {};
    return { ...known, project, duty, goal, progress };
  }
}

function refuse(refused: Refusal['refused'], message: string): Refusal {
  return { refused, message };
}

function isInRange(token: ExternalApiTokenView, session: ExternalSession): boolean {
  return token.workspaceIds === null || token.workspaceIds.includes(session.workspaceId);
}

function idOf({ sessionKey, name }: ExternalSession): { sessionKey: string; name: string } {
  return { sessionKey, name };
}

const EXACT_NAME_MATCHES: readonly unknown[] = ['exact-alias', 'exact-terminal-title'];

/** What the shared session search calls exact. A key is unique, so it wins; a dead session does not hide a live namesake. */
function exactMatches(sessions: ExternalSession[], name: string): ExternalSession[] {
  const registry = sessions.map((session) => ({
    sessionKey: session.sessionKey,
    sessionId: session.sessionId,
    name: session.name.normalize('NFC'),
    terminalTitle: session.terminalTitle?.normalize('NFC'),
  }));
  const { matches } = searchMcpSessions({ query: name.normalize('NFC'), registry });
  const keysOf = (isWanted: (matchType: unknown) => boolean) => matches.filter((match) => isWanted(match.matchType)).map((match) => match.sessionKey);
  const byKey = keysOf((matchType) => matchType === 'exact-session-key');
  const wanted = byKey.length > 0 ? byKey : keysOf((matchType) => EXACT_NAME_MATCHES.includes(matchType));
  const found = sessions.filter(({ sessionKey }) => wanted.includes(sessionKey));
  const live = found.filter((session) => session.live);
  return live.length > 0 ? live : found;
}
