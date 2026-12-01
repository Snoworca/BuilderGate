import { koCatalog } from './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decideDocumentAccess, isOutsideSessionFolder } from '../../src/components/editor/editorDocumentAccess.ts';
import { buildEditorWindowContextMenu, decidePaneAvailability, paneToggleLabelKey } from '../../src/components/editor/editorFileTreePaneModel.ts';
import { documentSaveBinding, loadDocument, planOpenDocument, type DocumentLoadDeps } from '../../src/hooks/editorDocumentLoad.ts';
import { createSvgSourceSession, initialSvgTabState, toSource } from '../../src/components/editor/svgTabModel.ts';
import { API_ERROR_KEYS } from '../../src/services/apiErrorMessages.ts';
import { isOutsideSessionFolderError } from '../../src/utils/editorFileMenu.ts';

// FR-MDE-035 (#320): a document the server read from outside the session folder (its read answer
// carries `outside: true`, SEC-FOP-003 AC-2) opens read-only and says which folder it came from; while
// it -- or a document from another worktree (SEC-FOP-002) -- is in front, the editor window draws no
// file tree. docs/design/mobile-header-and-outside-files.html.

const read = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;

function depsReading(file: { content: string; encoding?: string; outside?: true }, image: { outside?: true; worktree?: string } = {}): DocumentLoadDeps {
  return {
    readFile: async () => file,
    readImage: async () => ({ blob: new Blob([new Uint8Array(4)], { type: 'image/png' }), ...image }),
  };
}

// --- AC-2 ---------------------------------------------------------------------

// @req FR-MDE-035 AC-2
test('FR-MDE-035 AC-2: an outside document is read-only and its notice gives the reason and the folder', () => {
  const access = decideDocumentAccess('utf-8', undefined, '/srv/shared/docs');
  assert.equal(access.readOnly, true);
  assert.equal(access.notice, koCatalog['editor.access.outsideSession'].replace('{folder}', '/srv/shared/docs'));
  assert.ok(access.notice!.includes('/srv/shared/docs'));
  assert.deepEqual(decideDocumentAccess('utf-8'), { readOnly: false, notice: null }, 'inside the session folder: unchanged');
  assert.equal(decideDocumentAccess('unknown').notice, koCatalog['editor.access.notUtf8'], 'a non-UTF-8 file in the session folder: unchanged');
});

// @req FR-MDE-035 AC-2
test('FR-MDE-035 AC-2: a non-UTF-8 file from outside the session folder gives both reasons and still names its folder', () => {
  const access = decideDocumentAccess('unknown', undefined, '/srv/shared/docs');
  assert.equal(access.readOnly, true);
  assert.ok(access.notice!.includes(koCatalog['editor.access.notUtf8']), 'the encoding reason');
  assert.ok(access.notice!.includes(koCatalog['editor.access.outsideSession'].replace('{folder}', '/srv/shared/docs')), 'the outside reason with the folder');
});

// @req FR-MDE-035 AC-2
test('FR-MDE-035 AC-2: the load carries outside into the open record and the save binding is read-only', async () => {
  const loaded = await loadDocument({ filePath: '/srv/shared/docs/notes.md', sessionId: 's1' }, depsReading({ content: '# n', outside: true }));
  assert.equal(loaded.status, 'loaded');
  if (loaded.status !== 'loaded') return;
  const record = planOpenDocument({ filePath: '/srv/shared/docs/notes.md', tabId: 't1', workspaceId: 'w1', document: loaded.document });
  assert.equal(record.outside, true);
  assert.equal(documentSaveBinding(record).readOnly, true);

  const local = await loadDocument({ filePath: '/w/d/README.md', sessionId: 's1' }, depsReading({ content: '# r' }));
  assert.equal(local.status, 'loaded');
  if (local.status !== 'loaded') return;
  const localRecord = planOpenDocument({ filePath: '/w/d/README.md', tabId: 't1', workspaceId: 'w1', document: local.document });
  assert.equal('outside' in localRecord, false, 'no field for a document inside the session folder');
  assert.equal(documentSaveBinding(localRecord).readOnly, false);
});

// @req FR-MDE-035 AC-2
test('FR-MDE-035 AC-2: an outside SVG source is read-only and an edit writes nothing', async () => {
  const state = await toSource(initialSvgTabState(), { sessionId: 's1', filePath: '/srv/i.svg' }, {
    readFile: async () => ({ content: '<svg/>', encoding: 'utf-8', outside: true }),
  });
  assert.equal(state.source?.outside, true);
  const writes: string[] = [];
  const session = createSvgSourceSession({
    tabId: 'tab-1',
    filePath: '/srv/i.svg',
    source: state.source!,
    deps: {
      resolveTabSession: () => 'session-1',
      writeFile: async (_s: string, path: string) => { writes.push(path); return { success: true }; },
    },
  });
  assert.equal(session.access.readOnly, true);
  assert.ok(session.access.notice?.includes('/srv'), 'the notice names the folder');
  session.handleEditorText('<svg width="2"/>');
  await session.controller.save();
  assert.deepEqual(writes, []);
});

// @req FR-MDE-035 AC-2
test('FR-MDE-035 AC-2: the document panel hands the folder of an outside document to the access decision', () => {
  const panel = read('components/editor/EditorDocumentPanel.tsx');
  assert.match(panel, /decideDocumentAccess\(encoding, worktree, outside \? imageDirectoryOf\(filePath\) : undefined\)/u);
  assert.match(panel, /documentSaveBinding\(\{[^}]*\boutside\b[^}]*\}\)/u);
  assert.match(read('components/editor/EditorWindow.tsx'), /outside=\{tab\.outside\}/u);
});

// --- AC-3 ---------------------------------------------------------------------

// @req FR-MDE-035 AC-3
test('FR-MDE-035 AC-3: a document from outside the session folder or from another worktree counts as outside', () => {
  assert.equal(isOutsideSessionFolder({ outside: true }), true);
  assert.equal(isOutsideSessionFolder({ worktree: 'd-1' }), true);
  assert.equal(isOutsideSessionFolder({}), false);
});

// @req FR-MDE-035 AC-3
test('FR-MDE-035 AC-3: the tree is available only for a document in the session folder of a live session', () => {
  assert.equal(decidePaneAvailability({ sessionReady: true, documentOutside: false }), 'available');
  assert.equal(decidePaneAvailability({ sessionReady: true, documentOutside: true }), 'outside-session-folder');
  assert.equal(decidePaneAvailability({ sessionReady: false, documentOutside: true }), 'outside-session-folder');
  assert.equal(decidePaneAvailability({ sessionReady: false, documentOutside: false }), 'no-session');
  assert.equal(paneToggleLabelKey('available'), 'editor.fileTree.label');
  assert.equal(paneToggleLabelKey('no-session'), 'editor.fileTree.noSession');
  assert.equal(paneToggleLabelKey('outside-session-folder'), 'editor.fileTree.outsideSession');
  assert.equal(koCatalog['editor.fileTree.outsideSession'], '세션 폴더 밖의 파일에는 파일 탐색기가 없습니다');
});

// The window itself (tree hidden, toggle and menu item disabled, the fold kept) is rendered in
// editorOutsideDocumentDom.test.ts.

// @req FR-MDE-035 AC-3
test("FR-MDE-035 AC-3: the window menu's 'File tree' item is disabled while the tree cannot show, and enabled otherwise", () => {
  type MenuEntry = { disabled?: boolean; icon?: unknown };
  const [unavailable] = buildEditorWindowContextMenu({ paneOpen: false, paneAvailable: false, onTogglePane: () => {} }) as MenuEntry[];
  assert.equal(unavailable.disabled, true);
  assert.equal(unavailable.icon, undefined, 'no check mark over a tree that is not there');
  const [available] = buildEditorWindowContextMenu({ paneOpen: true, paneAvailable: true, onTogglePane: () => {} }) as MenuEntry[];
  assert.notEqual(available.disabled, true);
  assert.equal(available.icon, '✓');
});

// @req FR-MDE-035 AC-3
test('FR-MDE-035 AC-3: an image read from another worktree opens with that worktree, so its window shows no tree', async () => {
  const loaded = await loadDocument({ filePath: '/w/d-1/pixel.png', sessionId: 's1' }, depsReading({ content: '' }, { worktree: 'd-1' }));
  assert.equal(loaded.status, 'loaded');
  if (loaded.status !== 'loaded') return;
  const record = planOpenDocument({ filePath: '/w/d-1/pixel.png', tabId: 't1', workspaceId: 'w1', document: loaded.document });
  assert.equal(record.kind, 'image');
  assert.equal(record.worktree, 'd-1');
  assert.equal(isOutsideSessionFolder(record), true);
});

// --- AC-4 ---------------------------------------------------------------------

// @req FR-MDE-035 AC-4
test('FR-MDE-035 AC-4: an outside image opens with outside set and its panel lists no folder', async () => {
  const loaded = await loadDocument({ filePath: '/srv/pics/a.png', sessionId: 's1' }, depsReading({ content: '' }, { outside: true }));
  assert.equal(loaded.status, 'loaded');
  if (loaded.status !== 'loaded') return;
  const record = planOpenDocument({ filePath: '/srv/pics/a.png', tabId: 't1', workspaceId: 'w1', document: loaded.document });
  assert.equal(record.kind, 'image');
  assert.equal(record.outside, true);
  assert.equal(record.image?.status, 'ready');
  // That the panel then asks for no listing is rendered in editorOutsideDocumentDom.test.ts.
});

// @req FR-MDE-035 AC-4
test('FR-MDE-035 AC-4: fileApi.readImage reports the X-Outside-Session-Folder header', () => {
  const api = read('services/api.ts');
  assert.match(api, /res\.headers\.get\('X-Outside-Session-Folder'\) === '1'/u);
});

// --- AC-5 ---------------------------------------------------------------------

// @req FR-MDE-035 AC-5
test('FR-MDE-035 AC-5: OUTSIDE_SESSION_FOLDER is translated and tells the user which setting opens the file', () => {
  assert.equal(API_ERROR_KEYS.OUTSIDE_SESSION_FOLDER, 'apiError.OUTSIDE_SESSION_FOLDER');
  assert.match(en['apiError.OUTSIDE_SESSION_FOLDER'], /Open files outside the session folder/u);
  assert.match(koCatalog['apiError.OUTSIDE_SESSION_FOLDER'], /세션 폴더 밖의 파일도 열기/u);
  assert.match(koCatalog['apiError.OUTSIDE_SESSION_FOLDER'], /설정/u);
});

// @req FR-MDE-035 AC-5
test('FR-MDE-035 AC-5: a refused outside image does not open a tab; any other image failure still does', async () => {
  const refused = new Error('세션 폴더 밖의 파일입니다. (This file is outside the session folder.; OUTSIDE_SESSION_FOLDER)');
  assert.equal(isOutsideSessionFolderError(refused), true);
  assert.equal(isOutsideSessionFolderError(new Error('nope (PATH_TRAVERSAL)')), false);
  const deps = (error: Error): DocumentLoadDeps => ({ readFile: async () => ({ content: '' }), readImage: async () => { throw error; } });
  const outcome = await loadDocument({ filePath: '/srv/a.png', sessionId: 's1' }, deps(refused));
  assert.equal(outcome.status, 'error', 'the open is refused with the reason, no tab');
  const other = await loadDocument({ filePath: '/w/a.png', sessionId: 's1' }, deps(new Error('broken')));
  assert.equal(other.status, 'loaded', 'a broken image still opens with the reason inside it (FR-MDE-018)');
});
