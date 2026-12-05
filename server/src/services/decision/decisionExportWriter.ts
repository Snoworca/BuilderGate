// IR-DEC-007 AC-5..AC-8: where an MCP export goes. The decision module owns this interface; the filesystem and the
// session-folder write check are injected, so DecisionService takes no writer and tests need no real file (C-009).
import path from 'node:path';
import { DECISION_EXPORT_MAX_BYTES } from './decisionExportHtml.js';

/** The folder of exported files inside the calling session's folder, the one buildergate.editor.open_html uses. */
export const DECISION_EXPORT_DIR = '.buildergate/mcp-docs';

export interface DecisionExportWriteInput {
  /** The session whose folder takes the file. */
  sessionKey: string;
  /** A bare file name; a path is refused. */
  fileName: string;
  html: string;
}

export type DecisionExportWriteOutcome =
  | { ok: true; path: string; relativePath: string; bytes: number }
  | { ok: false; code: 'DECISION_EXPORT_NO_FOLDER'; reason: string }
  | { ok: false; code: 'DECISION_EXPORT_TOO_LARGE'; bytes: number }
  | { ok: false; code: 'DECISION_INVALID'; reason: string };

// @req FR-DEC-001 AC-15
/** Writes an exported decision file for a session. It has no way to read one back: an export is output, never state. */
export interface DecisionExportWriter {
  write(input: DecisionExportWriteInput): Promise<DecisionExportWriteOutcome>;
}

export interface DecisionExportWriterDeps {
  /** The absolute target of relativePath in the session's folder once the write check let it through; undefined (or a throw) when it did not. */
  resolveTarget(sessionKey: string, relativePath: string): Promise<string | undefined>;
  mkdir(dir: string): Promise<unknown>;
  writeFile(file: string, text: string): Promise<unknown>;
}

const noFolder = (reason: string): DecisionExportWriteOutcome => ({ ok: false, code: 'DECISION_EXPORT_NO_FOLDER', reason });
const BARE_FILE_NAME = /^[^\\/\u0000-\u001f]+$/;

// @req IR-DEC-007 AC-5 AC-6 AC-7 AC-8
// @req DR-DEC-001 AC-13
/**
 * <session folder>/.buildergate/mcp-docs/<fileName>, overwriting an earlier export of the same name. The bound is the
 * export bound of this module, not the editor's file size. A target that is not that file of the folder the check
 * resolved is refused, so nothing is written outside the session folder.
 */
export function createDecisionExportWriter(deps: DecisionExportWriterDeps): DecisionExportWriter {
  return {
    async write({ sessionKey, fileName, html }) {
      if (typeof fileName !== 'string' || !BARE_FILE_NAME.test(fileName) || fileName === '.' || fileName === '..') {
        return { ok: false, code: 'DECISION_INVALID', reason: 'the export file name must be a bare file name' };
      }
      const bytes = Buffer.byteLength(html, 'utf8');
      if (bytes > DECISION_EXPORT_MAX_BYTES) return { ok: false, code: 'DECISION_EXPORT_TOO_LARGE', bytes };
      const relativePath = DECISION_EXPORT_DIR + '/' + fileName;
      let target: string | undefined;
      try {
        target = await deps.resolveTarget(sessionKey, relativePath);
      } catch (error) {
        return noFolder(error instanceof Error ? error.message : String(error));
      }
      if (typeof target !== 'string' || target === '') return noFolder('the calling session has no folder to write the file into');
      if (!target.replace(/\\/g, '/').endsWith('/' + relativePath)) return noFolder('the write check resolved another file');
      await deps.mkdir(path.dirname(target));
      await deps.writeFile(target, html);
      return { ok: true, path: target, relativePath, bytes };
    },
  };
}
