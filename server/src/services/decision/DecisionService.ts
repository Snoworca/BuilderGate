// FR-DEC-001: the one owner of the decision request rules. REST routes and MCP tools call it and keep no
// rule of their own, so the same input through either leaves the same stored state.
import { inTransaction, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import { formatDecisionResult, formatExplanationPrompt, frameLangOf, type DecisionDecider, type DecisionResultAnswer, type DecisionResultSource, type DecisionWithdrawnQuestion } from './decisionTerminalText.js';
import { isFilledText, isLongerThan, textOf, textOrNull } from './decisionRequestText.js';
import {
  applyDecisionRevise,
  checkDecisionRequest,
  decisionChanges,
  decisionInvalidAt,
  type DecisionBodyChange,
  type DecisionRequestInvalid,
  type DecisionRequestTooLarge,
} from './decisionRequestValidation.js';
import { decisionExportLang, type DecisionExportTheme } from './decisionExportForm.js';
import { DECISION_EXPORT_MAX_BYTES, buildDecisionExportHtml, type DecisionExportDiagram, type DecisionExportFile } from './decisionExportHtml.js';
import { parseDecisionResultText } from './decisionResultCodec.js';
import { randomUUID } from 'node:crypto';
import {
  DecisionBatches,
  decisionBatchChoice,
  type DecisionBatchAction,
  type DecisionBatchDeliveryFacts,
  type DecisionBatchExclusion,
  type DecisionBatchView,
} from './decisionBatchDelivery.js';
import {
  DECISION_CANCELLABLE_REVISION,
  DecisionDelivery,
  decisionDeliveryAccepts,
  decisionDeliveryActions,
  type DecisionDeliveryQueue,
  type DecisionDeliveryView,
  type DecisionExplanationAction,
  type DecisionHoldReason,
  type DecisionPaster,
  type DecisionTerminal,
} from './decisionDelivery.js';
import {
  DECISION_ANSWER_VIAS,
  DECISION_FORM_TYPES,
  DECISION_STATUSES,
  DECISION_APPLIED_CLEARED,
  decisionBodyHash,
  getDecisionAppliedMark,
  countDecisionSearchParts,
  getDecisionRequest,
  getDecisionDeliveredRevision,
  getDecisionSearchParts,
  getDecisionRequestJson,
  getDecisionSupersededBy,
  getDecisionUiLang,
  getDecisionVersionState,
  insertDecisionRequest,
  isWellFormedUnicode,
  listDecisionAnswers,
  listDecisionAppliedMarks,
  listDecisionExplanationTexts,
  listDecisionRequestIdsWithoutSearchParts,
  listDecisionRequests,
  listDecisionSearchParts,
  listDecisionSearchScopeKeys,
  listDecisionVersions,
  listUnappliedDecisionRequests,
  markDecisionVersionSeen,
  NOT_APPLIED,
  reviseDecisionBody,
  rewriteDecisionSearchParts,
  writeDecisionAnswers,
  type DecisionAppliedMark,
  type DecisionAnswerInput,
  type DecisionAnswerRecord,
  type DecisionAnswerVia,
  type DecisionFormType,
  type DecisionRequestRecord,
  type DecisionStatus,
} from './decisionDatabase.js';
import {
  DECISION_SEARCH_LIMIT_DEFAULT,
  DECISION_SEARCH_LIMIT_MAX,
  DECISION_SEARCH_SUMMARY_MAX,
  decisionSearchExcerpt,
  decisionSearchParts,
  firstCodePoints,
  groupDecisionParts,
  substringScore,
  type DecisionIndexAnswer,
  type DecisionSearchIndex,
  type DecisionSearchResult,
  type RankedDecisionPart,
} from './decisionSearch.js';

// The boundaries the service owns (AC-2): the feature passes the real ones, tests pass their own. The database,
// in memory for tests, is also the store of the request bodies (DR-DEC-001 AC-4).

export interface DecisionClock {
  now(): Date;
}

export type { DecisionPaster, DecisionTerminal } from './decisionDelivery.js';

/** A change the screens are told apart from the rest: a new request (FR-DEC-009 AC-7 announces only those). */
export type DecisionChange = 'created';

/** Hears every change of a request, to tell the screens. */
export interface DecisionNotifier {
  changed(id: string, change?: DecisionChange): void;
}

/** Answers whether the tab of a session key is still open. */
export interface DecisionSessionDirectory {
  isOpen(sessionKey: string): boolean;
}

export interface DecisionServiceDeps {
  db: SqliteDatabase;
  clock: DecisionClock;
  paster: DecisionPaster;
  notifier: DecisionNotifier;
  sessions: DecisionSessionDirectory;
  /** What the target terminal shows (FR-DEC-006); without it nothing is typed and deliveries stay waiting. */
  terminal?: DecisionTerminal;
  /** FR-TGS-002 AC-6: the queue shared with other texts typed into sessions; its own when not given. */
  deliveryQueue?: DecisionDeliveryQueue;
  /** IR-DEC-008 AC-4: the waits of a batch between the results of one session; a timer when not given. */
  sleep?: (ms: number) => Promise<void>;
  /** FR-DEC-027 AC-6 AC-7: the search index; without it search answers by substring. */
  searchIndex?: DecisionSearchIndex;
}

/** Who asked: read from the caller's connection, never from the request body. */
export interface DecisionRequester {
  sessionKey: string;
  alias: string;
  tabId?: string | null;
  agentKind?: string | null;
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
}

export interface DecisionRegisterInput {
  /** The uploaded request JSON, stored verbatim. */
  body: string;
  requester: DecisionRequester;
  /** The earlier request this one replaces (replaces_id); it must exist. */
  replacesId?: string | null;
}

export interface DecisionDraftInput {
  answers?: readonly DecisionAnswerInput[];
  /** Left as it is when undefined. */
  overallNote?: string | null;
  /** The client's UI language; kept for the result text when it names a frame language, else ignored. */
  uiLang?: unknown;
  /** Submit only: Press Enter too, off unless true (FR-DEC-006 AC-2). */
  pressEnter?: unknown;
  /** Submit only: the revision of the decision the screen read; given, the submit is Decide again (FR-DEC-013 AC-2). */
  expectedRevision?: unknown;
  /** Submit only: the version of the request body the screen showed; a stale one is refused (FR-DEC-026 AC-14). */
  requestVersion?: unknown;
}

/** A delivery action of the decision window; Cancel and edit is cancelDelivery, Copy text needs no server. */
export interface DecisionDeliveryActionInput {
  action?: unknown;
  /** The session to type into, for choose-session. */
  sessionKey?: unknown;
}

export type DecisionDeliveryOutcome = { ok: true; decision: DecisionRecord; delivery: DecisionDeliveryView } | DecisionFailure;

// @req FR-DEC-025 AC-1 AC-4
/** What the agent says when it marks a decision applied: an optional one-line note. */
export interface DecisionAckInput {
  note?: unknown;
}

// @req FR-DEC-025 AC-4
/** The longest ack note, in characters (code points). */
export const DECISION_ACK_NOTE_MAX_CHARS = 200;

// @req IR-DEC-001 AC-4
/** Design D-117: the longest item note or overall note, in characters. */
export const DECISION_NOTE_MAX_CHARS = 2000;

// @req FR-DEC-012 AC-4
/** Design D-117: the longest explanation question, in characters. */
export const DECISION_QUESTION_MAX_CHARS = 1000;

// @req FR-DEC-001 AC-7
export const DECISION_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

// @req FR-DEC-001 AC-10
/** Design §6.3. decided goes back to pending only by cancel and edit of a waiting delivery (cancelDelivery). */
export const DECISION_STATUS_TRANSITIONS: Readonly<Record<DecisionStatus, readonly DecisionStatus[]>> = {
  pending: ['decided', 'cancelled', 'dismissed', 'superseded'],
  decided: ['pending'],
  cancelled: [],
  dismissed: [],
  superseded: [],
};

// @req FR-DEC-025 AC-7
/** unapplied: the decided requests without an applied mark, of the calling session when there is one. */
export const DECISION_LIST_FILTERS = [...DECISION_STATUSES, 'all', 'unapplied'] as const;
export type DecisionListFilter = (typeof DECISION_LIST_FILTERS)[number];

/** A list row: no request body, no answers, no typed text. */
export interface DecisionListRow extends Omit<DecisionRequestRecord, 'deliveredText'>, DecisionAppliedMark {
  itemCount: number;
  stale: boolean;
  requesterAlive: boolean;
  pendingQuestions: number;
  /** FR-DEC-008 AC-2: the items whose draft holds an answer: an option, written text or Decide later. */
  draftAnswered: number;
  /** FR-DEC-009 AC-1: the answered explanation questions not yet read (read_at NULL), the header dot. */
  unreadAnswers: number;
  /** IR-DEC-008 AC-1: the first hold reason of a waiting delivery; null otherwise. */
  deliveryReason: DecisionHoldReason | null;
  /** IR-DEC-008 AC-1: what Send all calls for this request, or null when it is not sent. */
  batchAction: DecisionBatchAction | null;
  /** IR-DEC-008 AC-1: why Send all leaves a waiting or failed delivery out; null when it is sent or not waiting. */
  batchExclusion: DecisionBatchExclusion | null;
}

// @req IR-DEC-008 AC-2
/** One waiting or failed delivery as the Send all confirm screen shows it. */
export interface DecisionBatchPlanItem {
  id: string;
  title: string;
  targetSessionKey: string | null;
  decidedAt: string | null;
  waitingSince: string | null;
  state: string;
  reason: DecisionHoldReason | null;
  failure: string | null;
  action: DecisionBatchAction | null;
  exclusion: DecisionBatchExclusion | null;
  /** The first line of the text delivery would type, without its indentation. */
  firstLine: string;
}

export type DecisionBatchOutcome = { ok: true; batch: DecisionBatchView } | DecisionFailure;

export interface DecisionRecord extends DecisionRequestRecord, DecisionAppliedMark {
  stale: boolean;
  /** The request that superseded this one; null unless this one is superseded (FR-DEC-013 AC-4). */
  replacedBy: string | null;
  requesterAlive: boolean;
  /** The original request as uploaded; null when it cannot be read. */
  request: unknown;
  /** Why the stored request body cannot be read; set on the answer of a dismiss or cancel that closed it anyway, and on the current state a DECISION_STATE_CONFLICT refusal carries. */
  documentUnavailable?: string;
  /** Revision 0. */
  draft: DecisionAnswerRecord[];
  /** The answers of the current revision; empty while nothing is decided. */
  answers: DecisionAnswerRecord[];
  /** The checked result waiting to be applied; null when none is staged and for every request that is not pending (FR-DEC-018 AC-13). */
  stagedImport: DecisionStagedImport | null;
  /** The version of the request body: 1 as registered, raised by every revise (FR-DEC-026 AC-2). */
  requestVersion: number;
  /** What the revises changed after the version the user has seen; empty when there is nothing new (FR-DEC-026 AC-11). */
  changes: DecisionBodyChange[];
  /** The reason of the latest revise while its changes are unseen, for the banner of the window; null otherwise (FR-DEC-026 AC-12). */
  reviseReason: string | null;
  /** Every stored revise, read only when asked for (FR-DEC-026 AC-15). */
  versions?: DecisionVersionEntry[];
}

// @req FR-DEC-026 AC-15
/** One stored revise of a request as a read shows it. */
export interface DecisionVersionEntry {
  version: number;
  reason: string;
  createdAt: string;
  questionId: string | null;
  answerSeq: number | null;
}

// @req FR-DEC-026 AC-1 AC-5 AC-9
/** A revise: why, the operations, and the explanation answer it came from when there is one. */
export interface DecisionReviseInput {
  reason?: unknown;
  operations?: unknown;
  explanation?: unknown;
}

// @req FR-DEC-026 AC-1 AC-3 AC-5 AC-8
export type DecisionReviseOutcome = DecisionOutcome | DecisionRequestInvalid | DecisionRequestTooLarge;

// @req FR-DEC-018 AC-10
/** A result that came back as a file and passed every check. It decides nothing: the user fills the form from it and presses Decide. */
export interface DecisionStagedImport {
  /** The name the file carries: text its writer typed, never a verified identity. */
  decidedBy: string;
  decidedAt: string;
  /** DECISION_IMPORT_BY_USER, or the session key of the MCP caller that staged it. */
  stagedBy: string;
  stagedByAlias: string | null;
  stagedAt: string;
  /** Whether the draft was filled from it. */
  filled: boolean;
  /** The text deciding these answers would type, built by the delivery formatter on the server (FR-DEC-007 AC-9). */
  previewText: string;
  answers: DecisionAnswerInput[];
}

/** stagedBy of a result the signed-in user staged in the decision window. */
export const DECISION_IMPORT_BY_USER = 'user';

export type DecisionFailure =
  | { ok: false; code: 'DECISION_NOT_FOUND'; id: string }
  | { ok: false; code: 'DECISION_INVALID'; reason: string }
  /** An answer names an option its item lacks, or takes a form its item type does not (IR-DEC-001 AC-4). */
  | { ok: false; code: 'DECISION_ANSWER_INVALID'; reason: string }
  /** An item note or the overall note is longer than DECISION_NOTE_MAX_CHARS (IR-DEC-001 AC-4). */
  | { ok: false; code: 'DECISION_NOTE_TOO_LONG'; reason: string }
  /** A text answer is longer than the maxLength of its stored item, in code points; nothing was stored (IR-DEC-001 AC-8). */
  | { ok: false; code: 'DECISION_TEXT_TOO_LONG'; reason: string }
  /** The request exists but its stored body (request_json) cannot be read; nothing was changed. */
  | { ok: false; code: 'DECISION_DOCUMENT_UNAVAILABLE'; id: string; reason: string }
  /** The change is not allowed from the state the request is in; decision is that state. */
  | { ok: false; code: 'DECISION_STATE_CONFLICT'; decision: DecisionRecord }
  /** Retry was offered, but the session the delivery types into is closed; nothing was changed (FR-DEC-006 AC-9). */
  | { ok: false; code: 'DECISION_TARGET_GONE'; id: string }
  /** An explanation question is longer than DECISION_QUESTION_MAX_CHARS; nothing was stored (FR-DEC-012 AC-4). */
  | { ok: false; code: 'DECISION_QUESTION_TOO_LONG'; reason: string }
  /** The item already has a question waiting for its answer; nothing was stored (FR-DEC-012 AC-2). */
  | { ok: false; code: 'DECISION_QUESTION_WAITING'; id: string; itemNo: number }
  /** A pasted result has no readable BGDR line; reason names which part (SEC-DEC-003 AC-10). */
  | { ok: false; code: 'DECISION_RESULT_UNREADABLE'; reason: string }
  /** A pasted result names another request; id is the request it names (FR-DEC-001 AC-13). */
  | { ok: false; code: 'DECISION_RESULT_OTHER_REQUEST'; id: string }
  /** A pasted result was written for another body of the request: its hash is not the stored docHash. */
  | { ok: false; code: 'DECISION_RESULT_STALE'; id: string }
  /** A pasted result is above DECISION_RESULT_MAX_BYTES; it was not decoded (IR-DEC-006 AC-11). */
  | { ok: false; code: 'DECISION_RESULT_TOO_LARGE'; reason: string }
  /** The exported file would be above DECISION_EXPORT_MAX_BYTES; nothing was answered or written (IR-DEC-006 AC-10). */
  | { ok: false; code: 'DECISION_EXPORT_TOO_LARGE'; id: string; bytes: number }
  /** The caller has no session folder the exported file could be written into. */
  | { ok: false; code: 'DECISION_EXPORT_NO_FOLDER'; reason: string }
  /** No batch of Send all has this id, or it was dropped after it ended (IR-DEC-008 AC-6). */
  | { ok: false; code: 'DECISION_BATCH_NOT_FOUND'; id: string }
  /** The ack caller is neither the session that asked nor the one the result went to; nothing changed (FR-DEC-025 AC-3). */
  | { ok: false; code: 'DECISION_NOT_PERMITTED'; id: string };

/** One thing checked on an imported result; the answers entry also counts the items it answers. */
export interface DecisionImportCheck {
  check: 'request' | 'document' | 'pending' | 'answers';
  ok: true;
  answered?: number;
  total?: number;
}

/** An imported result that passed every check; nothing was written. */
export type DecisionImportChecked =
  | { ok: true; decidedBy: string; decidedAt: string; answers: DecisionAnswerInput[]; overallNote: string | null; checks: DecisionImportCheck[] }
  | DecisionFailure;

/** A staged result with the request as it now is. */
export type DecisionStagedOutcome =
  | { ok: true; decision: DecisionRecord; decidedBy: string; decidedAt: string; checks: DecisionImportCheck[] }
  | DecisionFailure;

/** What an export is built with; every field is checked by the service. */
export interface DecisionExportOptions {
  /** light or dark; light when absent. */
  theme?: unknown;
  /** The language of the fixed strings; without one the request lang, then the stored ui_lang, then en. */
  lang?: unknown;
  /** The diagrams the browser drew: [{sourceHash, svg}]. */
  diagrams?: unknown;
}

export type DecisionExportOutcome = { ok: true; decision: DecisionRecord; file: DecisionExportFile } | DecisionFailure;

export type DecisionOutcome = { ok: true; decision: DecisionRecord } | DecisionFailure;

/** One answer to an explanation question; a further answer is the next seq, the earlier ones kept. */
export interface DecisionExplanationAnswerRecord {
  seq: number;
  body: string;
  answeredAt: string;
  answeredBySessionKey: string | null;
  answeredByAlias: string | null;
}

/** An explanation question of one item, with every answer body given to it. */
export interface DecisionExplanationRecord {
  id: string;
  itemNo: number;
  question: string;
  state: string;
  askedAt: string | null;
  deliveryState: string;
  answers: DecisionExplanationAnswerRecord[];
}

/** A reference an agent cites in an explanation answer; checked for shape and size by the caller. */
export interface DecisionExplainReference {
  key: string;
  title?: string;
  body?: string;
  source?: string;
}

/** An agent's explanation for one item: the arguments of buildergate.decision.explain, checked for shape and size. */
export interface DecisionExplainInput {
  /** The item number (from 1) or the item key. */
  item: unknown;
  /** The question answered; without it the item's oldest waiting question, else a new unprompted note. */
  question?: string;
  markdown: string;
  references?: readonly DecisionExplainReference[];
  /** The session the answer came from. */
  answerer: Pick<DecisionRequester, 'sessionKey' | 'alias'>;
}

/** FR-DEC-012: an explanation question as the decision window shows it, with its delivery. */
export interface DecisionExplanationView extends DecisionExplanationRecord {
  /** The session the question goes to, and went to once delivered. */
  targetSessionKey: string | null;
  deliveredAt: string | null;
  /** When the user saw its answers; null while an answer is unread. */
  readAt: string | null;
  reasons: DecisionHoldReason[];
  actions: DecisionExplanationAction[];
  /** The prompt as typed once delivered, else as it would be typed: what Copy text copies. */
  text: string | null;
}

/** The arguments of asking for an explanation (POST /api/decisions/:id/items/:n/explanations). */
export interface DecisionAskInput {
  /** The user's question; empty or absent asks for the whole item. */
  question?: unknown;
  /** The client's UI language, kept for the prompt frame as for the result text. */
  uiLang?: unknown;
  /** The session to ask instead of the requester's, chosen in the target picker. */
  sessionKey?: unknown;
}

/** An action on one explanation question (POST /api/decisions/:id/explanations/:q). */
export interface DecisionExplanationActionInput {
  action?: unknown;
  /** The session to type into, for choose-session. */
  sessionKey?: unknown;
}

export type DecisionExplanationsOutcome = { ok: true; explanations: DecisionExplanationView[] } | DecisionFailure;
export type DecisionAskOutcome = { ok: true; questionId: string; explanations: DecisionExplanationView[] } | DecisionFailure;

export type DecisionExplainOutcome =
  | { ok: true; decision: DecisionRecord; question: string; seq: number; state: string }
  | Extract<DecisionFailure, { code: 'DECISION_NOT_FOUND' | 'DECISION_INVALID' | 'DECISION_DOCUMENT_UNAVAILABLE' }>;

export type DecisionListing =
  | { ok: true; decisions: DecisionListRow[] }
  | Extract<DecisionFailure, { code: 'DECISION_INVALID' }>;

/** FR-DEC-027 AC-1: the input of buildergate.decision.search. */
export interface DecisionSearchInput {
  query?: unknown;
  status?: unknown;
  requesterSessionKey?: unknown;
  workspace?: unknown;
  since?: unknown;
  until?: unknown;
  limit?: unknown;
}

export type DecisionSearchOutcome =
  | { ok: true; mode: 'index' | 'substring'; requests: DecisionSearchResult[] }
  | { ok: false; code: 'DECISION_INVALID'; path: string; reason: string };

export type DecisionRegistration =
  | { ok: true; decision: DecisionRecord; duplicateOf: string | null }
  | Extract<DecisionFailure, { code: 'DECISION_INVALID' | 'DECISION_DOCUMENT_UNAVAILABLE' | 'DECISION_NOT_FOUND' }>;

type DocumentUnavailable = Extract<DecisionFailure, { code: 'DECISION_DOCUMENT_UNAVAILABLE' }>;
/** The parsed request document, read before a change so the answer matches what the change committed. */
type RequestDocument = { ok: true; request: unknown; unavailable?: string } | DocumentUnavailable;

/** closesWithoutDocument: the change needs no request content, so a lost document must not keep the request open. */
type TransitionRule = { set?: string; setParams?: unknown[]; where?: string; whereParams?: unknown[]; closesWithoutDocument?: boolean };

/** overall_note stays as it is unless the input names one, ui_lang unless the input names a frame language; parameters from draftFieldParams. */
const KEEP_OR_SET_DRAFT_FIELDS = `overall_note = CASE WHEN ? THEN ? ELSE overall_note END,
  ui_lang = COALESCE(?, ui_lang)`;
// @req FR-DEC-005 AC-2
const draftFieldParams = (input: DecisionDraftInput): [number, string | null, string | null] =>
  [...(input.overallNote === undefined ? [0, null] as const : [1, input.overallNote] as const), frameLangOf(input.uiLang) ?? null];

// @req FR-DEC-001 AC-3
// @req FR-DEC-013 AC-2
// @req FR-DEC-006 AC-2: Enter unless the submit turned it off.
/** What deciding sets, for a submit and a correction alike: a new revision, decided now, waiting to be typed; parameters from decideParams. */
const DECIDE_FIELDS = `revision = revision + 1, decided_at = ?, delivery_state = 'waiting', delivery_enter = ?, ${KEEP_OR_SET_DRAFT_FIELDS}`;
const decideParams = (at: string, input: DecisionDraftInput): unknown[] => [at, input.pressEnter === false ? 0 : 1, ...draftFieldParams(input)];

// @req FR-DEC-018 AC-12
/** SET of a decision made without a filled result: a request that already names a decider now differs from that result. */
const DECIDER_CHANGED = 'decided_by_changed = CASE WHEN decided_by_name IS NULL THEN NULL ELSE 1 END';

/** One answer of a staged result, every field present. */
type StagedAnswer = Required<Omit<DecisionAnswerInput, 'itemKey'>> & { itemKey: string | null };
/** What decision_imports.result_json holds: the checked answers and the overall note of the result. */
type StagedResult = { answers: StagedAnswer[]; overallNote: string | null };
type StagedRow = Omit<DecisionStagedImport, 'previewText' | 'answers'> & { result: StagedResult };

// @req FR-DEC-005 AC-7 AC-8
/** The agent session that staged a result through MCP, by its alias or else its session key; undefined when the user staged it. */
function stagingAgentOf(staged: Pick<StagedRow, 'stagedBy' | 'stagedByAlias'>): string | undefined {
  if (staged.stagedBy === DECISION_IMPORT_BY_USER) return undefined;
  return isFilledText(staged.stagedByAlias) ? staged.stagedByAlias : staged.stagedBy;
}

// @req FR-DEC-005 AC-7 AC-8
/** The decider line data of a staged result: the name it carries and who handed it in. */
function deciderOfStaged(staged: StagedRow, changed: boolean): DecisionDecider {
  const agent = stagingAgentOf(staged);
  return { name: staged.decidedBy, changed, ...(agent === undefined ? {} : { agent }) };
}

const stagedAnswer = (answer: DecisionAnswerInput): StagedAnswer => ({
  itemNo: answer.itemNo, itemKey: answer.itemKey ?? null, selectedOptionKeys: [...answer.selectedOptionKeys],
  otherText: answer.otherText ?? null, text: answer.text ?? null, note: answer.note ?? null, via: answer.via ?? 'user',
});

const textOrEmpty = (value: unknown): string => (typeof value === 'string' ? value : '');

type ComparedAnswer = Pick<DecisionAnswerInput, 'itemNo' | 'selectedOptionKeys' | 'otherText' | 'text' | 'note' | 'via'>;
const EMPTY_ANSWER_MARK = JSON.stringify([[], '', '', '', 'user']);

/** An answer as compared between a draft and a staged result; undefined for an item left empty. */
const answerMark = (answer: ComparedAnswer): string | undefined => {
  const mark = [[...answer.selectedOptionKeys].sort(), textOrEmpty(answer.otherText), textOrEmpty(answer.text), textOrEmpty(answer.note), answer.via ?? 'user'];
  return JSON.stringify(mark) === EMPTY_ANSWER_MARK ? undefined : JSON.stringify([answer.itemNo, ...mark]);
};

const sameAnswers = (left: readonly ComparedAnswer[], right: readonly ComparedAnswer[]): boolean => {
  const marks = (answers: readonly ComparedAnswer[]): string => JSON.stringify(answers.map(answerMark).filter((mark) => mark !== undefined).sort());
  return marks(left) === marks(right);
};

/** WHERE condition of a change allowed only while the request is pending. */
const PENDING_ONLY = "status = 'pending'";

// @req FR-DEC-013 AC-2
/** WHERE condition of Decide again: a decided request at the expected revision (the one parameter) whose delivery ended. */
const CORRECTABLE = "status = 'decided' AND revision = ? AND delivery_state IN ('delivered', 'recorded')";

// @req FR-DEC-025 AC-1 AC-2
/** A request the agent may mark applied: decided, its delivery in any state. */
const ACKABLE = "status = 'decided' AND delivery_state IN ('waiting', 'failed', 'delivered', 'recorded')";
/** CORRECTABLE as a test of a row already read. */
const isCorrectable = (row: Pick<DecisionRequestRecord, 'status' | 'revision' | 'deliveryState'>, expected: number): boolean =>
  row.status === 'decided' && row.revision === expected && (row.deliveryState === 'delivered' || row.deliveryState === 'recorded');

/** The draft's overall note and frame language once input is merged into it, as KEEP_OR_SET_DRAFT_FIELDS writes them. */
const draftFrameAfter = (input: DecisionDraftInput, overallNote: string | null, uiLang: string | null): { overallNote: string | null; uiLang: string | null } => ({
  overallNote: input.overallNote === undefined ? overallNote : input.overallNote,
  uiLang: frameLangOf(input.uiLang) ?? uiLang,
});

/** The draft's answers with each input answer in place of its item's, as writeDecisionAnswers upserts them. */
function draftAnswersAfter(draft: readonly DecisionResultAnswer[], answers: readonly DecisionAnswerInput[]): DecisionResultAnswer[] {
  const merged = new Map<number, DecisionResultAnswer>(draft.map((answer) => [answer.itemNo, answer]));
  for (const answer of answers) {
    merged.set(answer.itemNo, {
      itemNo: answer.itemNo, selectedOptionKeys: answer.selectedOptionKeys, otherText: answer.otherText ?? null,
      text: answer.text ?? null, note: answer.note ?? null, via: answer.via ?? 'user',
    });
  }
  return [...merged.values()].sort((a, b) => a.itemNo - b.itemNo);
}

/** A query of request_id and n rows, grouped by request, as n by request id. */
function countByRequest(db: SqliteDatabase, sql: string): Map<string, number> {
  return new Map((db.prepare(sql).all() as Array<{ request_id: string; n: number }>).map((row) => [row.request_id, Number(row.n)]));
}

type ReadOrStandIn = Extract<RequestDocument, { ok: true }>;

const standIn = (read: DocumentUnavailable): ReadOrStandIn => ({ ok: true, request: null, unavailable: read.reason });

// @req FR-DEC-012 AC-8
/** A question with an answer not read yet, whatever the question became (IR-DEC-004 AC-4 AC-5): the unread dot. */
const UNREAD_ANSWER = `decision_explanations.read_at IS NULL AND EXISTS (SELECT 1 FROM decision_explanation_answers a
  WHERE a.request_id = decision_explanations.request_id AND a.question_id = decision_explanations.id)`;

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

// @req FR-DEC-012 AC-8
/**
 * An ISO-8601 date-time with its zone, written as stored (toISOString) so SQL compares it as text; null for text of
 * another shape. A date or time past the end of its month or day (2026-02-30, T24:00) rolls over as Date.parse reads it.
 */
function canonicalDateTime(value: unknown): string | null {
  if (typeof value !== 'string' || !ISO_DATE_TIME.test(value)) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

const invalid = (reason: string): Extract<DecisionFailure, { code: 'DECISION_INVALID' }> => ({ ok: false, code: 'DECISION_INVALID', reason });

type CheckedSearchInput = {
  ok: true; query: string; status?: DecisionStatus; requesterSessionKey?: string; workspace?: string; since?: number; until?: number; limit: number;
};

// @req FR-DEC-027 AC-1 AC-2
/** The search input checked field by field; a refusal names the field. */
function searchInputOf(input: DecisionSearchInput): CheckedSearchInput | Extract<DecisionSearchOutcome, { ok: false }> {
  const refuse = (path: string, reason: string): Extract<DecisionSearchOutcome, { ok: false }> => ({ ok: false, code: 'DECISION_INVALID', path, reason });
  const { query, status, requesterSessionKey, workspace, since, until, limit } = input;
  if (!isFilledText(query) || !isWellFormedUnicode(query)) return refuse('query', 'query is required text');
  if (status !== undefined && !(DECISION_STATUSES as readonly unknown[]).includes(status)) return refuse('status', `status is one of ${DECISION_STATUSES.join(', ')}`);
  if (requesterSessionKey !== undefined && !isFilledText(requesterSessionKey)) return refuse('requesterSessionKey', 'requesterSessionKey is a session key');
  if (workspace !== undefined && !isFilledText(workspace)) return refuse('workspace', 'workspace is a workspace id');
  const sinceAt = since === undefined ? undefined : canonicalDateTime(since);
  if (sinceAt === null) return refuse('since', 'since is an ISO 8601 date-time with a zone');
  const untilAt = until === undefined ? undefined : canonicalDateTime(until);
  if (untilAt === null) return refuse('until', 'until is an ISO 8601 date-time with a zone');
  if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > DECISION_SEARCH_LIMIT_MAX)) {
    return refuse('limit', `limit is a whole number from 1 to ${DECISION_SEARCH_LIMIT_MAX}`);
  }
  return {
    ok: true,
    query: query.trim(),
    ...(status === undefined ? {} : { status: status as DecisionStatus }),
    ...(requesterSessionKey === undefined ? {} : { requesterSessionKey: requesterSessionKey as string }),
    ...(workspace === undefined ? {} : { workspace: workspace as string }),
    ...(sinceAt === undefined ? {} : { since: Date.parse(sinceAt) }),
    ...(untilAt === undefined ? {} : { until: Date.parse(untilAt) }),
    limit: (limit as number | undefined) ?? DECISION_SEARCH_LIMIT_DEFAULT,
  };
}
const answerInvalid = (reason: string): DecisionFailure => ({ ok: false, code: 'DECISION_ANSWER_INVALID', reason });
const noteTooLong = (reason: string): DecisionFailure => ({ ok: false, code: 'DECISION_NOTE_TOO_LONG', reason });
// @req IR-DEC-001 AC-8
const textTooLong = (reason: string): DecisionFailure => ({ ok: false, code: 'DECISION_TEXT_TOO_LONG', reason });

// @req FR-DEC-025 AC-4
/** Why an ack note is refused: not text, more than one line, or over DECISION_ACK_NOTE_MAX_CHARS; null is no note. */
function ackNoteProblem(note: unknown): string | undefined {
  if (note === null) return undefined;
  return oneLineProblem('note', note, DECISION_ACK_NOTE_MAX_CHARS);
}

// @req FR-DEC-025 AC-4
// @req FR-DEC-026 AC-9
/** Why a one-line text is refused: not text, more than one line, or over max code points. */
function oneLineProblem(name: string, value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return `${name} must be text`;
  if (/[\n\v\f\r\u0085\u2028\u2029]/.test(value)) return `${name} must be one line`;
  if (isLongerThan(value, max)) return `${name} is longer than ${max} characters`;
  return undefined;
}

// @req FR-DEC-026 AC-9
/** The longest reason a revise may give, in code points. */
export const DECISION_REVISE_REASON_MAX_CHARS = 200;

// @req FR-DEC-026 AC-14
/** A requestVersion a screen may send: a whole number from 1. */
const isRequestVersion = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;

// @req FR-DEC-025 AC-3
/** Exactly the stored requester or delivery-target session key. */
const mayAck = (row: Pick<DecisionRequestRecord, 'requesterSessionKey' | 'deliveryTargetSessionKey'>, sessionKey: string): boolean =>
  sessionKey !== '' && (row.requesterSessionKey === sessionKey || row.deliveryTargetSessionKey === sessionKey);

const timerSleep = (ms: number): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

export class DecisionService {
  private readonly delivery: DecisionDelivery;
  private readonly batches: DecisionBatches;

  constructor(private readonly deps: DecisionServiceDeps) {
    const { db, clock, paster, notifier, terminal } = deps;
    // @req FR-DEC-027 AC-3: every change of a request rewrites its search parts before it is announced.
    this.deps = { ...deps, notifier: { changed: (id, change) => { this.rewriteSearchParts(id); notifier.changed(id, change); } } };
    this.delivery = new DecisionDelivery({
      db, clock, paster, notifier, terminal, resultText: (id) => this.resultText(id), promptText: (id, questionId) => this.promptText(id, questionId),
      ownedByBatch: (id) => this.batches.owns(id), queue: deps.deliveryQueue,
    });
    // @req IR-DEC-008 AC-4 AC-5: a batch types through the same delivery actions as one request.
    this.batches = new DecisionBatches({
      port: {
        delivery: (id) => this.batchFacts(id),
        act: async (id, action) => {
          const outcome = await this.deliveryAction(id, { action });
          return outcome.ok ? { ok: true } : { ok: false, code: outcome.code };
        },
        attempt: (id) => this.delivery.enqueue(id),
        sessionHolds: (sessionKey) => this.delivery.sessionHolds(sessionKey),
      },
      clock,
      sleep: deps.sleep ?? timerSleep,
      newId: () => randomUUID(),
      notifier: deps.notifier,
    });
    // @req FR-DEC-027 AC-3
    // @req DR-DEC-001 AC-16
    for (const id of listDecisionRequestIdsWithoutSearchParts(db)) this.rewriteSearchParts(id);
  }

  // @req FR-DEC-001 AC-1 AC-6
  // @req IR-DEC-002 AC-8 AC-9
  register(input: DecisionRegisterInput): DecisionRegistration {
    const { db, clock, notifier } = this.deps;
    const problem = requestBodyProblem(input.body);
    if (problem) return invalid(problem);
    const replacesId = input.replacesId ?? null;
    if (replacesId !== null && !getDecisionRequest(db, replacesId)) return { ok: false, code: 'DECISION_NOT_FOUND', id: replacesId };
    const hash = decisionBodyHash(input.body);
    const same = db.prepare(`SELECT id FROM decision_requests
      WHERE requester_session_key = ? AND doc_hash = ? AND status = 'pending' ORDER BY created_at, id LIMIT 1`)
      .get(input.requester.sessionKey, hash) as { id: string } | undefined;
    const duplicate = same ? getDecisionRequest(db, same.id) : undefined;
    if (duplicate) {
      const read = this.readDocument(duplicate.id);
      if (!read.ok) return read;
      // @req FR-DEC-013 AC-4: the duplicate now stands for the request this one replaces.
      if (replacesId !== null && replacesId !== duplicate.id) this.supersede(replacesId, duplicate.id);
      return { ok: true, decision: this.record(duplicate, read), duplicateOf: duplicate.id };
    }
    const { requester } = input;
    const created = insertDecisionRequest(db, {
      body: input.body,
      requesterSessionKey: requester.sessionKey,
      requesterAlias: requester.alias,
      requesterTabId: requester.tabId,
      agentKind: requester.agentKind,
      workspaceId: requester.workspaceId,
      workspaceName: requester.workspaceName,
      cwd: requester.cwd,
      replacesId,
      createdAt: clock.now().toISOString(),
    });
    notifier.changed(created.id, 'created');
    if (replacesId !== null) this.supersede(replacesId, created.id);
    return { ok: true, decision: this.record(created, { ok: true, request: JSON.parse(input.body) }), duplicateOf: null };
  }

  // @req FR-DEC-001 AC-1
  // @req FR-DEC-026 AC-15
  get(id: string, options: { includeVersions?: boolean } = {}): DecisionOutcome {
    const current = this.outcome(id);
    if (!current.ok || options.includeVersions !== true) return current;
    const versions = listDecisionVersions(this.deps.db, id)
      .map(({ version, reason, createdAt, questionId, answerSeq }): DecisionVersionEntry => ({ version, reason, createdAt, questionId, answerSeq }));
    return { ok: true, decision: { ...current.decision, versions } };
  }

  // @req FR-DEC-001 AC-1 AC-7 AC-8
  // @req FR-DEC-008 AC-2
  // @req FR-DEC-009 AC-1
  /** Longest wait first. Nothing is ever removed: a pending request older than a day is only marked stale. */
  // @req FR-DEC-025 AC-7 AC-8
  /** unapplied keeps to the requests callerSessionKey asked for or received; without a caller (the REST list) every session's. */
  list(filter: unknown = 'pending', callerSessionKey?: string): DecisionListing {
    if (!DECISION_LIST_FILTERS.includes(filter as DecisionListFilter)) {
      return invalid(`status must be one of ${DECISION_LIST_FILTERS.join(', ')}`);
    }
    const { db } = this.deps;
    const asked = countByRequest(db, `SELECT request_id, count(*) AS n FROM decision_explanations
      WHERE state = 'asked' GROUP BY request_id`);
    const drafted = countByRequest(db, 'SELECT request_id, count(*) AS n FROM decision_answers WHERE revision = 0 GROUP BY request_id');
    // @req FR-DEC-012 AC-8
    const unread = countByRequest(db, `SELECT request_id, count(*) AS n FROM decision_explanations WHERE ${UNREAD_ANSWER} GROUP BY request_id`);
    const nowMs = this.deps.clock.now().getTime();
    const applied = listDecisionAppliedMarks(db);
    const rows = filter === 'unapplied'
      ? listUnappliedDecisionRequests(db, callerSessionKey)
      : listDecisionRequests(db, filter === 'all' ? undefined : filter as DecisionStatus);
    const decisions = rows
      .map(({ deliveredText: _typed, ...row }) => ({
        ...row,
        ...(applied.get(row.id) ?? NOT_APPLIED),
        itemCount: row.formTypes.length,
        stale: this.isStale(row, nowMs),
        requesterAlive: this.requesterAlive(row),
        pendingQuestions: asked.get(row.id) ?? 0,
        draftAnswered: drafted.has(row.id) ? this.draftAnswered(row.id) : 0,
        unreadAnswers: unread.get(row.id) ?? 0,
        ...this.batchFields(row),
      }));
    return { ok: true, decisions };
  }

  // @req IR-DEC-003 AC-1
  /** The explanation questions of a request in the order they were asked, each with its answer bodies by seq. */
  explanations(id: string): DecisionExplanationRecord[] {
    const { db } = this.deps;
    const answers = db.prepare(`SELECT question_id, seq, body, answered_at, answered_by_session_key, answered_by_alias
      FROM decision_explanation_answers WHERE request_id = ? ORDER BY question_id, seq`).all(id) as Array<Record<string, unknown>>;
    // @req IR-DEC-004 AC-3: an unprompted note was never asked, so it takes its place by its first answer.
    const questions = db.prepare(`SELECT id, item_no, question, state, asked_at, delivery_state FROM decision_explanations e
      WHERE request_id = ?
      ORDER BY COALESCE(asked_at, (SELECT min(answered_at) FROM decision_explanation_answers a
        WHERE a.request_id = e.request_id AND a.question_id = e.id)), length(id), id`).all(id) as Array<Record<string, unknown>>;
    const answersByQuestion = new Map<unknown, Array<Record<string, unknown>>>();
    for (const answer of answers) {
      const group = answersByQuestion.get(answer.question_id);
      if (group) group.push(answer);
      else answersByQuestion.set(answer.question_id, [answer]);
    }
    return questions.map((row) => ({
      id: String(row.id),
      itemNo: Number(row.item_no),
      question: String(row.question),
      state: String(row.state),
      askedAt: textOrNull(row.asked_at),
      deliveryState: String(row.delivery_state),
      answers: (answersByQuestion.get(row.id) ?? []).map((answer) => ({
        seq: Number(answer.seq),
        body: String(answer.body),
        answeredAt: String(answer.answered_at),
        answeredBySessionKey: textOrNull(answer.answered_by_session_key),
        answeredByAlias: textOrNull(answer.answered_by_alias),
      })),
    }));
  }

  // @req IR-DEC-004 AC-2 AC-3 AC-4 AC-5
  /**
   * Adds an agent's answer to one item as the next seq row of its question, leaving the request itself as it is; the
   * request may be in any state, so a late answer is recorded too. Without a question named, the answer goes to the
   * item's oldest waiting question, else it becomes an unprompted note: a question nobody asked (no asked_at, empty
   * text). Every answer resets the question's read_at, so the screens show it as new.
   */
  explain(id: string, input: DecisionExplainInput): DecisionExplainOutcome {
    const { db, clock, notifier } = this.deps;
    const row = getDecisionRequest(db, id);
    if (!row) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    const document = this.documentOrUnavailable(id);
    const itemNo = explainedItemNo(row, document, input.item);
    if (typeof itemNo !== 'number') return itemNo;
    const at = clock.now().toISOString();
    const stored = inTransaction(db, () => {
      const question = input.question ?? this.oldestWaitingQuestion(id, itemNo) ?? this.addUnpromptedNote(id, itemNo);
      const named = db.prepare('SELECT 1 AS found FROM decision_explanations WHERE request_id = ? AND id = ? AND item_no = ?')
        .get(id, question, itemNo);
      if (!named) return invalid(`question ${question} is not a question of item ${itemNo}`);
      const seq = Number((db.prepare(`SELECT COALESCE(max(seq), 0) + 1 AS seq FROM decision_explanation_answers
        WHERE request_id = ? AND question_id = ?`).get(id, question) as { seq: number }).seq);
      db.prepare(`INSERT INTO decision_explanation_answers (request_id, question_id, seq, body, answered_at, answered_by_session_key,
          answered_by_alias) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(id, question, seq, explanationBody(input.markdown, input.references), at, input.answerer.sessionKey, input.answerer.alias);
      db.prepare(`UPDATE decision_explanations SET state = CASE WHEN state = 'asked' THEN 'answered' ELSE state END,
          answered_at = ?, answered_by_session_key = ?, answered_by_alias = ?, read_at = NULL
        WHERE request_id = ? AND id = ?`).run(at, input.answerer.sessionKey, input.answerer.alias, id, question);
      const { state } = db.prepare('SELECT state FROM decision_explanations WHERE request_id = ? AND id = ?').get(id, question) as { state: string };
      return { ok: true as const, question, seq, state };
    });
    if (!stored.ok) return stored;
    notifier.changed(id);
    // @req FR-DEC-012 AC-5: an answered question no longer holds its session.
    this.releaseQuestionHolds(this.questionSessions(id, [stored.question]));
    return { ...stored, decision: this.record(getDecisionRequest(db, id) ?? row, document) };
  }

  // @req FR-DEC-012 AC-1 AC-2 AC-4 AC-12 AC-13
  /**
   * Asks the agent to explain one item: a new question Q<n>, typed into the requester's terminal (or the session the
   * user chose) through the one delivery queue. Only a pending request takes questions, one waiting question per item.
   * Without a chosen session and with the requester session gone it answers DECISION_TARGET_GONE, so the window opens
   * the target picker. A question over DECISION_QUESTION_MAX_CHARS is refused; a refused question stores nothing.
   */
  ask(id: string, item: unknown, input: DecisionAskInput): DecisionAskOutcome {
    const { db, clock, notifier, sessions } = this.deps;
    const row = getDecisionRequest(db, id);
    if (!row) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    if (!Number.isInteger(item) || (item as number) < 1 || (item as number) > row.formTypes.length) {
      return invalid(`item must be one of the ${row.formTypes.length} item numbers`);
    }
    const itemNo = item as number;
    const question = input.question ?? '';
    if (typeof question !== 'string' || !isWellFormedUnicode(question)) return invalid('question must be text');
    if (isLongerThan(question, DECISION_QUESTION_MAX_CHARS)) {
      return { ok: false, code: 'DECISION_QUESTION_TOO_LONG', reason: `question is longer than ${DECISION_QUESTION_MAX_CHARS} characters` };
    }
    if (row.status !== 'pending') return this.refusal(id, this.documentOrUnavailable(id));
    let target: string;
    if (input.sessionKey !== undefined) {
      if (typeof input.sessionKey !== 'string' || !sessions.isOpen(input.sessionKey)) return invalid('sessionKey must name an open session');
      target = input.sessionKey;
    } else if (row.requesterSessionKey !== null && sessions.isOpen(row.requesterSessionKey)) {
      target = row.requesterSessionKey;
    } else {
      return { ok: false, code: 'DECISION_TARGET_GONE', id };
    }
    const at = clock.now().toISOString();
    const stored = inTransaction(db, (): { ok: true; questionId: string } | DecisionFailure | 'closed' => {
      const waiting = db.prepare("SELECT 1 AS found FROM decision_explanations WHERE request_id = ? AND item_no = ? AND state = 'asked'").get(id, itemNo);
      if (waiting) return { ok: false, code: 'DECISION_QUESTION_WAITING', id, itemNo };
      const open = db.prepare(`UPDATE decision_requests SET ui_lang = COALESCE(?, ui_lang) WHERE id = ? AND ${PENDING_ONLY}`)
        .run(frameLangOf(input.uiLang) ?? null, id).changes;
      if (Number(open) === 0) return 'closed';
      const questionId = this.nextQuestionId(id);
      db.prepare(`INSERT INTO decision_explanations (id, request_id, item_no, question, asked_at, state, delivery_state, delivered_session_key)
        VALUES (?, ?, ?, ?, ?, 'asked', 'waiting', ?)`).run(questionId, id, itemNo, question, at, target);
      return { ok: true, questionId };
    });
    if (stored === 'closed') return this.refusal(id);
    if (!stored.ok) return stored;
    notifier.changed(id);
    void this.delivery.enqueueQuestion(id, stored.questionId);
    return { ok: true, questionId: stored.questionId, explanations: this.explanationViewsOf(id) };
  }

  // @req FR-DEC-012 AC-10
  /** Withdraws a question still waiting for its answer: it is not typed, and it no longer holds its session. */
  withdrawExplanation(id: string, questionId: string): DecisionExplanationsOutcome {
    const { db, notifier } = this.deps;
    if (!getDecisionRequest(db, id)) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    if (!this.hasQuestion(id, questionId)) return { ok: false, code: 'DECISION_NOT_FOUND', id: questionId };
    if (this.delivery.isQuestionTyping(id, questionId)) return this.refusal(id);
    const changes = db.prepare("UPDATE decision_explanations SET state = 'withdrawn' WHERE request_id = ? AND id = ? AND state = 'asked'").run(id, questionId).changes;
    if (Number(changes) === 0) return this.refusal(id);
    this.delivery.forgetQuestion(id, questionId);
    notifier.changed(id);
    this.releaseQuestionHolds(this.questionSessions(id, [questionId]));
    return { ok: true, explanations: this.explanationViewsOf(id) };
  }

  // @req FR-DEC-012 AC-5 AC-6 AC-9 AC-12
  /**
   * Insert now, Ask again or Choose another session for one question; accepted only where the question offers it, else
   * refused with the current state. Ask again types the same Q id again, on the user's action only.
   */
  async explanationAction(id: string, questionId: string, input: DecisionExplanationActionInput): Promise<DecisionExplanationsOutcome> {
    const { action } = input;
    if (action !== 'insert-now' && action !== 'ask-again' && action !== 'choose-session') {
      return invalid('action must be one of insert-now, ask-again, choose-session');
    }
    const { db, notifier, sessions } = this.deps;
    if (!getDecisionRequest(db, id)) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    const current = this.explanationViewsOf(id).find((view) => view.id === questionId);
    if (!current) return { ok: false, code: 'DECISION_NOT_FOUND', id: questionId };
    if (!current.actions.includes(action) || this.delivery.isQuestionTyping(id, questionId)) return this.refusal(id);
    if (action === 'insert-now') {
      await this.delivery.enqueueQuestion(id, questionId, { force: true });
      return { ok: true, explanations: this.explanationViewsOf(id) };
    }
    let changes: number | bigint;
    if (action === 'ask-again') {
      changes = db.prepare(`UPDATE decision_explanations SET delivery_state = 'waiting'
        WHERE request_id = ? AND id = ? AND state = 'asked' AND delivery_state = 'delivered'`).run(id, questionId).changes;
    } else {
      const { sessionKey } = input;
      if (typeof sessionKey !== 'string' || !sessions.isOpen(sessionKey)) return invalid('sessionKey must name an open session');
      changes = db.prepare(`UPDATE decision_explanations SET delivery_state = 'waiting', delivered_session_key = ?, delivered_at = NULL, delivered_text = NULL
        WHERE request_id = ? AND id = ? AND state = 'asked' AND delivery_state = ?`).run(sessionKey, id, questionId, current.deliveryState).changes;
    }
    if (Number(changes) === 0) return this.refusal(id);
    this.delivery.restartQuestionWait(id, questionId);
    notifier.changed(id);
    await this.delivery.enqueueQuestion(id, questionId);
    return { ok: true, explanations: this.explanationViewsOf(id) };
  }

  // @req FR-DEC-012 AC-8
  /**
   * The request is shown with its answers: every answered question is read now, which clears the unread dots. With
   * answeredThrough, the answeredAt of the latest answer the window showed, a question with an answer stored after it
   * stays unread, so an answer that arrives while the mark is on its way keeps its dot (D-095, D-097).
   */
  // @req FR-DEC-026 AC-13
  markExplanationsRead(id: string, answeredThrough?: unknown, requestVersion?: unknown): DecisionExplanationsOutcome {
    const { db, clock, notifier } = this.deps;
    const versions = getDecisionVersionState(db, id);
    if (!versions) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    const through = answeredThrough === undefined ? undefined : canonicalDateTime(answeredThrough);
    if (through === null) return invalid('answeredThrough must be the answeredAt time of an answer');
    if (requestVersion !== undefined && !(isRequestVersion(requestVersion) && requestVersion <= versions.requestVersion)) {
      return invalid(`requestVersion must be a version of this request, from 1 to ${versions.requestVersion}`);
    }
    if (requestVersion !== undefined) {
      const seen = markDecisionVersionSeen(db, id, requestVersion);
      if (seen) notifier.changed(id);
      if (answeredThrough === undefined) return { ok: true, explanations: this.explanationViewsOf(id) };
    }
    const answeredAfter = through === undefined ? '' : `
      AND NOT EXISTS (SELECT 1 FROM decision_explanation_answers a WHERE a.request_id = decision_explanations.request_id
        AND a.question_id = decision_explanations.id AND a.answered_at > ?)`;
    const bound = through === undefined ? [] : [through];
    const changes = db.prepare(`UPDATE decision_explanations SET read_at = ? WHERE request_id = ? AND ${UNREAD_ANSWER}${answeredAfter}`)
      .run(clock.now().toISOString(), id, ...bound).changes;
    if (Number(changes) > 0) notifier.changed(id);
    return { ok: true, explanations: this.explanationViewsOf(id) };
  }

  // @req FR-DEC-012 AC-5 AC-6 AC-7 AC-8 AC-9 AC-12
  /** The explanation questions of a request as the decision window shows them (GET /api/decisions/:id/explanations). */
  explanationViews(id: string): DecisionExplanationsOutcome {
    if (!getDecisionRequest(this.deps.db, id)) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    return { ok: true, explanations: this.explanationViewsOf(id) };
  }

  private explanationViewsOf(id: string): DecisionExplanationView[] {
    const delivery = new Map((this.deps.db.prepare(`SELECT id, delivered_session_key, delivered_at, delivered_text, read_at FROM decision_explanations
      WHERE request_id = ?`).all(id) as Array<Record<string, unknown>>).map((row) => [String(row.id), row]));
    return this.explanations(id).map((question) => {
      const row = delivery.get(question.id) ?? {};
      const deliveredText = textOrNull(row.delivered_text);
      return {
        ...question,
        targetSessionKey: textOrNull(row.delivered_session_key),
        deliveredAt: textOrNull(row.delivered_at),
        readAt: textOrNull(row.read_at),
        ...this.delivery.questionView(id, { id: question.id, state: question.state, deliveryState: question.deliveryState, deliveredText }),
      };
    });
  }

  // @req FR-DEC-012 AC-3
  /** The explanation prompt of a question, framed in the request lang, else the uiLang of the latest call. */
  private promptText(id: string, questionId: string): { ok: true; text: string } | { ok: false } {
    const read = this.readDocument(id);
    const question = this.deps.db.prepare('SELECT item_no, question FROM decision_explanations WHERE request_id = ? AND id = ?')
      .get(id, questionId) as { item_no: number; question: string } | undefined;
    if (!read.ok || !question) return { ok: false };
    return {
      ok: true,
      text: formatExplanationPrompt({
        id, request: read.request, itemNo: Number(question.item_no), questionId, question: String(question.question), uiLang: getDecisionUiLang(this.deps.db, id),
      }),
    };
  }

  private hasQuestion(id: string, questionId: string): boolean {
    return this.deps.db.prepare('SELECT 1 AS found FROM decision_explanations WHERE request_id = ? AND id = ?').get(id, questionId) !== undefined;
  }

  // @req FR-DEC-012 AC-5
  /** The sessions these questions went to, whose held deliveries they may have been holding. */
  private questionSessions(id: string, questionIds?: readonly string[]): string[] {
    const rows = this.deps.db.prepare('SELECT id, delivered_session_key FROM decision_explanations WHERE request_id = ? AND delivered_session_key IS NOT NULL')
      .all(id) as Array<{ id: string; delivered_session_key: string }>;
    return [...new Set(rows.filter((row) => questionIds === undefined || questionIds.includes(row.id)).map((row) => row.delivered_session_key))];
  }

  // @req FR-DEC-012 AC-5
  /** A question no longer unanswered releases its session: what waited there is tried again. */
  private releaseQuestionHolds(sessionKeys: readonly string[]): void {
    for (const sessionKey of sessionKeys) this.delivery.retryWaiting(sessionKey);
  }

  pendingCount(): number {
    return Number((this.deps.db.prepare("SELECT count(*) AS n FROM decision_requests WHERE status = 'pending'").get() as { n: number }).n);
  }

  // @req FR-SBOARD-001 AC-1
  /** The pending requests of each session that made one, by its sessionKey, oldest first. */
  pendingByRequester(): Map<string, Array<{ id: string; title: string; createdAt: string }>> {
    const rows = this.deps.db.prepare(`SELECT requester_session_key AS sessionKey, id, title, created_at AS createdAt FROM decision_requests
      WHERE status = 'pending' AND requester_session_key IS NOT NULL ORDER BY created_at, id`).all() as Array<{ sessionKey: string; id: string; title: string; createdAt: string }>;
    const bySession = new Map<string, Array<{ id: string; title: string; createdAt: string }>>();
    for (const { sessionKey, ...request } of rows) bySession.set(sessionKey, [...(bySession.get(sessionKey) ?? []), request]);
    return bySession;
  }

  // @req FR-DEC-001 AC-1 AC-4
  /** Each item replaces the same item of the draft (revision 0); items not named keep their draft. */
  saveDraft(id: string, input: DecisionDraftInput): DecisionOutcome {
    return this.writeDraft(id, input, false);
  }

  // @req FR-DEC-018 AC-10
  /**
   * The one draft write. replacingFromImport: the draft becomes the input alone (every revision 0 answer goes first)
   * and the staged result is marked filled, all in the transaction that writes the answers.
   */
  private writeDraft(id: string, input: DecisionDraftInput, replacingFromImport: boolean): DecisionOutcome {
    const checked = this.checkDraft(id, input);
    if (!checked.ok) return checked;
    const document = this.requireDocument(id, PENDING_ONLY, []);
    if (!document.ok) return document;
    const { db, clock } = this.deps;
    const at = clock.now().toISOString();
    const saved = inTransaction(db, () => {
      const changes = db.prepare(`UPDATE decision_requests SET ${KEEP_OR_SET_DRAFT_FIELDS} WHERE id = ? AND ${PENDING_ONLY}`)
        .run(...draftFieldParams(input), id).changes;
      if (Number(changes) === 0) return false;
      if (replacingFromImport) db.prepare('DELETE FROM decision_answers WHERE request_id = ? AND revision = 0').run(id);
      writeDecisionAnswers(db, id, 0, checked.answers, at);
      if (replacingFromImport) db.prepare('UPDATE decision_imports SET filled_at = ? WHERE request_id = ?').run(at, id);
      return true;
    });
    return saved ? this.changed(id, document) : this.refusal(id, document);
  }

  // @req FR-DEC-001 AC-12 AC-13
  /**
   * Judges a pasted result as a submit would be judged and writes nothing. The result is untrusted input: only its
   * BGDR line is read, it must name this request and the body this request has, and the request must still be pending.
   * A result for another request, a superseded one included, is refused; no answer is mapped onto a replacing request.
   */
  checkImportedResult(id: string, text: unknown): DecisionImportChecked {
    const parsed = parseDecisionResultText(text);
    if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason };
    const { result } = parsed;
    const row = getDecisionRequest(this.deps.db, id);
    if (!row) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    if (result.id !== id) return { ok: false, code: 'DECISION_RESULT_OTHER_REQUEST', id: result.id };
    if (result.hash !== row.docHash.toLowerCase()) return { ok: false, code: 'DECISION_RESULT_STALE', id };
    // @req FR-DEC-018 AC-3: the result is judged on its own answers; what the user has in the draft is not part of it.
    const checked = this.checkDecision(id, { answers: result.answers as DecisionAnswerInput[], overallNote: result.overallNote }, 'pending', false);
    if (!checked.ok) return checked;
    const items = Array.isArray(checked.items) ? checked.items : [];
    // @req SEC-DEC-003 AC-9: the item key is the stored request's; the one written in the file is not read.
    const answers = checked.answers.map((answer) => ({ ...answer, itemKey: storedItemKey(items[answer.itemNo - 1]) }));
    const answered = new Set(answers.filter((answer) => answersItem(answer, items[answer.itemNo - 1])).map((answer) => answer.itemNo)).size;
    return {
      ok: true,
      decidedBy: result.by,
      decidedAt: result.at,
      answers,
      overallNote: result.overallNote,
      checks: [
        { check: 'request', ok: true }, { check: 'document', ok: true }, { check: 'pending', ok: true },
        { check: 'answers', ok: true, answered, total: row.formTypes.length },
      ],
    };
  }

  // @req FR-DEC-001 AC-14
  // @req SEC-DEC-003 AC-12
  // @req FR-DEC-018 AC-9
  /**
   * Keeps a checked result for the user to apply: one per request, the last staging winning through one conditional
   * upsert, with no answer, draft or status written. stagedBy is DECISION_IMPORT_BY_USER or the session key of an MCP
   * caller; an MCP staging never replaces a result the user staged or already filled, and gets the current state.
   */
  stageImportedResult(id: string, text: unknown, stagedBy: string, stagedByAlias: string | null = null): DecisionStagedOutcome {
    const checked = this.checkImportedResult(id, text);
    if (!checked.ok) return checked;
    const { db, clock, notifier } = this.deps;
    const result = JSON.stringify({ answers: checked.answers.map(stagedAnswer), overallNote: checked.overallNote } satisfies StagedResult);
    const byUser = stagedBy === DECISION_IMPORT_BY_USER;
    const changes = db.prepare(`INSERT INTO decision_imports (request_id, result_json, decided_by, decided_at, staged_by, staged_by_alias, staged_at, filled_at)
      SELECT id, ?, ?, ?, ?, ?, ?, NULL FROM decision_requests WHERE id = ? AND ${PENDING_ONLY}
      ON CONFLICT(request_id) DO UPDATE SET result_json = excluded.result_json, decided_by = excluded.decided_by,
        decided_at = excluded.decided_at, staged_by = excluded.staged_by, staged_by_alias = excluded.staged_by_alias,
        staged_at = excluded.staged_at, filled_at = NULL
      WHERE excluded.staged_by = ? OR (decision_imports.staged_by <> ? AND decision_imports.filled_at IS NULL)`)
      .run(result, checked.decidedBy, checked.decidedAt, stagedBy, byUser ? null : stagedByAlias, clock.now().toISOString(), id, DECISION_IMPORT_BY_USER, DECISION_IMPORT_BY_USER).changes;
    if (Number(changes) === 0) return this.refusal(id);
    notifier.changed(id);
    const current = this.outcome(id);
    if (!current.ok) return current;
    return { ok: true, decision: current.decision, decidedBy: checked.decidedBy, decidedAt: checked.decidedAt, checks: checked.checks };
  }

  // @req FR-DEC-018 AC-9 AC-10
  /**
   * Replaces the draft (revision 0) by the staged result through the draft write and marks the result filled, so the
   * form equals the preview. It decides nothing. Without a staged result, or for a request that is not pending, it answers the current state.
   */
  fillFromImport(id: string): DecisionOutcome {
    const row = getDecisionRequest(this.deps.db, id);
    if (!row) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    const staged = this.stagedRow(id);
    if (row.status !== 'pending' || !staged) return this.refusal(id);
    return this.writeDraft(id, { answers: staged.result.answers, overallNote: staged.result.overallNote }, true);
  }

  // @req FR-DEC-018 AC-9 AC-11
  /** Drops the staged result of a pending request; the draft stays as it is. Discarding when nothing is staged changes nothing. */
  discardImport(id: string): DecisionOutcome {
    const { db, notifier } = this.deps;
    const row = getDecisionRequest(db, id);
    if (!row) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    if (row.status !== 'pending') return this.refusal(id);
    if (this.dropImport(id)) notifier.changed(id);
    return this.outcome(id);
  }

  /** The staged result of a request as stored, or undefined. */
  private stagedRow(id: string): StagedRow | undefined {
    const row = this.deps.db.prepare('SELECT result_json, decided_by, decided_at, staged_by, staged_by_alias, staged_at, filled_at FROM decision_imports WHERE request_id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      result: JSON.parse(String(row.result_json)) as StagedResult,
      decidedBy: String(row.decided_by),
      decidedAt: String(row.decided_at),
      stagedBy: String(row.staged_by),
      stagedByAlias: typeof row.staged_by_alias === 'string' ? row.staged_by_alias : null,
      stagedAt: String(row.staged_at),
      filled: typeof row.filled_at === 'string',
    };
  }

  // @req FR-DEC-018 AC-13
  /** Inside the transaction that takes a request out of pending, or on discard: its staged result goes. */
  private dropImport(id: string): boolean {
    return Number(this.deps.db.prepare('DELETE FROM decision_imports WHERE request_id = ?').run(id).changes) > 0;
  }

  // @req FR-DEC-018 AC-12
  /**
   * Inside the deciding transaction, after the revision is written: a decision made from a filled result records the
   * name that result carried and whether the decided answers differ from it; any other decision of a request that
   * already names a decider is a changed one. The staged result goes with the decision.
   */
  private settleImport(id: string): void {
    const { db } = this.deps;
    const staged = this.stagedRow(id);
    if (staged?.filled) {
      db.prepare('UPDATE decision_requests SET decided_by_name = ?, decided_by_changed = ?, decided_by_agent = ? WHERE id = ?')
        .run(staged.decidedBy, this.draftEqualsStaged(id, staged.result) ? 0 : 1, stagingAgentOf(staged) ?? null, id);
    } else {
      db.prepare(`UPDATE decision_requests SET ${DECIDER_CHANGED} WHERE id = ?`).run(id);
    }
    this.dropImport(id);
  }

  /** Whether the draft and the overall note of a request are the answers and note of a staged result. */
  private draftEqualsStaged(id: string, result: StagedResult): boolean {
    const { db } = this.deps;
    const note = (db.prepare('SELECT overall_note FROM decision_requests WHERE id = ?').get(id) as { overall_note: unknown } | undefined)?.overall_note;
    return sameAnswers(listDecisionAnswers(db, id, 0), result.answers) && textOrEmpty(note) === textOrEmpty(result.overallNote);
  }

  // @req FR-DEC-005 AC-7 AC-8
  /** The decider line of the result text: of a decided request what deciding recorded, of a pending one the filled result it would record. */
  private deciderOf(row: DecisionRequestRecord): { decidedBy?: DecisionDecider } {
    if (row.status === 'decided') {
      const stored = this.deps.db.prepare('SELECT decided_by_name, decided_by_changed, decided_by_agent FROM decision_requests WHERE id = ?').get(row.id) as Record<string, unknown> | undefined;
      if (typeof stored?.decided_by_name !== 'string') return {};
      return { decidedBy: { name: stored.decided_by_name, changed: Number(stored.decided_by_changed) === 1, ...(typeof stored.decided_by_agent === 'string' ? { agent: stored.decided_by_agent } : {}) } };
    }
    if (row.status !== 'pending') return {};
    const staged = this.stagedRow(row.id);
    return staged?.filled ? { decidedBy: deciderOfStaged(staged, !this.draftEqualsStaged(row.id, staged.result)) } : {};
  }

  // @req FR-DEC-018 AC-10 AC-13
  // @req FR-DEC-007 AC-9
  /** The staged result as the record shows it, its preview built by the delivery formatter; null unless the request is pending. */
  private stagedImportOf(row: DecisionRequestRecord, request: unknown): DecisionStagedImport | null {
    if (row.status !== 'pending') return null;
    const staged = this.stagedRow(row.id);
    if (!staged) return null;
    const { result, ...shown } = staged;
    return {
      ...shown,
      previewText: this.formatRevision(row.id, request, {
        answers: result.answers, overallNote: result.overallNote, uiLang: getDecisionUiLang(this.deps.db, row.id),
        decidedBy: deciderOfStaged(staged, false),
      }),
      answers: result.answers,
    };
  }

  // @req FR-DEC-001 AC-11
  // @req IR-DEC-006 AC-10
  /**
   * The request as one HTML file, for the REST route and the MCP tool alike: both get the document of the one builder.
   * A request in any status is exported; nothing is stored, and a file above DECISION_EXPORT_MAX_BYTES is not answered.
   */
  exportHtml(id: string, options: DecisionExportOptions = {}): DecisionExportOutcome {
    const { theme, lang, diagrams } = options;
    if (theme !== undefined && theme !== 'light' && theme !== 'dark') return invalid('theme must be light or dark');
    if (diagrams !== undefined && !isDiagramList(diagrams)) return invalid('diagrams must be an array of {sourceHash, svg}');
    const current = this.outcome(id);
    if (!current.ok) return current;
    const { decision } = current;
    const { db, clock } = this.deps;
    const file = buildDecisionExportHtml({
      record: decision,
      request: decision.request,
      explanations: this.explanations(id),
      senderDraft: decision.status === 'pending' ? { answers: decision.draft, overallNote: decision.overallNote } : null,
      theme: (theme ?? 'light') as DecisionExportTheme,
      lang: decisionExportLang(lang, (decision.request as { lang?: unknown } | null)?.lang, getDecisionUiLang(db, id)),
      savedAt: clock.now().toISOString(),
      diagrams: diagrams ?? [],
    });
    if (file.bytes > DECISION_EXPORT_MAX_BYTES) return { ok: false, code: 'DECISION_EXPORT_TOO_LARGE', id, bytes: file.bytes };
    return { ok: true, decision, file };
  }

  // @req FR-DEC-001 AC-1 AC-3 AC-10
  /**
   * Of two submits for one pending request exactly one wins: the status changes through one conditional
   * update, and the answers are written in the same transaction. The loser gets the current state.
   * With expectedRevision it is Decide again instead (correct).
   */
  // @req FR-DEC-006 AC-2
  // @req FR-DEC-013 AC-2
  // @req FR-DEC-026 AC-14
  submit(id: string, input: DecisionDraftInput = {}): DecisionOutcome {
    const version = this.checkRequestVersion(id, input);
    if (!version.ok) return version;
    if (input.expectedRevision !== undefined) return this.correct(id, input, version.requestVersion);
    const checked = this.checkDecision(id, input, 'pending');
    if (!checked.ok) return checked;
    const { db, clock } = this.deps;
    const at = clock.now().toISOString();
    // @req FR-DEC-012 AC-11: deciding at once supersedes the questions still waiting, and drops the ones not typed yet.
    const held = this.questionSessions(id);
    const submitted = this.transition(id, 'decided', {
      set: `${DECIDE_FIELDS}, delivery_target_session_key = requester_session_key`,
      setParams: decideParams(at, input),
      where: 'request_version = ?', whereParams: [version.requestVersion],
    }, () => {
      this.writeRevision(id, checked.answers, at);
      this.settleImport(id);
      this.supersedeWaitingQuestions(id);
    });
    // @req FR-DEC-006 AC-1 AC-6: what the questions held goes first, so one session gets its deliveries in the order they came.
    if (submitted.ok) {
      this.releaseQuestionHolds(held);
      void this.delivery.enqueue(id);
    }
    return submitted;
  }

  // @req FR-DEC-013 AC-1 AC-2
  /**
   * Decide again: a decision whose delivery ended (delivered or recorded) gets a correction revision, the earlier
   * revisions kept. Of two corrections from the same revision exactly one wins through one conditional update
   * WHERE status='decided' AND revision=expectedRevision; the answers are written in the same transaction and the
   * correction is delivered again to the session the decision went to. The earlier typed text is cleared with it, so
   * a delivery record never pairs the correction's answers with text the agent got for the earlier ones.
   */
  private correct(id: string, input: DecisionDraftInput, requestVersion: number): DecisionOutcome {
    const expected = input.expectedRevision;
    if (!isRevision(expected)) return invalid(EXPECTED_REVISION_REASON);
    const checked = this.checkDecision(id, input, 'decided');
    if (!checked.ok) return checked;
    const { db, clock } = this.deps;
    const document = this.requireDocument(id, CORRECTABLE, [expected]);
    if (!document.ok) return document;
    const at = clock.now().toISOString();
    const won = inTransaction(db, () => {
      const received = this.receivedBefore(getDecisionRequest(db, id), expected + 1);
      const changes = db.prepare(`UPDATE decision_requests SET ${DECIDE_FIELDS},
          delivery_failure_code = NULL, delivered_at = NULL, delivered_text = NULL, delivered_revision = ?, ${DECIDER_CHANGED}, ${DECISION_APPLIED_CLEARED},
          delivery_target_session_key = COALESCE(delivery_target_session_key, requester_session_key)
        WHERE id = ? AND ${CORRECTABLE} AND request_version = ?`)
        .run(...decideParams(at, input), received, id, expected, requestVersion).changes;
      if (Number(changes) === 0) return false;
      this.writeRevision(id, checked.answers, at);
      return true;
    });
    if (!won) return this.refusal(id, document);
    this.delivery.forget(id);
    void this.delivery.enqueue(id);
    return this.changed(id, document);
  }

  // @req FR-DEC-007 AC-1
  // @req FR-DEC-013 AC-3
  /**
   * The text Decide again would type for these answers, built by the same formatter as the delivery and written nowhere:
   * the answers merged per item into the decision's draft as correct() merges them, against the revision it corrects.
   * A request that is not decided at expectedRevision with its delivery ended answers its current state.
   */
  correctionPreview(id: string, input: DecisionDraftInput): { ok: true; text: string } | DecisionFailure {
    const expected = input.expectedRevision;
    if (!isRevision(expected)) return invalid(EXPECTED_REVISION_REASON);
    const checked = this.checkDecision(id, input, 'decided');
    if (!checked.ok) return checked;
    const document = this.requireDocument(id, CORRECTABLE, [expected]);
    if (!document.ok) return document;
    const { db } = this.deps;
    const row = getDecisionRequest(db, id);
    if (!row || !isCorrectable(row, expected)) return this.refusal(id, document);
    return {
      ok: true,
      text: this.formatRevision(id, document.request, {
        answers: draftAnswersAfter(listDecisionAnswers(db, id, 0), checked.answers),
        ...draftFrameAfter(input, row.overallNote, getDecisionUiLang(db, id)),
        previousAnswers: this.correctedAnswers(row, expected + 1),
        ...this.correctedDecider(row),
      }),
    };
  }

  // @req FR-DEC-018 AC-12
  /** The decider line of a correction preview: a correction of a decision that names a decider is a changed one. */
  private correctedDecider(row: DecisionRequestRecord): { decidedBy?: DecisionDecider } {
    const { decidedBy } = this.deciderOf(row);
    return decidedBy ? { decidedBy: { ...decidedBy, changed: true } } : {};
  }

  // @req FR-DEC-005 AC-1 AC-2
  // @req FR-DEC-013 AC-3
  /** The typed text of a revision's answers: the one formatting the delivery and the correction preview share. */
  // @req FR-DEC-012 AC-11
  private formatRevision(id: string, request: unknown, revision: Pick<DecisionResultSource, 'answers' | 'overallNote' | 'uiLang' | 'previousAnswers' | 'decidedBy'>): string {
    return formatDecisionResult({
      id, request, ...revision, ...this.revisedOf(id), explanationItems: this.askedExplanationItemNos(id), withdrawnQuestions: this.withdrawnByDeciding(id),
    });
  }

  // @req FR-DEC-005 AC-1
  // @req FR-DEC-026 AC-1
  /** The version of the request body and the reason of its last revise, for the revised line of the result text. */
  private revisedOf(id: string): Pick<DecisionResultSource, 'requestVersion' | 'reviseReason'> {
    const state = getDecisionVersionState(this.deps.db, id);
    if (state === undefined || state.requestVersion <= 1) return {};
    const latest = listDecisionVersions(this.deps.db, id).find((entry) => entry.version === state.requestVersion);
    return { requestVersion: state.requestVersion, reviseReason: latest?.reason ?? null };
  }

  // @req FR-DEC-012 AC-11
  /** The questions typed into the agent terminal that deciding withdrew (superseded after delivery); the ones never typed were dropped. */
  private withdrawnByDeciding(id: string): DecisionWithdrawnQuestion[] {
    const rows = this.deps.db.prepare(`SELECT id, item_no FROM decision_explanations WHERE request_id = ? AND state = 'superseded' AND delivered_at IS NOT NULL
      ORDER BY asked_at, length(id), id`).all(id) as Array<{ id: string; item_no: number }>;
    return rows.map((row) => ({ itemNo: Number(row.item_no), questionId: String(row.id) }));
  }

  // @req FR-DEC-005 AC-1
  // @req IR-DEC-004 AC-3
  /** The item of every explanation question the user asked; an unprompted note of the agent is not a request. */
  private askedExplanationItemNos(id: string): number[] {
    const rows = this.deps.db.prepare('SELECT item_no FROM decision_explanations WHERE request_id = ? AND asked_at IS NOT NULL')
      .all(id) as Array<{ item_no: number }>;
    return rows.map((row) => Number(row.item_no));
  }

  // @req IR-DEC-004 AC-3
  /** The id of the item's question that has waited longest, ordered as explanations() orders asked questions. */
  private oldestWaitingQuestion(id: string, itemNo: number): string | undefined {
    const row = this.deps.db.prepare(`SELECT id FROM decision_explanations WHERE request_id = ? AND item_no = ? AND state = 'asked'
      ORDER BY asked_at, length(id), id LIMIT 1`).get(id, itemNo) as { id: string } | undefined;
    return row?.id;
  }

  // @req IR-DEC-004 AC-3
  /** A new question row for an answer nobody asked for: the request's next Q<n>, its text empty and never asked. */
  private addUnpromptedNote(id: string, itemNo: number): string {
    const question = this.nextQuestionId(id);
    this.deps.db.prepare(`INSERT INTO decision_explanations (id, request_id, item_no, question, asked_at, state)
      VALUES (?, ?, ?, '', NULL, 'answered')`).run(question, id, itemNo);
    return question;
  }

  // @req IR-DEC-004 AC-3
  // @req FR-DEC-012 AC-2
  /** The request's next question id, Q<n> after the highest one used. */
  private nextQuestionId(id: string): string {
    const last = this.deps.db.prepare(`SELECT COALESCE(max(CAST(substr(id, 2) AS INTEGER)), 0) AS n FROM decision_explanations
      WHERE request_id = ? AND id GLOB 'Q[0-9]*'`).get(id) as { n: number };
    return `Q${Number(last.n) + 1}`;
  }

  // @req FR-DEC-013 AC-3
  /**
   * The answers a correction revision is compared with for its changed-items line: those of the last revision typed
   * into the agent terminal, which is what the agent acted on; the revision before it when none was ever typed.
   */
  private correctedAnswers(row: DecisionRequestRecord, correctionRevision: number): DecisionAnswerRecord[] {
    return listDecisionAnswers(this.deps.db, row.id, this.receivedBefore(row, correctionRevision) ?? correctionRevision - 1);
  }

  // @req FR-DEC-013 AC-3
  /**
   * The last revision typed into the agent terminal before correctionRevision, or null when none was. Before the
   * correction is made it is the current revision if that one was typed; correct() keeps the answer as delivered_revision,
   * so it still holds once the correction itself is typed.
   */
  private receivedBefore(row: DecisionRequestRecord | undefined, correctionRevision: number): number | null {
    if (!row) return null;
    if (row.revision === correctionRevision - 1 && row.deliveryState === 'delivered') return row.revision;
    return getDecisionDeliveredRevision(this.deps.db, row.id);
  }

  // @req FR-DEC-001 AC-3
  // @req FR-DEC-013 AC-2
  /** Inside the deciding transaction: the answers merged into the draft, then the draft copied as the new revision. */
  private writeRevision(id: string, answers: readonly DecisionAnswerInput[], at: string): void {
    const { db } = this.deps;
    writeDecisionAnswers(db, id, 0, answers, at);
    db.prepare(`INSERT INTO decision_answers (request_id, revision, item_no, item_key, form_type, selected_option_keys,
        other_text, text, note, via, updated_at)
      SELECT a.request_id, r.revision, a.item_no, a.item_key, a.form_type, a.selected_option_keys, a.other_text, a.text,
        a.note, a.via, a.updated_at
      FROM decision_answers a JOIN decision_requests r ON r.id = a.request_id
      WHERE a.request_id = ? AND a.revision = 0`).run(id);
  }

  // @req FR-DEC-001 AC-1 AC-5 AC-10
  /** Closes a pending request without deciding. Nothing is typed; the agent sees the state through get and list. */
  dismiss(id: string): DecisionOutcome {
    return this.closeUndecided(id, 'dismissed');
  }

  // @req FR-DEC-001 AC-1 AC-10
  cancel(id: string): DecisionOutcome {
    return this.closeUndecided(id, 'cancelled');
  }

  // @req FR-DEC-005 AC-1 AC-2 AC-6
  /**
   * The text typed into the agent terminal: the answers of the current revision, which is the draft while the
   * request is pending, so the window preview of a draft and the delivery of the decision it becomes are one
   * formatting of the same answers. Framed in the request lang, else the uiLang of the latest draft or submit call.
   */
  resultText(id: string): { ok: true; text: string } | Extract<DecisionFailure, { code: 'DECISION_NOT_FOUND' | 'DECISION_DOCUMENT_UNAVAILABLE' }> {
    const { db } = this.deps;
    const row = getDecisionRequest(db, id);
    if (!row) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    const read = this.readDocument(id);
    if (!read.ok) return read;
    // @req FR-DEC-013 AC-3: a revision after the first decision is a correction of the one before it.
    const corrected = row.status === 'decided' && row.revision > 1;
    return {
      ok: true,
      text: this.formatRevision(row.id, read.request, {
        answers: listDecisionAnswers(db, id, row.revision),
        overallNote: row.overallNote,
        uiLang: getDecisionUiLang(db, id),
        ...(corrected ? { previousAnswers: this.correctedAnswers(row, row.revision) } : {}),
        ...this.deciderOf(row),
      }),
    };
  }

  // @req FR-DEC-001 AC-10
  // @req FR-DEC-006 AC-10
  // @req FR-DEC-013 AC-2
  /**
   * Cancel and edit: a decision whose result still waits goes back to pending, its answers kept as the draft. A result
   * being typed is no longer waiting for this, so the cancel loses and gets the current state. A correction (revision
   * above 1) is not cancelled: the decision before it reached the agent already, so it cannot be pending again.
   */
  cancelDelivery(id: string): DecisionOutcome {
    const { db } = this.deps;
    if (this.delivery.isTyping(id)) return this.refusal(id);
    const cancelled = this.transition(id, 'pending', {
      set: `revision = revision - 1, decided_at = NULL, delivery_state = 'none', delivery_failure_code = NULL,
        delivery_target_session_key = NULL, delivery_enter = NULL, ${DECISION_APPLIED_CLEARED}`,
      where: `delivery_state = 'waiting' AND revision = ${DECISION_CANCELLABLE_REVISION}`,
    }, () => {
      db.prepare('DELETE FROM decision_answers WHERE request_id = ? AND revision = (SELECT revision + 1 FROM decision_requests WHERE id = ?)')
        .run(id, id);
    });
    if (cancelled.ok) this.delivery.forget(id);
    return cancelled;
  }

  // @req FR-DEC-026 AC-14
  /**
   * The requestVersion a submit carries: a missing one or a value that is not a whole number from 1 is
   * DECISION_ANSWER_INVALID, and one other than the current version is refused with the current record, whose changes
   * the window shows first.
   */
  private checkRequestVersion(id: string, input: DecisionDraftInput): { ok: true; requestVersion: number } | DecisionFailure {
    if (input.requestVersion === undefined) return answerInvalid('requestVersion is required: send the version of the request the screen showed');
    if (!isRequestVersion(input.requestVersion)) return answerInvalid('requestVersion must be the version of the request the screen showed, a whole number from 1');
    const state = getDecisionVersionState(this.deps.db, id);
    if (!state) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    if (state.requestVersion !== input.requestVersion) return this.refusal(id);
    return { ok: true, requestVersion: input.requestVersion };
  }

  // @req FR-DEC-026 AC-1 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8 AC-9 AC-10
  /**
   * The requester changes its pending request in place: the operations are applied to the stored body, the draft keeps
   * every answer (an option the draft chose cannot be removed), the merged body passes the registration validator, and
   * one conditional transaction stores it with a raised requestVersion and the version row. Refused, nothing changes.
   */
  revise(id: string, input: DecisionReviseInput, caller: { sessionKey: string }): DecisionReviseOutcome {
    const { db, clock } = this.deps;
    const row = getDecisionRequest(db, id);
    if (!row) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    if (caller.sessionKey === '' || row.requesterSessionKey !== caller.sessionKey) return { ok: false, code: 'DECISION_NOT_PERMITTED', id };
    if (row.status !== 'pending' || this.stagedRow(id) !== undefined) return this.refusal(id);
    const reasonProblem = isFilledText(input.reason) ? oneLineProblem('reason', input.reason, DECISION_REVISE_REASON_MAX_CHARS) : 'reason is required: one line saying why the request changed';
    if (reasonProblem) return decisionInvalidAt('reason', reasonProblem);
    const source = this.explanationSource(id, input.explanation);
    if (!source.ok) return source;
    const read = this.readDocument(id);
    if (!read.ok) return read;
    const revised = applyDecisionRevise(read.request, input.operations);
    if (!revised.ok) return revised;
    const draft = listDecisionAnswers(db, id, 0);
    const chosen = revised.removed.find((entry) => draft.some((answer) => answer.itemNo === entry.itemNo && answer.selectedOptionKeys.includes(entry.optionKey)));
    if (chosen) return decisionInvalidAt(chosen.path, `option ${chosen.optionKey} of item ${chosen.itemNo} is chosen in the draft, so it cannot be removed`);
    const checked = checkDecisionRequest(revised.request);
    if (!checked.ok) return checked;
    const version = getDecisionVersionState(db, id)?.requestVersion ?? 1;
    const stored = reviseDecisionBody(db, id, {
      body: checked.body, fromVersion: version, reason: input.reason as string, questionId: source.questionId, answerSeq: source.answerSeq,
      createdAt: clock.now().toISOString(),
    });
    if (!stored) return this.refusal(id);
    return this.changed(id, { ok: true, request: revised.request });
  }

  // @req FR-DEC-026 AC-1
  /** The explanation answer a revise names, {question, seq}, which must be an answer given to this request. */
  private explanationSource(id: string, explanation: unknown): { ok: true; questionId: string | null; answerSeq: number | null } | DecisionRequestInvalid {
    if (explanation === undefined || explanation === null) return { ok: true, questionId: null, answerSeq: null };
    const fields = typeof explanation === 'object' && !Array.isArray(explanation) ? explanation as Record<string, unknown> : null;
    const extra = fields === null ? undefined : Object.keys(fields).find((key) => key !== 'question' && key !== 'seq');
    if (extra !== undefined) return decisionInvalidAt(`explanation.${extra}`, `${extra} is not a field of explanation`);
    const found = fields !== null && typeof fields.question === 'string' && Number.isInteger(fields.seq)
      && this.deps.db.prepare('SELECT 1 AS found FROM decision_explanation_answers WHERE request_id = ? AND question_id = ? AND seq = ?')
        .get(id, fields.question, fields.seq as number) !== undefined;
    if (!found) return decisionInvalidAt('explanation', 'explanation must be {question, seq} of an answer given to this request');
    return { ok: true, questionId: fields!.question as string, answerSeq: fields!.seq as number };
  }

  // @req FR-DEC-025 AC-1 AC-2 AC-3 AC-4 AC-6
  /**
   * The agent applied the decision: stores when, by which session, the note and the answer revision, through one
   * conditional update that leaves the status and the delivery as they are. Only the session that asked or the one the
   * result went to may ack, and only a decided request; anything refused changes nothing.
   */
  ack(id: string, input: DecisionAckInput, caller: { sessionKey: string }): DecisionOutcome {
    const { db, clock } = this.deps;
    const row = getDecisionRequest(db, id);
    if (!row) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    if (!mayAck(row, caller.sessionKey)) return { ok: false, code: 'DECISION_NOT_PERMITTED', id };
    const note = input.note === undefined || input.note === null || input.note === '' ? null : input.note;
    const problem = ackNoteProblem(note);
    if (problem) return invalid(problem);
    const changes = db.prepare(`UPDATE decision_requests SET applied_at = ?, applied_note = ?, applied_by_session_key = ?, applied_revision = revision
      WHERE id = ? AND ${ACKABLE} AND (requester_session_key = ? OR delivery_target_session_key = ?)`)
      .run(clock.now().toISOString(), note as string | null, caller.sessionKey, id, caller.sessionKey, caller.sessionKey).changes;
    const document = this.documentOrUnavailable(id);
    if (Number(changes) > 0) return this.changed(id, document);
    const current = getDecisionRequest(db, id);
    if (current && !mayAck(current, caller.sessionKey)) return { ok: false, code: 'DECISION_NOT_PERMITTED', id };
    return this.refusal(id, document);
  }

  // @req FR-DEC-006 AC-3 AC-4 AC-5 AC-9
  /** The delivery of a request as the window shows it: state, hold reason, elapsed wait and the actions offered. */
  deliveryView(id: string): DecisionDeliveryOutcome {
    const current = this.outcome(id);
    if (!current.ok) return current;
    return { ok: true, decision: current.decision, delivery: this.delivery.view(current.decision) };
  }

  // @req FR-DEC-006 AC-4 AC-5 AC-9 AC-12 AC-13
  // @req FR-DEC-007 AC-4 AC-5
  /**
   * Insert now, Retry, Choose another session or Record only; any other value is DECISION_INVALID. An action is accepted
   * when the delivery view offers it. An action not accepted, or any action while the result is being typed, is refused
   * with the current state.
   * Insert now only queues a forced attempt; the others change the delivery through one conditional update.
   */
  async deliveryAction(id: string, input: DecisionDeliveryActionInput): Promise<DecisionDeliveryOutcome> {
    const { action } = input;
    if (action !== 'insert-now' && action !== 'retry' && action !== 'choose-session' && action !== 'record-only') {
      return invalid('action must be one of insert-now, retry, choose-session, record-only');
    }
    const current = this.deliveryView(id);
    if (!current.ok) return current;
    if (this.delivery.isTyping(id) || !decisionDeliveryAccepts(current.delivery.actions, action)) return this.refusal(id);
    if (action === 'insert-now') {
      await this.delivery.enqueue(id, { force: true });
      return this.deliveryView(id);
    }
    // The state the offered actions were read from; a delivery that changed meanwhile matches no row.
    const unchanged = { where: "status = 'decided' AND delivery_state = ?", params: [current.delivery.state] };
    if (action === 'record-only') {
      if (!this.updateDelivery(id, `delivery_state = 'recorded', delivery_failure_code = NULL`, unchanged)) return this.refusal(id);
      this.delivery.forget(id);
      return this.deliveryView(id);
    }
    const sessionKey = action === 'choose-session' ? input.sessionKey : current.decision.deliveryTargetSessionKey;
    if (typeof sessionKey !== 'string' || !this.deps.sessions.isOpen(sessionKey)) {
      if (action === 'choose-session') return invalid('sessionKey must name an open session');
      // @req FR-DEC-006 AC-9
      // @req IR-DEC-001 AC-2
      return { ok: false, code: 'DECISION_TARGET_GONE', id };
    }
    if (!this.updateDelivery(id, `delivery_state = 'waiting', delivery_failure_code = NULL, delivery_target_session_key = ?`, unchanged, [sessionKey])) {
      return this.refusal(id);
    }
    this.delivery.restartWait(id);
    await this.delivery.enqueue(id);
    return this.deliveryView(id);
  }

  // @req FR-DEC-006 AC-8
  /** awaitingInput of this session turned false: its held deliveries are tried again. */
  sessionReady(sessionKey: string): void {
    this.delivery.retryWaiting(sessionKey);
  }

  // @req FR-DEC-006 AC-7 AC-8
  /** The backstop tick, and the resume after a restart: every delivery still waiting is tried again. */
  retryHeldDeliveries(): void {
    this.delivery.retryWaiting();
  }

  /** Resolves when every delivery attempt queued so far, and every Send all batch started so far, has run. */
  async deliveriesSettled(): Promise<void> {
    await this.batches.settled();
    await this.delivery.settled();
  }

  // @req FR-DEC-006 AC-7
  /** Before the store closes: no new attempt or batch result, and the ones under way finish and are recorded. */
  async stopDeliveries(): Promise<void> {
    await this.batches.stopAll();
    await this.delivery.stop();
  }

  // @req IR-DEC-008 AC-1
  /** The light Send all fields of a list row, read from the in-memory holds; no result text is built. */
  private batchFields(row: Omit<DecisionRequestRecord, 'deliveredText'>): Pick<DecisionListRow, 'deliveryReason' | 'batchAction' | 'batchExclusion'> {
    const facts = row.status === 'decided' && (row.deliveryState === 'waiting' || row.deliveryState === 'failed') ? this.batchFacts(row.id, row) : null;
    if (facts === null) return { deliveryReason: null, batchAction: null, batchExclusion: null };
    const choice = this.batchChoice(row.id, facts);
    return {
      deliveryReason: facts.reasons[0] ?? null,
      batchAction: 'action' in choice ? choice.action : null,
      batchExclusion: 'exclusion' in choice ? choice.exclusion : null,
    };
  }

  // @req IR-DEC-008 AC-1 AC-3
  /** The delivery of a request as Send all reads it; null for a request that does not exist. */
  private batchFacts(id: string, known?: Omit<DecisionRequestRecord, 'deliveredText'>): DecisionBatchDeliveryFacts | null {
    const row = known ?? getDecisionRequest(this.deps.db, id);
    if (!row) return null;
    const state = row.status === 'decided' ? row.deliveryState : 'none';
    const reasons = state === 'waiting' ? this.delivery.heldBy(id) : [];
    return {
      state, reasons, actions: decisionDeliveryActions(state, reasons), failure: state === 'failed' ? row.deliveryFailureCode : null,
      targetSessionKey: row.deliveryTargetSessionKey, decidedAt: row.decidedAt, deliveredAt: row.deliveredAt, enter: row.deliveryEnter === true,
    };
  }

  // @req IR-DEC-008 AC-1 AC-2 AC-3
  /** What Send all does with a request now: nothing more while a running batch has it, else the batch choice. */
  private batchChoice(id: string, facts: Pick<DecisionBatchDeliveryFacts, 'state' | 'reasons' | 'actions' | 'failure'>): ReturnType<typeof decisionBatchChoice> {
    return this.batches.owns(id) ? { exclusion: 'ALREADY_SENDING' } : decisionBatchChoice(facts);
  }

  // @req IR-DEC-008 AC-2
  /** Every decided request whose delivery waits or failed, in decided order, with what Send all does with it. */
  deliveryBatchPlan(): DecisionBatchPlanItem[] {
    return listDecisionRequests(this.deps.db, 'decided')
      .filter((row) => row.deliveryState === 'waiting' || row.deliveryState === 'failed')
      .sort((a, b) => (a.decidedAt ?? '').localeCompare(b.decidedAt ?? '') || a.id.localeCompare(b.id))
      .map((row) => {
        const view = this.delivery.view(row);
        const choice = this.batchChoice(row.id, view);
        return {
          id: row.id, title: row.title, targetSessionKey: view.targetSessionKey, decidedAt: row.decidedAt, waitingSince: view.waitingSince,
          state: view.state, reason: view.reason, failure: view.failure,
          action: 'action' in choice ? choice.action : null, exclusion: 'exclusion' in choice ? choice.exclusion : null,
          firstLine: (view.text ?? '').split('\n').find((line) => line.trim() !== '')?.trim() ?? '',
        };
      });
  }

  // @req IR-DEC-008 AC-2
  /** The Send all batches still running, so a screen opened again can show their progress and stop them. */
  runningDeliveryBatches(): DecisionBatchView[] {
    return this.batches.running();
  }

  // @req IR-DEC-008 AC-3
  /** Starts a Send all batch; it answers at once and runs on. */
  startDeliveryBatch(input: { ids?: unknown; modes?: unknown }): DecisionBatchOutcome {
    const started = this.batches.start(input);
    return started.ok ? started : invalid(started.reason);
  }

  // @req IR-DEC-008 AC-6
  deliveryBatch(batchId: string): DecisionBatchOutcome {
    const batch = this.batches.get(batchId);
    return batch === null ? { ok: false, code: 'DECISION_BATCH_NOT_FOUND', id: batchId } : { ok: true, batch };
  }

  // @req IR-DEC-008 AC-7
  stopDeliveryBatch(batchId: string): DecisionBatchOutcome {
    const batch = this.batches.stop(batchId);
    return batch === null ? { ok: false, code: 'DECISION_BATCH_NOT_FOUND', id: batchId } : { ok: true, batch };
  }

  // @req FR-DEC-006 AC-9
  /** One conditional update of the delivery columns, notified when it won. */
  private updateDelivery(id: string, set: string, from: { where: string; params: readonly unknown[] }, setParams: readonly unknown[] = []): boolean {
    const won = Number(this.deps.db.prepare(`UPDATE decision_requests SET ${set} WHERE id = ? AND ${from.where}`)
      .run(...setParams, id, ...from.params).changes) > 0;
    if (won) this.deps.notifier.changed(id);
    return won;
  }

  // @req FR-DEC-001 AC-8
  /** The tabs of these session keys closed: their requests stay, now with requesterAlive false. */
  requestersGone(sessionKeys: readonly string[]): void {
    if (sessionKeys.length === 0) return;
    const rows = this.deps.db.prepare(`SELECT id FROM decision_requests
      WHERE status IN ('pending', 'decided') AND requester_session_key IN (${sessionKeys.map(() => '?').join(', ')})
      ORDER BY created_at, id`).all(...sessionKeys) as Array<{ id: string }>;
    for (const row of rows) this.deps.notifier.changed(row.id);
    // @req FR-DEC-006 AC-9
    for (const sessionKey of sessionKeys) this.delivery.retryWaiting(sessionKey);
  }

  // @req FR-DEC-001 AC-3 AC-10
  /**
   * One conditional update from every status that DECISION_STATUS_TRANSITIONS lets reach the new one; the follow-up
   * writes share its transaction. No lock: a request that changed meanwhile simply matches no row.
   */
  private transition(id: string, to: DecisionStatus, rule: TransitionRule, alsoWrite: () => void): DecisionOutcome {
    const { db } = this.deps;
    const from = DECISION_STATUSES.filter((status) => DECISION_STATUS_TRANSITIONS[status].includes(to));
    const allowedFrom = `status IN (${from.map(() => '?').join(', ')})${rule.where ? ` AND ${rule.where}` : ''}`;
    // @req FR-DEC-001 AC-5
    const allowedParams = [...from, ...(rule.whereParams ?? [])];
    const document = rule.closesWithoutDocument ? this.documentOrUnavailable(id) : this.requireDocument(id, allowedFrom, allowedParams);
    if (!document.ok) return document;
    const won = inTransaction(db, () => {
      const changes = db.prepare(`UPDATE decision_requests SET status = ?${rule.set ? `, ${rule.set}` : ''}
        WHERE id = ? AND ${allowedFrom}`)
        .run(to, ...(rule.setParams ?? []), id, ...allowedParams).changes;
      if (Number(changes) === 0) return false;
      alsoWrite();
      return true;
    });
    return won ? this.changed(id, document) : this.refusal(id, document);
  }

  // @req FR-DEC-001 AC-5 AC-10
  /** Closing without a decision needs no request content, and the questions still waiting are superseded. */
  // @req FR-DEC-012 AC-5
  private closeUndecided(id: string, to: 'dismissed' | 'cancelled'): DecisionOutcome {
    const held = this.questionSessions(id);
    const closed = this.transition(id, to, { closesWithoutDocument: true }, () => {
      this.dropImport(id);
      this.supersedeWaitingQuestions(id);
    });
    if (closed.ok) this.releaseQuestionHolds(held);
    return closed;
  }

  // @req FR-DEC-013 AC-4 AC-5
  /**
   * A new request (byId) replaced this one: while it is still pending it turns superseded with its waiting questions and
   * records byId, through one conditional update; in any other state the new request's replaces_id is the only record of it.
   */
  private supersede(id: string, byId: string): void {
    const { db, notifier } = this.deps;
    const superseded = inTransaction(db, () => {
      const changes = db.prepare(`UPDATE decision_requests SET status = 'superseded', superseded_by = ? WHERE id = ? AND ${PENDING_ONLY}`)
        .run(byId, id).changes;
      if (Number(changes) === 0) return false;
      this.dropImport(id);
      this.supersedeWaitingQuestions(id);
      return true;
    });
    if (!superseded) return;
    notifier.changed(id);
    // @req FR-DEC-012 AC-5
    this.releaseQuestionHolds(this.questionSessions(id));
  }

  // @req FR-DEC-001 AC-5
  private supersedeWaitingQuestions(id: string): void {
    this.deps.db.prepare("UPDATE decision_explanations SET state = 'superseded' WHERE request_id = ? AND state = 'asked'").run(id);
  }

  private changed(id: string, document: RequestDocument): DecisionOutcome {
    this.deps.notifier.changed(id);
    return this.outcome(id, document);
  }

  private refusal(id: string, document?: RequestDocument): DecisionFailure {
    const current = this.outcome(id, document);
    return current.ok ? { ok: false, code: 'DECISION_STATE_CONFLICT', decision: current.decision } : current;
  }

  // @req FR-DEC-027 AC-1 AC-2 AC-6
  /**
   * Finds requests by the text of their parts: through the index when it can answer, else by substring. Parts are
   * ranked, grouped by request and filtered before the cut to limit. Each request carries its final answer summary.
   */
  async search(input: DecisionSearchInput): Promise<DecisionSearchOutcome> {
    const checked = searchInputOf(input);
    if (!checked.ok) return checked;
    const { db, searchIndex } = this.deps;
    const { query, workspace, limit } = checked;
    const answer: DecisionIndexAnswer = searchIndex
      ? await searchIndex.search(query, workspace === undefined ? listDecisionSearchScopeKeys(db) : [workspace], Math.max(1, countDecisionSearchParts(db)))
      : { mode: 'substring' };
    const rows = new Map<string, DecisionRequestRecord | undefined>();
    const rowOf = (id: string): DecisionRequestRecord | undefined => {
      if (!rows.has(id)) rows.set(id, getDecisionRequest(db, id));
      return rows.get(id);
    };
    const ranked = answer.mode === 'index' ? this.indexRanked(answer) : this.substringRanked(query, workspace, rowOf);
    const accepts = (id: string): boolean => {
      const row = rowOf(id);
      if (!row) return false;
      const created = Date.parse(row.createdAt);
      return (checked.status === undefined || row.status === checked.status)
        && (checked.requesterSessionKey === undefined || row.requesterSessionKey === checked.requesterSessionKey)
        && (workspace === undefined || row.workspaceId === workspace)
        && (checked.since === undefined || created >= checked.since)
        && (checked.until === undefined || created < checked.until);
    };
    const groups = groupDecisionParts(ranked, accepts, limit);
    const shown = groups.flatMap((group) => group.parts);
    // @req FR-DEC-027 AC-1: with the index, each excerpt is centred where the index's analyzer matched the part.
    const offsets = answer.mode === 'index' && searchIndex && shown.length > 0
      ? await searchIndex.locate(query, shown.map((part) => part.content))
      : null;
    const matchedAt = new Map(shown.map((part, index) => [part.id, offsets?.[index] ?? null]));
    const requests = groups.map(({ requestId, parts }): DecisionSearchResult => {
      const row = rowOf(requestId) as DecisionRequestRecord;
      const matches = parts.map((part) => ({ locator: part.locator, excerpt: decisionSearchExcerpt(part.content, query, matchedAt.get(part.id) ?? null) }));
      return { id: row.id, title: row.title, status: row.status, summary: this.searchSummary(row), matches };
    });
    return { ok: true, mode: answer.mode, requests };
  }

  private indexRanked(answer: Extract<DecisionIndexAnswer, { mode: 'index' }>): RankedDecisionPart[] {
    const parts = new Map(getDecisionSearchParts(this.deps.db, answer.hits.map((hit) => hit.id)).map((part) => [part.id, part]));
    return answer.hits.flatMap((hit) => {
      const part = parts.get(hit.id);
      return part ? [{ part, score: hit.score }] : [];
    });
  }

  // @req FR-DEC-027 AC-6: ranked by how often the query occurs, the newer request first on a tie.
  private substringRanked(query: string, workspace: string | undefined, rowOf: (id: string) => DecisionRequestRecord | undefined): RankedDecisionPart[] {
    const createdOf = (id: string): string => rowOf(id)?.createdAt ?? '';
    return listDecisionSearchParts(this.deps.db, workspace)
      .map((part) => ({ part, score: substringScore(part.content, query) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score
        || createdOf(b.part.requestId).localeCompare(createdOf(a.part.requestId))
        || b.part.requestId.localeCompare(a.part.requestId)
        || a.part.id - b.part.id);
  }

  /** At most DECISION_SEARCH_SUMMARY_MAX code points of the answer result text of a decided request, else empty. */
  private searchSummary(row: DecisionRequestRecord): string {
    if (row.status !== 'decided') return '';
    const result = this.resultText(row.id);
    return result.ok ? firstCodePoints(result.text, DECISION_SEARCH_SUMMARY_MAX) : '';
  }

  // @req FR-DEC-027 AC-3
  /** Rewrites the search parts of one request and hands the changed and removed parts to the index. */
  private rewriteSearchParts(id: string): void {
    const { db, clock, searchIndex } = this.deps;
    try {
      const row = getDecisionRequest(db, id);
      if (!row) return;
      const read = this.readDocument(id);
      const parts = decisionSearchParts({
        request: read.ok ? read.request : { title: row.title },
        answers: listDecisionAnswers(db, id, row.revision),
        overallNote: row.overallNote,
        explanations: listDecisionExplanationTexts(db, id),
      });
      const { changed, removed } = rewriteDecisionSearchParts(db, id, row.workspaceId, parts, clock.now().toISOString());
      for (const partId of removed) searchIndex?.removed(partId);
      for (const partId of changed) searchIndex?.changed(partId);
    } catch (error) {
      console.warn(`[decision] the search parts of ${id} could not be rewritten: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // @req FR-DEC-001 AC-1
  // @req DR-DEC-001 AC-7
  /** The current state; document is the request read earlier, or read now. */
  private outcome(id: string, document?: RequestDocument): DecisionOutcome {
    const row = getDecisionRequest(this.deps.db, id);
    if (!row) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    const read = document ?? this.readDocument(id);
    if (!read.ok) return read;
    return { ok: true, decision: this.record(row, read) };
  }

  // @req FR-DEC-001 AC-1
  // @req DR-DEC-001 AC-7
  /** The record of a row already read, with its request document. */
  private record(row: DecisionRequestRecord, read: Extract<RequestDocument, { ok: true }>): DecisionRecord {
    const { db, clock } = this.deps;
    return {
      ...row,
      ...getDecisionAppliedMark(db, row.id),
      stale: this.isStale(row, clock.now().getTime()),
      requesterAlive: this.requesterAlive(row),
      replacedBy: this.replacedBy(row),
      request: read.request,
      ...(read.unavailable === undefined ? {} : { documentUnavailable: read.unavailable }),
      draft: listDecisionAnswers(db, row.id, 0),
      answers: row.revision > 0 ? listDecisionAnswers(db, row.id, row.revision) : [],
      stagedImport: this.stagedImportOf(row, read.request),
      ...this.versionView(row.id, read.request),
    };
  }

  // @req FR-DEC-026 AC-2 AC-11 AC-12
  /** The version of the body, what changed after the version the user has seen, and the reason of the latest unseen revise. */
  private versionView(id: string, request: unknown): { requestVersion: number; changes: DecisionBodyChange[]; reviseReason: string | null } {
    const state = getDecisionVersionState(this.deps.db, id) ?? { requestVersion: 1, seenRequestVersion: 1 };
    if (state.requestVersion <= state.seenRequestVersion) return { requestVersion: state.requestVersion, changes: [], reviseReason: null };
    const versions = listDecisionVersions(this.deps.db, id);
    const seen = versions.find((entry) => entry.version === state.seenRequestVersion + 1);
    const latest = versions.find((entry) => entry.version === state.requestVersion);
    const earlier = seen === undefined ? undefined : parseJson(seen.bodyBefore);
    return {
      requestVersion: state.requestVersion,
      changes: earlier === undefined ? [] : decisionChanges(earlier, request),
      reviseReason: latest?.reason ?? null,
    };
  }

  // @req DR-DEC-001 AC-4 AC-7
  /** A missing or cut-short request_json is an answer, not an exception. */
  private readDocument(id: string): RequestDocument {
    const text = getDecisionRequestJson(this.deps.db, id);
    if (typeof text !== 'string') {
      return { ok: false, code: 'DECISION_DOCUMENT_UNAVAILABLE', id, reason: 'the request body is missing' };
    }
    const request = parseJson(text);
    return isJsonObject(request)
      ? { ok: true, request }
      : { ok: false, code: 'DECISION_DOCUMENT_UNAVAILABLE', id, reason: 'the stored request body is not a JSON object' };
  }

  // @req FR-DEC-001 AC-5 AC-10
  /** The request, or a stand-in naming why it cannot be read: for answers that need no request content. */
  private documentOrUnavailable(id: string): ReadOrStandIn {
    const read = this.readDocument(id);
    return read.ok ? read : standIn(read);
  }

  // @req FR-DEC-001 AC-10
  /**
   * The request a change needs. When it cannot be read, a change the request's state allows (allowedFrom, a
   * WHERE condition with its params) answers DECISION_DOCUMENT_UNAVAILABLE; any other change answers the current state.
   */
  private requireDocument(id: string, allowedFrom: string, params: readonly unknown[]): Extract<RequestDocument, { ok: true }> | DecisionFailure {
    const read = this.readDocument(id);
    if (read.ok) return read;
    const allowed = this.deps.db.prepare(`SELECT 1 AS allowed FROM decision_requests WHERE id = ? AND ${allowedFrom}`)
      .get(id, ...params) !== undefined;
    return allowed ? read : this.refusal(id, standIn(read));
  }

  // @req FR-DEC-013 AC-4 AC-5
  /** The request that superseded this one, recorded when it did; null in any other state. */
  private replacedBy(row: Pick<DecisionRequestRecord, 'id' | 'status'>): string | null {
    return row.status === 'superseded' ? getDecisionSupersededBy(this.deps.db, row.id) : null;
  }

  // @req FR-DEC-008 AC-2
  /** The draft's answered items, counted as the window counts them (answersItem); the submit check shares only its min rule. */
  private draftAnswered(id: string): number {
    const read = this.readDocument(id);
    const items = read.ok ? (read.request as { items?: unknown }).items : undefined;
    return listDecisionAnswers(this.deps.db, id, 0)
      .filter((answer) => answersItem(answer, Array.isArray(items) ? items[answer.itemNo - 1] : undefined)).length;
  }

  // @req FR-DEC-001 AC-7
  private isStale(row: Pick<DecisionRequestRecord, 'status' | 'createdAt'>, nowMs: number): boolean {
    return row.status === 'pending' && nowMs - Date.parse(row.createdAt) > DECISION_STALE_AFTER_MS;
  }

  // @req FR-DEC-001 AC-8
  private requesterAlive(row: Pick<DecisionRequestRecord, 'requesterSessionKey'>): boolean {
    return row.requesterSessionKey !== null && this.deps.sessions.isOpen(row.requesterSessionKey);
  }

  // @req FR-DEC-001 AC-3
  // @req FR-DEC-013 AC-2
  /**
   * What a submit or a correction decides: the checked answers and Press Enter too, every multiple item held to its min
   * as the window holds it. The answer decided for an item is the last one the input names, else the draft's; options
   * and written own text count toward min (max counts options only), and Decide later is an answer whatever min is.
   * An item with nothing chosen is unanswered, which the server leaves to the window as it does for every item type,
   * so only an answer with at least one and fewer than min is refused. A draft is not held to min: it may be half done.
   * Without withDraft only the input is judged: an item the input does not name is unanswered.
   */
  private checkDecision(id: string, input: DecisionDraftInput, status: DecisionStatus, withDraft = true): CheckedAnswers | DecisionFailure {
    const checked = this.checkDraft(id, input, status);
    if (!checked.ok) return checked;
    if (input.pressEnter !== undefined && typeof input.pressEnter !== 'boolean') return invalid('pressEnter must be true or false');
    const { items } = checked;
    if (!Array.isArray(items)) return checked;
    const draft = withDraft ? listDecisionAnswers(this.deps.db, id, 0) : [];
    for (const [index, item] of items.entries()) {
      const min = multipleMinOf(item);
      if (min === undefined) continue;
      const itemNo = index + 1;
      const answer = [...checked.answers].reverse().find((candidate) => candidate.itemNo === itemNo)
        ?? draft.find((candidate) => candidate.itemNo === itemNo);
      if (!answer || answer.via === 'deferred') continue;
      const count = chosenCount(answer);
      if (count > 0 && count < min) return answerInvalid(`item ${itemNo} takes at least ${min} answers`);
    }
    return checked;
  }

  // @req FR-DEC-001 AC-4
  // @req IR-DEC-001 AC-4
  // @req IR-DEC-001 AC-8
  /**
   * The answers as the database takes them, or why not. A request that is no longer pending answers its state
   * first; the conditional update stays the final judge. Each answer must fit the item of the stored request it
   * names, a text answer within that item's maxLength; while that request cannot be read only the form types and the
   * note limit are checked, and the change answers why it cannot.
   * The items of the stored request come with the answers, so a submit reads the request once.
   */
  private checkDraft(id: string, input: DecisionDraftInput, status: DecisionStatus = 'pending'): CheckedAnswers | DecisionFailure {
    const request = getDecisionRequest(this.deps.db, id);
    if (!request) return { ok: false, code: 'DECISION_NOT_FOUND', id };
    if (request.status !== status) return this.refusal(id, this.documentOrUnavailable(id));
    if (!isOptionalText(input.overallNote)) return invalid('overallNote must be text');
    if (isLongerThanNoteLimit(input.overallNote)) return noteTooLong(`overallNote is longer than ${DECISION_NOTE_MAX_CHARS} characters`);
    const read = this.readDocument(id);
    const items = read.ok ? (read.request as { items?: unknown }).items : undefined;
    const { answers } = input;
    if (answers === undefined) return { ok: true, answers: [], items };
    if (!Array.isArray(answers)) return invalid('answers must be an array');
    const checked: DecisionAnswerInput[] = [];
    for (const [index, answer] of answers.entries()) {
      const problem = answerProblem(answer, request.formTypes);
      if (problem) return invalid(`answers[${index}]: ${problem}`);
      const shaped = { ...(answer as DecisionAnswerInput), selectedOptionKeys: (answer as DecisionAnswerInput).selectedOptionKeys ?? [] };
      if (isLongerThanNoteLimit(shaped.note)) return noteTooLong(`answers[${index}]: note is longer than ${DECISION_NOTE_MAX_CHARS} characters`);
      const item = Array.isArray(items) ? items[shaped.itemNo - 1] : undefined;
      const misfit = answerFormProblem(shaped, request.formTypes[shaped.itemNo - 1], isJsonObject(item) ? item : undefined);
      if (misfit) return answerInvalid(`answers[${index}]: ${misfit}`);
      if (isJsonObject(item) && isLongerThanItemLimit(shaped.text, item.maxLength)) {
        return textTooLong(`answers[${index}]: text is longer than the ${item.maxLength} characters item ${shaped.itemNo} takes`);
      }
      checked.push(shaped);
    }
    return { ok: true, answers: checked, items };
  }
}

// @req IR-DEC-004 AC-2
/**
 * The item an explanation is for: its number from 1, or its key. A key needs the stored request; while that cannot be
 * read only numbers are accepted.
 */
function explainedItemNo(
  row: DecisionRequestRecord,
  document: Extract<RequestDocument, { ok: true }>,
  item: unknown,
): number | Extract<DecisionFailure, { code: 'DECISION_INVALID' | 'DECISION_DOCUMENT_UNAVAILABLE' }> {
  if (typeof item === 'number') {
    return Number.isInteger(item) && item >= 1 && item <= row.formTypes.length
      ? item
      : invalid(`item must be one of the ${row.formTypes.length} item numbers or an item key`);
  }
  if (typeof item !== 'string' || item === '') return invalid('item must be an item number or an item key');
  if (document.unavailable !== undefined) return { ok: false, code: 'DECISION_DOCUMENT_UNAVAILABLE', id: row.id, reason: document.unavailable };
  const items = (document.request as { items?: unknown }).items;
  const index = Array.isArray(items) ? items.findIndex((candidate) => isJsonObject(candidate) && candidate.key === item) : -1;
  return index >= 0 ? index + 1 : invalid(`item ${item} is not an item key of ${row.id}`);
}

// @req IR-DEC-004 AC-2
/** The stored body of an answer: the markdown as written, then the references it cites, if any. */
function explanationBody(markdown: string, references: readonly DecisionExplainReference[] = []): string {
  if (references.length === 0) return markdown;
  const cited = references.map(({ key, title, body, source }) => [
    title ? `**${key}** ${title}` : `**${key}**`,
    ...(body ? [body] : []),
    ...(source ? [`Source: ${source}`] : []),
  ].join('\n\n'));
  return [markdown, '**References**', ...cited].join('\n\n');
}

/** Answers checked against the stored request, with that request's items (undefined while it cannot be read). */
type CheckedAnswers = { ok: true; answers: DecisionAnswerInput[]; items: unknown };

const EXPECTED_REVISION_REASON = 'expectedRevision must be the revision of the decision, a whole number from 1';
const isRevision = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;

const isOptionalText = (value: unknown): boolean => value === undefined || value === null || typeof value === 'string';

/** The diagrams of an export call: an array whose entries each carry a text sourceHash and a text svg. */
const isDiagramList = (value: unknown): value is DecisionExportDiagram[] => Array.isArray(value)
  && value.every((entry) => isJsonObject(entry) && typeof entry.sourceHash === 'string' && typeof entry.svg === 'string');

function answerProblem(answer: unknown, formTypes: readonly DecisionFormType[]): string | undefined {
  if (typeof answer !== 'object' || answer === null) return 'not an object';
  const { itemNo, itemKey, selectedOptionKeys, otherText, text, note, via } = answer as Record<string, unknown>;
  if (!Number.isInteger(itemNo) || (itemNo as number) < 1 || (itemNo as number) > formTypes.length) {
    return `itemNo must name one of the ${formTypes.length} items`;
  }
  if (selectedOptionKeys !== undefined
    && (!Array.isArray(selectedOptionKeys) || !selectedOptionKeys.every((key) => typeof key === 'string'))) {
    return 'selectedOptionKeys must be an array of option keys';
  }
  if (![itemKey, otherText, text, note].every(isOptionalText)) return 'itemKey, otherText, text and note must be text';
  if (via !== undefined && !DECISION_ANSWER_VIAS.includes(via as DecisionAnswerVia)) return `via must be one of ${DECISION_ANSWER_VIAS.join(', ')}`;
  return undefined;
}

// @req IR-DEC-001 AC-4
function isLongerThanNoteLimit(note: unknown): boolean {
  return typeof note === 'string' && isLongerThan(note, DECISION_NOTE_MAX_CHARS);
}

// @req IR-DEC-001 AC-8
/** Whether a text answer is longer than the maxLength its stored item sets, in code points; an item that sets none takes any length. */
function isLongerThanItemLimit(text: unknown, maxLength: unknown): boolean {
  return typeof text === 'string' && Number.isInteger(maxLength) && (maxLength as number) > 0 && isLongerThan(text, maxLength as number);
}

/** What min counts: the options chosen and written own text (max counts options only). */
const chosenCount = (answer: Pick<DecisionAnswerInput, 'selectedOptionKeys' | 'otherText'>): number =>
  answer.selectedOptionKeys.length + (isFilledText(answer.otherText) ? 1 : 0);

/** The key the stored request gives an item, or null for an item without one. */
const storedItemKey = (item: unknown): string | null => (isJsonObject(item) && typeof item.key === 'string' ? item.key : null);

/** The min of a multiple item; undefined for any other item and for a min below one. */
function multipleMinOf(item: unknown): number | undefined {
  const min = isJsonObject(item) && item.type === 'multiple' ? item.min : undefined;
  return Number.isInteger(min) && (min as number) >= 1 ? min as number : undefined;
}

// @req FR-DEC-008 AC-2
// @req FR-DEC-003 AC-8
/** Whether an answer answers its item: Decide later, written text, or enough chosen to reach the item's min, one at least. */
function answersItem(answer: Pick<DecisionAnswerInput, 'selectedOptionKeys' | 'otherText' | 'text' | 'via'>, item: unknown): boolean {
  if (answer.via === 'deferred') return true;
  if (isFilledText(answer.text)) return true;
  return chosenCount(answer) >= (multipleMinOf(item) ?? 1);
}

const hasText = (value: unknown): boolean => typeof value === 'string' && value !== '';

// @req IR-DEC-001 AC-4
/**
 * Why an answer does not fit its item: option keys only on single and multiple items and only keys the item offers,
 * each once, one choice at most on a single item and no more than max on a multiple one, own text (otherText) only
 * where allowOther is not false, and free text only on text items. item is undefined while the request cannot be read.
 */
function answerFormProblem(answer: DecisionAnswerInput, formType: DecisionFormType, item: Record<string, unknown> | undefined): string | undefined {
  const keys = answer.selectedOptionKeys;
  const ownText = hasText(answer.otherText);
  if (formType === 'text') {
    if (keys.length > 0) return 'a text item takes no option keys';
    return ownText ? 'a text item takes no own text' : undefined;
  }
  if (hasText(answer.text)) return `a ${formType} item takes option keys or own text, not free text`;
  if (new Set(keys).size !== keys.length) return 'an option key is named twice';
  const offered = Array.isArray(item?.options) ? item.options.map((option) => (isJsonObject(option) ? textOf(option.key) : undefined)) : undefined;
  const unknown = offered ? keys.find((key) => !offered.includes(key)) : undefined;
  if (unknown !== undefined) return `${unknown} is not an option of this item`;
  if (ownText && item?.allowOther === false) return 'this item does not take own text';
  if (formType === 'single' && keys.length + (ownText ? 1 : 0) > 1) return 'a single item takes one option or own text';
  const max = item?.max;
  if (formType === 'multiple' && Number.isInteger(max) && keys.length > (max as number)) return `this item takes at most ${max} options`;
  return undefined;
}

/** Enough of the request for the database to store it; the full schema check belongs to the request validation. */
function requestBodyProblem(body: string): string | undefined {
  if (!isWellFormedUnicode(body)) return 'the request is not well-formed Unicode';
  const parsed = parseJson(body);
  if (!isJsonObject(parsed)) return 'the request must be a JSON object';
  const { items } = parsed;
  if (!Array.isArray(items)) return 'the request must have an items array';
  const unknownType = items.findIndex((item) => !DECISION_FORM_TYPES.includes((item as { type?: unknown } | null)?.type as DecisionFormType));
  return unknownType >= 0 ? `items[${unknownType}].type must be one of ${DECISION_FORM_TYPES.join(', ')}` : undefined;
}

/** A JSON object: not null and not an array. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
