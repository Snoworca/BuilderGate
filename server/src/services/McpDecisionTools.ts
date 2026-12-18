// IR-DEC-002: decision requests over MCP. Every call goes through DecisionService, so a request made here passes the
// same rules as one made anywhere else; a failure is the answer {ok:false, code}, never a throw (design D-017).
import { DECISION_STATUSES, isWellFormedUnicode, type DecisionAnswerRecord } from './decision/decisionDatabase.js';
import { DECISION_SEARCH_LIMIT_DEFAULT, DECISION_SEARCH_LIMIT_MAX } from './decision/decisionSearch.js';
import {
  DECISION_ACK_NOTE_MAX_CHARS,
  DECISION_IMPORT_BY_USER,
  DECISION_LIST_FILTERS,
  DECISION_REVISE_REASON_MAX_CHARS,
  type DecisionExplainInput,
  type DecisionExplainReference,
  type DecisionExplanationRecord,
  type DecisionRecord,
  type DecisionRequester,
  type DecisionService,
} from './decision/DecisionService.js';
import { MCP_DECISION_STORE_UNAVAILABLE } from './decision/decisionFeature.js';
import {
  DECISION_GUIDE_TOOL,
  DECISION_ITEM_TYPES,
  DECISION_REFERENCE_FIELDS,
  DECISION_REQUEST_LIMITS,
  checkDecisionAnswer,
  checkDecisionRequest,
  type DecisionRequestInvalid,
  type DecisionRequestTooLarge,
} from './decision/decisionRequestValidation.js';
import { decisionSkill, type DecisionSkill } from './decision/decisionSkill.js';
import { DECISION_EXPORT_THEMES } from './decision/decisionExportForm.js';
import type { DecisionExportWriter } from './decision/decisionExportWriter.js';
import { DECISION_TERMINAL_LANGS } from './decision/decisionTerminalText.js';

/** The languages the fixed texts of an exported file exist in. */
const DECISION_EXPORT_LANGS = DECISION_TERMINAL_LANGS;

type Rec = Record<string, unknown>;

/** The service calls the tools make; undefined while decisions.db cannot be opened. */
export type McpDecisionService = Pick<DecisionService, 'register' | 'get' | 'list' | 'cancel' | 'explanations' | 'explain' | 'exportHtml' | 'stageImportedResult' | 'ack' | 'revise' | 'search'>;

export interface McpDecisionControl {
  service(): McpDecisionService | undefined;
  /** Where the user's browser reaches the web server (createDecisionWebOrigin), never the MCP listener. */
  webOrigin(): string;
  /** Browser screens connected right now. */
  openClients(): number;
  // @req FR-DEC-001 AC-15
  /** Where buildergate.decision.export writes its file; without one the export is refused. */
  exportWriter?: DecisionExportWriter;
}

// @req IR-DEC-002 AC-1 AC-10
/** No tool waits for the user's answer, decides for the user or edits a request (design D-033). */
export const DECISION_REQUEST_TOOL = 'buildergate.decision.request';

// @req IR-DEC-004 AC-1
/** Adds an agent's answer to one item; the request itself is never changed (design D-094). */
export const DECISION_EXPLAIN_TOOL = 'buildergate.decision.explain';

// @req IR-DEC-007 AC-1
/** Writes a request as one HTML file into the calling session's folder, for sending to a person outside this BuilderGate. */
export const DECISION_EXPORT_TOOL = 'buildergate.decision.export';

// @req IR-DEC-007 AC-1
/** Stages the result text that came back from an exported file; the user applies it in the decision window. */
export const DECISION_IMPORT_TOOL = 'buildergate.decision.import';

// @req FR-DEC-022 AC-1
/** Marks a decided request applied once the agent has acted on it; nothing about the decision itself changes. */
export const DECISION_ACK_TOOL = 'buildergate.decision.ack';

// @req FR-DEC-023 AC-1
/** Changes a pending request in place, keeping the user's draft; the user sees what changed. */
export const DECISION_REVISE_TOOL = 'buildergate.decision.revise';

// @req FR-DEC-024 AC-1
/** Finds earlier requests and their explanation conversations by content, so an agent need not ask the same again. */
export const DECISION_SEARCH_TOOL = 'buildergate.decision.search';

export const MCP_DECISION_TOOL_NAMES = [
  DECISION_REQUEST_TOOL,
  'buildergate.decision.get',
  'buildergate.decision.list',
  'buildergate.decision.cancel',
  DECISION_GUIDE_TOOL,
  DECISION_EXPLAIN_TOOL,
  DECISION_EXPORT_TOOL,
  DECISION_IMPORT_TOOL,
  DECISION_ACK_TOOL,
  DECISION_REVISE_TOOL,
  DECISION_SEARCH_TOOL,
] as const;

export type McpDecisionToolName = typeof MCP_DECISION_TOOL_NAMES[number];

const idProperty = { type: 'string', description: 'The decision request id, like DR-0042.' };
const text = { type: 'string' };
const markdown = { type: 'string', maxLength: DECISION_REQUEST_LIMITS.markdownCharacters, description: 'Markdown: GFM tables and mermaid code blocks; raw HTML shows as text.' };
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
    options: { type: 'array', minItems: DECISION_REQUEST_LIMITS.minOptions, maxItems: DECISION_REQUEST_LIMITS.optionsPerItem, items: optionSchema },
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
      backgroundHtml: {
        type: 'string',
        description: `Optional background as HTML (tables, diagrams, styles), shown below the markdown background in an isolated frame with no network; at most ${DECISION_REQUEST_LIMITS.backgroundHtmlBytes} UTF-8 bytes. Its scripts run only after the user allows them.`,
      },
      references: referencesSchema,
      items: { type: 'array', minItems: 1, maxItems: DECISION_REQUEST_LIMITS.items, items: itemSchema },
      replaces: { ...idProperty, description: 'The id of an earlier request this one replaces.' },
      followUp: {
        type: 'string',
        maxLength: DECISION_REQUEST_LIMITS.followUpCharacters,
        description: `Optional: what you will do once the decision arrives, in one plain sentence; at most ${DECISION_REQUEST_LIMITS.followUpCharacters} characters.`,
      },
    },
    required: ['title', 'items'],
    additionalProperties: false,
  },
  // @req FR-DEC-023 AC-15
  'buildergate.decision.get': {
    type: 'object',
    properties: {
      id: idProperty,
      includeVersions: { type: 'boolean', description: 'true adds every stored revise of the request with its reason and time.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  'buildergate.decision.list': {
    type: 'object',
    properties: { status: { type: 'string', enum: [...DECISION_LIST_FILTERS] } },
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
  // @req IR-DEC-007 AC-1
  [DECISION_EXPORT_TOOL]: {
    type: 'object',
    properties: {
      id: idProperty,
      lang: { type: 'string', enum: [...DECISION_EXPORT_LANGS], description: 'Language of the fixed texts of the file. Omitted, the language of the request.' },
      theme: { type: 'string', enum: [...DECISION_EXPORT_THEMES], description: 'Colours of the file (light when omitted).' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  // @req IR-DEC-007 AC-1 AC-11
  [DECISION_IMPORT_TOOL]: {
    type: 'object',
    properties: {
      id: idProperty,
      result: { type: 'string', description: 'The result text copied from the exported file, with its last BGDR line.' },
    },
    required: ['id', 'result'],
    additionalProperties: false,
  },
  // @req FR-DEC-022 AC-1 AC-4
  [DECISION_ACK_TOOL]: {
    type: 'object',
    properties: {
      id: idProperty,
      note: { type: 'string', maxLength: DECISION_ACK_NOTE_MAX_CHARS, description: 'Optional one line saying what you did, at most 200 characters.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  // @req FR-DEC-023 AC-1 AC-5 AC-9
  [DECISION_REVISE_TOOL]: {
    type: 'object',
    properties: {
      id: idProperty,
      reason: { type: 'string', maxLength: DECISION_REVISE_REASON_MAX_CHARS, description: 'One line saying why the request changed, at most 200 characters; the user sees it.' },
      operations: {
        type: 'array',
        minItems: 1,
        description: 'Applied in order. {op:"addOptions", item, options}, {op:"editOption", item, option, set}, {op:"removeOption", item, option}, '
          + '{op:"addItems", items}, {op:"editItem", item, set}, {op:"editBackground", background}. item is the item number from 1, option an option key; '
          + 'set takes label, description, pros, cons, recommended, recommendReason for an option and question, detail for an item, null removing one.',
        items: { type: 'object' },
      },
      explanation: {
        type: 'object',
        properties: { question: { type: 'string' }, seq: { type: 'integer', minimum: 1 } },
        required: ['question', 'seq'],
        additionalProperties: false,
        description: 'The explanation answer this revise came from, like {question:"Q2", seq:1}.',
      },
    },
    required: ['id', 'reason', 'operations'],
    additionalProperties: false,
  },
  // @req FR-DEC-024 AC-1 AC-2
  [DECISION_SEARCH_TOOL]: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Words to find in titles, backgrounds, items, options, answers, notes and explanation conversations.' },
      status: { type: 'string', enum: [...DECISION_STATUSES] },
      requesterSessionKey: { type: 'string', description: 'Only requests registered by this session.' },
      workspace: { type: 'string', description: 'Only requests of this workspace id; without it every workspace and the requests with none.' },
      since: { type: 'string', description: 'ISO 8601 date-time with a zone: registered at or after it.' },
      until: { type: 'string', description: 'ISO 8601 date-time with a zone: registered before it.' },
      limit: { type: 'integer', minimum: 1, maximum: DECISION_SEARCH_LIMIT_MAX, default: DECISION_SEARCH_LIMIT_DEFAULT },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

export const MCP_DECISION_TOOL_DESCRIPTIONS: Record<McpDecisionToolName, string> = {
  [DECISION_REQUEST_TOOL]: 'Ask the user to decide in the BuilderGate decision window instead of asking in the terminal; '
    + 'it returns at once with the request id and its address and does not wait. In a new session read buildergate.decision.guide first. '
    + 'The user\'s answer arrives later as input typed into this session\'s terminal. '
    + 'When you can, write the background as backgroundHtml with tables and diagrams.',
  'buildergate.decision.get': 'Read a decision request by id: the original request as sent, its status and the user\'s answers. '
    + 'Use it to re-read a request after compaction or from another session.',
  'buildergate.decision.list': 'List decision requests by status (pending by default), longest wait first, as summary rows without request bodies.',
  'buildergate.decision.cancel': 'Withdraw a pending decision request by id when the question no longer applies. A decided request cannot be withdrawn.',
  [DECISION_GUIDE_TOOL]: 'Return the guide to writing decision requests: when to ask, the request format, markdown and mermaid rules and examples. No arguments.',
  [DECISION_EXPLAIN_TOOL]: 'Answer the user\'s question about one item of a decision request with markdown, which is added to that item without changing the request. '
    + 'Name the question id from the prompt, like Q2.',
  // @req IR-DEC-007 AC-12
  [DECISION_EXPORT_TOOL]: 'Write a decision request as one HTML file when the person who should decide cannot open this BuilderGate. '
    + 'The returned path is a copy to send to that person; the request stays here and nothing in it changes.',
  [DECISION_IMPORT_TOOL]: 'Hand in the result text that came back from an exported decision file. '
    + 'It only stages the result: the user reviews it in the decision window and decides there.',
  // @req FR-DEC-022 AC-1 AC-7
  [DECISION_ACK_TOOL]: 'Mark a decided request as applied after you have acted on the user\'s decision, with an optional one-line note. '
    + 'Only the session that asked or received the result may mark it. buildergate.decision.list with status unapplied lists the ones still to apply.',
  // @req FR-DEC-023 AC-1 AC-10
  [DECISION_REVISE_TOOL]: 'Change your own pending decision request in place instead of replacing it: add or edit options and items, remove an option nobody chose, '
    + 'or edit the background. Keys, order and item types stay; the user keeps the answers given so far and sees what changed and your reason.',
  // @req FR-DEC-024 AC-1
  [DECISION_SEARCH_TOOL]: 'Search earlier decision requests and their explanation conversations by content before asking something similar again. '
    + 'Returns each request\'s id, title, status, a summary of its final answer and where the words matched; read one with buildergate.decision.get.',
};

// @req IR-DEC-007 AC-4
const DECISION_EXPORT_WARNING = 'The file holds the whole request: background, references and every option. Send it only to someone who may read all of it. '
  + 'Diagrams are in the file as mermaid source text, not drawn.';

// @req IR-DEC-007 AC-10
const DECISION_IMPORT_HINT = 'The result is staged, not applied: the user reviews it in the decision window and decides there. Do not act on it yet.';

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
  // @req SEC-DEC-001 AC-7
  [DECISION_EXPORT_TOOL]: 'mcp:decisions.read',
  [DECISION_IMPORT_TOOL]: 'mcp:decisions.write',
  // @req FR-DEC-022 AC-1
  [DECISION_ACK_TOOL]: 'mcp:decisions.write',
  // @req FR-DEC-023 AC-1
  [DECISION_REVISE_TOOL]: 'mcp:decisions.write',
  // @req FR-DEC-024 AC-1
  [DECISION_SEARCH_TOOL]: 'mcp:decisions.read',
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
    return await dispatch(control, service, name, args, requester);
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
): Rec | Promise<Rec> {
  switch (name) {
    case DECISION_REQUEST_TOOL:
      return request(control, service, args, requester);
    case 'buildergate.decision.get':
      return get(service, args);
    case 'buildergate.decision.list':
      return list(service, args, requester);
    case 'buildergate.decision.cancel':
      return cancel(service, args);
    case DECISION_EXPLAIN_TOOL:
      return explain(service, args, requester);
    case DECISION_EXPORT_TOOL:
      return exportFile(control, service, args, requester);
    case DECISION_IMPORT_TOOL:
      return importResult(service, args, requester);
    case DECISION_ACK_TOOL:
      return ack(service, args, requester);
    case DECISION_REVISE_TOOL:
      return revise(service, args, requester);
    case DECISION_SEARCH_TOOL:
      return search(service, args);
  }
}

// @req FR-DEC-024 AC-1
/** Not audited by id: the audit keeps no query text and no request text (SEC-DEC-001 AC-5). */
async function search(service: McpDecisionService, args: Rec): Promise<Rec> {
  const refused = unknownArgument(args, ['query', 'status', 'requesterSessionKey', 'workspace', 'since', 'until', 'limit']);
  if (refused) return refused;
  return { ...(await service.search(args)) };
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
// @req FR-DEC-023 AC-2 AC-11 AC-15
function get(service: McpDecisionService, args: Rec): Rec {
  if (!isId(args.id)) return idRequired();
  if (args.includeVersions !== undefined && typeof args.includeVersions !== 'boolean') return argumentInvalid('includeVersions', 'includeVersions must be true or false');
  const outcome = service.get(args.id, { includeVersions: args.includeVersions === true });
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
    // @req FR-DEC-022 AC-8
    appliedAt: decision.appliedAt,
    appliedNote: decision.appliedNote,
    requestVersion: decision.requestVersion,
    changes: decision.changes,
    ...(decision.versions === undefined ? {} : { versions: decision.versions }),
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
// @req FR-DEC-022 AC-7 AC-8
/** Summary rows, longest wait first, with no request body, answers or typed text; unapplied keeps to the calling session's. */
function list(service: McpDecisionService, args: Rec, requester: DecisionRequester): Rec {
  const listing = service.list(args.status ?? 'pending', requester.sessionKey);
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
      appliedAt: row.appliedAt,
      appliedNote: row.appliedNote,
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

type ExplainArguments = { ok: true; id: string; input: Omit<DecisionExplainInput, 'answerer'> };

// @req IR-DEC-004 AC-2 AC-6
/**
 * The explain arguments the service takes, or the first one that is malformed or over its size limit. The markdown and
 * references are held to the request limits (D-024) by the request validator, which names them as these arguments.
 */
function checkExplainArguments(args: Rec): ExplainArguments | DecisionRequestInvalid | DecisionRequestTooLarge {
  if (!isId(args.id)) return idRequired() as DecisionRequestInvalid;
  const { item, question, markdown, references } = args;
  if (typeof item !== 'number' && typeof item !== 'string') return explainInvalid('item', 'item is the item number (from 1) or the item key');
  if (question !== undefined && (typeof question !== 'string' || question === '')) return explainInvalid('question', 'question is a question id, like Q2');
  if (typeof markdown !== 'string' || markdown.trim() === '') return explainInvalid('markdown', 'markdown is required text');
  if (!isWellFormedUnicode(markdown)) return explainInvalid('markdown', 'markdown is not well-formed Unicode');
  const refused = checkDecisionAnswer({ markdown, references });
  if (refused) return refused;
  const cited = (references ?? []) as DecisionExplainReference[];
  for (const [index, reference] of cited.entries()) {
    const malformed = DECISION_REFERENCE_FIELDS.find((field) => typeof reference[field] === 'string' && !isWellFormedUnicode(reference[field] as string));
    if (malformed !== undefined) return explainInvalid(`references[${index}].${malformed}`, `${malformed} is not well-formed Unicode`);
  }
  return {
    ok: true,
    id: args.id,
    input: { item, markdown, ...(question === undefined ? {} : { question }), ...(references === undefined ? {} : { references: cited }) },
  };
}

const argumentInvalid = (path: string, reason: string): Rec => ({ ok: false, code: 'DECISION_INVALID', path, reason });

/** The first argument a closed schema does not name, as a refusal; undefined when there is none. */
const unknownArgument = (args: Rec, allowed: readonly string[]): Rec | undefined => {
  const extra = Object.keys(args).find((key) => !allowed.includes(key));
  return extra === undefined ? undefined : argumentInvalid(extra, `${extra} is not an argument of this tool`);
};

// @req IR-DEC-007 AC-2 AC-3 AC-4 AC-6 AC-9
// @req FR-DEC-001 AC-15
/**
 * Builds the file with the builder the window uses, with no diagrams (an MCP call has no browser to draw them, so
 * every mermaid block is source text) and the light theme unless one is asked for, and hands it to the injected
 * writer. The answer names where the copy is; the HTML itself never travels in it.
 */
async function exportFile(control: McpDecisionControl, service: McpDecisionService, args: Rec, requester: DecisionRequester): Promise<Rec> {
  if (!isId(args.id)) return idRequired();
  const refused = unknownArgument(args, ['id', 'lang', 'theme']);
  if (refused) return refused;
  const { lang, theme } = args;
  if (lang !== undefined && !(DECISION_EXPORT_LANGS as readonly unknown[]).includes(lang)) return argumentInvalid('lang', 'lang is en or ko');
  if (theme !== undefined && !(DECISION_EXPORT_THEMES as readonly unknown[]).includes(theme)) return argumentInvalid('theme', 'theme is light or dark');
  const exported = service.exportHtml(args.id, { theme: theme ?? 'light', lang, diagrams: [] });
  if (!exported.ok) return exported;
  const { decision, file } = exported;
  if (!control.exportWriter) return { ok: false, code: 'DECISION_EXPORT_NO_FOLDER', reason: 'this server has no folder to write an exported file into' };
  const written = await control.exportWriter.write({ sessionKey: requester.sessionKey, fileName: file.fileName, html: file.html });
  if (!written.ok) return written;
  return {
    ok: true,
    id: decision.id,
    status: decision.status,
    path: written.path,
    relativePath: written.relativePath,
    fileName: file.fileName,
    bytes: written.bytes,
    documentHash: decision.docHash,
    diagrams: file.diagrams,
    warning: DECISION_EXPORT_WARNING,
  };
}

// @req IR-DEC-007 AC-10 AC-11
// @req SEC-DEC-003 AC-12
/**
 * Stages the result as the calling session. It cannot fill the form or decide: the user does both in the window. Over
 * a result the user staged or filled it is refused with the current state, as for a request that is not pending.
 */
function importResult(service: McpDecisionService, args: Rec, requester: DecisionRequester): Rec {
  if (!isId(args.id)) return idRequired();
  const refused = unknownArgument(args, ['id', 'result']);
  if (refused) return refused;
  if (typeof args.result !== 'string') return argumentInvalid('result', 'result is the result text copied from the exported file');
  if (requester.sessionKey === DECISION_IMPORT_BY_USER) return REQUESTER_REQUIRED;
  const staged = service.stageImportedResult(args.id, args.result, requester.sessionKey, requester.alias);
  if (staged.ok) {
    return { ok: true, id: staged.decision.id, status: staged.decision.status, staged: true, decidedBy: staged.decidedBy, checks: staged.checks, hint: DECISION_IMPORT_HINT };
  }
  if (staged.code !== 'DECISION_STATE_CONFLICT') return staged;
  return {
    ok: false,
    code: staged.code,
    message: `The result was not staged: ${staged.decision.id} is ${staged.decision.status}${staged.decision.status === 'pending' ? ' and the user already holds a result for it' : ''}.`,
    ...stateOf(staged.decision),
  };
}

// @req FR-DEC-022 AC-1 AC-2 AC-3 AC-4
// @req SEC-DEC-001 AC-5
/**
 * Marks the request applied as the calling session. The note is checked by the service and named as the note argument
 * when refused; a request that is not decided is refused with its current state. The audit keeps the id only.
 */
function ack(service: McpDecisionService, args: Rec, requester: DecisionRequester): Rec {
  if (!isId(args.id)) return idRequired();
  const refused = unknownArgument(args, ['id', 'note']);
  if (refused) return refused;
  const outcome = service.ack(args.id, { note: args.note }, { sessionKey: requester.sessionKey });
  if (outcome.ok) return { ok: true, ...stateOf(outcome.decision), appliedAt: outcome.decision.appliedAt, appliedNote: outcome.decision.appliedNote };
  if (outcome.code === 'DECISION_INVALID') return { ...outcome, path: 'note' };
  if (outcome.code === 'DECISION_NOT_PERMITTED') {
    return { ...outcome, message: `Only the session that asked for ${outcome.id} or received its result may mark it applied.` };
  }
  if (outcome.code !== 'DECISION_STATE_CONFLICT') return outcome;
  return {
    ok: false,
    code: outcome.code,
    message: `Only a decided request can be marked applied; ${outcome.decision.id} is ${outcome.decision.status}.`,
    ...stateOf(outcome.decision),
  };
}

// @req FR-DEC-023 AC-1 AC-3 AC-5 AC-9
/**
 * Revises the request as the calling session, which must be the one that asked. A refused change names its argument;
 * a request that is not pending, or has a staged result waiting, is refused with its current state. The audit keeps the id only.
 */
function revise(service: McpDecisionService, args: Rec, requester: DecisionRequester): Rec {
  if (!isId(args.id)) return idRequired();
  const refused = unknownArgument(args, ['id', 'reason', 'operations', 'explanation']);
  if (refused) return refused;
  const outcome = service.revise(args.id, { reason: args.reason, operations: args.operations, explanation: args.explanation }, { sessionKey: requester.sessionKey });
  if (outcome.ok) return { ok: true, ...stateOf(outcome.decision), requestVersion: outcome.decision.requestVersion };
  if (outcome.code === 'DECISION_NOT_PERMITTED') return { ...outcome, message: `Only the session that asked for ${outcome.id} may revise it.` };
  if (outcome.code !== 'DECISION_STATE_CONFLICT') return outcome;
  return {
    ok: false,
    code: outcome.code,
    message: `Only a pending request with no staged result can be revised; ${outcome.decision.id} is ${outcome.decision.status}.`,
    ...stateOf(outcome.decision),
  };
}

// @req SEC-DEC-001 AC-9
// @req FR-DEC-023 AC-1
const AUDITED_BY_ID: ReadonlySet<McpDecisionToolName> = new Set([
  DECISION_REQUEST_TOOL, 'buildergate.decision.get', 'buildergate.decision.cancel', DECISION_EXPLAIN_TOOL, DECISION_EXPORT_TOOL, DECISION_IMPORT_TOOL, DECISION_ACK_TOOL,
  DECISION_REVISE_TOOL,
]);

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
