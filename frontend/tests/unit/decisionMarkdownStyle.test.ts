// FR-DEC-003 AC-21 AC-22: the background keeps its box, and agent markdown reads in the GitHub markdown style, drawn by
// DecisionWindow.css rules that use colour tokens only. Reads the stylesheet; the browser measurement is not part of this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../../src/components/decision/DecisionWindow.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
  selectors: match[1].split(',').map((part) => part.trim().replace(/\s+/g, ' ')),
  body: match[2],
}));
/** The declarations of every rule that names the selector, later ones winning. */
function decls(selector: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const block of blocks) {
    if (!block.selectors.includes(selector)) continue;
    for (const part of block.body.split(';')) {
      const at = part.indexOf(':');
      if (at > 0) found.set(part.slice(0, at).trim(), part.slice(at + 1).trim().replace(/\s+/g, ' '));
    }
  }
  return found;
}
const has = (selector: string, property: string, value: string) => {
  assert.equal(decls(selector).get(property), value, selector + ' { ' + property + ' }');
};

// @req FR-DEC-003 AC-21
test('FR-DEC-003 AC-21: the background section keeps its box and left offset: no card border, padding, background or shadow', () => {
  const background = decls('.decision-background');
  for (const property of ['border', 'border-left', 'padding', 'padding-left', 'background', 'background-color', 'box-shadow', 'margin-left']) {
    assert.equal(background.has(property), false, '.decision-background ' + property);
  }
});

// @req FR-DEC-003 AC-22
test('FR-DEC-003 AC-22: blocks have a 16px bottom margin and no outer margin at the ends, and the text is 1.5 high', () => {
  has('.decision-md', 'line-height', '1.5');
  for (const block of ['p', '.decision-md-p', 'ul', 'ol', 'table', 'pre', 'blockquote']) has('.decision-md ' + block, 'margin', '0 0 16px');
  has('.decision-md > :first-child', 'margin-top', '0');
  has('.decision-md > :last-child', 'margin-bottom', '0');
});

// @req FR-DEC-003 AC-22
test('FR-DEC-003 AC-22: headings are 600 at 1.25 with 24px above and 16px below, sized as on GitHub, h1 and h2 ruled', () => {
  const sizes: Record<string, string> = { h1: '2em', h2: '1.5em', h3: '1.25em', h4: '1em', h5: '0.875em', h6: '0.85em' };
  for (const [level, size] of Object.entries(sizes)) {
    const selector = '.decision-md ' + level;
    has(selector, 'font-weight', '600');
    has(selector, 'line-height', '1.25');
    has(selector, 'margin', '24px 0 16px');
    has(selector, 'font-size', size);
  }
  for (const level of ['h1', 'h2']) {
    has('.decision-md ' + level, 'padding-bottom', '0.3em');
    has('.decision-md ' + level, 'border-bottom', '1px solid var(--line)');
  }
  has('.decision-md h6', 'color', 'var(--fg-muted)');
});

// @req FR-DEC-003 AC-22
test('FR-DEC-003 AC-22: lists sit 2em in so the markers stay in the box, nest with no extra gap, items 0.25em apart and task items without a bullet', () => {
  for (const list of ['ul', 'ol']) has('.decision-md ' + list, 'padding-left', '2em');
  for (const nested of ['ul ul', 'ul ol', 'ol ol', 'ol ul']) {
    has('.decision-md ' + nested, 'margin-top', '0');
    has('.decision-md ' + nested, 'margin-bottom', '0');
  }
  has('.decision-md li + li', 'margin-top', '0.25em');
  has('.decision-md .task-list-item', 'list-style-type', 'none');
});

// @req FR-DEC-003 AC-22
test('FR-DEC-003 AC-22: inline code, code blocks, quotes, tables, rules and links as on GitHub', () => {
  has('.decision-md code', 'font-family', 'var(--font-mono)');
  has('.decision-md code', 'font-size', '0.85em');
  has('.decision-md code', 'padding', '0.2em 0.4em');
  has('.decision-md code', 'background', 'var(--bg-sunken)');
  has('.decision-md code', 'border-radius', '6px');
  has('.decision-md pre', 'padding', '16px');
  has('.decision-md pre', 'background', 'var(--bg-sunken)');
  has('.decision-md pre', 'border-radius', '6px');
  has('.decision-md pre', 'overflow-x', 'auto');
  has('.decision-md pre code', 'padding', '0');
  has('.decision-md pre code', 'background', 'transparent');
  has('.decision-md blockquote', 'padding', '0 1em');
  has('.decision-md blockquote', 'border-left', '0.25em solid var(--line-strong)');
  has('.decision-md blockquote', 'color', 'var(--fg-muted)');
  for (const cell of ['th', 'td']) {
    has('.decision-md ' + cell, 'padding', '6px 13px');
    has('.decision-md ' + cell, 'border', '1px solid var(--line)');
  }
  has('.decision-md tr:nth-child(2n)', 'background', 'var(--bg-sunken)');
  has('.decision-md hr', 'border-top', '0.25em solid var(--line)');
  has('.decision-md hr', 'margin', '24px 0');
  has('.decision-md a', 'color', 'var(--accent-text)');
});

// @req FR-DEC-003 AC-22
test('FR-DEC-003 AC-22: the markdown rules name colours by token only', () => {
  const literal = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|:\s*(?:white|black|red|blue|green|gray|grey)\b/i;
  const offending = blocks.filter((block) => block.selectors.some((selector) => selector.includes('.decision-md')) && literal.test(block.body));
  assert.deepEqual(offending.map((block) => block.selectors.join(', ')), []);
});
