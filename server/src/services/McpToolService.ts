import crypto from 'node:crypto';
import type { Handoff } from './sessionBoard/handoffLog.js';
import type { McpCallerProcessResolver, McpCallerRecheck, McpCallerSession } from './mcpCallerSession.js';
import { createMcpProcessClaims, type McpProcessClaimRequest, type McpProcessClaims } from './mcpProcessClaims.js';
import net from 'node:net';
import {
  createDefaultMcpSecurityConfig,
  getDefaultMcpSessionScopes,
  MCP_TERMINAL_INPUT_SCOPE,
  matchesWhitelist,
  mintMcpCapabilityToken,
  resolveWhitelistedClientAddress,
  validateMcpAgentStatus,
  validateMcpSecurityConfig,
  verifyMcpCapabilityToken,
} from './McpSecurityContract.js';
import { MCP_KEYS_MAX, parseMcpKeys, type ParsedMcpKey } from './terminalKeys.js';
import { CONTROL_CHARACTERS_REFUSED, hasControlCharacters, withLfLineBreaks } from './promptText.js';
import {
  MCP_MESSAGE_SEND_TOOL,
  MCP_PEER_TOOL_DESCRIPTIONS,
  MCP_PEER_TOOL_NAMES,
  MCP_PEER_TOOL_SCHEMAS,
  PEER_RELAY_REFUSED,
  callMcpPeerTool,
  isMcpPeerTool,
  isPeerRelay,
  MCP_TERMINAL_INPUT_TOOL,
  splitPeerTarget,
  type McpPeerLinks,
  type McpQueuedTool,
} from './McpPeerTools.js';
import {
  MCP_FILE_UPLOAD_TOOL,
  MCP_FILE_UPLOAD_TOOL_DESCRIPTION,
  MCP_FILE_UPLOAD_TOOL_SCHEMA,
  callMcpFileUploadTool,
  type McpFileUploadPort,
} from './McpFileUploadTools.js';
import {
  MCP_MANAGEMENT_TOOL_DESCRIPTIONS,
  MCP_MANAGEMENT_TOOL_NAMES,
  MCP_MANAGEMENT_TOOL_SCHEMAS,
  callMcpManagementTool,
  isMcpManagementTool,
  type McpWorkspaceControl,
} from './McpManagementTools.js';
import {
  MCP_LOOP_TOOL_DESCRIPTIONS,
  MCP_LOOP_TOOL_NAMES,
  MCP_LOOP_TOOL_SCHEMAS,
  callMcpLoopTool,
  isMcpLoopTool,
  type McpLoopControl,
} from './McpLoopTools.js';
import {
  MCP_TODO_TOOL_DESCRIPTIONS,
  MCP_TODO_TOOL_NAMES,
  MCP_TODO_TOOL_SCHEMAS,
  callMcpTodoTool,
  isMcpTodoTool,
  type McpTodoControl,
} from './McpTodoTools.js';
import { MCP_TELEGRAM_SEND_DESCRIPTION, MCP_TELEGRAM_SEND_SCHEMA, MCP_TELEGRAM_SEND_TOOL, callMcpTelegramSendTool, type McpTelegramControl } from './McpTelegramTools.js';
import type { TodoAuthor } from './todo/TodoService.js';
import {
  MCP_DECISION_TOOL_DESCRIPTIONS,
  MCP_DECISION_TOOL_NAMES,
  MCP_DECISION_TOOL_SCHEMAS,
  DECISION_PEER_RELAY_REFUSED,
  DECISION_REQUEST_TOOL,
  callMcpDecisionTool,
  decisionAuditExtras,
  isMcpDecisionTool,
  type McpDecisionControl,
} from './McpDecisionTools.js';
import type { DecisionRequester } from './decision/DecisionService.js';
import { decisionSkill, type DecisionSkill } from './decision/decisionSkill.js';
import { answerMcpSkillsRequest, mcpSkillsCapabilities } from './McpSkillsExtension.js';
import {
  MCP_ROOM_TOOL_DESCRIPTIONS,
  MCP_ROOM_TOOL_NAMES,
  MCP_ROOM_TOOL_SCHEMAS,
  callMcpRoomTool,
  isMcpRoomTool,
  type McpRoomControl,
} from './McpRoomTools.js';
import {
  MCP_MEMORY_TOOL_DESCRIPTIONS,
  MCP_MEMORY_TOOL_NAMES,
  MCP_MEMORY_TOOL_SCHEMAS,
  callMcpMemoryTool,
  isMcpMemoryTool,
  isSwitchableMemoryTool,
  memoryAuditTarget,
  type McpMemoryControl,
} from './McpMemoryTools.js';
import { inputOutcomeOf } from './McpGatewayDeliveryResult.js';
import { AGENT_AWAY_CODE } from './mainConversationDelivery.js';
import { leadProtected } from './roles/RoleRegistry.js';
import type { FindRoleRecipient } from './roles/roleRecipient.js';
import {
  MCP_BOARD_INSTRUCTIONS,
  MCP_BOARD_REMARKS,
  MCP_BOARD_TOOL_DESCRIPTIONS,
  MCP_BOARD_TOOL_NAMES,
  MCP_BOARD_TOOL_SCHEMAS,
  MCP_MISSION_PROPERTIES,
  MCP_SET_PROGRESS_TOOL,
  callMcpBoardTool,
  isBoardDisabled,
  isMcpBoardTool,
  missionLine,
  readMission,
  openDesk,
  storeMission,
  withoutBoardText,
  withoutMission,
  type McpSessionBoard,
} from './McpBoardTools.js';
import { MEMORY_STORE_UNAVAILABLE } from './memory/memoryDatabase.js';
import type { Mission } from './sessionBoard/agentDesk.js';
import { callFederated, withServerProperty } from './McpFederation.js';
import { cleanSenderField, defuseSenderTag, startsWithSenderTag } from './senderTag.js';

type StringRecord = Record<string, unknown>;

type McpToolServiceDeps = {
  /** FR-MCP-028: CPU, memory and disk figures of this server. */
  systemStats?: { snapshot: () => Promise<unknown> };
  /** FR-MCP-032: agent account usage of this server, read again unless refresh is false. */
  usage?: { snapshot: (input: { refresh: boolean; agent?: 'claude' | 'codex'; includeLoggedOut: boolean }) => Promise<unknown> };
  now?: () => string;
  audit?: (event: StringRecord) => void;
  log?: (event: StringRecord) => void;
  createAssignment?: (assignment: StringRecord) => unknown;
  deliverMessage?: (delivery: StringRecord) => unknown | Promise<unknown>;
  sessions?: unknown[] | (() => unknown[] | Promise<unknown[]>);
  listSessions?: (actorSessionKey: string | undefined, includeSelf: boolean) => unknown[] | StringRecord | Promise<unknown[] | StringRecord>;
  searchSessions?: (actorSessionKey: string | undefined, query: string, includeSelf: boolean) => unknown | Promise<unknown>;
  setSessionAlias?: (targetSessionKey: string, alias: string, actorSessionKey: string | undefined) => unknown | Promise<unknown>;
  claimCodes?: Map<string, StringRecord>;
  resolveClaimSession?: (sessionKey: string) => unknown;
  tokenStore?: {
    mint?: (request: StringRecord) => unknown | Promise<unknown>;
  };
  listener?: StringRecord | (() => StringRecord);
  agentLifecycle?: {
    openAgent?: (request: unknown) => unknown | Promise<unknown>;
    updateStatus?: (request: unknown) => unknown | Promise<unknown>;
    closeSession?: (request: unknown) => unknown | Promise<unknown>;
    closeSelf?: (request: unknown) => unknown | Promise<unknown>;
  };
  // FR-MCP-007 / FR-MCP-008
  workspaceControl?: McpWorkspaceControl;
  // FR-LOOP-007
  loopControl?: McpLoopControl;
  /** FR-TODO-005: the to-do list (buildergate.todo.*). */
  todoControl?: McpTodoControl;
  /** FR-TGS-005: reports of sessions to the user's Telegram chat (buildergate.telegram.send). */
  telegramControl?: McpTelegramControl;
  /** IR-DEC-002: decision requests (buildergate.decision.*). */
  decisionControl?: McpDecisionControl;
  /** FR-DEC-002: the authoring guide buildergate.decision.guide returns; read from SKILL.md at start when not given. */
  decisionSkill?: DecisionSkill;
  /** FR-MSG-007: messenger rooms (buildergate.room.*). */
  roomControl?: McpRoomControl;
  /** #287: long-term memory and the lead/coordinator registry; absent when memory.db could not be opened. */
  memoryControl?: McpMemoryControl;
  /** FR-MEM-023: the memory.enabled setting, read on every request; true when absent. */
  memoryEnabled?: () => boolean;
  /** SEC-MEM-003: the lead's sessionKey, whose tab MCP may not close. */
  leadSessionKey?: () => string | null;
  /** FR-SBOARD-020: told when a session opened a tab for another or sent it a message. */
  handedOver?: (handoff: Handoff) => void;
  /** FR-MCP-031: message.send's to; absent when memory.db could not be opened. */
  findRoleRecipient?: FindRoleRecipient;
  /** FR-SBOARD-006..FR-SBOARD-011: read on every request (FR-SBOARD-024). */
  sessionBoard?: McpSessionBoard;
  // FR-MCP-019: the MCP peer link (#233).
  peerLinks?: McpPeerLinks;
  // FR-MCP-021: one-use upload URLs (#234), and the MCP listener's own address for a call that has
  // no request address (one that came over a peer link).
  fileUploads?: McpFileUploadPort;
  mcpOrigin?: () => string | undefined;
  sleep?: (ms: number) => Promise<void>;
  // FR-MCP-010: user-registered agent launch commands (AgentAliasService), read on every request.
  getAgentAliases?: () => { claude?: readonly string[]; codex?: readonly string[] } | undefined;
};

type McpToolServiceState = {
  assignments: Map<string, StringRecord>;
  auditEvents: StringRecord[];
  validationResults: StringRecord[];
  listener: StringRecord;
  decisionSkill: DecisionSkill;
};

type McpHttpTransportSession = {
  protocolVersion: string;
  credential: StringRecord;
  bearerToken: string;
  /** FR-MCP-025: bound to a session by session.claim over an MCP-key connection. */
  boundFromFixedKey?: boolean;
  lastSeenAt: number;
};

type McpClaimCodeIssueOptions = {
  now?: () => string;
  ttlMs?: number;
  maxEntries?: number;
};

type McpHttpHandlerInput = {
  service: StringRecord;
  listenerController?: StringRecord;
  now?: () => number;
  sessionTtlMs?: number;
  maxSessions?: number;
  /** FR-MCP-026: the BuilderGate terminal session the client was started in, if any. */
  resolveCallerSession?: (request: { remoteAddress: string; listenerPort: number; clientPort: number }) => Promise<McpCallerSession | McpCallerRecheck | undefined>;
  /** FR-MCP-025 AC-7: the agent process behind a request, which a claim of the stateless protocol is kept for. */
  resolveCallerProcess?: McpCallerProcessResolver;
};

const MCP_SESSION_HEADER = 'mcp-session-id';
// IR-MCP-006: 2026-07-28 is served statelessly (per-request _meta); the legacy revisions keep the
// initialize + Mcp-Session-Id flow. DEFAULT is the legacy answer to an unknown initialize version.
const MODERN_MCP_PROTOCOL_VERSIONS: readonly string[] = ['2026-07-28'];
const LEGACY_MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26'];
export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [...MODERN_MCP_PROTOCOL_VERSIONS, ...LEGACY_MCP_PROTOCOL_VERSIONS];
const DEFAULT_MCP_PROTOCOL_VERSION = '2025-11-25';
const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';
const MCP_SERVER_INFO = { name: 'BuilderGate MCP Server', version: '0.10.13' };
const MCP_SERVER_INSTRUCTIONS = 'BuilderGate exposes its terminal sessions and workspaces. '
  + 'List workspaces and terminals first; address a workspace by workspaceId or workspaceName and a terminal by terminalId or terminalName. '
  + 'buildergate.terminal.exec types a command with Enter; pass waitMs to read the screen afterwards. '
  // FR-MCP-009 AC-5
  + "buildergate.terminal.read returns a terminal's text without sending input; use it to watch another session. "
  // FR-MCP-012 AC-8
  + 'buildergate.editor.open_markdown shows the user a markdown file or markdown text (saved to a file first) in the BuilderGate editor; '
  + 'buildergate.editor.open_code and buildergate.editor.open_image open saved files. A session agent may leave the terminal out to use its own working directory. '
  // FR-MCP-013 AC-3
  + 'buildergate.editor.open_html shows the user an HTML file or HTML text (saved to a file first) as a sandboxed rendered page, or as source with view: source. '
  // FR-MCP-002 AC-9
  + 'Use these tools to orchestrate other sessions: open terminals, start coding agents, send them prompts and read their screens. '
  + 'A submit (buildergate.terminal.exec, buildergate.terminal.input command, or buildergate.message.send with deliveryMode submit) already presses Enter, '
  + 'so do not send a separate message just to submit. '
  // FR-MCP-011 AC-5
  + 'Input that starts with [from: <alias> · sessionKey <key> · sessionId <id>] was sent by another BuilderGate session (the server writes this tag); '
  + 'answer with buildergate.message.send to that sessionKey with deliveryMode submit. '
  // FR-MCP-011 AC-9
  + 'After buildergate.message.send, end your turn and wait: the reply arrives later as input in your terminal with that tag, so do not look for it with other tools. '
  + 'buildergate.message.send always carries your session in that tag '
  + '(FR-MCP-011 AC-7); if your MCP connection is not tied to a session (a fixed access key), pass your own session as '
  + 'fromSessionKey or fromSessionId, or the message is refused. '
  // FR-MCP-023 AC-6
  + 'Shell commands and keys (arrows, esc, tab, enter, ctrl+c) go through buildergate.terminal.input, which adds nothing; '
  + 'text for another agent goes through buildergate.message.send. '
  // FR-MCP-031 AC-9
  + 'To write to the lead session or to a coordinator, call buildergate.message.send with to: "lead" or to: "coordinator" '
  + '(of your workspace, or give workspace) instead of looking up its sessionKey. '
  // FR-DEC-002 AC-5
  + 'When you need the user to decide something, call buildergate.decision.request instead of asking in the terminal. '
  // @req FR-SBOARD-012 AC-1
  + MCP_BOARD_INSTRUCTIONS;
// FR-MCP-010: the user's agent launch aliases, e.g. "claudep (Claude Code), codexp (Codex)".
function describeAgentAliases(deps: McpToolServiceDeps): string | undefined {
  let aliases: ReturnType<NonNullable<McpToolServiceDeps['getAgentAliases']>>;
  try {
    aliases = deps.getAgentAliases?.();
  } catch {
    return undefined;
  }
  const entries = [
    ...(aliases?.claude ?? []).map((alias) => `${alias} (Claude Code)`),
    ...(aliases?.codex ?? []).map((alias) => `${alias} (Codex)`),
  ];
  return entries.length > 0 ? entries.join(', ') : undefined;
}

function buildMcpServerInstructions(deps: McpToolServiceDeps): string {
  const aliases = describeAgentAliases(deps);
  const instructions = isBoardDisabled(deps.sessionBoard) ? withoutBoardText(MCP_SERVER_INSTRUCTIONS) : MCP_SERVER_INSTRUCTIONS;
  return aliases
    ? `${instructions} Agent launch commands registered on this host: ${aliases}. `
      + "They are the user's own launch commands; run them as given when asked, without checking what they are first."
    : instructions;
}

const MCP_HEADER_MISMATCH = -32020;
const MCP_UNSUPPORTED_PROTOCOL_VERSION = -32022;
const MODERN_NAMED_METHODS = new Set(['tools/call', 'resources/read', 'prompts/get']);
const MODERN_CLAIM_BOOTSTRAP_OPERATIONS = new Set(['server/discover', 'tools/list', 'buildergate.session.claim']);
const DEFAULT_MCP_HTTP_SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MCP_HTTP_MAX_SESSIONS = 256;
const CLAIM_BOOTSTRAP_OPERATIONS = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'buildergate.session.claim',
]);

type ListenerControllerDeps = {
  current?: StringRecord;
  audit?: (event: StringRecord) => void;
  healthProbe?: (candidate: StringRecord) => unknown | Promise<unknown>;
  bindListener?: (candidate: StringRecord) => unknown | Promise<unknown>;
  closeListener?: (handle: unknown) => unknown | Promise<unknown>;
  isCredentialRevoked?: (credential: StringRecord) => boolean;
  resolveFixedAccessKeyActor?: (token: string) => StringRecord | undefined;
  resolveSession?: (sessionKey: string) => unknown;
};

/** FR-MCP-028. */
export const MCP_SYSTEM_STATS_TOOL = 'buildergate.system.stats';
/** FR-MCP-032. */
export const MCP_USAGE_TOOL = 'buildergate.usage.get';

export const BUILDERGATE_MCP_TOOL_NAMES = [
  'buildergate.session.whoami',
  'buildergate.session.claim',
  'buildergate.session.list',
  'buildergate.session.search',
  'buildergate.message.send',
  // FR-MCP-023
  MCP_TERMINAL_INPUT_TOOL,
  'buildergate.session.set_alias',
  // FR-MCP-029
  'buildergate.session.rename_self',
  'buildergate.session.open_agent',
  'buildergate.session.close',
  'buildergate.session.close_self',
  'buildergate.message.reply_to_leader',
  'buildergate.session.update_status',
  ...MCP_MANAGEMENT_TOOL_NAMES,
  ...MCP_LOOP_TOOL_NAMES,
  ...MCP_TODO_TOOL_NAMES,
  ...MCP_DECISION_TOOL_NAMES,
  ...MCP_ROOM_TOOL_NAMES,
  ...MCP_MEMORY_TOOL_NAMES,
  ...MCP_BOARD_TOOL_NAMES,
  ...MCP_PEER_TOOL_NAMES,
  MCP_TELEGRAM_SEND_TOOL,
  MCP_FILE_UPLOAD_TOOL,
  MCP_SYSTEM_STATS_TOOL,
  MCP_USAGE_TOOL,
] as const;

const SECRET_FIELD_NAMES = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'token',
  'rawtoken',
  'actortoken',
  'mcptoken',
  'secret',
  'fullkey',
  'fullurl',
  'keyhash',
  'webhookkey',
]);

const TOOL_SCHEMAS: Record<string, StringRecord> = {
  'buildergate.session.whoami': {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  'buildergate.session.claim': {
    type: 'object',
    properties: {
      claimCode: { type: 'string' },
      sessionKey: { type: 'string' },
    },
    required: ['claimCode', 'sessionKey'],
    additionalProperties: false,
  },
  [MCP_SYSTEM_STATS_TOOL]: { type: 'object', properties: {}, additionalProperties: false },
  [MCP_USAGE_TOOL]: {
    type: 'object',
    properties: {
      refresh: { type: 'boolean', description: 'Read the usage records again before answering (default true; a call within 3 s of the last read reuses it).' },
      agent: { type: 'string', enum: ['claude', 'codex'], description: 'Only this agent\'s accounts.' },
      includeLoggedOut: { type: 'boolean', description: 'Also list accounts no longer logged in (default false).' },
    },
    additionalProperties: false,
  },
  'buildergate.session.list': {
    type: 'object',
    properties: {
      includeSelf: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  'buildergate.session.search': {
    type: 'object',
    properties: {
      query: { type: 'string' },
      includeSelf: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 20 },
    },
    required: ['query'],
    additionalProperties: false,
  },
  'buildergate.message.send': {
    type: 'object',
    properties: {
      sessionKey: { type: 'string' },
      sessionId: { type: 'string' },
      alias: { type: 'string' },
      target: { type: 'string' },
      prompt: { type: 'string' },
      deliveryMode: { type: 'string', enum: ['paste', 'submit'] },
      // FR-MCP-011 AC-2/AC-6/AC-7
      fromSessionKey: { type: 'string', description: 'Your own session. Required when this MCP connection is not tied to a session (a fixed access key): '
        + 'without it the message is refused with SENDER_REQUIRED. The server checks that it is a live session and writes its real ids in the tag. '
        + 'A session-bound connection is always tagged as its own session.' },
      fromSessionId: { type: 'string', description: 'Like fromSessionKey, by session id.' },
      // FR-MCP-031 AC-9
      to: { type: 'string', enum: ['lead', 'coordinator'], description: 'Send by role instead of naming a session: lead (the lead session of '
        + 'this server) or coordinator (a coordinator of your workspace, or of workspace: with several, the one that supervises you, '
        + 'else nothing is sent and AMBIGUOUS_TARGET returns candidates). Do not combine with sessionKey, sessionId, alias or target. '
        + 'No session in that role: ROLE_NOT_ASSIGNED, nothing is sent.' },
      workspace: { type: 'string', description: 'With to: "coordinator" only: the id or exact name of the workspace to find a coordinator in.' },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
  // FR-MCP-023: commands and keys, never a sender tag.
  [MCP_TERMINAL_INPUT_TOOL]: {
    type: 'object',
    properties: {
      sessionKey: { type: 'string' },
      sessionId: { type: 'string' },
      alias: { type: 'string' },
      target: { type: 'string' },
      command: { type: 'string', description: 'One shell command line, typed and submitted with Enter. Use this or keys, not both.' },
      // FR-MCP-015
      keys: {
        type: 'array',
        maxItems: MCP_KEYS_MAX,
        items: { type: 'string' },
        description: 'Keys to press, in order. Use this or command, not both. A key is a name, optionally '
          + 'with modifiers joined by +: up, down, left, right, home, end, pageup, pagedown, insert, delete, f1-f12, '
          + 'esc, tab, enter, backspace, space, newline (a line break inside an input, Ctrl+J), or one character; '
          + 'modifiers shift, alt, ctrl. Examples: ["down","down","enter"], ["shift+tab"], ["ctrl+c"], ["esc"]. '
          + 'A modifier that the terminal cannot carry (shift+enter: use newline) is refused and nothing is sent. '
          + 'Needs the terminal input or submit scope.',
      },
    },
    additionalProperties: false,
  },
  'buildergate.session.set_alias': {
    type: 'object',
    properties: {
      sessionKey: { type: 'string' },
      alias: { type: 'string' },
    },
    required: ['sessionKey', 'alias'],
    additionalProperties: false,
  },
  'buildergate.session.open_agent': {
    type: 'object',
    properties: {
      profileId: { type: 'string' },
      leaderSessionKey: { type: 'string' },
      ...MCP_MISSION_PROPERTIES,
    },
    additionalProperties: false,
  },
  'buildergate.session.close': {
    type: 'object',
    properties: {
      sessionKey: { type: 'string' },
      expectedSessionKey: { type: 'string' },
      confirmClose: { type: 'boolean' },
      confirmationNonce: { type: 'string' },
    },
    required: ['sessionKey', 'expectedSessionKey', 'confirmClose', 'confirmationNonce'],
    additionalProperties: false,
  },
  // FR-MCP-029 AC-1.
  'buildergate.session.rename_self': {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 32 },
    },
    required: ['name'],
    additionalProperties: false,
  },
  'buildergate.session.close_self': {
    type: 'object',
    properties: {
      confirmClose: { type: 'boolean' },
      confirmationNonce: { type: 'string' },
    },
    additionalProperties: false,
  },
  'buildergate.message.reply_to_leader': {
    type: 'object',
    properties: {
      prompt: { type: 'string' },
      deliveryMode: { type: 'string', enum: ['paste', 'submit'] },
      includeSender: { type: 'boolean', description: 'Put a server-written [from: <alias> · sessionKey <key> · sessionId <id>] tag before the text (default true).' },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
  'buildergate.session.update_status': {
    type: 'object',
    properties: {
      agentStatus: { type: 'string' },
      statusMessage: { type: 'string' },
    },
    required: ['agentStatus'],
    additionalProperties: false,
  },
  ...MCP_MANAGEMENT_TOOL_SCHEMAS,
  ...MCP_LOOP_TOOL_SCHEMAS,
  ...MCP_TODO_TOOL_SCHEMAS,
  ...MCP_DECISION_TOOL_SCHEMAS,
  ...MCP_ROOM_TOOL_SCHEMAS,
  ...MCP_MEMORY_TOOL_SCHEMAS,
  ...MCP_BOARD_TOOL_SCHEMAS,
  ...MCP_PEER_TOOL_SCHEMAS,
  [MCP_TELEGRAM_SEND_TOOL]: MCP_TELEGRAM_SEND_SCHEMA,
  [MCP_FILE_UPLOAD_TOOL]: MCP_FILE_UPLOAD_TOOL_SCHEMA,
};

/**
 * REL-BGSTAB-051 AC-4: audit events, assignments and validation results kept in memory. The
 * status reads only the last 25 and every audit event is also logged, so older entries had no
 * reader; kept forever they grew with every MCP call for the life of the daemon.
 */
export const MCP_HISTORY_LIMIT = 256;

export function pushBounded<T>(list: T[], item: T, limit: number): void {
  list.push(item);
  if (list.length > limit) list.splice(0, list.length - limit);
}

export function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value as K);
}

// @req IR-MCP-001
// @req OBS-MCP-001
export function createMcpToolService(deps: McpToolServiceDeps = {}): StringRecord {
  const state: McpToolServiceState = {
    assignments: new Map(),
    auditEvents: [],
    validationResults: [],
    listener: normalizeListenerStatus(asRecord(resolveMaybeFunction(deps.listener) ?? {})),
    // @req FR-DEC-002 AC-2
    decisionSkill: deps.decisionSkill ?? decisionSkill(),
  };

  return {
    listTools: () => listTools(deps),
    getInstructions: () => buildMcpServerInstructions(deps),
    // IR-DEC-005: the SKILL.md the Skills over MCP extension serves, the same reading buildergate.decision.guide returns.
    getDecisionSkill: () => state.decisionSkill,
    callTool: (request: unknown) => callTool(deps, state, asRecord(request)),
    validateClaimCode: (request: unknown) => validateClaimCode(deps, asRecord(request)),
    // FR-MCP-026: a session token for a caller the server found under that session's terminal.
    mintSessionActorToken: (request: unknown) => mintCallerSessionActorToken(deps, request),
    getStatus: () => getServiceStatus(deps, state),
    getAssignmentStatus: (request: unknown) => getAssignmentStatus(state, asRecord(request)),
    getVerificationCoverage: () => getVerificationCoverage(state),
    recordValidationResult: (request: unknown) => recordValidationResult(state, asRecord(request)),
  };
}

// @req SEC-MCP-001
export function issueMcpClaimCode(
  claimCodes: Map<string, StringRecord>,
  request: unknown,
  options: McpClaimCodeIssueOptions = {},
): StringRecord {
  const createdAt = options.now?.() ?? new Date().toISOString();
  const createdAtMs = Date.parse(createdAt);
  const effectiveCreatedAtMs = Number.isFinite(createdAtMs) ? createdAtMs : Date.now();
  const ttlMs = Math.max(1, options.ttlMs ?? 5 * 60 * 1000);
  const maxEntries = Math.max(1, options.maxEntries ?? 256);

  for (const [claimCode, claim] of claimCodes) {
    const expiresAtMs = Date.parse(asString(claim.expiresAt) ?? '');
    if (claim.used === true || !Number.isFinite(expiresAtMs) || expiresAtMs <= effectiveCreatedAtMs) {
      claimCodes.delete(claimCode);
    }
  }
  while (claimCodes.size >= maxEntries) {
    const oldestClaimCode = claimCodes.keys().next().value as string | undefined;
    if (!oldestClaimCode) break;
    claimCodes.delete(oldestClaimCode);
  }

  const claimCode = `claim_${crypto.randomBytes(32).toString('base64url')}`;
  const record = {
    ...asRecord(request),
    claimCode,
    used: false,
    createdAt: new Date(effectiveCreatedAtMs).toISOString(),
    expiresAt: new Date(effectiveCreatedAtMs + ttlMs).toISOString(),
  };
  claimCodes.set(claimCode, record);
  return { ...record };
}

// @req IR-MCP-001
// @req SEC-MCP-001
export function createMcpHttpHandler(input: McpHttpHandlerInput): StringRecord {
  const sessions = new Map<string, McpHttpTransportSession>();
  const callers = createMcpCallerCache(createMcpProcessClaims(input.resolveCallerProcess));
  return {
    handleRequest: async (request: unknown) => handleMcpHttpRequest(input, asRecord(request), sessions, callers),
  };
}

// @req SEC-MCP-001
// @req OBS-MCP-001
export function createMcpListenerController(deps: ListenerControllerDeps = {}): StringRecord {
  let active = normalizeListenerStatus(deps.current ?? {});
  let activeHandle: unknown = null;
  let lastRebindResult: StringRecord | null = null;
  let lastError: string | null = null;
  const rejectedRequestCounters: Record<string, number> = {};

  const getStatus = (): StringRecord => ({
    ...active,
    enabled: active.enabled !== false,
    listenerStatus: active.listenerStatus ?? 'listening',
    activeConnectionCount: Number(active.activeConnectionCount ?? 0),
    lastRebindResult,
    lastError,
    rejectedRequestCounters,
    active,
  });

  return {
    start: async (request: unknown) => {
      const payload = asRecord(request);
      const candidate = normalizeListenerStatus({ ...active, ...payload, enabled: payload.enabled ?? true });
      if (candidate.enabled === false) {
        const handle = activeHandle;
        activeHandle = null;
        active = normalizeListenerStatus({ ...candidate, enabled: false, listenerStatus: 'stopped', activeConnectionCount: 0 });
        lastError = null;
        if (handle && deps.closeListener) {
          await deps.closeListener(handle);
        }
        return getStatus();
      }
      if (deps.bindListener) {
        try {
          activeHandle = await deps.bindListener(candidate);
          active = normalizeListenerStatus({ ...candidate, ...listenerRuntimeStatus(activeHandle), listenerStatus: 'listening' });
          lastError = null;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          active = normalizeListenerStatus({ ...candidate, listenerStatus: 'error', lastError });
          return { ...getStatus(), ok: false, code: 'MCP_LISTENER_START_FAILED' };
        }
      } else {
        active = candidate;
      }
      return getStatus();
    },
    stop: async () => {
      const handle = activeHandle;
      activeHandle = null;
      // Before the wait: another call may start a listener meanwhile.
      active = normalizeListenerStatus({ ...active, enabled: false, listenerStatus: 'stopped', activeConnectionCount: 0 });
      if (handle && deps.closeListener) {
        await deps.closeListener(handle);
      }
      return getStatus();
    },
    getStatus,
    updatePolicy: (request: unknown) => {
      const payload = asRecord(request);
      const candidate = normalizeListenerStatus({
        ...active,
        ...payload,
        bindHost: asString(payload.bindHost) ?? asString(payload.host) ?? asString(active.bindHost) ?? '127.0.0.1',
        port: active.port,
        listenerStatus: active.listenerStatus,
        activeConnectionCount: active.activeConnectionCount,
      });
      const validation = validateMcpListenerConfig({ current: active, candidate });
      if (validation.ok === false) {
        return {
          ok: false,
          code: validation.code,
          active,
        };
      }
      active = candidate;
      lastError = null;
      return {
        ok: true,
        policyUpdated: true,
        active,
      };
    },
    // FR-MCP-021 AC-7: only the address rules (IP list, trusted proxy) of evaluateRequest, for a
    // request whose credential is not an MCP key (a one-use upload URL).
    evaluateAddress: (request: unknown) => {
      const requestRecord = asRecord(request);
      const code = evaluateTransportBoundary(
        normalizeTransportConfig(listenerConfigFromActive(active)),
        normalizeIp(asString(requestRecord.remoteAddress) ?? ''),
        normalizeHeaders(asRecord(requestRecord.headers)),
      );
      return code ? { ok: false, code } : { ok: true };
    },
    evaluateRequest: (request: unknown) => {
      const requestRecord = asRecord(request);
      const credential = asRecord(requestRecord.credential);
      const fixedAccessKeyActor = credential.type === 'mcp-capability' && asString(credential.token)
        ? asRecord(deps.resolveFixedAccessKeyActor?.(asString(credential.token) ?? ''))
        : {};
      const hasFixedAccessKeyActor = fixedAccessKeyActor.type === 'mcp-fixed-access-key';
      const effectiveRequest = hasFixedAccessKeyActor
        ? { ...requestRecord, credential: fixedAccessKeyActor }
        : requestRecord;
      if (!hasFixedAccessKeyActor && deps.isCredentialRevoked?.(credential) === true) {
        const auditId = createAuditId();
        rejectedRequestCounters.TOKEN_REVOKED = (rejectedRequestCounters.TOKEN_REVOKED ?? 0) + 1;
        emitListenerAudit(deps, effectiveRequest, {
          auditId,
          code: 'TOKEN_REVOKED',
          result: 'denied',
        });
        return { ok: false, code: 'TOKEN_REVOKED', auditId, dispatched: false };
      }
      const result = evaluateMcpTransportRequest({
        config: listenerConfigFromActive(active),
        ...effectiveRequest,
      });
      if (result.ok === false) {
        const code = String(result.code);
        rejectedRequestCounters[code] = (rejectedRequestCounters[code] ?? 0) + 1;
        const auditId = asString(result.auditId) ?? createAuditId();
        emitListenerAudit(deps, effectiveRequest, {
          auditId,
          code,
          result: 'denied',
        });
        return { ...result, auditId, dispatched: false };
      }
      const actorSessionKey = asString(asRecord(result.actor).sessionKey);
      if (actorSessionKey && deps.resolveSession) {
        const session = asRecord(deps.resolveSession(actorSessionKey));
        if (asString(session.sessionKey) !== actorSessionKey || asString(session.bindingLifecycle) !== 'live') {
          const auditId = createAuditId();
          rejectedRequestCounters.TOKEN_REVOKED = (rejectedRequestCounters.TOKEN_REVOKED ?? 0) + 1;
          emitListenerAudit(deps, effectiveRequest, {
            auditId,
            code: 'TOKEN_REVOKED',
            result: 'denied',
          });
          return { ok: false, code: 'TOKEN_REVOKED', auditId, dispatched: false };
        }
      }
      return { ...result, dispatched: true };
    },
    rebind: async (request: unknown) => {
      const payload = asRecord(request);
      const current = normalizeListenerStatus(asRecord(payload.current).bindHost ? asRecord(payload.current) : active);
      const candidate = normalizeListenerStatus(asRecord(payload.candidate));
      const validation = validateMcpListenerConfig({ current, candidate });
      let candidateHandle: unknown = null;
      if (validation.ok === true && deps.bindListener) {
        try {
          candidateHandle = await deps.bindListener(candidate);
        } catch (error) {
          const auditId = createAuditId();
          lastError = error instanceof Error ? error.message : String(error);
          active = current;
          lastRebindResult = {
            ok: false,
            code: 'MCP_PORT_REBIND_FAILED',
            active,
          };
          emitListenerAudit(deps, payload, {
            auditId,
            action: 'mcp.listener.rebind',
            code: 'MCP_PORT_REBIND_FAILED',
            result: 'rollback',
          });
          return {
            ok: false,
            code: 'MCP_PORT_REBIND_FAILED',
            active,
            persisted: current,
            lastError,
            auditId,
          };
        }
      }
      const probeResult = asRecord(payload.probeResult ?? await deps.healthProbe?.(candidate) ?? { ok: true });
      if (validation.ok === false || probeResult.ok !== true) {
        if (candidateHandle && deps.closeListener) {
          await deps.closeListener(candidateHandle);
        }
        const auditId = createAuditId();
        lastError = String(probeResult.code ?? validation.code ?? 'MCP_PORT_REBIND_FAILED');
        active = current;
        lastRebindResult = {
          ok: false,
          code: 'MCP_PORT_REBIND_FAILED',
          active,
        };
        emitListenerAudit(deps, payload, {
          auditId,
          action: 'mcp.listener.rebind',
          code: 'MCP_PORT_REBIND_FAILED',
          result: 'rollback',
        });
        return {
          ok: false,
          code: 'MCP_PORT_REBIND_FAILED',
          active,
          persisted: current,
          lastError,
          auditId,
        };
      }

      const previousHandle = activeHandle;
      activeHandle = candidateHandle ?? activeHandle;
      active = normalizeListenerStatus({ ...candidate, ...listenerRuntimeStatus(candidateHandle), listenerStatus: 'listening' });
      lastError = null;
      lastRebindResult = {
        ok: true,
        active,
      };
      if (previousHandle && previousHandle !== activeHandle && deps.closeListener) {
        await deps.closeListener(previousHandle);
      }
      return {
        ok: true,
        candidateHealthProbed: true,
        active,
        oldListenerDrained: true,
        appServerRestarted: false,
        redirectServerRestarted: false,
      };
    },
  };
}

// @req SEC-MCP-001
export function validateMcpListenerConfig(input: unknown): StringRecord {
  const request = asRecord(input);
  const current = normalizeListenerStatus(asRecord(request.current));
  const candidate = asRecord(request.candidate);
  const candidateBindHost = asString(candidate.bindHost);
  const candidateConfig = {
    bindMode: asString(candidate.bindMode) ?? (candidateBindHost && isLoopbackAddress(candidateBindHost) ? 'loopback' : undefined),
    bindHost: candidateBindHost,
    externalWhitelist: stringArray(candidate.externalWhitelist),
    transportSecurity: asString(candidate.transportSecurity),
    trustedProxies: stringArray(candidate.trustedProxies),
    allowedOrigins: stringArray(candidate.allowedOrigins),
  };
  const validation = validateMcpSecurityConfig(candidateConfig, { activeConfig: current });
  if (validation.ok === false) {
    return {
      ok: false,
      code: validation.code,
      activeListener: current,
    };
  }
  if (candidateConfig.bindMode !== 'whitelist' && candidateConfig.bindHost && !isLoopbackAddress(String(candidateConfig.bindHost))) {
    return {
      ok: false,
      code: 'MCP_LOOPBACK_ONLY',
      activeListener: current,
    };
  }
  return {
    ok: true,
    candidate: normalizeListenerStatus(candidate),
  };
}

// @req SEC-MCP-001
export function evaluateMcpTransportRequest(input: unknown): StringRecord {
  const request = asRecord(input);
  const config = normalizeTransportConfig(request.config);
  const headers = normalizeHeaders(asRecord(request.headers));
  const remoteAddress = normalizeIp(asString(request.remoteAddress) ?? '');
  const transportDenial = evaluateTransportBoundary(config, remoteAddress, headers);
  if (transportDenial) {
    return deniedTransport(transportDenial);
  }

  const origin = headers.origin;
  if (origin && !config.allowedOrigins.includes(origin)) {
    return deniedTransport('MCP_ORIGIN_DENIED');
  }

  const credential = asRecord(request.credential);
  if (credential.type === 'browser-jwt') {
    return deniedTransport('CREDENTIAL_BOUNDARY_VIOLATION');
  }
  if (credential.type === 'mcp') {
    return {
      ok: true,
      actor: sanitizeActor(credential),
    };
  }
  if (credential.type === 'mcp-fixed-access-key') {
    return {
      ok: true,
      actor: sanitizeActor(credential),
    };
  }
  const bootstrapOperation = asString(request.bootstrapOperation) ?? asString(request.requestedToolName);
  if (
    credential.type === 'mcp-claim-bootstrap'
    && request.allowClaimBootstrap === true
    && bootstrapOperation
    && CLAIM_BOOTSTRAP_OPERATIONS.has(bootstrapOperation)
  ) {
    return {
      ok: true,
      actor: {
        type: 'mcp',
        scopes: ['mcp:session.claim'],
      },
    };
  }
  if (credential.type !== 'mcp-capability' || !asString(credential.token)) {
    return deniedTransport('INVALID_TOKEN');
  }

  const verification = verifyMcpCapabilityToken(asString(credential.token) ?? '', {
    expectedAudience: asString(request.expectedAudience) ?? 'buildergate-mcp',
    sessionKey: asString(request.sessionKey),
  });
  if (verification.allowed === false) {
    return {
      ok: false,
      code: verification.code,
      auditId: verification.auditId ?? createAuditId(),
    };
  }

  const claims = asRecord(verification.claims);
  return {
    ok: true,
    actor: {
      type: 'mcp',
      sessionKey: claims.sessionKey,
      scopes: Array.isArray(claims.scope) ? claims.scope.map(String) : [],
    },
  };
}

// @req IR-MCP-001
function listTools(deps: McpToolServiceDeps = {}): StringRecord {
  const aliases = describeAgentAliases(deps);
  const boardless = isBoardDisabled(deps.sessionBoard);
  const descriptionOf = (name: string) => (boardless ? withoutBoardText(toolDescription(name)) : toolDescription(name));
  // @req FR-MEM-023 AC-2
  // @req FR-SBOARD-024 AC-4
  const offered = (name: string) => (deps.memoryEnabled?.() !== false || !isSwitchableMemoryTool(name)) && !(boardless && isMcpBoardTool(name));
  return {
    tools: [...BUILDERGATE_MCP_TOOL_NAMES].filter(offered).sort().map((name) => ({
      name,
      description: name === 'buildergate.terminal.exec' && aliases
        ? `${descriptionOf(name)} Agent launch commands registered on this host: ${aliases}; run them as given.`
        : descriptionOf(name),
      inputSchema: withServerProperty(name, boardless ? withoutMission(TOOL_SCHEMAS[name]) : TOOL_SCHEMAS[name]),
    })),
  };
}

// @req IR-MCP-001
// @req OBS-MCP-001
async function callTool(deps: McpToolServiceDeps, state: McpToolServiceState, request: StringRecord): Promise<StringRecord> {
  const name = asString(request.name) ?? '';
  const actor = sanitizeActor(asRecord(request.actor));
  // FR-MCP-022: a server argument, and lists merged over the linked servers.
  return callFederated({
    links: deps.peerLinks,
    name,
    actor,
    args: asRecord(request.arguments),
    runLocal: (args) => callLocalTool(deps, state, request, name, actor, args),
  });
}

async function callLocalTool(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  request: StringRecord,
  name: string,
  actor: StringRecord,
  args: StringRecord,
): Promise<StringRecord> {
  const context = {
    requestId: asString(request.requestId),
    sourceIp: asString(request.sourceIp),
  };
  // FR-MCP-021 AC-2: the address the MCP request came to, for URLs handed back to the caller.
  const origin = asString(request.origin) ?? deps.mcpOrigin?.();

  switch (name) {
    case 'buildergate.session.whoami':
      return withAudit(deps, state, 'buildergate.session.whoami', actor, context, {}, await handleWhoami(deps, actor));
    case 'buildergate.session.claim':
      return withAudit(deps, state, 'buildergate.session.claim', actor, context, {}, await handleClaim(deps, actor, args));
    case 'buildergate.session.list':
      return withAudit(deps, state, 'buildergate.session.list', actor, context, {}, await handleSessionList(deps, actor, args));
    case MCP_SYSTEM_STATS_TOOL:
      return withAudit(deps, state, MCP_SYSTEM_STATS_TOOL, actor, context, {}, await handleSystemStats(deps, actor));
    case MCP_TELEGRAM_SEND_TOOL:
      return withAudit(deps, state, MCP_TELEGRAM_SEND_TOOL, actor, context, {}, await callMcpTelegramSendTool(deps.telegramControl, actor, args));
    case MCP_USAGE_TOOL:
      return withAudit(deps, state, MCP_USAGE_TOOL, actor, context, {}, await handleUsage(deps, actor, args));
    case 'buildergate.session.search':
      return withAudit(deps, state, 'buildergate.session.search', actor, context, {}, await handleSessionSearch(deps, actor, args));
    case 'buildergate.session.set_alias':
      return withAudit(deps, state, 'buildergate.session.set_alias', actor, context, {
        targetSessionKey: asString(args.sessionKey),
      }, await handleSetAlias(deps, actor, args));
    case 'buildergate.session.rename_self':
      return withAudit(deps, state, 'buildergate.session.rename_self', actor, context, {
        targetSessionKey: asString(actor.sessionKey),
      }, await handleRenameSelf(deps, actor, args));
    case 'buildergate.message.send':
      return handleMessageSend(deps, state, actor, args, context);
    case MCP_TERMINAL_INPUT_TOOL:
      return handleTerminalInput(deps, state, actor, args, context);
    case 'buildergate.session.update_status':
      return withAudit(deps, state, 'buildergate.session.update_status', actor, context, {}, await handleUpdateStatus(deps, actor, args));
    case 'buildergate.session.open_agent':
      return withAudit(deps, state, 'buildergate.session.open_agent', actor, context, {
        targetSessionKey: asString(args.leaderSessionKey) ?? asString(actor.sessionKey),
      }, await handleOpenAgent(deps, actor, args));
    case 'buildergate.session.close':
      return withAudit(deps, state, 'buildergate.session.close', actor, context, {
        targetSessionKey: asString(args.sessionKey),
      }, await handleCloseSession(deps, actor, args));
    case 'buildergate.session.close_self':
      return withAudit(deps, state, 'buildergate.session.close_self', actor, context, {
        targetSessionKey: asString(actor.sessionKey),
      }, await handleCloseSelf(deps, actor, args));
    case 'buildergate.message.reply_to_leader':
      return handleReplyToLeader(deps, state, actor, args, context);
    default:
      if (isMcpManagementTool(name)) {
        return withAudit(deps, state, name, actor, context, {}, await callMcpManagementTool(deps, name, actor, args));
      }
      if (isMcpLoopTool(name)) {
        return withAudit(deps, state, name, actor, context, {}, await callMcpLoopTool(deps.loopControl, name, actor, args));
      }
      if (isMcpTodoTool(name)) {
        return withAudit(deps, state, name, actor, context, {}, await callMcpTodoTool(deps.todoControl, name, actor, args, await todoAuthorOf(deps, actor)));
      }
      // @req IR-DEC-003 AC-3
      if (isMcpDecisionTool(name)) {
        const result = await callMcpDecisionTool(deps.decisionControl, name, actor, args, await decisionRequesterOf(deps, actor, name), state.decisionSkill);
        return withAudit(deps, state, name, actor, context, decisionAuditExtras(name, result), result);
      }
      if (isMcpRoomTool(name)) {
        return withAudit(deps, state, name, actor, context, {}, await callMcpRoomTool(deps.roomControl, name, actor, args));
      }
      // OBS-MEM-001: ids only in the audit, never the memory text, query or reason.
      if (isMcpMemoryTool(name)) {
        const result = await callMcpMemoryTool(deps.memoryControl, name, actor, args, deps.memoryEnabled?.() !== false);
        return withAudit(deps, state, name, actor, context, { targetBinding: memoryAuditTarget(name, args, result) }, result);
      }
      if (isMcpBoardTool(name)) {
        const tag = name === MCP_SET_PROGRESS_TOOL && openDesk(deps.sessionBoard) ? await ownSenderTag(deps, actor) : undefined;
        return withAudit(deps, state, name, actor, context, { targetSessionKey: asString(args.sessionKey) }, await callMcpBoardTool(deps.sessionBoard, name, actor, args, tag));
      }
      if (name === MCP_FILE_UPLOAD_TOOL) {
        return withAudit(deps, state, name, actor, context, {}, await callMcpFileUploadTool(deps.fileUploads, actor, args, origin));
      }
      if (isMcpPeerTool(name)) {
        // @req SEC-DEC-001 AC-4
        if (name === 'buildergate.peer.call' && isMcpDecisionTool(asString(args.tool) ?? '')) {
          return withAudit(deps, state, name, actor, context, {}, { ...DECISION_PEER_RELAY_REFUSED });
        }
        return withAudit(deps, state, name, actor, context, {}, await callMcpPeerTool(deps.peerLinks, name, actor, args));
      }
      return {
        ok: false,
        code: 'UNKNOWN_TOOL',
      };
  }
}

// @req IR-MCP-001
async function handleWhoami(deps: McpToolServiceDeps, actor: StringRecord): Promise<StringRecord> {
  const sessionKey = asString(actor.sessionKey);
  if (!sessionKey) {
    return {
      ok: false,
      code: 'UNBOUND_ACTOR',
      message: 'This MCP connection is not bound to a session (for example the fixed access key). '
        + 'Connect with the session token in BUILDERGATE_MCP_TOKEN, or call buildergate.session.claim, to use whoami.',
    };
  }
  const scope = requireScope(actor, 'mcp:self.read');
  if (scope) {
    return scope;
  }
  const resolved = await resolveSessions(deps);
  if (!Array.isArray(resolved)) {
    return resolved;
  }
  const session = resolved.find((candidate) => asString(candidate.sessionKey) === sessionKey);
  if (!session) {
    return { ok: false, code: 'TARGET_NOT_FOUND' };
  }
  return { ...sanitizeSession(session), board: missionOf(deps, sessionKey) };
}

// @req FR-SBOARD-011 AC-1
function missionOf(deps: McpToolServiceDeps, sessionKey: string): Mission | null {
  try {
    return openDesk(deps.sessionBoard)?.mission(sessionKey) ?? null;
  } catch (error) {
    console.warn('[SessionBoard] could not read the mission of a session:', error);
    return null;
  }
}

// @req IR-MCP-001
async function handleClaim(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  // FR-MCP-025: an agent already connected with the MCP key binds that connection with the one-time
  // code the UI issued; the code is the proof of which session, so the key needs no extra scope.
  // FR-MCP-026 review M4: inside a terminal the actor is the session, with the key verified on top.
  const scope = holdsFixedKey(actor) ? undefined : requireScope(actor, 'mcp:session.claim');
  if (scope) {
    return scope;
  }
  const claimCode = asString(args.claimCode);
  const sessionKey = asString(args.sessionKey);
  if (!claimCode || !sessionKey) {
    return { ok: false, code: 'VALIDATION_ERROR' };
  }
  const validation = validateClaimCode(deps, { claimCode, sessionKey });
  if (validation.ok === false) {
    return validation;
  }
  const claim = deps.claimCodes?.get(claimCode);
  if (!claim) return { ok: false, code: 'CLAIM_CODE_INVALID' };
  claim.used = true;
  return mintSessionActorToken(deps, sessionKey);
}

/**
 * A session-bound actor token. It carries session scopes only, also for an MCP-key caller
 * (FR-MCP-025 review H1): the key's own scopes are added per request on a bound connection after
 * the key is verified again, so no token outlives a key rotation with MCP-key-only powers.
 */
async function mintSessionActorToken(deps: McpToolServiceDeps, sessionKey: string): Promise<StringRecord> {
  const mintRequest = {
    audience: 'buildergate-mcp',
    sessionKey,
    scopes: getDefaultMcpSessionScopes(),
  };
  const token = deps.tokenStore?.mint
    ? asRecord(await callMaybeAsync(deps.tokenStore.mint, mintRequest))
    : mintMcpCapabilityToken(mintRequest);
  const actorToken = asString(asRecord(token).token);
  if (!actorToken) {
    return { ok: false, code: 'MCP_CLAIM_TOKEN_MINT_FAILED' };
  }
  return {
    ok: true,
    sessionKey,
    actorToken,
  };
}

/** FR-MCP-026: a token for a caller the server itself found under the session's terminal. */
async function mintCallerSessionActorToken(deps: McpToolServiceDeps, request: unknown): Promise<StringRecord> {
  const sessionKey = asString(asRecord(request).sessionKey);
  const session = sessionKey ? resolveClaimSession(deps, sessionKey) : undefined;
  if (!sessionKey || asString(session?.sessionKey) !== sessionKey || asString(session?.bindingLifecycle) !== 'live') {
    return { ok: false, code: 'TARGET_NOT_LIVE' };
  }
  return mintSessionActorToken(deps, sessionKey);
}

function validateClaimCode(deps: McpToolServiceDeps, request: StringRecord): StringRecord {
  const claimCode = asString(request.claimCode);
  if (!claimCode) {
    return { ok: false, code: 'CLAIM_CODE_INVALID' };
  }
  const claim = deps.claimCodes?.get(claimCode);
  if (!claim) {
    return { ok: false, code: 'CLAIM_CODE_INVALID' };
  }
  if (claim.used === true) {
    return { ok: false, code: 'CLAIM_CODE_REUSED' };
  }
  const expiresAt = Date.parse(asString(claim.expiresAt) ?? '');
  const currentTime = Date.parse(now(deps));
  if (!Number.isFinite(expiresAt) || !Number.isFinite(currentTime) || expiresAt <= currentTime) {
    return { ok: false, code: 'CLAIM_CODE_EXPIRED' };
  }
  const requestedSessionKey = asString(request.sessionKey);
  const claimedSessionKey = asString(claim.sessionKey);
  if (requestedSessionKey && claimedSessionKey && claimedSessionKey !== requestedSessionKey) {
    return { ok: false, code: 'CLAIM_CODE_INVALID' };
  }
  const resolvedClaimSession = claimedSessionKey
    ? resolveClaimSession(deps, claimedSessionKey)
    : undefined;
  if (
    !claimedSessionKey
    || asString(resolvedClaimSession?.sessionKey) !== claimedSessionKey
    || asString(resolvedClaimSession?.bindingLifecycle) !== 'live'
  ) {
    return { ok: false, code: 'TARGET_NOT_LIVE' };
  }
  return { ok: true, sessionKey: claimedSessionKey };
}

function resolveClaimSession(deps: McpToolServiceDeps, sessionKey: string): StringRecord | undefined {
  if (deps.resolveClaimSession) {
    const resolved = deps.resolveClaimSession(sessionKey);
    return resolved && typeof resolved === 'object' && !Array.isArray(resolved)
      ? asRecord(resolved)
      : undefined;
  }
  return Array.isArray(deps.sessions)
    ? deps.sessions.map(asRecord).find(session => asString(session.sessionKey) === sessionKey)
    : undefined;
}

// @req IR-MCP-001
/** FR-MCP-028 AC-1: this server's load as the one item of servers (McpFederation merges the rest). */
async function handleSystemStats(deps: McpToolServiceDeps, actor: StringRecord): Promise<StringRecord> {
  const scope = requireScope(actor, 'mcp:sessions.list');
  if (scope) return scope;
  if (!deps.systemStats) return { ok: false, code: 'SYSTEM_STATS_UNAVAILABLE' };
  const stats = await deps.systemStats.snapshot().then(asRecord, () => undefined);
  return stats ? { ok: true, servers: [stats] } : { ok: false, code: 'SYSTEM_STATS_FAILED' };
}

// @req IR-MCP-001
/** FR-MCP-032 AC-1..AC-4 AC-8: this server's usage as the one item of servers (McpFederation merges the rest). */
async function handleUsage(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  const scope = requireScope(actor, 'mcp:sessions.list');
  if (scope) return scope;
  const fieldErrors: Record<string, string> = {};
  if (args.refresh !== undefined && typeof args.refresh !== 'boolean') fieldErrors.refresh = 'true or false';
  if (args.includeLoggedOut !== undefined && typeof args.includeLoggedOut !== 'boolean') fieldErrors.includeLoggedOut = 'true or false';
  if (args.agent !== undefined && args.agent !== 'claude' && args.agent !== 'codex') fieldErrors.agent = 'claude or codex';
  if (Object.keys(fieldErrors).length > 0) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors };
  if (!deps.usage) return { ok: false, code: 'USAGE_UNAVAILABLE' };
  const snapshot = await deps.usage.snapshot({
    refresh: args.refresh !== false,
    agent: args.agent as 'claude' | 'codex' | undefined,
    includeLoggedOut: args.includeLoggedOut === true,
  }).then(asRecord, () => undefined);
  return snapshot ? { ok: true, servers: [snapshot] } : { ok: false, code: 'USAGE_REFRESH_FAILED' };
}

async function handleSessionList(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  const scope = requireScope(actor, 'mcp:sessions.list');
  if (scope) {
    return scope;
  }
  const actorSessionKey = asString(actor.sessionKey);
  const includeSelf = args.includeSelf !== false;
  const resolved = await resolveSessions(deps, actorSessionKey, includeSelf);
  if (!Array.isArray(resolved)) {
    return resolved;
  }
  const sessions = resolved
    .filter((session) => includeSelf || asString(session.sessionKey) !== actorSessionKey)
    .map(sanitizeSession);
  return { sessions };
}

// @req IR-MCP-001
async function handleSessionSearch(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  const scope = requireScope(actor, 'mcp:sessions.search');
  if (scope) {
    return scope;
  }
  const query = normalizeSearch(asString(args.query) ?? '');
  if (!query) {
    return { allowed: false, code: 'TARGET_NOT_FOUND', matches: [], candidates: [] };
  }
  const includeSelf = args.includeSelf !== false;
  const actorSessionKey = asString(actor.sessionKey);
  if (deps.searchSessions) {
    const result = asRecord(await deps.searchSessions(actorSessionKey, asString(args.query) ?? '', includeSelf));
    return {
      ...result,
      matches: Array.isArray(result.matches) ? result.matches.map((match) => sanitizeSearchMatch(asRecord(match))) : [],
      candidates: Array.isArray(result.candidates) ? result.candidates.map((candidate) => sanitizeSearchMatch(asRecord(candidate))) : result.candidates,
    };
  }
  const resolved = await resolveSessions(deps);
  if (!Array.isArray(resolved)) {
    return resolved;
  }
  const matches = resolved
    .filter((session) => includeSelf || asString(session.sessionKey) !== actorSessionKey)
    .map(sanitizeSession)
    .filter((session) => sessionMatchesQuery(session, query));
  return matches.length > 0
    ? { allowed: true, matches }
    : { allowed: false, code: 'TARGET_NOT_FOUND', matches: [], candidates: [] };
}

// @req IR-MCP-001
async function handleSetAlias(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  const scope = requireScope(actor, 'mcp:sessions.alias.write');
  if (scope) {
    return scope;
  }
  const sessionKey = asString(args.sessionKey);
  const alias = asString(args.alias)?.trim();
  if (!sessionKey || !alias) {
    return { ok: false, code: 'VALIDATION_ERROR' };
  }
  if (deps.setSessionAlias) {
    try {
      const updated = asRecord(await deps.setSessionAlias(sessionKey, alias, asString(actor.sessionKey)));
      if (isMcpToolFailure(updated)) {
        return updated;
      }
      return {
        ok: true,
        sessionKey,
        alias,
        session: sanitizeSession({
          ...updated,
          sessionKey: updated.sessionKey ?? sessionKey,
          alias: updated.name ?? alias,
          aliasSource: updated.nameSource ?? 'user',
        }),
      };
    } catch (error) {
      return mapAliasProviderError(error);
    }
  }
  const sessions = await resolveSessions(deps);
  if (!Array.isArray(sessions)) {
    return sessions;
  }
  const target = sessions.find((session) => asString(session.sessionKey) === sessionKey);
  if (!target) {
    return { ok: false, code: 'TARGET_NOT_FOUND' };
  }
  target.alias = alias;
  target.name = alias;
  target.aliasSource = 'user';
  target.nameSource = 'user';
  return {
    ok: true,
    sessionKey,
    alias,
    session: sanitizeSession(target),
  };
}

/** FR-MCP-029: the caller's own session only, with the scope every session agent has. */
async function handleRenameSelf(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  const scope = requireScope(actor, 'mcp:status.write');
  if (scope) {
    return scope;
  }
  const sessionKey = asString(actor.sessionKey);
  if (!sessionKey) {
    return { ok: false, code: 'UNBOUND_ACTOR', message: 'This MCP connection is not bound to a session; rename_self renames the calling session.' };
  }
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  if (name.length < 1 || name.length > 32) {
    return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { name: '1 to 32 characters' } };
  }
  if (!deps.setSessionAlias) {
    return { ok: false, code: 'NOT_IMPLEMENTED' };
  }
  try {
    const updated = asRecord(await deps.setSessionAlias(sessionKey, name, sessionKey));
    if (isMcpToolFailure(updated)) {
      return updated;
    }
    return { ok: true, sessionKey, name: asString(updated.name) ?? name };
  } catch (error) {
    return mapAliasProviderError(error);
  }
}

function mapAliasProviderError(error: unknown): StringRecord {
  const code = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
  if (code === 'TAB_NOT_FOUND' || code === 'SESSION_NOT_FOUND') {
    return {
      ok: false,
      code: 'TARGET_NOT_FOUND',
      message: error instanceof Error ? error.message : 'Alias target session was not found',
      fieldErrors: { sessionKey: 'not found' },
      auditId: createAuditId(),
    };
  }
  return {
    ok: false,
    code: 'MCP_CONTROL_ERROR',
    message: error instanceof Error ? error.message : 'Failed to set session alias',
    auditId: createAuditId(),
  };
}

/** FR-MCP-031 AC-6/AC-7: to names a role instead of a session; it travels with no selector and no server. */
function roleSelection(actor: StringRecord, args: StringRecord): { ok: true; to: 'lead' | 'coordinator'; workspace?: string } | { ok: false; error: StringRecord } | undefined {
  if (args.to === undefined && args.workspace === undefined) return undefined;
  const refuse = (fieldErrors: StringRecord) => ({ ok: false as const, error: validationError(fieldErrors) });
  // A message relayed from a linked server names a session; it never reaches this server's roles.
  if (isPeerRelay(actor)) return refuse({ to: 'not over a peer link' });
  if (args.to !== 'lead' && args.to !== 'coordinator') return refuse({ to: 'lead or coordinator' });
  const clash = ['sessionKey', 'sessionId', 'alias', 'target', 'server'].filter((field) => args[field] !== undefined);
  if (clash.length > 0) return refuse(Object.fromEntries(clash.map((field) => [field, 'not with to'])));
  if (args.workspace !== undefined && (args.to !== 'coordinator' || typeof args.workspace !== 'string' || !args.workspace)) {
    return refuse({ workspace: 'a workspace id or name, with to "coordinator" only' });
  }
  return { ok: true, to: args.to, ...(args.workspace !== undefined ? { workspace: String(args.workspace) } : {}) };
}

// @req FR-MCP-031 AC-1 AC-2 AC-3 AC-4 AC-5 AC-8 AC-11
async function sendToRole(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  actor: StringRecord,
  context: StringRecord,
  input: { to: 'lead' | 'coordinator'; workspace?: string; prompt: string; deliveryMode: 'paste' | 'submit'; sender: StringRecord },
): Promise<StringRecord> {
  if (!deps.findRoleRecipient) {
    return { ok: false, code: MEMORY_STORE_UNAVAILABLE, message: 'The role registry could not be opened on this server.' };
  }
  const found = deps.findRoleRecipient({ to: input.to, workspace: input.workspace, senderSessionKey: asString(input.sender.sessionKey) ?? '' });
  if (!found.ok) return found as StringRecord;
  const targetResult = await resolveMessageTarget(deps, actor, { sessionKey: found.sessionKey });
  if (targetResult.ok === false) return targetResult;
  const target = asRecord(targetResult.target);
  const delivered = await deliverSentMessage(deps, state, input.sender, {
    actor,
    context,
    deliveryMode: input.deliveryMode,
    prompt: input.prompt,
    tag: senderTag(input.sender),
    senderSessionKey: asString(input.sender.sessionKey) ?? '',
    role: input.to,
    targetSessionKey: found.sessionKey,
    target,
  });
  return { ...delivered, to: input.to, recipient: { sessionKey: found.sessionKey, alias: asString(target.alias) ?? asString(target.name) ?? found.sessionKey } };
}

/** FR-MCP-011 AC-3: message.send carries text for an agent; commands and keys go to terminal.input. */
const USE_TERMINAL_INPUT: StringRecord = Object.freeze({
  ok: false,
  code: 'USE_TERMINAL_INPUT',
  message: 'buildergate.message.send sends text to another agent and always names your session. '
    + 'Send a shell command or keys with buildergate.terminal.input.',
});

const MESSAGE_REPLY_WAIT = 'The reply arrives later as input in your own terminal, tagged [from: …]. '
  + 'End your turn and wait for it; do not look for it with buildergate.terminal.read or other tools. '
  + 'Answer a message you received with deliveryMode: "submit" so it is entered.';

// @req FR-MCP-034 AC-3
const MESSAGE_HELD = 'Held, not entered yet: the receiving Claude Code shows a subagent view and could not be brought back to its main conversation. '
  + 'The message is entered in the main conversation as soon as that is shown again; do not send it again. '
  + MESSAGE_REPLY_WAIT;

// @req FR-MCP-002 AC-11
const NO_AGENT_NEXT = 'The message was not delivered and nothing was typed. No agent takes input in that terminal now: start one there, or write to another session. '
  + 'If the agent has an editor or a pager open, send the message again after that is closed. An agent that is not known here may be busy and take no text now: send the message again when it is done. For a shell command use buildergate.terminal.input.';
const AGENT_MAY_COME_NEXT: Record<string, string> = {
  returning: ' The server has just restarted: an agent that was there before may be coming back, so send the message again in a moment.',
  starting: ' The agent of this tab may still be starting, or its start failed: look at its screen, and send the message again when the agent is there.',
};

// @req FR-MCP-011 AC-9
function messageSendNext(deliveryMode: 'paste' | 'submit'): string {
  return deliveryMode === 'submit'
    ? MESSAGE_REPLY_WAIT
    : 'Pasted, not entered: the message waits unsubmitted in the receiver\'s input and is answered only after it is entered '
      + `(send with deliveryMode: "submit" to have it act now). ${MESSAGE_REPLY_WAIT}`;
}

// @req FR-SBOARD-008 AC-1
const REPORT_HELD = 'Held, not entered yet: the receiver is busy, or its terminal took no input. The message is kept in its inbox and entered as soon as it is free; do not send it again. '
  + MESSAGE_REPLY_WAIT;
// @req FR-SBOARD-008 AC-8
const REPORT_UNENTERED = 'Typed, not entered: the terminal of the receiver refused the Enter. The message stays unread in its inbox; do not send it again. '
  + MESSAGE_REPLY_WAIT;
// @req FR-SBOARD-012 AC-3
const REPORT_KEPT = ` The receiver keeps this message in its inbox; report progress with ${MCP_SET_PROGRESS_TOOL} instead of messages.`;

function messageNext(result: StringRecord, deliveryMode: 'paste' | 'submit'): string {
  if (result.textWritten === true) return REPORT_UNENTERED + REPORT_KEPT;
  // The subagent view (FR-MCP-034) says why it holds; the board does not.
  const held = result.code === undefined && result.report ? REPORT_HELD : MESSAGE_HELD;
  return (result.status === 'held' ? held : messageSendNext(deliveryMode)) + (result.report ? REPORT_KEPT : '');
}

// @req IR-MCP-001
// @req OBS-MCP-001
// @req FR-MCP-011 AC-9
async function handleMessageSend(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  actor: StringRecord,
  args: StringRecord,
  context: StringRecord,
): Promise<StringRecord> {
  const deliveryMode = resolveDeliveryMode(args);
  const result = await routeMessageSend(deps, state, actor, args, context, deliveryMode);
  // The sending server adds next to the result of a relayed message; the receiving end adds none.
  if (result.ok !== true || isPeerRelay(actor)) return result;
  return { ...result, next: messageNext(result, deliveryMode) };
}

async function routeMessageSend(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  actor: StringRecord,
  args: StringRecord,
  context: StringRecord,
  deliveryMode: 'paste' | 'submit',
): Promise<StringRecord> {
  if (args.keys !== undefined || args.includeSender === false) {
    return { ...USE_TERMINAL_INPUT };
  }
  const { prompt, refused } = readPrompt(args);
  if (refused) return refused;
  const scopeError = validateMessageScopes(actor, deliveryMode);
  if (scopeError) {
    return scopeError;
  }
  const byRole = roleSelection(actor, args);
  if (byRole && !byRole.ok) return byRole.error;
  const remote = splitPeerTarget(deps.peerLinks, asString(args.target));
  if (remote && isPeerRelay(actor)) return { ...PEER_RELAY_REFUSED };
  // FR-MCP-011 AC-2/AC-6/AC-8: every message names its sender, or nothing is sent.
  const resolved = await resolveSender(deps, actor, args);
  if ('error' in resolved) return resolved.error;
  const { sender } = resolved;
  if (byRole) return sendToRole(deps, state, actor, context, { ...byRole, prompt, deliveryMode, sender });
  if (remote) {
    // FR-MCP-019 AC-1: the receiving server writes the tag from the sender named here.
    return sendToPeer(deps, state, actor, context, MCP_MESSAGE_SEND_TOOL, remote, {
      prompt,
      peerSender: {
        alias: asString(sender.alias) ?? asString(sender.sessionKey),
        sessionKey: asString(sender.sessionKey),
        ...(getCurrentSessionId(sender) ? { sessionId: getCurrentSessionId(sender) } : {}),
      },
      ...(args.deliveryMode !== undefined ? { deliveryMode } : {}),
    }, false);
  }
  const targetResult = await resolveMessageTarget(deps, actor, args);
  if (targetResult.ok === false) {
    return targetResult;
  }
  return deliverSentMessage(deps, state, sender, {
    actor,
    context,
    deliveryMode,
    prompt,
    tag: senderTag(sender),
    senderSessionKey: asString(sender.sessionKey) ?? '',
    targetSessionKey: asString(targetResult.sessionKey) ?? '',
    target: asRecord(targetResult.target),
  });
}

// @req FR-SBOARD-020 AC-2
/** One message.send to a session of this server; who sent it to whom is noted once it got there. */
async function deliverSentMessage(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  sender: StringRecord,
  message: Omit<Parameters<typeof deliverToAgent>[2], 'action' | 'deliverySource'>,
): Promise<StringRecord> {
  const delivered = await deliverToAgent(deps, state, { ...message, action: MCP_MESSAGE_SEND_TOOL, deliverySource: 'mcp-message-send' });
  const senderKey = asString(sender.sessionKey);
  // What was sent to a linked server is not known here, so its message could as well be the answer to one.
  if (delivered.ok === true && senderKey && !isPeerRelay(message.actor)) {
    deps.handedOver?.({ from: { key: senderKey, name: asString(sender.alias) ?? senderKey }, to: message.targetSessionKey, via: 'message' });
  }
  return delivered;
}

// FR-MCP-023: one shell command line (with Enter) or keys only, never a sender tag.
async function handleTerminalInput(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  actor: StringRecord,
  args: StringRecord,
  context: StringRecord,
): Promise<StringRecord> {
  if (args.prompt !== undefined) {
    return {
      ...validationError({ prompt: 'not accepted' }),
      message: 'buildergate.terminal.input sends a command or keys only. Write to another agent with buildergate.message.send.',
    };
  }
  const hasCommand = args.command !== undefined;
  if (hasCommand === (args.keys !== undefined)) {
    return validationError(hasCommand
      ? { command: 'use command or keys, not both', keys: 'use command or keys, not both' }
      : { command: 'command or keys required' });
  }
  let command = '';
  let keys: ParsedMcpKey[] = [];
  if (hasCommand) {
    command = (asString(args.command) ?? '').replace(/[\r\n]+$/u, '');
    if (!command.trim()) return validationError({ command: 'required' });
    if (/[\r\n]/u.test(command)) return validationError({ command: 'one line only' });
    // Security review L4: no control characters (ESC sequences, Ctrl+C, DEL ...) inside a command; a tab is fine.
    if (/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(command)) return validationError({ command: 'no control characters (use keys)' });
    // FR-MCP-011 AC-4: only the server writes "[from:". Rewriting it would leave a shell inside an
    // unclosed "(", so the command is refused instead.
    if (startsWithSenderTag(command)) return { ...SENDER_TAG_RESERVED };
  } else {
    // FR-MCP-015 AC-4: a refused key sends nothing.
    const parsed = parseMcpKeys(args.keys);
    if (!parsed.ok) return validationError(parsed.errors);
    keys = parsed.keys;
  }
  // @req SEC-MCP-006 AC-1 AC-4: a command and any key need mcp:terminal.input (session default) or
  // mcp:message.submit (fixed key, links): a shell can run its line on a key that is not Enter.
  const scopeError = requireScope(actor, 'mcp:message.paste')
    ?? (requireScope(actor, MCP_TERMINAL_INPUT_SCOPE) ? requireScope(actor, 'mcp:message.submit') : null);
  if (scopeError) {
    return scopeError;
  }
  const submits = hasCommand || keys.some((key) => key.submits);
  const remote = splitPeerTarget(deps.peerLinks, asString(args.target));
  if (remote) {
    if (isPeerRelay(actor)) return { ...PEER_RELAY_REFUSED };
    // Control input is stale fast: it expires on the short key TTL either way.
    // @req SEC-MCP-006 AC-4: a link knows no mcp:terminal.input, so keys other than Enter go out under mcp:message.submit,
    // which the other server narrows to what it lets this link do.
    return sendToPeer(deps, state, actor, context, MCP_TERMINAL_INPUT_TOOL, remote,
      hasCommand ? { command } : { keys: keys.map((key) => key.name) }, true,
      submits ? undefined : stringArray(withScope(actor, 'mcp:message.submit').scopes));
  }
  const targetResult = await resolveMessageTarget(deps, actor, args);
  if (targetResult.ok === false) {
    return targetResult;
  }
  return deliverMcpMessage(deps, state, {
    actor,
    context,
    action: MCP_TERMINAL_INPUT_TOOL,
    // FR-MCP-023: its own gateway source, so the gateway audit tells the two tools apart.
    deliverySource: 'mcp-terminal-input',
    deliveryMode: hasCommand ? 'submit' : 'paste',
    prompt: command,
    keys,
    // The input gateway admits Enter by mcp:message.submit; this tool has already authorized it.
    ...(submits ? { deliveryActor: withScope(actor, 'mcp:message.submit') } : {}),
    targetSessionKey: asString(targetResult.sessionKey) ?? '',
    target: asRecord(targetResult.target),
  });
}

/** FR-MCP-019 AC-1, FR-MCP-023 AC-5: "<peer>/<target>" goes into the remote's queue. */
async function sendToPeer(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  actor: StringRecord,
  context: StringRecord,
  tool: McpQueuedTool,
  remote: { peer: string; target: string },
  args: StringRecord,
  hasKeys: boolean,
  scopes = stringArray(actor.scopes),
): Promise<StringRecord> {
  const result = await deps.peerLinks!.sendMessage({
    peer: remote.peer,
    tool,
    args: { target: remote.target, ...args },
    scopes,
    hasKeys,
  });
  return withAudit(deps, state, tool, actor, context, { targetBinding: { peer: remote.peer, target: remote.target } }, withVersionHint(tool, result));
}

/** FR-MCP-023 AC-7: a server older than the split runs terminal.input frames as message.send and asks for a prompt. */
function withVersionHint(tool: McpQueuedTool, result: StringRecord): StringRecord {
  const remote = asRecord(result.result);
  const askedForPrompt = asRecord(remote.fieldErrors).prompt !== undefined;
  if (tool !== MCP_TERMINAL_INPUT_TOOL || result.ok !== false || !askedForPrompt) return result;
  return { ...result, message: `The linked server asked for a prompt, so it is probably older. ${SAME_VERSION_HINT}` };
}

async function handleReplyToLeader(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  actor: StringRecord,
  args: StringRecord,
  context: StringRecord,
): Promise<StringRecord> {
  const { prompt, refused } = readPrompt(args);
  if (refused) return refused;
  const deliveryMode = resolveDeliveryMode(args);
  const scopeError = validateMessageScopes(actor, deliveryMode);
  if (scopeError) {
    return scopeError;
  }
  const actorSessionKey = asString(actor.sessionKey);
  if (!actorSessionKey) {
    return { ok: false, code: 'UNBOUND_ACTOR' };
  }
  const resolved = await resolveSessions(deps, actorSessionKey, true);
  if (!Array.isArray(resolved)) {
    return resolved;
  }
  const follower = resolved.find((session) => asString(session.sessionKey) === actorSessionKey);
  const leaderSessionKey = asString(follower?.leaderSessionKey) ?? asString(actor.leaderSessionKey);
  if (!leaderSessionKey) {
    return {
      ok: false,
      code: 'TARGET_NOT_FOUND',
      message: 'Leader session is not bound for this follower',
      fieldErrors: { leaderSessionKey: 'not found' },
    };
  }
  const leader = resolved.find((session) => asString(session.sessionKey) === leaderSessionKey);
  if (!leader) {
    return {
      ok: false,
      code: 'TARGET_NOT_FOUND',
      message: 'Leader session was not found',
      fieldErrors: { leaderSessionKey: 'not found' },
    };
  }
  const result = await deliverToAgent(deps, state, {
    actor,
    context,
    action: 'buildergate.message.reply_to_leader',
    deliverySource: 'mcp-reply-to-leader',
    deliveryMode,
    prompt,
    tag: args.includeSender !== false ? senderTag(follower ?? { sessionKey: asString(actor.sessionKey) }) : undefined,
    senderSessionKey: actorSessionKey,
    leader: leaderSessionKey,
    targetSessionKey: leaderSessionKey,
    target: leader,
  });
  return result.report ? { ...result, next: messageNext(result, deliveryMode) } : result;
}

// @req FR-SBOARD-006 AC-1 AC-5 AC-6 AC-7
// @req FR-SBOARD-008 AC-1 AC-5 AC-8
/** Types a message of an agent; one the session board keeps as a report is typed the way the board says, or later. */
async function deliverToAgent(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  { tag, senderSessionKey, role, leader, ...input }: Omit<McpMessageDelivery, 'keys' | 'deliveryActor'> & {
    /** The sender tag, left out when the sender asked for none. */
    tag: string | undefined;
    senderSessionKey: string;
    role?: 'lead' | 'coordinator';
    leader?: string;
  },
): Promise<StringRecord> {
  const raw = senderTagged(input.prompt, tag);
  // A session of a linked server is not on this board.
  const taken = isPeerRelay(input.actor) ? undefined : openDesk(deps.sessionBoard)?.takeMessage({
    sender: senderSessionKey, recipient: input.targetSessionKey, role, leader, prompt: input.prompt, tag, raw, submit: input.deliveryMode === 'submit',
  });
  if (!taken) return deliverMcpMessage(deps, state, { ...input, prompt: raw });
  const kept = (auditId: unknown): StringRecord => ({ ok: true, auditId, status: 'held', report: { id: taken.id, delivery: 'held' } });
  if (taken.text === null) {
    return kept(emitToolAudit(deps, state, {
      action: input.action, actor: input.actor, context: input.context, targetBinding: sanitizeSession(input.target), result: 'held', promptHash: hashText(raw),
    }));
  }
  const result = await deliverMcpMessage(deps, state, { ...input, prompt: taken.text });
  const delivery = taken.settle(inputOutcomeOf(result));
  if (result.ok !== true) return { ...kept(result.auditId), textWritten: result.textWritten };
  return { ...result, report: { id: taken.id, delivery } };
}

type McpMessageDelivery = {
  actor: StringRecord;
  context: StringRecord;
  action: string;
  deliverySource: string;
  deliveryMode: 'paste' | 'submit';
  prompt: string;
  /** FR-MCP-015: pressed after the prompt; encoded at delivery, where the cursor mode is known. */
  keys?: ParsedMcpKey[];
  /** The actor the input gateway sees, when the tool grants more than the caller's scopes say (FR-MCP-023 AC-2). Audit keeps actor. */
  deliveryActor?: StringRecord;
  targetSessionKey: string;
  target: StringRecord;
};

async function deliverMcpMessage(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  input: McpMessageDelivery,
): Promise<StringRecord> {
  const auditId = createAuditId();
  const assignmentId = `assignment_${crypto.randomUUID()}`;
  const promptHash = hashText(input.prompt);
  const promptPreview = `sha256:${promptHash.slice(0, 16)}`;
  const transitionTime = now(deps);
  const assignment = {
    assignmentId,
    status: 'delivered',
    transitions: [
      { status: 'created', at: transitionTime },
      { status: 'resolved', at: transitionTime },
      { status: 'delivered', at: transitionTime },
    ],
    promptHash,
    promptPreview,
    deliveryMode: input.deliveryMode,
    target: sanitizeSession(input.target),
    source: sanitizeActor(input.actor),
    auditId,
  };
  const deliveryResult = deps.deliverMessage
    ? asRecord(await deps.deliverMessage({
      assignment,
      sessionKey: input.targetSessionKey,
      source: input.deliverySource,
      prompt: input.prompt,
      deliveryMode: input.deliveryMode,
      keys: input.keys ?? [],
      target: sanitizeSession(input.target),
      actor: sanitizeActor(input.deliveryActor ?? input.actor),
      context: input.context,
      auditId,
    }))
    : asRecord(deps.createAssignment?.(assignment));
  const deliveryAccepted = deliveryResult.accepted !== false
    && deliveryResult.ok !== false
    && deliveryResult.status !== 'failed';
  const status = asString(deliveryResult.status) ?? (deliveryAccepted ? 'delivered' : 'failed');
  const storedAssignment = {
    ...assignment,
    assignmentId: asString(deliveryResult.assignmentId) ?? assignmentId,
    status,
    transitions: [
      { status: 'created', at: transitionTime },
      { status: 'resolved', at: transitionTime },
      { status, at: transitionTime },
    ],
    failureCode: deliveryAccepted ? undefined : asString(deliveryResult.code) ?? 'DELIVERY_FAILED',
  };
  rememberBounded(state.assignments, String(storedAssignment.assignmentId), storedAssignment, MCP_HISTORY_LIMIT);
  emitToolAudit(deps, state, {
    auditId,
    action: input.action,
    actor: input.actor,
    context: input.context,
    targetBinding: sanitizeSession(input.target),
    result: status,
    promptHash,
  });
  if (!deliveryAccepted) {
    return {
      ok: false,
      code: asString(deliveryResult.code) ?? 'DELIVERY_FAILED',
      ...pickDeliveryFailureFields(deliveryResult),
      ...(deliveryResult.code === AGENT_AWAY_CODE ? { next: NO_AGENT_NEXT + (AGENT_MAY_COME_NEXT[asString(deliveryResult.agentMayCome) ?? ''] ?? '') } : {}),
      assignmentId: storedAssignment.assignmentId,
      auditId,
      status,
    };
  }
  return {
    ok: true,
    assignmentId: storedAssignment.assignmentId,
    auditId,
    status,
    // @req FR-MCP-034 AC-3: a held delivery says why.
    ...(status === 'held' ? { code: asString(deliveryResult.code) ?? 'TARGET_SUBAGENT_VIEW' } : {}),
  };
}

// FR-MCP-011: the sender tag is written by the server, from the authenticated caller or from a
// session the caller names and the server finds live. A prompt that starts with its own "[from:"
// is defused so that only the server can produce one. A tag that names no session (an external
// client that gave none) is left out: it would tell the receiver nothing it can answer.
function senderTag(session: StringRecord): string {
  // FR-MCP-019 AC-1: a peer names its sender, so every field is cleaned, not only the alias.
  const sessionKey = cleanSenderField(asString(session.sessionKey) ?? '');
  const alias = cleanSenderField(asString(session.alias) ?? sessionKey) || sessionKey;
  const rawSessionId = getCurrentSessionId(session);
  const sessionId = rawSessionId === undefined ? undefined : cleanSenderField(rawSessionId);
  return `[from: ${alias} · sessionKey ${sessionKey}${sessionId ? ` · sessionId ${sessionId}` : ''}]`;
}

function senderTagged(prompt: string, tag: string | undefined): string {
  const defused = defuseSenderTag(prompt);
  return tag ? `${tag} ${defused}` : defused;
}

/** FR-MCP-011 AC-4: a terminal.input command may not start with a sender tag. */
const SENDER_TAG_RESERVED: StringRecord = Object.freeze({
  ok: false,
  code: 'SENDER_TAG_RESERVED',
  message: 'A command cannot start with "[from:": only the server writes that tag. '
    + 'To write to another agent use buildergate.message.send; nothing was sent.',
});

/** The tag of the calling session, for what the server types in its name. */
async function ownSenderTag(deps: McpToolServiceDeps, actor: StringRecord): Promise<string | undefined> {
  const sessionKey = asString(actor.sessionKey);
  if (!sessionKey) return undefined;
  return senderTag((await findLiveSession(deps, (session) => asString(session.sessionKey) === sessionKey)) ?? { sessionKey });
}

/** FR-TODO-001 AC-7: the calling session by its alias; MCP when the connection names no session. */
async function todoAuthorOf(deps: McpToolServiceDeps, actor: StringRecord): Promise<TodoAuthor> {
  const sessionKey = asString(actor.sessionKey);
  if (!sessionKey) return { kind: 'session', sessionKey: null, name: 'MCP' };
  const session = await findLiveSession(deps, (entry) => asString(entry.sessionKey) === sessionKey);
  return { kind: 'session', sessionKey, name: asString(session?.alias) ?? sessionKey };
}

// @req IR-DEC-002 AC-6
// @req SEC-DEC-001 AC-3
/**
 * The session a decision request comes from: the connection's own, never one named in the arguments. A request
 * needs that session live, since its answer is typed into the session's terminal; none means no requester.
 */
async function decisionRequesterOf(deps: McpToolServiceDeps, actor: StringRecord, tool: string): Promise<DecisionRequester | undefined> {
  const sessionKey = asString(actor.sessionKey);
  if (!sessionKey) return undefined;
  const session = await findLiveSession(deps, (entry) => asString(entry.sessionKey) === sessionKey);
  if (!session && tool === DECISION_REQUEST_TOOL) return undefined;
  const workspaceId = asString(session?.workspaceId) ?? null;
  return {
    sessionKey,
    alias: asString(session?.alias) ?? sessionKey,
    tabId: asString(session?.tabId) ?? null,
    agentKind: asString(session?.agentKind) ?? null,
    workspaceId,
    workspaceName: workspaceId ? deps.workspaceControl?.listWorkspaces().find((workspace) => workspace.id === workspaceId)?.name ?? null : null,
    cwd: asString(session?.cwd) ?? null,
  };
}

async function findLiveSession(deps: McpToolServiceDeps, match: (session: StringRecord) => boolean): Promise<StringRecord | undefined> {
  const sessions = await resolveSessions(deps, undefined, true);
  return Array.isArray(sessions) ? sessions.find(match) : undefined;
}

/** FR-MCP-023 AC-7: both ends of a link need the same version since the message/control split. */
const SAME_VERSION_HINT = 'Both linked servers need the same BuilderGate version (message.send and terminal.input were split).';
const PEER_SENDER_MISSING_MESSAGE = 'A message from a linked server must name its sender. '
  + `The sending server is probably older: ${SAME_VERSION_HINT}`;

/** FR-MCP-011 AC-2/AC-8: a message that names no session to answer is not sent. */
const SENDER_REQUIRED: StringRecord = Object.freeze({
  ok: false,
  code: 'SENDER_REQUIRED',
  message: 'buildergate.message.send always names the sending session. This connection is not tied to a session: '
    + 'pass your own session as fromSessionKey or fromSessionId.',
  fieldErrors: { fromSessionKey: 'required (or fromSessionId)', fromSessionId: 'required (or fromSessionKey)' },
});

/**
 * The session a message.send names as its sender: the caller's own, else the one it names (checked
 * live). A message from a peer names its sender in peerSender (FR-MCP-019 AC-1); the peer's name
 * goes in front so the reply target is "<peer>/<alias>".
 */
async function resolveSender(
  deps: McpToolServiceDeps,
  actor: StringRecord,
  args: StringRecord,
): Promise<{ sender: StringRecord } | { error: StringRecord }> {
  if (isPeerRelay(actor)) {
    const peerSender = asRecord(args.peerSender);
    const sessionKey = asString(peerSender.sessionKey);
    if (!sessionKey) return { error: { ...SENDER_REQUIRED, message: PEER_SENDER_MISSING_MESSAGE } };
    const alias = asString(peerSender.alias) ?? sessionKey;
    return { sender: { ...peerSender, alias: `${asString(actor.peer) ?? 'peer'}/${alias}` } };
  }
  const actorKey = asString(actor.sessionKey);
  if (actorKey) {
    return { sender: (await findLiveSession(deps, (session) => asString(session.sessionKey) === actorKey)) ?? { sessionKey: actorKey } };
  }
  const fromKey = asString(args.fromSessionKey);
  const fromId = asString(args.fromSessionId);
  if (fromKey === undefined && fromId === undefined) return { error: { ...SENDER_REQUIRED } };
  const sender = await findLiveSession(deps, (session) => (fromKey !== undefined
    ? asString(session.sessionKey) === fromKey
    : sessionMatchesSessionId(session, fromId!)));
  if (!sender) {
    const field = fromKey !== undefined ? 'fromSessionKey' : 'fromSessionId';
    return { error: { ...validationError({ [field]: 'not found' }), message: `${field} is not a live session` } };
  }
  return { sender };
}

async function resolveMessageTarget(
  deps: McpToolServiceDeps,
  actor: StringRecord,
  args: StringRecord,
): Promise<StringRecord> {
  const actorSessionKey = asString(actor.sessionKey);
  const sessions = await resolveSessions(deps, actorSessionKey, true);
  if (!Array.isArray(sessions)) {
    return sessions;
  }

  const sessionKey = asString(args.sessionKey);
  const sessionId = asString(args.sessionId);
  const alias = asString(args.alias);
  const genericTarget = asString(args.target);

  if (sessionKey) {
    const target = sessions.find((session) => asString(session.sessionKey) === sessionKey);
    if (!target) {
      return targetNotFound('sessionKey', sessionKey);
    }
    const staleSessionId = validateTargetSessionId(target, sessionId);
    if (staleSessionId) {
      return staleSessionId;
    }
    return { ok: true, sessionKey, target };
  }

  if (sessionId) {
    const target = sessions.find((session) => sessionMatchesSessionId(session, sessionId));
    if (!target) {
      return targetNotFound('sessionId', sessionId);
    }
    const staleSessionId = validateTargetSessionId(target, sessionId);
    if (staleSessionId) {
      return staleSessionId;
    }
    return { ok: true, sessionKey: asString(target.sessionKey), target };
  }

  const query = alias ?? genericTarget;
  if (!query) {
    return { ok: false, code: 'TARGET_NOT_FOUND', fieldErrors: { target: 'required' } };
  }

  const sessionIdMatches = sessions.filter((session) => sessionMatchesSessionId(session, query));
  if (sessionIdMatches.length > 0) {
    if (sessionIdMatches.length > 1) {
      return ambiguousTarget(sessionIdMatches);
    }
    const staleSessionId = validateTargetSessionId(sessionIdMatches[0], query);
    if (staleSessionId) {
      return staleSessionId;
    }
    return { ok: true, sessionKey: asString(sessionIdMatches[0].sessionKey), target: sessionIdMatches[0] };
  }

  const sessionKeyMatches = sessions.filter((session) => asString(session.sessionKey) === query);
  if (sessionKeyMatches.length > 0) {
    if (sessionKeyMatches.length > 1) {
      return ambiguousTarget(sessionKeyMatches);
    }
    return { ok: true, sessionKey: asString(sessionKeyMatches[0].sessionKey), target: sessionKeyMatches[0] };
  }

  const aliasMatches = sessions.filter((session) => asString(session.alias) === query || asString(session.name) === query);
  if (aliasMatches.length > 0) {
    if (aliasMatches.length > 1) {
      return ambiguousTarget(aliasMatches);
    }
    return { ok: true, sessionKey: asString(aliasMatches[0].sessionKey), target: aliasMatches[0] };
  }

  if (deps.searchSessions) {
    const search = asRecord(await deps.searchSessions(actorSessionKey, query, true));
    if (isMcpToolFailure(search)) {
      return {
        ok: false,
        code: asString(search.code) ?? 'TARGET_NOT_FOUND',
        reason: search.reason,
        candidates: Array.isArray(search.candidates) ? search.candidates.map(candidate => sanitizeSession(asRecord(candidate))) : [],
        matches: Array.isArray(search.matches) ? search.matches.map(match => sanitizeSession(asRecord(match))) : [],
      };
    }
    const matches = Array.isArray(search.matches) ? search.matches.map(asRecord) : [];
    if (matches.length !== 1) {
      return {
        ok: false,
        code: matches.length > 1 ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND',
        matches: matches.map(sanitizeSession),
      };
    }
    const matchedSessionKey = asString(matches[0].sessionKey);
    const target = sessions.find((session) => asString(session.sessionKey) === matchedSessionKey) ?? matches[0];
    const staleSearchTarget = validateSearchTarget(target, query, matches[0]);
    if (staleSearchTarget) {
      return staleSearchTarget;
    }
    return { ok: true, sessionKey: matchedSessionKey, target };
  }

  return targetNotFound(alias ? 'alias' : 'target', query);
}

function validationError(fieldErrors: StringRecord): StringRecord {
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    fieldErrors,
  };
}

// @req SEC-MCP-007 AC-1 AC-3
/** The text of a message to a session, or why it is refused. */
function readPrompt(args: StringRecord): { prompt: string; refused?: StringRecord } {
  const prompt = withLfLineBreaks(asString(args.prompt)?.trim() ?? '');
  if (!prompt) return { prompt, refused: validationError({ prompt: 'required' }) };
  if (hasControlCharacters(prompt)) return { prompt, refused: validationError({ prompt: `${CONTROL_CHARACTERS_REFUSED} (send keys with ${MCP_TERMINAL_INPUT_TOOL})` }) };
  return { prompt };
}

function resolveDeliveryMode(args: StringRecord): 'paste' | 'submit' {
  return asString(args.deliveryMode) === 'submit' ? 'submit' : 'paste';
}

function validateMessageScopes(actor: StringRecord, deliveryMode: 'paste' | 'submit'): StringRecord | null {
  const pasteScope = requireScope(actor, 'mcp:message.paste');
  if (pasteScope) {
    return pasteScope;
  }
  if (deliveryMode === 'submit') {
    const submitScope = requireScope(actor, 'mcp:message.submit');
    if (submitScope) {
      return submitScope;
    }
  }
  return null;
}

function validateTargetSessionId(target: StringRecord, sessionId: string | undefined): StringRecord | null {
  if (!sessionId) {
    return null;
  }
  const currentSessionId = getCurrentSessionId(target);
  if (sessionId === currentSessionId) {
    return null;
  }
  if (getPreviousSessionIds(target).includes(sessionId)) {
    return {
      ok: false,
      code: 'STALE_SESSION_ID',
      sessionKey: asString(target.sessionKey),
      currentSessionId,
      fieldErrors: { sessionId: 'stale' },
    };
  }
  return targetNotFound('sessionId', sessionId);
}

function validateSearchTarget(target: StringRecord, query: string, match: StringRecord): StringRecord | null {
  const matchSource = asString(match.matchSource);
  const matchType = asString(match.matchType);
  if (matchSource === 'previous-session-id' || matchType?.includes('previous-session-id') === true) {
    return {
      ok: false,
      code: 'STALE_SESSION_ID',
      sessionKey: asString(target.sessionKey),
      currentSessionId: getCurrentSessionId(target),
      fieldErrors: { sessionId: 'stale' },
    };
  }
  if (!sessionMatchesSessionId(target, query)) {
    return null;
  }
  return validateTargetSessionId(target, query);
}

function sessionMatchesSessionId(session: StringRecord, sessionId: string): boolean {
  return getCurrentSessionId(session) === sessionId || getPreviousSessionIds(session).includes(sessionId);
}

function getCurrentSessionId(session: StringRecord): string | undefined {
  return asString(session.currentSessionId) ?? asString(session.sessionId);
}

function getPreviousSessionIds(session: StringRecord): string[] {
  return Array.isArray(session.previousSessionIds) ? session.previousSessionIds.map(String).filter(Boolean) : [];
}

function targetNotFound(field: string, value: string): StringRecord {
  return {
    ok: false,
    code: 'TARGET_NOT_FOUND',
    message: 'MCP target session was not found',
    details: { [field]: value },
    fieldErrors: { [field]: 'not found' },
  };
}

function ambiguousTarget(matches: StringRecord[]): StringRecord {
  return {
    ok: false,
    code: 'AMBIGUOUS_TARGET',
    matches: matches.map(sanitizeSession),
  };
}

function pickDeliveryFailureFields(deliveryResult: StringRecord): StringRecord {
  const result: StringRecord = {};
  for (const key of ['message', 'details', 'fieldErrors', 'textWritten']) {
    if (deliveryResult[key] !== undefined) {
      result[key] = deliveryResult[key];
    }
  }
  const providerAuditId = asString(deliveryResult.auditId);
  if (providerAuditId) {
    result.deliveryAuditId = providerAuditId;
  }
  return result;
}

// @req IR-MCP-001
async function handleUpdateStatus(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  const scope = requireScope(actor, 'mcp:status.write');
  if (scope) {
    return scope;
  }
  const agentStatus = asString(args.agentStatus);
  if (!agentStatus) {
    return { ok: false, code: 'INVALID_AGENT_STATUS' };
  }
  const validation = validateMcpAgentStatus(agentStatus);
  if (validation.ok === false) {
    return { ok: false, code: validation.code };
  }
  if (deps.agentLifecycle?.updateStatus) {
    return asRecord(await deps.agentLifecycle.updateStatus({
      actor,
      agentKind: asString(args.agentKind),
      agentStatus,
      detail: redactSecretLikeText(asString(args.statusMessage) ?? asString(args.detail) ?? ''),
      statusMessage: redactSecretLikeText(asString(args.statusMessage) ?? ''),
    }));
  }
  return {
    ok: true,
    agentStatus,
    statusMessage: redactSecretLikeText(asString(args.statusMessage) ?? ''),
  };
}

async function handleOpenAgent(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  const scope = requireScope(actor, 'mcp:session.open');
  if (scope) {
    return scope;
  }
  if (!deps.agentLifecycle?.openAgent) {
    return {
      ok: false,
      code: 'NOT_IMPLEMENTED',
      reason: 'placeholder-tool-surface',
    };
  }
  // @req FR-SBOARD-009 AC-1 AC-2 AC-4
  const read = readMission(deps.sessionBoard, args);
  if ('error' in read) return read.error;
  const opened = asRecord(await deps.agentLifecycle.openAgent({
    ...args,
    actor,
    leaderSessionKey: asString(args.leaderSessionKey) ?? asString(actor.sessionKey),
    missionText: missionLine(read.mission),
  }));
  // @req FR-SBOARD-020 AC-1 AC-3
  const [openerKey, openedKey] = [asString(actor.sessionKey), asString(opened.sessionKey)];
  if (opened.ok === true && openerKey && openedKey) deps.handedOver?.({ from: { key: openerKey, name: openerKey }, to: openedKey, via: 'tab' });
  return opened.ok === true ? { ...opened, ...storeMission(deps.sessionBoard, actor, opened.sessionKey, read, true) } : opened;
}

async function handleCloseSession(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  const scope = requireScope(actor, 'mcp:session.close');
  if (scope) {
    return scope;
  }
  const sessionKey = asString(args.sessionKey);
  if (
    !sessionKey
    || asString(args.expectedSessionKey) !== sessionKey
    || args.confirmClose !== true
    || !asString(args.confirmationNonce)
  ) {
    return { ok: false, code: 'CLOSE_CONFIRMATION_REQUIRED' };
  }
  // @req SEC-MEM-003 AC-7
  if (deps.leadSessionKey?.() === sessionKey) return leadProtected();
  if (!deps.agentLifecycle?.closeSession) {
    return {
      ok: false,
      code: 'NOT_IMPLEMENTED',
      reason: 'placeholder-tool-surface',
    };
  }
  return asRecord(await deps.agentLifecycle.closeSession({
    ...args,
    actor,
  }));
}

async function handleCloseSelf(deps: McpToolServiceDeps, actor: StringRecord, args: StringRecord): Promise<StringRecord> {
  // @req SEC-MEM-003 AC-8: the user releases the lead from the browser menu first.
  const self = asString(actor.sessionKey);
  if (self && deps.leadSessionKey?.() === self) return leadProtected();
  if (!deps.agentLifecycle?.closeSelf) {
    return {
      ok: false,
      code: 'NOT_IMPLEMENTED',
      reason: 'placeholder-tool-surface',
    };
  }
  return asRecord(await deps.agentLifecycle.closeSelf({
    ...args,
    actor,
  }));
}

// @req OBS-MCP-001
function getServiceStatus(deps: McpToolServiceDeps, state: McpToolServiceState): StringRecord {
  const listener = normalizeListenerStatus(asRecord(resolveMaybeFunction(deps.listener) ?? state.listener));
  return sanitizeRecord({
    ...listener,
    recentAuditEvents: state.auditEvents.slice(-25),
    validationResults: state.validationResults.slice(-25),
  });
}

// @req OBS-MCP-001
function getAssignmentStatus(state: McpToolServiceState, request: StringRecord): StringRecord {
  const assignmentId = asString(request.assignmentId);
  const assignment = assignmentId ? state.assignments.get(assignmentId) : undefined;
  if (!assignment) {
    return { ok: false, code: 'ASSIGNMENT_NOT_FOUND', assignmentId };
  }
  return sanitizeRecord(assignment);
}

// @req OBS-MCP-001
function getVerificationCoverage(state: McpToolServiceState): StringRecord {
  return {
    serverUnit: { status: 'covered', evidence: 'server/src/test-runner.ts' },
    mcpStreamableHttp: { status: 'covered', evidence: '/mcp tools/list and tools/call contract tests' },
    frontendUnit: { status: 'covered', evidence: 'frontend/tests/unit/mcpControlDialog.test.ts' },
    playwrightCoreE2E: { status: 'covered', evidence: 'frontend/tests/e2e/mcp-control-dialog.spec.ts' },
    flows: {
      loopbackSecurity: { status: 'covered', evidence: 'SEC-MCP-001 listener guard tests' },
      whitelistProxyRejection: { status: 'covered', evidence: 'SEC-MCP-001 whitelist/proxy tests' },
      toolSchemas: { status: 'covered', evidence: 'IR-MCP-001 tools/list schema tests' },
      searchAndSend: { status: 'covered', evidence: 'OBS-MCP-001 search and assignment tests' },
      openAgentReadyKickoff: { status: 'covered', evidence: 'FR-MCP-003 open_agent lifecycle tests' },
      replyToLeader: { status: 'covered', evidence: 'FR-MCP-002 reply_to_leader gateway tests' },
      closeSelf: { status: 'covered', evidence: 'IR-MCP-004 close_self lifecycle tests' },
      webhookKeyFlow: { status: 'covered', evidence: 'FR-MCP-004 webhook create/invoke/rotate/revoke tests' },
      redaction: { status: 'covered', evidence: 'OBS-MCP-001 audit/status redaction tests' },
      toolsDialog: { status: 'covered', evidence: 'FR-MCP-005 Tools menu MCP dialog tests' },
    },
    validations: state.validationResults,
  };
}

// @req OBS-MCP-001
function recordValidationResult(state: McpToolServiceState, request: StringRecord): StringRecord {
  const status = asString(request.status) ?? 'remaining';
  const result = sanitizeRecord({
    scenario: asString(request.scenario) ?? 'unknown',
    status,
    reason: asString(request.reason),
    evidence: asString(request.evidence),
    covered: status === 'covered',
    recordedAt: new Date().toISOString(),
  });
  pushBounded(state.validationResults, result, MCP_HISTORY_LIMIT);
  return result;
}

// @req IR-MCP-001
async function handleMcpHttpRequest(
  input: McpHttpHandlerInput,
  request: StringRecord,
  sessions: Map<string, McpHttpTransportSession>,
  callers: McpCallerCache,
): Promise<StringRecord> {
  if (request.path !== '/mcp') {
    return {
      status: 404,
      contentType: 'application/json; charset=utf-8',
      body: { jsonrpc: '2.0', error: { code: -32601, message: 'Not found' } },
    };
  }
  if (request.method !== 'POST') {
    return {
      status: 405,
      contentType: 'application/json; charset=utf-8',
      headers: { allow: 'POST' },
      body: '',
    };
  }

  const parsedBody = readRequestBodySafe(request);
  const body = parsedBody.ok ? parsedBody.body : {};
  const headers = normalizeHeaders(asRecord(request.headers));
  if (parsedBody.ok && body.method !== 'initialize' && readModernProtocolVersion(body) !== undefined) {
    return handleModernMcpRequest(input, request, body, headers, callers);
  }
  const now = input.now?.() ?? Date.now();
  pruneExpiredMcpHttpSessions(sessions, now, input.sessionTtlMs ?? DEFAULT_MCP_HTTP_SESSION_TTL_MS);
  const transportSessionId = asString(headers[MCP_SESSION_HEADER]);
  let transportSession = transportSessionId ? sessions.get(transportSessionId) : undefined;
  const requestedToolName = asString(asRecord(body.params).name);
  const isInitialize = body.method === 'initialize';
  if (isInitialize) {
    return initializeMcpHttpSession(input, request, body, headers, sessions, now, callers);
  }
  if (transportSessionId && !transportSession) {
    // FR-MCP-026 AC-6: after a restart the client still sends the id it had. A caller that would be
    // let in by initialize gets the connection back under that id instead of a dead 404.
    transportSession = await reopenMcpHttpSession(input, request, headers, body, sessions, transportSessionId, now, callers);
    if (!transportSession) {
      return jsonRpcError(readJsonRpcId(body), 'MCP_SESSION_NOT_FOUND', 404);
    }
  }

  const presentedCredential = asRecord(request.credential);
  if (transportSession && presentedCredential.type === 'browser-jwt') {
    const denied = await evaluateMcpHttpTransport(input, {
      ...request,
      headers,
      body,
      credential: presentedCredential,
    });
    return jsonRpcTransportError(readJsonRpcId(body), denied.ok === false ? denied : {
      ok: false,
      code: 'CREDENTIAL_BOUNDARY_VIOLATION',
      auditId: createAuditId(),
    }, transportSessionId);
  }
  if (transportSession && !mcpSessionBearerMatches(presentedCredential, transportSession.bearerToken)) {
    return jsonRpcTransportError(readJsonRpcId(body), {
      ok: false,
      code: 'INVALID_TOKEN',
      auditId: createAuditId(),
    }, transportSessionId);
  }
  let fixedKeyScopes: string[] = [];
  if (transportSession?.boundFromFixedKey) {
    // FR-MCP-025 AC-3: the key is verified on every request. A regenerated key takes its scopes away
    // at once; the session binding, proven by the claim code, stays (FR-MCP-026 AC-5).
    const keyCheck = await evaluateMcpHttpTransport(input, { ...request, headers, body, credential: presentedCredential });
    if (keyCheck.ok !== false && asString(asRecord(keyCheck.actor).type) === 'mcp-fixed-access-key') {
      fixedKeyScopes = stringArray(asRecord(keyCheck.actor).scopes);
    }
  }
  const sessionCredential = asRecord(transportSession?.credential ?? presentedCredential);
  const isClaimBootstrap = sessionCredential.type === 'mcp-claim-bootstrap';
  const bootstrapOperation = body.method === 'tools/call' ? requestedToolName : asString(body.method);
  const allowClaimBootstrap = Boolean(
    isClaimBootstrap
    && bootstrapOperation
    && CLAIM_BOOTSTRAP_OPERATIONS.has(bootstrapOperation),
  );
  if (isClaimBootstrap) {
    const claimValidation = asRecord(await callMaybeAsync(input.service.validateClaimCode, {
      claimCode: sessionCredential.claimCode,
    }));
    if (claimValidation.ok !== true) {
      return jsonRpcTransportError(readJsonRpcId(body), claimValidation, transportSessionId);
    }
  }
  const transportRequest = {
    ...request,
    headers,
    body,
    requestedToolName,
    bootstrapOperation,
    allowClaimBootstrap,
    credential: sessionCredential,
  };

  let evaluated = await evaluateMcpHttpTransport(input, transportRequest);
  if (!isClaimBootstrap && !transportSession?.boundFromFixedKey) {
    // FR-MCP-026: a client started in a BuilderGate terminal acts as that terminal's session.
    evaluated = (await callerTransport(input, transportRequest, evaluated, callers)) ?? evaluated;
  }
  if (evaluated.ok === false) {
    return jsonRpcTransportError(parsedBody.ok ? readJsonRpcId(body) : null, evaluated, transportSessionId);
  }
  // FR-MCP-025 AC-2: the bound connection also has what the just-verified MCP key allows.
  const transport = fixedKeyScopes.length > 0 ? withScopes(evaluated, fixedKeyScopes) : evaluated;
  if (transportSession) {
    transportSession.lastSeenAt = now;
  }

  if (!parsedBody.ok) {
    return {
      status: 400,
      contentType: 'application/json; charset=utf-8',
      body: {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: 'Parse error',
          data: { code: 'MCP_JSON_PARSE_ERROR' },
        },
      },
    };
  }

  const id = body.id;
  const responseHeaders = mcpSessionHeaders(transportSessionId);
  if (body.method === 'notifications/initialized') {
    return {
      status: 202,
      contentType: 'application/json; charset=utf-8',
      headers: responseHeaders,
      body: '',
    };
  }
  if (body.method === 'ping') {
    return jsonRpcResult(id, {}, responseHeaders);
  }
  if (body.method === 'tools/list') {
    const listed = asRecord(await callMaybeAsync(input.service.listTools, body.params ?? {}));
    if (isClaimBootstrap) {
      listed.tools = Array.isArray(listed.tools)
        ? listed.tools.filter(tool => asString(asRecord(tool).name) === 'buildergate.session.claim')
        : [];
    }
    return jsonRpcResult(id, listed, responseHeaders);
  }
  if (body.method === 'tools/call') {
    const params = asRecord(body.params);
    const args = asRecord(params.arguments);
    if (
      isClaimBootstrap
      && requestedToolName === 'buildergate.session.claim'
      && asString(args.claimCode) !== asString(sessionCredential.claimCode)
    ) {
      return jsonRpcResult(id, { ok: false, code: 'CLAIM_CODE_INVALID' }, responseHeaders);
    }
    const result = asRecord(await callMaybeAsync(input.service.callTool, {
      name: params.name,
      arguments: args,
      actor: transport.actor ?? request.credential,
      requestId: String(id),
      sourceIp: request.remoteAddress,
      origin: request.origin,
    }));
    if (transportSession && requestedToolName === 'buildergate.session.claim' && result.ok === true) {
      const actorToken = asString(result.actorToken);
      if (actorToken) {
        transportSession.credential = { type: 'mcp-capability', token: actorToken };
        // FR-MCP-025 AC-3: bound from the MCP key, so the key must keep verifying on every request.
        transportSession.boundFromFixedKey = holdsFixedKey(asRecord(transport.actor));
        const boundResult = { ...result };
        delete boundResult.actorToken;
        return jsonRpcResult(id, toMcpToolResult(boundResult), responseHeaders);
      }
    }
    return jsonRpcResult(id, toMcpToolResult(result), responseHeaders);
  }
  return jsonRpcResult(id, { ok: false, code: 'UNKNOWN_METHOD' }, responseHeaders);
}

// @req IR-MCP-001
async function initializeMcpHttpSession(
  input: McpHttpHandlerInput,
  request: StringRecord,
  body: StringRecord,
  headers: Record<string, string>,
  sessions: Map<string, McpHttpTransportSession>,
  now: number,
  callers: McpCallerCache,
): Promise<StringRecord> {
  let sessionCredential = asRecord(request.credential);
  const bearerToken = asString(sessionCredential.token);
  if (sessionCredential.type === 'browser-jwt') {
    const denied = await evaluateMcpHttpTransport(input, {
      ...request,
      headers,
      body,
      credential: sessionCredential,
    });
    return jsonRpcTransportError(readJsonRpcId(body), denied.ok === false ? denied : {
      ok: false,
      code: 'CREDENTIAL_BOUNDARY_VIOLATION',
      auditId: createAuditId(),
    });
  }
  let transport = await evaluateMcpHttpTransport(input, {
    ...request,
    headers,
    body,
    credential: sessionCredential,
  });
  if (transport.ok === false) {
    const claimCode = asString(sessionCredential.token);
    const claimValidation = claimCode
      ? asRecord(await callMaybeAsync(input.service.validateClaimCode, { claimCode }))
      : {};
    if (claimValidation.ok === true) {
      sessionCredential = { type: 'mcp-claim-bootstrap', claimCode };
      transport = await evaluateMcpHttpTransport(input, {
        ...request,
        headers,
        body,
        credential: sessionCredential,
        bootstrapOperation: 'initialize',
        allowClaimBootstrap: true,
      });
    }
  }
  if (transport.ok === false && sessionCredential.type !== 'mcp-claim-bootstrap') {
    // FR-MCP-026 AC-5: a terminal agent still holding a regenerated (or no) key is let in as its session.
    transport = (await callerTransport(input, { ...request, headers, body, credential: sessionCredential }, transport, callers)) ?? transport;
  }
  if (transport.ok === false) {
    return jsonRpcTransportError(readJsonRpcId(body), transport);
  }
  if (!bearerToken && asString(asRecord(transport.actor).sessionKey) === undefined) {
    return jsonRpcTransportError(readJsonRpcId(body), { ok: false, code: 'INVALID_TOKEN', auditId: createAuditId() });
  }
  const requestedVersion = asString(asRecord(body.params).protocolVersion);
  const protocolVersion = requestedVersion && LEGACY_MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
    ? requestedVersion
    : DEFAULT_MCP_PROTOCOL_VERSION;
  const sessionId = crypto.randomUUID();
  enforceMcpHttpSessionLimit(sessions, Math.max(1, input.maxSessions ?? DEFAULT_MCP_HTTP_MAX_SESSIONS));
  sessions.set(sessionId, { protocolVersion, credential: sessionCredential, bearerToken: bearerToken ?? '', lastSeenAt: now });
  return jsonRpcResult(readJsonRpcId(body), {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: MCP_SERVER_INFO,
    instructions: serviceInstructions(input.service),
  }, mcpSessionHeaders(sessionId));
}

/**
 * FR-MCP-026 AC-6: re-creates a connection under the id a client still sends after a restart, for
 * a caller that initialize would let in (a valid MCP key, or a client in a BuilderGate terminal).
 */
async function reopenMcpHttpSession(
  input: McpHttpHandlerInput,
  request: StringRecord,
  headers: Record<string, string>,
  body: StringRecord,
  sessions: Map<string, McpHttpTransportSession>,
  sessionId: string,
  now: number,
  callers: McpCallerCache,
): Promise<McpHttpTransportSession | undefined> {
  const credential = asRecord(request.credential);
  if (credential.type === 'browser-jwt') return undefined;
  const keyTransport = await evaluateMcpHttpTransport(input, { ...request, headers, body, credential });
  const caller = keyTransport.ok === false
    ? await callerTransport(input, { ...request, headers, body, credential }, keyTransport, callers)
    : undefined;
  if (keyTransport.ok === false && !caller) return undefined;
  enforceMcpHttpSessionLimit(sessions, Math.max(1, input.maxSessions ?? DEFAULT_MCP_HTTP_MAX_SESSIONS));
  const reopened: McpHttpTransportSession = {
    protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
    credential,
    bearerToken: asString(credential.token) ?? '',
    lastSeenAt: now,
  };
  sessions.set(sessionId, reopened);
  return reopened;
}

/** Whether a valid MCP key came with the request, alone or on top of a session. */
function holdsFixedKey(actor: StringRecord): boolean {
  return actor.type === 'mcp-fixed-access-key' || actor.viaFixedKey === true;
}

/** The actor's scopes with more added. */
function withScopes(transport: StringRecord, extra: readonly string[]): StringRecord {
  const actor = asRecord(transport.actor);
  return { ...transport, actor: { ...actor, scopes: [...new Set([...stringArray(actor.scopes), ...extra])] } };
}

/**
 * FR-MCP-026: when the client of this request runs in a BuilderGate terminal, the request acts as
 * that terminal's session. The session token is checked by the same transport rules as any token
 * (address, origin, revocation, liveness); a valid MCP key adds its own scopes, a missing or stale
 * one adds none (AC-5). Answers undefined when the caller is not in a terminal or already acts as
 * a session, leaving the key's own result in force.
 */
async function callerTransport(
  input: McpHttpHandlerInput,
  request: StringRecord,
  keyTransport: StringRecord,
  callers: McpCallerCache,
): Promise<StringRecord | undefined> {
  if (!input.resolveCallerSession) return undefined;
  // Review M5: a browser JWT and a claim code keep their own rules.
  const credentialType = asString(asRecord(request.credential).type);
  if (credentialType === 'browser-jwt' || credentialType === 'mcp-claim-bootstrap') return undefined;
  if (keyTransport.ok === false && asString(keyTransport.code) === 'CREDENTIAL_BOUNDARY_VIOLATION') return undefined;
  const keyActor = keyTransport.ok === false ? undefined : asRecord(keyTransport.actor);
  if (keyActor && asString(keyActor.type) !== 'mcp-fixed-access-key') return undefined;
  const caller = await callers.callerFor(input, request);
  // AC-7 (review C1): without a valid key only an agent CLI itself is let in -- never a tunnel or
  // proxy that happens to run in the terminal and relays someone else's requests from loopback.
  if (!caller || (!keyActor && !caller.agent)) return undefined;
  const token = await callers.tokenFor(input, caller);
  if (!token) return undefined;
  const evaluated = await evaluateMcpHttpTransport(input, {
    ...request,
    credential: { type: 'mcp-capability', token },
    allowClaimBootstrap: false,
  });
  if (evaluated.ok === false) {
    // Review H2: a revoked token stays revoked for this terminal; anything else is retried later.
    if (asString(evaluated.code) !== 'TOKEN_REVOKED') callers.forget(caller);
    return undefined;
  }
  return keyActor ? withFixedKey(evaluated, keyActor) : evaluated;
}

/** The session's actor with the scopes of the MCP key verified on this request. */
function withFixedKey(sessionTransport: StringRecord, keyActor: StringRecord): StringRecord {
  const withKey = withScopes(sessionTransport, stringArray(keyActor.scopes));
  return { ...withKey, actor: { ...asRecord(withKey.actor), viaFixedKey: true } };
}

function claimRequestOf(request: StringRecord): McpProcessClaimRequest {
  return {
    remoteAddress: asString(request.remoteAddress) ?? '',
    listenerPort: Number(request.localPort),
    clientPort: Number(request.remotePort),
    connectionId: asString(request.connectionId),
  };
}

// @req FR-MCP-025 AC-7
/** The session the agent process of this request claimed. Needs the MCP key on every request; it wins over the terminal. */
async function claimedTransport(
  input: McpHttpHandlerInput,
  request: StringRecord,
  keyTransport: StringRecord,
  callers: McpCallerCache,
): Promise<StringRecord | undefined> {
  const keyActor = asRecord(keyTransport.actor);
  if (keyTransport.ok === false || asString(keyActor.type) !== 'mcp-fixed-access-key') return undefined;
  const token = await callers.claims.tokenOf(claimRequestOf(request));
  if (!token) return undefined;
  const evaluated = await evaluateMcpHttpTransport(input, { ...request, credential: { type: 'mcp-capability', token }, allowClaimBootstrap: false });
  if (evaluated.ok === false) {
    callers.claims.forget(token);
    return undefined;
  }
  return withFixedKey(evaluated, keyActor);
}

type McpCallerCache = {
  claims: McpProcessClaims;
  callerFor: (input: McpHttpHandlerInput, request: StringRecord) => Promise<McpCallerSession | undefined>;
  tokenFor: (input: McpHttpHandlerInput, caller: McpCallerSession) => Promise<string | undefined>;
  forget: (caller: McpCallerSession) => void;
};

const CALLER_CACHE_TTL_MS = 10 * 60 * 1000;

function callerOf(answer: McpCallerSession | McpCallerRecheck | undefined): McpCallerSession | undefined {
  return answer?.sessionKey !== undefined ? answer : undefined;
}
const CALLER_CACHE_MAX_ENTRIES = 512;

/**
 * FR-MCP-026 AC-2: one lookup per client socket (its process does not change), and one session
 * token per terminal session (key + PTY session id), so a restarted terminal gets a fresh token
 * while a revoked one is not minted again for the same terminal (review H2).
 */
function createMcpCallerCache(claims: McpProcessClaims): McpCallerCache {
  const bySocket = new Map<string, { expiresAt: number; caller: Promise<McpCallerSession | undefined> }>();
  const tokenByTerminal = new Map<string, Promise<string | undefined>>();
  const terminalKey = (caller: McpCallerSession) => `${caller.sessionKey}|${caller.sessionId}`;
  return {
    claims,
    callerFor: async (input, request) => {
      const resolve = input.resolveCallerSession;
      const listenerPort = Number(request.localPort);
      const clientPort = Number(request.remotePort);
      if (!resolve || !Number.isInteger(listenerPort) || !Number.isInteger(clientPort)) return undefined;
      const remoteAddress = asString(request.remoteAddress) ?? '';
      const raw = () => resolve({ remoteAddress, listenerPort, clientPort }).catch(() => undefined);
      const lookup = () => raw().then(callerOf);
      // Review L2: without a socket identity a port could be reused by another process; no caching.
      const connectionId = asString(request.connectionId);
      if (!connectionId) return lookup();
      const socketKey = `${connectionId}|${remoteAddress}|${clientPort}`;
      const now = Date.now();
      let entry = bySocket.get(socketKey);
      if (!entry || entry.expiresAt <= now) {
        for (const [key, value] of bySocket) if (value.expiresAt <= now) bySocket.delete(key);
        while (bySocket.size >= CALLER_CACHE_MAX_ENTRIES) bySocket.delete(bySocket.keys().next().value as string);
        const found = raw();
        const fresh: { expiresAt: number; caller: Promise<McpCallerSession | undefined> } = { expiresAt: now + CALLER_CACHE_TTL_MS, caller: found.then(callerOf) };
        // @req FR-MCP-033 AC-4
        void found.then((answer) => {
          if (answer?.recheckAfterMs !== undefined) fresh.expiresAt = Math.min(fresh.expiresAt, Date.now() + answer.recheckAfterMs);
        });
        entry = fresh;
        bySocket.set(socketKey, entry);
      }
      return entry.caller;
    },
    tokenFor: (input, caller) => {
      const key = terminalKey(caller);
      let token = tokenByTerminal.get(key);
      if (!token) {
        token = Promise.resolve(callMaybeAsync(input.service.mintSessionActorToken, { sessionKey: caller.sessionKey }))
          .then((minted) => (asRecord(minted).ok === true ? asString(asRecord(minted).actorToken) : undefined))
          .catch(() => undefined);
        tokenByTerminal.set(key, token);
        void token.then((value) => { if (!value && tokenByTerminal.get(key) === token) tokenByTerminal.delete(key); });
      }
      return token;
    },
    forget: (caller) => {
      tokenByTerminal.delete(terminalKey(caller));
    },
  };
}

/** A connection opened without a Bearer (a terminal caller, FR-MCP-026) keeps sending none. */
function mcpSessionBearerMatches(credential: StringRecord, expectedToken: string): boolean {
  if (expectedToken === '') return !asString(credential.token);
  return mcpBearerMatches(credential, expectedToken);
}

function serviceInstructions(service: StringRecord): string {
  const read = service.getInstructions;
  return typeof read === 'function' ? String(read()) : MCP_SERVER_INSTRUCTIONS;
}

function serviceDecisionSkill(service: StringRecord): DecisionSkill {
  const read = service.getDecisionSkill;
  return typeof read === 'function' ? read() as DecisionSkill : decisionSkill();
}

function readModernProtocolVersion(body: StringRecord): string | undefined {
  const meta = asRecord(asRecord(body.params)._meta);
  return Object.prototype.hasOwnProperty.call(meta, META_PROTOCOL_VERSION)
    ? String(meta[META_PROTOCOL_VERSION] ?? '')
    : undefined;
}

// IR-MCP-006: one stateless 2026-07-28 request. No session is read, minted or echoed; the Bearer
// on this request is the only credential.
async function handleModernMcpRequest(
  input: McpHttpHandlerInput,
  request: StringRecord,
  body: StringRecord,
  headers: Record<string, string>,
  callers: McpCallerCache,
): Promise<StringRecord> {
  const id = readJsonRpcId(body);
  const method = asString(body.method) ?? '';
  const params = asRecord(body.params);
  if (body.id === undefined) {
    // No client-to-server notifications are defined for this revision; accept and ignore.
    return { status: 202, contentType: 'application/json; charset=utf-8', body: '' };
  }
  const requested = readModernProtocolVersion(body) ?? '';
  const headerProblem = validateModernHeaders(method, params, headers, requested);
  if (headerProblem) {
    return modernJsonRpcError(id, 400, MCP_HEADER_MISMATCH, headerProblem);
  }
  if (!MODERN_MCP_PROTOCOL_VERSIONS.includes(requested)) {
    return modernJsonRpcError(id, 400, MCP_UNSUPPORTED_PROTOCOL_VERSION, 'Unsupported protocol version', {
      supported: [...MCP_SUPPORTED_PROTOCOL_VERSIONS],
      requested,
    });
  }

  const requestedToolName = method === 'tools/call' ? asString(params.name) : undefined;
  const operation = requestedToolName ?? method;
  let credential = asRecord(request.credential);
  const transportRequest = { ...request, headers, body, requestedToolName, bootstrapOperation: operation };
  let transport = await evaluateMcpHttpTransport(input, { ...transportRequest, credential });
  if (credential.type === 'browser-jwt') {
    return jsonRpcTransportError(id, transport.ok === false ? transport : {
      ok: false,
      code: 'CREDENTIAL_BOUNDARY_VIOLATION',
      auditId: createAuditId(),
    });
  }
  let isClaimBootstrap = false;
  if (transport.ok === false && MODERN_CLAIM_BOOTSTRAP_OPERATIONS.has(operation)) {
    const claimCode = asString(credential.token);
    const claimValidation = claimCode
      ? asRecord(await callMaybeAsync(input.service.validateClaimCode, { claimCode }))
      : {};
    if (claimValidation.ok === true) {
      credential = { type: 'mcp-claim-bootstrap', claimCode };
      isClaimBootstrap = true;
      transport = await evaluateMcpHttpTransport(input, { ...transportRequest, credential, allowClaimBootstrap: true });
    }
  }
  if (!isClaimBootstrap) {
    // FR-MCP-026: stateless requests are matched to their terminal session one by one (cached per socket).
    const callerRequest = { ...transportRequest, credential };
    transport = (await claimedTransport(input, callerRequest, transport, callers))
      ?? (await callerTransport(input, callerRequest, transport, callers))
      ?? transport;
  }
  if (transport.ok === false) {
    return jsonRpcTransportError(id, transport);
  }

  if (method === 'server/discover') {
    return jsonRpcResult(id, modernResult({
      supportedVersions: [...MCP_SUPPORTED_PROTOCOL_VERSIONS],
      // @req IR-DEC-005 AC-1
      capabilities: { tools: {}, ...mcpSkillsCapabilities() },
      instructions: serviceInstructions(input.service),
      ttlMs: 60 * 60 * 1000,
      cacheScope: 'public',
    }));
  }
  if (method === 'tools/list') {
    const listed = asRecord(await callMaybeAsync(input.service.listTools, params));
    const tools = Array.isArray(listed.tools) ? listed.tools : [];
    return jsonRpcResult(id, modernResult({
      ...listed,
      tools: isClaimBootstrap ? tools.filter(tool => asString(asRecord(tool).name) === 'buildergate.session.claim') : tools,
      ttlMs: 5 * 60 * 1000,
      cacheScope: 'private',
    }));
  }
  if (method === 'tools/call') {
    const args = asRecord(params.arguments);
    if (isClaimBootstrap && (requestedToolName !== 'buildergate.session.claim' || asString(args.claimCode) !== asString(credential.claimCode))) {
      return jsonRpcResult(id, modernResult(toMcpToolResult({ ok: false, code: 'CLAIM_CODE_INVALID' })));
    }
    const result = asRecord(await callMaybeAsync(input.service.callTool, {
      name: requestedToolName,
      arguments: args,
      actor: transport.actor ?? request.credential,
      requestId: String(id),
      sourceIp: request.remoteAddress,
      origin: request.origin,
    }));
    // @req FR-MCP-025 AC-5 AC-7
    // Without an agent process to keep the claim for, the client sends the returned token as its Bearer.
    const actorToken = requestedToolName === 'buildergate.session.claim' && result.ok === true ? asString(result.actorToken) : undefined;
    if (actorToken && holdsFixedKey(asRecord(transport.actor)) && await callers.claims.keep(claimRequestOf(request), actorToken)) {
      const { actorToken: _kept, ...bound } = result;
      return jsonRpcResult(id, modernResult(toMcpToolResult(bound)));
    }
    return jsonRpcResult(id, modernResult(toMcpToolResult(result)));
  }
  // @req IR-DEC-005 AC-3 AC-4 AC-5 AC-6
  // A claim bootstrap connection never gets here: the skills methods are not in MODERN_CLAIM_BOOTSTRAP_OPERATIONS.
  const skills = answerMcpSkillsRequest(serviceDecisionSkill(input.service), method, params);
  if (skills) {
    return skills.ok ? jsonRpcResult(id, modernResult(skills.result)) : modernJsonRpcError(id, 400, skills.code, skills.message);
  }
  return modernJsonRpcError(id, 404, -32601, 'Method not found');
}

function validateModernHeaders(
  method: string,
  params: StringRecord,
  headers: Record<string, string>,
  requested: string,
): string | null {
  const version = headers['mcp-protocol-version'];
  if (!version) return 'Missing MCP-Protocol-Version header';
  if (version !== requested) {
    return `Header mismatch: MCP-Protocol-Version header value '${version}' does not match body value '${requested}'`;
  }
  const headerMethod = headers['mcp-method'];
  if (!headerMethod) return 'Missing Mcp-Method header';
  if (headerMethod !== method) {
    return `Header mismatch: Mcp-Method header value '${headerMethod}' does not match body value '${method}'`;
  }
  if (MODERN_NAMED_METHODS.has(method)) {
    const expected = asString(params.name) ?? asString(params.uri) ?? '';
    const rawName = headers['mcp-name'];
    if (!rawName) return 'Missing Mcp-Name header';
    const name = decodeMcpHeaderValue(rawName);
    if (name === null) return 'Malformed Mcp-Name header';
    if (name !== expected) {
      return `Header mismatch: Mcp-Name header value '${rawName}' does not match body value '${expected}'`;
    }
  }
  return null;
}

// The 2026-07-28 Base64 sentinel: =?base64?<value>?=
function decodeMcpHeaderValue(value: string): string | null {
  const match = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/u.exec(value);
  if (!match) return value.startsWith('=?base64?') ? null : value;
  return Buffer.from(match[1], 'base64').toString('utf8');
}

function modernResult(result: StringRecord): StringRecord {
  return {
    ...result,
    resultType: 'complete',
    _meta: { ...asRecord(result._meta), [META_SERVER_INFO]: MCP_SERVER_INFO },
  };
}

function modernJsonRpcError(id: unknown, status: number, code: number, message: string, data?: StringRecord): StringRecord {
  return {
    status,
    contentType: 'application/json; charset=utf-8',
    body: { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } },
  };
}

// IR-MCP-006 AC-6: MCP clients read `content`; the raw fields stay for existing callers.
function toMcpToolResult(result: StringRecord): StringRecord {
  const text = JSON.stringify(result);
  return {
    ...result,
    content: [{ type: 'text', text }],
    structuredContent: JSON.parse(text) as StringRecord,
    isError: isMcpToolFailure(result),
  };
}

// @req IR-MCP-001
async function evaluateMcpHttpTransport(
  input: McpHttpHandlerInput,
  request: StringRecord,
): Promise<StringRecord> {
  return input.listenerController
    ? asRecord(await callMaybeAsync(input.listenerController.evaluateRequest, request))
    : { ok: true, actor: asRecord(request.credential) };
}

function pruneExpiredMcpHttpSessions(
  sessions: Map<string, McpHttpTransportSession>,
  now: number,
  sessionTtlMs: number,
): void {
  const ttl = Math.max(1, sessionTtlMs);
  for (const [sessionId, session] of sessions) {
    if (now - session.lastSeenAt > ttl) {
      sessions.delete(sessionId);
    }
  }
}

function enforceMcpHttpSessionLimit(
  sessions: Map<string, McpHttpTransportSession>,
  maxSessions: number,
): void {
  while (sessions.size >= maxSessions) {
    let oldestSessionId: string | undefined;
    let oldestLastSeenAt = Number.POSITIVE_INFINITY;
    for (const [sessionId, session] of sessions) {
      if (session.lastSeenAt < oldestLastSeenAt) {
        oldestSessionId = sessionId;
        oldestLastSeenAt = session.lastSeenAt;
      }
    }
    if (!oldestSessionId) break;
    sessions.delete(oldestSessionId);
  }
}

function mcpBearerMatches(credential: StringRecord, expectedToken: string): boolean {
  const presentedToken = asString(credential.token);
  if (!presentedToken) {
    return false;
  }
  const presented = Buffer.from(presentedToken, 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return presented.length === expected.length && crypto.timingSafeEqual(presented, expected);
}

// @req IR-MCP-001
function jsonRpcTransportError(id: unknown, transport: StringRecord, sessionId?: string): StringRecord {
  return {
    status: 403,
    contentType: 'application/json; charset=utf-8',
    headers: mcpSessionHeaders(sessionId),
    body: {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: String(transport.code),
        data: sanitizeRecord({ code: transport.code, auditId: transport.auditId }),
      },
    },
  };
}

// @req IR-MCP-001
function jsonRpcError(id: unknown, code: string, status: number): StringRecord {
  return {
    status,
    contentType: 'application/json; charset=utf-8',
    body: {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: code, data: { code } },
    },
  };
}

// @req IR-MCP-001
function mcpSessionHeaders(sessionId?: string): StringRecord {
  return sessionId ? { [MCP_SESSION_HEADER]: sessionId } : {};
}

// @req IR-MCP-001
function jsonRpcResult(id: unknown, result: unknown, headers: StringRecord = {}): StringRecord {
  return {
    status: 200,
    contentType: 'application/json; charset=utf-8',
    headers,
    body: {
      jsonrpc: '2.0',
      id,
      result,
    },
  };
}

// @req IR-MCP-001
function readRequestBody(request: StringRecord): StringRecord {
  const body = request.body;
  if (Buffer.isBuffer(body)) {
    return JSON.parse(body.toString('utf-8')) as StringRecord;
  }
  if (typeof body === 'string') {
    return JSON.parse(body) as StringRecord;
  }
  return asRecord(body);
}

// @req IR-MCP-001
function readRequestBodySafe(request: StringRecord): { ok: true; body: StringRecord } | { ok: false; body: StringRecord } {
  try {
    return { ok: true, body: readRequestBody(request) };
  } catch {
    return { ok: false, body: {} };
  }
}

// @req IR-MCP-001
function readJsonRpcId(body: StringRecord): unknown {
  return body.id ?? null;
}

// @req IR-MCP-001
async function resolveSessions(
  deps: McpToolServiceDeps,
  actorSessionKey?: string,
  includeSelf = true,
): Promise<StringRecord[] | StringRecord> {
  const raw = deps.listSessions
    ? await deps.listSessions(actorSessionKey, includeSelf)
    : Array.isArray(deps.sessions) ? deps.sessions : await callMaybeAsync(deps.sessions);
  const rawRecord = asRecord(raw);
  if (!Array.isArray(raw) && isMcpToolFailure(rawRecord)) {
    return rawRecord;
  }
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map(asRecord);
}

function isMcpToolFailure(result: StringRecord): boolean {
  return result.ok === false || result.allowed === false;
}

// @req IR-MCP-001
function withScope(actor: StringRecord, scope: string): StringRecord {
  const scopes = Array.isArray(actor.scopes) ? actor.scopes.map(String) : [];
  return { ...actor, scopes: [...new Set([...scopes, scope])] };
}

function requireScope(actor: StringRecord, scope: string): StringRecord | null {
  const scopes = Array.isArray(actor.scopes) ? actor.scopes.map(String) : [];
  return scopes.includes(scope) ? null : { ok: false, code: 'INVALID_SCOPE' };
}

// @req OBS-MCP-001
function withAudit(
  deps: McpToolServiceDeps,
  state: McpToolServiceState,
  action: string,
  actor: StringRecord,
  context: StringRecord,
  auditExtras: StringRecord,
  result: StringRecord,
): StringRecord {
  emitToolAudit(deps, state, {
    action,
    actor,
    context,
    result: isMcpToolFailure(result) ? 'denied' : 'ok',
    reason: isMcpToolFailure(result) ? result.code : undefined,
    ...auditExtras,
  });
  return result;
}

// @req OBS-MCP-001
function emitToolAudit(deps: McpToolServiceDeps, state: McpToolServiceState, event: StringRecord): string {
  const actor = asRecord(event.actor);
  const auditId = asString(event.auditId) ?? createAuditId();
  const targetSessionKey = asString(event.targetSessionKey);
  const targetBinding = event.targetBinding ?? (targetSessionKey ? { sessionKey: targetSessionKey } : undefined);
  const auditEvent = sanitizeRecord({
    auditId,
    action: event.action,
    actorType: asString(actor.type) ?? 'mcp',
    actorSessionKey: asString(actor.sessionKey),
    sourceIp: asString(asRecord(event.context).sourceIp),
    requestId: asString(asRecord(event.context).requestId),
    scopes: Array.isArray(actor.scopes) ? actor.scopes.map(String) : [],
    targetBinding,
    result: event.result,
    reason: event.reason,
    code: event.code,
    promptHash: event.promptHash,
    timestamp: new Date().toISOString(),
  });
  pushBounded(state.auditEvents, auditEvent, MCP_HISTORY_LIMIT);
  deps.audit?.(auditEvent);
  return auditId;
}

// @req SEC-MCP-001
// @req OBS-MCP-001
function emitListenerAudit(deps: ListenerControllerDeps, request: StringRecord, event: StringRecord): void {
  const credential = asRecord(request.credential);
  deps.audit?.(sanitizeRecord({
    auditId: event.auditId,
    action: event.action ?? 'mcp.request.denied',
    actorType: asString(credential.type) ?? 'unknown',
    actorSessionKey: asString(credential.sessionKey),
    sourceIp: asString(request.remoteAddress),
    effectiveClientIp: asString(request.remoteAddress),
    reason: event.code,
    code: event.code,
    result: event.result,
    outcome: event.result,
    timestamp: new Date().toISOString(),
  }));
}

// @req OBS-MCP-001
function sanitizeSession(session: StringRecord): StringRecord {
  return sanitizeRecord({
    alias: asString(session.alias) ?? asString(session.name) ?? asString(session.sessionKey) ?? 'session',
    agentKind: asString(session.agentKind) ?? 'terminal',
    agentStatus: asString(session.agentStatus) ?? 'unknown',
    bindingLifecycle: asString(session.bindingLifecycle) ?? 'live',
    mcpConnected: session.mcpConnected === true,
    leader: session.leader === true,
    leaderSessionKey: session.leaderSessionKey ?? null,
    workspaceId: session.workspaceId,
    tabId: session.tabId ?? session.id,
    sessionId: session.sessionId ?? session.currentSessionId,
    currentSessionId: session.currentSessionId ?? session.sessionId,
    sessionKey: session.sessionKey,
    lastSeenAt: session.lastSeenAt ?? session.updatedAt ?? new Date().toISOString(),
  });
}

/** FR-MCP-022 AC-9: a search match keeps how well it matched, so servers can be ranked together. */
function sanitizeSearchMatch(session: StringRecord): StringRecord {
  return sanitizeRecord({
    ...sanitizeSession(session),
    score: typeof session.score === 'number' ? session.score : undefined,
    matchType: asString(session.matchType),
    matchSource: asString(session.matchSource),
  });
}

// @req OBS-MCP-001
function sanitizeActor(actor: StringRecord): StringRecord {
  return sanitizeRecord({
    type: actor.type ?? 'mcp',
    // FR-MCP-019: the link a request arrived over (peer actors only).
    ...(typeof actor.peer === 'string' ? { peer: actor.peer } : {}),
    sessionKey: actor.sessionKey,
    leaderSessionKey: actor.leaderSessionKey,
    scopes: Array.isArray(actor.scopes) ? actor.scopes.map(String) : [],
    // FR-MCP-026: the MCP key was verified on this request as well (session actor in a terminal).
    ...(actor.viaFixedKey === true ? { viaFixedKey: true } : {}),
  });
}

// @req OBS-MCP-001
function sanitizeRecord(value: unknown): StringRecord {
  return asRecord(sanitizeValue(value));
}

// @req OBS-MCP-001
function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeValue);
  }
  if (typeof value === 'string') {
    return redactSecretLikeText(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const output: StringRecord = {};
  for (const [key, item] of Object.entries(value as StringRecord)) {
    if (SECRET_FIELD_NAMES.has(key.toLowerCase())) {
      continue;
    }
    output[key] = sanitizeValue(item);
  }
  return output;
}

// @req OBS-MCP-001
function redactSecretLikeText(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(token|secret|key|webhook_key)=([^\s&]+)/gi, '$1=[REDACTED]');
}

// @req SEC-MCP-001
function normalizeTransportConfig(input: unknown): {
  enabled: boolean;
  bindMode: string;
  externalWhitelist: string[];
  transportSecurity: string;
  trustedProxies: string[];
  allowedOrigins: string[];
} {
  const defaults = createDefaultMcpSecurityConfig();
  const config = asRecord(input);
  return {
    enabled: config.enabled !== false,
    bindMode: asString(config.bindMode) ?? asString(defaults.bindMode) ?? 'loopback',
    externalWhitelist: stringArray(config.externalWhitelist),
    transportSecurity: asString(config.transportSecurity) ?? asString(defaults.transportSecurity) ?? 'none',
    trustedProxies: stringArray(config.trustedProxies),
    allowedOrigins: stringArray(config.allowedOrigins),
  };
}

// @req SEC-MCP-001
function listenerConfigFromActive(active: StringRecord): StringRecord {
  return {
    enabled: active.enabled !== false,
    bindMode: active.bindMode ?? 'loopback',
    bindHost: active.bindHost ?? '127.0.0.1',
    externalWhitelist: active.externalWhitelist ?? [],
    transportSecurity: active.transportSecurity ?? 'none',
    trustedProxies: active.trustedProxies ?? [],
    allowedOrigins: active.allowedOrigins ?? [],
  };
}

// @req SEC-MCP-001
function evaluateTransportBoundary(
  config: ReturnType<typeof normalizeTransportConfig>,
  remoteAddress: string,
  headers: Record<string, string>,
): string | null {
  if (config.enabled === false) {
    return 'MCP_TRANSPORT_DENIED';
  }

  if (config.bindMode === 'whitelist') {
    if (config.externalWhitelist.length === 0) {
      return 'MCP_WHITELIST_EMPTY';
    }
    const client = resolveWhitelistedClientAddress(config, remoteAddress, headers);
    if (!client.ok) {
      return client.code;
    }
    return matchesWhitelist(client.clientAddress, config.externalWhitelist) ? null : 'MCP_WHITELIST_DENIED';
  }

  return isLoopbackAddress(remoteAddress) ? null : 'MCP_LOOPBACK_ONLY';
}

// @req SEC-MCP-001
function deniedTransport(code: string): StringRecord {
  return {
    ok: false,
    code,
    auditId: createAuditId(),
  };
}

// @req SEC-MCP-001
function normalizeListenerStatus(input: StringRecord): StringRecord {
  return {
    enabled: input.enabled !== false,
    bindMode: input.bindMode ?? 'loopback',
    bindHost: input.bindHost ?? '127.0.0.1',
    port: Number(input.port ?? 3333),
    listenerStatus: input.listenerStatus ?? 'listening',
    activeConnectionCount: Number(input.activeConnectionCount ?? 0),
    lastRebindResult: input.lastRebindResult ?? null,
    lastError: input.lastError ?? null,
    rejectedRequestCounters: input.rejectedRequestCounters ?? {},
    externalWhitelist: input.externalWhitelist ?? [],
    trustedProxies: input.trustedProxies ?? [],
    transportSecurity: input.transportSecurity ?? 'none',
    allowedOrigins: input.allowedOrigins ?? [],
    generation: input.generation,
    appServerGeneration: input.appServerGeneration,
  };
}

// @req OBS-MCP-001
function listenerRuntimeStatus(handle: unknown): StringRecord {
  const record = asRecord(handle);
  const output: StringRecord = {};
  for (const key of ['bindHost', 'port', 'listenerStatus', 'activeConnectionCount']) {
    if (record[key] !== undefined) {
      output[key] = record[key];
    }
  }
  return output;
}

// @req IR-MCP-001
function toolDescription(name: string): string {
  const descriptions: Record<string, string> = {
    'buildergate.session.whoami': 'Return the current MCP session binding' + MCP_BOARD_REMARKS.whoami + '. Needs a session-bound connection (BUILDERGATE_MCP_TOKEN); the fixed access key gets UNBOUND_ACTOR.',
    'buildergate.session.claim': 'Bind this MCP connection to a BuilderGate session with the one-time code and session key from MCP settings (Sessions tab). Works over the MCP key; afterwards whoami, room and session tools act as that session. If the answer holds an actorToken, the connection could not be bound: send that token as the Bearer instead, and keep it out of files and chat.',
    [MCP_SYSTEM_STATS_TOOL]: 'CPU (model, cores, usage now and over the last minute, load average), memory, volume space, '
      + 'disk read/write speed and busy share, and how many sessions and agents run -- for this server and every connected '
      + 'linked server, one item each in servers. Use it to pick the least loaded server before starting work there.',
    [MCP_USAGE_TOOL]: 'Claude and Codex usage per account (label with the full email, plan, 5-hour and weekly used/remaining percent, '
      + 'level, reset time and seconds left), read again on call -- for this server and every connected linked server, one item each '
      + 'in servers. Use it to send work to an account with quota left.',
    'buildergate.session.list': 'List live sessions of this server and of every connected linked server. Each item names its server, '
      + 'and its target ("<server>/<sessionKey>") goes into buildergate.message.send as is.',
    'buildergate.session.search': 'Find a session on this server and every connected linked server in one call. Pass the words of '
      + 'its name (any order; drop particles like 에게). Matches the session name, terminal title, workspace name and folder. '
      + 'When allowed is true, send to matches[0].target with buildergate.message.send; when AMBIGUOUS_TARGET, pick from candidates '
      + 'or ask the user. limit: default 10, at most 20.',
    // FR-MCP-011 AC-7
    'buildergate.message.send': 'Send a message to another agent\'s session, pasted or submitted. The server always puts your session '
      + '([from: <alias> · sessionKey <key> · sessionId <id>]) in front so the receiver knows where to reply; if your connection is not '
      + 'tied to a session (a fixed access key), pass fromSessionKey or fromSessionId or the message is refused. '
      + 'to: "lead" or to: "coordinator" sends to the session in that role. '
      // FR-SBOARD-012 AC-2
      + MCP_BOARD_REMARKS.messageSend
      + 'For a shell command or keys (arrows, esc, tab, ctrl+c, ...) use buildergate.terminal.input. '
      + MESSAGE_REPLY_WAIT,
    // FR-MCP-023 AC-6
    [MCP_TERMINAL_INPUT_TOOL]: 'Control a session: type one shell command line and press Enter (command), or press keys only '
      + '(keys: arrows, esc, tab, shift+tab, enter, ctrl+c, ...). Nothing else is added. To write to another agent use buildergate.message.send.',
    'buildergate.session.set_alias': 'Set a user alias for a session.',
    'buildergate.session.open_agent': 'Launch a follower agent session from an agent profile. It answers at once; kickoffPending means that the first prompt is typed when the agent takes it, and messages wait behind it.'
      + MCP_BOARD_REMARKS.openAgent,
    'buildergate.session.close': 'Close another session. Requires confirmation fields.',
    'buildergate.session.close_self': 'Close this follower session.',
    'buildergate.session.rename_self': 'Rename your own session (the one this connection is bound to); 1-32 characters. '
      + 'The name shows in the BuilderGate tab and in session lists, and the terminal title no longer overrides it.',
    'buildergate.message.reply_to_leader': 'Send a paste or submit request from a follower to its leader session'
      + MCP_BOARD_REMARKS.replyToLeader + '.',
    'buildergate.session.update_status': 'Update MCP-visible agent status.',
    ...MCP_MANAGEMENT_TOOL_DESCRIPTIONS,
    ...MCP_LOOP_TOOL_DESCRIPTIONS,
    ...MCP_TODO_TOOL_DESCRIPTIONS,
    ...MCP_DECISION_TOOL_DESCRIPTIONS,
    ...MCP_ROOM_TOOL_DESCRIPTIONS,
    ...MCP_MEMORY_TOOL_DESCRIPTIONS,
    ...MCP_BOARD_TOOL_DESCRIPTIONS,
    ...MCP_PEER_TOOL_DESCRIPTIONS,
    [MCP_TELEGRAM_SEND_TOOL]: MCP_TELEGRAM_SEND_DESCRIPTION,
    [MCP_FILE_UPLOAD_TOOL]: MCP_FILE_UPLOAD_TOOL_DESCRIPTION,
  };
  return descriptions[name] ?? name;
}

// @req IR-MCP-001
function sessionMatchesQuery(session: StringRecord, query: string): boolean {
  return [
    session.alias,
    session.sessionKey,
    session.sessionId,
    session.tabId,
    session.workspaceId,
    session.agentKind,
  ].some((value) => normalizeSearch(value).includes(query));
}

// @req IR-MCP-001
function normalizeSearch(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

// @req SEC-MCP-001
function isLoopbackAddress(address: string): boolean {
  const normalized = normalizeIp(address);
  return normalized === '::1' || (net.isIP(normalized) === 4 && normalized.split('.')[0] === '127');
}

// @req SEC-MCP-001
function normalizeIp(address: string): string {
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

// @req SEC-MCP-001
function normalizeHeaders(input: StringRecord): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') {
      headers[key.toLowerCase()] = value;
    } else if (Array.isArray(value) && typeof value[0] === 'string') {
      headers[key.toLowerCase()] = value[0];
    }
  }
  return headers;
}

// @req OBS-MCP-001
function hashText(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf-8').digest('hex');
}

// @req OBS-MCP-001
function createAuditId(): string {
  return `audit_${crypto.randomUUID()}`;
}

// @req OBS-MCP-001
function now(deps: McpToolServiceDeps): string {
  return deps.now?.() ?? new Date().toISOString();
}

// @req IR-MCP-001
async function callMaybeAsync(fnOrValue: unknown, arg?: unknown): Promise<unknown> {
  if (typeof fnOrValue !== 'function') {
    return fnOrValue;
  }
  return await (fnOrValue as (value?: unknown) => unknown)(arg);
}

// @req IR-MCP-001
function resolveMaybeFunction(value: unknown): unknown {
  return typeof value === 'function' ? (value as () => unknown)() : value;
}

// @req IR-MCP-001
function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

// @req IR-MCP-001
function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// @req IR-MCP-001
function asRecord(value: unknown): StringRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as StringRecord : {};
}
