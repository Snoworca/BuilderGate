// FR-DEC-001: the one owner of the decision request rules. REST routes and MCP tools call it and keep no
// rule of their own, so the same input through either leaves the same stored state.
import { inTransaction, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import { formatDecisionResult, frameLangOf, type DecisionResultAnswer, type DecisionResultSource } from './decisionTerminalText.js';
import { isLongerThan, textOf } from './decisionRequestText.js';
import { DECISION_CANCELLABLE_REVISION, DecisionDelivery, decisionDeliveryAccepts, type DecisionDeliveryView, type DecisionPaster, type DecisionTerminal } from './decisionDelivery.js';
import {
  DECISION_ANSWER_VIAS,
  DECISION_FORM_TYPES,
  DECISION_STATUSES,
  decisionBodyHash,
  getDecisionRequest,
  getDecisionDeliveredRevision,
  getDecisionRequestJson,
  getDecisionSupersededBy,
  getDecisionUiLang,
  insertDecisionRequest,
  isWellFormedUnicode,
  listDecisionAnswers,
  listDecisionRequests,
  writeDecisionAnswers,
  type DecisionAnswerInput,
  type DecisionAnswerRecord,
  type DecisionAnswerVia,
  type DecisionFormType,
  type DecisionRequestRecord,
  type DecisionStatus,
} from './decisionDatabase.js';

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
}

/** A delivery action of the decision window; Cancel and edit is cancelDelivery, Copy text needs no server. */
export interface DecisionDeliveryActionInput {
  action?: unknown;
  /** The session to type into, for choose-session. */
  sessionKey?: unknown;
}

export type DecisionDeliveryOutcome = { ok: true; decision: DecisionRecord; delivery: DecisionDeliveryView } | DecisionFailure;

// @req IR-DEC-001 AC-4
/** Design D-117: the longest item note or overall note, in characters. */
export const DECISION_NOTE_MAX_CHARS = 2000;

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

export const DECISION_LIST_FILTERS = [...DECISION_STATUSES, 'all'] as const;
export type DecisionListFilter = (typeof DECISION_LIST_FILTERS)[number];

/** A list row: no request body, no answers, no typed text. */
export interface DecisionListRow extends Omit<DecisionRequestRecord, 'deliveredText'> {
  itemCount: number;
  stale: boolean;
  requesterAlive: boolean;
  pendingQuestions: number;
  /** FR-DEC-008 AC-2: the items whose draft holds an answer: an option, written text or Decide later. */
  draftAnswered: number;
  /** FR-DEC-009 AC-1: the answered explanation questions not yet read (read_at NULL), the header dot. */
  unreadAnswers: number;
}

export interface DecisionRecord extends DecisionRequestRecord {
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
}

export type DecisionFailure =
  | { ok: false; code: 'DECISION_NOT_FOUND'; id: string }
  | { ok: false; code: 'DECISION_INVALID'; reason: string }
  /** An answer names an option its item lacks, or takes a form its item type does not (IR-DEC-001 AC-4). */
  | { ok: false; code: 'DECISION_ANSWER_INVALID'; reason: string }
  /** An item note or the overall note is longer than DECISION_NOTE_MAX_CHARS (IR-DEC-001 AC-4). */
  | { ok: false; code: 'DECISION_NOTE_TOO_LONG'; reason: string }
  /** The request exists but its stored body (request_json) cannot be read; nothing was changed. */
  | { ok: false; code: 'DECISION_DOCUMENT_UNAVAILABLE'; id: string; reason: string }
  /** The change is not allowed from the state the request is in; decision is that state. */
  | { ok: false; code: 'DECISION_STATE_CONFLICT'; decision: DecisionRecord }
  /** Retry was offered, but the session the delivery types into is closed; nothing was changed (FR-DEC-006 AC-9). */
  | { ok: false; code: 'DECISION_TARGET_GONE'; id: string };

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

export type DecisionExplainOutcome =
  | { ok: true; decision: DecisionRecord; question: string; seq: number; state: string }
  | Extract<DecisionFailure, { code: 'DECISION_NOT_FOUND' | 'DECISION_INVALID' | 'DECISION_DOCUMENT_UNAVAILABLE' }>;

export type DecisionListing =
  | { ok: true; decisions: DecisionListRow[] }
  | Extract<DecisionFailure, { code: 'DECISION_INVALID' }>;

export type DecisionRegistration =
  | { ok: true; decision: DecisionRecord; duplicateOf: string | null }
  | Extract<DecisionFailure, { code: 'DECISION_INVALID' | 'DECISION_DOCUMENT_UNAVAILABLE' | 'DECISION_NOT_FOUND' }>;

type DocumentUnavailable = Extract<DecisionFailure, { code: 'DECISION_DOCUMENT_UNAVAILABLE' }>;
/** The parsed request document, read before a change so the answer matches what the change committed. */
type RequestDocument = { ok: true; request: unknown; unavailable?: string } | DocumentUnavailable;

/** closesWithoutDocument: the change needs no request content, so a lost document must not keep the request open. */
type TransitionRule = { set?: string; setParams?: unknown[]; where?: string; closesWithoutDocument?: boolean };

/** overall_note stays as it is unless the input names one, ui_lang unless the input names a frame language; parameters from draftFieldParams. */
const KEEP_OR_SET_DRAFT_FIELDS = `overall_note = CASE WHEN ? THEN ? ELSE overall_note END,
  ui_lang = COALESCE(?, ui_lang)`;
// @req FR-DEC-005 AC-2
const draftFieldParams = (input: DecisionDraftInput): [number, string | null, string | null] =>
  [...(input.overallNote === undefined ? [0, null] as const : [1, input.overallNote] as const), frameLangOf(input.uiLang) ?? null];

// @req FR-DEC-001 AC-3
// @req FR-DEC-013 AC-2
/** What deciding sets, for a submit and a correction alike: a new revision, decided now, waiting to be typed; parameters from decideParams. */
const DECIDE_FIELDS = `revision = revision + 1, decided_at = ?, delivery_state = 'waiting', delivery_enter = ?, ${KEEP_OR_SET_DRAFT_FIELDS}`;
const decideParams = (at: string, input: DecisionDraftInput): unknown[] => [at, input.pressEnter === true ? 1 : 0, ...draftFieldParams(input)];

/** WHERE condition of a change allowed only while the request is pending. */
const PENDING_ONLY = "status = 'pending'";

// @req FR-DEC-013 AC-2
/** WHERE condition of Decide again: a decided request at the expected revision (the one parameter) whose delivery ended. */
const CORRECTABLE = "status = 'decided' AND revision = ? AND delivery_state IN ('delivered', 'recorded')";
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

const standIn = (read: DocumentUnavailable): RequestDocument => ({ ok: true, request: null, unavailable: read.reason });

const invalid = (reason: string): Extract<DecisionFailure, { code: 'DECISION_INVALID' }> => ({ ok: false, code: 'DECISION_INVALID', reason });
const answerInvalid = (reason: string): DecisionFailure => ({ ok: false, code: 'DECISION_ANSWER_INVALID', reason });
const noteTooLong = (reason: string): DecisionFailure => ({ ok: false, code: 'DECISION_NOTE_TOO_LONG', reason });

export class DecisionService {
  private readonly delivery: DecisionDelivery;

  constructor(private readonly deps: DecisionServiceDeps) {
    const { db, clock, paster, notifier, terminal } = deps;
    this.delivery = new DecisionDelivery({ db, clock, paster, notifier, terminal, resultText: (id) => this.resultText(id) });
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
  get(id: string): DecisionOutcome {
    return this.outcome(id);
  }

  // @req FR-DEC-001 AC-1 AC-7 AC-8
  // @req FR-DEC-008 AC-2
  // @req FR-DEC-009 AC-1
  /** Longest wait first. Nothing is ever removed: a pending request older than a day is only marked stale. */
  list(filter: unknown = 'pending'): DecisionListing {
    if (!DECISION_LIST_FILTERS.includes(filter as DecisionListFilter)) {
      return invalid(`status must be one of ${DECISION_LIST_FILTERS.join(', ')}`);
    }
    const { db } = this.deps;
    const asked = countByRequest(db, `SELECT request_id, count(*) AS n FROM decision_explanations
      WHERE state = 'asked' GROUP BY request_id`);
    const drafted = countByRequest(db, 'SELECT request_id, count(*) AS n FROM decision_answers WHERE revision = 0 GROUP BY request_id');
    const unread = countByRequest(db, `SELECT request_id, count(*) AS n FROM decision_explanations
      WHERE state = 'answered' AND read_at IS NULL GROUP BY request_id`);
    const nowMs = this.deps.clock.now().getTime();
    const decisions = listDecisionRequests(db, filter === 'all' ? undefined : filter as DecisionStatus)
      .map(({ deliveredText: _typed, ...row }) => ({
        ...row,
        itemCount: row.formTypes.length,
        stale: this.isStale(row, nowMs),
        requesterAlive: this.requesterAlive(row),
        pendingQuestions: asked.get(row.id) ?? 0,
        draftAnswered: drafted.has(row.id) ? this.draftAnswered(row.id) : 0,
        unreadAnswers: unread.get(row.id) ?? 0,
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
    if (!document.ok) return document;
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
    return { ...stored, decision: this.record(getDecisionRequest(db, id) ?? row, document) };
  }

  pendingCount(): number {
    return Number((this.deps.db.prepare("SELECT count(*) AS n FROM decision_requests WHERE status = 'pending'").get() as { n: number }).n);
  }

  // @req FR-DEC-001 AC-1 AC-4
  /** Each item replaces the same item of the draft (revision 0); items not named keep their draft. */
  saveDraft(id: string, input: DecisionDraftInput): DecisionOutcome {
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
      writeDecisionAnswers(db, id, 0, checked.answers, at);
      return true;
    });
    return saved ? this.changed(id, document) : this.refusal(id, document);
  }

  // @req FR-DEC-001 AC-1 AC-3 AC-10
  /**
   * Of two submits for one pending request exactly one wins: the status changes through one conditional
   * update, and the answers are written in the same transaction. The loser gets the current state.
   * With expectedRevision it is Decide again instead (correct).
   */
  // @req FR-DEC-006 AC-2
  // @req FR-DEC-013 AC-2
  submit(id: string, input: DecisionDraftInput = {}): DecisionOutcome {
    if (input.expectedRevision !== undefined) return this.correct(id, input);
    const checked = this.checkDecision(id, input, 'pending');
    if (!checked.ok) return checked;
    const { db, clock } = this.deps;
    const at = clock.now().toISOString();
    const submitted = this.transition(id, 'decided', {
      set: `${DECIDE_FIELDS}, delivery_target_session_key = requester_session_key`,
      setParams: decideParams(at, input),
    }, () => this.writeRevision(id, checked.answers, at));
    // @req FR-DEC-006 AC-1
    if (submitted.ok) void this.delivery.enqueue(id);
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
  private correct(id: string, input: DecisionDraftInput): DecisionOutcome {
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
          delivery_failure_code = NULL, delivered_at = NULL, delivered_text = NULL, delivered_revision = ?,
          delivery_target_session_key = COALESCE(delivery_target_session_key, requester_session_key)
        WHERE id = ? AND ${CORRECTABLE}`).run(...decideParams(at, input), received, id, expected).changes;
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
      }),
    };
  }

  // @req FR-DEC-005 AC-1 AC-2
  // @req FR-DEC-013 AC-3
  /** The typed text of a revision's answers: the one formatting the delivery and the correction preview share. */
  private formatRevision(id: string, request: unknown, revision: Pick<DecisionResultSource, 'answers' | 'overallNote' | 'uiLang' | 'previousAnswers'>): string {
    return formatDecisionResult({ id, request, ...revision, explanationItems: this.askedExplanationItemNos(id) });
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
    const { db } = this.deps;
    const last = db.prepare(`SELECT COALESCE(max(CAST(substr(id, 2) AS INTEGER)), 0) AS n FROM decision_explanations
      WHERE request_id = ? AND id GLOB 'Q[0-9]*'`).get(id) as { n: number };
    const question = `Q${Number(last.n) + 1}`;
    db.prepare(`INSERT INTO decision_explanations (id, request_id, item_no, question, asked_at, state)
      VALUES (?, ?, ?, '', NULL, 'answered')`).run(question, id, itemNo);
    return question;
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
        delivery_target_session_key = NULL, delivery_enter = NULL`,
      where: `delivery_state = 'waiting' AND revision = ${DECISION_CANCELLABLE_REVISION}`,
    }, () => {
      db.prepare('DELETE FROM decision_answers WHERE request_id = ? AND revision = (SELECT revision + 1 FROM decision_requests WHERE id = ?)')
        .run(id, id);
    });
    if (cancelled.ok) this.delivery.forget(id);
    return cancelled;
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
   * when the delivery view offers it, and Record only also wherever Choose another session is, because the target picker
   * carries it. An action not accepted, or any action while the result is being typed, is refused with the current state.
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

  /** Resolves when every delivery attempt queued so far has run. */
  deliveriesSettled(): Promise<void> {
    return this.delivery.settled();
  }

  // @req FR-DEC-006 AC-7
  /** Before the store closes: no new attempt, and the ones under way finish and are recorded. */
  stopDeliveries(): Promise<void> {
    return this.delivery.stop();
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
    const document = rule.closesWithoutDocument ? this.documentOrUnavailable(id) : this.requireDocument(id, allowedFrom, from);
    if (!document.ok) return document;
    const won = inTransaction(db, () => {
      const changes = db.prepare(`UPDATE decision_requests SET status = ?${rule.set ? `, ${rule.set}` : ''}
        WHERE id = ? AND ${allowedFrom}`)
        .run(to, ...(rule.setParams ?? []), id, ...from).changes;
      if (Number(changes) === 0) return false;
      alsoWrite();
      return true;
    });
    return won ? this.changed(id, document) : this.refusal(id, document);
  }

  // @req FR-DEC-001 AC-5 AC-10
  /** Closing without a decision needs no request content, and the questions still waiting are superseded. */
  private closeUndecided(id: string, to: 'dismissed' | 'cancelled'): DecisionOutcome {
    return this.transition(id, to, { closesWithoutDocument: true }, () => this.supersedeWaitingQuestions(id));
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
      this.supersedeWaitingQuestions(id);
      return true;
    });
    if (superseded) notifier.changed(id);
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
      stale: this.isStale(row, clock.now().getTime()),
      requesterAlive: this.requesterAlive(row),
      replacedBy: this.replacedBy(row),
      request: read.request,
      ...(read.unavailable === undefined ? {} : { documentUnavailable: read.unavailable }),
      draft: listDecisionAnswers(db, row.id, 0),
      answers: row.revision > 0 ? listDecisionAnswers(db, row.id, row.revision) : [],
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
  private documentOrUnavailable(id: string): RequestDocument {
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
   */
  private checkDecision(id: string, input: DecisionDraftInput, status: DecisionStatus): CheckedAnswers | DecisionFailure {
    const checked = this.checkDraft(id, input, status);
    if (!checked.ok) return checked;
    if (input.pressEnter !== undefined && typeof input.pressEnter !== 'boolean') return invalid('pressEnter must be true or false');
    const { items } = checked;
    if (!Array.isArray(items)) return checked;
    const draft = listDecisionAnswers(this.deps.db, id, 0);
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
  /**
   * The answers as the database takes them, or why not. A request that is no longer pending answers its state
   * first; the conditional update stays the final judge. Each answer must fit the item of the stored request it
   * names; while that request cannot be read only the form types are checked, and the change answers why it cannot.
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

const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

const isOptionalText = (value: unknown): boolean => value === undefined || value === null || typeof value === 'string';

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

const isFilledText = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';

/** What min counts: the options chosen and written own text (max counts options only). */
const chosenCount = (answer: Pick<DecisionAnswerInput, 'selectedOptionKeys' | 'otherText'>): number =>
  answer.selectedOptionKeys.length + (isFilledText(answer.otherText) ? 1 : 0);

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
