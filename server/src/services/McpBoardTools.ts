// FR-SBOARD-007, FR-SBOARD-009..FR-SBOARD-012, SEC-SBOARD-001: the session board for session agents. Bound to the calling
// session and local only: never routed to or from a linked server.
import { isPeerRelay } from './McpPeerTools.js';
import type { AgentDesk, AssignRefusal, BoardQuery, MissionFields, ProgressResult } from './sessionBoard/agentDesk.js';
import { SESSION_BOARD_DISABLED, SESSION_BOARD_UNAVAILABLE, type NoBoard } from './sessionBoard/sessionBoardFeature.js';
import { FIELD_LIMITS, isProgressState, PROGRESS_STATES } from './sessionBoard/sessionMetaStore.js';
import { codePoints, type ReportStatus } from './sessionBoard/sessionReportsStore.js';

type Rec = Record<string, unknown>;

export const MCP_SET_PROGRESS_TOOL = 'buildergate.session.set_progress';
export const MCP_BOARD_TOOL_NAMES = [
  MCP_SET_PROGRESS_TOOL,
  'buildergate.session.assign',
  'buildergate.session.board',
  'buildergate.session.inbox',
] as const;
export type McpBoardToolName = typeof MCP_BOARD_TOOL_NAMES[number];

const STATUSES = ['unread', 'unhandled', 'all'];
const SCOPES = ['supervised', 'workspace', 'all'];
const MISSION_LIMITS = { project: FIELD_LIMITS.project, duty: FIELD_LIMITS.duty, goal: FIELD_LIMITS.goal };
const DETAIL_LIMIT = 20_000;
const HANDLED_NOTE_LIMIT = 200;
const MARK_LIMIT = 50;

/** @req FR-SBOARD-009 AC-1: what buildergate.session.open_agent and buildergate.terminal.create take. */
export const MCP_MISSION_PROPERTIES: Rec = {
  project: { type: 'string', minLength: 1, maxLength: MISSION_LIMITS.project, description: 'The project the new session works on.' },
  duty: { type: 'string', minLength: 1, maxLength: MISSION_LIMITS.duty, description: 'Its part in a few words, for example "backend" or "review".' },
  goal: { type: 'string', minLength: 1, maxLength: MISSION_LIMITS.goal, description: 'What it has to reach.' },
};

const textOrNull = (maxLength: number, description: string): Rec => ({ type: ['string', 'null'], maxLength, description: `${description} null clears it.` });

export const MCP_BOARD_TOOL_SCHEMAS: Record<McpBoardToolName, Rec> = {
  'buildergate.session.set_progress': {
    type: 'object',
    properties: {
      state: { type: 'string', enum: PROGRESS_STATES, description: 'blocked: you cannot go on without help; review: ready to be looked at.' },
      summary: { type: 'string', minLength: 1, maxLength: FIELD_LIMITS.progress, description: 'One sentence; the reason when blocked.' },
      detail: { type: 'string', maxLength: DETAIL_LIMIT, description: 'More, kept in your supervisor\'s inbox.' },
    },
    required: ['state', 'summary'],
    additionalProperties: false,
  },
  'buildergate.session.assign': {
    type: 'object',
    properties: {
      sessionKey: { type: 'string', description: 'The session to change; leave it out for your own.' },
      project: textOrNull(MISSION_LIMITS.project, 'The project it works on.'),
      duty: textOrNull(MISSION_LIMITS.duty, 'Its part in a few words.'),
      goal: textOrNull(MISSION_LIMITS.goal, 'What it has to reach.'),
      note: textOrNull(FIELD_LIMITS.agentNote, 'A short note agents may read.'),
    },
    additionalProperties: false,
  },
  'buildergate.session.board': {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: SCOPES, description: 'supervised (default): the sessions you supervise; workspace: for its coordinator and the lead; all: for the lead.' },
      workspace: { type: 'string', description: 'With scope workspace: a workspace id or name (default your own).' },
      includeClosed: { type: 'boolean', description: 'Closed sessions too (default false).' },
      needsHandOnly: { type: 'boolean', description: 'Only sessions that wait for somebody (default false).' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'At most this many (default 50).' },
    },
    additionalProperties: false,
  },
  'buildergate.session.inbox': {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'read', 'mark'] },
      status: { type: 'string', enum: STATUSES, description: 'list: which reports (default unhandled).' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list: at most this many, oldest first (default 20).' },
      id: { type: 'string', description: 'read: the report id, for example "R-12".' },
      ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MARK_LIMIT, description: 'mark: the report ids.' },
      as: { type: 'string', enum: ['read', 'handled'], description: 'mark: what they become.' },
      note: { type: 'string', maxLength: HANDLED_NOTE_LIMIT, description: 'mark as handled: what you did.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

// @req FR-SBOARD-012 AC-2
export const MCP_BOARD_TOOL_DESCRIPTIONS: Record<McpBoardToolName, string> = {
  'buildergate.session.set_progress': 'Tell your supervisor how your work stands: call it when your phase changes, and with state blocked and the reason when you are stuck. '
    + 'It reaches the supervisor by itself, so do not send the same as a message.',
  'buildergate.session.assign': 'Set the project, duty, goal or note of a session. Setting the duty or goal of another session makes you its supervisor, who gets its progress reports. '
    + 'For another session you must be the lead, a coordinator of its workspace or its supervisor; for your own only project and note.',
  'buildergate.session.board': 'Show the sessions you supervise with mission, progress and needsHand (why one waits for somebody). '
    + 'limit gives the notice and the reset time of one stopped at its usage limit. Look here instead of reading their terminals.',
  'buildergate.session.inbox': 'The reports and messages kept for you and for the role you hold: list them, read one whole by its id, and mark them read or handled. '
    + 'Mark a report handled when you are done with it.',
};

// @req FR-SBOARD-012 AC-1
export const MCP_BOARD_INSTRUCTIONS = 'Give a session you open its project, duty and goal, in the call that opens it or with buildergate.session.assign. '
  + 'Call buildergate.session.set_progress when your phase changes, and with state blocked and the reason when you are stuck. '
  + 'A long message to a lead, coordinator or supervisor waits in its inbox and only one line of it is typed: read it with buildergate.session.inbox. '
  + 'After your context was compacted, buildergate.session.whoami gives your mission back and buildergate.session.inbox your reports.';

// @req FR-SBOARD-012 AC-2
/** What the descriptions of other tools say of the board, said only while there is one. */
export const MCP_BOARD_REMARKS = {
  whoami: ' and, in board, your mission (project, duty, goal), supervisor, progress and unread reports',
  messageSend: 'A message to a lead, coordinator, supervisor or leader is kept in its inbox (buildergate.session.inbox); a long one is typed as one line that points there. ',
  openAgent: ' Give it a project, duty and goal: they are stored with you as its supervisor and typed to the agent when it is ready.',
  replyToLeader: `, which keeps it in its inbox (buildergate.session.inbox). Report progress with ${MCP_SET_PROGRESS_TOOL} instead`,
  terminalCreate: ' project, duty and goal are stored on the session board with you as its supervisor, not typed.',
} as const;

/** The board of now, read at each use: the user can switch it off and on while the server runs. */
export type McpSessionBoard = () => AgentDesk | NoBoard;

export function openDesk(board: McpSessionBoard | undefined): AgentDesk | undefined {
  const desk = board?.();
  return typeof desk === 'object' ? desk : undefined;
}

export const isBoardDisabled = (board: McpSessionBoard | undefined): boolean => board?.() === SESSION_BOARD_DISABLED;

// @req FR-SBOARD-024 AC-4
/** A description, or the server instructions, as they read without the board. */
export function withoutBoardText(text: string): string {
  return [` ${MCP_BOARD_INSTRUCTIONS}`, ...Object.values(MCP_BOARD_REMARKS)].reduce((left, remark) => left.replace(remark, ''), text);
}

// @req FR-SBOARD-024 AC-4
export function withoutMission(schema: Rec): Rec {
  const properties = Object.entries((schema.properties ?? {}) as Rec).filter(([name, value]) => MCP_MISSION_PROPERTIES[name] !== value);
  return { ...schema, properties: Object.fromEntries(properties) };
}

export const isMcpBoardTool = (name: string): name is McpBoardToolName => (MCP_BOARD_TOOL_NAMES as readonly string[]).includes(name);

// @req SEC-SBOARD-001 AC-2
function requiredScope(name: McpBoardToolName, args: Rec): string {
  const reads = name === 'buildergate.session.board' || (name === 'buildergate.session.inbox' && args.action !== 'mark');
  return reads ? 'mcp:board.read' : 'mcp:board.write';
}

const sessionOf = (actor: Rec): string => (typeof actor.sessionKey === 'string' && !isPeerRelay(actor) ? actor.sessionKey : '');
const invalid = (fieldErrors: Record<string, string>): Rec => ({ ok: false, code: 'VALIDATION_ERROR', fieldErrors });
const NO_BOARD: Record<NoBoard, string> = {
  SESSION_BOARD_UNAVAILABLE: 'The session board is off on this server: sessions.db could not be opened.',
  SESSION_BOARD_DISABLED: 'The session board is switched off on this server (Settings).',
};

const isLabel = (value: unknown, limit: number): value is string => typeof value === 'string' && value.trim() !== '' && codePoints(value.trim()) <= limit;
const isText = (value: unknown, limit: number): value is string => typeof value === 'string' && codePoints(value) <= limit;
const isCount = (value: unknown, limit: number): value is number => Number.isInteger(value) && Number(value) >= 1 && Number(value) <= limit;
const reportId = (value: unknown): number | undefined => (typeof value === 'string' && /^R-\d{1,15}$/.test(value) ? Number(value.slice(2)) : undefined);

/** The first argument that is given but not offered. */
const notOffered = (args: Rec, offered: readonly string[]): string | undefined => Object.keys(args).find((name) => args[name] !== undefined && !offered.includes(name));

// @req SEC-SBOARD-001 AC-1 AC-2 AC-3 AC-5
// @req FR-SBOARD-024 AC-4
export async function callMcpBoardTool(sessionBoard: McpSessionBoard | undefined, name: McpBoardToolName, actor: Rec, args: Rec, tag: string | undefined): Promise<Rec> {
  const scopes = Array.isArray(actor.scopes) ? actor.scopes.map(String) : [];
  if (isPeerRelay(actor) || !scopes.includes(requiredScope(name, args))) return { ok: false, code: 'INVALID_SCOPE' };
  const board = sessionBoard?.() ?? SESSION_BOARD_UNAVAILABLE;
  if (board === SESSION_BOARD_DISABLED) return { ok: false, code: board, message: NO_BOARD[board] };
  const caller = sessionOf(actor);
  if (!caller) {
    return {
      ok: false,
      code: 'UNBOUND_ACTOR',
      message: 'The session board tools act as your session. Connect with the session token in BUILDERGATE_MCP_TOKEN, '
        + 'or call buildergate.session.claim once with the one-time code from MCP settings.',
    };
  }
  if (typeof board === 'string') return { ok: false, code: board, message: NO_BOARD[board] };
  try {
    switch (name) {
      case 'buildergate.session.set_progress': return await setProgress(board, caller, args, tag);
      case 'buildergate.session.assign': return assign(board, caller, args);
      case 'buildergate.session.board': return boardOf(board, caller, args);
      case 'buildergate.session.inbox': return inbox(board, caller, args);
    }
  } catch (error) {
    return { ok: false, code: 'MCP_CONTROL_ERROR', message: error instanceof Error ? error.message : String(error) };
  }
}

const REFUSALS: Partial<Record<AssignRefusal, string>> = {
  FIELD_SET_BY_USER: 'The user set this field; only the user changes it.',
  FIELD_SET_BY_SUPERVISOR: 'A supervisor set this field; ask that session to change it.',
  FIELD_NOT_SELF_WRITABLE: 'A session does not set this field for itself; its supervisor or the user does.',
  TARGET_OUTSIDE_WORKSPACE: 'You coordinate another workspace.',
  NOT_SUPERVISOR: 'Only the lead, a coordinator of that workspace or the supervisor of that session may do this.',
  TARGET_NOT_FOUND: 'No open session has this sessionKey.',
};

function refused({ code, field }: { code: AssignRefusal; field?: string }): Rec {
  if (code === 'INVALID_VALUE') return invalid({ [field ?? 'sessionKey']: 'wrong type or length' });
  return { ok: false, code, ...(field ? { field } : {}), message: REFUSALS[code] };
}

// @req FR-SBOARD-010 AC-1 AC-3 AC-4 AC-5 AC-6
async function setProgress(board: AgentDesk, caller: string, args: Rec, tag: string | undefined): Promise<Rec> {
  const { state, summary, detail } = args;
  if (!isProgressState(state)) return invalid({ state: PROGRESS_STATES.join(', ') });
  if (!isLabel(summary, FIELD_LIMITS.progress)) return invalid({ summary: `1 to ${FIELD_LIMITS.progress} characters` });
  if (detail !== undefined && !isText(detail, DETAIL_LIMIT)) return invalid({ detail: `text of at most ${DETAIL_LIMIT} characters` });
  const result = await board.setProgress(caller, tag, { state, summary, detail });
  return result.ok ? { ...result, next: progressNext(caller, result) } : refused(result);
}

function progressNext(caller: string, { report, deliveredTo }: Extract<ProgressResult, { ok: true }>): string {
  if (deliveredTo === null) return 'Stored on the board. No session supervises you, so nobody was told.';
  if ('role' in deliveredTo) {
    return 'Stored in the inbox of the coordinators and typed into none, since several share your workspace. To have one supervisor, ask one of them '
      + `to call buildergate.session.assign with your sessionKey ${caller} and your goal.`;
  }
  return report.delivery === 'held'
    ? 'Stored; your supervisor is busy and is told as soon as it is free. Do not send it again.'
    : 'Your supervisor was told. Go on with your work.';
}

// @req FR-SBOARD-011 AC-2 AC-3
function assign(board: AgentDesk, caller: string, args: Rec): Rec {
  const { sessionKey = caller, ...fields } = args;
  if (typeof sessionKey !== 'string' || sessionKey === '') return invalid({ sessionKey: 'a sessionKey, or left out for your own session' });
  const unknown = notOffered(fields, ['project', 'duty', 'goal', 'note']);
  if (unknown) return invalid({ [unknown]: 'not accepted' });
  const { project, duty, goal, note } = fields;
  if ([project, duty, goal, note].every((value) => value === undefined)) {
    const error = 'give at least one of project, duty, goal and note';
    return invalid({ project: error, duty: error, goal: error, note: error });
  }
  const errors = labelErrors({ project, duty, goal }, true);
  if (note !== undefined && note !== null && !isText(note, FIELD_LIMITS.agentNote)) errors.note = `text of at most ${FIELD_LIMITS.agentNote} characters, or null`;
  if (Object.keys(errors).length > 0) return invalid(errors);
  const result = board.assign(caller, sessionKey, fields as MissionFields);
  return result.ok ? { ok: true, sessionKey } : refused(result);
}

function labelErrors(fields: Rec, nullable: boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(MISSION_LIMITS)
    .filter(([field, limit]) => fields[field] !== undefined && !(nullable && fields[field] === null) && !isLabel(fields[field], limit))
    .map(([field, limit]) => [field, `1 to ${limit} characters${nullable ? ', or null' : ''}`]));
}

// @req FR-SBOARD-011 AC-4 AC-5 AC-6
function boardOf(board: AgentDesk, caller: string, args: Rec): Rec {
  const { scope = 'supervised', workspace, includeClosed = false, needsHandOnly = false, limit = 50 } = args;
  if (typeof scope !== 'string' || !SCOPES.includes(scope)) return invalid({ scope: SCOPES.join(', ') });
  if (workspace !== undefined && (scope !== 'workspace' || typeof workspace !== 'string' || workspace === '')) return invalid({ workspace: 'a workspace id or name, with scope workspace only' });
  if (typeof includeClosed !== 'boolean') return invalid({ includeClosed: 'boolean' });
  if (typeof needsHandOnly !== 'boolean') return invalid({ needsHandOnly: 'boolean' });
  if (!isCount(limit, 200)) return invalid({ limit: '1 to 200' });
  const result = board.board(caller, { scope: scope as BoardQuery['scope'], workspace, includeClosed, needsHandOnly, limit });
  if (result.ok) return { ...result };
  return { ...result, message: result.code === 'TARGET_NOT_FOUND' ? 'No workspace has this id or name.' : 'scope all is for the lead, scope workspace for the lead and a coordinator of that workspace.' };
}

/** The arguments each action takes besides action. */
const INBOX_ARGUMENTS: Record<string, readonly string[]> = { list: ['status', 'limit'], read: ['id'], mark: ['ids', 'as', 'note'] };

// @req FR-SBOARD-007 AC-1 AC-2 AC-3 AC-5
function inbox(board: AgentDesk, caller: string, { action, ...args }: Rec): Rec {
  if (typeof action !== 'string' || !Object.hasOwn(INBOX_ARGUMENTS, action)) return invalid({ action: 'list, read or mark' });
  const unfit = notOffered(args, INBOX_ARGUMENTS[action]);
  if (unfit) return invalid({ [unfit]: `not accepted with action ${action}` });
  if (action === 'list') return listInbox(board, caller, args);
  if (action === 'mark') return markInbox(board, caller, args);
  const id = reportId(args.id);
  if (id === undefined) return invalid({ id: 'a report id, for example "R-12"' });
  const report = board.readReport(caller, id);
  return report ? { ok: true, report } : { ok: false, code: 'REPORT_NOT_FOUND', message: 'Your inbox holds no report with this id.' };
}

function listInbox(board: AgentDesk, caller: string, { status = 'unhandled', limit = 20 }: Rec): Rec {
  if (typeof status !== 'string' || !STATUSES.includes(status)) return invalid({ status: STATUSES.join(', ') });
  if (!isCount(limit, 100)) return invalid({ limit: '1 to 100' });
  return { ok: true, ...board.listReports(caller, status as ReportStatus, limit) };
}

function markInbox(board: AgentDesk, caller: string, args: Rec): Rec {
  const { as, note } = args;
  const ids = Array.isArray(args.ids) ? args.ids.map(reportId) : [];
  if (ids.length < 1 || ids.length > MARK_LIMIT || ids.includes(undefined)) return invalid({ ids: `1 to ${MARK_LIMIT} report ids, for example ["R-12"]` });
  if (as !== 'read' && as !== 'handled') return invalid({ as: 'read or handled' });
  if (note !== undefined && (as !== 'handled' || !isText(note, HANDLED_NOTE_LIMIT))) return invalid({ note: `text of at most ${HANDLED_NOTE_LIMIT} characters, with as handled only` });
  return { ok: true, results: board.markReports(caller, ids as number[], as, note ?? null) };
}

export type NewMission = { project?: string; duty?: string; goal?: string };

/** untaken: the board is switched off, so the mission that was given is not looked at. */
export type ReadMission = { mission: NewMission; untaken?: boolean };

// @req FR-SBOARD-009 AC-2
// @req FR-SBOARD-024 AC-4
/** The mission in the arguments of a call that opens a session, checked before anything is opened. */
export function readMission(sessionBoard: McpSessionBoard | undefined, { project, duty, goal }: Rec): ReadMission | { error: Rec } {
  if (isBoardDisabled(sessionBoard)) return { mission: {}, untaken: [project, duty, goal].some((value) => value !== undefined) };
  const errors = labelErrors({ project, duty, goal }, false);
  return Object.keys(errors).length > 0 ? { error: invalid(errors) } : { mission: { project, duty, goal } as NewMission };
}

// @req FR-SBOARD-009 AC-4
/** What is typed into a new agent; undefined without a mission. */
export function missionLine(mission: NewMission): string | undefined {
  const parts = Object.entries(mission).flatMap(([field, value]) => (value === undefined ? [] : [`${field}: ${value.trim().replace(/\s+/g, ' ')}`]));
  return parts.length === 0 ? undefined : `Mission from BuilderGate — ${parts.join('; ')}. Report with ${MCP_SET_PROGRESS_TOOL} when your phase changes.`;
}

// @req FR-SBOARD-009 AC-1 AC-3 AC-5 AC-6
/** Stores the mission of a session that was just opened; what the answer of that call gains. */
export function storeMission(sessionBoard: McpSessionBoard | undefined, actor: Rec, sessionKey: unknown, { mission, untaken = false }: ReadMission, typed: boolean): Rec {
  const board = sessionBoard?.() ?? SESSION_BOARD_UNAVAILABLE;
  const given = Object.values(mission).some((value) => value !== undefined);
  const code = untaken ? SESSION_BOARD_DISABLED : given ? missionRefusal(board, sessionOf(actor), sessionKey, mission) : undefined;
  if (code) return { metaRefused: { code }, next: `The session is open, but its mission was not stored. ${code === SESSION_BOARD_DISABLED ? 'Tell' : 'Give it one with buildergate.session.assign or tell'} it with buildergate.message.send.` };
  if (mission.goal === undefined) return typeof board === 'object' && typeof sessionKey === 'string' ? { next: `This session has no goal yet: set one with buildergate.session.assign and sessionKey ${sessionKey}.` } : {};
  return typed ? {} : { next: 'The goal is stored on the session board, not typed into the terminal. An agent you start there finds it with buildergate.session.whoami.' };
}

function missionRefusal(board: AgentDesk | NoBoard, caller: string, sessionKey: unknown, mission: NewMission): string | undefined {
  if (typeof board === 'string') return board;
  if (!caller) return 'UNBOUND_ACTOR';
  if (typeof sessionKey !== 'string') return 'TARGET_NOT_FOUND';
  try {
    const result = board.setUp(sessionKey, caller, mission);
    if (result.ok) return undefined;
    return result.code === 'INVALID_VALUE' ? 'VALIDATION_ERROR' : result.code;
  } catch (error) {
    console.warn('[SessionBoard] could not store a mission:', error);
    return 'MCP_CONTROL_ERROR';
  }
}
