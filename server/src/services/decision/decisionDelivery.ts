// FR-DEC-006: typing a decided result into the agent terminal. One queue per session key and one hold predicate,
// shared by results and explanation prompts (I-002). The delivery columns of decision_requests are the record of
// it, so a delivery left waiting survives a restart; why a delivery is held lives only in memory and is read again.
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import type { INPUT_GATEWAY_DENIAL_CODES } from '../SessionInputGateway.js';
import type { SessionExclusive } from '../mainConversationDelivery.js';
import { getDecisionAppliedMark, getDecisionRequest, type DecisionDeliveryState, type DecisionRequestRecord } from './decisionDatabase.js';

// @req FR-DEC-006 AC-1
/** The input gateway source of decision pastes, beside the messenger's own. */
export const DECISION_PASTE_SOURCE = 'decision-request';

// @req FR-DEC-006 AC-3
// @req FR-DEC-012 AC-5
/**
 * In the order they are reported; the first is the reason shown. SESSION_BUSY and EXPLANATION_UNANSWERED hold only the
 * reports between agents. SUBAGENT_VIEW is found out by trying to leave that screen, not from the signals.
 */
export const DECISION_HOLD_REASONS = ['AGENT_NOT_FOREGROUND', 'AGENT_LOOKED_FOR', 'BRACKETED_PASTE_OFF', 'AWAITING_INPUT', 'SUBAGENT_VIEW', 'REPLAY_PENDING', 'SESSION_BUSY', 'EXPLANATION_UNANSWERED'] as const;
export type DecisionHoldReason = (typeof DECISION_HOLD_REASONS)[number];

// @req FR-DEC-006 AC-9
export const DECISION_DELIVERY_FAILURES = ['SESSION_GONE', 'PASTE_NOT_ACCEPTED', 'INPUT_BUSY'] as const;
export type DecisionDeliveryFailure = (typeof DECISION_DELIVERY_FAILURES)[number];

// @req FR-DEC-006 AC-15
// @req FR-DEC-012 AC-3
/** Kept in the failure column of a delivered text: it is in the input field, and its Enter is left to the user. */
export const ENTER_NOT_PRESSED = 'ENTER_NOT_PRESSED';

// @req FR-DEC-006 AC-8
/** How often what is held is tried again; most holds are over within seconds. */
export const DECISION_DELIVERY_BACKSTOP_MS = 2_000;

// @req FR-DEC-013 AC-2
/** The one revision Cancel and edit takes back to pending; a correction's decision before it reached the agent already. */
export const DECISION_CANCELLABLE_REVISION = 1;

export const DECISION_DELIVERY_ACTIONS = ['retry', 'choose-session', 'record-only', 'cancel-and-edit', 'copy-text'] as const;
export type DecisionDeliveryAction = (typeof DECISION_DELIVERY_ACTIONS)[number];

// @req FR-DEC-012 AC-5 AC-6 AC-9 AC-10 AC-12
/** What the window can do with one explanation question; Copy text and Withdraw need no delivery. */
export const DECISION_EXPLANATION_ACTIONS = ['ask-again', 'choose-session', 'copy-text', 'withdraw'] as const;
export type DecisionExplanationAction = (typeof DECISION_EXPLANATION_ACTIONS)[number];

// @req FR-DEC-006 AC-4 AC-5
// @req FR-DEC-012 AC-6
/** Insert now, which a page opened before the update may still ask for: refused as an action that is not offered. */
export const DECISION_RETIRED_ACTION = 'insert-now';

/** What the target terminal shows right now. open false means the session is gone; the rest is then not read. */
export interface DecisionTerminalSignals {
  open: boolean;
  agentForeground: boolean;
  /** An agent is expected in a moment; with none in the foreground, a text for it waits instead of failing (FR-TGS-002 AC-3). */
  agentStarting?: boolean;
  /** One is registered, but nothing shows whether it or a shell is in front. */
  agentUnsure?: boolean;
  /** It is being read what is in front; until then nothing is known (FR-TGS-002 AC-3). */
  agentLookedFor?: boolean;
  bracketedPaste: boolean;
  awaitingInput: boolean;
  replayPending: boolean;
  busy: boolean;
}

export interface DecisionTerminal {
  read(sessionKey: string): DecisionTerminalSignals;
}

/** Types text into the agent terminal of a session. Results and explanation prompts are delivered through it. */
export interface DecisionPaster {
  paste(sessionKey: string, text: string, options?: { enter: boolean }): Promise<{ ok: true; enterNotPressed?: boolean } | { ok: false; reason: string }>;
}

/** The trusted paster of index.ts: true when written, false when the text was written but its Enter was not, else the refusal. */
export type TrustedPaste = (sessionKey: string, text: string, submit: boolean) => Promise<boolean | { ok: false; code: string }>;

export interface DecisionScheduler {
  every(ms: number, run: () => void): { stop(): void };
}

// @req FR-DEC-006 AC-3 AC-5
// @req FR-DEC-012 AC-5
/**
 * Every reason the agent is not ready for a report of another agent, empty when it is. Results and explanation prompts
 * use typingHoldReasons. unansweredQuestion: an explanation question typed into the session still waits for its answer.
 */
export function decisionHoldReasons(signals: DecisionTerminalSignals, unansweredQuestion = false): DecisionHoldReason[] {
  const held: Record<DecisionHoldReason, boolean> = {
    AGENT_NOT_FOREGROUND: !signals.agentForeground && !signals.agentLookedFor,
    AGENT_LOOKED_FOR: signals.agentLookedFor === true,
    BRACKETED_PASTE_OFF: !signals.bracketedPaste,
    AWAITING_INPUT: signals.awaitingInput,
    SUBAGENT_VIEW: false,
    REPLAY_PENDING: signals.replayPending,
    SESSION_BUSY: signals.busy,
    EXPLANATION_UNANSWERED: unansweredQuestion,
  };
  return DECISION_HOLD_REASONS.filter((reason) => held[reason]);
}

/** Holds only a report between agents waits out; a text of the user goes in, and the agent reads it when it can. */
const HOLDS_NOT_FOR_USER_TEXTS: ReadonlySet<DecisionHoldReason> = new Set(['SESSION_BUSY', 'EXPLANATION_UNANSWERED']);

// @req FR-DEC-006 AC-3
// @req FR-DEC-012 AC-5
// @req FR-TGS-002 AC-2
/** Why a text of the user, a decision or one from Telegram, cannot be typed now. */
export function typingHoldReasons(signals: DecisionTerminalSignals): DecisionHoldReason[] {
  return decisionHoldReasons(signals).filter((reason) => !HOLDS_NOT_FOR_USER_TEXTS.has(reason));
}

// @req FR-DEC-006 AC-3
/** The facts index.ts reads about a target session; sessionId is null while the session is not live. */
export interface DecisionTerminalFacts {
  tabOpen: boolean;
  sessionId: string | null;
  /** The agent that is in the session now (presentAgent), or null. */
  agent: { kind: string; status: string } | null;
  /** None is seen yet, but the tab was just opened for one. */
  agentStarting?: boolean;
  agentUnsure?: boolean;
  agentLookedFor?: boolean;
  bracketedPaste: boolean;
  awaitingInput: boolean;
  replay: { replayPending: boolean; screenRepairPending: boolean };
  /** The session's activity: running while it prints. */
  sessionStatus: string | undefined;
}

const BUSY_AGENT_STATUSES = new Set(['busy', 'running']);

// @req FR-DEC-006 AC-3
/** A tab still there whose session is not live (restarting) holds like an agent that is not up; a gone tab fails. */
export function decisionTerminalSignals(facts: DecisionTerminalFacts): DecisionTerminalSignals {
  const live = facts.sessionId !== null;
  return {
    open: facts.tabOpen,
    agentForeground: live && facts.agent !== null,
    ...(facts.agent === null && facts.agentStarting ? { agentStarting: true } : {}),
    ...(facts.agent === null && facts.agentUnsure ? { agentUnsure: true } : {}),
    ...(live && facts.agent === null && facts.agentLookedFor ? { agentLookedFor: true } : {}),
    bracketedPaste: live && facts.bracketedPaste,
    awaitingInput: facts.awaitingInput,
    replayPending: facts.replay.replayPending || facts.replay.screenRepairPending,
    busy: live && (facts.sessionStatus === 'running' || BUSY_AGENT_STATUSES.has(facts.agent?.status ?? '')),
  };
}

// @req FR-DEC-006 AC-8
/** The session key of a tab whose awaitingInput just turned false, else null: the one tab event that retries. */
export function sessionKeyReadyAfter(event: { tab: { sessionKey?: string }; changes: { awaitingInput?: boolean } }): string | null {
  return event.changes.awaitingInput === false && event.tab.sessionKey ? event.tab.sessionKey : null;
}

// @req FR-DEC-006 AC-1 AC-2 AC-15
/** The decision paster over the trusted paster: the text goes unframed, Enter (submit) is asked for only when on. */
export function createDecisionPaster(trustedPaste: TrustedPaste): DecisionPaster {
  return {
    paste: async (sessionKey, text, options) => {
      const written = await trustedPaste(sessionKey, text, options?.enter === true);
      // false: the text is in the input field and only its Enter was refused; typing it again would paste it twice.
      if (typeof written === 'boolean') return written ? { ok: true } : { ok: true, enterNotPressed: true };
      return { ok: false, reason: written.code };
    },
  };
}

/** How the screen of a session is brought back to the main conversation; the gate of index.ts, by its session id. */
export interface MainConversationScreen {
  /** Presses keys. */
  prepare(sessionId: string): Promise<'ready' | 'hold'>;
  /** Only reads. */
  isShown(sessionId: string): Promise<boolean>;
}

export type DecisionPrepare = (sessionKey: string) => Promise<'ready' | 'hold'>;

/** Nothing has waited for the session for so long: the next text presses the keys again. */
const PREPARE_FORGET_MS = 5 * DECISION_DELIVERY_BACKSTOP_MS;

// @req FR-DEC-006 AC-3
/**
 * Leaves a subagent screen before a text is typed. Keys are pressed once; while the text waits after that the screen is
 * only read, until the user or the agent brings the main conversation back.
 */
export function createDecisionPrepare(screen: MainConversationScreen, sessionIdOf: (sessionKey: string) => string, now: () => number = Date.now): DecisionPrepare {
  const heldAt = new Map<string, number>();
  return async (sessionKey) => {
    const sessionId = sessionIdOf(sessionKey);
    // Without a live session the hold reasons and the paste tell what is wrong.
    if (sessionId === '') return 'ready';
    const tried = now() - (heldAt.get(sessionKey) ?? -Infinity) < PREPARE_FORGET_MS;
    const ready = tried ? await screen.isShown(sessionId) : await screen.prepare(sessionId) === 'ready';
    if (ready) heldAt.delete(sessionKey);
    else heldAt.set(sessionKey, now());
    return ready ? 'ready' : 'hold';
  };
}

// @req FR-DEC-006 AC-6
/** First-in first-out per session key without locks: each key keeps the tail of its promise chain. */
export class DecisionDeliveryQueue {
  private tails = new Map<string, Promise<void>>();

  run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(job);
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  /** Resolves when every job queued so far, and every job those queued, has run. */
  async idle(): Promise<void> {
    while (this.tails.size > 0) await Promise.all([...this.tails.values()]);
  }
}

export interface DecisionDeliveryView {
  id: string;
  state: DecisionDeliveryState;
  targetSessionKey: string | null;
  enter: boolean;
  /** The first hold reason, the one shown; null when not held. */
  reason: DecisionHoldReason | null;
  reasons: DecisionHoldReason[];
  waitingSince: string | null;
  elapsedMs: number | null;
  failure: string | null;
  // @req FR-DEC-006 AC-15
  /** Delivered, but its Enter is left to the user. */
  enterNotPressed: boolean;
  deliveredAt: string | null;
  /** What Copy text copies: the typed text once delivered, else the text delivery would type. */
  text: string | null;
  actions: DecisionDeliveryAction[];
}

// @req FR-DEC-006 AC-4 AC-5 AC-9 AC-10
export function decisionDeliveryActions(state: DecisionDeliveryState, reasons: readonly DecisionHoldReason[]): DecisionDeliveryAction[] {
  if (state === 'failed') return ['retry', 'choose-session', 'record-only', 'copy-text'];
  if (state !== 'waiting') return [];
  return reasons.length === 0 ? ['cancel-and-edit'] : ['copy-text', 'choose-session', 'record-only', 'cancel-and-edit'];
}

// @req FR-DEC-012 AC-5 AC-6 AC-9 AC-10 AC-12
/**
 * The actions of one explanation question: a held prompt can be copied or go to another session, a delivered one be
 * asked again, a failed one go to another session; only a question still waiting for its answer has any.
 */
export function decisionExplanationActions(state: string, deliveryState: string, reasons: readonly DecisionHoldReason[]): DecisionExplanationAction[] {
  if (state !== 'asked') return [];
  if (deliveryState === 'failed') return ['choose-session', 'withdraw'];
  if (deliveryState === 'delivered') return ['withdraw', 'ask-again'];
  return reasons.length === 0 ? ['withdraw'] : ['copy-text', 'choose-session', 'withdraw'];
}

// @req FR-DEC-006 AC-4 AC-5 AC-9 AC-12 AC-13
// @req FR-DEC-007 AC-4 AC-5
/** What the delivery action endpoint accepts: the actions the delivery view offers. */
export function decisionDeliveryAccepts(actions: readonly DecisionDeliveryAction[], action: DecisionDeliveryAction): boolean {
  return actions.includes(action);
}

// @req FR-DEC-006 AC-9
/** Every input gateway refusal code must be classified here, so a new one cannot pass unnoticed. */
const GATEWAY_FAILURES: Record<(typeof INPUT_GATEWAY_DENIAL_CODES)[number], DecisionDeliveryFailure> = {
  INPUT_REJECTED_REPLAY_PENDING: 'INPUT_BUSY',
  TARGET_SESSION_GONE: 'SESSION_GONE',
  STALE_SESSION_ID: 'SESSION_GONE',
  TARGET_NOT_LIVE: 'SESSION_GONE',
  TARGET_NOT_FOUND: 'SESSION_GONE',
  INPUT_REJECTED_ENTER_POLICY: 'PASTE_NOT_ACCEPTED',
  TARGET_MUTATION_IDENTITY_STALE: 'PASTE_NOT_ACCEPTED',
  AMBIGUOUS_TARGET: 'PASTE_NOT_ACCEPTED',
  WEBHOOK_RATE_LIMITED: 'PASTE_NOT_ACCEPTED',
  WEBHOOK_PROMPT_TOO_LARGE: 'PASTE_NOT_ACCEPTED',
  WEBHOOK_KEY_REVOKED: 'PASTE_NOT_ACCEPTED',
  WEBHOOK_HEADER_FORBIDDEN: 'PASTE_NOT_ACCEPTED',
  WEBHOOK_KEY_INVALID: 'PASTE_NOT_ACCEPTED',
  INVALID_AGENT_STATUS: 'PASTE_NOT_ACCEPTED',
  INVALID_BINDING_LIFECYCLE: 'PASTE_NOT_ACCEPTED',
  CLOSE_CONFIRMATION_REQUIRED: 'PASTE_NOT_ACCEPTED',
  MCP_WHITELIST_EMPTY: 'PASTE_NOT_ACCEPTED',
  MCP_WHITELIST_DENIED: 'PASTE_NOT_ACCEPTED',
};

const PASTER_FAILURES: ReadonlyMap<string, DecisionDeliveryFailure> = new Map<string, DecisionDeliveryFailure>([
  ['SESSION_GONE', 'SESSION_GONE'],
  ['INPUT_BUSY', 'INPUT_BUSY'],
  ...Object.entries(GATEWAY_FAILURES),
]);
export const NOT_READY_CODE = 'AGENT_NOT_READY';
// @req FR-DEC-006 AC-16 FR-TGS-002 AC-10
/** A choice prompt was on the screen right before the text: Enter would pick an option. Nothing was typed. */
export const CHOICE_SHOWN_CODE = 'AGENT_CHOICE_SHOWN';

// @req FR-DEC-006 AC-5 AC-16
/** Refusals that pass: the text waits for them with this reason. */
const HOLDING_CODES: ReadonlyMap<string, DecisionHoldReason> = new Map([[NOT_READY_CODE, 'BRACKETED_PASTE_OFF'], [CHOICE_SHOWN_CODE, 'AWAITING_INPUT']]);

// @req FR-DEC-006 AC-9
export function failureOf(reason: string): DecisionDeliveryFailure {
  return PASTER_FAILURES.get(reason) ?? 'PASTE_NOT_ACCEPTED';
}

export interface DecisionDeliveryDeps {
  db: SqliteDatabase;
  clock: { now(): Date };
  paster: DecisionPaster;
  notifier: { changed(id: string): void };
  /** Without it nothing is typed: deliveries stay waiting. */
  terminal?: DecisionTerminal;
  /** The text to type, built by the service's one formatter (FR-DEC-005). */
  resultText: (id: string) => { ok: true; text: string } | { ok: false };
  /** FR-DEC-012 AC-3: the explanation prompt of a question, built by the same formatter module. */
  promptText: (id: string, questionId: string) => { ok: true; text: string } | { ok: false };
  // @req FR-TGS-002 AC-6
  /** Shared with everything else that types into sessions, so two texts never mix; its own when not given. */
  queue?: DecisionDeliveryQueue;
  // @req FR-DEC-006 AC-3
  /** Leaves a subagent screen right before typing; hold when it could not be left. */
  prepare?: DecisionPrepare;
  /** The lock of a session shared with what else presses keys in it. */
  exclusive?: SessionExclusive;
  /** IR-DEC-008 AC-8: a result a Send all batch has not typed yet, which the retries leave to that batch. */
  ownedByBatch?: (id: string) => boolean;
}

/** WHERE condition of a delivery still to be typed. */
const DELIVERY_STILL_WAITING = "status = 'decided' AND delivery_state = 'waiting'";

// @req FR-DEC-012 AC-5 AC-10 AC-11 AC-13
/**
 * WHERE condition (on decision_explanations) of a question still to be typed: asked, not yet typed, of a request still
 * pending. A question withdrawn, superseded by deciding, dismissing, cancelling or replacing, or answered is never typed,
 * whatever its delivery_state was left at.
 */
const questionStillWaiting = (alias = ''): string => `${alias}state = 'asked' AND ${alias}delivery_state = 'waiting'`;

/** The key of an explanation question in the hold and wait maps, beside the request ids of results. */
const questionKey = (id: string, questionId: string): string => `${id}#${questionId}`;

interface QuestionRow { state: string; deliveryState: string; target: string | null; status: string }

// @req FR-DEC-012 AC-5
/** The parts of a question its delivery reads; delivered_session_key is the session the question goes to, and went to. */
function readQuestion(db: SqliteDatabase, id: string, questionId: string): QuestionRow | undefined {
  const row = db.prepare(`SELECT e.state, e.delivery_state, e.delivered_session_key, r.status FROM decision_explanations e
    JOIN decision_requests r ON r.id = e.request_id WHERE e.request_id = ? AND e.id = ?`).get(id, questionId) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : {
    state: String(row.state), deliveryState: String(row.delivery_state), target: row.delivered_session_key === null ? null : String(row.delivered_session_key), status: String(row.status),
  };
}

/** One text to type, a result or an explanation prompt. */
interface TypingJob {
  /** Of the hold and typing maps. */
  key: string;
  /** Of the request, whose screens are told. */
  id: string;
  target: string;
  enter: boolean;
  /** Read from the store: over when it is not to be typed any more, moved when it goes to another session now. */
  standing: () => 'due' | 'over' | 'moved';
  text: () => { ok: true; text: string } | { ok: false };
  /** Store the outcome; the number of rows changed. */
  delivered: (text: string, failureCode: string | null) => number | bigint;
  failed: (failure: DecisionDeliveryFailure) => number | bigint;
}

export class DecisionDelivery {
  private readonly queue: DecisionDeliveryQueue;
  /** Why each waiting delivery is held; replaced whole, never edited in place. */
  private holds = new Map<string, readonly DecisionHoldReason[]>();
  /** When the current wait began, for a delivery sent back to waiting after its decision (retry, another session). */
  private waitStarts = new Map<string, string>();
  private queued = new Set<string>();
  private typing = new Set<string>();
  private stopped = false;

  constructor(private readonly deps: DecisionDeliveryDeps) {
    this.queue = deps.queue ?? new DecisionDeliveryQueue();
  }

  // @req FR-DEC-006 AC-6 AC-10
  /** Queues an attempt on the target session. */
  enqueue(id: string): Promise<void> {
    return this.queueAttempt({
      key: id,
      target: () => getDecisionRequest(this.deps.db, id)?.deliveryTargetSessionKey,
      attempt: (target, terminal) => this.attempt(id, target, terminal),
      failure: { message: 'delivery attempt failed', context: { id } },
    });
  }

  // @req FR-DEC-012 AC-3 AC-5
  /** Queues an attempt of an explanation prompt on its session, in the one queue of that session. */
  enqueueQuestion(id: string, questionId: string): Promise<void> {
    return this.queueAttempt({
      key: questionKey(id, questionId),
      target: () => readQuestion(this.deps.db, id, questionId)?.target,
      attempt: (target, terminal) => this.attemptQuestion(id, questionId, target, terminal),
      failure: { message: 'explanation delivery attempt failed', context: { id, questionId } },
    });
  }

  // @req FR-DEC-006 AC-6 AC-10
  // @req FR-DEC-012 AC-5
  /**
   * The one queueing of an attempt, a result's or an explanation prompt's: on its target session's queue, once per key
   * and session. The target is read only once there is a terminal to type into.
   */
  private queueAttempt(job: {
    key: string;
    target: () => string | null | undefined;
    attempt: (target: string, terminal: DecisionTerminal) => Promise<void>;
    failure: { message: string; context: Record<string, string> };
  }): Promise<void> {
    const { terminal } = this.deps;
    if (!terminal || this.stopped) return Promise.resolve();
    const target = job.target();
    if (!target) return Promise.resolve();
    const slot = `${job.key} ${target}`;
    if (this.queued.has(slot)) return Promise.resolve();
    this.queued.add(slot);
    const { exclusive = (_key, work) => work() } = this.deps;
    return this.queue.run(target, async () => {
      this.queued.delete(slot);
      await exclusive(target, () => job.attempt(target, terminal));
    }).catch((error: unknown) => {
      console.warn(`[Decision] ${job.failure.message}`, JSON.stringify({ ...job.failure.context, error: error instanceof Error ? error.message : String(error) }));
    });
  }

  // @req FR-DEC-006 AC-7 AC-8
  // @req FR-DEC-012 AC-5
  /**
   * Every delivery and explanation prompt still waiting, or only those typing into one session, in the order they came;
   * after a restart this is what resumes them.
   */
  retryWaiting(sessionKey?: string): void {
    const one = sessionKey === undefined ? [] : [sessionKey];
    const rows = this.deps.db.prepare(`SELECT id, NULL AS question_id, decided_at AS since FROM decision_requests WHERE ${DELIVERY_STILL_WAITING}
        ${sessionKey === undefined ? '' : 'AND delivery_target_session_key = ?'}
      UNION ALL
      SELECT e.request_id AS id, e.id AS question_id, e.asked_at AS since FROM decision_explanations e JOIN decision_requests r ON r.id = e.request_id
        WHERE ${questionStillWaiting('e.')} AND r.status = 'pending'
        ${sessionKey === undefined ? '' : 'AND e.delivered_session_key = ?'}
      ORDER BY since, id, question_id`).all(...one, ...one) as Array<{ id: string; question_id: string | null }>;
    for (const row of rows) {
      if (row.question_id === null) {
        // @req IR-DEC-008 AC-8: the batch types it in its own order and wait; a retry now would type it out of turn.
        if (this.deps.ownedByBatch?.(row.id) !== true) void this.enqueue(row.id);
      } else void this.enqueueQuestion(row.id, row.question_id);
    }
  }

  /** Resolves when every queued attempt has run. */
  settled(): Promise<void> {
    return this.queue.idle();
  }

  // @req FR-DEC-006 AC-7
  /**
   * Takes no new attempt and resolves when the queued ones have run, so the store is closed only after a paste
   * that reached the terminal is recorded as delivered; otherwise the restart would type it again.
   */
  stop(): Promise<void> {
    this.stopped = true;
    return this.queue.idle();
  }

  // @req FR-DEC-006 AC-10
  isTyping(id: string): boolean {
    return this.typing.has(id);
  }

  // @req IR-DEC-008 AC-1
  /** Why the waiting delivery of a request was held at its last attempt; empty before any attempt. */
  heldBy(id: string): DecisionHoldReason[] {
    return [...(this.holds.get(id) ?? [])];
  }

  // @req IR-DEC-008 AC-4
  /** Why nothing can be typed into a session now; null when there is no terminal or the session is closed. */
  sessionHolds(sessionKey: string): DecisionHoldReason[] | null {
    const signals = this.deps.terminal?.read(sessionKey);
    if (signals === undefined || !signals.open) return null;
    return typingHoldReasons(signals);
  }

  /** A new wait begins now (retry, another session); the elapsed wait counts from here. */
  restartWait(id: string): void {
    this.holds.delete(id);
    this.waitStarts.set(id, this.deps.clock.now().toISOString());
  }

  /** The delivery left waiting other than by being typed (record only, cancel and edit). */
  forget(id: string): void {
    this.holds.delete(id);
    this.waitStarts.delete(id);
  }

  // @req FR-DEC-012 AC-9 AC-12
  /** A new wait of an explanation prompt begins now (Ask again, another session). */
  restartQuestionWait(id: string, questionId: string): void {
    this.holds.delete(questionKey(id, questionId));
  }

  // @req FR-DEC-012 AC-10
  forgetQuestion(id: string, questionId: string): void {
    this.holds.delete(questionKey(id, questionId));
  }

  // @req FR-DEC-012 AC-10 AC-12
  /** The prompt of this question is being typed now: it can no longer be withdrawn or moved to another session. */
  isQuestionTyping(id: string, questionId: string): boolean {
    return this.typing.has(questionKey(id, questionId));
  }

  // @req FR-DEC-012 AC-3 AC-5 AC-6 AC-9 AC-12
  /** The delivery of an explanation question as the window shows it: why it is held, what it offers, and the prompt Copy text copies. */
  questionView(id: string, question: { id: string; state: string; deliveryState: string; deliveredText: string | null; failureCode: string | null }): {
    reasons: DecisionHoldReason[]; actions: DecisionExplanationAction[]; enterNotPressed: boolean; text: string | null;
  } {
    const waiting = question.state === 'asked' && question.deliveryState === 'waiting';
    const reasons = waiting ? [...(this.holds.get(questionKey(id, question.id)) ?? [])] : [];
    const prompt = question.deliveredText === null && question.state === 'asked' ? this.deps.promptText(id, question.id) : undefined;
    return {
      reasons,
      actions: decisionExplanationActions(question.state, question.deliveryState, reasons),
      // An answer shows that Enter was pressed since.
      enterNotPressed: question.state === 'asked' && question.deliveryState === 'delivered' && question.failureCode === ENTER_NOT_PRESSED,
      text: question.deliveredText ?? (prompt?.ok ? prompt.text : null),
    };
  }

  // @req FR-DEC-006 AC-1 AC-2 AC-3 AC-5 AC-9 AC-10 AC-15 AC-16
  // @req FR-DEC-012 AC-3 AC-5
  /** Types a text unless it is held, now also while the agent works: it reads the text when it can. */
  private async type(job: TypingJob, terminal: DecisionTerminal): Promise<void> {
    const { paster, prepare } = this.deps;
    const fail = (failure: DecisionDeliveryFailure): void => this.settle(job, job.failed(failure));
    // Leaving a subagent screen takes seconds, in which everything can change, so it is all read again after it.
    for (let prepared = prepare === undefined; ; prepared = true) {
      const standing = job.standing();
      if (standing === 'over') this.forget(job.key);
      if (standing !== 'due') return;
      const signals = terminal.read(job.target);
      if (!signals.open) return fail('SESSION_GONE');
      const reasons = typingHoldReasons(signals);
      if (reasons.length > 0) return this.hold(job, reasons);
      if (prepared) break;
      if (await prepare?.(job.target) === 'hold') return this.hold(job, ['SUBAGENT_VIEW']);
    }
    const text = job.text();
    if (!text.ok) return fail('PASTE_NOT_ACCEPTED');
    this.typing.add(job.key);
    let answer: Awaited<ReturnType<DecisionPaster['paste']>>;
    try {
      answer = await paster.paste(job.target, text.text, { enter: job.enter });
    } catch {
      answer = { ok: false, reason: 'PASTE_FAILED' };
    } finally {
      this.typing.delete(job.key);
    }
    if (answer.ok) return this.settle(job, job.delivered(text.text, answer.enterNotPressed && job.enter ? ENTER_NOT_PRESSED : null));
    const held = HOLDING_CODES.get(answer.reason);
    if (held) this.hold(job, [held]);
    else fail(failureOf(answer.reason));
  }

  // @req FR-DEC-012 AC-3 AC-5 AC-6 AC-12
  /** Types one explanation prompt with Enter, unless held; a session gone fails it, which offers another session. */
  private attemptQuestion(id: string, questionId: string, target: string, terminal: DecisionTerminal): Promise<void> {
    const { db, clock } = this.deps;
    return this.type({
      key: questionKey(id, questionId), id, target, enter: true,
      standing: () => {
        const row = readQuestion(db, id, questionId);
        if (row?.state !== 'asked' || row.deliveryState !== 'waiting' || row.status !== 'pending') return 'over';
        return row.target === target ? 'due' : 'moved';
      },
      text: () => this.deps.promptText(id, questionId),
      // @req FR-DEC-012 AC-11: deciding while the prompt was being typed superseded it; it still reached the agent, so it is
      // recorded as delivered, which gives the result its withdrawn line.
      delivered: (text, failureCode) => db.prepare(`UPDATE decision_explanations SET delivery_state = 'delivered', delivered_at = ?, delivered_text = ?, delivery_failure_code = ?
        WHERE request_id = ? AND id = ? AND delivered_session_key = ? AND state IN ('asked', 'superseded') AND delivery_state = 'waiting'`)
        .run(clock.now().toISOString(), text, failureCode, id, questionId, target).changes,
      failed: () => db.prepare(`UPDATE decision_explanations SET delivery_state = 'failed' WHERE request_id = ? AND id = ? AND ${questionStillWaiting()}`)
        .run(id, questionId).changes,
    }, terminal);
  }

  // @req FR-DEC-006 AC-3 AC-4 AC-5 AC-9 AC-15
  // @req FR-DEC-007 AC-1
  // @req FR-DEC-013 AC-2
  view(row: DecisionRequestRecord): DecisionDeliveryView {
    const waiting = row.deliveryState === 'waiting';
    const reasons = waiting ? [...(this.holds.get(row.id) ?? [])] : [];
    const waitingSince = waiting ? this.waitStarts.get(row.id) ?? row.decidedAt : null;
    const elapsedMs = waitingSince === null ? null : this.deps.clock.now().getTime() - Date.parse(waitingSince);
    // @req FR-DEC-013 AC-2: a correction's delivery is not cancelled back to pending, the decision before it was typed.
    const actions = decisionDeliveryActions(row.deliveryState, reasons).filter((action) => action !== 'cancel-and-edit' || row.revision === DECISION_CANCELLABLE_REVISION);
    // A pending request has no delivery yet; its text is the preview of the draft the window shows.
    const toType = waiting || row.deliveryState === 'failed' || row.status === 'pending' ? this.deps.resultText(row.id) : undefined;
    return {
      id: row.id,
      state: row.deliveryState,
      targetSessionKey: row.deliveryTargetSessionKey,
      enter: row.deliveryEnter === true,
      reason: reasons[0] ?? null,
      reasons,
      waitingSince,
      elapsedMs,
      failure: row.deliveryState === 'failed' ? row.deliveryFailureCode : null,
      // A result the agent applied shows that Enter was pressed since.
      enterNotPressed: row.deliveryState === 'delivered' && row.deliveryFailureCode === ENTER_NOT_PRESSED && getDecisionAppliedMark(this.deps.db, row.id).appliedAt === null,
      deliveredAt: row.deliveredAt,
      text: row.deliveryState === 'delivered' ? row.deliveredText : toType?.ok ? toType.text : null,
      actions,
    };
  }

  // @req FR-DEC-006 AC-1 AC-2 AC-3 AC-9 AC-10 AC-15
  private async attempt(id: string, target: string, terminal: DecisionTerminal): Promise<void> {
    const { db, clock } = this.deps;
    await this.type({
      key: id, id, target, enter: getDecisionRequest(db, id)?.deliveryEnter === true,
      standing: () => {
        const row = getDecisionRequest(db, id);
        // A cancel and edit or record only meanwhile drops this attempt.
        if (row?.status !== 'decided' || row.deliveryState !== 'waiting') return 'over';
        // Another session was chosen meanwhile: the attempt queued on that session's chain types it.
        return row.deliveryTargetSessionKey === target ? 'due' : 'moved';
      },
      text: () => this.deps.resultText(id),
      delivered: (text, failureCode) => db.prepare(`UPDATE decision_requests SET delivery_state = 'delivered', delivered_at = ?, delivered_text = ?,
          delivery_failure_code = ? WHERE id = ? AND ${DELIVERY_STILL_WAITING}`).run(clock.now().toISOString(), text, failureCode, id).changes,
      // The decision stays decided and saved; only its delivery is marked failed.
      failed: (failure) => db.prepare(`UPDATE decision_requests SET delivery_state = 'failed', delivery_failure_code = ?
        WHERE id = ? AND ${DELIVERY_STILL_WAITING}`).run(failure, id).changes,
    }, terminal);
  }

  // @req FR-DEC-006 AC-3
  /** The screens of the request are told when the reasons changed. */
  private hold({ key, id }: TypingJob, reasons: readonly DecisionHoldReason[]): void {
    const before = this.holds.get(key) ?? [];
    this.holds.set(key, [...reasons]);
    if (before.join() !== reasons.join()) this.deps.notifier.changed(id);
  }

  private settle({ key, id }: TypingJob, changes: number | bigint): void {
    this.forget(key);
    if (Number(changes) > 0) this.deps.notifier.changed(id);
  }
}
