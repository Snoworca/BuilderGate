import './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type * as FileListViewModule from '../../src/components/fileExplorer/fileListView.ts';

// FR-UIDS-025: the composer's send button says when it is ready, the phone's file list
// reads as two-line rows, and a touch screen's small buttons get a fingertip-sized target.

const read = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');

/** The bodies of every `@media` block whose query matches, with nested braces kept. */
function mediaBlocks(css: string, query: RegExp): string[] {
  const blocks: string[] = [];
  const head = /@media([^{]*)\{/g;
  let match: RegExpExecArray | null;
  while ((match = head.exec(css)) !== null) {
    let depth = 1;
    let i = head.lastIndex;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    if (query.test(match[1])) blocks.push(css.slice(head.lastIndex, i - 1));
  }
  return blocks;
}

/** The declarations of `selector` in `css` (top level of the given text), merged in order. */
function declarations(css: string, selector: string): Record<string, string> {
  css = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Record<string, string> = {};
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rule = new RegExp(`(?<=^|[},])\\s*${escaped}\\s*(?:,[^{]*)?\\{([^}]*)\\}`, 'g');
  let match: RegExpExecArray | null;
  while ((match = rule.exec(css)) !== null) {
    for (const part of match[1].split(';')) {
      const [prop, ...rest] = part.split(':');
      if (prop && rest.length) out[prop.trim()] = rest.join(':').trim();
    }
  }
  return out;
}

/** Strips every `@media` block, leaving the rules that apply to every pointer. */
function withoutMedia(css: string): string {
  let out = '';
  let i = 0;
  const head = /@media[^{]*\{/g;
  let match: RegExpExecArray | null;
  while ((match = head.exec(css)) !== null) {
    out += css.slice(i, match.index);
    let depth = 1;
    let j = head.lastIndex;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth += 1;
      else if (css[j] === '}') depth -= 1;
      j += 1;
    }
    i = j;
    head.lastIndex = j;
  }
  return out + css.slice(i);
}

const COARSE = /^\s*\(pointer:\s*coarse\)\s*$/;
const coarseOnly = (css: string) => mediaBlocks(css, COARSE).join('\n');

function atLeast44(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (value === 'var(--ctl-touch)') return true;
  const px = /^(\d+)px$/.exec(value);
  return px !== null && Number(px[1]) >= 44;
}

function assertTouchTarget(css: string, selector: string) {
  const decl = declarations(coarseOnly(css), selector);
  assert.ok(atLeast44(decl['min-width'] ?? decl.width), `${selector}: coarse width ≥44px, got ${JSON.stringify(decl)}`);
  assert.ok(atLeast44(decl['min-height'] ?? decl.height), `${selector}: coarse height ≥44px, got ${JSON.stringify(decl)}`);
}

// --- AC-1 -------------------------------------------------------------------

test('FR-UIDS-025 AC-1: the send button draws an upward arrow, not the upload tray', () => {
  const source = read('components/Terminal/SessionComposer.tsx');
  const button = /className="session-composer__send"[\s\S]*?<\/button>/.exec(source)?.[0] ?? '';
  assert.match(button, /<Icon name="arrow-up"/);
  assert.doesNotMatch(button, /name="upload"/);
  assert.match(button, /disabled=\{!canSend\}/, 'empty or whitespace-only input disables the button');
});

test('FR-UIDS-025 AC-1: a ready send button is filled with the accent, an empty one is dim', () => {
  const css = withoutMedia(read('components/Terminal/SessionComposer.css'));
  const ready = declarations(css, '.session-composer__send');
  assert.equal(ready['background-color'], 'var(--accent)', 'the accent, not the tab colour, which may be grey');
  assert.equal(ready.color, 'var(--accent-fg)');
  const empty = declarations(css, '.session-composer__send:disabled');
  assert.equal(empty['background-color'], 'var(--composer-send-off-bg)');
  assert.equal(empty.color, 'var(--fg-dim)');
});

// --- AC-2 -------------------------------------------------------------------

const LIST_MODULE = '../../src/components/fileExplorer/fileListView.ts';
const loadList = async () => await import(LIST_MODULE) as typeof FileListViewModule;

test('FR-UIDS-025 AC-2: a file\'s second line is its size and modified time, a folder\'s only the time', async () => {
  const { formatEntryMetaLine, formatEntryModified } = await loadList();
  const modified = '2026-05-01T00:00:00.000Z';
  assert.equal(formatEntryMetaLine({ type: 'file', size: 2048, modified }), `2.0 KB · ${formatEntryModified(modified)}`);
  assert.equal(formatEntryMetaLine({ type: 'directory', size: 4096, modified }), formatEntryModified(modified));
  assert.equal(formatEntryMetaLine({ type: 'file', size: 12, modified: 'not a date' }), '12 B');
});

test('FR-UIDS-025 AC-2: on a phone both explorer views draw the name over a meta line, without the date and size columns', () => {
  for (const file of ['components/fileExplorer/FileListView.tsx', 'components/fileExplorer/FileTreeView.tsx']) {
    const source = read(file);
    assert.match(source, /mobile\?: boolean/, `${file}: takes a mobile flag`);
    assert.match(source, /fx-name-stack/, `${file}: stacks the name over the meta line`);
    assert.match(source, /fx-meta-line[\s\S]{0,120}formatEntryMetaLine\(/, `${file}: the meta line is formatEntryMetaLine`);
    assert.match(source, /!mobile && <span className="fx-meta fx-col-modified">/, `${file}: no date column on a phone`);
    assert.match(source, /!mobile && <span className="fx-meta fx-col-size">/, `${file}: no size column on a phone`);
  }
  const windowSource = read('components/fileExplorer/FileExplorerWindow.tsx');
  assert.equal((windowSource.match(/mobile=\{isMobile\}/g) ?? []).length, 2, 'the window hands isMobile to both views');
});

test('FR-UIDS-025 AC-2: phone rows are at least 52px tall and the meta line is smaller and muted', () => {
  const css = read('components/fileExplorer/FileExplorer.css');
  const row = declarations(css, '.fx-mobile .fx-row');
  assert.equal(row.height, 'auto');
  // fileExplorerDesignRules DR-06 keeps px literals out of row selectors, so the height is a variable.
  assert.equal(row['min-height'], 'var(--fx-row-h-mobile)');
  const minPx = Number(/^(\d+)px$/.exec(declarations(css, '.fx-mobile')['--fx-row-h-mobile'] ?? '')?.[1]);
  assert.ok(minPx >= 52, `min-height ≥52px, got ${minPx}`);
  const meta = declarations(css, '.fx-meta-line');
  assert.equal(meta['font-size'], 'var(--fs-xs)');
  assert.equal(meta.color, 'var(--fg-muted)');
  const head = declarations(css, '.fx-mobile .fx-col-modified');
  assert.equal(head.display, 'none', 'the phone header has no date/size headings either');
});

// --- AC-3 -------------------------------------------------------------------

test('FR-UIDS-025 AC-3: on a touch screen the header buttons are 44×44', () => {
  assertTouchTarget(read('components/Header/Header.css'), '.header .icon-button-md');
});

test('FR-UIDS-025 AC-3: on a touch screen the tab close and add-terminal buttons are 44×44', () => {
  const css = read('components/Workspace/WorkspaceTabBar.css');
  assertTouchTarget(css, '.workspace-tabbar .workspace-tab-close');
  assertTouchTarget(css, '.workspace-tabbar .workspace-tabbar-add');
});

test('FR-UIDS-025 AC-3: on a touch screen the composer toggle and the send button are 44×44', () => {
  const css = read('components/Terminal/SessionComposer.css');
  assertTouchTarget(css, '.metadata-composer-toggle');
  assertTouchTarget(css, '.session-composer__send');
});

test('FR-UIDS-025 AC-3: the glyphs keep their drawn size', () => {
  assert.match(read('components/Terminal/SessionComposer.tsx'), /<Icon name="arrow-up" size=\{16\} \/>/);
  assert.match(read('components/Terminal/SessionComposerToggle.tsx'), /<Icon name="edit" size=\{14\} \/>/);
  assert.match(read('components/Workspace/WorkspaceTabBar.tsx'), /<Icon name="plus" size=\{16\} \/>/);
  for (const file of ['components/Header/Header.css', 'components/Workspace/WorkspaceTabBar.css', 'components/Terminal/SessionComposer.css']) {
    assert.doesNotMatch(coarseOnly(read(file)), /\bsvg\b|--icon-/, `${file}: the touch rules do not resize the glyph`);
  }
});

// --- AC-4 -------------------------------------------------------------------

test('FR-UIDS-025 AC-4: with a mouse the sizes stay as they were', () => {
  const composer = withoutMedia(read('components/Terminal/SessionComposer.css'));
  assert.equal(declarations(composer, '.session-composer__send').width, '28px');
  assert.equal(declarations(composer, '.session-composer__send').height, '22px');
  assert.equal(declarations(composer, '.metadata-composer-toggle').height, '20px');
  const tabs = withoutMedia(read('components/Workspace/WorkspaceTabBar.css'));
  assert.equal(declarations(tabs, '.workspace-tabbar .workspace-tab-close').width, '20px');
  assert.equal(declarations(tabs, '.workspace-tabbar-add').width, 'var(--ctl-sm)');
  assert.equal(declarations(tabs, '.workspace-tabbar').height, '36px');
  // Every new touch rule sits in a block that names (pointer: coarse); none of them is in a
  // width-only query a narrow desktop window would also match.
  for (const file of ['components/Header/Header.css', 'components/Workspace/WorkspaceTabBar.css', 'components/Terminal/SessionComposer.css']) {
    const css = read(file);
    const tagged = css.split('@req FR-UIDS-025 AC-3').slice(1);
    assert.ok(tagged.length > 0, `${file}: carries the AC-3 touch rules`);
    for (const after of tagged) assert.match(after.slice(0, 400), /@media \(pointer: coarse\)/, `${file}: the touch rule is coarse-only`);
  }
});

test('FR-UIDS-025 AC-3: the mobile workspace switcher is a 44px-tall target without growing the header', () => {
  const css = readFileSync(new URL('../../src/components/Header/Header.css', import.meta.url), 'utf8');
  assert.match(css, /\.header-workspace-switcher\s*\{[^}]*position:\s*relative[^}]*overflow:\s*visible/);
  assert.match(css, /\.header-workspace-switcher::after\s*\{[^}]*content:\s*''[^}]*inset:\s*-10px\s+0/);
});
