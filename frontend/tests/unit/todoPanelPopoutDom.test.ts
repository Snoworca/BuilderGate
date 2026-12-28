// FR-TODO-009: the to-do list taken out of the right-hand panel into a separate browser window and
// brought back, rendered under jsdom. A second jsdom window stands in for the separate one; it is its
// own realm, as a real separate window is. The socket and the to-do API are faked.
// @req FR-TODO-009
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
// The panel tells its dotted-tree svg apart from its rows by type.
for (const key of ['SVGElement', 'HTMLInputElement', 'HTMLButtonElement'] as const) {
  const value = (document.defaultView as unknown as Record<string, unknown>)[key];
  if ((globalThis as Record<string, unknown>)[key] === undefined) (globalThis as Record<string, unknown>)[key] = value;
}

mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status: 'connected', clientId: null }),
    useWebSocketActions: () => ({ registerAppEventHandler: () => () => undefined }),
  },
});

const todo = (id: number, parentId: number | null, title: string) => ({
  id, parentId, title, detail: '', done: false, order: id, createdAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z', author: null,
});
const items = [todo(1, null, 'Release'), todo(2, 1, 'Write notes')];
mock.module('../../src/services/api.ts', {
  namedExports: {
    todoApi: {
      list: async () => structuredClone(items),
      add: async () => todo(3, null, 'new'),
      move: async () => items[0],
      update: async () => items[0],
      remove: async () => undefined,
    },
  },
});

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { TodoButton, TodoPanel, TODO_WINDOW_WAIT_MS } = await import('../../src/components/Todo/TodoPanel.tsx');
// FR-UIDS-034: on a desktop the panel is drawn into the side panel dock, so the dock area is drawn beside it.
const { SideDockArea } = await import('../../src/components/sideDock/SideDockArea.tsx');
const { useResponsive } = await import('../../src/hooks/useResponsive.ts');
const { defaultSideDockLayout, setSideDockAreaWidth, sideDockStore } = await import('../../src/components/sideDock/sideDockModel.ts');
const { todoPanelMenuOption, todoPanelStore } = await import('../../src/components/Todo/todoPanelStore.ts');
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

interface FakePopup { win: View; closes: number; observed: Element[] }
const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';
/** The window before the pop-out page has replaced its first empty page. */
const BLANK_PAGE = '<html><head></head><body></body></html>';

function fakePopup(page = POPOUT_PAGE): FakePopup {
  const win = new JSDOM(page, { url: 'https://localhost:2222/popout.html', pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  const popup: FakePopup = { win, closes: 0, observed: [] };
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  win.close = () => { popup.closes += 1; closed = true; };
  win.focus = () => undefined;
  (win as unknown as Record<string, unknown>).ResizeObserver = class { observe(target: Element) { popup.observed.push(target); } unobserve() {} disconnect() {} };
  return popup;
}

let opens: string[] = [];
let nextPopup: FakePopup | null = null;
view().open = ((_url?: string | URL, _name?: string, features?: string) => {
  opens.push(String(features));
  return nextPopup?.win ?? null;
}) as View['open'];

// ---- rendering ----

const settle = async (ms = 20) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };
let unmount: (() => Promise<void>) | null = null;
/** What React could not render, which leaves the page empty in a browser. */
let uncaught: unknown[] = [];

/** As App draws it: the phone layout from the same media query the side panel dock reads. */
function ResponsiveTodoPanel() {
  return h(TodoPanel, { isMobile: useResponsive().isMobile });
}

async function renderTodo() {
  todoPanelStore.setOpen(true);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container, { onUncaughtError: (error) => { uncaught.push(error); } });
  await act(async () => {
    // A textarea stands in for a terminal, where the shortcut and the terminal menu are used.
    root.render(h('div', null, h('header', null, h(TodoButton)), h('textarea', { className: 'terminal-stand-in' }), h(SideDockArea, { side: 'right' }), h(ResponsiveTodoPanel)));
  });
  await settle();
  unmount = async () => { await act(async () => { root.unmount(); }); container.remove(); };
}

test.afterEach(async () => {
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  await act(async () => { todoPanelStore.setOpen(false); sideDockStore.update(() => defaultSideDockLayout()); });
  await unmount?.();
  unmount = null;
  for (const query of [...media.keys()]) await setMedia(query, false);
  opens = [];
  nextPopup = null;
  uncaught = [];
});

const OPEN = '[aria-label="Open in a separate window"]';
const DOCK = '[aria-label="Return to page"]';
/** The to-do panel of the side panel dock: its header (with the list's controls) and the list. */
const panelOf = (doc: Document) => doc.querySelector('[data-side-dock-panel="todo"]') ?? doc.querySelector('aside.todo-panel--mobile');
const treeOf = (doc: Document) => doc.querySelector('[role="tree"]');
const headerButton = () => document.querySelector<HTMLButtonElement>('header button');

/** Never hand a rendered node to assert.equal: its fiber keys reach the whole tree. */
function assertAbsent(element: Element | null | undefined, message: string): void {
  assert.ok(element === null || element === undefined, `${message} (found: ${JSON.stringify(element?.textContent ?? '')})`);
}

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  const win = element.ownerDocument.defaultView as View;
  // A press comes before the click, as in a browser.
  const Pointer = (win as unknown as { PointerEvent?: typeof MouseEvent }).PointerEvent ?? win.MouseEvent;
  await act(async () => {
    element.dispatchEvent(new Pointer('pointerdown', { bubbles: true, cancelable: true }));
    element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await settle();
}

function loaded(win: View): Promise<void> {
  if (win.document.readyState === 'complete') return Promise.resolve();
  return new Promise((resolve) => { win.addEventListener('load', () => resolve(), { once: true }); });
}

async function popOut(): Promise<FakePopup> {
  const popup = fakePopup();
  nextPopup = popup;
  await click(panelOf(document)?.querySelector(OPEN));
  await act(async () => { await loaded(popup.win); });
  await settle();
  return popup;
}

// @req FR-TODO-009 AC-1 AC-2
test('FR-TODO-009 AC-1, AC-2: the open button sits left of Close and takes the list out into a separate window', async () => {
  await renderTodo();
  const header = panelOf(document)?.querySelector('.side-dock-panel-header');
  const buttons = Array.from(header?.querySelectorAll('button') ?? []);
  const openAt = buttons.findIndex((button) => button.matches(OPEN));
  assert.ok(openAt >= 0, 'the panel header has the pop-out button');
  assert.equal(buttons[openAt + 1]?.getAttribute('aria-label'), en['todo.close'], 'right before Close');
  assert.equal(buttons[openAt].getAttribute('title'), en['dialog.popout.open']);

  const popup = await popOut();
  assert.equal(opens.length, 1, 'one separate window');
  assert.match(opens[0], new RegExp('width=' + sideDockStore.getState().areas.right.width), 'it opens at the panel width');
  assertAbsent(panelOf(document), 'the right-hand panel left the page');
  assertAbsent(treeOf(document), 'the page holds no list');
  const tree = treeOf(popup.win.document);
  assert.ok(tree, 'the list is in the separate window');
  assert.ok((tree.textContent ?? '').includes('Release'), 'its entries are there');
  assert.ok(popup.win.document.querySelector(DOCK), 'the separate window offers Return to page');
  assertAbsent(popup.win.document.querySelector(OPEN), 'and not the open button');
  assertAbsent(popup.win.document.querySelector('.todo-panel__resize'), 'no width handle in the separate window');

  // AC-2: a menu opened there is drawn there.
  const row = popup.win.document.querySelector('.todo-row');
  assert.ok(row);
  await act(async () => { row.dispatchEvent(new popup.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
  await settle();
  assert.ok(popup.win.document.querySelector('.context-menu'), 'the row menu is in the separate window');
  assertAbsent(document.querySelector('.context-menu'), 'not in the page');
});

// @req FR-TODO-009 AC-1
test('FR-TODO-009 AC-1: while the separate window loads, the list is not shown floating in the page', async () => {
  await renderTodo();
  const popup = fakePopup(BLANK_PAGE);
  nextPopup = popup;
  await click(panelOf(document)?.querySelector(OPEN));
  assertAbsent(panelOf(document), 'the panel is gone at once');
  const pending = document.querySelector('.todo-window');
  assert.ok(pending, 'the window waits in the page for its separate window');
  assert.ok(pending.classList.contains('todo-window--pending'), 'marked as waiting, which hides it');
  const css = readFileSync(new URL('../../src/components/Todo/TodoPanel.css', import.meta.url), 'utf8');
  assert.match(css, /:has\(\.todo-window--pending\)[^{]*\{[^}]*visibility:\s*hidden/, 'the waiting window is hidden');

  await act(async () => {
    popup.win.document.documentElement.setAttribute('data-popout', '');
    popup.win.dispatchEvent(new popup.win.Event('load'));
  });
  await settle();
  const out = popup.win.document.querySelector('.todo-window');
  assert.ok(out, 'the window is in the separate window');
  assert.equal(out.classList.contains('todo-window--pending'), false, 'and shown there');
});

// @req FR-TODO-009 AC-3 AC-8
test('FR-TODO-009 AC-3, AC-8: Return to page brings the list back to the panel, at its width, with the focus on the open button', async () => {
  await renderTodo();
  await act(async () => { sideDockStore.update((layout) => setSideDockAreaWidth(layout, 'right', 400)); });
  const popup = await popOut();
  await click(popup.win.document.querySelector(DOCK));
  const panel = panelOf(document);
  assert.ok(panel, 'the panel is back');
  assert.equal((panel.closest('.side-dock') as HTMLElement).style.width, '400px', 'at its width');
  assert.equal(popup.closes, 1, 'the separate window closed');
  assert.equal(todoPanelStore.getState().open, true);
  const open = panel.querySelector(OPEN);
  assert.ok(open !== null && document.activeElement === open, 'the focus is on the open button');
});

// @req FR-TODO-009 AC-3
test('FR-TODO-009 AC-3: closing the separate window brings the list back to the panel', async () => {
  await renderTodo();
  const popup = await popOut();
  await act(async () => {
    popup.win.close();
    popup.win.dispatchEvent(new popup.win.Event('pagehide'));
  });
  await settle();
  assert.ok(panelOf(document), 'the panel is back');
  assert.equal(todoPanelStore.getState().open, true);
});

// @req FR-TODO-009 AC-3 AC-4 AC-8
test('FR-TODO-009 AC-3, AC-4, AC-8: while out the header button says so, keeps the focus, and brings the list back', async () => {
  await renderTodo();
  const popup = await popOut();
  const button = headerButton();
  assert.ok(button);
  assert.equal(button.getAttribute('aria-label'), en['todo.buttonPoppedOut'], 'its name says the list is in a separate window');
  assert.equal(button.getAttribute('title'), en['todo.buttonPoppedOut']);
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.ok(button.querySelector('.todo-button__popped'), 'a mark beside the icon, not only a colour');
  assert.ok(document.activeElement === button, 'the focus left the vanished panel for the header button');

  await click(button);
  assert.ok(panelOf(document), 'the panel is back');
  assert.equal(popup.closes, 1, 'the separate window closed');
  assert.equal(todoPanelStore.getState().open, true, 'and the list stays open');
  assert.equal(headerButton()?.getAttribute('aria-label'), en['todo.button']);
  assertAbsent(headerButton()?.querySelector('.todo-button__popped'), 'the mark is gone');
  const open = panelOf(document)?.querySelector(OPEN);
  assert.ok(open !== null && open !== undefined && document.activeElement === open, 'docked from the header button, the focus goes to the open button');
});

// @req FR-TODO-009 AC-3
test('FR-TODO-009 AC-3: Close in the separate window closes the list; opening it again opens the panel', async () => {
  await renderTodo();
  const popup = await popOut();
  await click(popup.win.document.querySelector('.window-dialog-close'));
  assert.equal(todoPanelStore.getState().open, false, 'the list is closed');
  assert.equal(popup.closes, 1);
  assertAbsent(panelOf(document), 'no panel');
  await act(async () => { todoPanelStore.toggle(); });
  await settle();
  assert.ok(panelOf(document), 'the next open is the panel');
  assertAbsent(document.querySelector('.todo-window'), 'not a window');
});

// @req FR-TODO-009 AC-6
test('FR-TODO-009 AC-6: a touch device shows no open button and brings a list that is out back to the panel', async () => {
  await renderTodo();
  await popOut();
  await setMedia(TOUCH_INPUT_QUERY, true);
  await settle();
  const panel = panelOf(document);
  assert.ok(panel, 'the list came back to the panel');
  assertAbsent(panel.querySelector(OPEN), 'no open button on a touch device');
});

// @req FR-TODO-009 AC-7
test('FR-TODO-009 AC-7: a blocked pop-up leaves the panel in place with the notice', async () => {
  await renderTodo();
  nextPopup = null;
  await click(panelOf(document)?.querySelector(OPEN));
  const panel = panelOf(document);
  assert.ok(panel, 'the panel stays');
  assert.equal(todoPanelStore.getState().placement, 'panel');
  const notice = panel.querySelector('.ui-banner');
  assert.ok((panel.textContent ?? '').includes(en['dialog.popout.blocked']), 'the notice is in the panel');
  assert.ok(notice);
  const close = Array.from(panel.querySelectorAll('button')).find((button) => button.textContent === en['common.close']);
  await click(close);
  assert.equal((panelOf(document)?.textContent ?? '').includes(en['dialog.popout.blocked']), false, 'Close takes the notice away');
});

// @req FR-TODO-009 AC-2
test('FR-TODO-009 AC-2: out in the separate window the list is measured by that window, so its tree lines follow its size', async () => {
  await renderTodo();
  const popup = await popOut();
  const tree = treeOf(popup.win.document);
  assert.ok(tree);
  assert.ok(popup.observed.includes(tree), "the separate window's ResizeObserver watches the list");
});

// @req FR-TODO-009 AC-3
test('FR-TODO-009 AC-3: a separate window closed before its page arrived does not leave the list nowhere', async () => {
  assert.ok(TODO_WINDOW_WAIT_MS > 0 && TODO_WINDOW_WAIT_MS <= 5000, 'a bounded wait');
  await renderTodo();
  const popup = fakePopup(BLANK_PAGE);
  nextPopup = popup;
  await click(panelOf(document)?.querySelector(OPEN));
  assertAbsent(panelOf(document), 'out, waiting for the page');
  await act(async () => { popup.win.close(); });
  await settle(TODO_WINDOW_WAIT_MS + 700);
  assert.ok(panelOf(document), 'the list came back to the panel');
  assert.equal(todoPanelStore.getState().open, true);
  assert.equal(headerButton()?.getAttribute('aria-label'), en['todo.button']);
});

// @req FR-TODO-009 AC-6
test('FR-TODO-009 AC-6: the main tab turning into a phone brings a list that is out back', async () => {
  await renderTodo();
  const popup = await popOut();
  await setMedia(MOBILE_LAYOUT_QUERY, true);
  await settle();
  assert.ok(panelOf(document), 'the list came back');
  assert.equal(popup.closes, 1, 'the separate window closed');
});

// @req FR-TODO-009 AC-8
test('FR-TODO-009 AC-8: docked from the terminal by the shortcut or the menu, the focus stays in the terminal', async () => {
  await renderTodo();
  const terminal = document.querySelector<HTMLTextAreaElement>('.terminal-stand-in');
  assert.ok(terminal);
  for (const dock of ['shortcut', 'menu'] as const) {
    await popOut();
    await act(async () => {
      terminal.focus();
      terminal.dispatchEvent(new (view().KeyboardEvent)('keydown', { key: 't', code: 'KeyT', altKey: true, bubbles: true, cancelable: true }));
      if (dock === 'shortcut') todoPanelStore.toggle();
      else todoPanelMenuOption().onToggle();
    });
    await settle();
    assert.ok(panelOf(document), `docked by the ${dock}`);
    assert.ok(document.activeElement === terminal, `after the ${dock} the focus is still in the terminal`);
  }
});

// @req FR-TODO-009 AC-10
test('FR-TODO-009 AC-10: detaching and docking move the same list, with the entry being typed and the scroll position', async () => {
  await renderTodo();
  await click(panelOf(document)?.querySelector(`.side-dock-panel-header [aria-label="${en['todo.addCategory']}"]`));
  const input = document.querySelector<HTMLTextAreaElement>('.todo-row--new textarea');
  assert.ok(input, 'the new-entry box is open');
  const setValue = Object.getOwnPropertyDescriptor(view().HTMLTextAreaElement.prototype, 'value')?.set;
  await act(async () => {
    setValue?.call(input, 'half-typed');
    input.dispatchEvent(new (view().Event)('input', { bubbles: true }));
  });
  const list = treeOf(document) as HTMLElement;
  // jsdom lays nothing out; a list taller than its box, scrolled part of the way, as in a browser.
  Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 1000 });
  Object.defineProperty(list, 'clientHeight', { configurable: true, value: 200 });
  list.scrollTop = 40;

  const popup = await popOut();
  const outInput = popup.win.document.querySelector<HTMLTextAreaElement>('.todo-row--new textarea');
  assert.ok(outInput !== null && outInput === input, 'the same box went out, not a new one');
  assert.equal(outInput.value, 'half-typed');
  const outList = treeOf(popup.win.document);
  assert.ok(outList !== null && outList === list, 'the same list went out');
  assert.equal((outList as HTMLElement).scrollTop, 40, 'at the same scroll position');

  await click(popup.win.document.querySelector(DOCK));
  const back = document.querySelector<HTMLTextAreaElement>('.todo-row--new textarea');
  assert.ok(back !== null && back === input, 'the same box came back');
  assert.equal(back.value, 'half-typed');
  assert.ok(treeOf(document) === list, 'the same list came back');
  assert.equal(list.scrollTop, 40);
});

// @req FR-TODO-009 AC-11
test('FR-TODO-009 AC-11: in a separate window whose stylesheet has not arrived, the list update finishes', async (t) => {
  await renderTodo();
  const list = treeOf(document) as HTMLElement;
  // jsdom lays nothing out. In a browser the dotted-tree svg pushes the rows down by its own height while
  // it is in the flow, as it is in a document without the panel's stylesheet: the separate window, until
  // the stylesheet copied there has loaded. The page has its stylesheet.
  t.mock.method(view().HTMLElement.prototype, 'getBoundingClientRect', function rect(this: HTMLElement) {
    const svg = list.querySelector('.todo-tree-lines');
    const isMark = this.hasAttribute('data-todo-anchor');
    const inFlow = svg !== null && list.ownerDocument !== document
      && (svg.ownerDocument.defaultView as View).getComputedStyle(svg).position !== 'absolute';
    const top = isMark ? 8 + (inFlow ? Number(svg.getAttribute('height') ?? 0) : 0) : 0;
    const size = isMark ? 14 : 0;
    return { left: 0, right: size, top, bottom: top + size, width: size, height: size, x: 0, y: top, toJSON: () => null };
  });
  const popup = await popOut();
  assert.deepEqual(uncaught.map((error) => String(error).slice(0, 200)), [], 'every update finished');
  assert.ok(treeOf(popup.win.document), 'the list is in the separate window');
  assert.equal(popup.closes, 0, 'which stays open');
  assert.ok(document.querySelector('header button'), 'the page is still drawn');
});

// @req FR-TODO-009 AC-8
test('FR-TODO-009 AC-8: a press in a separate window closed before does not count for the next one', async () => {
  await renderTodo();
  const terminal = document.querySelector<HTMLTextAreaElement>('.terminal-stand-in');
  assert.ok(terminal);
  const first = await popOut();
  await click(first.win.document.querySelector('.todo-row'));
  await act(async () => {
    first.win.close();
    first.win.dispatchEvent(new first.win.Event('pagehide'));
  });
  await settle();
  assert.ok(panelOf(document), 'the first window gave the list back');

  // The next separate window never gets its page; the user went on in the terminal meanwhile.
  const second = fakePopup(BLANK_PAGE);
  nextPopup = second;
  await click(panelOf(document)?.querySelector(OPEN));
  assertAbsent(panelOf(document), 'out, waiting for the page');
  await act(async () => {
    terminal.focus();
    second.win.close();
  });
  await settle(TODO_WINDOW_WAIT_MS + 700);
  assert.ok(panelOf(document), 'the list came back to the panel');
  assert.ok(document.activeElement === terminal, 'the focus is still in the terminal');
});

// @req FR-UIDS-034 AC-5
test('FR-UIDS-034 AC-5: on a phone the to-do list is the same full-screen page as before, with no side panel dock', async () => {
  await setMedia(MOBILE_LAYOUT_QUERY, true);
  await renderTodo();
  const page = document.querySelector<HTMLElement>('aside.todo-panel.todo-panel--mobile');
  assert.ok(page, 'the phone page of the list');
  assert.equal(page.style.width, '', 'no width of a desktop panel');
  assert.ok(page.querySelector('.todo-panel__back'), 'with its Back button');
  assert.ok(page.querySelector('.todo-panel__header'), 'and its own header, as before');
  assertAbsent(document.querySelector('.side-dock'), 'no side panel dock');
  assertAbsent(document.querySelector('[data-side-dock-panel]'), 'no docked panel');
});
