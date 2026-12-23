import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  filterTerminalList,
  revealScrollLeft,
  tabShortName,
  terminalListStatus,
} from '../../src/components/Workspace/terminalListModel.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('FR-UIDS-024 AC-1: the short name is the basename of the current folder', () => {
  assert.equal(tabShortName({ name: 'irae@mac:~/Workspace/irae/BuilderGate', cwd: '/Users/irae/Workspace/irae/BuilderGate' }), 'BuilderGate');
  assert.equal(tabShortName({ name: 'x', cwd: '/Users/irae/project/' }), 'project');
  assert.equal(tabShortName({ name: 'x', cwd: 'C:\\Work\\agent-tools' }), 'agent-tools');
  assert.equal(tabShortName({ name: 'x', cwd: '/' }), '/');
});

test('FR-UIDS-024 AC-1: without a folder the short name is the tail of the title', () => {
  assert.equal(tabShortName({ name: 'irae@mac:~/Workspace/irae/BuilderGate', cwd: '' }), 'BuilderGate');
  assert.equal(tabShortName({ name: 'irae@mac:~', cwd: '' }), '~');
  assert.equal(tabShortName({ name: 'Terminal 3', cwd: '' }), 'Terminal 3');
  assert.equal(tabShortName({ name: 'logs/', cwd: '' }), 'logs');
});

test('FR-UIDS-024 AC-2: a tab past the right edge scrolls so its right side plus margin shows', () => {
  assert.equal(revealScrollLeft({ scrollLeft: 0, viewportWidth: 300, itemLeft: 280, itemWidth: 100, margin: 8 }), 88);
});

test('FR-UIDS-024 AC-2: a tab past the left edge scrolls so its left side minus margin shows', () => {
  assert.equal(revealScrollLeft({ scrollLeft: 200, viewportWidth: 300, itemLeft: 100, itemWidth: 80, margin: 8 }), 92);
  assert.equal(revealScrollLeft({ scrollLeft: 4, viewportWidth: 300, itemLeft: 2, itemWidth: 80, margin: 8 }), 0);
});

test('FR-UIDS-024 AC-2: a fully visible tab does not scroll, a too-wide one aligns left', () => {
  assert.equal(revealScrollLeft({ scrollLeft: 50, viewportWidth: 300, itemLeft: 100, itemWidth: 80, margin: 8 }), null);
  assert.equal(revealScrollLeft({ scrollLeft: 0, viewportWidth: 100, itemLeft: 200, itemWidth: 150, margin: 8 }), 192);
});

const tabs = [
  { id: 'a', name: 'irae@mac:~/Workspace/BuilderGate', cwd: '/Users/irae/Workspace/BuilderGate' },
  { id: 'b', name: 'Build Server', cwd: '/srv/app' },
  { id: 'c', name: 'notes', cwd: '' },
];

test('FR-UIDS-024 AC-4: the search matches name, folder and title, ignoring case', () => {
  assert.deepEqual(filterTerminalList(tabs, 'buildergate').map(t => t.id), ['a']);
  assert.deepEqual(filterTerminalList(tabs, 'SRV').map(t => t.id), ['b']);
  assert.deepEqual(filterTerminalList(tabs, 'build server').map(t => t.id), ['b']);
  assert.deepEqual(filterTerminalList(tabs, 'NOTES').map(t => t.id), ['c']);
  assert.deepEqual(filterTerminalList(tabs, 'zzz'), []);
});

test('FR-UIDS-024 AC-4: an empty or blank query keeps every tab in order', () => {
  assert.deepEqual(filterTerminalList(tabs, '').map(t => t.id), ['a', 'b', 'c']);
  assert.deepEqual(filterTerminalList(tabs, '   ').map(t => t.id), ['a', 'b', 'c']);
});

test('FR-UIDS-024 AC-3: the list status is awaiting input, running, idle or disconnected', () => {
  assert.equal(terminalListStatus({ status: 'running', awaitingInput: true }), 'awaiting');
  assert.equal(terminalListStatus({ status: 'running' }), 'running');
  assert.equal(terminalListStatus({ status: 'idle' }), 'idle');
  assert.equal(terminalListStatus({ status: 'disconnected' }), 'disconnected');
});

test('FR-UIDS-024 AC-1 AC-3: the tab bar shows the short name on mobile, keeps the title, and has the list button', () => {
  const src = read('../../src/components/Workspace/WorkspaceTabBar.tsx');
  assert.match(src, /compact \? mobileTabLabel\(tab, tabLabelMode\) : tab\.name/);
  assert.match(src, /title=\{compact \? tab\.name : undefined\}/);
  assert.match(src, /aria-label=\{compact \? tab\.name : undefined\}/);
  assert.match(src, /className="workspace-tabbar-list"/);
  assert.match(src, /<TerminalListSheet/);
});

test('FR-UIDS-024 AC-2: the tab bar scrolls the active tab into view when it, the tab count or a name changes', () => {
  const src = read('../../src/components/Workspace/WorkspaceTabBar.tsx');
  assert.match(src, /revealScrollLeft\(/);
  assert.match(src, /\[activeTabId, tabs\.length, shownLabels, revealActiveTab\]/);
});

test('FR-UIDS-024 AC-3 AC-4: the sheet has a labelled 16px search, a scrolling list and a 72% height cap', () => {
  const src = read('../../src/components/Workspace/TerminalListSheet.tsx');
  assert.match(src, /type="search"/);
  assert.match(src, /aria-label=\{t\('workspace\.terminalList\.search'\)\}/);
  assert.match(src, /t\('workspace\.terminalList\.empty'\)/);
  const css = read('../../src/components/Workspace/TerminalListSheet.css');
  assert.match(css, /max-height:\s*72(dvh|vh)/);
  assert.match(css, /\.terminal-list-sheet-search\s*\{[^}]*font-size:\s*(?:16px|var\(--fs-lg\))/);
  // --fs-lg is the 16px step: below 16px iOS zooms the page when the field takes focus.
  assert.match(readFileSync(new URL('../../src/styles/tokens.css', import.meta.url), 'utf8'), /--fs-lg:\s*16px/);
  assert.match(css, /\.terminal-list-sheet-items\s*\{[^}]*overflow-y:\s*auto/);
});

test('FR-UIDS-024 AC-5: the mobile status row hides the name and gives the composer toggle 44px', () => {
  const row = read('../../src/components/MetadataBar/MetadataRow.tsx');
  assert.match(row, /!compact && \(rename\.isEditing/);
  const app = read('../../src/App.tsx');
  assert.match(app, /<MetadataRow[\s\S]{0,400}compact=\{isMobile\}/);
  const css = read('../../src/components/Terminal/SessionComposer.css');
  assert.match(css, /\.metadata-row-compact \.metadata-composer-toggle\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/);
});
