// FR-DEC-006: typing a decided result into the agent terminal. One queue per session key and one hold predicate,
// shared by results and explanation prompts (I-002). The delivery columns of decision_requests are the record of
// it, so a delivery left waiting survives a restart; why a delivery is held lives only in memory and is read again.
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import type { INPUT_GATEWAY_DENIAL_CODES } from '../SessionInputGateway.js';
import { getDecisionRequest, type DecisionDeliveryState, type DecisionRequestRecord } from './decisionDatabase.js';

// @req FR-DEC-006 AC-1
/** The input gateway source of decision pastes, beside the messenger's own. */
export const DECISION_PASTE_SOURCE = 'decision-request';

// @req FR-DEC-006 AC-3
// @req FR-DEC-012 AC-5
/** In the order they are reported; the first is the reason shown. */
export const DECISION_HOLD_REASONS = ['AGENT_NOT_FOREGROUND', 'AGENT_LOOKED_FOR', 'BRACKETED_PASTE_OFF', 'AWAITING_INPUT', 'REPLAY_PENDING', 'SESSION_BUSY', 'EXPLANATION_UNANSWERED'] as const;
export type DecisionHoldReason = (typeof DECISION_HOLD_REASONS)[number];

// @req FR-DEC-006 AC-9
export const DECISION_DELIVERY_FAILURES = ['SESSION_GONE', 'PASTE_NOT_ACCEPTED', 'INPUT_BUSY'] as const;
export type DecisionDeliveryFailure = (typeof DECISION_DELIVERY_FAILURES)[number];

// @req FR-DEC-006 AC-4
export const DECISION_INSERT_NOW_EMPHASIS_MS = 60_000;

// @req FR-DEC-006 AC-8
/** The slow tick that retries every held delivery, for the signals that come with no tab event. */
export const DECISION_DELIVERY_BACKSTOP_MS = 30_000;

// @req FR-DEC-013 AC-2
/** The one revision Cancel and edit takes back to pending; a correction's decision before it reached the agent already. */
export const DECISION_CANCELLABLE_REVISION = 1;

export const DECISION_DELIVERY_ACTIONS = ['insert-now', 'retry', 'choose-session', 'record-only', 'cancel-and-edit', 'copy-text'] as const;
export type DecisionDeliveryAction = (typeof DECISION_DELIVERY_ACTIONS)[number];

// @req FR-DEC-012 AC-5 AC-6 AC-9 AC-10 AC-12
/** What the window can do with one explanation question; Copy text and Withdraw need no delivery. */
export const DECISION_EXPLANATION_ACTIONS = ['insert-now', 'ask-again', 'choose-session', 'copy-text', 'withdraw'] as const;
export type DecisionExplanationAction = (typeof DECISION_EXPLANATION_ACTIONS)[number];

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
  paste(sessionKey: string, text: string, options?: { enter: boolean }): Promise<{ ok: true } | { ok: false; reason: string }>;
}

/** The trusted paster of index.ts: true when written, false when the text was written but its Enter was not, else the refusal. */
export type TrustedPaste = (sessionKey: string, text: string, submit: boolean) => Promise<boolean | { ok: false; code: string }>;

export interface DecisionScheduler {
  every(ms: number, run: () => void): { stop(): void };
}

// @req FR-DEC-006 AC-3 AC-5
// @req FR-DEC-012 AC-5
/**
 * The one hold predicate of results and explanation prompts (I-002): every reason the agent is not ready for a paste,
 * empty when it is. unansweredQuestion: an explanation question delivered earlier to the session still waits for its answer.
 */
export function decisionHoldReasons(signals: DecisionTerminalSignals, unansweredQuestion = false): DecisionHoldReason[] {
  const held: Record<DecisionHoldReason, boolean> = {
    AGENT_NOT_FOREGROUND: !signals.agentForeground && !signals.agentLookedFor,
    AGENT_LOOKED_FOR: signals.agentLookedFor === true,
    BRACKETED_PASTE_OFF: !signals.bracketedPaste,
    AWAITING_INPUT: signals.awaitingInput,
    REPLAY_PENDING: signals.replayPending,
    SESSION_BUSY: signals.busy,
    EXPLANATION_UNANSWERED: unansweredQuestion,
  };
  return DECISION_HOLD_REASONS.filter((reason) => held[reason]);
}

/** Holds only a report between agents waits out; a text of the user goes in, and the agent reads it when it can. */
const HOLDS_NOT_FOR_USER_TEXTS: ReadonlySet<DecisionHoldReason> = new Set(['SESSION_BUSY', 'EXPLANATION_UNANSWERED']);

// @req FR-DEC-006 AC-3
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

// @req FR-DEC-006 AC-1 AC-2
/** The decision paster over the trusted paster: the text goes unframed, Enter (submit) is asked for only when on. */
export function createDecisionPaster(trustedPaste: TrustedPaste): DecisionPaster {
  return {
    paste: async (sessionKey, text, options) => {
      const written = await trustedPaste(sessionKey, text, options?.enter === true);
      // false: the text is in the input field and only its Enter was refused; typing it again would paste it twice.
      if (typeof written === 'boolean') return { ok: true };
      return { ok: false, reason: written.code };
    },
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
  insertNowEmphasised: boolean;
  failure: string | null;
  deliveredAt: string | null;
  /** What Copy text copies: the typed text once delivered, else the text delivery would type. */
  text: string | null;
  actions: DecisionDeliveryAction[];
}

// @req FR-DEC-006 AC-4 AC-5 AC-9 AC-10
export function decisionDeliveryActions(state: DecisionDeliveryState, reasons: readonly DecisionHoldReason[]): DecisionDeliveryAction[] {
  if (state === 'failed') return ['retry', 'choose-session', 'record-only', 'copy-text'];
  if (state !== 'waiting') return [];
  if (reasons.length === 0) return ['cancel-and-edit'];
  if (reasons.includes('BRACKETED_PASTE_OFF')) return ['copy-text', 'choose-session', 'record-only', 'cancel-and-edit'];
  return ['insert-now', 'copy-text', 'choose-session', 'record-only', 'cancel-and-edit'];
}

// @req FR-DEC-012 AC-5 AC-6 AC-9 AC-10 AC-12
/**
 * The actions of one explanation question. A held prompt offers Insert now unless bracketed paste is off (D-121), a
 * delivered one Ask again, a failed one another session; only a question still waiting for its answer has any.
 */
export function decisionExplanationActions(state: string, deliveryState: string, reasons: readonly DecisionHoldReason[]): DecisionExplanationAction[] {
  if (state !== 'asked') return [];
  if (deliveryState === 'failed') return ['choose-session', 'withdraw'];
  if (deliveryState === 'delivered') return ['withdraw', 'ask-again'];
  if (reasons.length === 0) return ['withdraw'];
  if (reasons.includes('BRACKETED_PASTE_OFF')) return ['copy-text', 'choose-session', 'withdraw'];
  return ['insert-now', 'copy-text', 'choose-session', 'withdraw'];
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
  /** Queues an attempt on the target session. force is Insert now: it types past every hold but bracketed paste off. */
  enqueue(id: string, options: { force?: boolean } = {}): Promise<void> {
    return this.queueAttempt({
      key: id,
      target: () => getDecisionRequest(this.deps.db, id)?.deliveryTargetSessionKey,
      force: options.force === true,
      attempt: (target, terminal, force) => this.attempt(id, target, terminal, force),
      failure: { message: 'delivery attempt failed', context: { id } },
    });
  }

  // @req FR-DEC-012 AC-3 AC-5
  /** Queues an attempt of an explanation prompt on its session, in the one queue of that session. force is Insert now. */
  enqueueQuestion(id: string, questionId: string, options: { force?: boolean } = {}): Promise<void> {
    return this.queueAttempt({
      key: questionKey(id, questionId),
      target: () => readQuestion(this.deps.db, id, questionId)?.target,
      force: options.force === true,
      attempt: (target, terminal, force) => this.attemptQuestion(id, questionId, target, terminal, force),
      failure: { message: 'explanation delivery attempt failed', context: { id, questionId } },
    });
  }

  // @req FR-DEC-006 AC-6 AC-10
  // @req FR-DEC-012 AC-5
  /**
   * The one queueing of an attempt, a result's or an explanation prompt's: on its target session's queue, once per key
   * and session unless forced (Insert now). The target is read only once there is a terminal to type into.
   */
  private queueAttempt(job: {
    key: string;
    target: () => string | null | undefined;
    force: boolean;
    attempt: (target: string, terminal: DecisionTerminal, force: boolean) => Promise<void>;
    failure: { message: string; context: Record<string, string> };
  }): Promise<void> {
    const { terminal } = this.deps;
    if (!terminal || this.stopped) return Promise.resolve();
    const target = job.target();
    if (!target) return Promise.resolve();
    const { force } = job;
    const slot = `${job.key} ${target}`;
    if (!force) {
      if (this.queued.has(slot)) return Promise.resolve();
      this.queued.add(slot);
    }
    return this.queue.run(target, async () => {
      if (!force) this.queued.delete(slot);
      await job.attempt(target, terminal, force);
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
  /** The one hold predicate as a session sees it now; null when there is no terminal or the session is closed. */
  sessionHolds(sessionKey: string): DecisionHoldReason[] | null {
    const signals = this.deps.terminal?.read(sessionKey);
    if (signals === undefined || !signals.open) return null;
    return this.holdReasons(sessionKey, signals);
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

  // @req FR-DEC-012 AC-5 AC-6 AC-9 AC-12
  /** The delivery of an explanation question as the window shows it: why it is held, what it offers, and the prompt Copy text copies. */
  questionView(id: string, question: { id: string; state: string; deliveryState: string; deliveredText: string | null }): {
    reasons: DecisionHoldReason[]; actions: DecisionExplanationAction[]; text: string | null;
  } {
    const waiting = question.state === 'asked' && question.deliveryState === 'waiting';
    const reasons = waiting ? [...(this.holds.get(questionKey(id, question.id)) ?? [])] : [];
    const prompt = question.deliveredText === null && question.state === 'asked' ? this.deps.promptText(id, question.id) : undefined;
    return {
      reasons,
      actions: decisionExplanationActions(question.state, question.deliveryState, reasons),
      text: question.deliveredText ?? (prompt?.ok ? prompt.text : null),
    };
  }

  // @req FR-DEC-012 AC-5
  /**
   * D-116: whether an explanation question delivered earlier to this session still waits for its answer; the question
   * being typed again (except) does not hold itself. Answering, withdrawing and superseding release it.
   */
  private unansweredQuestion(sessionKey: string, except?: { id: string; questionId: string }): boolean {
    return this.deps.db.prepare(`SELECT 1 AS held FROM decision_explanations WHERE delivered_session_key = ? AND state = 'asked'
      AND delivered_at IS NOT NULL AND NOT (request_id = ? AND id = ?) LIMIT 1`).get(sessionKey, except?.id ?? '', except?.questionId ?? '') !== undefined;
  }

  // @req FR-DEC-006 AC-3
  // @req FR-DEC-012 AC-5
  /** The one hold predicate as one session sees it now: its terminal signals and its unanswered questions. */
  private holdReasons(sessionKey: string, signals: DecisionTerminalSignals, except?: { id: string; questionId: string }): DecisionHoldReason[] {
    return decisionHoldReasons(signals, this.unansweredQuestion(sessionKey, except));
  }

  // @req FR-DEC-012 AC-3 AC-5 AC-6 AC-12
  /** Types one explanation prompt with Enter, unless held; a session gone fails it, which offers another session. */
  private async attemptQuestion(id: string, questionId: string, target: string, terminal: DecisionTerminal, force: boolean): Promise<void> {
    const { db, clock, paster } = this.deps;
    const key = questionKey(id, questionId);
    const row = readQuestion(db, id, questionId);
    if (!row || row.state !== 'asked' || row.deliveryState !== 'waiting' || row.status !== 'pending') {
      this.forget(key);
      return;
    }
    if (row.target !== target) return;
    const failQuestion = (): void => this.settleQuestion(id, key, db.prepare(`UPDATE decision_explanations SET delivery_state = 'failed'
      WHERE request_id = ? AND id = ? AND ${questionStillWaiting()}`).run(id, questionId).changes);
    const signals = terminal.read(target);
    if (!signals.open) {
      failQuestion();
      return;
    }
    const reasons = this.holdReasons(target, signals, { id, questionId });
    if (reasons.length > 0 && !(force && !reasons.includes('BRACKETED_PASTE_OFF'))) {
      this.holdAs(key, id, reasons);
      return;
    }
    const text = this.deps.promptText(id, questionId);
    if (!text.ok) {
      failQuestion();
      return;
    }
    this.typing.add(key);
    let answer: Awaited<ReturnType<DecisionPaster['paste']>>;
    try {
      answer = await paster.paste(target, text.text, { enter: true });
    } catch {
      answer = { ok: false, reason: 'PASTE_FAILED' };
    } finally {
      this.typing.delete(key);
    }
    if (answer.ok) {
      // @req FR-DEC-012 AC-11: deciding while the prompt was being typed superseded it; it still reached the agent, so it is
      // recorded as delivered, which gives the result its withdrawn line.
      this.settleQuestion(id, key, db.prepare(`UPDATE decision_explanations SET delivery_state = 'delivered', delivered_at = ?, delivered_text = ?
        WHERE request_id = ? AND id = ? AND delivered_session_key = ? AND state IN ('asked', 'superseded') AND delivery_state = 'waiting'`)
        .run(clock.now().toISOString(), text.text, id, questionId, target).changes);
      return;
    }
    if (answer.reason === NOT_READY_CODE) {
      this.holdAs(key, id, ['BRACKETED_PASTE_OFF']);
      return;
    }
    failQuestion();
  }

  private settleQuestion(id: string, key: string, changes: number | bigint): void {
    this.forget(key);
    if (Number(changes) > 0) this.deps.notifier.changed(id);
  }

  // @req FR-DEC-006 AC-3 AC-4 AC-5 AC-9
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
      insertNowEmphasised: actions.includes('insert-now') && elapsedMs !== null && elapsedMs >= DECISION_INSERT_NOW_EMPHASIS_MS,
      failure: row.deliveryState === 'failed' ? row.deliveryFailureCode : null,
      deliveredAt: row.deliveredAt,
      text: row.deliveryState === 'delivered' ? row.deliveredText : toType?.ok ? toType.text : null,
      actions,
    };
  }

  // @req FR-DEC-006 AC-1 AC-2 AC-3 AC-4 AC-5 AC-9 AC-10
  private async attempt(id: string, target: string, terminal: DecisionTerminal, force: boolean): Promise<void> {
    const { db, clock, paster } = this.deps;
    const row = getDecisionRequest(db, id);
    // Read again just before typing: a cancel and edit or record only meanwhile drops this attempt.
    if (!row || row.status !== 'decided' || row.deliveryState !== 'waiting') {
      this.forget(id);
      return;
    }
    // Another session was chosen meanwhile: the attempt queued on that session's chain types it.
    if (row.deliveryTargetSessionKey !== target) return;
    const signals = terminal.read(target);
    if (!signals.open) {
      this.fail(id, 'SESSION_GONE');
      return;
    }
    const reasons = this.holdReasons(target, signals);
    const insertNow = force && !reasons.includes('BRACKETED_PASTE_OFF');
    if (reasons.length > 0 && !insertNow) {
      this.hold(id, reasons);
      return;
    }
    const text = this.deps.resultText(id);
    if (!text.ok) {
      this.fail(id, 'PASTE_NOT_ACCEPTED');
      return;
    }
    this.typing.add(id);
    let answer: Awaited<ReturnType<DecisionPaster['paste']>>;
    try {
      answer = await paster.paste(target, text.text, { enter: row.deliveryEnter === true });
    } catch {
      answer = { ok: false, reason: 'PASTE_FAILED' };
    } finally {
      this.typing.delete(id);
    }
    if (answer.ok) {
      this.settle(id, db.prepare(`UPDATE decision_requests SET delivery_state = 'delivered', delivered_at = ?, delivered_text = ?,
          delivery_failure_code = NULL WHERE id = ? AND ${DELIVERY_STILL_WAITING}`).run(clock.now().toISOString(), text.text, id).changes);
      return;
    }
    if (answer.reason === NOT_READY_CODE) {
      this.hold(id, ['BRACKETED_PASTE_OFF']);
      return;
    }
    this.fail(id, failureOf(answer.reason));
  }

  // @req FR-DEC-006 AC-3
  private hold(id: string, reasons: readonly DecisionHoldReason[]): void {
    this.holdAs(id, id, reasons);
  }

  /** Records why the delivery under key is held; the screens of request id are told when the reasons changed. */
  private holdAs(key: string, id: string, reasons: readonly DecisionHoldReason[]): void {
    const before = this.holds.get(key) ?? [];
    this.holds.set(key, [...reasons]);
    if (before.join() !== reasons.join()) this.deps.notifier.changed(id);
  }

  // @req FR-DEC-006 AC-9
  /** The decision stays decided and saved; only its delivery is marked failed. */
  private fail(id: string, failure: DecisionDeliveryFailure): void {
    this.settle(id, this.deps.db.prepare(`UPDATE decision_requests SET delivery_state = 'failed', delivery_failure_code = ?
      WHERE id = ? AND ${DELIVERY_STILL_WAITING}`).run(failure, id).changes);
  }

  private settle(id: string, changes: number | bigint): void {
    this.forget(id);
    if (Number(changes) > 0) this.deps.notifier.changed(id);
  }
}
