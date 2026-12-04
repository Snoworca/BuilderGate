// FR-DEC-014: the keyboard shortcuts of the decision window, as a pure mapping from a key press to what it does.
// The window acts on the shortcut; this file checks which key means what, and that typing is never taken.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decisionShortcut,
  isTextField,
  itemAfter,
  nextUnansweredItem,
  type DecisionKeyInput,
} from '../../src/components/decision/decisionKeyboard.ts';
import { readDecisionDocument, EMPTY_CHOICE, type DecisionChoice } from '../../src/components/decision/decisionModel.ts';

const press = (key: string, mods: Partial<DecisionKeyInput> = {}): DecisionKeyInput => ({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...mods });
/** The shortcut as kind:step or kind:index, so the comparison does not depend on the order of its fields. */
const shortcut = (key: string, mods: Partial<DecisionKeyInput> = {}, inTextField = false): string => {
  const result = decisionShortcut(press(key, mods), inTextField);
  if (result === null) return 'null';
  if (result.kind === 'move') return 'move:' + result.step;
  if (result.kind === 'pick') return 'pick:' + result.index;
  return result.kind;
};

test('FR-DEC-014 AC-4: J and Alt+Down move to the next item, K and Alt+Up to the previous one', () => {
  assert.equal(shortcut('j'), 'move:1');
  assert.equal(shortcut('J', { shiftKey: true }), 'move:1');
  assert.equal(shortcut('ArrowDown', { altKey: true }), 'move:1');
  assert.equal(shortcut('k'), 'move:-1');
  assert.equal(shortcut('K', { shiftKey: true }), 'move:-1');
  assert.equal(shortcut('ArrowUp', { altKey: true }), 'move:-1');
});

test('FR-DEC-014 AC-4: N goes to the next unanswered item, 1 to 9 pick that option of the current item', () => {
  assert.equal(shortcut('n'), 'next-unanswered');
  assert.equal(shortcut('N', { shiftKey: true }), 'next-unanswered');
  for (let digit = 1; digit <= 9; digit += 1) {
    assert.equal(shortcut(String(digit)), 'pick:' + (digit - 1), String(digit));
  }
  assert.equal(shortcut('0'), 'null', '0 picks nothing');
});

test('FR-DEC-014 AC-4: Ctrl+Enter and Cmd+Enter decide, Esc closes', () => {
  assert.equal(shortcut('Enter', { ctrlKey: true }), 'decide');
  assert.equal(shortcut('Enter', { metaKey: true }), 'decide');
  assert.equal(shortcut('Enter'), 'null', 'a plain Enter is left alone');
  assert.equal(shortcut('Escape'), 'close');
});

test('FR-DEC-014 AC-4: inside a text field single-character keys are typed, while Ctrl or Cmd+Enter, Esc and Alt+Up or Down still act', () => {
  for (const key of ['j', 'k', 'n', 'J', '1', '9']) assert.equal(shortcut(key, {}, true), 'null', key);
  assert.equal(shortcut('Enter', { ctrlKey: true }, true), 'decide');
  assert.equal(shortcut('Enter', { metaKey: true }, true), 'decide');
  assert.equal(shortcut('Escape', {}, true), 'close');
  assert.equal(shortcut('ArrowDown', { altKey: true }, true), 'move:1');
  assert.equal(shortcut('ArrowUp', { altKey: true }, true), 'move:-1');
});

test('FR-DEC-014 AC-4: a single-character key with Ctrl, Cmd or Alt, a plain arrow and a key while composing are no shortcut', () => {
  assert.equal(shortcut('j', { ctrlKey: true }), 'null');
  assert.equal(shortcut('k', { metaKey: true }), 'null');
  assert.equal(shortcut('n', { altKey: true }), 'null');
  assert.equal(shortcut('1', { ctrlKey: true }), 'null');
  assert.equal(shortcut('ArrowDown'), 'null');
  assert.equal(shortcut('ArrowUp'), 'null');
  assert.equal(shortcut('j', { isComposing: true }), 'null');
  assert.equal(shortcut('Escape', { isComposing: true }), 'null', 'Esc while composing ends the composition, not the window');
});

test('FR-DEC-014 AC-4: with a non-Latin input source (Korean) J, K, N and 1 to 9 are read from the physical key', () => {
  assert.equal(shortcut('ㅓ', { code: 'KeyJ' }), 'move:1');
  assert.equal(shortcut('ㅏ', { code: 'KeyK' }), 'move:-1');
  assert.equal(shortcut('ㅜ', { code: 'KeyN' }), 'next-unanswered');
  assert.equal(shortcut('ㅓ', { code: 'KeyJ', shiftKey: true }), 'move:1');
  assert.equal(shortcut('ㅓ', { code: 'KeyJ' }, true), 'null', 'still typed inside a text field');
  assert.equal(shortcut('ㅓ', { code: 'KeyJ', ctrlKey: true }), 'null');
  assert.equal(shortcut('ㅁ', { code: 'KeyA' }), 'null', 'a letter that is no shortcut stays none');
  assert.equal(shortcut('j', { code: 'KeyC' }), 'move:1', 'a Latin layout (Dvorak) keeps the printed key');
  assert.equal(shortcut('k', { code: 'KeyV' }), 'move:-1');
  assert.equal(shortcut('š', { code: 'Digit3' }), 'pick:2', 'a layout whose digit row types letters (Czech) still picks');
  assert.equal(shortcut('#', { code: 'Digit3', shiftKey: true }), 'null', 'a Latin symbol keeps meaning no shortcut');
  assert.equal(shortcut('ㅓ'), 'null', 'without a code nothing is guessed');
});

test('FR-DEC-014 AC-4: text fields are textareas, typed inputs and editable elements, not radios, checkboxes or buttons', () => {
  assert.equal(isTextField({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTextField({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(isTextField({ tagName: 'INPUT', type: 'search' }), true);
  assert.equal(isTextField({ tagName: 'INPUT' }), true, 'an input without a type is a text input');
  assert.equal(isTextField({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTextField({ tagName: 'SELECT' }), true);
  assert.equal(isTextField({ tagName: 'INPUT', type: 'radio' }), false);
  assert.equal(isTextField({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isTextField({ tagName: 'BUTTON' }), false);
  assert.equal(isTextField({ tagName: 'ARTICLE' }), false);
  assert.equal(isTextField(null), false);
});

test('FR-DEC-014 AC-4: moving stops at the first and last item; with no current item J starts at the first and K at the last', () => {
  assert.equal(itemAfter(2, 6, 1), 3);
  assert.equal(itemAfter(2, 6, -1), 1);
  assert.equal(itemAfter(6, 6, 1), 6);
  assert.equal(itemAfter(1, 6, -1), 1);
  assert.equal(itemAfter(null, 6, 1), 1);
  assert.equal(itemAfter(null, 6, -1), 6);
  assert.equal(itemAfter(null, 0, 1), null, 'a request without items has nowhere to go');
});

test('FR-DEC-014 AC-4: N finds the next unanswered item after the current one, wrapping round, or none when all are answered', () => {
  const doc = readDecisionDocument({
    title: 't',
    items: [1, 2, 3, 4].map((no) => ({ key: 'i' + no, type: 'single', title: 'Q' + no, options: [{ key: 'a', label: 'A' }] })),
  });
  const chosen: DecisionChoice = { ...EMPTY_CHOICE, selected: ['a'] };
  const choices = [EMPTY_CHOICE, chosen, chosen, EMPTY_CHOICE];
  assert.equal(nextUnansweredItem(doc, choices, 1), 4);
  assert.equal(nextUnansweredItem(doc, choices, 4), 1, 'wraps round to the first');
  assert.equal(nextUnansweredItem(doc, choices, null), 1);
  assert.equal(nextUnansweredItem(doc, [chosen, chosen, chosen, chosen], 2), null);
});
