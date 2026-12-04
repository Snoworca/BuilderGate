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
  /** The request document as the agent uploaded it; null when the server cannot read it. */
  request: unknown;
  draft: DecisionAnswerRecord[];
  answers: DecisionAnswerRecord[];
}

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
}

/** The server's answer to a read or a change; a refusal is an answer, and a refused change carries the current state. */
export type DecisionCallResult =
  | { ok: true; decision: DecisionRecord }
  | { ok: false; code: string; message: string; decision?: DecisionRecord };

/** The REST calls the window and useDecisions make; services/api.ts provides the real one. */
export interface DecisionClient {
  /** Null when the server has no decision store. */
  list(): Promise<DecisionListRow[] | null>;
  get(id: string): Promise<DecisionCallResult>;
  saveDraft(id: string, body: DecisionDraftBody): Promise<DecisionCallResult>;
  submit(id: string, body: DecisionDraftBody): Promise<DecisionCallResult>;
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
  /** The question. */
  title: string;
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
}

export const EMPTY_CHOICE: DecisionChoice = Object.freeze({ selected: Object.freeze([]) as readonly string[], other: false, otherText: '', text: '', note: '', later: false });

const FORM_TYPES: readonly DecisionFormType[] = ['single', 'multiple', 'text'];

const recordOf = (value: unknown): Record<string, unknown> =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});
const wholeOrNull = (value: unknown): number | null => (Number.isInteger(value) ? value as number : null);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.map((entry) => String(entry)) : []);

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
        title: String(item.title ?? item.question ?? item.key ?? ''),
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
export function choicesFromAnswers(doc: DecisionDocument, answers: readonly DecisionAnswerRecord[]): DecisionChoice[] {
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
    };
  });
}

/** Options chosen, Write my own counting once it is chosen. */
export const chosenCount = (choice: DecisionChoice): number => choice.selected.length + (choice.other ? 1 : 0);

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

// @req FR-DEC-003 AC-4
/** A single item replaces its choice; a multiple item toggles the option within max. Either clears Decide later. */
export function pickOption(item: DecisionDocItem, choice: DecisionChoice, key: string): DecisionChoice {
  if (item.type === 'single') return { ...choice, selected: [key], other: false, later: false };
  if (!canPick(item, choice, key)) return choice;
  const selected = choice.selected.includes(key) ? choice.selected.filter((chosen) => chosen !== key) : [...choice.selected, key];
  return { ...choice, selected, later: false };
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
  if (item.type === 'single') return { ...choice, selected: [], other: true, later: false };
  return { ...choice, other: !choice.other, later: false };
}

// @req FR-DEC-003 AC-6
/** Decide later replaces every other answer of the item; the note stays. */
export function pickLater(choice: DecisionChoice): DecisionChoice {
  return { ...choice, selected: [], other: false, later: true };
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
/** The answer the server stores for a choice, with the text as entered; an empty note is no note. */
export function answerOf(item: DecisionDocItem, choice: DecisionChoice): DecisionAnswerInput {
  const base = { itemNo: item.no, itemKey: item.key, note: choice.note === '' ? null : choice.note };
  if (choice.later) return { ...base, selectedOptionKeys: [], otherText: null, text: null, via: 'deferred' };
  if (item.type === 'text') return { ...base, selectedOptionKeys: [], otherText: null, text: choice.text, via: 'user' };
  return { ...base, selectedOptionKeys: [...choice.selected], otherText: choice.other ? choice.otherText : null, text: null, via: 'user' };
}

export interface DraftSaver {
  /** Resolves once this answer has been sent with the next request, or that request failed. */
  save(answer: DecisionAnswerInput): Promise<void>;
}

// @req FR-DEC-003 AC-9
/**
 * One draft request at a time. Answers changed while one is in flight wait, merged per item so the
 * latest answer of each item goes with the next request; the server merges per item too. A request
 * that fails (send rejects or resolves false) keeps its answers for the next request, unless the item
 * has a newer answer by then; it is not retried until the next change.
 */
export function createDraftSaver(send: (answers: DecisionAnswerInput[]) => Promise<void | boolean>, onError?: (error: unknown) => void): DraftSaver {
  let waiting = new Map<number, DecisionAnswerInput>();
  let waiters: Array<() => void> = [];
  let inFlight = false;

  const flush = (): void => {
    if (inFlight || waiting.size === 0) return;
    const answers = [...waiting.values()].sort((a, b) => a.itemNo - b.itemNo);
    const settled = waiters;
    waiting = new Map();
    waiters = [];
    inFlight = true;
    send(answers)
      .then((saved) => saved !== false, (error: unknown) => { onError?.(error); return false; })
      .then((saved) => {
        if (!saved) for (const answer of answers) if (!waiting.has(answer.itemNo)) waiting.set(answer.itemNo, answer);
        inFlight = false;
        for (const done of settled) done();
        if (saved || waiters.length > 0) flush();
      });
  };

  return {
    save(answer) {
      waiting.set(answer.itemNo, answer);
      const done = new Promise<void>((resolve) => { waiters.push(resolve); });
      flush();
      return done;
    },
  };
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
