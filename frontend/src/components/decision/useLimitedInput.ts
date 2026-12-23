import { useRef } from 'react';
import type { ChangeEvent, CompositionEvent } from 'react';
import { limitInsertedCodePoints } from './decisionModel.ts';

// @req FR-DEC-003 AC-16
// @req FR-DEC-007 AC-29
/**
 * The handlers of a field that shows value, held to max code points (null: any length). The native maxlength counts
 * UTF-16 units, so the limit is kept here: of an edit over it only what was inserted is cut, never the text already in
 * the field, and only once an IME composition has ended, never while text is composed.
 */
export function useLimitedInput(value: string, max: number | null, apply: (value: string) => void) {
  /** The text of the field when the IME composition under way began; null while none is. */
  const composedFrom = useRef<string | null>(null);
  return {
    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => apply(composedFrom.current === null ? limitInsertedCodePoints(value, event.target.value, max) : event.target.value),
    onCompositionStart: () => { composedFrom.current = value; },
    onCompositionEnd: (event: CompositionEvent<HTMLTextAreaElement>) => {
      const before = composedFrom.current ?? value;
      composedFrom.current = null;
      const typed = event.currentTarget.value;
      const kept = limitInsertedCodePoints(before, typed, max);
      if (kept !== typed) apply(kept);
    },
  };
}
