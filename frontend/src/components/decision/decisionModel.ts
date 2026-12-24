// FR-DEC-003: what the decision window knows about a request and the user's choices, without React.
// The window reads the request document an agent uploaded, keeps the user's in-progress choices
// apart from the server record, and turns each choice into the answer the server stores.
import { readDecisionReferences, textOrNull, type DecisionReference } from './decisionReferences.ts';

export type DecisionStatus = 'pending' | 'decided' | 'cancelled' | 'dismissed' | 'superseded';
export type DecisionFormType = 'single' | 'multiple' | 'text';
export type DecisionAnswerVia = 'user' | 'recommended-fill' | 'deferred';

/** One stored answer, as GET /api/decisions/:id returns it in draft and answers. */
export interface DecisionAnswerRecord {
  requestId: string;
  revision: number;
  itemNo: number;
  itemKey: string | null;
  formType: DecisionFormType;
  selectedOptionKeys: string[];
  otherText: string | null;
  text: string | null;
  note: string | null;
  via: DecisionAnswerVia;
  updatedAt: string;
}

/** A request with its state, as GET /api/decisions/:id returns it. */
export interface DecisionRecord {
  id: string;
  title: string;
  status: DecisionStatus;
  revision: number;
  formTypes: DecisionFormType[];
  requesterSessionKey: string | null;
  requesterAlias: string;
  requesterTabId: string | null;
  agentKind: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  cwd: string | null;
  docHash: string;
  urlPath: string;
  replacesId: string | null;
  overallNote: string | null;
  createdAt: string;
  decidedAt: string | null;
  deliveryState: string;
  deliveryFailureCode: string | null;
  deliveryTargetSessionKey: string | null;
  deliveryEnter: boolean | null;
  deliveredAt: string | null;
  deliveredText: string | null;
  stale: boolean;
  requesterAlive: boolean;
  /** The request that superseded this one; null or absent unless this one is superseded (FR-DEC-013 AC-4). */
  replacedBy?: string | null;
  /** The request document as the agent uploaded it; null when the server cannot read it. */
  request: unknown;
  draft: DecisionAnswerRecord[];
  answers: DecisionAnswerRecord[];
  /** FR-DEC-018: the imported result that waits for the user, or was filled into the draft; null or absent when there is none. */
  stagedImport?: DecisionStagedImport | null;
  /** FR-DEC-026: the version of the request body, 1 until the agent revises it; absent from a server without revise. */
  requestVersion?: number;
  /** FR-DEC-026: what the agent changed after the version the user has seen. */
  changes?: DecisionBodyChange[];
  /** FR-DEC-026: the reason of the latest revise while its changes are unseen; null or absent otherwise. */
  reviseReason?: string | null;
  /** FR-DEC-026: every stored revise, when the read asked for them. */
  versions?: DecisionVersionEntry[];
}

// @req FR-DEC-026 AC-11
/** One change an agent's revise made; an edit carries only the fields that differ, absent ones as null. */
export interface DecisionBodyChange {
  target: 'background' | 'item' | 'option';
  kind: 'added' | 'edited' | 'removed';
  itemNo?: number;
  optionKey?: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

// @req FR-DEC-026 AC-15
/** One stored revise of the request, as the change history lists it. */
export interface DecisionVersionEntry {
  version: number;
  reason: string;
  createdAt: string;
  questionId: string | null;
  answerSeq: number | null;
}

// @req SEC-DEC-004 AC-1 AC-7
/** The frame addresses of the HTML background, issued for one window: blocked always, allowed only when it has scripts to allow. */
export interface DecisionBackgroundFrame {
  scripted: boolean;
  blocked: string;
  allowed: string | null;
}

/** Fresh frame addresses of a request; frame is null when it has no HTML background. */
export type DecisionBackgroundFrameResult =
  | { ok: true; frame: DecisionBackgroundFrame | null }
  | { ok: false; code: string; message: string };

/** One answer of an imported result: an answer without the request, revision and time the server adds when it is stored. */
export type DecisionStagedAnswer = Pick<DecisionAnswerRecord, 'itemNo' | 'itemKey' | 'selectedOptionKeys' | 'otherText' | 'text' | 'note' | 'via'>;

// @req FR-DEC-018 AC-4 AC-5 AC-6
/** FR-DEC-018: a result read from a decision file and kept by the server until the user fills the form with it or discards it. */
export interface DecisionStagedImport {
  /** The name written in the file; nobody verified it. */
  decidedBy: string;
  decidedAt: string;
  /** 'user' when this BuilderGate user imported it, else the session key of the agent that did over MCP. */
  stagedBy: string;
  stagedByAlias: string | null;
  stagedAt: string;
  filled: boolean;
  /** The result as the server would type it, plain text. */
  previewText: string;
  answers: DecisionStagedAnswer[];
}

/** 'user' in stagedBy: the result was imported in the decision window, not by an agent session. */
export const DECISION_IMPORT_BY_USER = 'user';

/** A list row of GET /api/decisions: no request body and no answers. */
export interface DecisionListRow {
  id: string;
  title: string;
  status: DecisionStatus;
  requesterAlias?: string;
  createdAt?: string;
  itemCount?: number;
  stale?: boolean;
  requesterAlive?: boolean;
  pendingQuestions?: number;
  /** FR-DEC-012 AC-8: the answered explanation questions not yet read. */
  unreadAnswers?: number;
  urlPath?: string;
}

/** One answer of a draft or submit body. */
export interface DecisionAnswerInput {
  itemNo: number;
  itemKey: string | null;
  selectedOptionKeys: string[];
  otherText: string | null;
  text: string | null;
  note: string | null;
  via: DecisionAnswerVia;
}

export interface DecisionDraftBody {
  answers: DecisionAnswerInput[];
  /** The UI language, which frames the result text when the request names none. */
  uiLang: string;
  /** Submit only: Press Enter too (FR-DEC-007 AC-1). */
  pressEnter?: boolean;
  /** Submit only: the revision of the decision being corrected, which makes the submit Decide again (FR-DEC-013 AC-2). */
  expectedRevision?: number;
  /** The additional request for the whole decision; absent keeps the one the server has (FR-DEC-007 AC-30). */
  overallNote?: string;
  /** Submit only: the version of the request the screen showed; the server refuses a stale one (FR-DEC-026 AC-14). */
  requestVersion?: number;
}

/** The server's answer to a read or a change; a refusal is an answer, and a refused change carries the current state. */
export type DecisionCallResult =
  | { ok: true; decision: DecisionRecord }
  | { ok: false; code: string; message: string; decision?: DecisionRecord };

/** The server's preview of a correction, or the refusal as readDecisionAnswer reads it. */
export type DecisionPreviewResult =
  | { ok: true; previewText: string }
  | Extract<DecisionCallResult, { ok: false }>;

/** FR-DEC-016: a diagram the browser drew, named by the sha256 of its mermaid source. */
export interface DecisionExportDiagram {
  sourceHash: string;
  svg: string;
}

export interface DecisionExportBody {
  theme: 'light' | 'dark';
  uiLang: string;
  diagrams: DecisionExportDiagram[];
}

export type DecisionExportResult =
  | { ok: true; blob: Blob; fileName: string; diagrams: { drawn: number; asSource: number } }
  | { ok: false; code: string; message: string };

/** FR-DEC-018 AC-3: one check the server made on a result text. */
export interface DecisionImportCheck {
  check: string;
  ok: boolean;
  answered?: number;
  total?: number;
}

export type DecisionImportResult =
  | { ok: true; decidedBy: string; decidedAt: string; checks: DecisionImportCheck[]; previewText: string }
  | { ok: false; code: string; message: string; decision?: DecisionRecord };

export type DecisionHoldReason = 'AGENT_NOT_FOREGROUND' | 'AGENT_LOOKED_FOR' | 'BRACKETED_PASTE_OFF' | 'AWAITING_INPUT' | 'REPLAY_PENDING' | 'SESSION_BUSY' | 'EXPLANATION_UNANSWERED';
export type DecisionDeliveryFailure = 'SESSION_GONE' | 'PASTE_NOT_ACCEPTED' | 'INPUT_BUSY';
export const DECISION_DELIVERY_ACTIONS = ['insert-now', 'retry', 'choose-session', 'record-only', 'cancel-and-edit', 'copy-text'] as const;
export type DecisionDeliveryAction = (typeof DECISION_DELIVERY_ACTIONS)[number];
/** The delivery actions that are a server call; Copy text needs none. */
export type DecisionDeliveryIntent = Exclude<DecisionDeliveryAction, 'copy-text'>;
/** The delivery actions of POST /api/decisions/:id/delivery. */
export type DecisionDeliveryPost = Exclude<DecisionDeliveryIntent, 'cancel-and-edit'>;

/** The delivery of a request as GET /api/decisions/:id/delivery reports it (FR-DEC-006). */
export interface DecisionDeliveryView {
  id: string;
  state: string;
  targetSessionKey: string | null;
  enter: boolean;
  /** The first hold reason, the one shown; null when not held. */
  reason: DecisionHoldReason | null;
  reasons: DecisionHoldReason[];
  waitingSince: string | null;
  elapsedMs: number | null;
  insertNowEmphasised: boolean;
  failure: DecisionDeliveryFailure | null;
  deliveredAt: string | null;
  /** The typed text once delivered, else the text delivery would type: the draft preview while pending. */
  text: string | null;
  actions: DecisionDeliveryAction[];
}

export type DecisionDeliveryResult =
  | { ok: true; decision: DecisionRecord; delivery: DecisionDeliveryView }
  | { ok: false; code: string; message: string; decision?: DecisionRecord };

/** A session the result can be typed into instead (FR-DEC-007 AC-4). */
export interface DecisionTargetCandidate {
  sessionKey: string;
  alias: string;
  cwd: string | null;
  agentKind: string | null;
  workspaceId: string | null;
}

/** The REST calls the window and useDecisions make; services/api.ts provides the real one. */
export interface DecisionClient {
  /** Null when the server has no decision store. */
  list(): Promise<DecisionListRow[] | null>;
  /** includeVersions adds every stored revise of the request (FR-DEC-026 AC-15). */
  get(id: string, options?: { includeVersions?: boolean }): Promise<DecisionCallResult>;
  saveDraft(id: string, body: DecisionDraftBody): Promise<DecisionCallResult>;
  submit(id: string, body: DecisionDraftBody): Promise<DecisionCallResult>;
  /** The delivery of the request, with the draft preview while it is pending. */
  delivery(id: string): Promise<DecisionDeliveryResult>;
  /** Insert now, Retry, Choose another session (sessionKey) or Record only. */
  deliveryAction(id: string, action: DecisionDeliveryPost, sessionKey?: string): Promise<DecisionDeliveryResult>;
  /** Cancel and edit: back to pending with the answers as the draft. */
  cancelDelivery(id: string): Promise<DecisionCallResult>;
  /** The open sessions the target picker offers. */
  targets(): Promise<DecisionTargetCandidate[]>;
  /** The text Decide again would type for these answers (expectedRevision set), built by the server; nothing is saved. */
  correctionPreview(id: string, body: DecisionDraftBody): Promise<DecisionPreviewResult>;
  /** FR-DEC-016: the request as one HTML file, with the diagrams the browser drew for it. */
  exportHtml(id: string, body: DecisionExportBody): Promise<DecisionExportResult>;
  /** FR-DEC-018: checks a result text and keeps it for the user to confirm; nothing is decided. */
  importResult(id: string, result: string): Promise<DecisionImportResult>;
  /** FR-DEC-018: copies the kept result into the draft. */
  fillImport(id: string): Promise<DecisionCallResult>;
  /** FR-DEC-018: drops the kept result. */
  discardImport(id: string): Promise<DecisionCallResult>;
  /** SEC-DEC-004 AC-1: fresh short-lived frame addresses of the HTML background, for one window. */
  backgroundFrame(id: string): Promise<DecisionBackgroundFrameResult>;
  /** FR-DEC-012: the explanation calls; absent where the window offers no Explain more. */
  explanation?: DecisionExplanationClient;
}

/** FR-DEC-012: one answer of an agent to an explanation question; a further answer is the next seq. */
export interface DecisionExplanationAnswer {
  seq: number;
  /** Markdown, drawn like the request body. */
  body: string;
  answeredAt: string;
  answeredBySessionKey: string | null;
  answeredByAlias: string | null;
}

export type DecisionExplanationAction = 'insert-now' | 'ask-again' | 'choose-session' | 'copy-text' | 'withdraw';
/** The explanation actions of POST /api/decisions/:id/explanations/:q. */
export type DecisionExplanationPost = 'insert-now' | 'ask-again' | 'choose-session';

/** FR-DEC-012: where a question stands; an answered, withdrawn or superseded question takes no more answers to it. */
export type DecisionExplanationState = 'asked' | 'answered' | 'withdrawn' | 'superseded';
/** FR-DEC-012 AC-5: whether the question's prompt is still to be typed, was typed, or could not be. */
export type DecisionExplanationDeliveryState = 'waiting' | 'delivered' | 'failed';

/** FR-DEC-012: an explanation question as GET /api/decisions/:id/explanations returns it. */
export interface DecisionExplanationView {
  id: string;
  itemNo: number;
  /** Empty for the whole item, and for a note the agent added unasked. */
  question: string;
  state: DecisionExplanationState;
  /** Null for a note the agent added unasked. */
  askedAt: string | null;
  deliveryState: DecisionExplanationDeliveryState;
  targetSessionKey: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  reasons: DecisionHoldReason[];
  actions: DecisionExplanationAction[];
  /** The prompt as typed, or as it would be typed: what Copy text copies. */
  text: string | null;
  answers: DecisionExplanationAnswer[];
}

export type DecisionExplanationsResult =
  | { ok: true; explanations: DecisionExplanationView[] }
  | { ok: false; code: string; message: string };

export interface DecisionAskBody {
  question: string;
  /** The UI language, which frames the prompt when the request names none. */
  uiLang: string;
  /** The session chosen in the target picker instead of the requester's. */
  sessionKey?: string;
}

/** FR-DEC-012: the explanation calls of the window; services/api.ts provides the real one. */
export interface DecisionExplanationClient {
  list(id: string): Promise<DecisionExplanationsResult>;
  ask(id: string, itemNo: number, body: DecisionAskBody): Promise<DecisionExplanationsResult>;
  withdraw(id: string, questionId: string): Promise<DecisionExplanationsResult>;
  act(id: string, questionId: string, action: DecisionExplanationPost, sessionKey?: string): Promise<DecisionExplanationsResult>;
  /**
   * answeredThrough: the answeredAt of the latest answer shown; an answer stored after it stays unread. requestVersion: the
   * version of the request the user has seen the changes of (FR-DEC-026 AC-13).
   */
  markRead(id: string, answeredThrough?: string, requestVersion?: number): Promise<DecisionExplanationsResult>;
}

export interface DecisionDocOption {
  key: string;
  label: string;
  description: string | null;
  pros: string[];
  cons: string[];
  recommended: boolean;
  recommendReason: string | null;
  /** An agent option of kind "decline"; it looks like any other option. */
  decline: boolean;
}

export interface DecisionDocItem {
  /** 1-based position, the itemNo of its answer. */
  no: number;
  key: string | null;
  type: DecisionFormType;
  /** The heading of the card: the first non-blank of title, question and key. */
  title: string;
  /** The question sentence shown under the heading; null when there is none or it is the heading itself. */
  question: string | null;
  detail: string | null;
  min: number | null;
  max: number | null;
  placeholder: string | null;
  maxLength: number | null;
  /** Whether Write my own is offered: never on a text item, otherwise unless the agent wrote allowOther:false. */
  allowOther: boolean;
  options: DecisionDocOption[];
}

export interface DecisionDocument {
  title: string;
  background: string | null;
  /** FR-DEC-004: what the reference keys in background, detail and answers stand for. */
  references: DecisionReference[];
  items: DecisionDocItem[];
}

/** The user's in-progress answer to one item. */
export interface DecisionChoice {
  readonly selected: readonly string[];
  /** Write my own is chosen. */
  readonly other: boolean;
  readonly otherText: string;
  /** The answer of a text item. */
  readonly text: string;
  readonly note: string;
  /** Decide later is chosen. */
  readonly later: boolean;
  /** FR-DEC-014 AC-1: the options were filled with the recommendation, not chosen by the user; absent when not. */
  readonly recommendedFill?: boolean;
}

export const EMPTY_CHOICE: DecisionChoice = Object.freeze({ selected: Object.freeze([]) as readonly string[], other: false, otherText: '', text: '', note: '', later: false });

const FORM_TYPES: readonly DecisionFormType[] = ['single', 'multiple', 'text'];

const recordOf = (value: unknown): Record<string, unknown> =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});
const wholeOrNull = (value: unknown): number | null => (Number.isInteger(value) ? value as number : null);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.map((entry) => String(entry)) : []);
/** The first value that reads as text other than spaces, or null. */
const firstFilled = (...values: unknown[]): string | null => {
  for (const value of values) {
    const text = textOrNull(value);
    if (text !== null && text.trim() !== '') return text;
  }
  return null;
};

// @req FR-DEC-003 AC-3 AC-5 AC-6
// @req FR-DEC-004 AC-1
/** The uploaded document as the window draws it; anything unreadable reads as absent rather than failing the window. */
export function readDecisionDocument(request: unknown): DecisionDocument {
  const fields = recordOf(request);
  const items = Array.isArray(fields.items) ? fields.items : [];
  return {
    title: String(fields.title ?? ''),
    background: textOrNull(fields.background),
    references: readDecisionReferences(fields.references),
    items: items.map((raw, index): DecisionDocItem => {
      const item = recordOf(raw);
      const type = FORM_TYPES.includes(item.type as DecisionFormType) ? item.type as DecisionFormType : 'single';
      // @req FR-DEC-003 AC-3: the heading never comes out empty while a question is there, and the question is shown too.
      const title = firstFilled(item.title, item.question, item.key) ?? '';
      const question = firstFilled(item.question);
      const options = type === 'text' || !Array.isArray(item.options) ? [] : item.options.map((rawOption): DecisionDocOption => {
        const option = recordOf(rawOption);
        return {
          key: String(option.key ?? ''),
          label: String(option.label ?? option.key ?? ''),
          description: textOrNull(option.description),
          pros: texts(option.pros),
          cons: texts(option.cons),
          recommended: option.recommended === true,
          recommendReason: textOrNull(option.recommendReason),
          decline: option.kind === 'decline',
        };
      });
      return {
        no: index + 1,
        key: textOrNull(item.key),
        type,
        title,
        question: question !== null && question.trim() !== title.trim() ? question : null,
        detail: textOrNull(item.detail),
        min: wholeOrNull(item.min),
        max: wholeOrNull(item.max),
        placeholder: textOrNull(item.placeholder),
        maxLength: wholeOrNull(item.maxLength),
        allowOther: type !== 'text' && item.allowOther !== false,
        options,
      };
    }),
  };
}

// @req FR-DEC-003 AC-7 AC-9
/** The choices stored answers stand for; an item with no answer starts empty, the recommendation not chosen. */
export function choicesFromAnswers(doc: DecisionDocument, answers: readonly DecisionStagedAnswer[]): DecisionChoice[] {
  return doc.items.map((item) => {
    const answer = answers.find((candidate) => candidate.itemNo === item.no);
    if (!answer) return EMPTY_CHOICE;
    return {
      selected: [...answer.selectedOptionKeys],
      other: answer.otherText !== null,
      otherText: answer.otherText ?? '',
      text: answer.text ?? '',
      note: answer.note ?? '',
      later: answer.via === 'deferred',
      ...(answer.via === 'recommended-fill' ? { recommendedFill: true } : {}),
    };
  });
}

// @req FR-DEC-003 AC-10
/**
 * The choices after the server's draft was read again. known holds the newest answer read per item and is brought up
 * to date. An item takes an answer newer than that unless it was changed here since: this screen's save then writes
 * over it, as the last change wins on the server.
 */
export function choicesWithNewerDraft(doc: DecisionDocument, choices: readonly DecisionChoice[], known: Map<number, DecisionAnswerRecord>, draft: readonly DecisionAnswerRecord[]): readonly DecisionChoice[] {
  const [before, now] = [[...known.values()], draft].map((answers) => choicesFromAnswers(doc, answers));
  const asSaved = (item: DecisionDocItem, choice: DecisionChoice) => answerSignature([answerOf(item, choice)]);
  let next = choices;
  doc.items.forEach((item, index) => {
    const row = draft.find((answer) => answer.itemNo === item.no);
    const previous = known.get(item.no);
    if (!row || (previous && row.updatedAt <= previous.updatedAt)) return;
    known.set(item.no, row);
    if (asSaved(item, choices[index]) !== asSaved(item, before[index]) || asSaved(item, now[index]) === asSaved(item, before[index])) return;
    next = next.map((choice, at) => (at === index ? now[index] : choice));
  });
  return next;
}

/** Options chosen, Write my own counting only once something is written in it. */
export const answeredCount = (choice: DecisionChoice): number =>
  choice.selected.length + (choice.other && choice.otherText.trim() !== '' ? 1 : 0);

// @req FR-DEC-003 AC-4
/**
 * Whether option key can be chosen now: a multiple item whose chosen options reach max takes no further
 * option, a chosen one can always be cleared. Write my own takes no option place, as the server counts
 * only option keys against max.
 */
export function canPick(item: DecisionDocItem, choice: DecisionChoice, key: string): boolean {
  if (item.type !== 'multiple' || choice.selected.includes(key)) return true;
  return item.max === null || choice.selected.length < item.max;
}

// @req FR-DEC-014 AC-1
/** The choice as the user's own: a recommended fill it carried no longer stands once the user changes it. */
const byUser = ({ selected, other, otherText, text, note, later }: DecisionChoice): DecisionChoice => ({ selected, other, otherText, text, note, later });

// @req FR-DEC-003 AC-4
// @req FR-DEC-014 AC-1
/** A single item replaces its choice; a multiple item toggles the option within max. Either clears Decide later. */
export function pickOption(item: DecisionDocItem, choice: DecisionChoice, key: string): DecisionChoice {
  if (item.type === 'single') return { ...byUser(choice), selected: [key], other: false, later: false };
  if (!canPick(item, choice, key)) return choice;
  const selected = choice.selected.includes(key) ? choice.selected.filter((chosen) => chosen !== key) : [...choice.selected, key];
  return { ...byUser(choice), selected, later: false };
}

// @req FR-DEC-003 AC-4 AC-5
/**
 * Whether Write my own can be chosen now: a chosen one can always be cleared, an item with allowOther
 * false never takes it, and max does not limit it, as the server counts only option keys against max.
 */
export function canPickOther(item: DecisionDocItem, choice: DecisionChoice): boolean {
  return choice.other || item.allowOther;
}

// @req FR-DEC-003 AC-4 AC-5
/** Write my own: the only choice on a single item, toggled beside the options on a multiple one. */
export function pickOther(item: DecisionDocItem, choice: DecisionChoice): DecisionChoice {
  if (!canPickOther(item, choice)) return choice;
  if (item.type === 'single') return { ...byUser(choice), selected: [], other: true, later: false };
  return { ...byUser(choice), other: !choice.other, later: false };
}

// @req FR-DEC-003 AC-6
/** Decide later replaces every other answer of the item; the note stays. */
export function pickLater(choice: DecisionChoice): DecisionChoice {
  return { ...byUser(choice), selected: [], other: false, later: true };
}

// @req FR-DEC-003 AC-8
/** Nothing chosen, own text chosen but not written, blank text, or fewer than min on a multiple item. */
export function isUnanswered(item: DecisionDocItem, choice: DecisionChoice): boolean {
  if (choice.later) return false;
  if (item.type === 'text') return choice.text.trim() === '';
  const count = answeredCount(choice);
  if (count === 0) return true;
  return item.type === 'multiple' && item.min !== null && count < item.min;
}

// @req FR-DEC-003 AC-8
/** The item number of the first unanswered item, or null when every item has an answer. */
export function firstUnanswered(doc: DecisionDocument, choices: readonly DecisionChoice[]): number | null {
  return doc.items.find((item, index) => isUnanswered(item, choices[index] ?? EMPTY_CHOICE))?.no ?? null;
}

// @req FR-DEC-003 AC-9 AC-15
// @req FR-DEC-014 AC-1 AC-2
/** The answer the server stores for a choice, with the text as entered; an empty note is no note. */
export function answerOf(item: DecisionDocItem, choice: DecisionChoice): DecisionAnswerInput {
  const base = { itemNo: item.no, itemKey: item.key, note: choice.note === '' ? null : choice.note };
  if (choice.later) return { ...base, selectedOptionKeys: [], otherText: null, text: null, via: 'deferred' };
  if (item.type === 'text') return { ...base, selectedOptionKeys: [], otherText: null, text: choice.text, via: 'user' };
  const via = choice.recommendedFill === true ? 'recommended-fill' : 'user';
  return { ...base, selectedOptionKeys: [...choice.selected], otherText: choice.other ? choice.otherText : null, text: null, via };
}

/** The choices after Fill with recommendations, and the item numbers it filled. */
export interface DecisionRecommendationFill {
  choices: DecisionChoice[];
  filled: number[];
}

// @req FR-DEC-014 AC-1
/**
 * Fill with recommendations: an item with nothing chosen, nothing written and no Decide later takes its
 * recommended options (one on a single item, up to max on a multiple one), marked as filled. Anything the
 * user chose, even a multiple item begun below its min or Write my own left empty, stays as it is.
 */
export function fillWithRecommendations(doc: DecisionDocument, choices: readonly DecisionChoice[]): DecisionRecommendationFill {
  const filled: number[] = [];
  const next = doc.items.map((item, index) => {
    const choice = choices[index] ?? EMPTY_CHOICE;
    const recommended = item.options.filter((option) => option.recommended).map((option) => option.key);
    if (recommended.length === 0 || choice.later || choice.other || choice.selected.length > 0) return choice;
    filled.push(item.no);
    const limit = item.type === 'single' ? 1 : item.max ?? recommended.length;
    return { ...choice, selected: recommended.slice(0, limit), recommendedFill: true };
  });
  return { choices: next, filled };
}

export interface DraftSaver {
  /** Resolves once this answer has been sent with the next request, or that request failed. */
  save(answer: DecisionAnswerInput): Promise<void>;
  /** Resolves once this overall note has been sent with the next request, or that request failed. */
  saveOverallNote(note: string): Promise<void>;
  /** Sends the answers a failed request kept, unless a request is in flight or nothing waits. */
  retry(): void;
  /** FR-DEC-026 AC-10: options the agent removed leave the answers waiting or kept from a failed request, until the item is answered again. */
  forgetOptions(itemNo: number, keys: readonly string[]): void;
}

// @req FR-DEC-003 AC-9
// @req FR-DEC-007 AC-30
/**
 * One draft request at a time. Answers changed while one is in flight wait, merged per item so the
 * latest answer of each item goes with the next request; the server merges per item too. A request
 * that fails (send rejects or resolves false) keeps its answers for the next request, unless the item
 * has a newer answer by then; it is not retried until the next change or retry(). The overall note waits and is kept
 * the same way, the latest note going with the next request; undefined when no note waits.
 */
export function createDraftSaver(send: (answers: DecisionAnswerInput[], overallNote: string | undefined) => Promise<void | boolean>, onError?: (error: unknown) => void): DraftSaver {
  let waiting = new Map<number, DecisionAnswerInput>();
  let waitingNote: string | undefined;
  let waiters: Array<() => void> = [];
  let inFlight = false;
  /** FR-DEC-026 AC-10: per item, the option keys an answer kept for a later request must no longer name. */
  const forgotten = new Map<number, Set<string>>();
  const withoutForgotten = (answer: DecisionAnswerInput): DecisionAnswerInput => {
    const keys = forgotten.get(answer.itemNo);
    return keys === undefined ? answer : { ...answer, selectedOptionKeys: answer.selectedOptionKeys.filter((key) => !keys.has(key)) };
  };

  const flush = (): void => {
    if (inFlight || (waiting.size === 0 && waitingNote === undefined)) return;
    const answers = [...waiting.values()].sort((a, b) => a.itemNo - b.itemNo);
    const note = waitingNote;
    const settled = waiters;
    waiting = new Map();
    waitingNote = undefined;
    waiters = [];
    inFlight = true;
    send(answers, note)
      .then((saved) => saved !== false, (error: unknown) => { onError?.(error); return false; })
      .then((saved) => {
        if (!saved) {
          for (const answer of answers) if (!waiting.has(answer.itemNo)) waiting.set(answer.itemNo, withoutForgotten(answer));
          if (waitingNote === undefined) waitingNote = note;
        }
        inFlight = false;
        for (const done of settled) done();
        if (saved || waiters.length > 0) flush();
      });
  };

  return {
    save(answer) {
      forgotten.delete(answer.itemNo);
      waiting.set(answer.itemNo, answer);
      const done = new Promise<void>((resolve) => { waiters.push(resolve); });
      flush();
      return done;
    },
    saveOverallNote(note) {
      waitingNote = note;
      const done = new Promise<void>((resolve) => { waiters.push(resolve); });
      flush();
      return done;
    },
    retry: flush,
    // @req FR-DEC-026 AC-10
    forgetOptions(itemNo, keys) {
      const set = forgotten.get(itemNo) ?? new Set<string>();
      for (const key of keys) set.add(key);
      forgotten.set(itemNo, set);
      const kept = waiting.get(itemNo);
      if (kept !== undefined) waiting.set(itemNo, withoutForgotten(kept));
    },
  };
}

// @req FR-DEC-026 AC-10
/** The choices without the options the document no longer has, and per item the keys taken away; other choices stay as they are. */
export function pruneRemovedOptions(doc: DecisionDocument, choices: readonly DecisionChoice[]): { choices: DecisionChoice[]; removed: Array<{ itemNo: number; keys: string[] }> } {
  const removed: Array<{ itemNo: number; keys: string[] }> = [];
  const pruned = choices.map((choice, index) => {
    const item = doc.items[index];
    if (item === undefined || item.type === 'text') return choice;
    const gone = choice.selected.filter((key) => !item.options.some((option) => option.key === key));
    if (gone.length === 0) return choice;
    removed.push({ itemNo: item.no, keys: gone });
    return { ...choice, selected: choice.selected.filter((key) => !gone.includes(key)) };
  });
  return { choices: pruned, removed };
}

/** What this screen knows of its own part in a request's decision. */
export interface DecisionScreenTrace {
  /** This screen showed the request pending. */
  sawPending: boolean;
  /** A submit of this screen is on its way. */
  submitting: boolean;
  /** When this screen's own submit was decided, as its reply said. */
  ownDecidedAt: string | null;
  /** The answers of this screen's last submit that no reply confirmed. */
  lastSubmitted: readonly DecisionAnswerInput[] | null;
}

type ComparedAnswer = Pick<DecisionAnswerInput, 'itemNo' | 'itemKey' | 'selectedOptionKeys' | 'otherText' | 'text' | 'note' | 'via'>;

const answerSignature = (answers: readonly ComparedAnswer[]): string => JSON.stringify([...answers]
  .sort((a, b) => a.itemNo - b.itemNo)
  .map((answer) => [answer.itemNo, answer.itemKey, answer.selectedOptionKeys, answer.otherText, answer.text, answer.note, answer.via]));

// @req FR-DEC-003 AC-11
/**
 * Whether a decided request was decided on another screen: this screen saw it pending, sends no
 * submit now, and it is neither the decision this screen's submit got nor the answers that submit sent.
 */
export function isDecidedElsewhere(record: DecisionRecord, trace: DecisionScreenTrace): boolean {
  if (record.status !== 'decided' || !trace.sawPending || trace.submitting) return false;
  if (trace.ownDecidedAt !== null && record.decidedAt === trace.ownDecidedAt) return false;
  return trace.lastSubmitted === null || answerSignature(record.answers) !== answerSignature(trace.lastSubmitted);
}

// @req FR-DEC-003 AC-11
/** The server's answer as a result: the decision, or the refusal with its code and the current state it carries. */
export function readDecisionAnswer(status: number, data: unknown, message: string): DecisionCallResult {
  const body = recordOf(data);
  const decision = recordOf(body.decision).id === undefined ? undefined : body.decision as DecisionRecord;
  if (status >= 200 && status < 300 && decision) return { ok: true, decision };
  const code = recordOf(body.error).code;
  return {
    ok: false,
    code: typeof code === 'string' ? code : `HTTP_${status}`,
    message,
    ...(decision ? { decision } : {}),
  };
}

// @req FR-DEC-018 AC-8
/** The answer of the import route: the checks with the preview, or the refusal as readDecisionAnswer reads it. */
export function readDecisionImportAnswer(status: number, data: unknown, message: string): DecisionImportResult {
  const body = recordOf(data);
  if (status >= 200 && status < 300 && body.staged === true) {
    return {
      ok: true,
      decidedBy: typeof body.decidedBy === 'string' ? body.decidedBy : '',
      decidedAt: typeof body.decidedAt === 'string' ? body.decidedAt : '',
      checks: Array.isArray(body.checks) ? body.checks as DecisionImportCheck[] : [],
      previewText: typeof body.previewText === 'string' ? body.previewText : '',
    };
  }
  const code = recordOf(body.error).code;
  const decision = recordOf(body.decision).id === undefined ? undefined : body.decision as DecisionRecord;
  return { ok: false, code: typeof code === 'string' ? code : 'HTTP_' + status, message, ...(decision ? { decision } : {}) };
}

// @req FR-DEC-016 AC-10
/** The file name of an export answer: filename* decoded, else filename, else the id; never a path. */
export function exportFileNameOf(contentDisposition: string | null, id: string): string {
  const header = contentDisposition ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  const plain = /filename="([^"]*)"/i.exec(header)?.[1];
  const name = (encoded === undefined ? plain : decodedOrNull(encoded) ?? plain) ?? '';
  const safe = name.replace(/[\\/]/g, '-').trim();
  return safe === '' ? id + '.html' : safe;
}

function decodedOrNull(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

// @req FR-DEC-007 AC-3 AC-6
/** The answer of a delivery read or action: the decision with its delivery, or the refusal as readDecisionAnswer reads it. */
export function readDecisionDeliveryAnswer(status: number, data: unknown, message: string): DecisionDeliveryResult {
  const read = readDecisionAnswer(status, data, message);
  if (!read.ok) return read;
  const delivery = recordOf(data).delivery;
  if (recordOf(delivery).state === undefined) return { ok: false, code: `HTTP_${status}`, message, decision: read.decision };
  return { ok: true, decision: read.decision, delivery: delivery as DecisionDeliveryView };
}

// @req FR-DEC-007 AC-1
/** The answer of a correction preview: its previewText, or the refusal as readDecisionAnswer reads it. */
export function readDecisionPreviewAnswer(status: number, data: unknown, message: string): DecisionPreviewResult {
  const previewText = recordOf(data).previewText;
  if (status >= 200 && status < 300 && typeof previewText === 'string') return { ok: true, previewText };
  const read = readDecisionAnswer(status, data, message);
  return read.ok ? { ok: false, code: `HTTP_${status}`, message, decision: read.decision } : read;
}

/** One REST call of a delivery action, as services/api.ts sends it. */
export interface DecisionDeliveryCall {
  method: 'POST' | 'DELETE';
  path: string;
  body?: { action: DecisionDeliveryPost; sessionKey?: string };
}

// @req FR-DEC-007 AC-6
/** Insert now, Retry, another session and Record only are POST /api/decisions/:id/delivery; Cancel and edit is its DELETE. */
export function decisionDeliveryCall(id: string, intent: DecisionDeliveryIntent, sessionKey?: string): DecisionDeliveryCall {
  const path = `/api/decisions/${encodeURIComponent(id)}/delivery`;
  if (intent === 'cancel-and-edit') return { method: 'DELETE', path };
  return { method: 'POST', path, body: sessionKey === undefined ? { action: intent } : { action: intent, sessionKey } };
}

/** Insert now is preselected once a held delivery has waited this long (FR-DEC-006 AC-4). */
export const INSERT_NOW_PRESELECT_MS = 60_000;

export interface DecisionDeliveryPreselection {
  /** The wait so far, counted on from the server's elapsed wait. */
  elapsedMs: number | null;
  /** The delivery types into a session that is gone. */
  targetGone: boolean;
  /** The action the user selected last, or null. */
  remembered: DecisionDeliveryAction | null;
}

// @req FR-DEC-007 AC-4 AC-18 AC-20
/** The action the action box starts with: the remembered one where offered (Insert now only from a minute), else by state; null selects nothing. */
export function preselectedDeliveryAction(
  delivery: Pick<DecisionDeliveryView, 'state' | 'reasons' | 'failure' | 'insertNowEmphasised' | 'actions'>,
  { elapsedMs, targetGone, remembered }: DecisionDeliveryPreselection,
): DecisionDeliveryAction | null {
  const offered = (action: DecisionDeliveryAction) => (delivery.actions.includes(action) ? action : null);
  const insertNowDue = delivery.insertNowEmphasised || (elapsedMs !== null && elapsedMs >= INSERT_NOW_PRESELECT_MS);
  if (remembered !== null && offered(remembered) !== null && (remembered !== 'insert-now' || insertNowDue)) return remembered;
  if (targetGone || delivery.failure === 'SESSION_GONE' || delivery.reasons.includes('BRACKETED_PASTE_OFF')) return offered('choose-session');
  if (delivery.state === 'failed') return offered('retry');
  return insertNowDue ? offered('insert-now') : null;
}

// @req FR-DEC-007 AC-13 AC-14
/** The decision this screen made is the current one and its delivery was typed after it, not an earlier decision's delivery still on screen. */
export function deliveredFromThisScreen(
  record: Pick<DecisionRecord, 'status' | 'decidedAt'>,
  delivery: Pick<DecisionDeliveryView, 'state' | 'deliveredAt'>,
  ownDecidedAt: string | null,
): boolean {
  if (ownDecidedAt === null || record.status !== 'decided' || record.decidedAt !== ownDecidedAt) return false;
  if (delivery.state !== 'delivered' || delivery.deliveredAt === null) return false;
  return Date.parse(delivery.deliveredAt) >= Date.parse(ownDecidedAt);
}

// @req FR-DEC-013 AC-1
/** Decide again is offered once a decision's delivery has ended: typed into the terminal, or recorded without typing. */
export function offersDecideAgain(record: Pick<DecisionRecord, 'status' | 'deliveryState'>): boolean {
  return record.status === 'decided' && (record.deliveryState === 'delivered' || record.deliveryState === 'recorded');
}

/** What the summary lists for one item: the chosen option labels, own text or text, or Decide later. */
export interface DecisionChosenAnswer {
  no: number;
  title: string;
  later: boolean;
  parts: string[];
}

// @req FR-DEC-007 AC-1
/** The answers as the summary lists them; this is a list of choices, never the text that is typed (that is the server preview). */
export function chosenAnswers(doc: DecisionDocument, choices: readonly DecisionChoice[]): DecisionChosenAnswer[] {
  return doc.items.map((item, index) => {
    const choice = choices[index] ?? EMPTY_CHOICE;
    const labels = item.options.filter((option) => choice.selected.includes(option.key)).map((option) => option.label);
    const own = choice.other && choice.otherText.trim() !== '' ? [choice.otherText] : [];
    const text = item.type === 'text' && choice.text.trim() !== '' ? [choice.text] : [];
    return { no: item.no, title: item.title, later: choice.later, parts: choice.later ? [] : [...labels, ...own, ...text] };
  });
}

// @req FR-DEC-012 AC-4
/** Design D-117: the longest question the server takes, in characters. */
export const DECISION_QUESTION_MAX_CHARS = 1000;

// @req FR-DEC-003 AC-16
/** Design D-117: the longest note the server takes, in characters. */
export const DECISION_NOTE_MAX_CHARS = 2000;

// @req FR-DEC-003 AC-16
/** The length of a text as the server counts it: in Unicode code points, so a character outside the BMP is one. */
export function codePointLength(text: string): number {
  return [...text].length;
}

// @req FR-DEC-003 AC-16
/** The text cut to its first max code points, never inside a surrogate pair; null takes any length. */
export function limitCodePoints(text: string, max: number | null): string {
  if (max === null || text.length <= max) return text;
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}

// @req FR-DEC-003 AC-16
/**
 * The text a field keeps after an edit took it from previous to next, held to max code points (null takes any length):
 * over the limit, only what the edit inserted is cut, to the room the text around it leaves, so the text already there
 * stays. The inserted run is what lies between the code points the two texts share at their start and at their end.
 * When previous is itself over the limit, the room is what that shared start and end leave: none for an insertion, so
 * nothing new is taken, and some when the edit replaced a selection, so the replacement is taken up to that room. The
 * result is then cut at its end to the limit.
 */
export function limitInsertedCodePoints(previous: string, next: string, max: number | null): string {
  if (max === null || next.length <= max) return next;
  const after = [...next];
  if (after.length <= max) return next;
  const before = [...previous];
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < shorter - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  const room = Math.max(max - head - tail, 0);
  const kept = [...after.slice(0, head), ...after.slice(head, after.length - tail).slice(0, room), ...after.slice(after.length - tail)];
  return kept.slice(0, max).join('');
}

// @req FR-DEC-012 AC-9
/** A question delivered this long ago without an answer is late. */
export const DECISION_EXPLANATION_LATE_MS = 120_000;

// @req FR-DEC-012 AC-13
/** Explain more is offered on an undecided request only: never once it is decided, cancelled, dismissed or superseded. */
export function offersExplainMore(status: DecisionStatus): boolean {
  return status === 'pending';
}

// @req FR-DEC-012 AC-1
/** In the question field Enter sends and Shift+Enter adds a line; Ctrl or Cmd+Enter (Decide), Alt and text being composed are left alone. */
export function questionKeyIntent(event: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean; isComposing: boolean }): 'send' | 'newline' | null {
  if (event.key !== 'Enter' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return null;
  return event.shiftKey ? 'newline' : 'send';
}

// @req FR-DEC-012 AC-4
/** Longer than DECISION_QUESTION_MAX_CHARS characters, counted as the server counts them (code points). */
export function isQuestionTooLong(question: string): boolean {
  return codePointLength(question) > DECISION_QUESTION_MAX_CHARS;
}

/** One item's questions and answers, as its card shows them. */
export interface DecisionExplanationThread {
  /** In the order the server lists them, oldest first. */
  entries: DecisionExplanationView[];
  /** The question still waiting for its answer; an item has at most one. */
  waiting: DecisionExplanationView | null;
  /** The waiting question was delivered DECISION_EXPLANATION_LATE_MS ago or more without an answer. */
  late: boolean;
  /** A new question can be asked: none waits. */
  canAsk: boolean;
}

// @req FR-DEC-012 AC-2 AC-9
export function explanationThread(explanations: readonly DecisionExplanationView[], itemNo: number, nowMs: number): DecisionExplanationThread {
  const entries = explanations.filter((entry) => entry.itemNo === itemNo);
  const waiting = entries.find((entry) => entry.state === 'asked') ?? null;
  const deliveredMs = waiting?.deliveryState === 'delivered' && waiting.deliveredAt !== null ? Date.parse(waiting.deliveredAt) : Number.NaN;
  return { entries, waiting, late: !Number.isNaN(deliveredMs) && nowMs - deliveredMs >= DECISION_EXPLANATION_LATE_MS, canAsk: waiting === null };
}

/** No explanations: one shared empty list, so a memoized view given none is not drawn again. */
export const NO_EXPLANATIONS: readonly DecisionExplanationView[] = Object.freeze([]);

const itemNosOf = (entries: readonly DecisionExplanationView[]): number[] => [...new Set(entries.map((entry) => entry.itemNo))].sort((a, b) => a - b);

// @req FR-DEC-012 AC-8
/** A question with an answer the user has not read, whatever the question became (IR-DEC-004 AC-4 AC-5); the list counts the same. */
export function isUnreadExplanation(entry: DecisionExplanationView): boolean {
  return entry.answers.length > 0 && entry.readAt === null;
}

/** The identity of one answer among the explanations of a request. */
export function explanationAnswerKey(entry: Pick<DecisionExplanationView, 'id'>, seq: number): string {
  return `${entry.id}#${seq}`;
}

// @req FR-DEC-012 AC-8
/** The items with an answer the user has not read: the unread dots of the table of contents, counted as the list counts them. */
export function unreadExplanationItems(explanations: readonly DecisionExplanationView[]): number[] {
  return itemNosOf(explanations.filter(isUnreadExplanation));
}

// @req FR-DEC-012 AC-11
/** The items whose question still waits for its answer. */
export function waitingExplanationItems(explanations: readonly DecisionExplanationView[]): number[] {
  return itemNosOf(explanations.filter((entry) => entry.state === 'asked'));
}

// @req FR-DEC-012 AC-7
/** The items that got an answer since the explanations read before; nothing on the first read. */
export function arrivedExplanationItems(before: readonly DecisionExplanationView[] | null, after: readonly DecisionExplanationView[]): number[] {
  if (before === null) return [];
  const known = new Set(before.flatMap((entry) => entry.answers.map((answer) => explanationAnswerKey(entry, answer.seq))));
  return itemNosOf(after.filter((entry) => entry.answers.some((answer) => !known.has(explanationAnswerKey(entry, answer.seq)))));
}

// @req FR-DEC-012 AC-8
/** A list row's marks: the unread dot for answers not read, the waiting mark for questions without an answer. */
export function decisionRowMarks(row: Pick<DecisionListRow, 'unreadAnswers' | 'pendingQuestions'>): { unread: boolean; waiting: boolean } {
  return { unread: (row.unreadAnswers ?? 0) > 0, waiting: (row.pendingQuestions ?? 0) > 0 };
}

// @req FR-DEC-012 AC-2 AC-10
/** The answer of an explanation call: the explanations, or the refusal with its code. */
export function readDecisionExplanationsAnswer(status: number, data: unknown, message: string): DecisionExplanationsResult {
  const body = recordOf(data);
  if (status >= 200 && status < 300 && Array.isArray(body.explanations)) return { ok: true, explanations: body.explanations as DecisionExplanationView[] };
  const code = recordOf(body.error).code;
  return { ok: false, code: typeof code === 'string' ? code : `HTTP_${status}`, message };
}
