// FR-DEC-008: the list of decision requests, without React. The rows come from the decisions:changed feed
// (useDecisions); this module groups and orders them, says what each row shows, and opens the list.
import type { DecisionCallResult, DecisionClient, DecisionListRow } from './decisionModel.ts';
import { closeDecision, isDecisionListOpen, openDecisionInsteadOfList, raiseDecisionList, showDecisionList } from './decisionWindowStore.ts';

export { closeDecisionList, isDecisionListOpen, isOpenedInsteadOfList, subscribeDecisionList } from './decisionWindowStore.ts';

/** The fields GET /api/decisions carries beyond DecisionListRow, read as absent when missing. */
export interface DecisionListSource extends DecisionListRow {
  requesterSessionKey?: string | null;
  agentKind?: string | null;
  workspaceId?: string | null;
  workspaceName?: string | null;
  deliveryState?: string;
  decidedAt?: string | null;
  draftAnswered?: number;
  /** Answered explanation questions not yet read. */
  unreadAnswers?: number;
  deliveryFailureCode?: string | null;
  /** IR-DEC-008 AC-1: the first hold reason of a waiting delivery. */
  deliveryReason?: string | null;
  /** IR-DEC-008 AC-1: what Send all calls for this request, or null when it is not sent. */
  batchAction?: 'insert-now' | 'retry' | null;
  /** IR-DEC-008 AC-1: why Send all leaves this waiting or failed delivery out. */
  batchExclusion?: string | null;
  /** FR-DEC-022 AC-8: when the agent marked the decision applied, and its note; null while it has not. */
  appliedAt?: string | null;
  appliedNote?: string | null;
}

/** The list window's own calls; services/api.ts provides the real one. */
export interface DecisionListClient {
  /** Requests in every state; null when the server has no decision store. */
  listAll(): Promise<DecisionListRow[] | null>;
  /** Close without deciding. */
  dismiss(id: string): Promise<DecisionCallResult>;
  /** FR-DEC-022 AC-9: GET /api/decisions?status=unapplied, the decided requests of every session not marked applied; without it the list offers no unapplied filter. */
  listUnapplied?(): Promise<DecisionListRow[] | null>;
}

export type DecisionRowAction = 'open' | 'dismiss';

// @req FR-DEC-022 AC-9
/** The applied mark of a decided row, taken from the row fields. */
export interface DecisionAppliedView {
  applied: boolean;
  at: string | null;
  note: string | null;
}

/** One row as the list draws it. */
export interface DecisionListEntry {
  id: string;
  title: string;
  itemCount: number;
  draftAnswered: number;
  agentKind: string | null;
  sessionName: string;
  workspaceName: string | null;
  waitMs: number;
  noSession: boolean;
  stale: boolean;
  actions: DecisionRowAction[];
  /** FR-DEC-022 AC-9: set on a decided row only. */
  applied: DecisionAppliedView | null;
}

export interface DecisionListView {
  needsDecision: DecisionListEntry[];
  waitingDelivery: DecisionListEntry[];
  finished: DecisionListEntry[];
}

/** A pending request older than this is marked stale, as the server marks it (FR-DEC-001 AC-7). */
const DECISION_LIST_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** A decided request whose result has not been typed yet: waiting, or failed and waiting for the user. */
const DELIVERY_PENDING_STATES: readonly string[] = ['waiting', 'failed'];

/** A decided request whose delivery waits or failed. */
const isDeliveryOpen = (row: DecisionListSource): boolean => row.status === 'decided' && DELIVERY_PENDING_STATES.includes(row.deliveryState ?? '');

const timeOf = (iso: string | null | undefined): number => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? 0 : ms;
};

// @req FR-DEC-008 AC-2 AC-3 AC-4 AC-5
function entryOf(row: DecisionListSource, nowMs: number): DecisionListEntry {
  const pending = row.status === 'pending';
  const waitMs = Math.max(0, nowMs - timeOf(row.createdAt));
  return {
    id: row.id,
    title: row.title,
    itemCount: row.itemCount ?? 0,
    draftAnswered: row.draftAnswered ?? 0,
    agentKind: row.agentKind ?? null,
    sessionName: row.requesterAlias ?? '',
    workspaceName: row.workspaceName ?? null,
    waitMs,
    noSession: row.requesterAlive === false,
    stale: pending && (row.stale === true || waitMs > DECISION_LIST_STALE_AFTER_MS),
    actions: pending ? ['open', 'dismiss'] : ['open'],
    // @req FR-DEC-022 AC-9
    applied: row.status === 'decided'
      ? { applied: typeof row.appliedAt === 'string', at: row.appliedAt ?? null, note: row.appliedNote ?? null }
      : null,
  };
}

// @req FR-DEC-008 AC-1 AC-2 AC-3 AC-4 AC-5
/**
 * Needs a decision by longest wait, then decided requests whose delivery waits (or failed) by longest wait
 * since decided, then the rest latest first. A workspaceId keeps only that workspace's requests.
 */
export function decisionListView(rows: readonly DecisionListSource[], { nowMs, workspaceId }: { nowMs: number; workspaceId: string | null }): DecisionListView {
  const shown = workspaceId === null ? rows : rows.filter((row) => row.workspaceId === workspaceId);
  const since = (row: DecisionListSource) => timeOf(row.decidedAt ?? row.createdAt);
  const needs = shown.filter((row) => row.status === 'pending');
  const waiting = shown.filter(isDeliveryOpen);
  const finished = shown.filter((row) => !needs.includes(row) && !waiting.includes(row));
  return {
    needsDecision: [...needs].sort((a, b) => timeOf(a.createdAt) - timeOf(b.createdAt)).map((row) => entryOf(row, nowMs)),
    waitingDelivery: [...waiting].sort((a, b) => since(a) - since(b)).map((row) => entryOf(row, nowMs)),
    finished: [...finished].sort((a, b) => since(b) - since(a)).map((row) => entryOf(row, nowMs)),
  };
}

// @req FR-DEC-008 AC-2
/** How long a request has waited, in the given language: minutes, then hours, then days. */
export function decisionWaitText(waitMs: number, lang: string): string {
  const minutes = Math.floor(Math.max(0, waitMs) / 60_000);
  const format = new Intl.RelativeTimeFormat(lang, { numeric: 'auto', style: 'short' });
  if (minutes < 60) return format.format(-minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return format.format(-hours, 'hour');
  return format.format(-Math.floor(hours / 24), 'day');
}

// @req FR-DEC-022 AC-9
/** When a decision was marked applied, as a date and time in the given language. */
export function decisionAppliedTimeText(iso: string, lang: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(ms);
}

export interface DecisionHeaderState {
  /** Pending requests, or a delivery that waits or failed. */
  visible: boolean;
  pending: number;
  unread: boolean;
}

// @req FR-DEC-009 AC-1
export function decisionHeaderState(rows: readonly DecisionListSource[]): DecisionHeaderState {
  const pending = rows.filter((row) => row.status === 'pending').length;
  const deliveryOpen = rows.some(isDeliveryOpen);
  return { visible: pending > 0 || deliveryOpen, pending, unread: rows.some((row) => (row.unreadAnswers ?? 0) > 0) };
}

// @req FR-DEC-009 AC-5
/** The session keys of the requesters of pending requests, matched against tab.sessionKey. */
export function pendingDecisionSessionKeys(rows: readonly DecisionListSource[]): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.status === 'pending' && typeof row.requesterSessionKey === 'string' && row.requesterSessionKey !== '') keys.add(row.requesterSessionKey);
  }
  return keys;
}

const TITLE_COUNT_PREFIX = /^\(\d+\) /;

// @req FR-DEC-009 AC-6
/** The browser tab title with (n) in front while n requests are pending. */
export function decisionTabTitle(title: string, pending: number): string {
  const base = title.replace(TITLE_COUNT_PREFIX, '');
  return pending > 0 ? `(${pending}) ${base}` : base;
}

// @req FR-DEC-008 AC-1 AC-7
/** The feed client useDecisions reads: the given client, listing requests in every state. */
export function decisionFeedClient(base: DecisionClient, list: DecisionListClient): DecisionClient {
  return { ...base, list: () => list.listAll() };
}

// @req FR-DEC-008 AC-6 AC-8
/** Opens the list, or the one pending request directly when exactly one is pending; a list already open comes to the front. */
export function openDecisionList(rows: readonly DecisionListRow[]): void {
  if (isDecisionListOpen()) {
    raiseDecisionList();
    return;
  }
  const pending = rows.filter((row) => row.status === 'pending');
  if (pending.length === 1) {
    openDecisionInsteadOfList(pending[0].id);
    return;
  }
  showDecisionList();
}

// @req FR-DEC-008 AC-5 AC-6
/** All requests of a request opened instead of the list: it makes way for the list, opened as a list whatever is pending. */
export function showAllDecisions(fromId: string): void {
  closeDecision(fromId);
  showDecisionList();
}
