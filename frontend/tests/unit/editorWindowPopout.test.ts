// FR-MDE-036: the editor window taken out into a separate browser window, and following the
// window a file is opened in. The decisions are tested as values; that the editor's own code no
// longer assumes the main tab is tested from source, as the explorer's is (FR-FEX-034).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  decideEditorOpenPlacement,
  editorPlacementControls,
  editorPopoutId,
  isEditorWindowOffScreen,
} from '../../src/components/editor/editorWindowPopout.ts';

const source = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');
/** Comments removed, so a rule is neither tripped nor satisfied by prose. */
const code = (path: string) => source(path).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// @req FR-MDE-036 AC-1
test('FR-MDE-036 AC-1: each workspace\'s editor window has its own pop-out id, and the window asks for pop-out under it', () => {
  assert.equal(editorPopoutId('ws-1'), 'editor-window-ws-1');
  assert.notEqual(editorPopoutId('ws-1'), editorPopoutId('ws-10'));
  assert.match(code('components/editor/EditorWindow.tsx'), /popout=\{\{\s*id:\s*popoutId,\s*titleKey:\s*'editor\.window\.title'\s*\}\}/);
});

// @req FR-MDE-036 AC-2
test('FR-MDE-036 AC-2: a window that is out is on screen whatever the workspace or screen; in the page it follows hidden', () => {
  assert.equal(isEditorWindowOffScreen({ hidden: true, detached: false }), true);
  assert.equal(isEditorWindowOffScreen({ hidden: false, detached: false }), false);
  assert.equal(isEditorWindowOffScreen({ hidden: true, detached: true }), false, 'out: another workspace being active does not hide it');
  assert.equal(isEditorWindowOffScreen({ hidden: false, detached: true }), false);
});

// @req FR-MDE-036 AC-2
test('FR-MDE-036 AC-2: selecting and closing a tab act on the window the document is in, not on the active workspace\'s', () => {
  const hook = code('hooks/useEditorWindows.ts');
  for (const name of ['closeDocument', 'selectDocument']) {
    const body = hook.slice(hook.indexOf(`const ${name} = useCallback(`));
    assert.match(body.slice(0, 400), /documentsRef\.current\.find\(document => document\.filePath === filePath\)\?\.workspaceId \?\? activeWorkspaceId/, name);
  }
  const bulk = hook.slice(hook.indexOf('const closeDocuments = useCallback('));
  assert.match(bulk.slice(0, 400), /document\.filePath === filePaths\[0\]\)\?\.workspaceId \?\? activeWorkspaceId/);
});

// @req FR-MDE-036 AC-2
test('FR-MDE-036 AC-2: tabs changed in a window that is out are stored under that window\'s workspace, also while another is active', () => {
  const hook = code('hooks/useEditorWindows.ts');
  assert.match(hook, /for \(const workspaceId of restoreStartedRef\.current\) \{/);
  assert.match(hook, /if \(workspaceId === activeWorkspaceId\) saveWindows\(records\);\s*else saveWindowStateForWorkspace\(workspaceId, records\);/);
});

// @req FR-MDE-036 AC-8
test('FR-MDE-036 AC-8: choosing an open document in the path menu goes to the window that holds it', () => {
  const hook = code('hooks/useEditorWindows.ts');
  assert.match(hook, /reviveByPath\(selection\.filePath, documentsRef\.current\.find\(document => document\.filePath === selection\.filePath\)\?\.workspaceId\)/);
});

// @req FR-MDE-036 AC-5
test('FR-MDE-036 AC-5: whether the editor is seen is read from the document it is in, and read again when it changes document', () => {
  const win = code('components/editor/EditorWindow.tsx');
  assert.match(win, /useState\(\(\) => owner\.document\.visibilityState !== 'hidden'\)/);
  assert.match(win, /ownerDocument\.addEventListener\('visibilitychange', onVisibility\);\s*return \(\) => ownerDocument\.removeEventListener\('visibilitychange', onVisibility\);\s*\}, \[owner\]\);/);
});

// @req FR-MDE-036 AC-3
test('FR-MDE-036 AC-3: out, the title bar has neither the maximize toggle nor minimize', () => {
  assert.deepEqual(editorPlacementControls({ detached: false, isMobile: false }), { showMaximizeToggle: true, showMinimize: true });
  assert.deepEqual(editorPlacementControls({ detached: true, isMobile: false }), { showMaximizeToggle: false, showMinimize: false });
});

test('FR-UIDS-033 AC-3: in the mobile layout the editor has no maximize toggle, as the file explorer has none, so a title double click changes nothing', () => {
  assert.deepEqual(editorPlacementControls({ detached: false, isMobile: true }), { showMaximizeToggle: false, showMinimize: true });
  assert.deepEqual(editorPlacementControls({ detached: true, isMobile: true }), { showMaximizeToggle: false, showMinimize: false });
});

// @req FR-MDE-036 AC-6 AC-7 AC-8
test('FR-MDE-036 AC-6 AC-7 AC-8: where the editor window goes when a file is opened', () => {
  // In the page (or not there yet), opened from the page: nothing moves.
  assert.equal(decideEditorOpenPlacement({ editorOut: false, openedFromSeparateWindow: false }), 'stay');
  // In the page (or not there yet), opened from a separate window: the window goes out.
  assert.equal(decideEditorOpenPlacement({ editorOut: false, openedFromSeparateWindow: true }), 'pop-out');
  // Out already: it stays out and comes forward, wherever the file was opened.
  assert.equal(decideEditorOpenPlacement({ editorOut: true, openedFromSeparateWindow: false }), 'focus-out');
  assert.equal(decideEditorOpenPlacement({ editorOut: true, openedFromSeparateWindow: true }), 'focus-out');
});

// @req FR-MDE-036 AC-6
test('FR-MDE-036 AC-6: opening a file reads which separate window was acted in, and passes it to both the open and the revive', () => {
  const hook = code('hooks/useEditorWindows.ts');
  const open = hook.slice(hook.indexOf('const openDocument = useCallback('));
  const body = open.slice(0, open.indexOf('}, [openWindow, reviveByPath]);'));
  assert.match(body, /const from = origin === 'page' \? null : actedInPoppedWindow\(\);/);
  assert.match(body, /reviveByPath\(key, existing\.workspaceId, from\)/);
  assert.match(body, /openWindow\(key, tabId, from\)/);
  // An agent's request (the MCP editor tools) follows no window the user is in.
  assert.match(hook, /openDocument\(step\.filePath, step\.tabId, step\.view, 'page'\)/);
});

// @req FR-MDE-036 AC-10
test('FR-MDE-036 AC-10: a file opened from a separate window goes into the editor window of its terminal\'s workspace; from the page, the active one\'s', () => {
  const hook = code('hooks/useEditorWindows.ts');
  const add = hook.slice(hook.indexOf('const addWindow = useCallback('));
  assert.match(add.slice(0, 600), /const workspaceId = \(from === null \? undefined : tabsRef\.current\.find\(tab => tab\.id === tabId\)\?\.workspaceId\) \?\? activeWorkspaceId;/);
});

// @req FR-MDE-036 AC-7
test('FR-MDE-036 AC-7: a window that goes out, or is out, leaves the main tab on the workspace and screen it shows', () => {
  const hook = code('hooks/useEditorWindows.ts');
  const revive = hook.slice(hook.indexOf('const reviveByPath = useCallback('));
  const body = revive.slice(0, revive.indexOf('raiseDialogById('));
  assert.match(body, /const out = placeEditorWindow\(workspaceId, from\);/);
  assert.match(body, /if \(!out\) setScreen\('workspace'\);/);
  assert.match(body, /if \(!out && workspaceId !== activeWorkspaceId\) \{\s*setActiveWorkspaceId\(workspaceId\);/);
});

// @req FR-UIDS-032 AC-4 AC-5
test('FR-UIDS-032 AC-4 AC-5: a tray row brings the editor window back into the page; opening a file never does', () => {
  const hook = code('hooks/useEditorWindows.ts');
  const tray = hook.slice(hook.indexOf('const trayItems = useMemo'));
  assert.match(tray.slice(0, tray.indexOf('[')+1200), /returnToPage\(editorPopoutId\(entry\.workspaceId\)\);\s*reviveByPath\(entry\.filePath, entry\.workspaceId\);/);
  assert.equal((hook.match(/returnToPage\(/g) ?? []).length, 1, 'the tray is the only place that brings the editor window back');
});

const EDITOR_SOURCES = [
  'components/editor/EditorWindow.tsx',
  'components/editor/EditorDocumentPanel.tsx',
  'components/editor/EditorDocumentToolbar.tsx',
  'components/editor/EditorFileTreePane.tsx',
  'components/editor/ImageFileViewer.tsx',
  'components/editor/HtmlFileTab.tsx',
];

// @req FR-MDE-036 AC-4
test('FR-MDE-036 AC-4: the editor window\'s own code asks the window it is drawn in, not the main tab', () => {
  for (const path of EDITOR_SOURCES) {
    const text = code(path);
    assert.doesNotMatch(text, /instanceof (Element|HTMLElement|Node)\b/, `${path}: instanceof answers no for a node of another window`);
    assert.doesNotMatch(text, /(^|[^.\w])document\.(activeElement|addEventListener|removeEventListener|elementFromPoint|visibilityState|querySelector)/m, `${path}: the main tab's document`);
    assert.doesNotMatch(text, /(^|[^.\w])(requestAnimationFrame|cancelAnimationFrame)\(/m, `${path}: the main tab's frames`);
    assert.doesNotMatch(text, /new ResizeObserver\(/, `${path}: the main tab's size observer`);
    assert.doesNotMatch(text, /(^|[^.\w])navigator\.clipboard/m, `${path}: the main tab's clipboard`);
    assert.doesNotMatch(text, /(^|[^.\w])window\.(getSelection|open)\(/m, `${path}: the main tab's selection or window.open`);
  }
});

// @req FR-MDE-036 AC-4
test('FR-MDE-036 AC-4: the markdown editor hears the pointer release, draws its table menu and takes its frames in the window it is in', () => {
  const preview = code('editor/vendor/atomic-editor/inline-preview.ts');
  assert.doesNotMatch(preview, /(^|[^.\w])window\.addEventListener\('pointer(up|cancel)'/m);
  assert.match(preview, /this\.view\.dom\.ownerDocument\.defaultView/);
  const table = code('editor/vendor/atomic-editor/table-widget.ts');
  assert.doesNotMatch(table, /(^|[^.\w])document\.(body\.appendChild|addEventListener|removeEventListener|createRange)\(/m);
  assert.doesNotMatch(table, /(^|[^.\w])window\.(getSelection|innerWidth|innerHeight)/m);
  assert.doesNotMatch(table, /(^|[^.\w])requestAnimationFrame\(/m);
});

// @req FR-MDE-036 AC-4
test('FR-MDE-036 AC-4: editors that changed document are pointed at it and measured again', () => {
  const follow = code('components/editor/editorViewDocument.ts');
  assert.match(follow, /view\.setRoot\(ownerDocument\)/);
  assert.match(follow, /view\.requestMeasure\(\)/);
  const win = code('components/editor/EditorWindow.tsx');
  assert.match(win, /followDocument\(documents, owner\.document\)/);
  assert.match(win, /new owner\.window\.ResizeObserver\(\(\) => remeasureEditors\(documents\)\)/);
});
