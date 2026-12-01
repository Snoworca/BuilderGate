// The windows that are out in a separate browser window right now (FR-UIDS-028).
//
// A window that supports pop-out draws everything into one container of its own, created once.
// Popping out opens the app's static pop-out page (public/popout.html) in a separate window and,
// once that page is there, moves the container into it; docking moves it back. React keeps the
// same nodes, the same listeners on the container and the same component state: nothing
// remounts. The page loads no script -- no second copy of the app, so no second WebSocket and no
// second login (AC-9) -- and lives only as long as the main tab: hiding the main tab closes every
// separate window (AC-5). Nothing here is stored, so a reopened tab starts with every window in
// the page (AC-6).

import { useSyncExternalStore } from 'react';
import type { DialogRect } from '../dialog/types';
import type { OwnerDocument } from './ownerDocument.ts';
import { acceptForeignNodes, isPopoutPageReady, moveKeepingScroll, preparePopupDocument } from './popoutDocument.ts';
import { popoutWindowName, popupFeatures } from './popoutModel.ts';

export interface PoppedWindow {
  readonly id: string;
  /** The separate browser window. */
  readonly window: Window & typeof globalThis;
  /** Where the window's DOM is while it is out. */
  readonly owner: OwnerDocument;
}

interface Entry {
  readonly id: string;
  readonly window: Window & typeof globalThis;
  /** The window's own container. */
  readonly element: HTMLElement;
  /** The page the container came from and goes back to. */
  readonly home: Document;
  readonly title: string;
  /** Set once the container has moved into the separate window; null while its page loads. */
  popped: PoppedWindow | null;
  readonly cleanups: Array<() => void>;
}

export interface PopOutRequest {
  id: string;
  /** The window's own container, holding everything it draws. */
  element: HTMLElement;
  /** The in-page box, whose size the separate window takes. */
  rect: DialogRect;
  /** The separate window's title, in the UI language. */
  title: string;
}

export type PopOutResult = 'opened' | 'blocked';

/** The static page a separate window loads; served from the web root, beside index.html. */
const POPOUT_PAGE_PATH = '/popout.html';
/**
 * Backs up the load and pagehide events of the separate window: a browser may skip the pagehide
 * of a window it closes.
 */
const CLOSED_POLL_MS = 500;
const PAGE_TOKEN = Math.random().toString(36).slice(2, 10);

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const watchedHomes = new WeakSet<Window>();
let snapshot: ReadonlyMap<string, PoppedWindow> = new Map();
let sequence = 0;

function publish(): void {
  const next = new Map<string, PoppedWindow>();
  for (const [id, entry] of entries) {
    if (entry.popped !== null) next.set(id, entry.popped);
  }
  snapshot = next;
  for (const listener of [...listeners]) listener();
}

/**
 * Opens a separate browser window on the pop-out page; `element` moves into it once that page is
 * there.
 *
 * Call it while a click is being handled: that is what a pop-up blocker lets through. Answers
 * `blocked` when the browser refused the window, and then nothing has moved.
 * @req FR-UIDS-028 AC-2 AC-3 AC-9
 */
export function popOutWindow({ id, element, rect, title }: PopOutRequest): PopOutResult {
  const current = entries.get(id);
  if (current !== undefined) {
    current.window.focus();
    return 'opened';
  }
  const home = element.ownerDocument;
  const homeWindow = home.defaultView;
  if (homeWindow === null) return 'blocked';

  let opened: Window | null;
  try {
    const page = new URL(POPOUT_PAGE_PATH, home.baseURI).href;
    opened = homeWindow.open(page, popoutWindowName(id, PAGE_TOKEN, ++sequence), popupFeatures(rect, homeWindow));
  } catch {
    opened = null;
  }
  // A pop-up blocker answers null; some answer a window that is already closed.
  if (opened === null || opened.closed) return 'blocked';

  const popup = opened as Window & typeof globalThis;
  const entry: Entry = { id, window: popup, element, home, title, popped: null, cleanups: [] };
  entries.set(id, entry);

  // @req FR-UIDS-028 AC-2 AC-7: the new window holds an empty page with no doctype first. The
  // container moves once the pop-out page has replaced it: on its load, which the window object
  // -- the same one before and after that first navigation -- delivers, and the poll backs up.
  const onLoad = () => moveOut(entry);
  popup.addEventListener('load', onLoad);
  // @req FR-UIDS-028 AC-4: a separate window closed by the OS, before or after its page arrived,
  // brings the window back.
  const poll = setInterval(() => {
    if (popup.closed) dockWindow(id);
    else moveOut(entry);
  }, CLOSED_POLL_MS);
  entry.cleanups.push(() => {
    clearInterval(poll);
    popup.removeEventListener('load', onLoad);
  });
  watchHome(homeWindow);
  moveOut(entry);
  popup.focus();
  return 'opened';
}

function moveOut(entry: Entry): void {
  if (entry.popped !== null || entries.get(entry.id) !== entry) return;
  const popup = entry.window;
  const popupDocument = popup.document;
  if (!isPopoutPageReady(popupDocument)) return;

  entry.cleanups.push(preparePopupDocument(popupDocument, entry.home, entry.title));
  // @req FR-MSG-022 AC-13: windows drawn on one side stay draggable on the other.
  acceptForeignNodes(popup);
  if (entry.home.defaultView !== null) acceptForeignNodes(entry.home.defaultView);
  moveKeepingScroll(entry.element, popupDocument.body);
  // @req FR-UIDS-028 AC-4: closing, reloading or navigating the separate window brings the window
  // back and closes the separate window, so nothing is ever drawn in a page that reloaded.
  const onPageHide = () => dockWindow(entry.id);
  popup.addEventListener('pagehide', onPageHide);
  entry.cleanups.push(() => popup.removeEventListener('pagehide', onPageHide));
  entry.popped = { id: entry.id, window: popup, owner: { document: popupDocument, window: popup } };
  publish();
}

function release(id: string, returnHome: boolean): void {
  const entry = entries.get(id);
  if (entry === undefined) return;
  entries.delete(id);
  for (const cleanup of entry.cleanups) cleanup();
  // A window whose separate window never got its page did not leave the page.
  if (returnHome && entry.popped !== null) moveKeepingScroll(entry.element, entry.home.body);
  if (!entry.window.closed) entry.window.close();
  publish();
}

/**
 * Moves the window back into the page and closes its separate window. The window keeps its
 * in-page rect while it is out, so it comes back where it was, at the size it had.
 * @req FR-UIDS-028 AC-4 AC-10
 */
export function dockWindow(id: string): void {
  release(id, true);
}

/**
 * Closes the separate window of a window that is going away. Its container is not put back into
 * the page; the window removes it.
 * @req FR-UIDS-028 AC-4
 */
export function discardPopout(id: string): void {
  release(id, false);
}

/**
 * Brings the separate window of `id` forward. Answers false when that window is in the page.
 * @req FR-MSG-022 AC-3
 */
export function focusPoppedWindow(id: string): boolean {
  const entry = entries.get(id);
  if (entry === undefined || entry.window.closed) return false;
  entry.window.focus();
  return true;
}

/**
 * The document of the separate window that has the focus, or null when none has: where something
 * the user just asked for in such a window -- a download -- is started.
 * @req FR-FEX-034 AC-6
 */
export function focusedPopoutDocument(): Document | null {
  for (const entry of entries.values()) {
    if (entry.popped !== null && !entry.window.closed && entry.popped.owner.document.hasFocus()) return entry.popped.owner.document;
  }
  return null;
}

/** @req FR-UIDS-028 AC-5 */
export function closeAllPopouts(): void {
  for (const id of [...entries.keys()]) dockWindow(id);
}

// A reload, a close, a navigation and a move into the back/forward cache all hide the page first.
// The windows are docked rather than only closed, so a page restored from that cache shows them
// in the page (AC-6).
function watchHome(homeWindow: Window): void {
  if (watchedHomes.has(homeWindow)) return;
  watchedHomes.add(homeWindow);
  homeWindow.addEventListener('pagehide', closeAllPopouts);
}

export function subscribePopouts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPoppedWindow(id: string): PoppedWindow | null {
  return snapshot.get(id) ?? null;
}

/** The separate window `id` is in, or null while it is in the page. */
export function usePoppedWindow(id: string | undefined): PoppedWindow | null {
  return useSyncExternalStore(subscribePopouts, () => (id === undefined ? null : getPoppedWindow(id)));
}