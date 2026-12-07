// FR-UIDS-028: the shared window taking itself out into a separate browser window and back,
// rendered under jsdom (test:unit:window-popout-dom). A second jsdom window stands in for the
// separate one; it is its own realm, as a real separate window is, so a check that only holds
// for nodes of the main window fails here the way it would in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { WindowDialog } = await import('../../src/components/dialog/WindowDialog.tsx');
const { actedInPoppedWindow, requestPopOut } = await import('../../src/components/popout/popoutStore.ts');
const { ContextMenu } = await import('../../src/components/ContextMenu/ContextMenu.tsx');
const { TOUCH_INPUT_QUERY } = await import('../../src/utils/touchInput.ts');
const { MOBILE_LAYOUT_QUERY } = await import('../../src/utils/layoutMode.ts');

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const h = React.createElement;

// ---- media queries the test can flip; useResponsive listens for their changes ----

type MediaListener = (event: { matches: boolean }) => void;
const media = new Map<string, { matches: boolean; listeners: Set<MediaListener> }>();
function mediaEntry(query: string) {
  let entry = media.get(query);
  if (entry === undefined) {
    entry = { matches: false, listeners: new Set() };
    media.set(query, entry);
  }
  return entry;
}
const matchMedia = (query: string) => {
  const entry = mediaEntry(query);
  return {
    get matches() { return entry.matches; },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: MediaListener) => { entry.listeners.add(listener); },
    removeEventListener: (_type: string, listener: MediaListener) => { entry.listeners.delete(listener); },
    addListener: (listener: MediaListener) => { entry.listeners.add(listener); },
    removeListener: (listener: MediaListener) => { entry.listeners.delete(listener); },
    dispatchEvent: () => false,
  };
};
(globalThis as Record<string, unknown>).matchMedia = matchMedia;
(view() as unknown as Record<string, unknown>).matchMedia = matchMedia;
async function setMedia(query: string, matches: boolean) {
  const entry = mediaEntry(query);
  entry.matches = matches;
  await act(async () => { for (const listener of [...entry.listeners]) listener({ matches }); });
}

// ---- the separate window ----

interface FakePopup { win: View; closes: number }

const POPOUT_URL = 'https://localhost:2222/popout.html';
/** public/popout.html as the separate window loads it: a doctype, the pop-out mark, no script. */
const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';

/**
 * A separate window as window.open hands it back, its pop-out page still loading. jsdom has no
 * `closed`, and its own close() would tear the window down.
 */
function fakePopup(): FakePopup {
  const win = new JSDOM(POPOUT_PAGE, { url: POPOUT_URL, pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  const popup: FakePopup = { win, closes: 0 };
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  win.close = () => { popup.closes += 1; closed = true; };
  win.focus = () => undefined;
  // jsdom has none; every browser window does.
  (win as unknown as Record<string, unknown>).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  return popup;
}

let opens: Array<{ url: string; features: string }> = [];
/** What the next window.open answers with; null is a blocked pop-up. */
let nextPopup: FakePopup | null = null;
view().open = ((url?: string | URL, _name?: string, features?: string) => {
  opens.push({ url: String(url), features: String(features) });
  return nextPopup?.win ?? null;
}) as View['open'];

// ---- rendering ----

const mounted = new Set<() => Promise<void>>();
const settle = async (ms = 0) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };

async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return { container, cleanup };
}

test.afterEach(async () => {
  // Hiding the page brings every popped window back (AC-5), which resets the store between tests.
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  for (const cleanup of [...mounted]) await cleanup();
  for (const query of [...media.keys()]) await setMedia(query, false);
  opens = [];
  nextPopup = null;
});

/** Never hand a rendered node to assert.equal: its fiber keys reach the whole tree (see msgrDomHarness.ts). */
function assertAbsent(element: Element | null | undefined, message: string): void {
  assert.ok(element === null || element === undefined, `${message} (found: ${JSON.stringify(element?.textContent ?? '')})`);
}

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
}

async function pointerDown(element: Element | null | undefined) {
  assert.ok(element, 'nothing to press');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, cancelable: true })); });
  await settle();
}

/** Whether a modal dialog of `doc` claims Escape, which only the topmost one there does. */
function escapePrevented(doc: Document): boolean {
  const win = doc.defaultView as View;
  const event = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  doc.body.dispatchEvent(event);
  return event.defaultPrevented;
}

async function keyDown(element: Element, key: string) {
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
  await settle();
}

/** Sets a controlled field's value the way typing does, in whichever window the field is now. */
async function type(field: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!;
  const win = field.ownerDocument.defaultView as View;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
  await settle();
}

// ---- the window under test ----

const RECT = { x: 160, y: 70, width: 720, height: 540 };
const OPEN = '[aria-label="Open in a separate window"]';
const DOCK = '[aria-label="Return to page"]';
const PROBE = '[data-testid="probe"]';
const TOOL = '[data-testid="tool-body"]';
const MENU_ITEMS = [{ label: 'First', onClick: () => undefined }, { label: 'Second', onClick: () => undefined }];

/** Content with state of its own, a context menu, a dialog of its own and a window of its own. */
function Probe({ onParentClick }: { onParentClick?: () => void }) {
  const [count, setCount] = React.useState(0);
  const [draft, setDraft] = React.useState('');
  const [menu, setMenu] = React.useState<{ x: number; y: number } | null>(null);
  const [inner, setInner] = React.useState(false);
  const [tool, setTool] = React.useState(false);
  return h('div', { 'data-testid': 'probe', onClick: onParentClick },
    h('button', { type: 'button', 'data-testid': 'count', onClick: () => setCount((n) => n + 1) }, `count ${count}`),
    h('input', { 'data-testid': 'draft', value: draft, onChange: (event: React.ChangeEvent<HTMLInputElement>) => setDraft(event.target.value) }),
    h('button', { type: 'button', 'data-testid': 'open-menu', onClick: () => setMenu({ x: 12, y: 12 }) }, 'menu'),
    h('button', { type: 'button', 'data-testid': 'open-inner', onClick: () => setInner(true) }, 'inner'),
    h('button', { type: 'button', 'data-testid': 'open-tool', onClick: () => setTool(true) }, 'tool'),
    menu === null ? null : h(ContextMenu, { position: menu, onClose: () => setMenu(null), items: MENU_ITEMS }),
    inner ? h(WindowDialog, {
      dialogId: 'popout-inner', title: 'Inner', mode: 'modal', defaultRect: { x: 20, y: 20, width: 320, height: 200 },
      minSize: { width: 200, height: 120 }, onClose: () => setInner(false), persistGeometry: false,
      children: h('p', { 'data-testid': 'inner-body' }, 'inner'),
    }) : null,
    tool ? h(WindowDialog, {
      dialogId: 'popout-tool', title: 'Tool', mode: 'modeless', defaultRect: { x: 40, y: 40, width: 320, height: 200 },
      minSize: { width: 200, height: 120 }, onClose: () => setTool(false), persistGeometry: false,
      children: h('p', { 'data-testid': 'tool-body' }, 'tool'),
    }) : null,
  );
}

function Poppable({ onParentClick, onClose = () => undefined, popoutId = 'probe' }: { onParentClick?: () => void; onClose?: () => void; popoutId?: string }) {
  return h(WindowDialog, {
    dialogId: 'popout-probe', title: 'Probe', mode: 'modeless', defaultRect: RECT,
    minSize: { width: 300, height: 200 }, onClose, persistGeometry: false,
    popout: { id: popoutId, titleKey: 'messenger.title' }, children: h(Probe, { onParentClick }),
  });
}

/** Resolves once the page in `win` has loaded. The store's own load listener, added earlier, has run by then. */
function loaded(win: View): Promise<void> {
  if (win.document.readyState === 'complete') return Promise.resolve();
  return new Promise((resolve) => { win.addEventListener('load', () => resolve(), { once: true }); });
}

/** Presses the pop-out button and waits for the separate window's page, which the window moves into. */
async function popOut(): Promise<FakePopup> {
  const popup = fakePopup();
  nextPopup = popup;
  await click(document.querySelector(OPEN));
  await act(async () => { await loaded(popup.win); });
  await settle();
  return popup;
}

/** The stacking order of the window that holds `selector`. */
function layerZ(doc: Document, selector: string): number {
  const layer = doc.querySelector(selector)?.closest('.window-dialog-layer') as HTMLElement | null | undefined;
  assert.ok(layer, `no window holds ${selector}`);
  return Number(layer.style.zIndex);
}

// ---- AC-1 ----

test('FR-UIDS-028 AC-1: a window that supports pop-out has the button in its title bar on a desktop, and none with touch input', async () => {
  await render(h(Poppable));
  const button = document.querySelector(OPEN);
  assert.ok(button, 'the pop-out button is missing');
  assert.equal(button.getAttribute('title'), 'Open in a separate window', 'the tooltip follows the UI language');
  assert.ok(button.closest('.window-dialog-titlebar'), 'the button is not in the title bar');

  await setMedia(TOUCH_INPUT_QUERY, true);
  assertAbsent(document.querySelector(OPEN), 'a touch-primary device such as a tablet shows the button');
  await setMedia(TOUCH_INPUT_QUERY, false);
  await setMedia(MOBILE_LAYOUT_QUERY, true);
  assertAbsent(document.querySelector(OPEN), 'the phone layout shows the button');
  await setMedia(MOBILE_LAYOUT_QUERY, false);
  assert.ok(document.querySelector(OPEN), 'the button did not come back on a desktop');
});

test('FR-UIDS-028 AC-1: a window that does not ask for pop-out shows no button', async () => {
  await render(h(WindowDialog, {
    dialogId: 'plain', title: 'Plain', mode: 'modeless', defaultRect: RECT, minSize: { width: 300, height: 200 },
    onClose: () => undefined, persistGeometry: false, children: h('p', null, 'plain'),
  }));
  assert.ok(document.querySelector('.window-dialog-titlebar'));
  assertAbsent(document.querySelector(OPEN), 'a window without the opt-in shows the button');
});

// ---- AC-2, AC-9 ----

test('FR-UIDS-028 AC-2 AC-9: the click opens the pop-out page at the in-page size and moves the window there, state and events intact', async () => {
  let parentClicks = 0;
  await render(h(Poppable, { onParentClick: () => { parentClicks += 1; } }));
  await type(document.querySelector('[data-testid="draft"]') as HTMLInputElement, 'half-written');
  await click(document.querySelector('[data-testid="count"]'));
  const popup = await popOut();

  assert.equal(opens.length, 1, 'one window is opened, during the click');
  assert.equal(opens[0].url, POPOUT_URL, 'AC-9: the static pop-out page, so no second app, WebSocket or login');
  assert.match(opens[0].features, /^popup,width=720,height=540,left=-?\d+,top=-?\d+$/);
  const separate = popup.win.document;
  assert.equal(separate.querySelectorAll('script').length, 0);
  assert.equal(separate.compatMode, 'CSS1Compat', 'the window is drawn in quirks mode');
  assert.ok(separate.querySelector(PROBE), 'the window content is not in the separate window');
  assertAbsent(document.querySelector(PROBE), 'the window is still shown in the page');

  // Nothing remounted: what was typed and counted before the switch is still there.
  const draft = separate.querySelector('[data-testid="draft"]') as HTMLInputElement;
  assert.equal(draft.value, 'half-written');
  assert.equal(separate.querySelector('[data-testid="count"]')?.textContent, 'count 1');

  // React events work in the separate window, and reach each handler exactly once.
  parentClicks = 0;
  await click(separate.querySelector('[data-testid="count"]'));
  assert.equal(separate.querySelector('[data-testid="count"]')?.textContent, 'count 2');
  assert.equal(parentClicks, 1, 'a click in the separate window did not reach the parent handler exactly once');
  await type(draft, 'half-written, finished');
  assert.equal(draft.value, 'half-written, finished');

  // The window fills the separate window, which brings its own frame.
  const box = separate.querySelector('.window-dialog') as HTMLElement;
  assert.equal(box.style.width, '100%');
  assert.equal(box.style.height, '100%');
  assert.ok(separate.querySelector('.window-dialog-surface-popped'), 'the in-page frame is still drawn');
  assertAbsent(separate.querySelector(OPEN), 'a window that is out still offers to pop out');
  assert.ok(separate.querySelector(DOCK), 'the separate window has no Return to page button');
  assert.equal(separate.querySelector(DOCK)?.getAttribute('title'), 'Return to page');
});

// ---- AC-3 ----

test('FR-UIDS-028 AC-3: a blocked pop-up keeps the window in the page and asks to allow pop-ups for this site', async () => {
  await render(h(Poppable));
  nextPopup = null;
  await click(document.querySelector(OPEN));
  assert.equal(opens.length, 1, 'the window was not asked for during the click');
  assert.ok(document.querySelector(PROBE), 'the window left the page');
  const notice = document.querySelector('.window-dialog [role="status"]');
  assert.match(notice?.textContent ?? '', /Allow pop-ups for this site/);

  // A later attempt that goes through clears the notice.
  const popup = await popOut();
  assertAbsent(popup.win.document.querySelector('.window-dialog [role="status"]'), 'the notice outlived a pop-out that worked');
});

// ---- AC-4 ----

test('FR-UIDS-028 AC-4: Return to page brings the window back at its in-page place and size, state intact', async () => {
  await render(h(Poppable));
  const box = () => document.querySelector('.window-dialog') as HTMLElement;
  const placed = (element: HTMLElement) => ({ transform: element.style.transform, width: element.style.width, height: element.style.height });
  const before = placed(box());
  const popup = await popOut();
  const separate = popup.win.document;
  await type(separate.querySelector('[data-testid="draft"]') as HTMLInputElement, 'written while out');
  await click(separate.querySelector(DOCK));

  assert.ok(document.querySelector(PROBE), 'the window did not come back into the page');
  assertAbsent(separate.querySelector(PROBE), 'the window stayed in the separate window');
  assert.equal(popup.closes, 1, 'the separate window was not closed');
  assert.deepEqual(placed(box()), before);
  assert.equal((document.querySelector('[data-testid="draft"]') as HTMLInputElement).value, 'written while out');
  assert.ok(document.querySelector(OPEN), 'the pop-out button did not come back');
  assertAbsent(document.querySelector(DOCK), 'Return to page is shown in the page');
});

test('FR-UIDS-028 AC-2 AC-4: the focus goes with the window, into the separate window and back into the page', async () => {
  await render(h(Poppable));
  const popup = await popOut();
  const separate = popup.win.document;
  const focusedThere = separate.activeElement;
  assert.ok(focusedThere?.classList.contains('window-dialog-surface'), `the separate window has the focus on ${focusedThere?.tagName ?? 'nothing'}`);
  await click(separate.querySelector(DOCK));
  const focusedHere = document.activeElement;
  assert.ok(focusedHere?.classList.contains('window-dialog-surface') && focusedHere.contains(document.querySelector(PROBE)), `the page has the focus on ${focusedHere?.tagName ?? 'nothing'}`);
});

test('FR-UIDS-028 AC-4: the pop-out settings are read once, so an id that changes later neither closes the separate window nor strands the window', async () => {
  function Renaming() {
    const [popoutId, setPopoutId] = React.useState('probe');
    return h(React.Fragment, null,
      h('button', { type: 'button', 'data-testid': 'rename', onClick: () => setPopoutId('renamed') }, 'rename'),
      h(Poppable, { popoutId }),
    );
  }
  await render(h(Renaming));
  const popup = await popOut();
  await click(document.querySelector('[data-testid="rename"]'));
  assert.equal(popup.closes, 0, 'a new id closed the separate window');
  assert.ok(popup.win.document.querySelector(PROBE), 'the window left the separate window');
  await click(popup.win.document.querySelector(DOCK));
  assert.ok(document.querySelector(PROBE), 'Return to page no longer brings the window back');
  assert.equal(popup.closes, 1);
});

test('FR-UIDS-028 AC-4: closing the separate window brings the window back into the page', async () => {
  await render(h(Poppable));
  const popup = await popOut();
  await type(popup.win.document.querySelector('[data-testid="draft"]') as HTMLInputElement, 'kept');
  await act(async () => { popup.win.dispatchEvent(new popup.win.Event('pagehide')); });
  await settle();
  assert.ok(document.querySelector(PROBE), 'the window did not come back into the page');
  assert.equal((document.querySelector('[data-testid="draft"]') as HTMLInputElement).value, 'kept');
});

test('FR-UIDS-028 AC-4: closing the window from the separate window closes the separate window too', async () => {
  function Host() {
    const [open, setOpen] = React.useState(true);
    return open ? h(Poppable, { onClose: () => setOpen(false) }) : null;
  }
  await render(h(Host));
  const bodyChildren = document.body.children.length;
  const popup = await popOut();
  await click(popup.win.document.querySelector('.window-dialog-close'));
  assert.equal(popup.closes, 1, 'the separate window stayed open');
  assertAbsent(document.querySelector(PROBE), 'the window is in the page');
  assertAbsent(popup.win.document.querySelector(PROBE), 'the window is still in the separate window');
  assert.equal(document.body.children.length, bodyChildren - 1, 'the window left its host behind in the page');
});

// ---- AC-5 ----

test('FR-UIDS-028 AC-5: hiding the main tab closes the separate window and leaves the window in the page', async () => {
  await render(h(Poppable));
  const popup = await popOut();
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  await settle();
  assert.equal(popup.closes, 1, 'the separate window outlived the main tab');
  assert.ok(document.querySelector(PROBE), 'a page restored from the back/forward cache would not show the window');
  assert.ok(document.querySelector(OPEN));
});

// ---- AC-7 ----

test('FR-UIDS-028 AC-7: the separate window carries the page styles and theme, follows a later theme change, and is titled with the window name', async () => {
  const style = document.createElement('style');
  style.textContent = '.probe-style { color: red; }';
  document.head.append(style);
  document.documentElement.setAttribute('data-theme', 'light');
  try {
    await render(h(Poppable));
    const popup = await popOut();
    const separate = popup.win.document;
    assert.equal(separate.title, 'Messenger', 'the title is not the window name in the UI language');
    assert.ok(Array.from(separate.head.querySelectorAll('style')).some((node) => node.textContent === '.probe-style { color: red; }'), 'the page stylesheet was not carried over');
    assert.equal(separate.documentElement.getAttribute('data-theme'), 'light');
    document.documentElement.setAttribute('data-theme', 'dark');
    await settle();
    assert.equal(separate.documentElement.getAttribute('data-theme'), 'dark', 'a theme changed after opening did not reach the separate window');
  } finally {
    style.remove();
    document.documentElement.removeAttribute('data-theme');
  }
});

// ---- AC-8 ----

test('FR-UIDS-028 AC-8: a context menu opened in the separate window appears there and works with the keyboard', async () => {
  await render(h(Poppable));
  const popup = await popOut();
  const separate = popup.win.document;
  await click(separate.querySelector('[data-testid="open-menu"]'));
  // The menu focuses its first item on the next frame of the window it is in.
  await settle(50);
  assert.ok(separate.querySelector('.context-menu'), 'the menu did not open in the separate window');
  assertAbsent(document.querySelector('.context-menu'), 'the menu opened over the main tab');
  assert.equal(separate.activeElement?.textContent, 'First', 'the first item was not focused');
  await keyDown(separate.activeElement!, 'ArrowDown');
  assert.equal(separate.activeElement?.textContent, 'Second', 'the arrow keys do not move between the items');
  // Escape pressed anywhere in the separate window closes it.
  await keyDown(separate.body, 'Escape');
  assertAbsent(separate.querySelector('.context-menu'), 'Escape in the separate window did not close the menu');
});

test('FR-UIDS-028 AC-8: a dialog opened in the separate window appears there and blocks only that window', async () => {
  await render(h(Poppable));
  const popup = await popOut();
  const separate = popup.win.document;
  await click(separate.querySelector('[data-testid="open-inner"]'));
  await settle(50);
  assert.ok(separate.querySelector('[data-testid="inner-body"]'), 'the dialog did not open in the separate window');
  assertAbsent(document.querySelector('[data-testid="inner-body"]'), 'the dialog opened in the main tab');
  const blockedInPage = Array.from(document.body.children).filter((child) => child.getAttribute('aria-hidden') === 'true');
  assert.equal(blockedInPage.length, 0, 'the dialog in the separate window blocked the main tab');
  const host = separate.querySelector(PROBE)!.closest('.window-dialog-layer')!.parentElement!;
  assert.equal(host.getAttribute('aria-hidden'), 'true', 'the dialog does not block the window it was opened from');

  await click(separate.querySelector('.window-dialog-layer-modal .window-dialog-close'));
  assertAbsent(separate.querySelector('[data-testid="inner-body"]'), 'the dialog did not close');
  assert.equal(host.getAttribute('aria-hidden'), null);
});

test('FR-UIDS-028 AC-8: a dialog in the main tab does not block the separate window', async () => {
  await render(h(Poppable));
  const popup = await popOut();
  const separate = popup.win.document;
  await render(h(WindowDialog, {
    dialogId: 'page-modal', title: 'Page', mode: 'modal', defaultRect: { x: 40, y: 40, width: 320, height: 200 },
    minSize: { width: 200, height: 120 }, onClose: () => undefined, persistGeometry: false,
    children: h('p', null, 'page'),
  }));
  await settle(50);
  assert.ok(document.querySelector('.window-dialog-layer-modal'), 'the main-tab dialog did not open');
  const blockedHere = Array.from(document.body.children).filter((child) => child.getAttribute('aria-hidden') === 'true');
  assert.ok(blockedHere.length > 0, 'the main-tab dialog blocked nothing in its own page');
  const blockedThere = Array.from(separate.body.children).filter((child) => child.getAttribute('aria-hidden') === 'true');
  assert.equal(blockedThere.length, 0, 'a dialog in the main tab blocked the separate window');
  await click(separate.querySelector('[data-testid="count"]'));
  assert.equal(separate.querySelector('[data-testid="count"]')?.textContent, 'count 1');
});

test('FR-UIDS-028 AC-8: a dialog in the page and one in the separate window each keep their own keys', async () => {
  await render(h(Poppable));
  const popup = await popOut();
  const separate = popup.win.document;
  await render(h(WindowDialog, {
    dialogId: 'page-modal', title: 'Page', mode: 'modal', defaultRect: { x: 40, y: 40, width: 320, height: 200 },
    minSize: { width: 200, height: 120 }, onClose: () => undefined, persistGeometry: false,
    children: h('p', null, 'page'),
  }));
  await settle(30);
  await click(separate.querySelector('[data-testid="open-inner"]'));
  await settle(30);
  assert.ok(separate.querySelector('[data-testid="inner-body"]'), 'the dialog did not open in the separate window');
  assert.equal(escapePrevented(document), true, 'the dialog in the separate window took the keys of the page dialog');
  assert.equal(escapePrevented(separate), true, 'the dialog in the separate window does not hold its keys');
});

test('FR-UIDS-028 AC-8: a window opened from the window goes out with it and stays in front of it, also after a press on the window that fills the separate window', async () => {
  await render(h(Poppable));
  await click(document.querySelector('[data-testid="open-tool"]'));
  assert.ok(layerZ(document, TOOL) > layerZ(document, PROBE), 'the window opened from the window is behind it in the page');
  const popup = await popOut();
  const separate = popup.win.document;
  assert.ok(separate.querySelector(TOOL), 'the window opened from the window did not go out with it');
  assert.ok(layerZ(separate, TOOL) > layerZ(separate, PROBE), 'out in the separate window, the window opened from the window went behind it');

  // The window that is out fills its separate window: brought forward, it would cover the other
  // one completely, with no way to reach it again (FR-MSG-022 AC-11).
  await pointerDown(separate.querySelector(PROBE));
  assert.ok(layerZ(separate, TOOL) > layerZ(separate, PROBE), 'a press on the window that is out put it over the window opened from it');
  await pointerDown(separate.querySelector(TOOL));
  assert.ok(layerZ(separate, TOOL) > layerZ(separate, PROBE), 'a press on the window opened from it sent it behind');

  // Back in the page the windows are side by side again, and a press brings either forward.
  await click(separate.querySelector(DOCK));
  await pointerDown(document.querySelector(PROBE));
  assert.ok(layerZ(document, PROBE) > layerZ(document, TOOL), 'back in the page a press on the window did not bring it forward');
});

test('FR-UIDS-028 AC-4 AC-8: a window that comes back while a dialog is open in the page is blocked by that dialog until it closes', async () => {
  await render(h(Poppable));
  const popup = await popOut();
  const pageModal = await render(h(WindowDialog, {
    dialogId: 'page-modal', title: 'Page', mode: 'modal', defaultRect: { x: 40, y: 40, width: 320, height: 200 },
    minSize: { width: 200, height: 120 }, onClose: () => undefined, persistGeometry: false,
    children: h('button', { type: 'button', 'data-testid': 'page-modal-action' }, 'act'),
  }));
  await settle(50);
  await click(popup.win.document.querySelector(DOCK));
  const host = document.querySelector(PROBE)?.closest('.window-dialog-layer')?.parentElement as HTMLElement | null | undefined;
  assert.ok(host, 'the window did not come back into the page');
  assert.equal(host.getAttribute('aria-hidden'), 'true', 'the window came back over the open dialog, readable to a screen reader');
  assert.equal(host.inert, true, 'the window came back over the open dialog, usable');
  assert.ok(document.querySelector('.window-dialog-layer-modal')?.contains(document.activeElement), 'the window took the focus from the open dialog');

  await pageModal.cleanup();
  assert.equal(host.getAttribute('aria-hidden'), null, 'the window stayed hidden after the dialog closed');
  assert.ok(!host.inert, 'the window stayed blocked after the dialog closed');
});

// ---- AC-10 ----

test('FR-UIDS-028 AC-10: a window that is out comes back when the main tab turns to touch input or the phone layout', async () => {
  await render(h(Poppable));
  for (const query of [TOUCH_INPUT_QUERY, MOBILE_LAYOUT_QUERY]) {
    const popup = await popOut();
    assert.ok(popup.win.document.querySelector(PROBE), 'the window did not pop out');
    await setMedia(query, true);
    await settle();
    assert.ok(document.querySelector(PROBE), `the window stayed out after ${query} started to match`);
    assert.equal(popup.closes, 1);
    await setMedia(query, false);
  }
});

// ---- FR-MDE-036: taken out by a request, for a click in another browser window ----

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: a request made for a window takes it out, opened by the window that asked, state intact', async () => {
  await render(h(Poppable, {}));
  await type(document.querySelector('[data-testid="draft"]') as HTMLInputElement, 'half-written');
  const popup = fakePopup();
  let openerOpens = 0;
  const opener = { closed: false, open: () => { openerOpens += 1; return popup.win; } } as unknown as Window;
  await act(async () => { requestPopOut('probe', opener); });
  await act(async () => { await loaded(popup.win); });
  await settle();
  assert.equal(openerOpens, 1, 'the asking window opened the separate window');
  assert.equal(opens.length, 0, 'the main tab opened nothing');
  assert.equal((popup.win.document.querySelector('[data-testid="draft"]') as HTMLInputElement | null)?.value, 'half-written');
  assertAbsent(document.querySelector(PROBE), 'the window left the page');
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: a window drawn after the request was made takes it when it appears', async () => {
  const popup = fakePopup();
  const opener = { closed: false, open: () => popup.win } as unknown as Window;
  await act(async () => { requestPopOut('probe', opener); });
  await render(h(Poppable, {}));
  await act(async () => { await loaded(popup.win); });
  await settle();
  assert.ok(popup.win.document.querySelector(PROBE), 'the new window went straight out');
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: with touch input a request takes nothing out', async () => {
  await setMedia(TOUCH_INPUT_QUERY, true);
  await render(h(Poppable, {}));
  let openerOpens = 0;
  const opener = { closed: false, open: () => { openerOpens += 1; return null; } } as unknown as Window;
  await act(async () => { requestPopOut('probe', opener); });
  await settle();
  assert.equal(openerOpens, 0);
  assert.ok(document.querySelector(PROBE), 'the window stays in the page');
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: the separate window the user last pressed or typed in is where a request was made; a press in the page answers none', async () => {
  await render(h(Poppable, {}));
  assert.equal(actedInPoppedWindow(), null, 'nothing is out');
  const popup = await popOut();
  assert.equal(actedInPoppedWindow(), null, 'the button was pressed in the page');
  await pointerDown(popup.win.document.querySelector(PROBE));
  assert.equal(actedInPoppedWindow()?.id, 'probe');
  await pointerDown(document.body);
  assert.equal(actedInPoppedWindow(), null, 'a press in the page');
  await keyDown(popup.win.document.querySelector(PROBE) as Element, 'Enter');
  assert.equal(actedInPoppedWindow()?.id, 'probe', 'a key counts as a press does');
  await click(popup.win.document.querySelector(DOCK));
  assert.equal(actedInPoppedWindow(), null, 'a window that came back is no longer a separate window');
});

// @req FR-MDE-036 AC-11
test('FR-MDE-036 AC-11: a request the browser refuses leaves the window in the page with the pop-up notice', async () => {
  await render(h(Poppable, {}));
  const opener = { closed: false, open: () => null } as unknown as Window;
  await act(async () => { requestPopOut('probe', opener); });
  await settle();
  assert.ok(document.querySelector(PROBE), 'the window stays in the page');
  assert.match(document.body.textContent ?? '', /Allow pop-ups for this site/);
});

// @req FR-MDE-036 AC-11
test('FR-MDE-036 AC-11: the host is told when a request was not carried out, and not when the window went out', async () => {
  let refused = 0;
  const Host = () => h(WindowDialog, {
    dialogId: 'popout-refused', title: 'Probe', mode: 'modeless', defaultRect: RECT,
    minSize: { width: 300, height: 200 }, onClose: () => undefined, persistGeometry: false,
    popout: { id: 'refusable', titleKey: 'messenger.title' }, onPopOutRefused: () => { refused += 1; },
    children: h('p', { 'data-testid': 'refusable-body' }, 'body'),
  });
  await render(h(Host, {}));
  await act(async () => { requestPopOut('refusable', { closed: false, open: () => null } as unknown as Window); });
  await settle();
  assert.equal(refused, 1, 'refused by the browser');
  // A request that waited too long is dropped; the window is shown in the page all the same.
  await act(async () => { requestPopOut('refusable', { closed: false, open: () => null } as unknown as Window, 0); });
  await settle();
  assert.equal(refused, 2, 'dropped');
  const popup = fakePopup();
  await act(async () => { requestPopOut('refusable', { closed: false, open: () => popup.win } as unknown as Window); });
  await act(async () => { await loaded(popup.win); });
  await settle();
  assert.equal(refused, 2, 'carried out: nothing to tell');
  assert.ok(popup.win.document.querySelector('[data-testid="refusable-body"]'));
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: under the double effect run of development the separate window opened for a request stays open', async () => {
  await render(h(React.StrictMode, null, h(Poppable, {})));
  const popup = fakePopup();
  let openerOpens = 0;
  const opener = { closed: false, open: () => { openerOpens += 1; return popup.win; } } as unknown as Window;
  await act(async () => { requestPopOut('probe', opener); });
  await act(async () => { await loaded(popup.win); });
  await settle();
  assert.equal(openerOpens, 1);
  assert.equal(popup.closes, 0, 'not closed by the effect teardown');
  assert.ok(popup.win.document.querySelector(PROBE), 'the window is out');
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: a window mounted under the double effect run takes a request made before it', async () => {
  const popup = fakePopup();
  const opener = { closed: false, open: () => popup.win } as unknown as Window;
  await act(async () => { requestPopOut('probe', opener); });
  await render(h(React.StrictMode, null, h(Poppable, {})));
  await act(async () => { await loaded(popup.win); });
  await settle();
  assert.equal(popup.closes, 0);
  assert.ok(popup.win.document.querySelector(PROBE));
});
