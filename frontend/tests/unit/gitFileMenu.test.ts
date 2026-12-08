// FR-GIT-021: the menu of a changed file's row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installCatalog } from '../../src/i18n/i18n.ts';
import { buildGitFileMenu, isOutsideFolder, nodePathOf, type GitFileMenuInput } from '../../src/components/Git/gitFileMenu.ts';
import type { ContextMenuItem } from '../../src/components/ContextMenu/ContextMenu.tsx';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
installCatalog('en', en);

const calls: string[] = [];
const base = (over: Partial<GitFileMenuInput> = {}): GitFileMenuInput => ({
  file: { path: 'src/a.ts', kind: 'M', binary: false }, worktree: true, absPath: 'D:/r/src/a.ts', outside: false, outsideAllowed: null, move: null,
  onOpenEditor: (p) => calls.push(`edit:${p}`), onShowDiff: () => calls.push('diff'), onCopy: (v) => calls.push(`copy:${v}`), onMove: (p) => calls.push(`move:${p}`),
  ...over,
});
const labels = (items: ContextMenuItem[]) => items.map((i) => ('separator' in i && i.separator ? '---' : `${i.label}${i.disabled ? ` [off: ${i.description}]` : ''}`));
const run = (items: ContextMenuItem[]) => { for (const i of items) if (!('separator' in i && i.separator) && !i.disabled) i.onClick?.(); };

test('FR-GIT-021 AC-2, AC-3, AC-7: open in the editor, show diff, copy both paths, and nothing that writes', () => {
  calls.length = 0;
  const items = buildGitFileMenu(base());
  assert.deepEqual(labels(items), ['Open in editor', 'Show diff', '---', 'Copy path (relative to the repository)', 'Copy full path']);
  run(items);
  assert.deepEqual(calls, ['edit:D:/r/src/a.ts', 'diff', 'copy:src/a.ts', 'copy:D:/r/src/a.ts']);
});

test('FR-GIT-021 AC-4: deleted, binary and special files cannot be opened, and say why', () => {
  assert.equal(labels(buildGitFileMenu(base({ file: { path: 'x', kind: 'D', binary: false } })))[0], 'Open in editor [off: The file is deleted]');
  assert.equal(labels(buildGitFileMenu(base({ file: { path: 'x.png', kind: 'M', binary: true } })))[0], 'Open in editor [off: Binary files cannot be opened in the editor]');
  assert.equal(labels(buildGitFileMenu(base({ file: { path: 'l', kind: 'T', binary: false } })))[0], 'Open in editor [off: Special files cannot be opened in the editor]');
});

test('FR-GIT-021 AC-4: an untracked folder row cannot open in the editor, and says why', () => {
  assert.equal(labels(buildGitFileMenu(base({ file: { path: 'newdir/', kind: '?', binary: false } })))[0], 'Open in editor [off: Folders cannot be opened in the editor]');
});

test('FR-GIT-023 AC-8, FR-GIT-020 AC-2: a nested repository row, which git lists with a trailing slash, leads to the node path', () => {
  assert.equal(nodePathOf('', 'tools/x/'), 'tools/x');
  assert.equal(nodePathOf('libs/a', 'inner/'), 'libs/a/inner');
  assert.equal(nodePathOf('', 'libs/a'), 'libs/a');
});

test('FR-GIT-021 AC-4: a file outside the session folder follows FR-MDE-035', () => {
  assert.equal(labels(buildGitFileMenu(base({ outside: true, outsideAllowed: true })))[0], 'Open in the editor, read only (outside the session folder)');
  assert.match(labels(buildGitFileMenu(base({ outside: true, outsideAllowed: false })))[0], /\[off: The file is outside the session folder, and opening such files is off in Settings\]/);
});

test('FR-GIT-021 AC-5: in a commit\'s files the item says it opens the working tree file', () => {
  assert.equal(labels(buildGitFileMenu(base({ worktree: false })))[0], 'Open the working tree file in the editor');
});

test('FR-GIT-021 AC-2, FR-GIT-020 AC-2, FR-GIT-023 AC-8: a submodule or nested repository row goes to its node instead', () => {
  calls.length = 0;
  const sub = buildGitFileMenu(base({ file: { path: 'libs/a', kind: 'M', binary: false, node: 'submodule' }, move: { path: 'libs/a', why: null } }));
  assert.equal(labels(sub)[0], 'Go to this submodule');
  (sub[0] as { onClick: () => void }).onClick();
  assert.deepEqual(calls, ['move:libs/a']);
  const nested = buildGitFileMenu(base({ file: { path: 'tools/x', kind: '?', binary: false, node: 'nested' }, move: { path: 'tools/x', why: 'gone away' } }));
  assert.equal(labels(nested)[0], 'Go to this repository [off: gone away]');
  assert.ok(!labels(nested).some((l) => l.startsWith('Open')));
});

test('FR-GIT-021 AC-4: outside means not under the session folder; a Windows path ignores case and slashes', () => {
  assert.equal(isOutsideFolder('D:/r/src/a.ts', 'D:\\r\\src'), false);
  assert.equal(isOutsideFolder('d:/R/Src/a.ts', 'D:/r/src/'), false);
  assert.equal(isOutsideFolder('D:/r/lib/a.ts', 'D:/r/src'), true);
  assert.equal(isOutsideFolder('D:/r/srcx/a.ts', 'D:/r/src'), true);
  assert.equal(isOutsideFolder('/home/u/r/a', '/home/u/R'), true);
  assert.equal(isOutsideFolder('/x/a', null), false);
});
