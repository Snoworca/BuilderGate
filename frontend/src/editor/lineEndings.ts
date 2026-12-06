// Keeps the line endings and the BOM a file was opened with when it is saved.
//
// CodeMirror 6 joins lines with "\n" in doc.toString(), so writing that string
// back turned every CRLF into LF. The editor splits lines on every kind of
// break (its default), and lineEndingExtension records where the opened text
// has a break of a kind other than its most frequent one, mapped through every
// edit and brought back by undo. On save, sliceWithLineEndings cuts the
// document between those breaks, joins each run with the most frequent kind
// and puts each recorded break back -- byte for byte what was read, plus the
// user's edits, and no break character ever stays inside a line.
//
// @req FR-MDE-015

import { Facet, MapMode, RangeSet, RangeValue, StateEffect, StateField, type EditorState, type Extension, type Range, type Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { invertedEffects } from '@codemirror/commands';

/** The three line endings a text file can use. */
export type LineEnding = '\r\n' | '\n' | '\r';

export interface TextLayout {
  /** The most frequent line ending in the file; "\n" when there is none. */
  eol: LineEnding;
  /** The file starts with U+FEFF. */
  bom: boolean;
  /** The file without its leading U+FEFF, line endings untouched. */
  body: string;
}

const BOM = '﻿';

/**
 * Calls visit for every line break of text, in order, with its kind and its
 * position in an editor document of that text (where every break is one
 * character, as CodeMirror splits lines).
 */
function forEachLineBreak(text: string, visit: (kind: LineEnding, pos: number) => void): void {
  let pos = 0;
  for (let i = 0; i < text.length; i++, pos++) {
    const c = text.charCodeAt(i);
    if (c === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        visit('\r\n', pos);
        i += 1;
      } else {
        visit('\r', pos);
      }
    } else if (c === 10) {
      visit('\n', pos);
    }
  }
}

/**
 * Splits a file as read from disk into what the editor shows and what saving
 * has to put back. Ties between endings go to CRLF, then LF, then CR.
 * @req FR-MDE-015
 */
export function analyzeText(raw: string): TextLayout {
  const bom = raw.startsWith(BOM);
  const body = bom ? raw.slice(BOM.length) : raw;

  let crlf = 0;
  let lf = 0;
  let cr = 0;
  forEachLineBreak(body, (kind) => {
    if (kind === '\r\n') crlf += 1;
    else if (kind === '\n') lf += 1;
    else cr += 1;
  });

  let eol: LineEnding = '\n';
  if (crlf > 0 && crlf >= lf && crlf >= cr) {
    eol = '\r\n';
  } else if (cr > lf) {
    eol = '\r';
  }

  return { eol, bom, body };
}

/**
 * The bytes to write for `editorText`, which must be sliceWithLineEndings() of
 * the editor state -- that call has already joined the lines with the file's
 * breaks, so only the BOM is left to restore. `eol` is part of the input so a
 * caller passes the same layout it configured the editor with.
 * @req FR-MDE-015
 */
export function encodeForSave(editorText: string, layout: { eol: LineEnding; bom: boolean }): string {
  return layout.bom ? BOM + editorText : editorText;
}

/**
 * Marks a break whose kind is not the file's most frequent one, as a point at
 * the break's position. It follows inserted text at that position and goes
 * when the break character itself is deleted.
 */
class BreakMark extends RangeValue {
  kind: LineEnding;
  constructor(kind: LineEnding) {
    super();
    this.kind = kind;
  }
  eq(other: RangeValue): boolean {
    return other instanceof BreakMark && other.kind === this.kind;
  }
}
BreakMark.prototype.startSide = 1;
BreakMark.prototype.endSide = 1;
BreakMark.prototype.mapMode = MapMode.TrackAfter;
BreakMark.prototype.point = true;

const BREAK_MARKS: Record<LineEnding, BreakMark> = {
  '\r\n': new BreakMark('\r\n'),
  '\n': new BreakMark('\n'),
  '\r': new BreakMark('\r'),
};

interface LineBreakRecord {
  /** The most frequent kind; every break not marked in `minority` is saved with it. */
  eol: LineEnding;
  /** Empty for a file with one kind of break. A RangeSet maps by chunk, so an edit costs no walk over every mark. */
  minority: RangeSet<BreakMark>;
}

interface RestoredBreak {
  pos: number;
  kind: LineEnding;
}

const lineEndingSource = Facet.define<{ text: string; eol: LineEnding }, { text: string; eol: LineEnding } | null>({
  combine: (values) => values[0] ?? null,
});

// Breaks an undone change puts back, in the positions of the document the undo
// produces. Applied after the change, which re-inserts the characters.
const restoreBreaks = StateEffect.define<readonly RestoredBreak[]>({
  map: (breaks, mapping) => breaks.map((b) => ({ pos: mapping.mapPos(b.pos, 1), kind: b.kind })),
});

const lineBreakField = StateField.define<LineBreakRecord>({
  create(state) {
    const source = state.facet(lineEndingSource);
    if (source === null) return { eol: '\n', minority: RangeSet.empty };
    let count = 0;
    const marks: Range<BreakMark>[] = [];
    forEachLineBreak(source.text, (kind, pos) => {
      count += 1;
      if (kind !== source.eol) marks.push(BREAK_MARKS[kind].range(pos));
    });
    // The record describes the opened text; a document that is not that text
    // gets none, and every break is saved with the most frequent kind.
    return { eol: source.eol, minority: count === state.doc.lines - 1 ? RangeSet.of(marks) : RangeSet.empty };
  },
  update(record, tr) {
    let minority = tr.docChanged ? record.minority.map(tr.changes) : record.minority;
    for (const effect of tr.effects) {
      if (!effect.is(restoreBreaks)) continue;
      const { doc } = tr.state;
      const restored = effect.value.filter((b) => {
        if (b.pos >= doc.length || doc.lineAt(b.pos).to !== b.pos) return false;
        let marked = false;
        minority.between(b.pos, b.pos, (from) => { if (from === b.pos) marked = true; });
        return !marked;
      });
      if (restored.length > 0) {
        minority = minority.update({ add: restored.map((b) => BREAK_MARKS[b.kind].range(b.pos)), sort: true });
      }
    }
    return minority === record.minority ? record : { eol: record.eol, minority };
  },
});

// Only the marks inside changed ranges are looked at, so typing stays cheap.
function invertLineBreaks(tr: Transaction): readonly StateEffect<unknown>[] {
  const record = tr.startState.field(lineBreakField, false);
  if (record === undefined || record.minority.size === 0 || !tr.docChanged) return [];
  const deleted: RestoredBreak[] = [];
  tr.changes.iterChangedRanges((fromA, toA) => {
    record.minority.between(fromA, toA, (from, _to, mark) => {
      if (tr.changes.mapPos(from, 1, MapMode.TrackAfter) === null && !deleted.some((b) => b.pos === from)) {
        deleted.push({ pos: from, kind: mark.kind });
      }
    });
  });
  return deleted.length > 0 ? [restoreBreaks.of(deleted)] : [];
}

/**
 * Copied text with its lines joined by the file's most frequent kind. The
 * editor's copy filter and the context-menu copy both run it.
 * @req FR-MDE-015 AC-3
 */
export function clipboardText(text: string, state: EditorState): string {
  const record = state.field(lineBreakField, false);
  return record === undefined || record.eol === '\n' ? text : text.replace(/\n/g, record.eol);
}

/**
 * The line-ending extension of an editor state created with `text` as its
 * document: records each break of `text` that is not of kind `eol`, follows
 * it through edits and undo, and copies with `eol`. A break the user makes is
 * saved with `eol`.
 * @req FR-MDE-015 AC-3 AC-7
 */
export function lineEndingExtension(text: string, eol: LineEnding): Extension {
  return [
    lineEndingSource.of({ text, eol }),
    lineBreakField,
    invertedEffects.of(invertLineBreaks),
    EditorView.clipboardOutputFilter.of(clipboardText),
  ];
}

/**
 * The document of a state carrying lineEndingExtension, each recorded break
 * as it was read and every other break with the file's most frequent kind.
 * Cut in one slice per run between recorded breaks, never line by line.
 * @req FR-MDE-015 AC-1 AC-3
 */
export function sliceWithLineEndings(state: EditorState): string {
  const { eol, minority } = state.field(lineBreakField);
  const { doc } = state;
  if (minority.size === 0) return doc.sliceString(0, doc.length, eol);
  const parts: string[] = [];
  let from = 0;
  for (const cursor = minority.iter(); cursor.value !== null; cursor.next()) {
    parts.push(doc.sliceString(from, cursor.from, eol), cursor.value.kind);
    from = cursor.from + 1;
  }
  parts.push(doc.sliceString(from, doc.length, eol));
  return parts.join('');
}
