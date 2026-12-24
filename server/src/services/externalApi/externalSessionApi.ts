import { createHash, randomUUID } from 'node:crypto';
import { searchMcpSessions } from '../McpSessionRegistryContract.js';
import { inputOutcomeOf } from '../McpGatewayDeliveryResult.js';
import { buildRoomPaste } from '../messenger/pasteFrame.js';
import { defuseSenderTag } from '../senderTag.js';
import { parseMcpKeys } from '../terminalKeys.js';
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
  REPLAY_PENDING: 409,
  PROMPT_TOO_LARGE: 413,
  DELIVERY_FAILED: 502,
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

const MAX_PROMPT_LENGTH = 12_000;
const PREVIEW_LENGTH = 40;
/** What the gateway answers when the terminal went away. */
const GONE_CODES: readonly unknown[] = ['TARGET_NOT_LIVE', 'TARGET_NOT_FOUND', 'TARGET_SESSION_GONE', 'TARGET_MUTATION_IDENTITY_STALE'];
/** The only keys this API sends. */
const CONTROL_KEYS = new Map<unknown, string>([['interrupt', 'ctrl+c'], ['escape', 'esc'], ['enter', 'enter']]);
const DEFAULT_OUTPUT_LINES = 100;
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
/** Who calls, from where, and what the call leaves in the record. */
interface Caller { token: ExternalApiTokenView; sourceIp: string; trace: ExternalCallTrace }
interface Done { status: number; body: Record<string, unknown> }

/** @req FR-MCP-035, IR-MCP-007, IR-MCP-008 */
export function createExternalSessionApi(deps: ExternalSessionApiDeps): ExternalSessionApi {
  return {
    async call(token, request, sourceIp) {
      const trace: ExternalCallTrace = {};
      const needed = SCOPE_OF[request.kind];
      const result = token.scopes.includes(needed)
        ? await answer({ token, sourceIp, trace }, request)
        : refuse('SCOPE_DENIED', `This token does not have ${needed}`);
      if (!('refused' in result)) return { ...result, trace };
      const { refused: code, ...details } = result;
      return { status: STATUS_OF[code], body: { error: { code, ...details } }, trace };
    },
  };

  async function answer(caller: Caller, request: ExternalCall): Promise<Done | Refusal> {
    if (request.kind === 'list') {
      const listed = deps.sessions().filter((session) => session.live && isInRange(caller.token, session));
      return { status: 200, body: { sessions: listed.map(describe) } };
    }
    if (request.kind === 'input') return typePrompt(caller, request.body);
    if (request.kind === 'control') return pressKey(caller, request.session, fieldsOf(request.body).action);
    const session = findTarget(caller, request.session);
    if ('refused' in session) return session;
    if (request.kind === 'status') return { status: 200, body: { session: describe(session) } };
    return readOutput(session, request.lines, caller.trace);
  }

  // @req IR-MCP-007 AC-1
  async function typePrompt(caller: Caller, body: unknown): Promise<Done | Refusal> {
    const { token, sourceIp, trace } = caller;
    const input = readInput(body);
    if ('refused' in input) return input;
    // @req OBS-MCP-002 AC-2
    trace.promptHash = createHash('sha256').update(input.rawPrompt).digest('hex');
    trace.promptPreview = previewOf(input.prompt);
    const session = findTarget(caller, input.session);
    if ('refused' in session) return session;
    // @req IR-MCP-007 AC-2
    const tagged = `[from: external:${token.name}] ${input.prompt.split('\n').map(defuseSenderTag).join('\n')}`;
    const prompt = input.submit ? tagged : asUnsentText(tagged, session);
    if (prompt === null) return refuse('VALIDATION_ERROR', 'With submit false this session takes one line only, because a line break would act as Enter');
    const assignmentId = randomUUID();
    const sent = await deliver(session, { prompt, deliveryMode: input.submit ? 'submit' : 'paste', context: { requestId: assignmentId, sourceIp } });
    if ('refused' in sent) return sent;
    trace.assignmentId = assignmentId;
    const routedTo = input.session === undefined ? 'lead' : 'named';
    const accepted = { assignmentId, session: idOf(session), routedTo, submitted: input.submit && sent.status !== 'held' && !sent.unentered, status: sent.status };
    return { status: 202, body: sent.unentered ? { ...accepted, message: unenteredMessage(session) } : accepted };
  }

  /** Text that runs nothing when it is typed without Enter; null when its line breaks would. */
  function asUnsentText(text: string, session: ExternalSession): string | null {
    if (!text.includes('\n')) return text;
    const paste = buildRoomPaste(text, { bracketed: deps.bracketedPaste(session.sessionId), submit: false });
    return paste.ok ? paste.body : null;
  }

  /** Typed at once, for a lead or a coordinator too: a report inbox is for message.send. @req IR-MCP-007 AC-4 AC-5 */
  async function deliver(session: ExternalSession, content: Record<string, unknown>): Promise<{ status: 'delivered' | 'held'; unentered?: boolean } | Refusal> {
    const result = await deps.deliver({ ...content, sessionKey: session.sessionKey, source: 'external-api', actor: { type: 'external-api' } });
    const outcome = inputOutcomeOf(result);
    // @req IR-MCP-007 AC-7
    if (outcome === 'unentered') return { status: 'delivered', unentered: true };
    if (outcome !== 'refused') return { status: outcome === 'held' ? 'held' : 'delivered' };
    if (result.code === 'INPUT_REJECTED_REPLAY_PENDING') return refuse('REPLAY_PENDING', 'The session is restoring its screen; try again shortly');
    if (GONE_CODES.includes(result.code)) return refuse('TARGET_NOT_LIVE', 'The terminal of that session is not running');
    // @req FR-MCP-003 AC-6
    if (result.agentMayCome === 'starting') return refuse('DELIVERY_FAILED', 'The agent of that session is still starting; nothing was typed, send it again in a moment');
    return refuse('DELIVERY_FAILED', 'The session did not take the input');
  }

  // @req IR-MCP-008 AC-4
  async function pressKey(caller: Caller, name: string, action: unknown): Promise<Done | Refusal> {
    const parsed = parseMcpKeys([CONTROL_KEYS.get(action)]);
    if (!parsed.ok) return refuse('VALIDATION_ERROR', `action must be one of ${[...CONTROL_KEYS.keys()].join(', ')}`);
    caller.trace.action = String(action);
    const session = findTarget(caller, name);
    if ('refused' in session) return session;
    const sent = await deliver(session, { prompt: '', keys: parsed.keys, deliveryMode: 'submit', context: { requestId: randomUUID(), sourceIp: caller.sourceIp } });
    return 'refused' in sent ? sent : { status: 200, body: { session: idOf(session), action } };
  }

  // @req IR-MCP-008 AC-3
  function readOutput(session: ExternalSession, rawLines: unknown, trace: ExternalCallTrace): Done | Refusal {
    const lines = readLineCount(rawLines);
    if (lines === null) return refuse('VALIDATION_ERROR', `lines must be a whole number from 1 to ${MAX_OUTPUT_LINES}`);
    const text = deps.readText(session.sessionId, lines);
    if (text === null) return refuse('TARGET_NOT_LIVE', 'The terminal of that session is not running');
    // @req OBS-MCP-002 AC-2
    trace.lineCount = text === '' ? 0 : text.split('\n').length;
    return { status: 200, body: { session: idOf(session), lines: trace.lineCount, text } };
  }

  /** The one session a call goes to, never another one in its place. */
  function findTarget({ token, trace }: Caller, name: string | undefined): ExternalSession | Refusal {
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

function unenteredMessage({ sessionKey }: ExternalSession): string {
  return 'The text is typed in the input line of the session, but its Enter was refused. Do not send it again. '
    + `Press Enter with POST /sessions/${encodeURIComponent(sessionKey)}/control {"action":"enter"}, which needs session:control`;
}

interface PromptInput { rawPrompt: string; prompt: string; submit: boolean; session: string | undefined }

// @req IR-MCP-007 AC-3
function readInput(body: unknown): PromptInput | Refusal {
  const { prompt: rawPrompt, submit = true, session } = fieldsOf(body);
  if (typeof rawPrompt !== 'string') return refuse('VALIDATION_ERROR', 'prompt must be a string');
  if (rawPrompt.length > MAX_PROMPT_LENGTH) return refuse('PROMPT_TOO_LARGE', `prompt must be at most ${MAX_PROMPT_LENGTH} characters`);
  const prompt = withoutControlCharacters(rawPrompt).trimEnd();
  if (prompt === '') return refuse('VALIDATION_ERROR', 'prompt must not be empty');
  if (typeof submit !== 'boolean') return refuse('VALIDATION_ERROR', 'submit must be true or false');
  // An empty name is most often an unset variable of the caller; it must not turn into the lead.
  if (session !== undefined && (typeof session !== 'string' || session.trim() === '')) {
    return refuse('VALIDATION_ERROR', 'session must be a session key or name; leave it out for the lead session');
  }
  return { rawPrompt, prompt, submit, session };
}

/** A control character would act as a key, which needs session:control. Tabs and line breaks stay. */
function withoutControlCharacters(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/(?![\t\n])\p{Cc}/gu, '');
}

function fieldsOf(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? { ...body } : {};
}

/** @req OBS-MCP-002 AC-2: one line. A token of this API that was pasted into the prompt is not kept. */
function previewOf(prompt: string): string {
  const line = prompt.replace(/bgx_[\w-]+/g, 'bgx_***').replace(/\s+/g, ' ');
  return Array.from(line).slice(0, PREVIEW_LENGTH).join('');
}

/** The query value as a number of lines, or null when it is none. */
function readLineCount(raw: unknown): number | null {
  if (raw === undefined) return DEFAULT_OUTPUT_LINES;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const lines = Number(raw);
  return lines >= 1 && lines <= MAX_OUTPUT_LINES ? lines : null;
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
