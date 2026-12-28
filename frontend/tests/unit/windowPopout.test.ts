// FR-UIDS-028: a window taken out into a separate browser window and brought back.
// The rules (which button shows, when the window comes back, the size the separate window opens
// at) are values. The store and the style mirroring run against two jsdom documents standing in
// for the main tab and the separate window; each jsdom window is its own realm, as a real
// separate window is.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { mustDockBack, popoutControls, popoutWindowName, popupFeatures } from '../../src/components/popout/popoutModel.ts';
import { isElementNode, isHTMLElementNode, mainOwnerDocument } from '../../src/components/popout/ownerDocument.ts';
import { moveKeepingScroll, preparePopupDocument } from '../../src/components/popout/popoutDocument.ts';
import {
  closeAllPopouts,
  discardPopout,
  focusPoppedWindow,
  dockWindow,
  getPoppedWindow,
  popOutWindow,
  POP_OUT_REQUEST_TTL_MS,
  requestPopOut,
  returnToPage,
  subscribePopouts,
  takePopOutRequest,
} from '../../src/components/popout/popoutStore.ts';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

type View = Window & typeof globalThis;

const RECT = { x: 160, y: 70, width: 720, height: 540 };
const BLANK = '<!doctype html><html><head></head><body></body></html>';
const POPOUT_URL = 'https://localhost:2222/popout.html';
/** public/popout.html as the separate window loads it: a doctype, the pop-out mark, no script. */
const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';

function page(): View {
  return new JSDOM(BLANK, { url: 'https://localhost:2222/', pretendToBeVisual: true }).window as unknown as View;
}

interface FakePopup {
  win: View;
  closes: number;
  setClosed(closed: boolean): void;
}

/** jsdom has no `closed`, and its own close() would tear the window down. */
function withWindowControls(target: View, win: View = target): FakePopup {
  let closed = false;
  const popup: FakePopup = { win, closes: 0, setClosed: (value) => { closed = value; } };
  Object.defineProperty(target, 'closed', { configurable: true, get: () => closed });
  target.close = () => { popup.closes += 1; closed = true; };
  target.focus = () => undefined;
  return popup;
}

/** A separate window as window.open hands it back, its pop-out page still loading. */
function fakePopup(): FakePopup {
  const win = new JSDOM(POPOUT_PAGE, { url: POPOUT_URL, pretendToBeVisual: true }).window as unknown as View;
  return withWindowControls(win);
}

/** Resolves once the page in `win` has loaded. The store's own load listener, added earlier, has run by then. */
function loaded(win: View): Promise<void> {
  if (win.document.readyState === 'complete') return Promise.resolve();
  return new Promise((resolve) => { win.addEventListener('load', () => resolve(), { once: true }); });
}

/**
 * A separate window the way a browser opens one: it holds an empty page first -- no doctype, so
 * quirks mode -- until the pop-out page replaces it. The window object is the same before and
 * after that first navigation, as in a browser; only its document changes.
 */
async function navigatingPopup(): Promise<FakePopup & { navigate(): Promise<void> }> {
  const empty = new JSDOM('', { url: 'about:blank', pretendToBeVisual: true }).window as unknown as View;
  await loaded(empty);
  const target = new JSDOM(POPOUT_PAGE, { url: POPOUT_URL, pretendToBeVisual: true }).window as unknown as View;
  const page = target.document;
  let current: Document = empty.document;
  const win = new Proxy(target, {
    get(object, property) {
      if (property === 'document') return current;
      const value = Reflect.get(object, property, object) as unknown;
      return typeof value === 'function' && !/^[A-Z]/.test(String(property)) ? (value as (...args: unknown[]) => unknown).bind(object) : value;
    },
  });
  return Object.assign(withWindowControls(target, win), {
    async navigate() {
      await loaded(target);
      // The empty page goes first, then the pop-out page loads.
      target.dispatchEvent(new target.Event('pagehide'));
      current = page;
      target.dispatchEvent(new target.Event('load'));
    },
  });
}

interface Opened { url: string; name: string; features: string }

/** A main tab whose window.open answers with `answer()` and records each call. */
function mainTab(answer: () => Window | null) {
  const win = page();
  const opens: Opened[] = [];
  win.open = ((url?: string | URL, name?: string, features?: string) => {
    opens.push({ url: String(url), name: String(name), features: String(features) });
    return answer();
  }) as View['open'];
  const element = win.document.createElement('div');
  element.innerHTML = '<input value="half-written">';
  win.document.body.append(element);
  return { win, opens, element, input: element.querySelector('input')! };
}

function childOf(element: Element, parent: Node): boolean {
  return element.parentNode === parent;
}

test('FR-UIDS-028 AC-1: the pop-out button shows on a desktop, for a window that supports it, while it is in the page', () => {
  assert.deepEqual(popoutControls({ enabled: true, popped: false, isTouchInput: false }), { popOut: true, dock: false });
  assert.deepEqual(popoutControls({ enabled: true, popped: false, isTouchInput: true }), { popOut: false, dock: false }, 'phones and tablets get no button');
  assert.deepEqual(popoutControls({ enabled: false, popped: false, isTouchInput: false }), { popOut: false, dock: false }, 'a window without support gets no button');
  assert.deepEqual(popoutControls({ enabled: true, popped: true, isTouchInput: false }), { popOut: false, dock: true }, 'a window that is out offers the way back instead');
});

test('FR-UIDS-028 AC-10: a window that is out comes back once the main tab turns to touch input or the phone layout', () => {
  assert.equal(mustDockBack({ popped: true, isTouchInput: true }), true);
  assert.equal(mustDockBack({ popped: true, isTouchInput: false }), false);
  assert.equal(mustDockBack({ popped: false, isTouchInput: true }), false);
});

test('FR-UIDS-028 AC-2: the separate window opens at the in-page size, over the place the window had on the screen', () => {
  // Chrome on Windows: an 8px frame on each side and a 92px tab strip and toolbar above the page.
  const host = { screenX: 100, screenY: 50, outerWidth: 1216, outerHeight: 900, innerWidth: 1200, innerHeight: 800 };
  assert.equal(popupFeatures(RECT, host), 'popup,width=720,height=540,left=268,top=212');
  const frameless = { screenX: 0, screenY: 0, outerWidth: 800, outerHeight: 600, innerWidth: 800, innerHeight: 600 };
  assert.equal(popupFeatures({ x: 10.4, y: 20.6, width: 300.5, height: 200.4 }, frameless), 'popup,width=301,height=200,left=10,top=21');
});

test('FR-UIDS-028 AC-2: each separate window gets its own name, never one of the reserved _blank/_self kind', () => {
  const first = popoutWindowName('messenger', 'k3x9', 1);
  const second = popoutWindowName('messenger', 'k3x9', 2);
  assert.notEqual(first, second);
  assert.doesNotMatch(first, /^_/);
  assert.match(first, /messenger/);
  assert.match(popoutWindowName('editor:/a b', 'k3x9', 3), /^[A-Za-z][A-Za-z0-9_-]*$/);
});

test('FR-UIDS-028 AC-2 AC-9: popping out opens the pop-out page during the call and moves the window container into it once that page is there', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  try {
    assert.equal(popOutWindow({ id: 'w-open', element: tab.element, rect: RECT, title: 'Messenger' }), 'opened');
    assert.equal(tab.opens.length, 1);
    // AC-9: the app's own static page, with no script -- no second copy of the app, so no second
    // WebSocket and no second login.
    assert.equal(tab.opens[0].url, POPOUT_URL);
    assert.match(tab.opens[0].features, /^popup,width=720,height=540,left=-?\d+,top=-?\d+$/);
    assert.ok(childOf(tab.element, tab.win.document.body), 'the container left the page before the separate window had its page');
    assert.equal(getPoppedWindow('w-open'), null);

    await loaded(popup.win);
    assert.equal(popup.win.document.querySelectorAll('script').length, 0);
    assert.ok(childOf(tab.element, popup.win.document.body), 'the container now sits in the separate window');
    assert.equal(tab.win.document.body.contains(tab.element), false, 'and is no longer shown in the page');
    assert.equal(tab.element.querySelector('input'), tab.input, 'the same nodes moved; nothing was copied');
    const popped = getPoppedWindow('w-open');
    assert.equal(popped?.window, popup.win);
    assert.equal(popped?.owner.document, popup.win.document);
    assert.equal(popped?.owner.window, popup.win);
  } finally {
    dockWindow('w-open');
  }
});

test('FR-UIDS-028 AC-2 AC-7: the window never lands in the doctype-less page a new window starts with; it waits for the pop-out page', async (t) => {
  const popup = await navigatingPopup();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tab = mainTab(() => popup.win);
  try {
    assert.equal(popOutWindow({ id: 'w-nav', element: tab.element, rect: RECT, title: 'Messenger' }), 'opened');
    // The empty page has no doctype: whatever is drawn there is in quirks mode.
    assert.equal(popup.win.document.compatMode, 'BackCompat');
    t.mock.timers.tick(2000);
    assert.ok(childOf(tab.element, tab.win.document.body), 'the window went into the empty page');
    assert.equal(getPoppedWindow('w-nav'), null);

    // The pop-out page replaces the empty one. Leaving the empty page is not a close.
    await popup.navigate();
    assert.equal(popup.closes, 0, 'leaving the empty page closed the separate window');
    assert.ok(childOf(tab.element, popup.win.document.body), 'the window did not move into the pop-out page');
    assert.equal(tab.element.ownerDocument.compatMode, 'CSS1Compat', 'the window is drawn in quirks mode');
    assert.equal(tab.element.ownerDocument.doctype?.name, 'html');
    assert.equal(getPoppedWindow('w-nav')?.owner.document, popup.win.document);
  } finally {
    dockWindow('w-nav');
  }
});

test('FR-UIDS-028 AC-11: a separate window held on a certificate warning page is waited for, and filled once the pop-out page arrives', async (t) => {
  const target = new JSDOM(POPOUT_PAGE, { url: POPOUT_URL, pretendToBeVisual: true }).window as unknown as View;
  await loaded(target);
  let onWarningPage = true;
  const win = new Proxy(target, {
    get(object, property) {
      if (property === 'document' && onWarningPage) {
        throw new target.DOMException('Blocked a frame from accessing a cross-origin frame.', 'SecurityError');
      }
      const value = Reflect.get(object, property, object) as unknown;
      return typeof value === 'function' && !/^[A-Z]/.test(String(property)) ? (value as (...args: unknown[]) => unknown).bind(object) : value;
    },
  });
  const popup = withWindowControls(target, win);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tab = mainTab(() => popup.win);
  try {
    assert.equal(popOutWindow({ id: 'w-warn', element: tab.element, rect: RECT, title: 'Messenger' }), 'opened');
    assert.doesNotThrow(() => t.mock.timers.tick(2000), 'the wait threw while the separate window showed the warning page');
    assert.ok(childOf(tab.element, tab.win.document.body), 'the window left the page before its separate window was ready');
    assert.equal(popup.closes, 0, 'the warning page closed the separate window');

    // The user proceeds past the warning. The page arrives in a new window object behind the same
    // handle, so no load reaches the listener added before; the wait finds it.
    onWarningPage = false;
    t.mock.timers.tick(500);
    assert.ok(childOf(tab.element, popup.win.document.body), 'the window did not move into the pop-out page');
    assert.equal(getPoppedWindow('w-warn')?.owner.document, target.document);
  } finally {
    dockWindow('w-warn');
  }
});

test('FR-UIDS-028 AC-7 AC-9: the pop-out page is a static page of the app: a doctype, the pop-out mark and no script', () => {
  const html = readFileSync(new URL('../../public/popout.html', import.meta.url), 'utf8');
  const popoutPage = new JSDOM(html).window.document;
  assert.equal(popoutPage.compatMode, 'CSS1Compat', 'without a doctype the window would be drawn in quirks mode');
  assert.equal(popoutPage.doctype?.name, 'html');
  assert.equal(popoutPage.documentElement.hasAttribute('data-popout'), true, 'the store waits for this mark');
  assert.equal(popoutPage.querySelectorAll('script').length, 0, 'a script could load the app a second time');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'an inline handler is a script too');
});

test('FR-UIDS-028 AC-3 AC-4: a separate window closed before its page arrived leaves the window in the page, and the next try opens a new one', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const popups = [fakePopup(), fakePopup()];
  let next = 0;
  const tab = mainTab(() => popups[next++]!.win);
  try {
    popOutWindow({ id: 'w-early', element: tab.element, rect: RECT, title: 'Messenger' });
    popups[0]!.setClosed(true);
    t.mock.timers.tick(1000);
    assert.ok(childOf(tab.element, tab.win.document.body));
    assert.equal(getPoppedWindow('w-early'), null);
    assert.equal(popOutWindow({ id: 'w-early', element: tab.element, rect: RECT, title: 'Messenger' }), 'opened');
    assert.equal(tab.opens.length, 2, 'the closed window was focused instead of a new one being opened');
  } finally {
    dockWindow('w-early');
  }
});

test('FR-UIDS-028 AC-3: a blocked pop-up leaves the window in the page', () => {
  for (const answer of [() => null, () => { throw new Error('blocked by policy'); }, () => { const closed = fakePopup(); closed.setClosed(true); return closed.win; }]) {
    const tab = mainTab(answer);
    assert.equal(popOutWindow({ id: 'w-blocked', element: tab.element, rect: RECT, title: 'Messenger' }), 'blocked');
    assert.ok(childOf(tab.element, tab.win.document.body));
    assert.equal(getPoppedWindow('w-blocked'), null);
  }
});

test('FR-UIDS-028 AC-4: Return to page puts the same container back in the page and closes the separate window', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  popOutWindow({ id: 'w-dock', element: tab.element, rect: RECT, title: 'Messenger' });
  await loaded(popup.win);
  const seen: Array<unknown> = [];
  const unsubscribe = subscribePopouts(() => seen.push(getPoppedWindow('w-dock')));
  try {
    dockWindow('w-dock');
    assert.ok(childOf(tab.element, tab.win.document.body));
    assert.equal(tab.element.ownerDocument, tab.win.document);
    assert.equal(tab.win.document.querySelector('input'), tab.input, 'the very nodes that left come back');
    assert.equal(popup.closes, 1);
    assert.equal(getPoppedWindow('w-dock'), null);
    assert.deepEqual(seen, [null], 'subscribers hear the change once');
  } finally {
    unsubscribe();
  }
});

test('FR-UIDS-028 AC-4: closing, reloading or navigating the separate window brings the window back and closes the separate window', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  popOutWindow({ id: 'w-close', element: tab.element, rect: RECT, title: 'Messenger' });
  await loaded(popup.win);
  assert.ok(childOf(tab.element, popup.win.document.body));
  // The OS close button, a reload and a navigation all unload its page first.
  popup.win.dispatchEvent(new popup.win.Event('pagehide'));
  assert.ok(childOf(tab.element, tab.win.document.body));
  assert.equal(getPoppedWindow('w-close'), null);
  // A reloaded separate window would show the empty pop-out page; it closes instead.
  assert.equal(popup.closes, 1, 'the separate window stayed open after its page went');
});

test('FR-UIDS-028 AC-4: a separate window that closes without a pagehide is noticed through its closed flag', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  popOutWindow({ id: 'w-poll', element: tab.element, rect: RECT, title: 'Messenger' });
  await loaded(popup.win);
  assert.ok(childOf(tab.element, popup.win.document.body));
  popup.setClosed(true);
  t.mock.timers.tick(1000);
  assert.ok(childOf(tab.element, tab.win.document.body));
  assert.equal(getPoppedWindow('w-poll'), null);
});

test('FR-UIDS-028 AC-5: closing or reloading the main tab closes every separate window and keeps the windows in the page', async () => {
  const popups = [fakePopup(), fakePopup()];
  let next = 0;
  const tab = mainTab(() => popups[next++]!.win);
  const second = tab.win.document.createElement('div');
  tab.win.document.body.append(second);
  popOutWindow({ id: 'w-all-1', element: tab.element, rect: RECT, title: 'Messenger' });
  popOutWindow({ id: 'w-all-2', element: second, rect: RECT, title: 'Git' });
  await Promise.all(popups.map((popup) => loaded(popup.win)));
  assert.ok(childOf(second, popups[1]!.win.document.body));
  // A reload, a close and a move into the back/forward cache all hide the page first.
  tab.win.dispatchEvent(new tab.win.Event('pagehide'));
  assert.deepEqual(popups.map((popup) => popup.closes), [1, 1]);
  assert.ok(childOf(tab.element, tab.win.document.body));
  assert.ok(childOf(second, tab.win.document.body), 'a page restored from the back/forward cache shows the windows in the page');
  assert.equal(getPoppedWindow('w-all-1'), null);
  assert.equal(getPoppedWindow('w-all-2'), null);
});

test('FR-UIDS-028 AC-6: popping out stores nothing, so a reopened tab shows every window in the page', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  popOutWindow({ id: 'w-store', element: tab.element, rect: RECT, title: 'Messenger' });
  await loaded(popup.win);
  assert.equal(tab.win.localStorage.length, 0);
  assert.equal(tab.win.sessionStorage.length, 0);
  closeAllPopouts();
  assert.equal(getPoppedWindow('w-store'), null);
  assert.equal(tab.win.localStorage.length, 0);
  assert.equal(tab.win.sessionStorage.length, 0);
});

test('FR-UIDS-028 AC-4: a window closed while it is out takes its separate window with it', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  popOutWindow({ id: 'w-discard', element: tab.element, rect: RECT, title: 'Messenger' });
  await loaded(popup.win);
  assert.ok(childOf(tab.element, popup.win.document.body));
  discardPopout('w-discard');
  assert.equal(popup.closes, 1);
  assert.equal(getPoppedWindow('w-discard'), null);
  // The window is going away, so its container is not put back into the page.
  assert.equal(tab.win.document.body.contains(tab.element), false);
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const styleNodes = (doc: Document) => Array.from(doc.head.querySelectorAll('style, link')).map((node) => node.outerHTML);

test('FR-UIDS-028 AC-7: the separate window takes the page stylesheets, theme and language, keeps them in step, and is titled', async () => {
  const home = page().document;
  const popup = fakePopup().win.document;
  home.head.innerHTML = '<style data-vite-dev-id="a.css">.a{color:red}</style><link rel="stylesheet" href="/assets/index.css"><link rel="icon" href="/favicon.ico">';
  home.documentElement.setAttribute('data-theme', 'light');
  home.documentElement.lang = 'ko';

  const stop = preparePopupDocument(popup, home, 'Messenger');
  assert.equal(popup.title, 'Messenger');
  assert.equal(popup.querySelector('base')?.getAttribute('href'), 'https://localhost:2222/');
  assert.deepEqual(styleNodes(popup), [
    '<style data-vite-dev-id="a.css">.a{color:red}</style>',
    '<link rel="stylesheet" href="https://localhost:2222/assets/index.css">',
  ], 'stylesheets are copied in order with absolute addresses; the icon is not a stylesheet');
  assert.equal(popup.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(popup.documentElement.lang, 'ko');

  // The theme switched later, a style the dev server rewrote, one it added and one it dropped.
  home.documentElement.setAttribute('data-theme', 'dark');
  home.head.querySelector('style')!.textContent = '.a{color:blue}';
  const added = home.createElement('style');
  added.textContent = '.b{}';
  home.head.append(added);
  home.head.querySelector('link[rel="stylesheet"]')!.remove();
  await flush();
  assert.equal(popup.documentElement.getAttribute('data-theme'), 'dark');
  assert.deepEqual(styleNodes(popup), [
    '<style data-vite-dev-id="a.css">.a{color:blue}</style>',
    '<style>.b{}</style>',
  ]);

  stop();
  home.documentElement.setAttribute('data-theme', 'light');
  await flush();
  assert.equal(popup.documentElement.getAttribute('data-theme'), 'dark', 'nothing is mirrored once stopped');
});

// An update replaces the hashed stylesheet files, so a tab opened before it can no longer load its own.
// @req FR-UIDS-028 AC-12
test('FR-UIDS-028 AC-12: a stylesheet the server no longer has is taken from the page, in its place', async () => {
  const home = page().document;
  const popup = fakePopup().win.document;
  home.head.innerHTML = '<link rel="stylesheet" href="/assets/index-old.css"><style>.late{color:blue}</style>';
  const link = home.head.querySelector('link')!;
  Object.defineProperty(link, 'sheet', { value: { cssRules: [{ cssText: '.a { color: red; }' }, { cssText: '.b { color: green; }' }] } });
  const late = '<style>.late{color:blue}</style>';

  const stop = preparePopupDocument(popup, home, 'To-do');
  try {
    popup.head.querySelector('link')!.dispatchEvent(new popup.defaultView!.Event('error'));
    const fromPage = '<style>.a { color: red; }\n.b { color: green; }</style>';
    assert.deepEqual(styleNodes(popup), [fromPage, late], 'the rules the page holds, before the styles that came after them');

    // The page's head changing later neither asks for the missing file again nor drops the rules.
    const added = home.createElement('style');
    added.textContent = '.c{}';
    home.head.append(added);
    await flush();
    assert.deepEqual(styleNodes(popup), [fromPage, late, '<style>.c{}</style>']);
  } finally {
    stop();
  }
});

// @req FR-UIDS-028 AC-12
test('FR-UIDS-028 AC-12: a stylesheet the page is still loading is taken from it once it has loaded', () => {
  const home = page().document;
  const popup = fakePopup().win.document;
  home.head.innerHTML = '<link rel="stylesheet" href="/assets/lazy.css">';
  const link = home.head.querySelector('link')!;
  let sheet: unknown = null;
  Object.defineProperty(link, 'sheet', { get: () => sheet });

  const stop = preparePopupDocument(popup, home, 'To-do');
  try {
    popup.head.querySelector('link')!.dispatchEvent(new popup.defaultView!.Event('error'));
    sheet = { cssRules: [{ cssText: '.a { color: red; }' }] };
    link.dispatchEvent(new home.defaultView!.Event('load'));
    assert.deepEqual(styleNodes(popup), ['<style>.a { color: red; }</style>']);
  } finally {
    stop();
  }
});

// @req FR-UIDS-028 AC-12
test('FR-UIDS-028 AC-12: the scroll positions are put back once the page has given its styles', () => {
  const home = page().document;
  const popup = fakePopup().win.document;
  const link = popup.createElement('link');
  link.rel = 'stylesheet';
  popup.head.append(link);
  const list = home.createElement('div');
  home.body.append(list);
  Object.defineProperty(list, 'scrollHeight', { value: 900 });
  Object.defineProperty(list, 'clientHeight', { value: 100 });
  list.scrollTop = 200;
  moveKeepingScroll(list, popup.body);
  // An unstyled list cannot scroll: the browser takes its position away.
  list.scrollTop = 0;
  link.dispatchEvent(new popup.defaultView!.Event('error'));
  assert.equal(list.scrollTop, 200);
});

// A stylesheet the server no longer has is copied as the browser writes its rules out. Chromium writes a
// shorthand with a var() as nothing at all once a later declaration of the same rule sets part of it, so
// such a rule would lose it in the separate window.
// @req FR-UIDS-028 AC-12
test('FR-UIDS-028 AC-12: no rule sets a shorthand with a var() and then a part of it', () => {
  const partOf: Record<string, RegExp> = {
    font: /^(font-|line-height$)/, background: /^background-/, padding: /^padding-/, margin: /^margin-/, border: /^border-(?!radius|collapse|spacing)/,
    'border-color': /^border-(top|right|bottom|left)(-color)?$/, 'border-width': /^border-(top|right|bottom|left)(-width)?$/, 'border-style': /^border-(top|right|bottom|left)(-style)?$/,
    'border-top': /^border-(top-)?(color|style|width)$/, 'border-right': /^border-(right-)?(color|style|width)$/, 'border-bottom': /^border-(bottom-)?(color|style|width)$/, 'border-left': /^border-(left-)?(color|style|width)$/,
    inset: /^(top|right|bottom|left)$/, 'border-radius': /^border-.*-radius$/, overflow: /^overflow-/, flex: /^flex-(grow|shrink|basis)$/, gap: /^(row|column)-gap$/,
    transition: /^transition-/, animation: /^animation-/, outline: /^outline-(color|style|width)$/, 'text-decoration': /^text-decoration-/, 'list-style': /^list-style-/,
    mask: /^mask-/, grid: /^grid-(template|auto)/, 'grid-template': /^grid-template-/, 'flex-flow': /^flex-(direction|wrap)$/, 'place-items': /^(align|justify)-items$/, 'place-content': /^(align|justify)-content$/, 'place-self': /^(align|justify)-self$/,
  };
  const root = new URL('../../src/', import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.css'));
  assert.ok(files.length > 20, 'the stylesheets are found');
  const found: string[] = [];
  for (const name of files) {
    const css = readFileSync(new URL(name.replace(/\\/g, '/'), root), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selector, body] of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
      const declarations = body.split(';').map((line) => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1)] as const);
      declarations.forEach(([property, value], index) => {
        const part = value.includes('var(') ? partOf[property] : undefined;
        const later = part && declarations.slice(index + 1).find(([next]) => part.test(next));
        if (later) found.push(`${name}: ${selector.trim()} { ${property} … ${later[0]} }`);
      });
    }
  }
  assert.deepEqual(found, []);
});

test('FR-UIDS-028 AC-7: the separate window carries the pop-out mark the page-only layout rules key on', () => {
  const home = page().document;
  const unmarked = page().document;
  const stop = preparePopupDocument(unmarked, home, 'Messenger');
  try {
    assert.equal(unmarked.documentElement.getAttribute('data-popout'), '');
  } finally {
    stop();
  }
});

// A separate window is narrow because the window is (720px by default), not because it is a phone.
// The phone touch-target rule keys on the viewport width, so it would make every button in a
// popped-out window 44px tall; it stays with the page. :where() adds nothing to the specificity,
// so every rule that overrides it today still does.
test('FR-UIDS-028 AC-7: the phone touch-target rule stays with the page and does not reach a separate window', () => {
  const css = readFileSync(new URL('../../src/styles/globals.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const phone = '@media (max-width: 767px), (pointer: coarse) and (max-height: 500px) and (max-width: 950px) {';
  const start = css.indexOf(phone);
  assert.ok(start >= 0, 'the phone touch-target rule is gone');
  const block = css.slice(start, css.indexOf('\n}', start));
  assert.match(block, /:where\(html:not\(\[data-popout\]\)\) :is\(button, a\) \{\s*min-height: 44px;/, 'a separate window gets 44px buttons');
  assert.doesNotMatch(block, /^\s*button, a \{/m);
});

test('FR-UIDS-028 AC-8: nodes of the separate window are told apart by nodeType, not by instanceof', () => {
  const main = page();
  const other = page();
  const foreign = other.document.createElement('div');
  // The trap: every window has its own HTMLElement, so instanceof answers no for the other window's nodes.
  assert.equal(foreign instanceof main.HTMLElement, false);
  assert.equal(isElementNode(foreign), true);
  assert.equal(isHTMLElementNode(foreign), true);
  const svg = other.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  assert.equal(isElementNode(svg), true);
  assert.equal(isHTMLElementNode(svg), false);
  assert.equal(isElementNode(other.document.createTextNode('x')), false);
  assert.equal(isElementNode(null), false);
  assert.equal(isElementNode({}), false);
});

test('FR-UIDS-028 AC-8: with no separate window in play, the owner document is the page itself', () => {
  installJsdomEnvironment();
  const owner = mainOwnerDocument();
  assert.equal(owner.document, document);
  assert.equal(owner.window, window);
  assert.equal(mainOwnerDocument(), owner, 'one value, so effects keyed on it do not rerun');
});

// ---- FR-MDE-036: a window taken out on behalf of a click in another browser window ----

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: a window taken out for a click in another browser window is opened by that window, not by the main tab', async () => {
  const popup = fakePopup();
  // The main tab was not clicked, so its own window.open would be refused.
  const tab = mainTab(() => null);
  const opened: string[] = [];
  const opener = { closed: false, open: (url?: string | URL) => { opened.push(String(url)); return popup.win; } } as unknown as Window;
  try {
    assert.equal(popOutWindow({ id: 'w-opener', element: tab.element, rect: RECT, title: 'Editor', opener }), 'opened');
    assert.equal(tab.opens.length, 0, 'the main tab opened nothing');
    assert.deepEqual(opened, [POPOUT_URL]);
    await loaded(popup.win);
    assert.equal(childOf(tab.element, popup.win.document.body), true, 'the window moved into the window the opener opened');
  } finally {
    discardPopout('w-opener');
  }
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: an opener that has closed falls back to the main tab', () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  const opener = { closed: true, open: () => { throw new Error('a closed window opens nothing'); } } as unknown as Window;
  try {
    assert.equal(popOutWindow({ id: 'w-opener-closed', element: tab.element, rect: RECT, title: 'Editor', opener }), 'opened');
    assert.equal(tab.opens.length, 1);
  } finally {
    discardPopout('w-opener-closed');
  }
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: a request to go out is taken once, by the window it names', () => {
  const opener = { closed: false } as unknown as Window;
  requestPopOut('w-ask', opener, 1_000);
  assert.equal(takePopOutRequest('w-other', 1_100), null, 'another window takes nothing');
  assert.equal(takePopOutRequest('w-ask', 1_100)?.opener, opener);
  assert.equal(takePopOutRequest('w-ask', 1_200), null, 'taken once');
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: a request that waited past the time a click lets a pop-up through is dropped, and so is one whose opener closed', () => {
  const opener = { closed: false } as unknown as Window;
  requestPopOut('w-late', opener, 0);
  assert.equal(takePopOutRequest('w-late', POP_OUT_REQUEST_TTL_MS + 1), null);
  requestPopOut('w-late', opener, 0);
  assert.notEqual(takePopOutRequest('w-late', POP_OUT_REQUEST_TTL_MS), null, 'still in time at the limit');
  requestPopOut('w-gone', { closed: true } as unknown as Window, 0);
  assert.equal(takePopOutRequest('w-gone', 1), null);
});

// @req FR-MDE-036 AC-8
test('FR-MDE-036 AC-8: asking a window that is already out to go out brings it forward and leaves no request behind', async () => {
  const popup = fakePopup();
  let focused = 0;
  popup.win.focus = () => { focused += 1; };
  const tab = mainTab(() => popup.win);
  try {
    popOutWindow({ id: 'w-already', element: tab.element, rect: RECT, title: 'Editor' });
    await loaded(popup.win);
    const before = focused;
    requestPopOut('w-already', { closed: false } as unknown as Window, 0);
    assert.equal(focused, before + 1, 'brought forward');
    assert.equal(takePopOutRequest('w-already', 1), null, 'nothing left to take');
  } finally {
    discardPopout('w-already');
  }
});

// @req FR-MDE-036 AC-8
test('FR-MDE-036 AC-8: a window another separate window opened is brought forward by naming it again from that window', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => null);
  const calls: Array<{ url: string; name: string }> = [];
  const opener = { closed: false, open: (url?: string | URL, name?: string) => { calls.push({ url: String(url), name: String(name) }); return popup.win; } } as unknown as Window;
  try {
    popOutWindow({ id: 'w-raise', element: tab.element, rect: RECT, title: 'Editor', opener });
    await loaded(popup.win);
    assert.equal(focusPoppedWindow('w-raise'), true);
    assert.equal(calls.length, 2, 'opened once, named once more');
    assert.equal(calls[1].url, '', 'no address: nothing is navigated');
    assert.equal(calls[1].name, calls[0].name, 'under the name it was opened with');
  } finally {
    discardPopout('w-raise');
  }
});

// @req FR-MDE-036 AC-8
test('FR-MDE-036 AC-8: a window the page opened is brought forward by the page alone', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  try {
    popOutWindow({ id: 'w-raise-page', element: tab.element, rect: RECT, title: 'Editor' });
    await loaded(popup.win);
    focusPoppedWindow('w-raise-page');
    assert.equal(tab.opens.length, 1, 'no second open');
  } finally {
    discardPopout('w-raise-page');
  }
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: a request is timed from the press in the asking window, not from when it was made', async (t) => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  try {
    popOutWindow({ id: 'w-press', element: tab.element, rect: RECT, title: 'Explorer' });
    await loaded(popup.win);
    Date.now = () => 1_000;
    popup.win.dispatchEvent(new popup.win.Event('pointerdown'));
    // The file read took four seconds; the request is made only now.
    Date.now = () => 5_000;
    requestPopOut('w-late-read', popup.win);
    assert.equal(takePopOutRequest('w-late-read', 1_000 + POP_OUT_REQUEST_TTL_MS + 1), null, 'counted from the press at 1000');
    requestPopOut('w-late-read', popup.win);
    assert.notEqual(takePopOutRequest('w-late-read', 1_000 + POP_OUT_REQUEST_TTL_MS), null);
  } finally {
    Date.now = realNow;
    discardPopout('w-press');
  }
});

// ---- FR-UIDS-032: a window's own control brings it back from its separate window ----

// @req FR-UIDS-032 AC-1 AC-6
test('FR-UIDS-032: asking a window that is out to return puts its container back in the page and closes the separate window; in the page it answers no', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  assert.equal(returnToPage('w-return'), false, 'in the page there is nothing to bring back');
  popOutWindow({ id: 'w-return', element: tab.element, rect: RECT, title: 'Messenger' });
  await loaded(popup.win);
  assert.equal(childOf(tab.element, popup.win.document.body), true);
  assert.equal(returnToPage('w-return'), true);
  assert.equal(childOf(tab.element, tab.win.document.body), true, 'the same container is back in the page');
  assert.equal(tab.input.value, 'half-written', 'what was typed is kept');
  assert.equal(popup.closes, 1, 'the separate window is closed');
  assert.equal(getPoppedWindow('w-return'), null);
  assert.equal(returnToPage('w-return'), false, 'once back, there is nothing more to bring back');
});

// @req FR-UIDS-032 AC-1
test('FR-UIDS-032: a window whose separate window has not loaded its page yet is brought back too', () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  popOutWindow({ id: 'w-return-early', element: tab.element, rect: RECT, title: 'Messenger' });
  assert.equal(returnToPage('w-return-early'), true);
  assert.equal(childOf(tab.element, tab.win.document.body), true);
  assert.equal(popup.closes, 1);
});

/** Longer than the wait popOutWindow gives the main tab to show it is leaving too (FR-DEC-020 AC-5). */
const USER_CLOSE_WAIT_MS = 1300;

test('FR-DEC-020 AC-5: a separate window that closes by itself tells its window once; a window put back by the app does not', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  let closedCalls = 0;
  popOutWindow({ id: 'w-told', element: tab.element, rect: RECT, title: 'Decision', onClosed: () => { closedCalls += 1; } });
  await loaded(popup.win);
  popup.setClosed(true);
  popup.win.dispatchEvent(new popup.win.Event('pagehide'));
  assert.equal(getPoppedWindow('w-told'), null);
  assert.ok(childOf(tab.element, tab.win.document.body), 'the window is back in the page at once');
  await new Promise((resolve) => setTimeout(resolve, USER_CLOSE_WAIT_MS));
  assert.equal(closedCalls, 1);

  const second = fakePopup();
  const other = mainTab(() => second.win);
  let otherCalls = 0;
  popOutWindow({ id: 'w-quiet', element: other.element, rect: RECT, title: 'Decision', onClosed: () => { otherCalls += 1; } });
  await loaded(second.win);
  dockWindow('w-quiet');
  popOutWindow({ id: 'w-quiet', element: other.element, rect: RECT, title: 'Decision', onClosed: () => { otherCalls += 1; } });
  closeAllPopouts();
  assert.equal(otherCalls, 0, 'Return to page and the main tab hiding are not the user closing the separate window');
});

// @req FR-DEC-020 AC-5
test('FR-DEC-020 AC-5: a separate window closed by a browser quit is not the user closing it, whichever window goes first', async () => {
  for (const order of ['popup-first', 'home-leaves-first'] as const) {
    const popup = fakePopup();
    const tab = mainTab(() => popup.win);
    let closedCalls = 0;
    const id = 'w-quit-' + order;
    popOutWindow({ id, element: tab.element, rect: RECT, title: 'Decision', onClosed: () => { closedCalls += 1; } });
    await loaded(popup.win);
    if (order === 'home-leaves-first') tab.win.dispatchEvent(new tab.win.Event('beforeunload'));
    popup.setClosed(true);
    popup.win.dispatchEvent(new popup.win.Event('pagehide'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (order === 'popup-first') tab.win.dispatchEvent(new tab.win.Event('pagehide'));
    await new Promise((resolve) => setTimeout(resolve, USER_CLOSE_WAIT_MS));
    assert.equal(closedCalls, 0, order + ': the main tab was leaving too');
    assert.equal(getPoppedWindow(id), null, order + ': the window is back in the page');
  }
});

// @req FR-DEC-020 AC-5
test('FR-DEC-020 AC-5: a window taken out again before the wait is over is not told about the earlier close', async () => {
  const popup = fakePopup();
  const tab = mainTab(() => popup.win);
  let closedCalls = 0;
  const onClosed = () => { closedCalls += 1; };
  popOutWindow({ id: 'w-again', element: tab.element, rect: RECT, title: 'Decision', onClosed });
  await loaded(popup.win);
  popup.setClosed(true);
  popup.win.dispatchEvent(new popup.win.Event('pagehide'));
  const second = fakePopup();
  tab.win.open = (() => second.win) as View['open'];
  popOutWindow({ id: 'w-again', element: tab.element, rect: RECT, title: 'Decision', onClosed });
  await new Promise((resolve) => setTimeout(resolve, USER_CLOSE_WAIT_MS));
  assert.equal(closedCalls, 0, 'the user took the window out again; the earlier close no longer stands');
  discardPopout('w-again');
});
