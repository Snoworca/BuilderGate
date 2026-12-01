// FR-MDE-036: the editor window taken out into a separate browser window, rendered under jsdom
// (test:unit:editor-window-dom). A second jsdom window stands in for the separate one. An image
// tab is in front, so no code editor has to be drawn.
// @req FR-MDE-036
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
globalThis.fetch = (async () => new Response(JSON.stringify({ path: '/w/d', entries: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
const g = globalThis as unknown as Record<string, unknown>;
if (typeof URL.createObjectURL !== 'function') {
  (URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:test';
  (URL as unknown as Record<string, unknown>).revokeObjectURL = () => undefined;
}
class NoObserver { observe() {} unobserve() {} disconnect() {} }
g.ResizeObserver ??= NoObserver;
(view() as unknown as Record<string, unknown>).ResizeObserver ??= g.ResizeObserver;
(Element.prototype as unknown as Record<string, unknown>).scrollIntoView ??= () => undefined;

const React = await import('react');
const { act } = React;
mock.module('../../src/components/editor/EditorFileTreePane.tsx', {
  namedExports: { EditorFileTreePane: () => React.createElement('div', { className: 'editor-tree-pane' }) },
});
const { createRoot } = await import('react-dom/client');
const { EditorWindow } = await import('../../src/components/editor/EditorWindow.tsx');
type EditorWindowTab = import('../../src/components/editor/EditorWindow.tsx').EditorWindowTab;

// ---- the separate window ----
const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';
function fakePopup(): View {
  const win = new JSDOM(POPOUT_PAGE, { url: 'https://localhost:2222/popout.html', pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  win.close = () => { closed = true; };
  win.focus = () => undefined;
  (win as unknown as Record<string, unknown>).ResizeObserver = NoObserver;
  return win;
}
let nextPopup: View | null = null;
view().open = (() => nextPopup) as View['open'];
function loaded(win: View): Promise<void> {
  if (win.document.readyState === 'complete') return Promise.resolve();
  return new Promise((resolve) => { win.addEventListener('load', () => resolve(), { once: true }); });
}

const image = () => ({ status: 'ready' as const, blob: new Blob([new Uint8Array(4)], { type: 'image/png' }), size: 4 });
const TAB: EditorWindowTab = { filePath: '/w/d/a.png', tabId: 'tab-1', bodyAtOpen: '', encoding: 'utf-8', image: image(), dirty: false };

function props(hidden: boolean) {
  return {
    workspaceId: 'ws-popout',
    tabs: [TAB],
    activeFilePath: TAB.filePath,
    onSelectTab: () => {},
    onCloseTab: () => {},
    onNavigateImage: () => {},
    rect: { x: 0, y: 0, width: 900, height: 600 },
    onRectChange: () => {},
    placeable: true,
    hidden,
    resolveTabSession: () => 's1',
    writeFile: async () => ({ success: true }),
    maximized: false,
    onToggleMaximize: () => {},
    onMinimize: () => {},
    onDirtyChange: () => {},
    resolveTabCwd: () => '/w/d',
    onOpenFile: () => {},
    onReloadDocument: async () => 'skipped' as const,
    onNotice: () => {},
  };
}

const mounted = new Set<() => Promise<void>>();
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
test.afterEach(async () => {
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  for (const cleanup of [...mounted]) await cleanup();
  localStorage.clear();
  nextPopup = null;
});

async function render(hidden = false) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(EditorWindow, props(hidden))); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return {
    rerender: async (nextHidden: boolean) => {
      await act(async () => { root.render(React.createElement(EditorWindow, props(nextHidden))); });
      await settle();
    },
  };
}

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
}

async function popOut(): Promise<View> {
  const popup = fakePopup();
  nextPopup = popup;
  await click(document.querySelector('[aria-label="Open in a separate window"]'));
  await act(async () => { await loaded(popup); });
  await settle();
  return popup;
}

const SURFACE = '.editor-window-surface';
const shown = (doc: Document) => {
  const frame = doc.querySelector<HTMLElement>(`${SURFACE}`)?.closest<HTMLElement>('.window-dialog');
  return frame !== null && frame !== undefined && frame.style.display !== 'none';
};
const count = (doc: Document, selector: string) => doc.querySelectorAll(`${SURFACE} ${selector}`).length;

// @req FR-MDE-036 AC-1 AC-3
test('FR-MDE-036 AC-1 AC-3: the editor window goes out through its title bar button, and out it shows neither maximize nor minimize', async () => {
  await render();
  assert.equal(count(document, '[aria-label="Open in a separate window"]'), 1);
  assert.equal(count(document, '[aria-label="Maximize"]'), 1);
  assert.equal(count(document, '[aria-label="Minimize"]'), 1);
  const popup = await popOut();
  assert.equal(popup.document.querySelectorAll(SURFACE).length, 1, 'the window is in the separate window');
  assert.equal(document.querySelectorAll(SURFACE).length, 0, 'and no longer in the page');
  assert.equal(popup.document.title, 'Editor');
  assert.equal(count(popup.document, '[aria-label="Maximize"]'), 0);
  assert.equal(count(popup.document, '[aria-label="Minimize"]'), 0);
  assert.equal(count(popup.document, '[aria-label="Save"]'), 1, 'the other title bar buttons stay');
  await click(popup.document.querySelector('[aria-label="Return to page"]'));
  assert.equal(count(document, '[aria-label="Maximize"]'), 1, 'back in the page the placement buttons return');
  assert.equal(count(document, '[aria-label="Minimize"]'), 1);
});

// @req FR-MDE-036 AC-2
test('FR-MDE-036 AC-2: out, the window stays on screen when its workspace stops being the active one; in the page it is hidden', async () => {
  const mount = await render();
  const popup = await popOut();
  await mount.rerender(true);
  assert.equal(shown(popup.document), true, 'another workspace being active does not hide a window that is out');
  await click(popup.document.querySelector('[aria-label="Return to page"]'));
  assert.equal(shown(document), false, 'back in the page it follows the page again');
  await mount.rerender(false);
  assert.equal(shown(document), true);
});

// @req FR-MDE-036 AC-4
test('FR-MDE-036 AC-4: the window menu opened in the separate window is drawn there', async () => {
  await render();
  const popup = await popOut();
  const bar = popup.document.querySelector('.editor-tab-bar-host');
  assert.ok(bar);
  await act(async () => { bar.dispatchEvent(new popup.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30 })); });
  await settle();
  assert.equal(popup.document.querySelectorAll('.context-menu').length, 1, 'a node of the separate window is recognised as an element');
  assert.equal(document.querySelectorAll('.context-menu').length, 0);
});
