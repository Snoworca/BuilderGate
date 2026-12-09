// FR-DEC-009 AC-7 AC-8: what the screen does when a decision request arrives. A request arrives when a list read
// of the feed shows a pending request the screen has not seen; the requests there at the first read are only learned.
import { useEffect, useRef } from 'react';
import { decisionTabTitle, type DecisionListSource } from './decisionListModel.ts';

export interface DecisionNoticeContent {
  id: string;
  session: string;
  title: string;
}

export interface DecisionArrivalContext {
  /** The session keys of the terminals the active workspace shows. */
  renderedSessionKeys: readonly string[];
  tabVisible: boolean;
  decisionWindowOpen: boolean;
  mobile: boolean;
  /** FR-DEC-020 AC-2: the decision window holds open requests as its tabs, so an arrival becomes one more tab. */
  tabsOpen?: boolean;
  /** FR-DEC-021 AC-6: the list is docked, so an arrival waits in it and opens no window. */
  docked?: boolean;
}

export interface DecisionArrivalPlan {
  notice: DecisionNoticeContent | null;
  /** The requests to add as tabs of the decision window without taking the focus; the first opens a closed window. */
  open: string[];
}

// @req FR-DEC-009 AC-7
/**
 * The pending requests not seen before. A null seen set is the first read, which only learns what is there, except
 * the requests a broadcast named before that read came (namedBeforeFirstRead): they arrived while it was on its way.
 */
export function decisionArrivals(
  seen: ReadonlySet<string> | null,
  rows: readonly DecisionListSource[],
  namedBeforeFirstRead: readonly string[] = [],
): { seen: ReadonlySet<string>; arrived: DecisionListSource[] } {
  const pending = rows.filter((row) => row.status === 'pending');
  const next = new Set(seen ?? []);
  const arrived: DecisionListSource[] = [];
  for (const row of pending) {
    if (next.has(row.id)) continue;
    next.add(row.id);
    if (seen !== null || namedBeforeFirstRead.includes(row.id)) arrived.push(row);
  }
  return { seen: next, arrived };
}

// @req FR-DEC-009 AC-8
/** Tab mode shows the active tab; grid mode shows every tab of the workspace as a cell. */
export function renderedSessionKeys(input: {
  viewMode: 'tab' | 'grid';
  activeTab: { sessionKey?: string } | null | undefined;
  workspaceTabs: ReadonlyArray<{ sessionKey?: string }>;
}): string[] {
  const shown = input.viewMode === 'grid' ? input.workspaceTabs : input.activeTab ? [input.activeTab] : [];
  return shown.map((tab) => tab.sessionKey).filter((key): key is string => typeof key === 'string' && key !== '');
}

// @req FR-DEC-009 AC-7 AC-8
// @req FR-DEC-020 AC-2
/**
 * One notice for the newest arrival; a window opens only where it disturbs nobody, and then counts as open. While the
 * decision window is open every arrival becomes one more of its tabs, which disturbs nobody either. The request whose
 * tab is added raises no notice: the tab is the announcement, and a notice would lie over it.
 */
export function planDecisionArrivals(arrived: readonly DecisionListSource[], context: DecisionArrivalContext): DecisionArrivalPlan {
  const newest = arrived[arrived.length - 1];
  const open: string[] = [];
  let windowOpen = context.decisionWindowOpen;
  let tabsOpen = context.tabsOpen === true;
  for (const row of arrived) {
    // @req FR-DEC-021 AC-6
    if (context.docked === true) break;
    // A narrow screen opens no window by itself; a decision window already drawn there still takes the arrival.
    if (context.mobile && !tabsOpen) break;
    const shown = typeof row.requesterSessionKey === 'string' && context.renderedSessionKeys.includes(row.requesterSessionKey);
    if (tabsOpen || (shown && context.tabVisible && !windowOpen)) {
      open.push(row.id);
      windowOpen = true;
      tabsOpen = true;
    }
  }
  return {
    notice: newest && !open.includes(newest.id) ? { id: newest.id, session: newest.requesterAlias ?? '', title: newest.title } : null,
    open,
  };
}

// @req FR-DEC-020 AC-2
/** The notice after an arrival: a newer notice replaces the shown one; an arrival that became a tab leaves it standing. */
export function nextDecisionNotice(current: DecisionNoticeContent | null, plan: DecisionArrivalPlan): DecisionNoticeContent | null {
  return plan.notice ?? current;
}

// @req FR-DEC-009 AC-7
/** The notice to draw: none once its request is no longer pending, and none while that request is open in a window or as the page. */
export function decisionNoticeToShow(
  notice: DecisionNoticeContent | null,
  rows: readonly DecisionListSource[],
  openRequestIds: readonly string[],
): DecisionNoticeContent | null {
  if (notice === null || openRequestIds.includes(notice.id)) return null;
  return rows.some((row) => row.id === notice.id && row.status === 'pending') ? notice : null;
}

// @req FR-DEC-009 AC-7 AC-8
/**
 * Calls onArrive with the requests that arrive; the rows of the first render and of the first list read raise nothing,
 * but for the requests a broadcast named before that read came (useDecisions' namedBeforeFirstRead).
 */
export function useDecisionArrivals(
  rows: readonly DecisionListSource[],
  onArrive: (arrived: DecisionListSource[]) => void,
  namedBeforeFirstRead: readonly string[] = [],
): void {
  const initialRows = useRef(rows);
  const seen = useRef<ReadonlySet<string> | null>(null);
  const callback = useRef(onArrive);
  const named = useRef(namedBeforeFirstRead);
  useEffect(() => {
    callback.current = onArrive;
    named.current = namedBeforeFirstRead;
  });
  useEffect(() => {
    if (rows === initialRows.current) return;
    const result = decisionArrivals(seen.current, rows, named.current);
    seen.current = result.seen;
    if (result.arrived.length > 0) callback.current(result.arrived);
  }, [rows]);
}

// @req FR-DEC-009 AC-6
/** Keeps (n) in front of the browser tab title while n requests are pending; leaving the screen takes it away. */
export function useDecisionTabTitle(pending: number): void {
  useEffect(() => {
    document.title = decisionTabTitle(document.title, pending);
    return () => {
      document.title = decisionTabTitle(document.title, 0);
    };
  }, [pending]);
}
