// Keeps the line endings and the BOM a file was opened with when it is saved.
//
// CodeMirror 6 joins lines with "\n" in doc.toString(), so writing that string
// back turned every CRLF into LF. The editor splits lines on every kind of
// break (its default), and lineEndingExtension records the break that ended
// each line of the opened text, mapped through every edit. On save,
// sliceWithLineEndings joins each line with its recorded break and a break the
// user made with the file's most frequent kind -- byte for byte what was read,
// plus the user's edits, and no break character ever stays inside a line.
//
// @req FR-MDE-015

import { Facet, StateField, type ChangeSet, type EditorState, type Extension, type Text } from '@codemirror/state';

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

/** Every line break of text in order, split the way CodeMirror splits lines. */
function lineBreaksOf(text: string): LineEnding[] {
  const breaks: LineEnding[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        breaks.push('\r\n');
        i += 1;
      } else {
        breaks.push('\r');
      }
    } else if (c === 10) {
      breaks.push('\n');
    }
  }
  return breaks;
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
  for (const kind of lineBreaksOf(body)) {
    if (kind === '\r\n') crlf += 1;
    else if (kind === '\n') lf += 1;
    else cr += 1;
  }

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

interface LineBreakRecord {
  /** The kind a break the user made is saved with. */
  eol: LineEnding;
  /** The break after line n + 1, for every line but the last; null for a new break. */
  breaks: readonly (LineEnding | null)[];
}

const lineEndingSource = Facet.define<{ text: string; eol: LineEnding }, { text: string; eol: LineEnding } | null>({
  combine: (values) => values[0] ?? null,
});

// Drops the record of every break inside a replaced range and adds a new
// (null) one for every break the inserted text carries. An edit inside one
// line touches nothing, so typing costs no copy.
function mapLineBreaks(record: LineBreakRecord, doc: Text, changes: ChangeSet): LineBreakRecord {
  const old = record.breaks;
  const next: (LineEnding | null)[] = [];
  let kept = 0;
  let touched = false;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const first = doc.lineAt(fromA).number;
    const last = doc.lineAt(toA).number;
    if (first === last && inserted.lines === 1) return;
    touched = true;
    for (; kept < first - 1; kept++) next.push(old[kept]);
    for (let i = 1; i < inserted.lines; i++) next.push(null);
    kept = last - 1;
  });
  if (!touched) return record;
  for (; kept < old.length; kept++) next.push(old[kept]);
  return { eol: record.eol, breaks: next };
}

const lineBreakField = StateField.define<LineBreakRecord>({
  create(state) {
    const source = state.facet(lineEndingSource);
    const eol = source?.eol ?? '\n';
    const breaks = source === null ? [] : lineBreaksOf(source.text);
    // The record describes the opened text; a document that is not that text
    // gets no record, and every break is saved with eol.
    return breaks.length === state.doc.lines - 1
      ? { eol, breaks }
      : { eol, breaks: new Array<null>(state.doc.lines - 1).fill(null) };
  },
  update(record, tr) {
    return tr.docChanged ? mapLineBreaks(record, tr.startState.doc, tr.changes) : record;
  },
});

/**
 * The line-ending extension of an editor state created with `text` as its
 * document: records the break that ended each line of `text` and follows it
 * through edits. `eol` is the kind a break the user makes is saved with.
 * @req FR-MDE-015 AC-3 AC-7
 */
export function lineEndingExtension(text: string, eol: LineEnding): Extension {
  return [lineEndingSource.of({ text, eol }), lineBreakField];
}

/**
 * The document of a state carrying lineEndingExtension, each line joined with
 * the break it was read with, and a new break with the file's most frequent
 * kind.
 * @req FR-MDE-015 AC-1 AC-3
 */
export function sliceWithLineEndings(state: EditorState): string {
  const record = state.field(lineBreakField);
  const { doc } = state;
  const parts: string[] = [];
  for (let n = 1; n <= doc.lines; n++) {
    parts.push(doc.line(n).text);
    if (n < doc.lines) parts.push(record.breaks[n - 1] ?? record.eol);
  }
  return parts.join('');
}
