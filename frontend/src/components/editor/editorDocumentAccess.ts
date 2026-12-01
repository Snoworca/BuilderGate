// Whether an open document may be written back, and the words the window uses
// to say so.
//
// The server reports `encoding: 'unknown'` for a text file whose bytes are not
// valid UTF-8. That text reached the browser through a lossy decode, so saving
// it would replace the original bytes with the decoder's substitutes -- the
// document opens read-only instead, and says why.
//
// @req FR-MDE-015
// @req FR-MDE-016

import { t } from '../../i18n/i18n.ts';
import type { LineEnding } from '../../editor/lineEndings.ts';

/** The encoding the read endpoint reported for the file. */
export type DocumentEncoding = 'utf-8' | 'unknown';

export interface DocumentAccess {
  readOnly: boolean;
  /** The line shown above the document, or null when there is nothing to say. */
  notice: string | null;
}


/**
 * Whether the server read the document from outside the session folder: from
 * another worktree of its repository (SEC-FOP-002) or from anywhere else
 * (SEC-FOP-003). Either way it is read-only and has no file tree.
 * @req FR-MDE-035 AC-2 AC-3
 */
export function isOutsideSessionFolder(document: { worktree?: string; outside?: true }): boolean {
  return document.worktree !== undefined || document.outside === true;
}

/**
 * A UTF-8 file behaves exactly as before; anything else is read-only. A file
 * the server read from another worktree of the session folder's repository is
 * read-only too: writes stay inside the session folder (SEC-FOP-002 AC-6). So
 * is a file from outside the session folder; `outsideFolder` is its folder.
 * @req FR-MDE-016
 * @req SEC-FOP-002
 * @req FR-MDE-035 AC-2
 */
export function decideDocumentAccess(encoding: DocumentEncoding, worktree?: string, outsideFolder?: string): DocumentAccess {
  if (encoding !== 'utf-8') {
    const notUtf8 = t('editor.access.notUtf8');
    // @req FR-MDE-035 AC-2: an outside file keeps its own reason and folder beside the encoding one.
    if (outsideFolder !== undefined) {
      return { readOnly: true, notice: `${notUtf8} ${t('editor.access.outsideSession', { folder: outsideFolder })}` };
    }
    return { readOnly: true, notice: notUtf8 };
  }
  if (worktree !== undefined) {
    return { readOnly: true, notice: t('editor.access.otherWorktree', { name: worktree }) };
  }
  if (outsideFolder !== undefined) {
    return { readOnly: true, notice: t('editor.access.outsideSession', { folder: outsideFolder }) };
  }
  return { readOnly: false, notice: null };
}

const LINE_ENDING_LABELS: Record<LineEnding, 'CRLF' | 'LF' | 'CR'> = {
  '\r\n': 'CRLF',
  '\n': 'LF',
  '\r': 'CR',
};

/**
 * The name the window shows for the document's line ending.
 * @req FR-MDE-015
 */
export function lineEndingLabel(eol: LineEnding): 'CRLF' | 'LF' | 'CR' {
  return LINE_ENDING_LABELS[eol];
}
