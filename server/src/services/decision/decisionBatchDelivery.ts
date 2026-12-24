// IR-DEC-008: Send all. One batch types the waiting results of many decision requests: the results of different target
// sessions at once, the results of one session one at a time in decided order, through the same Insert now and Retry
// actions as one request. Batches live in memory only; a restart ends them and their results stay waiting as before.
import type { DecisionDeliveryState } from './decisionDatabase.js';
import type { DecisionDeliveryAction, DecisionHoldReason } from './decisionDelivery.js';

export const DECISION_BATCH_MODES = ['after-previous', 'right-away'] as const;
export type DecisionBatchMode = (typeof DECISION_BATCH_MODES)[number];

export type DecisionBatchAction = Extract<DecisionDeliveryAction, 'insert-now' | 'retry'>;

// @req IR-DEC-008 AC-1 AC-3
/**
 * Why a waiting or failed result is not sent: it is typed on its own soon, a person must copy it, open it beside its
 * agent or choose a session, a running batch is sending it already, or it no longer waits.
 */
export const DECISION_BATCH_EXCLUSIONS = ['TYPING_SOON', 'BRACKETED_PASTE_OFF', 'AGENT_NOT_FOREGROUND', 'SESSION_GONE', 'ALREADY_SENDING', 'NOT_WAITING'] as const;
export type DecisionBatchExclusion = (typeof DECISION_BATCH_EXCLUSIONS)[number];

export const DECISION_BATCH_ITEM_STATUSES = ['queued', 'typing', 'delivered', 'failed', 'other-screen', 'left-waiting'] as const;
export type DecisionBatchItemStatus = (typeof DECISION_BATCH_ITEM_STATUSES)[number];

// @req IR-DEC-008 AC-4 AC-5 AC-6 AC-7
/** Why a result of a batch was left waiting. */
export const DECISION_BATCH_NOTES = ['STOPPED', 'WAIT_LIMIT', 'AFTER_EARLIER', 'HELD', 'AGENT_AWAY', 'NO_ENTER', 'READ_FAILED'] as const;
export type DecisionBatchNote = (typeof DECISION_BATCH_NOTES)[number];

// @req IR-DEC-008 AC-4
/** After a result is typed, the agent is given this long to show it is busy before the batch reads its holds. */
export const DECISION_BATCH_GAP_MS = 3_000;
/** How often the holds of a session are read while the batch waits for its agent. */
export const DECISION_BATCH_POLL_MS = 1_000;
/** How long the batch waits for an agent to finish the result before; past it, the rest of the session stays waiting. */
export const DECISION_BATCH_WAIT_LIMIT_MS = 10 * 60_000;
/** The holds that mean the agent is still working on what it was given; the others say nothing about the result before. */
export const DECISION_BATCH_SETTLE_HOLDS: readonly DecisionHoldReason[] = ['AGENT_LOOKED_FOR', 'AWAITING_INPUT', 'REPLAY_PENDING', 'SESSION_BUSY', 'EXPLANATION_UNANSWERED'];
/** How long a result waits until it is known what is in front of its session; reading it takes seconds on Windows. */
export const DECISION_BATCH_LOOK_LIMIT_MS = 60_000;
/** The hold that ends the wait at once: with no agent in front, Insert now would type into the shell. */
export const DECISION_BATCH_AGENT_AWAY: DecisionHoldReason = 'AGENT_NOT_FOREGROUND';

/** The delivery of one request as the batch reads it. */
export interface DecisionBatchDeliveryFacts {
  state: DecisionDeliveryState;
  reasons: readonly DecisionHoldReason[];
  actions: readonly DecisionDeliveryAction[];
  failure: string | null;
  targetSessionKey: string | null;
  decidedAt: string | null;
  deliveredAt: string | null;
  /** Whether the result is typed with Enter; one typed without it leaves the next on the same input line. */
  enter: boolean;
}

/** What the batch needs of the decision service; the service passes its delivery, tests pass a fake. */
export interface DecisionBatchPort {
  /** null for a request that does not exist. */
  delivery(id: string): DecisionBatchDeliveryFacts | null;
  /** The delivery action of one request, answered once the typing it starts is done. */
  act(id: string, action: DecisionBatchAction): Promise<{ ok: true } | { ok: false; code: string }>;
  /** An attempt that types only when nothing holds the result. */
  attempt(id: string): Promise<void>;
  /** The holds of a session now; null when it cannot be read (no terminal, or the session is closed). */
  sessionHolds(sessionKey: string): readonly DecisionHoldReason[] | null;
}

export interface DecisionBatchDeps {
  port: DecisionBatchPort;
  clock: { now(): Date };
  sleep: (ms: number) => Promise<void>;
  newId: () => string;
  /** Told the id of each result a batch takes and of each that stops belonging to it, so lists refresh. */
  notifier: { changed(id: string): void };
}

export interface DecisionBatchItemView {
  id: string;
  sessionKey: string;
  /** 1-based, within the session. */
  order: number;
  action: DecisionBatchAction;
  status: DecisionBatchItemStatus;
  note: DecisionBatchNote | null;
  failure: string | null;
  reason: DecisionHoldReason | null;
  deliveredAt: string | null;
}

export interface DecisionBatchView {
  id: string;
  startedAt: string;
  done: boolean;
  stopped: boolean;
  items: DecisionBatchItemView[];
  excluded: Array<{ id: string; exclusion: DecisionBatchExclusion }>;
}

export type DecisionBatchStart = { ok: true; batch: DecisionBatchView } | { ok: false; reason: string };

// @req IR-DEC-008 AC-1 AC-3
/** Insert now for a held result, Retry for a failed one; the rest is excluded with the reason a person must see. */
export function decisionBatchChoice(delivery: Pick<DecisionBatchDeliveryFacts, 'state' | 'reasons' | 'actions' | 'failure'>):
  { action: DecisionBatchAction } | { exclusion: DecisionBatchExclusion } {
  if (delivery.state === 'failed') {
    if (delivery.failure === 'SESSION_GONE') return { exclusion: 'SESSION_GONE' };
    return delivery.actions.includes('retry') ? { action: 'retry' } : { exclusion: 'NOT_WAITING' };
  }
  if (delivery.state !== 'waiting') return { exclusion: 'NOT_WAITING' };
  if (delivery.reasons.length === 0) return { exclusion: 'TYPING_SOON' };
  if (delivery.reasons.includes('BRACKETED_PASTE_OFF')) return { exclusion: 'BRACKETED_PASTE_OFF' };
  if (delivery.reasons.includes(DECISION_BATCH_AGENT_AWAY)) return { exclusion: 'AGENT_NOT_FOREGROUND' };
  return delivery.actions.includes('insert-now') ? { action: 'insert-now' } : { exclusion: 'NOT_WAITING' };
}

/** The batch limit of one call: more ids than this is refused rather than queued. */
const MAX_BATCH_IDS = 500;
/** Finished batches kept for their progress to be read; the oldest go first. */
const KEPT_BATCHES = 20;

interface Batch {
  id: string;
  startedAt: string;
  stopped: boolean;
  done: boolean;
  items: DecisionBatchItemView[];
  excluded: DecisionBatchView['excluded'];
  modes: ReadonlyMap<string, DecisionBatchMode>;
  run: Promise<void>;
  /** Results whose act or attempt was called: a later throw leaves their outcome unknown. */
  acted: Set<string>;
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry !== '');

function modesOf(value: unknown): Map<string, DecisionBatchMode> | null {
  if (value === undefined || value === null) return new Map();
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const modes = new Map<string, DecisionBatchMode>();
  for (const [sessionKey, mode] of Object.entries(value)) {
    if (!DECISION_BATCH_MODES.includes(mode as DecisionBatchMode)) return null;
    modes.set(sessionKey, mode as DecisionBatchMode);
  }
  return modes;
}

const byDecided = (a: { decidedAt: string | null; id: string }, b: { decidedAt: string | null; id: string }): number =>
  (a.decidedAt ?? '').localeCompare(b.decidedAt ?? '') || a.id.localeCompare(b.id);

// @req IR-DEC-008 AC-3 AC-4 AC-5 AC-6 AC-7
export class DecisionBatches {
  private readonly batches = new Map<string, Batch>();

  constructor(private readonly deps: DecisionBatchDeps) {}

  // @req IR-DEC-008 AC-3
  /** Answers at once; the batch runs on. Every id batch delivery does not include is listed as excluded and never typed. */
  start(input: { ids?: unknown; modes?: unknown }): DecisionBatchStart {
    const { ids } = input;
    if (!isStringArray(ids) || ids.length === 0 || ids.length > MAX_BATCH_IDS) {
      return { ok: false, reason: 'ids must be a non-empty array of up to ' + MAX_BATCH_IDS + ' request ids' };
    }
    const modes = modesOf(input.modes);
    if (modes === null) return { ok: false, reason: 'modes must map session keys to one of ' + DECISION_BATCH_MODES.join(', ') };
    const included: Array<{ id: string; sessionKey: string; decidedAt: string | null; action: DecisionBatchAction }> = [];
    const excluded: DecisionBatchView['excluded'] = [];
    for (const id of new Set(ids)) {
      if (this.owns(id)) {
        excluded.push({ id, exclusion: 'ALREADY_SENDING' });
        continue;
      }
      const facts = this.deps.port.delivery(id);
      const choice = facts === null ? { exclusion: 'NOT_WAITING' as const } : decisionBatchChoice(facts);
      if ('exclusion' in choice || facts === null || facts.targetSessionKey === null) {
        excluded.push({ id, exclusion: 'exclusion' in choice ? choice.exclusion : 'NOT_WAITING' });
        continue;
      }
      included.push({ id, sessionKey: facts.targetSessionKey, decidedAt: facts.decidedAt, action: choice.action });
    }
    const sessions = new Map<string, typeof included>();
    for (const entry of [...included].sort(byDecided)) sessions.set(entry.sessionKey, [...(sessions.get(entry.sessionKey) ?? []), entry]);
    const items: DecisionBatchItemView[] = [...sessions.values()].flatMap((entries) => entries.map((entry, index) => ({
      id: entry.id, sessionKey: entry.sessionKey, order: index + 1, action: entry.action, status: 'queued' as const,
      note: null, failure: null, reason: null, deliveredAt: null,
    })));
    const batch: Batch = {
      id: this.deps.newId(), startedAt: this.deps.clock.now().toISOString(), stopped: false, done: items.length === 0, items, excluded, modes, run: Promise.resolve(), acted: new Set(),
    };
    this.keep(batch);
    // @req IR-DEC-008 AC-10
    for (const item of items) this.deps.notifier.changed(item.id);
    // @req IR-DEC-008 AC-4: the sessions run at once.
    batch.run = Promise.all([...sessions.keys()].map((sessionKey) => this.runSession(batch, sessionKey))).then(() => undefined).finally(() => {
      batch.done = true;
    });
    return { ok: true, batch: this.view(batch) };
  }

  // @req IR-DEC-008 AC-3 AC-8
  /** A result a running batch has not typed yet: no other batch and no backstop retry types it meanwhile. */
  owns(id: string): boolean {
    for (const batch of this.batches.values()) {
      if (!batch.done && batch.items.some((item) => item.id === id && (item.status === 'queued' || item.status === 'typing'))) return true;
    }
    return false;
  }

  // @req IR-DEC-008 AC-2
  /** The batches still running, oldest first. */
  running(): DecisionBatchView[] {
    return [...this.batches.values()].filter((batch) => !batch.done).map((batch) => this.view(batch));
  }

  // @req IR-DEC-008 AC-6
  get(batchId: string): DecisionBatchView | null {
    const batch = this.batches.get(batchId);
    return batch === undefined ? null : this.view(batch);
  }

  // @req IR-DEC-008 AC-7
  /** Nothing of the batch not already being typed is typed; those stay waiting with STOPPED. */
  stop(batchId: string): DecisionBatchView | null {
    const batch = this.batches.get(batchId);
    if (batch === undefined) return null;
    batch.stopped = true;
    return this.view(batch);
  }

  /** Stops every batch and resolves when the results being typed are recorded. */
  async stopAll(): Promise<void> {
    for (const batch of this.batches.values()) batch.stopped = true;
    await this.settled();
  }

  /** Resolves when every batch started so far has ended. */
  async settled(): Promise<void> {
    await Promise.all([...this.batches.values()].map((batch) => batch.run));
  }

  private keep(batch: Batch): void {
    this.batches.set(batch.id, batch);
    const finished = [...this.batches.values()].filter((kept) => kept.done && kept !== batch);
    for (const old of finished.slice(0, Math.max(0, this.batches.size - KEPT_BATCHES))) this.batches.delete(old.id);
  }

  private view(batch: Batch): DecisionBatchView {
    return {
      id: batch.id, startedAt: batch.startedAt, done: batch.done, stopped: batch.stopped,
      items: batch.items.map((item) => ({ ...item })), excluded: batch.excluded.map((entry) => ({ ...entry })),
    };
  }

  private set(batch: Batch, id: string, change: Partial<DecisionBatchItemView>): void {
    this.update(batch, (item) => (item.id === id ? { ...item, ...change } : item));
  }

  /** The results of the session not yet started stay waiting with this note. */
  private leaveRest(batch: Batch, sessionKey: string, note: DecisionBatchNote): void {
    this.update(batch, (item) => (item.sessionKey === sessionKey && item.status === 'queued' ? { ...item, status: 'left-waiting', note } : item));
  }

  // @req IR-DEC-008 AC-10
  /** A result that stops belonging to the batch is announced: the change may touch no stored column. */
  private update(batch: Batch, change: (item: DecisionBatchItemView) => DecisionBatchItemView): void {
    const owned = (item: DecisionBatchItemView): boolean => item.status === 'queued' || item.status === 'typing';
    const before = batch.items;
    batch.items = before.map(change);
    batch.items.forEach((item, index) => {
      if (owned(before[index]) && !owned(item)) this.deps.notifier.changed(item.id);
    });
  }

  // @req IR-DEC-008 AC-9
  /** A port call that throws fails the result at hand if it was acted on, else leaves it waiting; the rest of the session waits too and the batch still ends. */
  private async runSession(batch: Batch, sessionKey: string): Promise<void> {
    try {
      await this.typeSession(batch, sessionKey);
    } catch {
      const atHand = batch.items.find((item) => item.sessionKey === sessionKey && (item.status === 'typing' || item.status === 'queued'));
      if (atHand !== undefined) {
        this.set(batch, atHand.id, batch.acted.has(atHand.id) ? { status: 'failed', failure: 'PASTE_NOT_ACCEPTED' } : { status: 'left-waiting', note: 'READ_FAILED' });
      }
      this.leaveRest(batch, sessionKey, 'AFTER_EARLIER');
    }
  }

  // @req IR-DEC-008 AC-4 AC-5 AC-7
  private async typeSession(batch: Batch, sessionKey: string): Promise<void> {
    const mode = batch.modes.get(sessionKey) ?? 'after-previous';
    const ids = batch.items.filter((item) => item.sessionKey === sessionKey).map((item) => item.id);
    for (const [index, id] of ids.entries()) {
      if (index > 0 && mode === 'after-previous') {
        const waited = await this.waitForAgent(batch, sessionKey);
        if (waited !== null) {
          this.leaveRest(batch, sessionKey, waited);
          return;
        }
      }
      if (batch.stopped) {
        this.leaveRest(batch, sessionKey, 'STOPPED');
        return;
      }
      this.set(batch, id, { status: 'typing' });
      const rest = await this.deliver(batch, id);
      if (rest !== null) {
        this.leaveRest(batch, sessionKey, rest);
        return;
      }
    }
  }

  // @req IR-DEC-008 AC-4
  /** null once the agent finished the result before; else why the rest of the session stays waiting. */
  private async waitForAgent(batch: Batch, sessionKey: string): Promise<DecisionBatchNote | null> {
    const { clock, sleep, port } = this.deps;
    const begin = clock.now().getTime();
    await sleep(DECISION_BATCH_GAP_MS);
    for (;;) {
      if (batch.stopped) return 'STOPPED';
      const holds = port.sessionHolds(sessionKey);
      if (holds?.includes(DECISION_BATCH_AGENT_AWAY)) return 'AGENT_AWAY';
      // A session that cannot be read is left to the attempt, which records it as failed or held.
      if (holds === null || !holds.some((hold) => DECISION_BATCH_SETTLE_HOLDS.includes(hold))) return null;
      if (clock.now().getTime() - begin >= DECISION_BATCH_WAIT_LIMIT_MS) return 'WAIT_LIMIT';
      await sleep(DECISION_BATCH_POLL_MS);
    }
  }

  // @req FR-TGS-002 AC-3
  /** False when it did not become known what is in front of the session. */
  private async lookedAt(sessionKey: string): Promise<boolean> {
    const { clock, sleep, port } = this.deps;
    const begin = clock.now().getTime();
    while (port.sessionHolds(sessionKey)?.includes('AGENT_LOOKED_FOR')) {
      if (clock.now().getTime() - begin >= DECISION_BATCH_LOOK_LIMIT_MS) return false;
      await sleep(DECISION_BATCH_POLL_MS);
    }
    return true;
  }

  // @req IR-DEC-008 AC-4 AC-5
  /** Types one result; null when the next result of its session may follow, else the note the rest is left waiting with. */
  private async deliver(batch: Batch, id: string): Promise<DecisionBatchNote | null> {
    const { port } = this.deps;
    const before = port.delivery(id);
    if (before === null || (before.state !== 'waiting' && before.state !== 'failed' && before.state !== 'delivered')) {
      this.set(batch, id, { status: 'other-screen' });
      return null;
    }
    if (before.state !== 'delivered') {
      const choice = decisionBatchChoice(before);
      if (before.targetSessionKey !== null && !await this.lookedAt(before.targetSessionKey)) {
        this.set(batch, id, { status: 'left-waiting', note: 'HELD', reason: 'AGENT_LOOKED_FOR' });
        return 'AFTER_EARLIER';
      }
      // Insert now types past the holds; with no agent in front it would type into the shell (the plan read an older hold).
      if ('action' in choice && choice.action === 'insert-now' && before.targetSessionKey !== null
        && port.sessionHolds(before.targetSessionKey)?.includes(DECISION_BATCH_AGENT_AWAY)) {
        this.set(batch, id, { status: 'left-waiting', note: 'AGENT_AWAY', reason: DECISION_BATCH_AGENT_AWAY });
        return 'AFTER_EARLIER';
      }
      try {
        if ('action' in choice) {
          batch.acted.add(id);
          const answer = await port.act(id, choice.action);
          if (!answer.ok && answer.code === 'DECISION_TARGET_GONE') {
            this.set(batch, id, { status: 'failed', failure: 'SESSION_GONE' });
            return 'AFTER_EARLIER';
          }
          if (!answer.ok) {
            // DECISION_STATE_CONFLICT and the like: another screen took it meanwhile; the service never types it twice.
            this.set(batch, id, { status: 'other-screen' });
            return null;
          }
        } else if (choice.exclusion === 'TYPING_SOON') {
          batch.acted.add(id);
          await port.attempt(id);
        }
      } catch {
        this.set(batch, id, { status: 'failed', failure: 'PASTE_NOT_ACCEPTED' });
        return 'AFTER_EARLIER';
      }
    }
    const after = port.delivery(id);
    if (after?.state === 'delivered') {
      this.set(batch, id, { status: 'delivered', deliveredAt: after.deliveredAt });
      // Typed without Enter, it stays on the input line; the next result would be typed onto it.
      return after.enter ? null : 'NO_ENTER';
    }
    if (after?.state === 'failed') {
      this.set(batch, id, { status: 'failed', failure: after.failure });
      return 'AFTER_EARLIER';
    }
    if (after?.state === 'waiting') {
      this.set(batch, id, { status: 'left-waiting', note: 'HELD', reason: after.reasons[0] ?? null });
      return 'AFTER_EARLIER';
    }
    this.set(batch, id, { status: 'other-screen' });
    return null;
  }
}
