import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import type * as LineEndingsModule from '../../src/editor/lineEndings.ts';

// FR-MDE-015 -- saving keeps the line endings and BOM the file was opened
// with, and the editor splits lines on every line-break kind.
//
// CodeMirror 6 joins lines with "\n" in doc.toString(), so the editor used to
// turn every CRLF into LF on save. It then set EditorState.lineSeparator to the
// file's dominant ending, which kept the bytes but left every minority break
// inside one editor line, drawn as a NL glyph (#372). The editor now splits on
// every kind and remembers each original break per line. These tests drive a
// real EditorState so that claim is checked here, not assumed.
//
// Contract fixed here for src/editor/lineEndings.ts:
//   analyzeText(raw) -> { eol: '\r\n' | '\n' | '\r', bom: boolean, body: string }
//       eol  -- the most frequent line ending in raw ('\n' when raw has none)
//       bom  -- raw starts with U+FEFF
//       body -- raw without the leading U+FEFF, line endings untouched
//   lineEndingExtension(text, eol) -> Extension
//       for a state created with doc = text: records each break of text per
//       line and keeps that record through edits; a new break has no record
//   sliceWithLineEndings(state) -> string
//       the document joined with each recorded break, new breaks with eol
//   encodeForSave(editorText, { eol, bom }) -> string
//       editorText is sliceWithLineEndings(state); the result goes to disk.
//
// The module is loaded inside each test: a static import of a missing module
// kills the runner before any test is named. The `import type` line is erased
// at runtime and lets tsc check every call against the real signatures.
const LINE_ENDINGS_PATH = '../../src/editor/lineEndings.ts';
type LineEndings = typeof LineEndingsModule;

async function loadLineEndings(): Promise<LineEndings> {
  const m = await import(LINE_ENDINGS_PATH) as LineEndings;
  for (const name of ['analyzeText', 'encodeForSave', 'lineEndingExtension', 'sliceWithLineEndings']) {
    assert.equal(typeof (m as unknown as Record<string, unknown>)[name], 'function', `lineEndings exports ${name}`);
  }
  return m;
}

// Open raw the way the editor does: split off BOM, build a CM6 state with the
// line-ending extension, optionally edit, then encode what the state joins.
async function openEditSave(
  raw: string,
  edit?: (state: EditorState) => EditorState,
): Promise<{ saved: string; eol: string; bom: boolean; body: string; state: EditorState }> {
  const { analyzeText, encodeForSave, lineEndingExtension, sliceWithLineEndings } = await loadLineEndings();
  const { eol, bom, body } = analyzeText(raw);
  let state = EditorState.create({ doc: body, extensions: [lineEndingExtension(body, eol)] });
  if (edit) state = edit(state);
  return { saved: encodeForSave(sliceWithLineEndings(state), { eol, bom }), eol, bom, body, state };
}

function differingIndexes(a: string, b: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) out.push(i);
  }
  return out;
}

function countBreaks(text: string): { crlf: number; lf: number; cr: number } {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  const cr = (text.match(/\r(?!\n)/g) ?? []).length;
  return { crlf, lf, cr };
}

function assertNoBreakInsideLines(state: EditorState): void {
  for (let n = 1; n <= state.doc.lines; n++) {
    const text = state.doc.line(n).text;
    assert.equal(/[\r\n]/.test(text), false, `line ${n} holds a line break: ${JSON.stringify(text)}`);
  }
}

test('CRLF 본문을 열고 한 글자 바꾼 뒤 encodeForSave 결과가 원본과 그 글자만 다르다 (FR-MDE-015 AC-1)', async () => {
  const raw = 'alpha\r\nbeta\r\ngamma\r\n';
  const at = raw.indexOf('beta');
  // CM6 counts a line break as one position whatever its kind, so the edit is
  // addressed by line, not by the raw byte offset.
  const { saved, eol } = await openEditSave(raw, (s) => {
    const from = s.doc.line(2).from;
    return s.update({ changes: { from, to: from + 1, insert: 'B' } }).state;
  });
  assert.equal(eol, '\r\n');
  assert.equal(saved.length, raw.length, `saved=${JSON.stringify(saved)}`);
  assert.deepEqual(differingIndexes(raw, saved), [at], `saved=${JSON.stringify(saved)}`);
  assert.equal(saved, 'alpha\r\nBeta\r\ngamma\r\n');
});

test('detectLineEnding: LF 만 → "\\n", CR 단독만 → "\\r"; 왕복 저장이 바이트 동일 (FR-MDE-015 AC-2)', async () => {
  // "detectLineEnding" is analyzeText(raw).eol; no separate export is required.
  const lf = 'one\ntwo\nthree\n';
  const lfRun = await openEditSave(lf);
  assert.equal(lfRun.eol, '\n');
  assert.equal(lfRun.saved, lf);

  const cr = 'one\rtwo\rthree\r';
  const crRun = await openEditSave(cr);
  assert.equal(crRun.eol, '\r');
  assert.equal(crRun.saved, cr);

  // An edit must not change the ending either.
  const crEdited = await openEditSave(cr, (s) => s.update({ changes: { from: 0, to: 1, insert: 'O' } }).state);
  assert.equal(crEdited.saved, 'One\rtwo\rthree\r');
});

test('섞인 줄바꿈: 모든 종류에서 줄을 나누고, 저장은 줄마다 원래 종류를 바이트 그대로 남긴다 (FR-MDE-015 AC-3)', async () => {
  // Three CRLF, one LF, one CR: CRLF wins, and the lone "\n" / "\r" are kept.
  const raw = 'a\r\nb\r\nc\nd\re\r\n';
  const untouched = await openEditSave(raw);
  assert.equal(untouched.eol, '\r\n');
  assert.equal(untouched.state.doc.lines, 6);
  assertNoBreakInsideLines(untouched.state);
  assert.equal(untouched.saved, raw);

  const edited = await openEditSave(raw, (s) => s.update({ changes: { from: 0, to: 1, insert: 'A' } }).state);
  assert.deepEqual(differingIndexes(raw, edited.saved), [0], `saved=${JSON.stringify(edited.saved)}`);

  // Majority LF with one CRLF: the CRLF is not rewritten to LF.
  const lfMajor = 'x\ny\nz\r\nw\n';
  const lfRun = await openEditSave(lfMajor);
  assert.equal(lfRun.eol, '\n');
  assert.equal(lfRun.state.doc.lines, 5);
  assert.equal(lfRun.saved, lfMajor);
});

// #372: a CRLF file with an LF block written by a tool at its head.
const MIXED = '# H\n- a\n1. b\r\nc\r\nd\r\n';

test('LF 블록이 섞인 CRLF 파일은 줄마다 나뉘고 줄 안에 줄바꿈 문자가 남지 않는다 (FR-MDE-015 AC-3, AC-7)', async () => {
  const { state, eol, saved } = await openEditSave(MIXED);
  assert.equal(eol, '\r\n');
  assert.equal(state.doc.lines, 6, 'one editor line per line of the file');
  assertNoBreakInsideLines(state);
  assert.equal(state.doc.line(1).text, '# H');
  assert.equal(state.doc.line(2).text, '- a');
  assert.equal(state.doc.line(3).text, '1. b');
  // Opening without an edit gives back the bytes read, so nothing turns dirty.
  assert.equal(saved, MIXED);
});

test('섞인 파일에서 한 글자 고치면 그 바이트만 달라진다 (FR-MDE-015 AC-1, AC-3)', async () => {
  const at = MIXED.indexOf('a');
  const { saved } = await openEditSave(MIXED, (s) => {
    const from = s.doc.line(2).from + 2;
    return s.update({ changes: { from, to: from + 1, insert: 'Z' } }).state;
  });
  assert.equal(saved.length, MIXED.length, `saved=${JSON.stringify(saved)}`);
  assert.deepEqual(differingIndexes(MIXED, saved), [at], `saved=${JSON.stringify(saved)}`);
});

test('섞인 파일에서 원래 줄바꿈 하나를 지우면 그 줄바꿈 바이트만 빠진다 (FR-MDE-015 AC-3)', async () => {
  // Join lines 1 and 2: the LF after "# H" goes, every other break stays.
  const { saved } = await openEditSave(MIXED, (s) => {
    const from = s.doc.line(1).to;
    return s.update({ changes: { from, to: from + 1 } }).state;
  });
  assert.equal(saved, '# H- a\n1. b\r\nc\r\nd\r\n');
});

test('새로 생긴 줄바꿈은 가장 많이 쓰인 종류로 저장되고 원래 줄바꿈은 그대로다 (FR-MDE-015 AC-3)', async () => {
  // Enter in the LF block of a CRLF file: one more CRLF, the LF breaks stay.
  const enter = await openEditSave(MIXED, (s) => {
    const from = s.doc.line(1).to;
    return s.update({ changes: { from, insert: '\nz' } }).state;
  });
  assert.equal(enter.state.doc.lines, 7);
  assertNoBreakInsideLines(enter.state);
  assert.deepEqual(countBreaks(enter.saved), { crlf: 4, lf: 2, cr: 0 }, `saved=${JSON.stringify(enter.saved)}`);
  assert.equal(enter.saved.replace(/\r?\n/g, '|'), '# H|z|- a|1. b|c|d|');

  // A pasted block of every kind of break, in an LF-majority file, saves as LF.
  const lfMajor = 'x\ny\r\nw\n';
  const pasted = await openEditSave(lfMajor, (s) => s.update({ changes: { from: 1, insert: 'p\r\nq\rr' } }).state);
  assert.equal(pasted.eol, '\n');
  assertNoBreakInsideLines(pasted.state);
  assert.equal(pasted.saved, 'xp\nq\nr\ny\r\nw\n');
});

test('CRLF 문서에 LF 가 든 텍스트를 삽입하면 새 줄로 나뉘고 CRLF 로 저장된다 (FR-MDE-015 AC-1)', async () => {
  const run = await openEditSave('a\r\nb', (s) => s.update({ changes: { from: 1, insert: '\n- x\ny' } }).state);
  assert.equal(run.state.doc.lines, 4, 'each inserted LF starts a new editor line');
  assert.equal(run.saved, 'a\r\n- x\r\ny\r\nb');
});

test('BOM 있던 본문은 BOM 을 떼고 편집기에 넣고 저장 시 다시 붙인다; 없던 본문은 붙이지 않는다 (FR-MDE-015 AC-4)', async () => {
  const withBom = '﻿# Title\r\nbody\r\n';
  const bomRun = await openEditSave(withBom);
  assert.equal(bomRun.bom, true);
  assert.equal(bomRun.body.startsWith('﻿'), false, 'the editor must not receive the BOM');
  assert.equal(bomRun.body, '# Title\r\nbody\r\n');
  assert.equal(bomRun.saved, withBom);

  const noBom = '# Title\nbody\n';
  const plainRun = await openEditSave(noBom);
  assert.equal(plainRun.bom, false);
  assert.equal(plainRun.saved, noBom);
  assert.equal(plainRun.saved.charCodeAt(0) === 0xfeff, false);
});

test('빈 본문은 eol="\\n", bom=false 로 판정된다 (FR-MDE-015 AC-5)', async () => {
  const { analyzeText } = await loadLineEndings();
  assert.deepEqual(analyzeText(''), { eol: '\n', bom: false, body: '' });

  // Typing into a new empty file saves LF and no BOM.
  const run = await openEditSave('', (s) => s.update({ changes: { from: 0, insert: 'a' } }).state);
  assert.equal(run.saved, 'a');
  const twoLines = await openEditSave('', (s) => s.update({ changes: { from: 0, insert: 'a\nb' } }).state);
  assert.equal(twoLines.saved, 'a\nb');
});

test('마크다운 제목·목록 노드는 섞인 파일에서도 각 줄에서 시작하고 끝난다 (FR-MDE-015 AC-7)', async () => {
  const { analyzeText, lineEndingExtension } = await loadLineEndings();
  const { eol, body } = analyzeText(MIXED);
  const state = EditorState.create({ doc: body, extensions: [lineEndingExtension(body, eol), markdown()] });
  const tree = ensureSyntaxTree(state, state.doc.length, 5000);
  assert.ok(tree, 'the markdown tree is parsed');
  const blocks: { name: string; from: number; to: number }[] = [];
  tree.iterate({
    enter: (node) => {
      if (node.name === 'ATXHeading1' || node.name === 'ListItem') blocks.push({ name: node.name, from: node.from, to: node.to });
    },
  });
  assert.deepEqual(blocks.map((b) => b.name), ['ATXHeading1', 'ListItem', 'ListItem']);
  for (const block of blocks) {
    const line = state.doc.lineAt(block.from);
    // The line decoration of a block covers lineAt(from)..lineAt(to); a block
    // that does not start its own line drags its neighbours' styling along.
    assert.equal(line.from, block.from, `${block.name} starts its own line`);
  }
  // The heading is its line and no more, so its h1 styling covers only it. The
  // second list item runs on over "c" and "d": lazy continuation lines are part
  // of a list paragraph in markdown, in any editor.
  assert.equal(state.doc.line(1).to, blocks[0].to, 'the heading ends at the end of line 1');
});

test('바깥에서 바뀐 내용으로 다시 열면 줄바꿈 기록과 다수 종류를 새 내용으로 계산한다 (FR-MDE-015 AC-8)', async () => {
  const first = await openEditSave('a\r\nb\r\nc\n');
  assert.equal(first.eol, '\r\n');
  // The file on disk was rewritten with LF as the majority and one CRLF.
  const next = 'a\nb\nc\r\nd\n';
  const reread = await openEditSave(next, (s) => s.update({ changes: { from: s.doc.length, insert: '\ne' } }).state);
  assert.equal(reread.eol, '\n');
  assert.equal(reread.saved, 'a\nb\nc\r\nd\n\ne');

  // The panel is keyed by the reload revision, so a reload remounts it and
  // its layout -- and the line-ending record built from it -- is computed
  // again from the new bodyAtOpen.
  const windowCode = readFileSync(new URL('../../src/components/editor/EditorWindow.tsx', import.meta.url), 'utf8');
  assert.match(windowCode, /key=\{`\$\{tab\.filePath\}#\$\{tab\.revision \?\? 0\}`\}/, 'the document panel remounts on a reload');
});

// Strip // and /* */ comments so prose about the old wiring neither trips nor
// satisfies the guard. String literals are not special-cased: the patterns
// below are JSX/expression shapes, not text a string would plausibly carry.
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

test('소스 가드: EditorDocumentPanel.tsx 는 저장 본문을 줄바꿈 기록으로 잇고 lineSeparator 를 걸지 않는다 (FR-MDE-015 AC-3, AC-7)', () => {
  const url = new URL('../../src/components/editor/EditorDocumentPanel.tsx', import.meta.url);
  const code = stripComments(readFileSync(url, 'utf8'));

  // The old path fed doc.toString() (always "\n") to the save controller.
  assert.equal(
    /onMarkdownChange\s*=\s*\{\s*controller\.handleEditorChange\s*\}/.test(code),
    false,
    'EditorDocumentPanel must not wire onMarkdownChange to controller.handleEditorChange',
  );
  assert.match(code, /EditorView\.updateListener/, 'an EditorView.updateListener supplies the save body');
  assert.match(code, /\bsliceWithLineEndings\(/, 'the save body is joined with the recorded line breaks');
  assert.match(code, /\blineEndingExtension\(/, 'the editor records each line break');
  assert.match(code, /\bencodeForSave\(/, 'the save path encodes through encodeForSave');
  assert.match(code, /\banalyzeText\(/, 'the opened body is split through analyzeText');
});

test('소스 가드: 편집 패널과 SVG 소스 탭이 같은 줄바꿈 확장을 쓰고 lineSeparator 를 걸지 않는다 (FR-MDE-015 AC-7)', () => {
  for (const rel of ['../../src/components/editor/EditorDocumentPanel.tsx', '../../src/components/editor/SvgFileTab.tsx']) {
    const code = stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));
    assert.match(code, /\blineEndingExtension\(/, `${rel} records each line break`);
    assert.match(code, /\bsliceWithLineEndings\(/, `${rel} saves through the recorded line breaks`);
    assert.equal(/EditorState\.lineSeparator/.test(code), false, `${rel} must not split on one line-break kind only`);
    assert.equal(/\.sliceDoc\(\s*\)/.test(code), false, `${rel} must not save the "\\n"-joined text`);
  }
});
