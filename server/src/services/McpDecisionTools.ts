// IR-DEC-002: decision requests over MCP. Every call goes through DecisionService, so a request made here passes the
// same rules as one made anywhere else; a failure is the answer {ok:false, code}, never a throw (design D-017).
import { isWellFormedUnicode, type DecisionAnswerRecord } from './decision/decisionDatabase.js';
import type {
  DecisionExplainInput,
  DecisionExplainReference,
  DecisionExplanationRecord,
  DecisionRecord,
  DecisionRequester,
  DecisionService,
} from './decision/DecisionService.js';
import { MCP_DECISION_STORE_UNAVAILABLE } from './decision/decisionFeature.js';
import { isLongerThan } from './decision/decisionRequestText.js';
import {
  DECISION_GUIDE_TOOL,
  DECISION_ITEM_TYPES,
  DECISION_REQUEST_LIMITS,
  checkDecisionRequest,
  type DecisionRequestInvalid,
  type DecisionRequestTooLarge,
} from './decision/decisionRequestValidation.js';
import { decisionSkill, type DecisionSkill } from './decision/decisionSkill.js';

type Rec = Record<string, unknown>;

/** The service calls the tools make; undefined while decisions.db cannot be opened. */
export type McpDecisionService = Pick<DecisionService, 'register' | 'get' | 'list' | 'cancel' | 'explanations' | 'explain'>;

export interface McpDecisionControl {
  service(): McpDecisionService | undefined;
  /** Where the user's browser reaches the web server (createDecisionWebOrigin), never the MCP listener. */
  webOrigin(): string;
  /** Browser screens connected right now. */
  openClients(): number;
}

// @req IR-DEC-002 AC-1 AC-10
/** No tool waits for the user's answer, decides for the user or edits a request (design D-033). */
export const DECISION_REQUEST_TOOL = 'buildergate.decision.request';

// @req IR-DEC-004 AC-1
/** Adds an agent's answer to one item; the request itself is never changed (design D-094). */
export const DECISION_EXPLAIN_TOOL = 'buildergate.decision.explain';

export const MCP_DECISION_TOOL_NAMES = [
  DECISION_REQUEST_TOOL,
  'buildergate.decision.get',
  'buildergate.decision.list',
  'buildergate.decision.cancel',
  DECISION_GUIDE_TOOL,
  DECISION_EXPLAIN_TOOL,
] as const;

export type McpDecisionToolName = typeof MCP_DECISION_TOOL_NAMES[number];

const idProperty = { type: 'string', description: 'The decision request id, like DR-0042.' };
const text = { type: 'string' };
const markdown = { type: 'string', maxLength: 20000, description: 'Markdown: GFM tables and mermaid code blocks; raw HTML shows as text.' };
const textList = { type: 'array', items: text };

const referencesSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: { key: text, title: text, body: markdown, source: text },
    required: ['key'],
    additionalProperties: false,
  },
};

const optionSchema = {
  type: 'object',
  properties: {
    key: { type: 'string', description: 'The mark you would use in the terminal, like (a) or AC-5.' },
    label: text,
    description: text,
    pros: textList,
    cons: textList,
    recommended: { type: 'boolean' },
    recommendReason: text,
    kind: { type: 'string', enum: ['decline'], description: 'Marks a "do not do it" option.' },
  },
  required: ['key', 'label'],
  additionalProperties: false,
};

const itemSchema = {
  type: 'object',
  properties: {
    key: text,
    type: { type: 'string', enum: [...DECISION_ITEM_TYPES] },
    title: text,
    question: text,
    detail: markdown,
    min: { type: 'integer', minimum: 0, description: 'multiple: fewest options to pick.' },
    max: { type: 'integer', minimum: 1, description: 'multiple: most options to pick.' },
    placeholder: { type: 'string', description: 'text: hint shown in the empty field.' },
    maxLength: { type: 'integer', minimum: 1, description: 'text: longest answer.' },
    allowOther: { type: 'boolean', description: 'single and multiple: let the user write their own answer (default true).' },
    options: { type: 'array', minItems: 2, maxItems: 10, items: optionSchema },
  },
  required: ['type'],
  additionalProperties: false,
};

export const MCP_DECISION_TOOL_SCHEMAS: Record<McpDecisionToolName, Rec> = {
  [DECISION_REQUEST_TOOL]: {
    type: 'object',
    properties: {
      title: text,
      lang: { type: 'string', description: 'Language of the request text, like en or ko.' },
      background: markdown,
      references: referencesSchema,
      items: { type: 'array', minItems: 1, maxItems: 20, items: itemSchema },
      replaces: { ...idProperty, description: 'The id of an earlier request this one replaces.' },
    },
    required: ['title', 'items'],
    additionalProperties: false,
  },
  'buildergate.decision.get': {
    type: 'object',
    properties: { id: idProperty },
    required: ['id'],
    additionalProperties: false,
  },
  'buildergate.decision.list': {
    type: 'object',
    properties: { status: { type: 'string', enum: ['pending', 'decided', 'cancelled', 'dismissed', 'superseded', 'all'] } },
    additionalProperties: false,
  },
  'buildergate.decision.cancel': {
    type: 'object',
    properties: { id: idProperty, reason: { type: 'string', description: 'Why it is withdrawn. It is not stored.' } },
    required: ['id'],
    additionalProperties: false,
  },
  [DECISION_GUIDE_TOOL]: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  [DECISION_EXPLAIN_TOOL]: {
    type: 'object',
    properties: {
      id: idProperty,
      item: { type: ['integer', 'string'], description: 'The item number (from 1) or the item key.' },
      question: { type: 'string', description: 'The question id from the prompt, like Q2. Omitted, the oldest question waiting on the item.' },
      markdown,
      references: referencesSchema,
    },
    required: ['id', 'item', 'markdown'],
    additionalProperties: false,
  },
};

export const MCP_DECISION_TOOL_DESCRIPTIONS: Record<McpDecisionToolName, string> = {
  [DECISION_REQUEST_TOOL]: 'Ask the user to decide in the BuilderGate decision window instead of asking in the terminal; '
    + 'it returns at once with the request id and its address and does not wait. In a new session read buildergate.decision.guide first. '
    + 'The user\'s answer arrives later as input typed into this session\'s terminal.',
  'buildergate.decision.get': 'Read a decision request by id: the original request as sent, its status and the user\'s answers. '
    + 'Use it to re-read a request after compaction or from another session.',
  'buildergate.decision.list': 'List decision requests by status (pending by default), longest wait first, as summary rows without request bodies.',
  'buildergate.decision.cancel': 'Withdraw a pending decision request by id when the question no longer applies. A decided request cannot be withdrawn.',
  [DECISION_GUIDE_TOOL]: 'Return the guide to writing decision requests: when to ask, the request format, markdown and mermaid rules and examples. No arguments.',
  [DECISION_EXPLAIN_TOOL]: 'Answer the user\'s question about one item of a decision request with markdown, which is added to that item without changing the request. '
    + 'Name the question id from the prompt, like Q2.',
};

/** Tells the agent not to wait in the terminal and where the original is. */
const DECISION_REQUEST_HINT = 'The user\'s answer will arrive as input typed into this session\'s terminal; do not wait for it here. '
  + 'Re-read the original request with buildergate.decision.get and this id.';

const REQUESTER_REQUIRED: Rec = Object.freeze({
  ok: false,
  code: 'DECISION_REQUESTER_REQUIRED',
  message: 'This MCP connection is not tied to a BuilderGate session, so there is no terminal to type the answer into.',
});

// @req SEC-DEC-001 AC-1
const REQUIRED_SCOPE: Record<McpDecisionToolName, string> = {
  [DECISION_REQUEST_TOOL]: 'mcp:decisions.write',
  'buildergate.decision.get': 'mcp:decisions.read',
  'buildergate.decision.list': 'mcp:decisions.read',
  'buildergate.decision.cancel': 'mcp:decisions.write',
  [DECISION_GUIDE_TOOL]: 'mcp:decisions.read',
  [DECISION_EXPLAIN_TOOL]: 'mcp:decisions.write',
};

// @req SEC-DEC-001 AC-4
/** buildergate.peer.call of a decision tool: the request would carry the user's text to a server it is not for. */
export const DECISION_PEER_RELAY_REFUSED: Rec = Object.freeze({
  ok: false,
  code: 'PEER_RELAY_REFUSED',
  message: 'Decision tools run only on the server of the calling session; they are never relayed over a peer link.',
});

export function isMcpDecisionTool(name: string): name is McpDecisionToolName {
  return (MCP_DECISION_TOOL_NAMES as readonly string[]).includes(name);
}

// @req IR-DEC-002 AC-2
// @req SEC-DEC-001 AC-1 AC-2
/**
 * requester: the session the connection is bound to, resolved by the caller; never taken from the arguments. A call
 * without one is refused before the scope check, so a fixed-key caller learns that it has to claim a session.
 * skill: the guide read at server start; the guide needs no decision store.
 */
export async function callMcpDecisionTool(
  control: McpDecisionControl | undefined,
  name: McpDecisionToolName,
  actor: Rec,
  args: Rec,
  requester: DecisionRequester | undefined,
  skill: DecisionSkill = decisionSkill(),
): Promise<Rec> {
  if (!requester) return REQUESTER_REQUIRED;
  const scopes = Array.isArray(actor.scopes) ? actor.scopes.map(String) : [];
  if (!scopes.includes(REQUIRED_SCOPE[name])) return { ok: false, code: 'INVALID_SCOPE' };
  if (name === DECISION_GUIDE_TOOL) return guide(skill);
  const service = control?.service();
  if (!control || !service) return { ok: false, code: MCP_DECISION_STORE_UNAVAILABLE };
  try {
    return dispatch(control, service, name, args, requester);
  } catch (error) {
    return { ok: false, code: 'MCP_CONTROL_ERROR', message: error instanceof Error ? error.message : String(error) };
  }
}

function dispatch(
  control: McpDecisionControl,
  service: McpDecisionService,
  name: Exclude<McpDecisionToolName, typeof DECISION_GUIDE_TOOL>,
  args: Rec,
  requester: DecisionRequester,
): Rec {
  switch (name) {
    case DECISION_REQUEST_TOOL:
      return request(control, service, args, requester);
    case 'buildergate.decision.get':
      return get(service, args);
    case 'buildergate.decision.list':
      return list(service, args);
    case 'buildergate.decision.cancel':
      return cancel(service, args);
    case DECISION_EXPLAIN_TOOL:
      return explain(service, args, requester);
  }
}

// @req FR-DEC-002 AC-3
/** The SKILL.md body exactly as read; a server whose build left the file out says so. */
function guide(skill: DecisionSkill): Rec {
  if (!skill.ok) return { ok: false, code: 'DECISION_GUIDE_UNAVAILABLE', message: skill.reason };
  return { ok: true, text: skill.text };
}

// @req IR-DEC-002 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8 AC-9
function request(control: McpDecisionControl, service: McpDecisionService, args: Rec, requester: DecisionRequester): Rec {
  const checked = checkDecisionRequest(args);
  if (!checked.ok) return checked;
  const registered = service.register({ body: checked.body, requester, replacesId: checked.replaces });
  if (!registered.ok) return registered;
  const { decision, duplicateOf } = registered;
  return {
    ok: true,
    id: decision.id,
    status: decision.status,
    urlPath: decision.urlPath,
    url: `${control.webOrigin()}${decision.urlPath}`,
    openClients: control.openClients(),
    duplicateOf,
    hint: DECISION_REQUEST_HINT,
  };
}

const idRequired = (): Rec => ({ ok: false, code: 'DECISION_INVALID', path: 'id', reason: 'id is required text, like DR-0042', guide: DECISION_GUIDE_TOOL });

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';

// @req IR-DEC-002 AC-12
// @req IR-DEC-003 AC-1
/** The only route back to the original: no file holds it. Any session may read any request. */
function get(service: McpDecisionService, args: Rec): Rec {
  if (!isId(args.id)) return idRequired();
  const outcome = service.get(args.id);
  if (!outcome.ok) return outcome;
  const { decision } = outcome;
  return {
    ok: true,
    id: decision.id,
    status: decision.status,
    revision: decision.revision,
    request: decision.request,
    answers: decision.answers.map(answerView),
    overallNote: decision.overallNote,
    explanations: service.explanations(decision.id).map(explanationView),
    delivery: {
      state: decision.deliveryState,
      at: decision.deliveredAt,
      session: decision.deliveryTargetSessionKey,
      failureCode: decision.deliveryFailureCode,
    },
    deliveredText: decision.deliveredText,
    urlPath: decision.urlPath,
  };
}

const answerView = (answer: DecisionAnswerRecord): Rec => ({
  item: answer.itemNo,
  key: answer.itemKey,
  selected: answer.selectedOptionKeys,
  other: answer.otherText,
  text: answer.text,
  note: answer.note,
  via: answer.via,
});

const explanationView = (explanation: DecisionExplanationRecord): Rec => ({
  question: explanation.id,
  item: explanation.itemNo,
  text: explanation.question,
  state: explanation.state,
  askedAt: explanation.askedAt,
  answers: explanation.answers.map(({ seq, body, answeredAt, answeredByAlias }) => ({ seq, body, answeredAt, answeredBy: answeredByAlias })),
});

// @req IR-DEC-003 AC-2
/** Summary rows, longest wait first, with no request body, answers or typed text. */
function list(service: McpDecisionService, args: Rec): Rec {
  const listing = service.list(args.status ?? 'pending');
  if (!listing.ok) return { ...listing, path: 'status' };
  return {
    ok: true,
    decisions: listing.decisions.map((row) => ({
      id: row.id,
      title: row.title,
      status: row.status,
      itemCount: row.itemCount,
      requester: row.requesterAlias,
      requesterAlive: row.requesterAlive,
      stale: row.stale,
      createdAt: row.createdAt,
      decidedAt: row.decidedAt,
      deliveryState: row.deliveryState,
      pendingQuestions: row.pendingQuestions,
      urlPath: row.urlPath,
    })),
  };
}

// @req IR-DEC-003 AC-3 AC-4
/**
 * Any session may withdraw a pending request; the service closes its waiting questions in the same change. The
 * cancelling session is the actorSessionKey of the audit event of this call, to which decisionAuditExtras adds the
 * request id; decisions.db has no column for it, so it is kept only in the audit ring and log. A request that is no
 * longer pending is refused with its current state. The reason argument is not stored.
 */
function cancel(service: McpDecisionService, args: Rec): Rec {
  if (!isId(args.id)) return idRequired();
  const outcome = service.cancel(args.id);
  if (outcome.ok) return { ok: true, ...stateOf(outcome.decision) };
  if (outcome.code !== 'DECISION_STATE_CONFLICT') return outcome;
  return {
    ok: false,
    code: outcome.code,
    message: `Only a pending request can be withdrawn; ${outcome.decision.id} is ${outcome.decision.status}.`,
    ...stateOf(outcome.decision),
  };
}

const stateOf = (decision: DecisionRecord): Rec => ({
  id: decision.id,
  status: decision.status,
  revision: decision.revision,
  deliveryState: decision.deliveryState,
  urlPath: decision.urlPath,
});

// @req IR-DEC-004 AC-2 AC-5 AC-6
/**
 * Stores the answer through the service and answers at once with where it went. The answering session is the one the
 * connection is bound to; it need not be the requester, since a restored session has a new key (design §4.3).
 */
function explain(service: McpDecisionService, args: Rec, requester: DecisionRequester): Rec {
  const checked = checkExplainArguments(args);
  if (!checked.ok) return checked;
  const outcome = service.explain(checked.id, { ...checked.input, answerer: requester });
  if (!outcome.ok) return outcome;
  const { decision } = outcome;
  return {
    ok: true,
    id: decision.id,
    question: outcome.question,
    seq: outcome.seq,
    state: outcome.state,
    decisionStatus: decision.status,
    urlPath: decision.urlPath,
    ...(decision.status === 'pending' ? {} : { hint: `${decision.id} is already ${decision.status}; your answer was recorded and no more is needed.` }),
  };
}

const explainInvalid = (path: string, reason: string): DecisionRequestInvalid =>
  ({ ok: false, code: 'DECISION_INVALID', path, reason, guide: DECISION_GUIDE_TOOL });

const MARKDOWN_LIMIT = DECISION_REQUEST_LIMITS.markdownCharacters;

const tooLargeMarkdown = (field: string): DecisionRequestTooLarge =>
  ({ ok: false, code: 'DECISION_TOO_LARGE', field, limit: MARKDOWN_LIMIT, reason: `${field} is longer than ${MARKDOWN_LIMIT} characters` });

const REFERENCE_FIELDS = ['key', 'title', 'body', 'source'];

type ExplainArguments = { ok: true; id: string; input: Omit<DecisionExplainInput, 'answerer'> };

// @req IR-DEC-004 AC-2 AC-6
/** The explain arguments the service takes, or the first one that is malformed or over its size limit. */
function checkExplainArguments(args: Rec): ExplainArguments | DecisionRequestInvalid | DecisionRequestTooLarge {
  if (!isId(args.id)) return idRequired() as DecisionRequestInvalid;
  const { item, question, markdown, references } = args;
  if (typeof item !== 'number' && typeof item !== 'string') return explainInvalid('item', 'item is the item number (from 1) or the item key');
  if (question !== undefined && (typeof question !== 'string' || question === '')) return explainInvalid('question', 'question is a question id, like Q2');
  if (typeof markdown !== 'string' || markdown.trim() === '') return explainInvalid('markdown', 'markdown is required text');
  if (!isWellFormedUnicode(markdown)) return explainInvalid('markdown', 'markdown is not well-formed Unicode');
  if (isLongerThan(markdown, MARKDOWN_LIMIT)) return tooLargeMarkdown('markdown');
  if (references !== undefined && !Array.isArray(references)) return explainInvalid('references', 'references must be an array');
  for (const [index, reference] of (references ?? []).entries()) {
    const path = `references[${index}]`;
    if (typeof reference !== 'object' || reference === null || Array.isArray(reference)) return explainInvalid(path, 'a reference is an object');
    const unknown = Object.keys(reference).find((field) => !REFERENCE_FIELDS.includes(field));
    if (unknown !== undefined) return explainInvalid(`${path}.${unknown}`, `a reference has only ${REFERENCE_FIELDS.join(', ')}`);
    const fields = reference as Rec;
    if (typeof fields.key !== 'string' || fields.key === '') return explainInvalid(`${path}.key`, 'key is required text');
    const notText = REFERENCE_FIELDS.find((field) => fields[field] !== undefined && typeof fields[field] !== 'string');
    if (notText !== undefined) return explainInvalid(`${path}.${notText}`, `${notText} must be text`);
    const malformed = REFERENCE_FIELDS.find((field) => typeof fields[field] === 'string' && !isWellFormedUnicode(fields[field] as string));
    if (malformed !== undefined) return explainInvalid(`${path}.${malformed}`, `${malformed} is not well-formed Unicode`);
    if (typeof fields.body === 'string' && isLongerThan(fields.body, MARKDOWN_LIMIT)) return tooLargeMarkdown(`${path}.body`);
  }
  return {
    ok: true,
    id: args.id,
    input: { item, markdown, ...(question === undefined ? {} : { question }), ...(references === undefined ? {} : { references: references as DecisionExplainReference[] }) },
  };
}

const AUDITED_BY_ID: ReadonlySet<McpDecisionToolName> = new Set([DECISION_REQUEST_TOOL, 'buildergate.decision.get', 'buildergate.decision.cancel', DECISION_EXPLAIN_TOOL]);

// @req IR-DEC-003 AC-3
// @req SEC-DEC-001 AC-5
/**
 * The audit fields of a decision call, by id only: the request it created, read, closed or refused in its current
 * state. A result without a status (an unknown id) names nothing, so no text the caller typed reaches the audit.
 */
// @req IR-DEC-004 AC-2
export function decisionAuditExtras(name: McpDecisionToolName, result: Rec): Rec {
  const status = name === DECISION_EXPLAIN_TOOL ? result.decisionStatus : result.status;
  if (!AUDITED_BY_ID.has(name) || typeof result.id !== 'string' || typeof status !== 'string') return {};
  return { targetBinding: { id: result.id } };
}

// @req IR-DEC-002 AC-7
/**
 * The origin of the latest authenticated web request, else https://localhost:<port> of the web server. Only a plain
 * host[:port] is kept, so a strange Host header never turns into a link.
 */
export function createDecisionWebOrigin(port: string | number): { remember(request: { protocol: string; host?: string }): void; origin(): string } {
  let latest: string | undefined;
  return {
    remember: ({ protocol, host }) => {
      if ((protocol === 'https' || protocol === 'http') && host && /^[A-Za-z0-9.\-]+(?::\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/.test(host)) {
        latest = `${protocol}://${host}`;
      }
    },
    origin: () => latest ?? `https://localhost:${port}`,
  };
}

type WebRequest = { protocol: string; get(header: string): string | undefined };
/** Express's next: next() passes the request on; next(err) and next('route') are forwarded unchanged. */
type Next = (arg?: unknown) => void;

// @req IR-DEC-002 AC-7
/** Wraps the web auth check so that only a request it lets through moves the remembered origin. */
export function rememberAuthenticatedOrigin<Req extends WebRequest, Res>(
  check: (req: Req, res: Res, next: Next) => void,
  origin: { remember(request: { protocol: string; host?: string }): void },
): (req: Req, res: Res, next: Next) => void {
  return (req, res, next) => check(req, res, (...args: [unknown?]) => {
    if (args.length === 0) origin.remember({ protocol: req.protocol, host: req.get('host') });
    next(...args);
  });
}

// @req IR-DEC-002 AC-6
/** The browser screens connected at this moment, from the WebSocket router; 0 before it exists. */
export function connectedScreenCount(router: { getObservabilitySnapshot(): { connectedClients: number } } | undefined): number {
  return router?.getObservabilitySnapshot().connectedClients ?? 0;
}
