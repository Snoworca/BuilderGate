// FR-DEC-014: the keyboard shortcuts of the decision window, as a pure mapping from a key press to what it does.
// The window listens on its own element, so the keys act only while the focus is inside it (AC-5).
import { EMPTY_CHOICE, isUnanswered, type DecisionChoice, type DecisionDocument } from './decisionModel.ts';

export type DecisionShortcut =
  | { kind: 'move'; step: 1 | -1 }
  | { kind: 'next-unanswered' }
  | { kind: 'pick'; index: number }
  | { kind: 'decide' }
  | { kind: 'close' };

/** The fields of a KeyboardEvent a shortcut is read from. */
export interface DecisionKeyInput {
  key: string;
  /** The physical key (KeyJ, Digit1); read when key is a character outside ASCII, as a non-Latin input source types. */
  code?: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

/** The fields of an element that tell whether keys typed there are text. */
export interface DecisionKeyTarget {
  tagName: string;
  type?: string;
  isContentEditable?: boolean;
}

/** Input types whose keys are not text; any other input takes the key as a character. */
const NON_TEXT_INPUTS = ['radio', 'checkbox', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image'];

// @req FR-DEC-014 AC-4
/** Whether a key pressed in this element is typed into it: a textarea, a select, an editable element or a text-like input. */
export function isTextField(target: DecisionKeyTarget | null): boolean {
  if (target === null) return false;
  if (target.isContentEditable === true) return true;
  const tag = target.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return tag === 'INPUT' && !NON_TEXT_INPUTS.includes((target.type ?? 'text').toLowerCase());
}

// @req FR-DEC-014 AC-4
/**
 * The shortcut a key press means, or null. Ctrl or Cmd+Enter, Esc and Alt+Up or Down act anywhere in the window;
 * J, K, N and 1 to 9 act only outside text fields and without Ctrl, Cmd or Alt. Nothing acts while composing.
 */
export function decisionShortcut(event: DecisionKeyInput, inTextField: boolean): DecisionShortcut | null {
  if (event.isComposing === true) return null;
  if (event.key === 'Enter') return event.ctrlKey || event.metaKey ? { kind: 'decide' } : null;
  if (event.key === 'Escape') return { kind: 'close' };
  if (event.altKey && !event.ctrlKey && !event.metaKey) {
    if (event.key === 'ArrowDown') return { kind: 'move', step: 1 };
    if (event.key === 'ArrowUp') return { kind: 'move', step: -1 };
  }
  if (inTextField || event.altKey || event.ctrlKey || event.metaKey || event.key.length !== 1) return null;
  const key = event.key.charCodeAt(0) > 0x7f ? physicalKey(event.code) : event.key.toLowerCase();
  if (key === 'j') return { kind: 'move', step: 1 };
  if (key === 'k') return { kind: 'move', step: -1 };
  if (key === 'n') return { kind: 'next-unanswered' };
  if (key >= '1' && key <= '9') return { kind: 'pick', index: Number(key) - 1 };
  return null;
}

/** The letter or digit printed on a QWERTY key (KeyJ is j, Digit1 is 1), or '' for any other key. */
function physicalKey(code: string | undefined): string {
  const match = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(code ?? '');
  return match === null ? '' : (match[1] ?? match[2]).toLowerCase();
}

// @req FR-DEC-014 AC-4
/** The item a move lands on, staying within the first and last; from no item, forward starts at the first and back at the last. */
export function itemAfter(current: number | null, total: number, step: 1 | -1): number | null {
  if (total < 1) return null;
  if (current === null) return step === 1 ? 1 : total;
  return Math.min(total, Math.max(1, current + step));
}

// @req FR-DEC-014 AC-4
/** The first unanswered item after the current one, wrapping round to the start, or null when every item is answered. */
export function nextUnansweredItem(doc: DecisionDocument, choices: readonly DecisionChoice[], current: number | null): number | null {
  const total = doc.items.length;
  const start = current ?? 0;
  for (let offset = 1; offset <= total; offset += 1) {
    const no = ((start + offset - 1) % total) + 1;
    if (isUnanswered(doc.items[no - 1], choices[no - 1] ?? EMPTY_CHOICE)) return no;
  }
  return null;
}
