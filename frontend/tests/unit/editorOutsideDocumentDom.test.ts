// FR-MDE-035 (#320): the editor window with a document from outside the session folder in front, rendered
// under jsdom (test:unit:editor-window-dom). The file tree lists the session folder, so while such a
// document -- or one from another worktree -- is in front the window hides the tree and its splitter,
// disables the toggle and the window menu's 'File tree' item, and leaves the saved fold alone. An
// outside image asks for no folder listing. Every server call goes through a recording fetch.
// docs/design/mobile-header-and-outside-files.html.
// @req FR-MDE-035
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

// ---- every request the window makes is recorded; a folder listing answers empty ----
const requests: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  requests.push(url);
  if (/\/files(\?|$)/u.test(url)) {
    return new Response(JSON.stringify({ path: '/w/d', entries: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;
const g = globalThis as unknown as Record<string, unknown>;
if (typeof URL.createObjectURL !== 'function') {
  (URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:test';
  (URL as unknown as Record<string, unknown>).revokeObjectURL = () => undefined;
}
g.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(document.defaultView as unknown as Record<string, unknown>).ResizeObserver ??= g.ResizeObserver;

(Element.prototype as unknown as Record<string, unknown>).scrollIntoView ??= () => undefined;

const React = await import('react');
const { act } = React;
// The real pane needs the WebSocket provider; this one draws only what the window decides: whether it
// is mounted and whether it is hidden. Listing requests from the window itself still reach fetch.
mock.module('../../src/components/editor/EditorFileTreePane.tsx', {
  namedExports: {
    EditorFileTreePane: ({ hidden }: { hidden: boolean }) =>
      React.createElement('div', { className: 'editor-tree-pane', style: hidden ? { display: 'none' } : {} }),
  },
});
const { createRoot } = await import('react-dom/client');
const { EditorWindow } = await import('../../src/components/editor/EditorWindow.tsx');
const { readEditorTreePaneState, saveEditorTreePaneState } = await import('../../src/hooks/windowStateStorage.ts');
type EditorWindowTab = import('../../src/components/editor/EditorWindow.tsx').EditorWindowTab;

const WORKSPACE = 'ws-outside';
const image = () => ({ status: 'ready' as const, blob: new Blob([new Uint8Array(4)], { type: 'image/png' }), size: 4 });
const INSIDE: EditorWindowTab = { filePath: '/w/d/a.png', tabId: 'tab-1', bodyAtOpen: '', encoding: 'utf-8', image: image(), dirty: false };
const OUTSIDE: EditorWindowTab = { filePath: '/srv/pics/b.png', tabId: 'tab-1', bodyAtOpen: '', encoding: 'utf-8', image: image(), outside: true, dirty: false };
const WORKTREE: EditorWindowTab = { filePath: '/w/d-1/c.png', tabId: 'tab-1', bodyAtOpen: '', encoding: 'utf-8', image: image(), worktree: 'd-1', dirty: false };

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  localStorage.clear();
  requests.length = 0;
});
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

function props(tabs: EditorWindowTab[], active: string) {
  return {
    workspaceId: WORKSPACE,
    tabs,
    activeFilePath: active,
    onSelectTab: () => {},
    onCloseTab: () => {},
    onNavigateImage: () => {},
    rect: { x: 0, y: 0, width: 900, height: 600 },
    onRectChange: () => {},
    placeable: true,
    hidden: false,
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

async function render(tabs: EditorWindowTab[], active: string) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(EditorWindow, props(tabs, active))); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return {
    rerender: async (nextActive: string) => {
      await act(async () => { root.render(React.createElement(EditorWindow, props(tabs, nextActive))); });
      await settle();
    },
  };
}

const pane = () => document.querySelector<HTMLElement>('.editor-tree-pane');
const paneVisible = () => { const node = pane(); return node !== null && node.style.display !== 'none'; };
const splitter = () => document.querySelector('.editor-tree-splitter');
/** The toggle of the document in front; the panels behind it are display: none. */
function frontToggle(active: string): HTMLButtonElement {
  const panel = [...document.querySelectorAll<HTMLElement>('.editor-document-panel')].find((node) => node.dataset.documentId === active);
  assert.ok(panel, `a panel for ${active}`);
  const button = panel.querySelector<HTMLButtonElement>('.editor-tree-toggle');
  assert.ok(button, 'the toolbar draws the file tree toggle');
  return button;
}
async function openWindowMenu(): Promise<HTMLElement> {
  const host = document.querySelector('.editor-tab-bar-host');
  assert.ok(host, 'the tab bar host');
  await act(async () => { host.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })); });
  await settle();
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], .context-menu-item')]
    .find((node) => node.textContent?.includes(en['editor.fileTree.label']));
  assert.ok(item, "the window menu has its 'File tree' item");
  return item;
}

// @req FR-MDE-035 AC-3
test('FR-MDE-035 AC-3: an outside document in front hides the open tree and its splitter and disables the toggle; the tree comes back with an inside one', async () => {
  saveEditorTreePaneState(WORKSPACE, { width: 240, collapsed: false });
  const view = await render([INSIDE, OUTSIDE], INSIDE.filePath);
  assert.equal(paneVisible(), true, 'control: the tree shows beside a document from the session folder');
  assert.ok(splitter(), 'control: with its splitter');
  assert.equal(frontToggle(INSIDE.filePath).disabled, false);

  await view.rerender(OUTSIDE.filePath);
  assert.equal(paneVisible(), false, 'no tree beside a document from outside the session folder');
  assert.equal(splitter(), null, 'no splitter either');
  const toggle = frontToggle(OUTSIDE.filePath);
  assert.equal(toggle.disabled, true);
  assert.equal(toggle.title, en['editor.fileTree.outsideSession'], 'the tooltip says why');

  await view.rerender(INSIDE.filePath);
  assert.equal(paneVisible(), true, 'the tree is back, still open');
  assert.equal(readEditorTreePaneState(WORKSPACE).collapsed, false, 'the saved fold never changed');
});

// @req FR-MDE-035 AC-3
test('FR-MDE-035 AC-3: a document from another worktree in front hides the tree as well', async () => {
  saveEditorTreePaneState(WORKSPACE, { width: 240, collapsed: false });
  await render([WORKTREE], WORKTREE.filePath);
  assert.equal(paneVisible(), false);
  assert.equal(frontToggle(WORKTREE.filePath).disabled, true);
});

// @req FR-MDE-035 AC-3
test("FR-MDE-035 AC-3: while an outside document is in front the window menu's 'File tree' item is disabled and choosing it neither folds nor saves the tree", async () => {
  saveEditorTreePaneState(WORKSPACE, { width: 240, collapsed: false });
  const view = await render([INSIDE, OUTSIDE], OUTSIDE.filePath);
  const item = await openWindowMenu();
  assert.ok(item.getAttribute('aria-disabled') === 'true' || item.classList.contains('disabled'), "the 'File tree' item is disabled");
  await act(async () => { item.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
  assert.equal(readEditorTreePaneState(WORKSPACE).collapsed, false, 'the saved fold is untouched');
  await view.rerender(INSIDE.filePath);
  assert.equal(paneVisible(), true, 'back on an inside document the tree is still open');
});

// @req FR-MDE-035 AC-4
test('FR-MDE-035 AC-4: an outside image asks for no folder listing; an image from the session folder does (control)', async () => {
  saveEditorTreePaneState(WORKSPACE, { width: 240, collapsed: true });
  await render([OUTSIDE], OUTSIDE.filePath);
  assert.deepEqual(requests.filter((url) => /\/files(\?|$)/u.test(url)), [], 'no listing for an outside image');
  for (const cleanup of [...mounted]) await cleanup();

  await render([INSIDE], INSIDE.filePath);
  assert.ok(requests.some((url) => url.includes('/files?path=' + encodeURIComponent('/w/d'))), 'the inside image lists its folder for previous and next');
});
