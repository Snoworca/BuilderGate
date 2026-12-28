// SEC-MCP-007: the one rule for a prompt that goes into a terminal: text, tabs and line breaks, never a key.
import { buildRoomPaste } from './messenger/pasteFrame.js';

/** A CR would act as Enter, so every line break is an LF. */
export function withLfLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** A control character would act as a key. Tabs and line breaks stay. */
export function withoutControlCharacters(text: string): string {
  return withLfLineBreaks(text).replace(/(?![\t\n])\p{Cc}/gu, '');
}

// @req SEC-MCP-007 AC-1
export function hasControlCharacters(text: string): boolean {
  return withoutControlCharacters(text) !== withLfLineBreaks(text);
}

export const CONTROL_CHARACTERS_REFUSED = 'no control characters other than tabs and line breaks';

/** Text that runs nothing when it is typed without Enter; null when its line breaks would. */
export function unsentText(text: string, bracketed: boolean): string | null {
  if (!text.includes('\n')) return text;
  const paste = buildRoomPaste(text, { bracketed, submit: false });
  return paste.ok ? paste.body : null;
}
