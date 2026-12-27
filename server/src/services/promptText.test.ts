// SEC-MCP-007: the one rule for control characters in a prompt that goes into a terminal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasControlCharacters, unsentText, withLfLineBreaks, withoutControlCharacters } from './promptText.js';

test('SEC-MCP-007 AC-1: every control character but tab and line break is found, C1 and DEL too', () => {
  for (let code = 0; code <= 0x9f; code += 1) {
    const isControl = code < 0x20 || code >= 0x7f;
    const isAllowed = code === 0x09 || code === 0x0a || code === 0x0d;
    assert.equal(hasControlCharacters(`a${String.fromCharCode(code)}b`), isControl && !isAllowed, code.toString(16));
  }
});

test('SEC-MCP-007 AC-3: Korean, emoji, tabs and lines stay as they are; a CR counts as a line break', () => {
  const text = '한글 👩‍💻 é\t탭\n둘째 줄';
  assert.equal(hasControlCharacters(text), false);
  assert.equal(withoutControlCharacters(text), text);
  assert.equal(withLfLineBreaks('a\r\nb\rc'), 'a\nb\nc');
});

test('SEC-MCP-007 AC-3: several lines go without Enter only as one bracketed paste', () => {
  assert.equal(unsentText('한 줄', false), '한 줄');
  assert.equal(unsentText('a\nb', true), '\u001b[200~a\nb\u001b[201~');
  assert.equal(unsentText('a\nb', false), null);
});
