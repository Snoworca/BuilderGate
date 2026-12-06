// FR-UIDS-033 AC-3: in the mobile layout (MOBILE_LAYOUT_QUERY, FR-UIDS-015) with a fine pointer, a double click on the
// editor title bar changes nothing. Rendered under jsdom with module mocks (test:unit:editor-window-dom).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const { MOBILE_LAYOUT_QUERY } = await import('../../src/utils/layoutMode.ts');
// The phone layout by width: a desktop browser 700 px wide with a mouse.
const mm = (query: string) => ({ matches: query === MOBILE_LAYOUT_QUERY, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
(globalThis as Record<string, unknown>).matchMedia = mm;
(window as unknown as Record<string, unknown>).matchMedia = mm;

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
globalThis.fetch = (async () => new Response(JSON.stringify({ path: '/w/d', entries: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
if (typeof URL.createObjectURL !== 'function') {
  (URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:test';
  (URL as unknown as Record<string, unknown>).revokeObjectURL = () => undefined;
}
(Element.prototype as unknown as Record<string, unknown>).scrollIntoView ??= () => undefined;
const React = await import('react');
const { act } = React;
mock.module('../../src/components/editor/EditorFileTreePane.tsx', {
  namedExports: { EditorFileTreePane: () => React.createElement('div', { className: 'editor-tree-pane' }) },
});
const { createRoot } = await import('react-dom/client');
const { EditorWindow } = await import('../../src/components/editor/EditorWindow.tsx');

const mounted: Array<() => Promise<void>> = [];
async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  mounted.push(async () => { await act(async () => { root.unmount(); }); container.remove(); });
}
test.afterEach(async () => { for (const c of mounted.splice(0)) await c(); localStorage.clear(); });

async function doubleClick(element: Element | null) {
  assert.ok(element, 'the title');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => {
    element.dispatchEvent(new (win.PointerEvent ?? win.MouseEvent)('pointerdown', { bubbles: true, cancelable: true, clientX: 200, clientY: 20 }));
    element.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 200, clientY: 20 }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
}

// @req FR-UIDS-033 AC-3
test('FR-UIDS-033 AC-3: the editor window in the mobile layout (App passes placeable={!isMobile}) does not toggle maximize on a title double click', async () => {
  assert.equal(window.matchMedia(MOBILE_LAYOUT_QUERY).matches, true, 'precondition: the mobile layout');
  let toggles = 0;
  const TAB = { filePath: '/w/d/a.png', tabId: 'tab-1', bodyAtOpen: '', encoding: 'utf-8', image: { status: 'ready' as const, blob: new Blob([new Uint8Array(4)], { type: 'image/png' }), size: 4 }, dirty: false };
  await render(React.createElement(EditorWindow, {
    workspaceId: 'ws-m', tabs: [TAB], activeFilePath: TAB.filePath, onSelectTab: () => {}, onCloseTab: () => {}, onNavigateImage: () => {},
    rect: { x: 0, y: 0, width: 700, height: 600 }, onRectChange: () => {}, placeable: false, hidden: false,
    resolveTabSession: () => 's1', writeFile: async () => ({ success: true }), maximized: false,
    onToggleMaximize: () => { toggles += 1; }, onMinimize: () => {}, onDirtyChange: () => {}, resolveTabCwd: () => '/w/d',
    onOpenFile: () => {}, onReloadDocument: async () => 'skipped' as const, onNotice: () => {},
  } as never));
  await doubleClick(document.querySelector('.editor-window-surface')?.closest('.window-dialog')?.querySelector('.window-dialog-title') ?? null);
  assert.equal(toggles, 0, 'a double click in the mobile layout toggled the editor placement ' + toggles + ' time(s)');
});

