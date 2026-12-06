// FR-DEC-019: Send all of the decision list, without React. What the button counts, the delivery mark of a row, the
// confirm screen's groups by actual target session, what Send asks the server for, and the result summary.
import type { DecisionListSource } from './decisionListModel.ts';
import type { DecisionTargetCandidate } from './decisionModel.ts';

export type DecisionBatchAction = 'insert-now' | 'retry';
export type DecisionBatchExclusion = 'TYPING_SOON' | 'BRACKETED_PASTE_OFF' | 'AGENT_NOT_FOREGROUND' | 'SESSION_GONE' | 'ALREADY_SENDING' | 'NOT_WAITING';
export type DecisionBatchMode = 'after-previous' | 'right-away';
export type DecisionBatchItemStatus = 'queued' | 'typing' | 'delivered' | 'failed' | 'other-screen' | 'left-waiting';
export type DecisionBatchNote = 'STOPPED' | 'WAIT_LIMIT' | 'AFTER_EARLIER' | 'HELD' | 'AGENT_AWAY' | 'NO_ENTER' | 'READ_FAILED';

/** FR-DEC-019 AC-3: a held result waiting under this long is marked Just held; it is sent all the same. */
export const DECISION_JUST_HELD_MS = 60_000;

/** One waiting or failed delivery as GET /api/decisions/delivery/batch/plan answers it (IR-DEC-008 AC-2). */
export interface DecisionBatchPlanItem {
  id: string;
  title: string;
  targetSessionKey: string | null;
  decidedAt: string | null;
  waitingSince: string | null;
  state: string;
  reason: string | null;
  failure: string | null;
  action: DecisionBatchAction | null;
  exclusion: DecisionBatchExclusion | null;
  firstLine: string;
}

export interface DecisionBatchItemView {
  id: string;
  sessionKey: string;
  order: number;
  action: DecisionBatchAction;
  status: DecisionBatchItemStatus;
  note: DecisionBatchNote | null;
  failure: string | null;
  reason: string | null;
  deliveredAt: string | null;
}

/** A batch with its progress (IR-DEC-008 AC-3 AC-6). */
export interface DecisionBatchView {
  id: string;
  startedAt: string;
  done: boolean;
  stopped: boolean;
  items: DecisionBatchItemView[];
  excluded: Array<{ id: string; exclusion: DecisionBatchExclusion }>;
}

export type DecisionBatchFailure = { ok: false; code: string; message: string };
export type DecisionBatchResult = { ok: true; batch: DecisionBatchView } | DecisionBatchFailure;
/** The plan with the batches still running (IR-DEC-008 AC-2). */
export type DecisionBatchPlanResult = { ok: true; plan: DecisionBatchPlanItem[]; running: DecisionBatchView[] } | DecisionBatchFailure;

/** The calls of Send all; services/api.ts provides the real one. */
export interface DecisionBatchClient {
  plan(): Promise<DecisionBatchPlanResult>;
  start(ids: string[], modes: Record<string, DecisionBatchMode>): Promise<DecisionBatchResult>;
  get(batchId: string): Promise<DecisionBatchResult>;
  stop(batchId: string): Promise<DecisionBatchResult>;
  /** Retry of one failed delivery, the action of its delivery bar. */
  retry(id: string): Promise<{ ok: true } | DecisionBatchFailure>;
  /** The text the delivery would type, for Copy text; null when it cannot be read. */
  text(id: string): Promise<string | null>;
  /** The open sessions, for the name, agent and folder of a target session. */
  targets(): Promise<DecisionTargetCandidate[]>;
}

const recordOf = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {});

function batchFailure(status: number, data: unknown, message: string): DecisionBatchFailure {
  const code = recordOf(recordOf(data).error).code;
  return { ok: false, code: typeof code === 'string' ? code : 'HTTP_' + status, message };
}

// @req FR-DEC-019 AC-5 AC-6
/** The answer of a batch route: the batch, or the refusal with its code. */
export function readDecisionBatchAnswer(status: number, data: unknown, message: string): DecisionBatchResult {
  const batch = recordOf(data).batch;
  if (status >= 200 && status < 300 && typeof recordOf(batch).id === 'string') return { ok: true, batch: batch as DecisionBatchView };
  return batchFailure(status, data, message);
}

// @req FR-DEC-019 AC-3 AC-9
/** The answer of the plan route: the plan and the running batches (none from an older server), or the refusal with its code. */
export function readDecisionBatchPlanAnswer(status: number, data: unknown, message: string): DecisionBatchPlanResult {
  const { plan, running } = recordOf(data);
  if (status >= 200 && status < 300 && Array.isArray(plan)) {
    const batches = Array.isArray(running) ? running.filter((batch) => typeof recordOf(batch).id === 'string') as DecisionBatchView[] : [];
    return { ok: true, plan: plan as DecisionBatchPlanItem[], running: batches };
  }
  return batchFailure(status, data, message);
}

const isDeliveryOpen = (row: DecisionListSource): boolean => row.status === 'decided' && (row.deliveryState === 'waiting' || row.deliveryState === 'failed');

// @req FR-DEC-019 AC-1
/** The results Send all sends: the ones the server gave a batch action. */
export function decisionBatchCount(rows: readonly DecisionListSource[]): number {
  return rows.filter((row) => isDeliveryOpen(row) && row.batchAction != null).length;
}

// @req FR-DEC-019 AC-7
/** The results Send all would send other than this one. */
export function decisionBatchOthers(rows: readonly DecisionListSource[], id: string): number {
  return decisionBatchCount(rows.filter((row) => row.id !== id));
}

export type DecisionRowDeliveryMark = { kind: 'held'; reason: string } | { kind: 'failed'; failure: string | null } | { kind: 'soon' } | { kind: 'sending' };

// @req FR-DEC-019 AC-2 AC-9
/** The delivery state a waiting delivery row shows; null for any other row. A running batch's result is being sent. */
export function decisionRowDeliveryMark(row: DecisionListSource): DecisionRowDeliveryMark | null {
  if (!isDeliveryOpen(row)) return null;
  if (row.batchExclusion === 'ALREADY_SENDING') return { kind: 'sending' };
  if (row.deliveryState === 'failed') return { kind: 'failed', failure: row.deliveryFailureCode ?? null };
  return row.deliveryReason ? { kind: 'held', reason: row.deliveryReason } : { kind: 'soon' };
}

export interface DecisionBatchLine extends DecisionBatchPlanItem {
  /** 1-based, within its session. */
  order: number;
  justHeld: boolean;
}

export interface DecisionBatchGroup {
  sessionKey: string;
  items: DecisionBatchLine[];
}

const timeOf = (iso: string | null): number => {
  const ms = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
};

// @req FR-DEC-019 AC-3 AC-4 AC-7
/**
 * The included results by actual target session, each session in decided order and the sessions by their first result;
 * the session of firstId (the delivery bar link) goes first. The excluded keep their plan order.
 */
export function decisionBatchGroups(plan: readonly DecisionBatchPlanItem[], { nowMs, firstId }: { nowMs: number; firstId: string | null }): {
  groups: DecisionBatchGroup[]; excluded: DecisionBatchPlanItem[];
} {
  const included = plan.filter((entry) => entry.action !== null && entry.targetSessionKey !== null)
    .sort((a, b) => timeOf(a.decidedAt) - timeOf(b.decidedAt) || a.id.localeCompare(b.id));
  const bySession = new Map<string, DecisionBatchLine[]>();
  for (const entry of included) {
    const key = entry.targetSessionKey as string;
    const lines = bySession.get(key) ?? [];
    const justHeld = entry.action === 'insert-now' && entry.waitingSince !== null && nowMs - timeOf(entry.waitingSince) < DECISION_JUST_HELD_MS;
    bySession.set(key, [...lines, { ...entry, order: lines.length + 1, justHeld }]);
  }
  const groups = [...bySession.entries()].map(([sessionKey, items]) => ({ sessionKey, items }));
  const first = groups.findIndex((group) => group.items.some((entry) => entry.id === firstId));
  if (first > 0) groups.unshift(...groups.splice(first, 1));
  return { groups, excluded: plan.filter((entry) => !included.includes(entry)) };
}

// @req FR-DEC-019 AC-4 AC-5
/** The checked results in screen order, and the mode of every session that sends two or more. */
export function decisionBatchStartInput(groups: readonly DecisionBatchGroup[], unchecked: ReadonlySet<string>, modes: Readonly<Record<string, DecisionBatchMode>>): {
  ids: string[]; modes: Record<string, DecisionBatchMode>;
} {
  const ids: string[] = [];
  const chosen: Record<string, DecisionBatchMode> = {};
  for (const group of groups) {
    const sent = group.items.filter((entry) => !unchecked.has(entry.id));
    ids.push(...sent.map((entry) => entry.id));
    if (sent.length >= 2) chosen[group.sessionKey] = modes[group.sessionKey] ?? 'after-previous';
  }
  return { ids, modes: chosen };
}

export interface DecisionBatchCounts {
  delivered: number;
  failed: number;
  /** Left waiting: stopped, past the wait limit, after an earlier result, or still held. */
  waiting: number;
  otherScreen: number;
  queued: number;
  typing: number;
}

// @req FR-DEC-019 AC-5 AC-6
export function decisionBatchSummary(view: DecisionBatchView): DecisionBatchCounts {
  const count = (status: DecisionBatchItemStatus) => view.items.filter((entry) => entry.status === status).length;
  return {
    delivered: count('delivered'), failed: count('failed'), waiting: count('left-waiting'), otherScreen: count('other-screen'),
    queued: count('queued'), typing: count('typing'),
  };
}

// @req FR-DEC-019 AC-6
/** The batch items by session in batch order; once the batch ended, the sessions with a failure first. */
export function decisionBatchResultGroups(view: DecisionBatchView): Array<{ sessionKey: string; items: DecisionBatchItemView[] }> {
  const bySession = new Map<string, DecisionBatchItemView[]>();
  for (const entry of view.items) bySession.set(entry.sessionKey, [...(bySession.get(entry.sessionKey) ?? []), entry]);
  const groups = [...bySession.entries()].map(([sessionKey, items]) => ({ sessionKey, items }));
  if (!view.done) return groups;
  const failed = (group: { items: DecisionBatchItemView[] }) => group.items.some((entry) => entry.status === 'failed');
  return [...groups.filter(failed), ...groups.filter((group) => !failed(group))];
}
