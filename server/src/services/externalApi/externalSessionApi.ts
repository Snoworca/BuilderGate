import { createHash, randomUUID } from 'node:crypto';
import { searchMcpSessions } from '../McpSessionRegistryContract.js';
import { buildRoomPaste } from '../messenger/pasteFrame.js';
import type { AgentSessionMeta } from '../sessionBoard/sessionDesk.js';
import { parseMcpKeys, type ParsedMcpKey } from '../terminalKeys.js';
import type { ExternalApiScope, ExternalApiTokenView } from './externalApiTokenStore.js';

const PROMPT_MAX_CHARS = 12_000;
const PROMPT_PREVIEW_CHARS = 40;
const DEFAULT_OUTPUT_LINES = 100;
const MAX_OUTPUT_LINES = 500;

/** The HTTP status of every code the external API answers. */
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
type ExternalErrorCode = keyof typeof STATUS_OF;

const SCOPE_OF = {
  input: 'session:input',
  list: 'session:read',
  status: 'session:read',
  output: 'session:read',
  control: 'session:control',
} as const satisfies Record<string, ExternalApiScope>;
export type ExternalCallKind = keyof typeof SCOPE_OF;

/** IR-MCP-008 AC-4: the only keys the API sends. */
const CONTROL_KEYS = new Map([['interrupt', 'ctrl+c'], ['escape', 'esc'], ['enter', 'enter']]);

const EXACT_MATCHES: ReadonlySet<unknown> = new Set(['exact-session-key', 'exact-alias', 'exact-terminal-title']);

/** What the gateway answers when the terminal went away before or during the write. */
const GONE_CODES: ReadonlySet<unknown> = new Set([
  'TARGET_NOT_LIVE', 'TARGET_NOT_FOUND', 'TARGET_SESSION_GONE', 'STALE_SESSION_ID', 'TARGET_MUTATION_IDENTITY_STALE',
]);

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

interface Refusal { ok: false; code: ExternalErrorCode; message: string; candidates?: unknown[] }
type Outcome = { ok: true; status: number; body: Record<string, unknown> } | Refusal;
type Target = { ok: true; session: ExternalSession } | Refusal;
interface CallContext { token: ExternalApiTokenView; sourceIp: string; trace: ExternalCallTrace }

export interface ExternalSessionApi {
  call(token: ExternalApiTokenView, request: ExternalCall, sourceIp: string): Promise<ExternalCallAnswer>;
}

/** @req FR-MCP-035, IR-MCP-007, IR-MCP-008 */
export function createExternalSessionApi(deps: ExternalSessionApiDeps): ExternalSessionApi {
  const allowed = (token: ExternalApiTokenView, session: ExternalSession): boolean =>
    token.workspaceIds === null || token.workspaceIds.includes(session.workspaceId);

  // @req IR-MCP-008 AC-1 AC-2
  function describe(session: ExternalSession): Record<string, unknown> {
    const board = deps.board();
    const meta = board?.get(session.sessionKey);
    return {
      sessionKey: session.sessionKey,
      name: session.name,
      workspace: { id: session.workspaceId, name: session.workspaceName },
      role: deps.roles()?.roleOf(session.sessionKey) ?? null,
      agentStatus: session.agentStatus,
      lastActivityAt: session.lastActivityAt,
      ...(board && { project: meta?.project ?? null, duty: meta?.duty ?? null, goal: meta?.goal ?? null, progress: meta?.progress ?? null }),
    };
  }

  // @req FR-MCP-035 AC-1 AC-2
  function findNamed(token: ExternalApiTokenView, name: string): Target {
    const found = exactMatches(deps.sessions(), name);
    if (found.length === 1) return { ok: true, session: found[0] };
    if (found.length === 0) return refuse('TARGET_NOT_FOUND', 'No session has exactly this key, name or terminal title');
    return {
      ...refuse('AMBIGUOUS_TARGET', 'More than one session has this name; use the session key'),
      ...(token.scopes.includes('session:read') && {
        candidates: found.filter((session) => allowed(token, session)).map((session) => ({ ...idOf(session), workspace: session.workspaceName })),
      }),
    };
  }

  // @req FR-MCP-035 AC-3
  function findLead(): Target {
    const roles = deps.roles();
    if (!roles) return refuse('MEMORY_STORE_UNAVAILABLE', 'The role store is off, so the lead session is unknown; name a session');
    const key = roles.leadSessionKey();
    if (key === null) return refuse('NO_LEAD_SESSION', 'No lead session is set; name a session');
    const session = deps.sessions().find((candidate) => candidate.sessionKey === key);
    return session ? { ok: true, session } : refuse('TARGET_NOT_LIVE', 'The lead session is not running');
  }

  function findTarget(context: CallContext, name: string | undefined): Target {
    const target = name === undefined ? findLead() : findNamed(context.token, name);
    if (!target.ok) return target;
    // @req FR-MCP-035 AC-4
    if (!allowed(context.token, target.session)) return refuse('SESSION_OUT_OF_SCOPE', 'This token may not reach the Workspace of that session');
    // @req OBS-MCP-002 AC-1
    context.trace.session = idOf(target.session);
    context.trace.byLead = name === undefined;
    // @req FR-MCP-035 AC-5
    return target.session.live ? target : refuse('TARGET_NOT_LIVE', 'The terminal of that session is not running');
  }

  /** @req IR-MCP-007 AC-4 AC-5: straight to the terminal, for a lead or a coordinator too. */
  async function deliver(
    context: CallContext, session: ExternalSession, requestId: string,
    content: { prompt: string; deliveryMode: 'submit' | 'paste'; keys?: ParsedMcpKey[] },
  ): Promise<{ ok: true; held: boolean } | Refusal> {
    const result = await deps.deliver({
      ...content,
      sessionKey: session.sessionKey,
      source: 'external-api',
      actor: { type: 'external-api', sessionKey: '0', scopes: ['mcp:message.paste', 'mcp:message.submit'] },
      context: { requestId, sourceIp: context.sourceIp },
    });
    if (result.ok === true) return { ok: true, held: result.status === 'held' };
    if (result.code === 'INPUT_REJECTED_REPLAY_PENDING') return refuse('REPLAY_PENDING', 'The session is restoring its screen; try again shortly');
    if (GONE_CODES.has(result.code)) return refuse('TARGET_NOT_LIVE', 'The terminal of that session is not running');
    return refuse('DELIVERY_FAILED', 'The session did not take the input');
  }

  async function input(context: CallContext, rawBody: unknown): Promise<Outcome> {
    const body = readInput(rawBody);
    if (!body.ok) return body;
    context.trace.promptHash = createHash('sha256').update(body.raw).digest('hex');
    context.trace.promptPreview = previewOf(body.raw);
    const target = findTarget(context, body.session);
    if (!target.ok) return target;
    const text = `[from: external:${context.token.name}] ${withoutSenderTags(body.prompt)}`;
    const typed = body.submit ? { ok: true as const, text } : asUnsentPaste(text, deps.bracketedPaste(target.session.sessionId));
    if (!typed.ok) return typed;
    const assignmentId = randomUUID();
    const sent = await deliver(context, target.session, assignmentId, { prompt: typed.text, deliveryMode: body.submit ? 'submit' : 'paste' });
    if (!sent.ok) return sent;
    context.trace.assignmentId = assignmentId;
    return {
      ok: true,
      status: 202,
      body: {
        assignmentId,
        session: idOf(target.session),
        routedTo: body.session === undefined ? 'lead' : 'named',
        submitted: body.submit && !sent.held,
        status: sent.held ? 'held' : 'delivered',
      },
    };
  }

  // @req IR-MCP-008 AC-3
  function output(context: CallContext, name: string, rawLines: unknown): Outcome {
    const lines = readLines(rawLines);
    if (lines === null) return refuse('VALIDATION_ERROR', `lines must be 1 to ${MAX_OUTPUT_LINES}`);
    const target = findTarget(context, name);
    if (!target.ok) return target;
    const text = deps.readText(target.session.sessionId, lines);
    if (text === null) return refuse('TARGET_NOT_LIVE', 'The terminal of that session is not running');
    context.trace.lineCount = text === '' ? 0 : text.split('\n').length;
    return { ok: true, status: 200, body: { session: idOf(target.session), lines: context.trace.lineCount, text } };
  }

  // @req IR-MCP-008 AC-4
  async function control(context: CallContext, name: string, body: unknown): Promise<Outcome> {
    const action = asRecord(body).action;
    const parsed = parseMcpKeys([CONTROL_KEYS.get(action as string)]);
    if (!parsed.ok) return refuse('VALIDATION_ERROR', `action must be one of ${[...CONTROL_KEYS.keys()].join(', ')}`);
    context.trace.action = action as string;
    const target = findTarget(context, name);
    if (!target.ok) return target;
    const sent = await deliver(context, target.session, randomUUID(), { prompt: '', deliveryMode: 'submit', keys: parsed.keys });
    return sent.ok ? { ok: true, status: 200, body: { session: idOf(target.session), action } } : sent;
  }

  async function run(context: CallContext, request: ExternalCall): Promise<Outcome> {
    const scope = SCOPE_OF[request.kind];
    if (!context.token.scopes.includes(scope)) return refuse('SCOPE_DENIED', `This token does not have ${scope}`);
    switch (request.kind) {
      case 'input': return input(context, request.body);
      case 'output': return output(context, request.session, request.lines);
      case 'control': return control(context, request.session, request.body);
      case 'list': {
        const sessions = deps.sessions().filter((session) => session.live && allowed(context.token, session));
        return { ok: true, status: 200, body: { sessions: sessions.map(describe) } };
      }
      case 'status': {
        const target = findTarget(context, request.session);
        return target.ok ? { ok: true, status: 200, body: { session: describe(target.session) } } : target;
      }
    }
  }

  return {
    async call(token, request, sourceIp) {
      const trace: ExternalCallTrace = {};
      const outcome = await run({ token, sourceIp, trace }, request);
      if (outcome.ok) return { status: outcome.status, body: outcome.body, trace };
      const { ok: _ok, ...error } = outcome;
      return { status: STATUS_OF[outcome.code], body: { error }, trace };
    },
  };
}

function refuse(code: ExternalErrorCode, message: string): Refusal {
  return { ok: false, code, message };
}

function idOf(session: ExternalSession): { sessionKey: string; name: string } {
  return { sessionKey: session.sessionKey, name: session.name };
}

/** The sessions the shared search calls an exact match; a key beats a name, and a live session a dead namesake. */
function exactMatches(sessions: ExternalSession[], name: string): ExternalSession[] {
  const byKey = new Map(sessions.map((session) => [session.sessionKey, session] as const));
  const { matches } = searchMcpSessions({
    query: name.normalize('NFC'),
    includeSelf: true,
    registry: sessions.map((session) => ({
      sessionKey: session.sessionKey,
      sessionId: session.sessionId,
      name: session.name.normalize('NFC'),
      terminalTitle: session.terminalTitle?.normalize('NFC'),
    })),
  });
  const exact = matches.filter((match) => EXACT_MATCHES.has(match.matchType));
  const keyed = exact.filter((match) => match.matchType === 'exact-session-key');
  const found = (keyed.length > 0 ? keyed : exact).flatMap((match) => byKey.get(String(match.sessionKey)) ?? []);
  const live = found.filter((session) => session.live);
  return live.length > 0 ? live : found;
}

type InputBody = { ok: true; raw: string; prompt: string; submit: boolean; session?: string };

// @req IR-MCP-007 AC-3
function readInput(rawBody: unknown): InputBody | Refusal {
  const { prompt: raw, session, submit } = asRecord(rawBody);
  if (typeof raw !== 'string') return refuse('VALIDATION_ERROR', 'prompt must be a string');
  if (raw.length > PROMPT_MAX_CHARS) return refuse('PROMPT_TOO_LARGE', `prompt must be at most ${PROMPT_MAX_CHARS} characters`);
  const prompt = withoutControlCharacters(raw).trimEnd();
  if (prompt.trim() === '') return refuse('VALIDATION_ERROR', 'prompt must not be empty');
  if (submit !== undefined && typeof submit !== 'boolean') return refuse('VALIDATION_ERROR', 'submit must be true or false');
  // An empty name is most often an unset variable of the caller; it must not turn into the lead.
  if (session !== undefined && (typeof session !== 'string' || session.trim() === '')) {
    return refuse('VALIDATION_ERROR', 'session must be a session key or name; leave it out for the lead session');
  }
  return { ok: true, raw, prompt, submit: submit !== false, session };
}

/** Text only: a control character would act as a key, which needs session:control. Tab and line breaks stay. */
function withoutControlCharacters(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

/** @req IR-MCP-007 AC-2: as McpToolService does for session messages, and at the start of every line. */
function withoutSenderTags(text: string): string {
  return text.replace(/^(\s*)\[(from:)/gim, '$1($2');
}

/** Text typed without Enter. Its line breaks must not run anything, so they need a bracketed paste. */
function asUnsentPaste(text: string, bracketed: boolean): { ok: true; text: string } | Refusal {
  if (!text.includes('\n')) return { ok: true, text };
  const framed = buildRoomPaste(text, { bracketed, submit: false });
  return framed.ok
    ? { ok: true, text: framed.body }
    : refuse('VALIDATION_ERROR', 'With submit false this session takes only one line, because a line break would act as Enter');
}

/** @req OBS-MCP-002 AC-2: one line, and no token of this API even when a caller pasted one. */
function previewOf(prompt: string): string {
  const line = withoutControlCharacters(prompt).replace(/bgx_[\w-]+/g, 'bgx_***').replace(/\s+/g, ' ').trim();
  return [...line].slice(0, PROMPT_PREVIEW_CHARS).join('');
}

function readLines(raw: unknown): number | null {
  if (raw === undefined) return DEFAULT_OUTPUT_LINES;
  const lines = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : 0;
  return lines >= 1 && lines <= MAX_OUTPUT_LINES ? lines : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
