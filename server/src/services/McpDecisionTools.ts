// IR-DEC-002: decision requests over MCP. Every call goes through DecisionService, so a request made here passes the
// same rules as one made anywhere else; a failure is the answer {ok:false, code}, never a throw (design D-017).
import type { DecisionRequester, DecisionService } from './decision/DecisionService.js';
import { MCP_DECISION_STORE_UNAVAILABLE } from './decision/decisionFeature.js';
import { DECISION_GUIDE_TOOL, DECISION_ITEM_TYPES, checkDecisionRequest } from './decision/decisionRequestValidation.js';

type Rec = Record<string, unknown>;

/** The service calls the tools make; undefined while decisions.db cannot be opened. */
export type McpDecisionService = Pick<DecisionService, 'register' | 'get'>;

export interface McpDecisionControl {
  service(): McpDecisionService | undefined;
  /** Where the user's browser reaches the web server (createDecisionWebOrigin), never the MCP listener. */
  webOrigin(): string;
  /** Browser screens connected right now. */
  openClients(): number;
}

// @req IR-DEC-002 AC-1 AC-10
/** No tool waits for the user's answer, decides for the user or edits a request (design D-033). */
export const MCP_DECISION_TOOL_NAMES = [
  'buildergate.decision.request',
  'buildergate.decision.get',
  'buildergate.decision.list',
  'buildergate.decision.cancel',
  DECISION_GUIDE_TOOL,
] as const;

export type McpDecisionToolName = typeof MCP_DECISION_TOOL_NAMES[number];

const idProperty = { type: 'string', description: 'The decision request id, like DR-0042.' };
const text = { type: 'string' };
const markdown = { type: 'string', maxLength: 20000, description: 'Markdown: GFM tables and mermaid code blocks; raw HTML shows as text.' };
const textList = { type: 'array', items: text };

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
  'buildergate.decision.request': {
    type: 'object',
    properties: {
      title: text,
      lang: { type: 'string', description: 'Language of the request text, like en or ko.' },
      background: markdown,
      references: {
        type: 'array',
        items: {
          type: 'object',
          properties: { key: text, title: text, body: markdown, source: text },
          required: ['key'],
          additionalProperties: false,
        },
      },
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
    properties: { id: idProperty, reason: text },
    required: ['id'],
    additionalProperties: false,
  },
  [DECISION_GUIDE_TOOL]: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
};

export const MCP_DECISION_TOOL_DESCRIPTIONS: Record<McpDecisionToolName, string> = {
  'buildergate.decision.request': 'Ask the user to decide in the BuilderGate decision window instead of asking in the terminal; '
    + 'it returns at once with the request id and its address and does not wait. In a new session read buildergate.decision.guide first. '
    + 'The user\'s answer arrives later as input typed into this session\'s terminal.',
  'buildergate.decision.get': 'Read a decision request by id: the original request as sent, its status and the user\'s answers. '
    + 'Use it to re-read a request after compaction or from another session.',
  'buildergate.decision.list': 'List decision requests by status (pending by default), longest wait first, as summary rows without request bodies.',
  'buildergate.decision.cancel': 'Withdraw a pending decision request by id when the question no longer applies. A decided request cannot be withdrawn.',
  [DECISION_GUIDE_TOOL]: 'Return the guide to writing decision requests: when to ask, the request format, markdown and mermaid rules and examples. No arguments.',
};

/** Tells the agent not to wait in the terminal and where the original is. */
const DECISION_REQUEST_HINT = 'The user\'s answer will arrive as input typed into this session\'s terminal; do not wait for it here. '
  + 'Re-read the original request with buildergate.decision.get and this id.';

export function isMcpDecisionTool(name: string): name is McpDecisionToolName {
  return (MCP_DECISION_TOOL_NAMES as readonly string[]).includes(name);
}

// @req IR-DEC-002 AC-2
/** requester: the session the connection is bound to, resolved by the caller; never taken from the arguments. */
export async function callMcpDecisionTool(
  control: McpDecisionControl | undefined,
  name: McpDecisionToolName,
  args: Rec,
  requester: DecisionRequester | undefined,
): Promise<Rec> {
  const service = control?.service();
  if (!control || !service) return { ok: false, code: MCP_DECISION_STORE_UNAVAILABLE };
  try {
    return dispatch(control, service, name, args, requester);
  } catch (error) {
    return { ok: false, code: 'MCP_CONTROL_ERROR', message: error instanceof Error ? error.message : String(error) };
  }
}

function dispatch(control: McpDecisionControl, service: McpDecisionService, name: McpDecisionToolName, args: Rec, requester: DecisionRequester | undefined): Rec {
  switch (name) {
    case 'buildergate.decision.request':
      return request(control, service, args, requester);
    case 'buildergate.decision.get':
      return get(service, args);
    default:
      return { ok: false, code: 'DECISION_TOOL_NOT_READY', message: `${name} is not available on this server yet.` };
  }
}

// @req IR-DEC-002 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8 AC-9
function request(control: McpDecisionControl, service: McpDecisionService, args: Rec, requester: DecisionRequester | undefined): Rec {
  if (!requester) return { ok: false, code: 'DECISION_REQUESTER_REQUIRED', message: 'This MCP connection is not tied to a BuilderGate session, so there is no terminal to type the answer into.' };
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

// @req IR-DEC-002 AC-12
function get(service: McpDecisionService, args: Rec): Rec {
  if (typeof args.id !== 'string' || args.id === '') {
    return { ok: false, code: 'DECISION_INVALID', path: 'id', reason: 'id is required text, like DR-0042', guide: DECISION_GUIDE_TOOL };
  }
  const outcome = service.get(args.id);
  if (!outcome.ok) return outcome;
  const { decision } = outcome;
  return { ok: true, id: decision.id, status: decision.status, revision: decision.revision, request: decision.request, urlPath: decision.urlPath };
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

// @req IR-DEC-002 AC-7
/** Wraps the web auth check so that only a request it lets through moves the remembered origin. */
export function rememberAuthenticatedOrigin<Req extends WebRequest, Res>(
  check: (req: Req, res: Res, next: () => void) => void,
  origin: { remember(request: { protocol: string; host?: string }): void },
): (req: Req, res: Res, next: () => void) => void {
  return (req, res, next) => check(req, res, () => {
    origin.remember({ protocol: req.protocol, host: req.get('host') });
    next();
  });
}

// @req IR-DEC-002 AC-6
/** The browser screens connected at this moment, from the WebSocket router; 0 before it exists. */
export function connectedScreenCount(router: { getObservabilitySnapshot(): { connectedClients: number } } | undefined): number {
  return router?.getObservabilitySnapshot().connectedClients ?? 0;
}
