// FR-DEC-003: which decision requests are open in a window, and a reread token per request that
// makes an open window reread its request. FR-DEC-008: whether the list is open, and which request stands in
// for it. Immutable snapshots read through useSyncExternalStore.
import { useSyncExternalStore } from 'react';
import { raiseDialogById } from '../dialog/dialogStack.ts';
import { focusPoppedWindow } from '../popout/popoutStore.ts';

let openIds: readonly string[] = [];
/** FR-DEC-020 AC-1: the request the decision window shows; the others are its hidden tabs. */
let activeId: string | null = null;
/** FR-DEC-020 AC-2: tabs added by an arrival that the user has not selected yet. */
let unseen: ReadonlySet<string> = new Set();
/** FR-DEC-008 AC-6: the request opened instead of the list, until its window closes or the list opens. */
let insteadOfList: string | null = null;
let listOpen = false;
/** FR-DEC-019 AC-7: the list stands in front of the decision screens, which a phone draws in document order. */
let listInFront = false;
/** FR-DEC-010 AC-1: the request the decision address shows as a full page; it is not opened again in a window. */
let pageId: string | null = null;
/** FR-DEC-020 AC-3: a request the user asked to see, whose panel takes the focus once it shows; numbered per ask. */
export interface DecisionFocusRequest {
  id: string;
  n: number;
}
let focusRequest: DecisionFocusRequest | null = null;
let focusRequests = 0;
/** FR-DEC-020 AC-4: closes the decision window through its close button; false when no window is drawn. */
let windowCloser: (() => boolean) | null = null;
let changes: ReadonlyMap<string, number> = new Map();
/** Socket connects, each of which makes every open window reread its request. */
let connects = 0;
/** @req FR-MSG-039 AC-9: result text a request's window opens its import panel with, numbered so the same text twice is two fills. */
export interface PendingDecisionImport {
  text: string;
  n: number;
}
let pendingImports: ReadonlyMap<string, PendingDecisionImport> = new Map();
let importCount = 0;
const listeners = new Set<() => void>();

function publish(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export { subscribe as subscribeDecisionList };

/** FR-DEC-010 AC-1: the request shown as the page opens no window; an open list closes so the page is in front. */
function closeListForPageRequest(id: string): boolean {
  if (id !== pageId) return false;
  closeDecisionList();
  return true;
}

/** FR-DEC-020 AC-1: the one window the desktop draws every open request in, as its tabs. */
export const DECISION_WINDOW_DIALOG_ID = 'decision-window';

/**
 * Brings the window of a request forward: the tabbed window on a desktop, and its separate browser window while it is
 * out; the request's own view elsewhere.
 * @req FR-DEC-020 AC-3
 */
function raiseDecision(id: string): void {
  if (!raiseDialogById(DECISION_WINDOW_DIALOG_ID, 'modeless')) raiseDialogById(decisionWindowDialogId(id), 'modeless');
  focusPoppedWindow(DECISION_WINDOW_DIALOG_ID);
}

/** Shows the request's tab; it is read now. */
function select(id: string): void {
  activeId = id;
  if (unseen.has(id)) {
    const next = new Set(unseen);
    next.delete(id);
    unseen = next;
  }
}

// @req FR-DEC-003 AC-1
// @req FR-DEC-010 AC-1
// @req FR-DEC-020 AC-3
/**
 * Opens the request and shows it: its tab is added when it has none and selected, and the window comes to the front.
 * The request shown as the page opens no window: an open list closes so the page is in front.
 */
// @req FR-DEC-019 AC-10
export function openDecision(id: string): void {
  if (closeListForPageRequest(id)) return;
  const open = openIds.includes(id);
  if (!open || listInFront || activeId !== id) {
    listInFront = false;
    if (!open) openIds = [...openIds, id];
    select(id);
  }
  askFocus(id);
  publish();
  // A new tab of a window that is already open comes forward with it; a window not drawn yet opens on top.
  raiseDecision(id);
}

// @req FR-DEC-020 AC-2
/**
 * An arriving request: its tab goes last, unread, and the shown tab stays shown; the first tab of a closed window is
 * the shown one. Nothing comes to the front.
 */
export function addDecisionTab(id: string): void {
  if (id === pageId || openIds.includes(id)) return;
  openIds = [...openIds, id];
  if (activeId === null) activeId = id;
  else unseen = new Set(unseen).add(id);
  publish();
}

// @req FR-DEC-020 AC-3
/** The user selected the tab of an open request. */
export function activateDecisionTab(id: string): void {
  if (!openIds.includes(id) || activeId === id) return;
  select(id);
  publish();
}

// @req FR-DEC-003 AC-1
// @req FR-DEC-020 AC-4
/** Closes the request's tab; when it was shown, the tab on its right is shown, else the one on its left. */
export function closeDecision(id: string): void {
  const index = openIds.indexOf(id);
  if (index < 0) return;
  // @req FR-DEC-020 AC-4: the last tab closes the window as its close button does, so its place is saved.
  // @req FR-DEC-009 AC-8: a request closed before its panel took the focus leaves no request behind.
  if (focusRequest?.id === id) focusRequest = null;
  if (openIds.length === 1 && windowCloser?.() === true && !openIds.includes(id)) return;
  openIds = openIds.filter((open) => open !== id);
  if (insteadOfList === id) insteadOfList = null;
  if (unseen.has(id)) {
    const next = new Set(unseen);
    next.delete(id);
    unseen = next;
  }
  if (activeId === id) {
    const neighbour = openIds[index] ?? openIds[index - 1] ?? null;
    activeId = null;
    if (neighbour !== null) select(neighbour);
  }
  publish();
}

// @req FR-DEC-020 AC-4
/** The close button of the decision window: every tab closes. */
export function closeAllDecisions(): void {
  if (openIds.length === 0 && activeId === null) return;
  openIds = [];
  activeId = null;
  unseen = new Set();
  insteadOfList = null;
  focusRequest = null;
  publish();
}

function askFocus(id: string): void {
  focusRequests += 1;
  focusRequest = { id, n: focusRequests };
}

// @req FR-DEC-020 AC-3
/** The user asked to see the request with the pointer or from elsewhere: its panel takes the focus once it shows. */
export function requestDecisionFocus(id: string): void {
  askFocus(id);
  publish();
}

export function decisionFocusRequest(): DecisionFocusRequest | null {
  return focusRequest;
}

// @req FR-DEC-020 AC-3
export function useDecisionFocusRequest(): DecisionFocusRequest | null {
  return useSyncExternalStore(subscribe, decisionFocusRequest);
}

/** The panel took the focus it was asked to; a later ask is kept. */
export function takeDecisionFocusRequest(n: number): void {
  if (focusRequest?.n === n) focusRequest = null;
}

// @req FR-DEC-020 AC-4
/** The decision window gives the way to close it as its close button does; the returned function takes it back. */
export function setDecisionWindowCloser(closer: () => boolean): () => void {
  windowCloser = closer;
  return () => {
    if (windowCloser === closer) windowCloser = null;
  };
}

export function activeDecisionId(): string | null {
  return activeId;
}

// @req FR-DEC-020 AC-1
export function useActiveDecision(): string | null {
  return useSyncExternalStore(subscribe, activeDecisionId);
}

export function unseenDecisionIds(): ReadonlySet<string> {
  return unseen;
}

// @req FR-DEC-020 AC-2
export function useUnseenDecisions(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, unseenDecisionIds);
}

// @req FR-DEC-003 AC-1
// @req FR-DEC-010 AC-1
/**
 * The request shown as the full page, or null once the page closes. Its window, if one is open, makes way, so two
 * views never keep a draft of the same request.
 */
export function showDecisionPage(id: string | null): void {
  pageId = id;
  if (id !== null) closeDecision(id);
}

/** The id of the modeless window a request is drawn in. */
export function decisionWindowDialogId(id: string): string {
  return `decision-window-${id}`;
}

// @req FR-DEC-008 AC-6
// @req FR-DEC-010 AC-1
/**
 * Opens the request in place of the list, or brings its open window to the front; that window then leads to the list.
 * The request shown as the page opens no window: the list closes so the page is in front.
 */
export function openDecisionInsteadOfList(id: string): void {
  if (closeListForPageRequest(id)) return;
  insteadOfList = id;
  listInFront = false;
  if (!openIds.includes(id)) openIds = [...openIds, id];
  select(id);
  askFocus(id);
  publish();
  raiseDecision(id);
}

// @req FR-DEC-008 AC-1 AC-6
/** Opens the list; no request stands in for it any more. */
export function showDecisionList(): void {
  if (listOpen && insteadOfList === null) return;
  listOpen = true;
  insteadOfList = null;
  publish();
}

// @req FR-DEC-008 AC-8
/** Brings the open list in front of the decision windows, its separate browser window too, and over a phone's decision screens. */
export function raiseDecisionList(): void {
  if (!listOpen) return;
  if (!listInFront) {
    listInFront = true;
    publish();
  }
  raiseDialogById(DECISION_LIST_DIALOG_ID, 'modeless');
  focusPoppedWindow(DECISION_LIST_DIALOG_ID);
}

// @req FR-DEC-008 AC-1
export function closeDecisionList(): void {
  if (!listOpen) return;
  listOpen = false;
  listInFront = false;
  publish();
}

/** The id of the modeless window the list is drawn in. */
export const DECISION_LIST_DIALOG_ID = 'decision-list';

// @req FR-DEC-019 AC-7
/** A request to show the list on its Send all confirm screen, numbered so the same request twice opens it twice. */
export interface DecisionBatchRequest {
  firstId: string | null;
  n: number;
}
let batchRequest: DecisionBatchRequest | null = null;
let batchRequests = 0;

// @req FR-DEC-019 AC-7
/** Opens the list on its Send all confirm screen, the session of firstId first, in front of the decision windows. */
export function openDecisionBatch(firstId: string | null): void {
  batchRequests += 1;
  batchRequest = { firstId, n: batchRequests };
  listOpen = true;
  listInFront = true;
  insteadOfList = null;
  publish();
  raiseDialogById(DECISION_LIST_DIALOG_ID, 'modeless');
}

export function isDecisionListInFront(): boolean {
  return listInFront;
}

// @req FR-DEC-019 AC-7
/** Whether the list stands in front of the decision screens of a phone, until a decision opens over it again. */
export function useDecisionListInFront(): boolean {
  return useSyncExternalStore(subscribe, isDecisionListInFront);
}

export function decisionBatchRequest(): DecisionBatchRequest | null {
  return batchRequest;
}

// @req FR-DEC-019 AC-7
export function useDecisionBatchRequest(): DecisionBatchRequest | null {
  return useSyncExternalStore(subscribe, decisionBatchRequest);
}

/** The list took the request; a newer one stays. */
export function takeDecisionBatchRequest(n: number): void {
  if (batchRequest?.n !== n) return;
  batchRequest = null;
  publish();
}

export function isDecisionListOpen(): boolean {
  return listOpen;
}

// @req FR-DEC-008 AC-6
export function isOpenedInsteadOfList(id: string): boolean {
  return insteadOfList === id;
}

// @req FR-DEC-008 AC-6
export function useOpenedInsteadOfList(id: string): boolean {
  return useSyncExternalStore(subscribe, () => insteadOfList === id);
}

export function openDecisionIds(): readonly string[] {
  return openIds;
}

// @req FR-DEC-003 AC-1
export function useOpenDecisions(): readonly string[] {
  return useSyncExternalStore(subscribe, openDecisionIds);
}

// @req FR-DEC-003 AC-12
/** The server says the request changed: a window showing it rereads it. */
export function noteDecisionChanged(id: string): void {
  const next = new Map(changes);
  next.set(id, (changes.get(id) ?? 0) + 1);
  changes = next;
  publish();
}

// @req FR-DEC-003 AC-10 AC-12
/** The socket connected (again): a broadcast may have been missed, so every open window rereads its request. */
export function rereadOpenDecisions(): void {
  connects += 1;
  publish();
}

// @req FR-DEC-003 AC-10 AC-12
/** A token that moves when the server announces a change of the request or the socket connects; a window rereads then. */
export function useDecisionRereadToken(id: string): number {
  return useSyncExternalStore(subscribe, () => (changes.get(id) ?? 0) + connects);
}

// @req FR-MSG-039 AC-9
/**
 * Opens the request's window with its import panel filled with this text (a result file from a room), or brings its open
 * window to the front. The request shown as the page opens no window; its page hears of the text all the same.
 */
export function openDecisionWithImport(id: string, text: string): void {
  importCount += 1;
  pendingImports = new Map(pendingImports).set(id, { text, n: importCount });
  publish();
  openDecision(id);
}

// @req FR-MSG-039 AC-9
export function pendingDecisionImport(id: string): PendingDecisionImport | null {
  return pendingImports.get(id) ?? null;
}

// @req FR-MSG-039 AC-9
export function usePendingDecisionImport(id: string): PendingDecisionImport | null {
  return useSyncExternalStore(subscribe, () => pendingDecisionImport(id));
}

// @req FR-MSG-039 AC-9
/** The window took the text; a newer text for the same request stays. */
export function takeDecisionImport(id: string, n: number): void {
  if (pendingImports.get(id)?.n !== n) return;
  const next = new Map(pendingImports);
  next.delete(id);
  pendingImports = next;
  publish();
}
