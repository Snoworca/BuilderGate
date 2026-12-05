// SEC-DEC-003 AC-6 AC-7, SEC-DEC-002 AC-10: agent markdown as static HTML of the exported file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { renderDecisionExportMarkdown } from './decisionExportMarkdown.js';
import { DECISION_EXPORT_STRINGS } from './decisionExportForm.js';

const strings = DECISION_EXPORT_STRINGS.en;
const render = (text: string, references: Array<{ key: string; title: string; body: string | null; source: string | null }> = [], diagram?: (source: string) => string | null) =>
  renderDecisionExportMarkdown(text, { references, strings, ...(diagram ? { diagram } : {}) });

test('SEC-DEC-003 AC-6: text and attribute values are escaped, raw html and unknown nodes are text, tables have header cells', () => {
  const html = render('a <b>bold</b> & "q"\n\n<script>alert(1)</script>\n\nnote[^n]\n\n[^n]: <em>foot</em>\n\n| H1 | H2 |\n| -- | -- |\n| c1 | c2 |\n\n<https://e.example/?a=1&b="2">');
  assert.ok(!/<script|<b>|<em>/i.test(html), html);
  assert.ok(html.includes('&lt;b&gt;bold&lt;/b&gt;') && html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), html);
  assert.ok(html.includes('&lt;em&gt;foot&lt;/em&gt;'), 'a footnote definition is no known node: ' + html);
  assert.equal((html.match(/<th[ >]/g) ?? []).length, 2);
  assert.equal((html.match(/<td[ >]/g) ?? []).length, 2);
  assert.ok(html.includes('&amp;') && !/href="[^"]*"2"/.test(html), html);
});

test('SEC-DEC-003 AC-6: a reference key becomes a details and summary pair that needs no script', () => {
  const html = render('See AC-1 and AC-12, not XAC-1.', [{ key: 'AC-1', title: 'First <rule>', body: 'The **body**', source: 'spec.md' }]);
  assert.equal((html.match(/<details/g) ?? []).length, 1, html);
  assert.match(html, /<summary[^>]*>AC-1<\/summary>/);
  assert.ok(html.includes('First &lt;rule&gt;') && html.includes('<strong>body</strong>') && html.includes('spec.md'), html);
  assert.ok(!/<script|onclick/i.test(html));
  const inCode = render('Use `AC-1` here', [{ key: 'AC-1', title: 't', body: null, source: null }]);
  assert.ok(!inCode.includes('<details'), 'code keeps its text');
});

test('SEC-DEC-003 AC-7: only http and https links stay links, an image is its label, alt text and address in text', () => {
  const html = render('[ok](https://example.com/x "T") [js](javascript:alert(1)) [m](mailto:a@example.com) [rel](/local) ![alt text](https://example.com/p.png)');
  const anchors = html.match(/<a [^>]*>/g) ?? [];
  assert.equal(anchors.length, 1, html);
  assert.ok(anchors[0].includes('href="https://example.com/x"') && anchors[0].includes('target="_blank"') && anchors[0].includes('rel="noopener noreferrer"'), anchors[0]);
  assert.ok(!html.includes('javascript:') || !/href="javascript:/.test(html));
  assert.ok(!/<img/i.test(html));
  assert.ok(html.includes(strings.image) && html.includes('alt text') && html.includes('https://example.com/p.png'), html);
});

test('IR-DEC-006 AC-12: a mermaid fence is the diagram the caller resolves in a figure with a text alternative, else its source', () => {
  const asked: string[] = [];
  const drawn = render('```mermaid\ngraph TD; A-->B\n```', [], (source) => { asked.push(source); return '<svg id="d"></svg>'; });
  assert.deepEqual(asked, ['graph TD; A-->B']);
  assert.match(drawn, /<figure[^>]*>[\s\S]*<svg id="d"><\/svg>[\s\S]*<\/figure>/);
  assert.ok(drawn.includes('graph TD; A--&gt;B'), 'the source stays as the text alternative');
  const source = render('```mermaid\ngraph TD; A-->B\n```', [], () => null);
  assert.ok(!source.includes('<svg') && !source.includes('<figure'));
  assert.match(source, /<pre><code[^>]*>graph TD; A--&gt;B\n?<\/code><\/pre>/);
});

interface ParityCase { name: string; markdown: string; text: string[]; links: string[]; headerCells?: number }

test('SEC-DEC-002 AC-10: the serializer meets the shared parity fixture', () => {
  const fixture = JSON.parse(readFileSync(new URL('./decisionExportParityCases.json', import.meta.url), 'utf8')) as { cases: ParityCase[] };
  assert.ok(fixture.cases.length >= 8);
  for (const entry of fixture.cases) {
    const dom = new JSDOM('<!doctype html><body><div id="root">' + render(entry.markdown) + '</div></body>');
    try {
      const root = dom.window.document.getElementById('root');
      const text = (root?.textContent ?? '').replace(/\s+/g, ' ');
      for (const expected of entry.text) assert.ok(text.includes(expected), entry.name + ': text ' + JSON.stringify(expected) + ' in ' + JSON.stringify(text));
      const links = [...(root?.querySelectorAll('a[href]') ?? [])].map((anchor) => anchor.getAttribute('href'));
      assert.deepEqual(links, entry.links, entry.name);
      assert.equal(root?.querySelectorAll('img, script').length, 0, entry.name);
      if (entry.headerCells !== undefined) assert.equal(root?.querySelectorAll('th').length, entry.headerCells, entry.name);
    } finally {
      dom.window.close();
    }
  }
});
