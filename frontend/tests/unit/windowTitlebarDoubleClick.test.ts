// FR-UIDS-033: double-clicking the title bar of a window toggles maximize and restore. The judgment of a
// button or a drag lives in one shared module that the windows use through WindowDialog, which only reports the
// double click and holds no maximize state. Rendered under jsdom (test:unit:editor-window-dom).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { WindowDialog } = await import('../../src/components/dialog/WindowDialog.tsx');
/** Loaded per test, so a missing module fails the tests that need it and no other. */
const loadJudgment = async () => await import('../../src/components/dialog/titlebarDoubleClick.ts');

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const h = React.createElement;

const mounted = new Set<() => Promise<void>>();
async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
}
test.afterEach(async () => { for (const cleanup of [...mounted]) await cleanup(); view().localStorage.clear(); });

async function fire(element: Element | null, type: string, x: number, y: number) {
  assert.ok(element, 'nothing to ' + type);
  const Ctor = type === 'dblclick' ? view().MouseEvent : (view().PointerEvent ?? view().MouseEvent);
  await act(async () => { element.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 })); });
}

/** A press, then a double click, as a user's second click of a double click does. */
async function doubleClick(element: Element | null, from: [number, number], to: [number, number] = from) {
  await fire(element, 'pointerdown', from[0], from[1]);
  await fire(element, 'dblclick', to[0], to[1]);
}

let toggles = 0;
function Probe({ withHandler = true }: { withHandler?: boolean }) {
  return h(WindowDialog, {
    dialogId: 'titlebar-probe', title: 'Probe', mode: 'modeless', defaultRect: { x: 100, y: 60, width: 500, height: 400 },
    minSize: { width: 200, height: 120 }, onClose: () => undefined, showCloseButton: true, persistGeometry: false,
    titlebarActions: h('button', { type: 'button', 'data-testid': 'action' }, 'Act'),
    ...(withHandler ? { onTitlebarDoubleClick: () => { toggles += 1; } } : {}),
    children: h('p', null, 'body'),
  } as Parameters<typeof WindowDialog>[0]);
}

// @req FR-UIDS-033 AC-1
test('FR-UIDS-033 AC-1: a double click on the title text or the empty title bar reports one toggle each time', async () => {
  toggles = 0;
  await render(h(Probe));
  await doubleClick(document.querySelector('.window-dialog-title'), [150, 70]);
  assert.equal(toggles, 1, 'the title text');
  await doubleClick(document.querySelector('.window-dialog-titlebar'), [400, 70]);
  assert.equal(toggles, 2, 'the empty title bar');
});

// @req FR-UIDS-033 AC-2
test('FR-UIDS-033 AC-2: a double click on a title bar button, or after the press moved the window, changes nothing', async () => {
  toggles = 0;
  await render(h(Probe));
  await doubleClick(document.querySelector('[data-testid="action"]'), [300, 70]);
  await doubleClick(document.querySelector('.window-dialog-close'), [580, 70]);
  assert.equal(toggles, 0, 'buttons in the title bar');
  await doubleClick(document.querySelector('.window-dialog-title'), [150, 70], [190, 95]);
  assert.equal(toggles, 0, 'a press that dragged the window');
  await doubleClick(document.querySelector('.window-dialog-title'), [150, 70], [151, 71]);
  assert.equal(toggles, 1, 'a hand that shook by a pixel still double-clicked');
});

// @req FR-UIDS-033 AC-2 AC-3 AC-4
test('FR-UIDS-033 AC-2 AC-3 AC-4: one shared judgment refuses a button, a drag and a popped-out window', async () => {
  const { titlebarDoubleClickToggles, isTitlebarControl } = await loadJudgment();
  const at = { x: 10, y: 10 };
  assert.equal(titlebarDoubleClickToggles({ onControl: false, pressedAt: at, at, popped: false }), true);
  assert.equal(titlebarDoubleClickToggles({ onControl: true, pressedAt: at, at, popped: false }), false, 'on a button');
  assert.equal(titlebarDoubleClickToggles({ onControl: false, pressedAt: at, at: { x: 30, y: 10 }, popped: false }), false, 'dragged');
  assert.equal(titlebarDoubleClickToggles({ onControl: false, pressedAt: at, at, popped: true }), false, 'popped out');
  const bar = document.createElement('div');
  bar.className = 'window-dialog-titlebar';
  bar.innerHTML = '<h2>t</h2><button type="button"><svg><path d="M1 1"/></svg></button>';
  assert.equal(isTitlebarControl(bar.querySelector('h2')), false);
  assert.equal(isTitlebarControl(bar.querySelector('path')), true, 'the drawing inside a button is the button');
});

// @req FR-UIDS-033 AC-3
test('FR-UIDS-033 AC-3: a window whose host offers no toggle (the phone layout) reports nothing and does not break', async () => {
  toggles = 0;
  await render(h(Probe, { withHandler: false }));
  await doubleClick(document.querySelector('.window-dialog-title'), [150, 70]);
  assert.equal(toggles, 0);
});

// @req FR-UIDS-033 AC-1 AC-4
test('FR-UIDS-033 AC-1 AC-4: the editor and the file explorer hand their maximize toggle to the title bar double click, and WindowDialog holds no maximize state', () => {
  const dialog = readText('../../src/components/dialog/WindowDialog.tsx');
  const props = dialog.slice(dialog.indexOf('export interface WindowDialogHostProps'), dialog.indexOf('export function WindowDialog('));
  assert.doesNotMatch(props, /maximi[sz]/i, 'WindowDialog gains no maximize property');
  assert.match(props, /onTitlebarDoubleClick\?:/, 'WindowDialog reports the double click');
  assert.match(dialog, /from '\.\/titlebarDoubleClick(?:\.ts)?'/, 'WindowDialog uses the shared judgment');
  const editor = readText('../../src/components/editor/EditorWindow.tsx');
  assert.match(editor, /onTitlebarDoubleClick=\{placementControls\.showMaximizeToggle \? onToggleMaximize : undefined\}/);
  const explorer = readText('../../src/components/fileExplorer/FileExplorerWindow.tsx');
  assert.match(explorer, /onTitlebarDoubleClick=\{layout\.showMaximizeToggle \? \(\) => actions\.toggleMaximizeFileExplorer\(workspaceId\) : undefined\}/);
});
