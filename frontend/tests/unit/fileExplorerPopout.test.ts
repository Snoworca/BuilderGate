// FR-FEX-034: the file explorer window taken out into a separate browser window. The decisions
// are tested as values; that the window's own code no longer assumes the main tab is tested from
// source, as the other explorer wiring is (the explorer has no DOM harness).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { fileExplorerPopoutId, isFileExplorerOffScreen, resolveFileExplorerWindowLayout } from '../../src/components/fileExplorer/fileExplorerPlacement.ts';
import { isElementNode, isInputElementNode } from '../../src/components/popout/ownerDocument.ts';

const source = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');
/** Comments removed, so a rule is neither tripped nor satisfied by prose. */
const code = (path: string) => source(path).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// @req FR-FEX-034 AC-1
test('FR-FEX-034 AC-1: each workspace\'s explorer has its own pop-out id, and the window asks for pop-out under it', () => {
  assert.equal(fileExplorerPopoutId('ws-1'), 'file-explorer-ws-1');
  assert.notEqual(fileExplorerPopoutId('ws-1'), fileExplorerPopoutId('ws-10'));
  const win = code('components/fileExplorer/FileExplorerWindow.tsx');
  assert.match(win, /popout=\{\{\s*id:\s*popoutId,\s*titleKey:\s*'fileExplorer\.window\.title'\s*\}\}/);
});

// @req FR-FEX-034 AC-2
test('FR-FEX-034 AC-2: a window that is out is on screen whatever the workspace; in the page it follows hidden', () => {
  assert.equal(isFileExplorerOffScreen({ hidden: true, detached: false }), true);
  assert.equal(isFileExplorerOffScreen({ hidden: false, detached: false }), false);
  assert.equal(isFileExplorerOffScreen({ hidden: true, detached: true }), false, 'out: another workspace being active does not hide it');
  assert.equal(isFileExplorerOffScreen({ hidden: false, detached: true }), false);
});

// @req FR-FEX-034 AC-3
test('FR-FEX-034 AC-3: out, the title bar has neither the maximize toggle nor minimize; the stored placement is untouched', () => {
  assert.deepEqual(resolveFileExplorerWindowLayout({ isMobile: false, placement: 'floating' }), { fillsStage: false, movable: true, showMaximizeToggle: true, showMinimize: true });
  assert.deepEqual(resolveFileExplorerWindowLayout({ isMobile: false, placement: 'floating', detached: true }), { fillsStage: false, movable: true, showMaximizeToggle: false, showMinimize: false });
  const stage = resolveFileExplorerWindowLayout({ isMobile: false, placement: 'stage', detached: true });
  assert.equal(stage.fillsStage, true, 'a maximized window is still maximized when it comes back');
  assert.equal(stage.showMaximizeToggle, false);
  assert.equal(resolveFileExplorerWindowLayout({ isMobile: true, placement: 'floating' }).showMinimize, true);
});

// @req FR-FEX-034 AC-4
test('FR-FEX-034 AC-4: nodes of another window are told apart by what they are, not by the main tab\'s classes', () => {
  const other = new JSDOM('<!DOCTYPE html><body><div id="row"><input id="rename"></div></body>').window;
  const row = other.document.getElementById('row');
  const input = other.document.getElementById('rename');
  assert.equal(isElementNode(row), true);
  assert.equal(isInputElementNode(input), true);
  assert.equal(isInputElementNode(row), false);
  assert.equal(isInputElementNode(other.document.createTextNode('x')), false);
  assert.equal(isInputElementNode(null), false);
});

const EXPLORER_SOURCES = [
  'components/fileExplorer/FileExplorerWindow.tsx',
  'components/fileExplorer/FileListView.tsx',
  'components/fileExplorer/FileTreeView.tsx',
  'components/fileExplorer/FileExplorerWindowModal.tsx',
  'components/fileExplorer/FileInfoModal.tsx',
];

// @req FR-FEX-034 AC-4 AC-5
test('FR-FEX-034 AC-4 AC-5: the window\'s code does not test nodes with the main tab\'s classes', () => {
  for (const path of EXPLORER_SOURCES) {
    const found = code(path).match(/instanceof\s+(?:Element|HTMLElement|HTMLInputElement|Node)\b/g);
    assert.equal(found, null, `${path}: ${found?.join(', ')} answers no for a node drawn in a separate window`);
  }
});

// @req FR-FEX-034 AC-4 AC-6
test('FR-FEX-034 AC-4 AC-6: focus, text selection, frames and the clipboard are those of the window the explorer is in', () => {
  for (const path of EXPLORER_SOURCES) {
    const text = code(path);
    assert.equal(/(?<![.\w])document\.activeElement/.test(text), false, `${path}: the main tab's document.activeElement`);
    assert.equal(/(?<![.\w])window\.getSelection\(/.test(text), false, `${path}: the main tab's window.getSelection()`);
    assert.equal(/(?<![.\w])requestAnimationFrame\(/.test(text), false, `${path}: the main tab's requestAnimationFrame`);
    assert.equal(/copyTextToClipboard\(\s*\w+\s*\)/.test(text), false, `${path}: a copy with the main tab's clipboard`);
  }
  const win = code('components/fileExplorer/FileExplorerWindow.tsx');
  assert.equal(/(?<![.\w])document\.body\.appendChild\(badge\)/.test(win), false, 'the drag picture belongs to the document the drag starts in');
});

// @req FR-FEX-034 AC-6
test('FR-FEX-034 AC-6: a download starts in the separate window that has the focus, else in the page', () => {
  for (const path of ['components/fileExplorer/fileDownload.ts', 'components/fileExplorer/fileTransferRuntime.ts']) {
    assert.match(code(path), /focusedPopoutDocument\(\)\s*\?\?\s*document/, path);
  }
});

// @req FR-UIDS-032 AC-3
// FR-FEX-034 AC-7 said the separate window is brought forward. FR-UIDS-032 replaced that.
test('FR-UIDS-032 AC-3: opening or reviving an explorer that is out brings it back into the page', () => {
  const hook = code('hooks/useFileExplorerWindows.ts');
  const calls = hook.match(/returnToPage\(fileExplorerPopoutId\(workspaceId\)\)/g) ?? [];
  assert.ok(calls.length >= 2, `open and revive both bring the window back (found ${calls.length})`);
  assert.doesNotMatch(hook, /focusPoppedWindow/, 'neither only asks the browser to raise the separate window');
  // Reviving goes on to show the window's workspace: back in the page, it is seen only there.
  const revive = hook.slice(hook.indexOf('const reviveFileExplorer = useCallback('));
  assert.doesNotMatch(revive.slice(0, revive.indexOf('decideReviveFileExplorer(')), /return;/, 'no early return for a window that was out');
  // The header button is there on every screen: a window brought back from it is shown too.
  assert.match(hook, /if \(returnToPage\(fileExplorerPopoutId\(workspaceId\)\)\) showWorkspaceOf\(workspaceId\);/);
});
