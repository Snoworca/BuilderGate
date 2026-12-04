// FR-DEC-008: the list of decision requests, without React. The rows come from the decisions:changed feed
// (useDecisions); this module groups and orders them, says what each row shows, and opens the list.
import type { DecisionCallResult, DecisionClient, DecisionListRow } from './decisionModel.ts';
import { closeDecision, openDecision } from './decisionWindowStore.ts';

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
}

/** The list window's own calls; services/api.ts provides the real one. */
export interface DecisionListClient {
  /** Requests in every state; null when the server has no decision store. */
  listAll(): Promise<DecisionListRow[] | null>;
  /** Close without deciding. */
  dismiss(id: string): Promise<DecisionCallResult>;
}

export type DecisionRowAction = 'open' | 'dismiss';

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
}

export interface DecisionListView {
  needsDecision: DecisionListEntry[];
  waitingDelivery: DecisionListEntry[];
  finished: DecisionListEntry[];
}

/** A pending request older than this is marked stale, as the server marks it (FR-DEC-001 AC-7). */
export const DECISION_LIST_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** A decided request whose result has not been typed yet: waiting, or failed and waiting for the user. */
const DELIVERY_PENDING_STATES: readonly string[] = ['waiting', 'failed'];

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
  const waiting = shown.filter((row) => row.status === 'decided' && DELIVERY_PENDING_STATES.includes(row.deliveryState ?? ''));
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

export interface DecisionHeaderState {
  /** Pending requests, or a delivery that waits or failed. */
  visible: boolean;
  pending: number;
  unread: boolean;
}

// @req FR-DEC-009 AC-1
export function decisionHeaderState(rows: readonly DecisionListSource[]): DecisionHeaderState {
  const pending = rows.filter((row) => row.status === 'pending').length;
  const deliveryOpen = rows.some((row) => row.status === 'decided' && DELIVERY_PENDING_STATES.includes(row.deliveryState ?? ''));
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

let listOpen = false;
/** The request openDecisionList last opened instead of the list (FR-DEC-008 AC-6), until the list opens. */
let openedInsteadOfList: string | null = null;
const listeners = new Set<() => void>();

function publish(): void {
  for (const listener of [...listeners]) listener();
}

export function subscribeDecisionList(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isDecisionListOpen(): boolean {
  return listOpen;
}

// @req FR-DEC-008 AC-6
/** Opens the list, or the one pending request directly when exactly one is pending. */
export function openDecisionList(rows: readonly DecisionListRow[]): void {
  const pending = rows.filter((row) => row.status === 'pending');
  if (pending.length === 1) {
    openedInsteadOfList = pending[0].id;
    openDecision(pending[0].id);
    return;
  }
  showList();
}

function showList(): void {
  openedInsteadOfList = null;
  if (listOpen) return;
  listOpen = true;
  publish();
}

// @req FR-DEC-008 AC-6
export function isOpenedInsteadOfList(id: string): boolean {
  return openedInsteadOfList === id;
}

// @req FR-DEC-008 AC-5 AC-6
/** All requests of a request opened instead of the list: it makes way for the list, opened as a list whatever is pending. */
export function showAllDecisions(fromId: string): void {
  closeDecision(fromId);
  showList();
}

// @req FR-DEC-008 AC-1
export function closeDecisionList(): void {
  if (!listOpen) return;
  listOpen = false;
  publish();
}
