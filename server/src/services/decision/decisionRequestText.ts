// The text of a stored request as the formatter and the answer check both read it, the one way the decision
// limits count characters, and the item types a request may use.

// @req IR-DEC-001 AC-4
/** A field of the stored request as text, so answers are checked against the option keys the result shows. */
export const textOf = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));

// @req FR-DEC-005 AC-1
// @req FR-DEC-017 AC-13
/** A key that is itself wrapped in round or square brackets, such as "(a)" or "[a]". The form script of an exported file is built with this pattern. */
export const OPTION_KEY_BRACKETED = /^(?:\(.*\)|\[.*\])$/s;

// @req FR-DEC-005 AC-1
// @req FR-DEC-017 AC-13
/** An option key as every result text marks it: in round brackets, unless the key already has brackets of its own. */
export const optionKeyMark = (key: string): string => (OPTION_KEY_BRACKETED.test(key) ? key : '(' + key + ')');

export const DECISION_ITEM_TYPES = ['single', 'multiple', 'text'] as const;

export const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

export const isFilledText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

// @req IR-DEC-001 AC-4
// @req FR-DEC-005 AC-5
/** Counted in characters (code points), not UTF-16 code units; stops counting once past the limit. */
export function isLongerThan(text: string, maxCharacters: number): boolean {
  if (text.length <= maxCharacters) return false;
  let characters = 0;
  for (const _character of text) {
    characters += 1;
    if (characters > maxCharacters) return true;
  }
  return false;
}
