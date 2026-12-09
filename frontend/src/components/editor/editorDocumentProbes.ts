/**
 * The localhost-only editor probe registry (FR-MDE-005), apart from
 * `EditorDocumentPanel.tsx` so the window layer, which loads at startup, can expose
 * it without loading CodeMirror; the panel registers into it when it mounts.
 * @req PERF-BGSTAB-034 AC-1
 */

/**
 * What a mounted panel is handing the editor, kept so a caller outside React
 * can read it. `extensions` is held as the array object rather than its
 * contents, because what has to be observable is whether the reference changed.
 * @req FR-MDE-005
 */
export interface EditorDocumentProbe {
  documentId: string;
  markdownSource: string;
  extensions: object;
  setReadOnly: (readOnly: boolean) => boolean;
}

/**
 * Keyed by file path, which is what identifies a document here. Several
 * documents are open at once, so a single set of values would answer for
 * whichever of them mounted last rather than for the one being asked about.
 * @req FR-MDE-005
 */
export const editorDocumentProbes = new Map<string, EditorDocumentProbe>();

/**
 * One number per `extensions` array object, so equal numbers mean the same
 * array. A WeakMap rather than a field written onto the array: the numbering
 * must not keep a closed document's extensions alive, and must not write to a
 * value the editor owns.
 * @req FR-MDE-005
 */
const extensionsTokens = new WeakMap<object, number>();
let nextExtensionsToken = 1;

// @req FR-MDE-005
function extensionsTokenOf(extensions: object): number {
  const existing = extensionsTokens.get(extensions);
  if (existing !== undefined) {
    return existing;
  }

  const token = nextExtensionsToken;
  nextExtensionsToken += 1;
  extensionsTokens.set(extensions, token);

  return token;
}

/**
 * What the panel holding `filePath` is passing to the editor, or undefined when
 * no panel holds it. An absent panel answers `undefined` rather than empty
 * values, so "not open" and "open and passing nothing" stay apart.
 *
 * Gated to localhost even though it only reads: `markdownSource` is the whole
 * file as it was read from disk, which is more than the retained-state reads
 * `terminalDebugCapture` already gates.
 * @req FR-MDE-005
 */
export function readEditorProbe(filePath: string): {
  documentId: string;
  markdownSource: string;
  extensionsToken: number;
} | undefined {
  if (!isLocalhostOrigin()) {
    return undefined;
  }

  const probe = editorDocumentProbes.get(filePath);
  if (probe === undefined) {
    return undefined;
  }

  return {
    documentId: probe.documentId,
    markdownSource: probe.markdownSource,
    extensionsToken: extensionsTokenOf(probe.extensions),
  };
}

/**
 * Drives the editor handle the panel holding `filePath` owns, answering whether
 * it reached one. No control draws read-only, so this is the only mechanism the
 * application has for it.
 *
 * Confined to localhost, like the read above and like every call
 * `terminalDebugCapture` gates -- that module gates its reads as well as its
 * writes, and this pair follows it on both.
 * @req FR-MDE-005
 */
export function setEditorReadOnly(filePath: string, readOnly: boolean): boolean {
  if (!isLocalhostOrigin()) {
    return false;
  }

  const probe = editorDocumentProbes.get(filePath);

  return probe === undefined ? false : probe.setReadOnly(readOnly);
}

// @req FR-MDE-005
function isLocalhostOrigin(): boolean {
  // Answers false rather than throwing where there is no DOM at all, so a
  // caller outside a browser is refused instead of crashed.
  if (typeof window === 'undefined') {
    return false;
  }

  return ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);
}
