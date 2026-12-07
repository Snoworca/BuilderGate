// The decision HTML card of a room (FR-MSG-039): which file names are decision files and result files, which window
// messages are taken as a result, and the bounded read of a result file. Pure: no DOM, no network.
// @req FR-MSG-039 AC-1 AC-6 AC-9

/** @req FR-MSG-039 AC-6: the largest result text taken, in UTF-8 bytes (the server's DECISION_RESULT_MAX_BYTES). */
export const DECISION_RESULT_MAX_BYTES = 64 * 1024;

/** @req FR-MSG-039 AC-1 */
const DECISION_FILE_NAME = /^DR-\d+-.+\.html?$/u;
/** @req FR-MSG-039 AC-9: DR-<n>-결과-<name>.txt, the name the form script and the server give a result. */
const DECISION_RESULT_FILE_NAME = /^(DR-\d+)-\u{acb0}\u{acfc}-.+\.txt$/u;

export type DecisionFileKind = 'request' | 'result';

/** @req FR-MSG-039 AC-1 AC-9 */
export function decisionFileKind(name: string): DecisionFileKind | null {
  if (DECISION_FILE_NAME.test(name)) return 'request';
  return DECISION_RESULT_FILE_NAME.test(name) ? 'result' : null;
}

/** @req FR-MSG-039 AC-9: the request a result file answers. */
export function decisionIdOfResultFile(name: string): string | null {
  return DECISION_RESULT_FILE_NAME.exec(name)?.[1] ?? null;
}

/** @req FR-MSG-039 AC-6 */
export function fitsDecisionResult(text: string): boolean {
  return new TextEncoder().encode(text).length <= DECISION_RESULT_MAX_BYTES;
}

/** @req FR-MSG-039 AC-6: the result text of a message from the frame's own window, or null for anything else. */
export function acceptDecisionResult(message: { source: unknown; data: unknown }, frame: unknown): string | null {
  if (frame === null || frame === undefined || message.source !== frame) return null;
  const data = message.data;
  if (typeof data !== 'object' || data === null) return null;
  const { type, text } = data as { type?: unknown; text?: unknown };
  return type === 'bgdr-result' && typeof text === 'string' && fitsDecisionResult(text) ? text : null;
}

/** @req FR-MSG-039 AC-9: at most maxBytes of a body as text; the rest of the stream is cancelled, not read. */
export async function readTextPrefix(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (body === null) return '';
  const reader = body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  while (length < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    const part = value.subarray(0, maxBytes - length);
    bytes.set(part, length);
    length += part.length;
  }
  if (length >= maxBytes) await reader.cancel();
  reader.releaseLock();
  return new TextDecoder().decode(bytes.subarray(0, length));
}
