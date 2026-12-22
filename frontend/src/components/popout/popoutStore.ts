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
  /** The window's own container. */
  readonly element: HTMLElement;
  /** The page the container came from and goes back to. */
  readonly home: Document;
  /** The separate window's opening, load wait and close detection. */
  readonly page: PopoutPage;
  /** The separate window that opened this one for a request, or null when the page did. */
  readonly openedBy: Window | null;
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
  /**
   * The browser window whose click asks for this: a separate window the user is working in. A
   * pop-up blocker lets a window through only for the window that was clicked, so that one opens
   * it. The page itself when left out.
   * @req FR-MDE-036 AC-6
   */
  opener?: Window;
  /**
   * The separate window closed, reloaded or navigated by itself -- the user closed it -- and the
   * window is back in the page. Not called when the app puts the window back or the page hides,
   * nor when the main tab starts to leave within USER_CLOSE_GRACE_MS of that close: a browser that
   * quits may close the separate window first. Called that long after the close, and not when the
   * window has been taken out again by then.
   * @req FR-DEC-020 AC-5
   */
  onClosed?: () => void;
}

export type PopOutResult = 'opened' | 'blocked';

/** A request for a window to go out, made on its behalf. */
export interface PopOutAsk {
  /** The browser window that was clicked. */
  readonly opener: Window;
  /** When it was asked, in the clock of `Date.now`. */
  readonly at: number;
}

/**
 * How long a request waits for its window, counted from the press that made it. That press lets
 * a pop-up through for about five seconds; after that the browser would refuse the window anyway.
 */
export const POP_OUT_REQUEST_TTL_MS = 4500;

/** The static page a separate window loads; served from the web root, beside index.html. */
const POPOUT_PAGE_PATH = '/popout.html';
/**
 * Backs up the load and pagehide events of the separate window: a browser may skip the pagehide
 * of a window it closes.
 */
const CLOSED_POLL_MS = 500;
/**
 * How long a separate window that closed by itself waits before it counts as closed by the user:
 * a main tab that starts to leave within this time, before or after, closed it with the browser.
 * @req FR-DEC-020 AC-5
 */
export const USER_CLOSE_GRACE_MS = 1000;
const PAGE_TOKEN = Math.random().toString(36).slice(2, 10);

const entries = new Map<string, Entry>();
/** Windows asked to go out by something other than their own button, until they take the request. */
const requests = new Map<string, PopOutAsk>();
const listeners = new Set<() => void>();
const watchedHomes = new WeakSet<Window>();
/** When each main tab last started to leave (beforeunload or pagehide), in the clock of `Date.now`. */
const homeLeavingAt = new WeakMap<Window, number>();
let snapshot: ReadonlyMap<string, PoppedWindow> = new Map();
/** The separate window the user last pressed or typed in; null once they do so in the page. */
let lastActedId: string | null = null;
/** When that press or key was, in the clock of `Date.now`. */
let lastActedAt = 0;
let sequence = 0;

function publish(): void {
  const next = new Map<string, PoppedWindow>();
  for (const [id, entry] of entries) {
    if (entry.popped !== null) next.set(id, entry.popped);
  }
  snapshot = next;
  for (const listener of [...listeners]) listener();
}

/** A separate browser window on the pop-out page, from its opening to its close. */
export interface PopoutPage {
  readonly window: Window & typeof globalThis;
  /** The browsing-context name the window was opened under. */
  readonly name: string;
  /** Looks for the pop-out page now, instead of at the window's next load or the next poll. */
  checkReady(): void;
  /** Stops watching the window and mirroring the page into it. The window stays open. */
  stop(): void;
  /** Stops, then closes the window. */
  close(): void;
}

export interface PopoutPageRequest {
  /** What the window is for; part of its browsing-context name. */
  id: string;
  /** The browser window that opens it: the one that was clicked, which a pop-up blocker lets through. */
  opening: Window;
  /** The document whose address, stylesheets and root attributes the window takes. */
  home: Document;
  /** The window.open features. */
  features: string;
  /** The window's title, in the UI language. */
  title: string;
  /** The pop-out page is there and prepared: content may be put into it. Called once. */
  onReady(owner: OwnerDocument): void;
  /** The window closed, reloaded or navigated by itself. The page has stopped already; called once. */
  onClosed(): void;
}

/** @req FR-UIDS-028 AC-11 */
function readablePopupDocument(popup: Window): Document | null {
  try {
    return popup.document;
  } catch {
    return null;
  }
}

/**
 * Opens a separate browser window on the pop-out page and watches it: the one way such a window
 * is opened, waited for and seen to close. Answers null when the browser refused the window.
 *
 * The new window holds an empty page with no doctype first. `onReady` runs once the pop-out page
 * has replaced it -- on its load, which the window object, the same one before and after that
 * first navigation, delivers, and the poll backs up -- and has been prepared. Nothing is drawn
 * before that, and the page loads no script.
 * @req FR-UIDS-028 AC-2 AC-3 AC-4 AC-7 AC-9
 * @req FR-DEC-015 AC-8 AC-9
 */
export function openPopoutPage({ id, opening, home, features, title, onReady, onClosed }: PopoutPageRequest): PopoutPage | null {
  const name = popoutWindowName(id, PAGE_TOKEN, ++sequence);
  let opened: Window | null;
  try {
    const page = new URL(POPOUT_PAGE_PATH, home.baseURI).href;
    opened = opening.open(page, name, features);
  } catch {
    opened = null;
  }
  // A pop-up blocker answers null; some answer a window that is already closed.
  if (opened === null || opened.closed) return null;

  const popup = opened as Window & typeof globalThis;
  const cleanups: Array<() => void> = [];
  let ready = false;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const cleanup of cleanups) cleanup();
  };
  const closedByItself = () => {
    if (stopped) return;
    stop();
    onClosed();
  };
  const checkReady = () => {
    if (ready || stopped) return;
    const popupDocument = readablePopupDocument(popup);
    if (popupDocument === null || !isPopoutPageReady(popupDocument)) return;
    ready = true;
    cleanups.push(preparePopupDocument(popupDocument, home, title));
    // Closing, reloading or navigating the separate window ends it, so nothing is ever drawn in
    // a page that reloaded.
    popup.addEventListener('pagehide', closedByItself);
    cleanups.push(() => popup.removeEventListener('pagehide', closedByItself));
    onReady({ document: popupDocument, window: popup });
  };
  popup.addEventListener('load', checkReady);
  // A separate window closed by the OS, before or after its page arrived, is seen here.
  const poll = setInterval(() => {
    if (popup.closed) closedByItself();
    else checkReady();
  }, CLOSED_POLL_MS);
  cleanups.push(() => {
    clearInterval(poll);
    popup.removeEventListener('load', checkReady);
  });
  return {
    window: popup,
    name,
    checkReady,
    stop,
    close: () => {
      stop();
      if (!popup.closed) popup.close();
    },
  };
}

/**
 * Opens a separate browser window on the pop-out page; `element` moves into it once that page is
 * there.
 *
 * Call it while a click is being handled: that is what a pop-up blocker lets through. Answers
 * `blocked` when the browser refused the window, and then nothing has moved.
 * @req FR-UIDS-028 AC-2 AC-3 AC-9
 */
export function popOutWindow({ id, element, rect, title, opener, onClosed }: PopOutRequest): PopOutResult {
  const current = entries.get(id);
  if (current !== undefined) {
    current.page.window.focus();
    return 'opened';
  }
  const home = element.ownerDocument;
  const homeWindow = home.defaultView;
  if (homeWindow === null) return 'blocked';

  const opening = opener !== undefined && !opener.closed ? opener : homeWindow;
  const page = openPopoutPage({
    id,
    opening,
    home,
    features: popupFeatures(rect, homeWindow),
    title,
    // @req FR-UIDS-028 AC-2 AC-7: the container moves once the pop-out page is there.
    onReady: (owner) => moveOut(entry, owner),
    // @req FR-UIDS-028 AC-4: a separate window that closed, reloaded or navigated brings the
    // window back.
    onClosed: () => {
      const closedAt = Date.now();
      dockWindow(id);
      if (onClosed === undefined) return;
      // @req FR-DEC-020 AC-5: a browser quit closes the separate window too, before or after the main tab.
      homeWindow.setTimeout(() => {
        const leftAt = homeLeavingAt.get(homeWindow);
        if (homeWindow.closed || (leftAt !== undefined && Math.abs(leftAt - closedAt) <= USER_CLOSE_GRACE_MS)) return;
        // Taken out again meanwhile: that later choice stands.
        if (entries.has(id)) return;
        onClosed();
      }, USER_CLOSE_GRACE_MS);
    },
  });
  if (page === null) return 'blocked';

  const entry: Entry = { id, element, home, page, openedBy: opening === homeWindow ? null : opening, popped: null, cleanups: [] };
  entries.set(id, entry);
  watchHome(homeWindow);
  page.checkReady();
  page.window.focus();
  return 'opened';
}

function moveOut(entry: Entry, owner: OwnerDocument): void {
  if (entry.popped !== null || entries.get(entry.id) !== entry) return;
  const popup = entry.page.window;
  // @req FR-MSG-022 AC-13: windows drawn on one side stay draggable on the other.
  acceptForeignNodes(popup);
  if (entry.home.defaultView !== null) acceptForeignNodes(entry.home.defaultView);
  moveKeepingScroll(entry.element, owner.document.body);
  // @req FR-MDE-036 AC-6: which window the user is acting in is taken from the presses and keys
  // themselves, seen before anything they start runs.
  const markActed = () => {
    lastActedId = entry.id;
    lastActedAt = Date.now();
  };
  popup.addEventListener('pointerdown', markActed, true);
  popup.addEventListener('keydown', markActed, true);
  entry.cleanups.push(() => {
    popup.removeEventListener('pointerdown', markActed, true);
    popup.removeEventListener('keydown', markActed, true);
  });
  entry.popped = { id: entry.id, window: popup, owner };
  publish();
}

function release(id: string, returnHome: boolean): void {
  const entry = entries.get(id);
  if (entry === undefined) return;
  entries.delete(id);
  if (lastActedId === id) lastActedId = null;
  entry.page.stop();
  for (const cleanup of entry.cleanups) cleanup();
  // A window whose separate window never got its page did not leave the page.
  if (returnHome && entry.popped !== null) moveKeepingScroll(entry.element, entry.home.body);
  entry.page.close();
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
 * Brings the window named `id` back into the page when it is out, and answers whether it was.
 * For the control that opens the window: pressed while the window is out, it means the user
 * wants the window here -- a separate window that the browser did not raise cannot be found.
 * @req FR-UIDS-032 AC-1 AC-6
 */
export function returnToPage(id: string): boolean {
  if (!entries.has(id)) return false;
  release(id, true);
  return true;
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
 * Used when a file opens in an editor window that is out; a window's own control brings the
 * window back into the page instead (returnToPage, FR-UIDS-032).
 * @req FR-MDE-036 AC-8
 */
export function focusPoppedWindow(id: string): boolean {
  const entry = entries.get(id);
  if (entry === undefined || entry.page.window.closed) return false;
  entry.page.window.focus();
  // @req FR-MDE-036 AC-8: a browser raises a window only for the window that opened it. One
  // opened by another separate window is named again from there: an open with no address on the
  // name of a window that exists navigates nothing and hands that window back.
  if (entry.openedBy !== null && !entry.openedBy.closed) {
    try {
      entry.openedBy.open('', entry.page.name);
    } catch {
      // The opener is on its way out; the window stays where it is.
    }
  }
  return true;
}

/**
 * The document of the separate window that has the focus, or null when none has: where something
 * the user just asked for in such a window -- a download -- is started.
 * @req FR-FEX-034 AC-6
 */
export function focusedPopoutDocument(): Document | null {
  for (const entry of entries.values()) {
    if (entry.popped !== null && !entry.page.window.closed && entry.popped.owner.document.hasFocus()) return entry.popped.owner.document;
  }
  return null;
}

/**
 * The separate window the user last pressed or typed in, or null when that was the page: where
 * something they just asked for was asked. Read while the press or key is being handled.
 * @req FR-MDE-036 AC-6
 */
export function actedInPoppedWindow(): PoppedWindow | null {
  if (lastActedId === null) return null;
  const entry = entries.get(lastActedId);
  return entry === undefined || entry.page.window.closed ? null : entry.popped;
}

/**
 * Asks the window named `id` to go out, on behalf of a click in `opener`. A window that is out
 * already is brought forward instead. The window takes the request when it is drawn, so one that
 * does not exist yet goes out as soon as it does.
 * @req FR-MDE-036 AC-6
 */
export function requestPopOut(id: string, opener: Window, now?: number): void {
  if (focusPoppedWindow(id)) return;
  // Counted from the press in that window, which a slow file read may have left well behind.
  const pressedThere = lastActedId !== null && entries.get(lastActedId)?.page.window === opener;
  requests.set(id, { opener, at: now ?? (pressedThere ? lastActedAt : Date.now()) });
  publishRequests();
}

/** Takes the request for `id`, or null when there is none or it waited too long. @req FR-MDE-036 AC-6 */
export function takePopOutRequest(id: string, now: number = Date.now()): PopOutAsk | null {
  const ask = requests.get(id);
  if (ask === undefined) return null;
  requests.delete(id);
  publishRequests();
  return now - ask.at > POP_OUT_REQUEST_TTL_MS || ask.opener.closed ? null : ask;
}

function publishRequests(): void {
  for (const listener of [...listeners]) listener();
}

/** The request waiting for `id`, or null. */
export function usePopOutRequest(id: string | undefined): PopOutAsk | null {
  return useSyncExternalStore(subscribePopouts, () => (id === undefined ? null : requests.get(id) ?? null));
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
  const markLeaving = () => { homeLeavingAt.set(homeWindow, Date.now()); };
  homeWindow.addEventListener('beforeunload', markLeaving);
  homeWindow.addEventListener('pagehide', markLeaving);
  homeWindow.addEventListener('pagehide', closeAllPopouts);
  const markPage = () => { lastActedId = null; };
  homeWindow.addEventListener('pointerdown', markPage, true);
  homeWindow.addEventListener('keydown', markPage, true);
}

export function subscribePopouts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Every separate window that is open and holds a window. */
export function poppedWindows(): Window[] {
  return [...snapshot.values()].map((popped) => popped.window);
}

export function getPoppedWindow(id: string): PoppedWindow | null {
  return snapshot.get(id) ?? null;
}

/** The separate window `id` is in, or null while it is in the page. */
export function usePoppedWindow(id: string | undefined): PoppedWindow | null {
  return useSyncExternalStore(subscribePopouts, () => (id === undefined ? null : getPoppedWindow(id)));
}