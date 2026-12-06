// FR-DEC-016 AC-11 AC-12, FR-DEC-017, SEC-DEC-003 AC-1..AC-8, IR-DEC-006 AC-12, NFR-DEC-001 AC-3, FR-DEC-001 AC-11:
// the one builder of the exported file. Pure: every input is passed in, nothing is read from a file, the clock or a DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import {
  DECISION_EXPORT_MAX_BYTES, buildDecisionExportHtml, decisionExportFileName, isExportableSvg,
  type DecisionExportInput,
} from './decisionExportHtml.js';
import { DECISION_EXPORT_FORM_SCRIPT, DECISION_EXPORT_STRINGS, DECISION_EXPORT_THEME_TOKENS, decisionExportLang } from './decisionExportForm.js';
import type { DecisionRecord } from './DecisionService.js';
import { buildDecisionHtmlDocument } from './decisionHtmlFrame.js';

const FENCE = 'graph TD; A-->B';
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const request = {
  title: 'Login </script><script>alert(1)</script> \u2028 plan',
  lang: 'en',
  background: 'Why **now**. See AC-1.\n\n```mermaid\n' + FENCE + '\n```',
  references: [{ key: 'AC-1', title: 'Rule one', body: 'Body text', source: 'spec' }],
  items: [
    { key: 'store', type: 'single', title: 'Token store', question: 'Where?', detail: 'Some *detail*', options: [
      { key: 'a', label: 'Cookie', description: 'Http only', pros: ['safe'], cons: ['size'], recommended: true, recommendReason: 'default' },
      { key: 'b', label: 'Local <b>storage</b>' }] },
    { key: 'os', type: 'multiple', title: 'Platforms', min: 2, max: 2, allowOther: false, options: [{ key: 'l', label: 'Linux' }, { key: 'w', label: 'Windows' }, { key: 'm', label: 'macOS' }] },
    { type: 'text', title: 'Anything else?', maxLength: 5, placeholder: 'free' },
  ],
};
const record = (over: Partial<DecisionRecord> = {}): DecisionRecord => ({
  id: 'DR-3', title: 'Login plan', status: 'pending', revision: 0, formTypes: ['single', 'multiple', 'text'], requesterSessionKey: 'k', requesterAlias: 'ZetaBot',
  requesterTabId: null, agentKind: null, workspaceId: null, workspaceName: null, cwd: null, docHash: 'f'.repeat(64), urlPath: '/decisions/DR-3', replacesId: null,
  overallNote: null, createdAt: '2026-12-05T00:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null, deliveryTargetSessionKey: null,
  deliveryEnter: null, deliveredAt: null, deliveredText: null, stale: false, replacedBy: null, requesterAlive: true, request, draft: [], answers: [], ...over,
} as DecisionRecord);
const input = (over: Partial<DecisionExportInput> = {}): DecisionExportInput => ({
  record: record(), request, explanations: [], senderDraft: null, theme: 'dark', lang: 'en', savedAt: '2026-12-05T03:00:00.000Z', diagrams: [], ...over,
});
const build = (over: Partial<DecisionExportInput> = {}) => buildDecisionExportHtml(input(over));
const count = (text: string, pattern: RegExp): number => (text.match(pattern) ?? []).length;
const jsonBlock = (html: string): string => {
  const open = '<script type="application/json" id="bgdr-request">';
  const from = html.indexOf(open) + open.length;
  return html.slice(from, html.indexOf('</script>', from));
};

test('FR-DEC-001 AC-11: one pure builder returns html, bytes, fileName and the diagram counts', () => {
  const first = build();
  assert.deepEqual(Object.keys(first).sort(), ['bytes', 'diagrams', 'fileName', 'html']);
  assert.equal(first.bytes, Buffer.byteLength(first.html, 'utf8'));
  assert.deepEqual(first.diagrams, { drawn: 0, asSource: 1 });
  assert.equal(sha(build().html), sha(first.html), 'the same input gives the same bytes');
  assert.equal(DECISION_EXPORT_MAX_BYTES, 5 * 1024 * 1024);
});

test('SEC-DEC-003 AC-1: doctype, lang and theme on html, and the CSP meta first in head right after the charset', () => {
  const { html } = build();
  const hash = createHash('sha256').update(DECISION_EXPORT_FORM_SCRIPT, 'utf8').digest('base64');
  const csp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-" + hash + "'; img-src data:; base-uri 'none'; form-action 'none'";
  const head = '<!doctype html>\n<html lang="en" data-decision-theme="dark">\n<head>\n<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="' + csp + '">';
  assert.equal(html.slice(0, head.length), head);
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<style') && html.indexOf('<style') < html.indexOf('<script'));
  assert.match(build({ theme: 'light', lang: 'ko' }).html, /<html lang="ko" data-decision-theme="light">/);
});

test('SEC-DEC-003 AC-2 AC-3: one style, one JSON data block and one script that is the fixed constant, no external resource', () => {
  const { html } = build();
  assert.equal(count(html, /<style/g), 1);
  assert.equal(count(html, /<script/g), 2);
  assert.equal(count(html, /<script type="application\/json" id="bgdr-request">/g), 1);
  assert.equal(count(html, /<link|<iframe|<img|<object|<embed|@font-face|@import|<base/gi), 0);
  const from = html.lastIndexOf('<script>') + '<script>'.length;
  assert.equal(html.slice(from, html.indexOf('</script>', from)) === DECISION_EXPORT_FORM_SCRIPT, true, 'the script is the constant, byte for byte');
  const other = build({ request: { ...request, title: 'Another' }, theme: 'light' }).html;
  const otherFrom = other.lastIndexOf('<script>') + '<script>'.length;
  assert.equal(other.slice(otherFrom, other.indexOf('</script>', otherFrom)) === DECISION_EXPORT_FORM_SCRIPT, true);
  assert.ok(!DECISION_EXPORT_FORM_SCRIPT.includes('</script') && !DECISION_EXPORT_FORM_SCRIPT.includes('<!--'));
});

test('SEC-DEC-003 AC-5: the request data is a non-executing JSON block that agent text cannot close', () => {
  const { html } = build();
  const block = jsonBlock(html);
  assert.equal(/[<>&\u2028\u2029]/.test(block), false, 'no raw <, >, &, U+2028 or U+2029');
  assert.ok(block.includes('\\u003c') && block.includes('\\u2028'));
  const manifest = JSON.parse(block) as Record<string, unknown> & { items: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(manifest), ['v', 'id', 'hash', 'title', 'lang', 'savedAt', 'items', 'labels']);
  assert.equal(manifest.title, request.title);
  assert.equal(manifest.id, 'DR-3');
  assert.equal(manifest.hash, 'f'.repeat(64));
  assert.equal(manifest.savedAt, '2026-12-05T03:00:00.000Z');
  for (const item of manifest.items) assert.deepEqual(Object.keys(item), ['no', 'key', 'type', 'min', 'max', 'maxLength', 'allowOther', 'options']);
  assert.deepEqual(manifest.items[1], { no: 2, key: 'os', type: 'multiple', min: 2, max: 2, maxLength: null, allowOther: false, options: [{ key: 'l', label: 'Linux' }, { key: 'w', label: 'Windows' }, { key: 'm', label: 'macOS' }] });
  assert.equal(count(html, /<script>alert/g), 0, 'agent text is escaped in the static body too');
});

test('FR-DEC-017 AC-1 AC-2: the top notice in the file language names no sender, agent text is not translated', () => {
  const en = build().html;
  for (const line of DECISION_EXPORT_STRINGS.en.notice) assert.ok(en.includes(line), line);
  assert.ok(!en.includes('ZetaBot'), 'the requester alias is not written');
  const ko = build({ lang: 'ko' }).html;
  for (const line of DECISION_EXPORT_STRINGS.ko.notice) assert.ok(ko.includes(line), line);
  assert.ok(ko.includes('Token store') && ko.includes('Cookie'));
  assert.equal(decisionExportLang('ko-KR', 'en', 'en'), 'ko');
  assert.equal(decisionExportLang(undefined, 'ko', 'en'), 'ko');
  assert.equal(decisionExportLang(undefined, 'fr', 'ko'), 'ko');
  assert.equal(decisionExportLang(undefined, undefined, null), 'en');
  assert.match(build({ lang: undefined, request: { ...request, lang: 'ko' } }).html, /<html lang="ko"/);
  assert.match(DECISION_EXPORT_STRINGS.en.notice.join(' '), /internet/);
});

test('FR-DEC-017 AC-3 AC-4 AC-5: each item is a fieldset of real inputs and labels with write my own, decide later and notes', () => {
  const { html } = build();
  assert.equal(count(html, /<fieldset/g), 3);
  assert.equal(count(html, /<input type="radio" [^>]*data-bgdr-option="1"/g), 2);
  assert.equal(count(html, /<input type="checkbox" [^>]*data-bgdr-option="2"/g), 3);
  assert.equal(count(html, /<textarea [^>]*data-bgdr-text="3"/g), 1);
  assert.equal(count(html, /data-bgdr-other="1"/g), 1, 'write my own unless allowOther is false');
  assert.equal(count(html, /data-bgdr-other="2"/g), 0);
  assert.equal(count(html, /data-bgdr-later="\d"/g), 3);
  assert.equal(count(html, /<textarea [^>]*data-bgdr-note="\d"/g), 3);
  assert.equal(count(html, /<textarea [^>]*id="bgdr-overall"/g), 1);
  assert.ok(count(html, /<label/g) >= 8);
  assert.ok(html.includes('Local &lt;b&gt;storage&lt;/b&gt;'));
});

test('FR-DEC-017 AC-6: a sender draft marks options and shows notes as text, every input stays unchecked and empty', () => {
  const { html } = build({ senderDraft: { answers: [
    { itemNo: 1, selectedOptionKeys: ['a'], otherText: null, text: null, note: 'sender says <hi>', via: 'user' },
    { itemNo: 3, selectedOptionKeys: [], otherText: null, text: 'typed', note: null, via: 'user' }], overallNote: 'overall from sender' } });
  assert.equal(count(html, / checked[ >=]| selected[ >=]/g), 0);
  for (const area of html.match(/<textarea[^>]*>[^<]*<\/textarea>/g) ?? []) assert.match(area, /<textarea[^>]*><\/textarea>/);
  assert.equal(count(html, / value="typed"/g), 0);
  assert.equal(count(html, new RegExp(DECISION_EXPORT_STRINGS.en.senderChoice, 'g')), 1);
  assert.ok(html.includes('sender says &lt;hi&gt;') && html.includes('overall from sender') && html.includes('typed'));
  assert.equal(count(build().html, new RegExp(DECISION_EXPORT_STRINGS.en.senderChoice, 'g')), 0);
});

test('FR-DEC-017 AC-7: explanation questions and answers are shown, with no control that asks a new one', () => {
  const { html } = build({ explanations: [{ id: 'Q1', itemNo: 1, question: 'Why <cookie>?', state: 'answered', askedAt: '2026-12-05T01:00:00.000Z', deliveryState: 'delivered',
    answers: [{ seq: 1, body: 'Because **safe** <script>x</script>', answeredAt: '2026-12-05T01:01:00.000Z', answeredBySessionKey: 'k', answeredByAlias: 'Agent X' }] }] });
  assert.ok(html.includes('Why &lt;cookie&gt;?') && html.includes('<strong>safe</strong>') && html.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(html.includes(DECISION_EXPORT_STRINGS.en.noteHint));
  assert.equal(count(html, /data-bgdr-ask|<button[^>]*explain/gi), 0);
});

test('FR-DEC-017 AC-8 AC-11 AC-12: a pending file has the name field, one status line and the two result buttons, off at first', () => {
  const { html } = build();
  assert.equal(count(html, /<input [^>]*id="bgdr-name"/g), 1);
  assert.equal(count(html, /id="bgdr-status" role="status"/g), 1);
  assert.match(html, /<button type="button" id="bgdr-copy"[^>]* disabled/);
  assert.match(html, /<button type="button" id="bgdr-save"[^>]* disabled/);
  assert.match(html, /<textarea [^>]*id="bgdr-result"[^>]* readonly[^>]* hidden/);
  assert.equal(count(html, /<form/g), 0, 'nothing in the file can be submitted');
});

test('FR-DEC-017 AC-14, NFR-DEC-001 AC-3: one theme only, a print rule, and text at 4.5:1 or more on its background', () => {
  const luminance = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string): number => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  for (const theme of ['light', 'dark'] as const) {
    const tokens = DECISION_EXPORT_THEME_TOKENS[theme];
    for (const [fg, bg] of [[tokens.text, tokens.bg], [tokens.text, tokens.surface], [tokens.muted, tokens.bg], [tokens.muted, tokens.surface], [tokens.accentText, tokens.bg], [tokens.accentText, tokens.surface], [tokens.warnText, tokens.surface], [tokens.dangerText, tokens.bg], [tokens.buttonText, tokens.button]]) {
      assert.match(fg, /^#[0-9a-f]{6}$/);
      assert.ok(contrast(fg, bg) >= 4.5, theme + ' ' + fg + ' on ' + bg + ' is ' + contrast(fg, bg).toFixed(2));
    }
    const { html } = build({ theme });
    const other = DECISION_EXPORT_THEME_TOKENS[theme === 'light' ? 'dark' : 'light'];
    assert.ok(html.includes(tokens.bg) && html.includes(tokens.text));
    assert.ok(!html.includes('background:' + other.bg) && !html.includes('prefers-color-scheme'), 'no second theme');
    assert.match(html, /@media print\s*\{[^}]*\{[^}]*background:\s*#fff/);
  }
  assert.notEqual(DECISION_EXPORT_THEME_TOKENS.light.bg, DECISION_EXPORT_THEME_TOKENS.dark.bg);
});

test('FR-DEC-016 AC-11: the file name is DR-<n>-<title>.html with the title cut at 40 code points and unsafe characters as -', () => {
  assert.equal(decisionExportFileName('DR-12', 'Login plan'), 'DR-12-Login-plan.html');
  assert.equal(decisionExportFileName('DR-1', 'a/b\\c:d*e?f"g<h>i|j\u0007k\u0085l‮m⁦n\to'), 'DR-1-a-b-c-d-e-f-g-h-i-j-k-l-m-n-o.html');
  assert.equal(decisionExportFileName('DR-2', '\u{1F600}'.repeat(45)), 'DR-2-' + '\u{1F600}'.repeat(40) + '.html');
  assert.equal(decisionExportFileName('DR-4', '결정 요청'), 'DR-4-결정-요청.html');
  assert.equal(build().fileName, decisionExportFileName('DR-3', request.title));
});

test('FR-DEC-016 AC-12: a request that is not pending exports as an archive: inputs disabled and filled, no name field, no result buttons', () => {
  const { html } = build({ record: record({ status: 'decided', revision: 1, decidedAt: '2026-12-05T02:00:00.000Z', overallNote: 'all good', answers: [
    { requestId: 'DR-3', revision: 1, itemNo: 1, itemKey: 'store', formType: 'single', selectedOptionKeys: ['b'], otherText: null, text: null, note: 'kept', via: 'user', updatedAt: 'x' },
    { requestId: 'DR-3', revision: 1, itemNo: 3, itemKey: null, formType: 'text', selectedOptionKeys: [], otherText: null, text: 'hello', note: null, via: 'user', updatedAt: 'x' }] }) });
  const inputs = html.match(/<(input|textarea) [^>]*>/g) ?? [];
  assert.ok(inputs.length >= 8);
  for (const field of inputs) assert.match(field, / disabled/, field);
  assert.match(html, /<input type="radio" [^>]*value="b"[^>]* checked/);
  assert.equal(count(html, / checked[ >=]/g), 1);
  assert.ok(html.includes('>hello</textarea>') && html.includes('>kept</textarea>') && html.includes('>all good</textarea>'));
  assert.equal(count(html, /id="bgdr-name"|id="bgdr-copy"|id="bgdr-save"/g), 0);
  for (const line of DECISION_EXPORT_STRINGS.en.notice) assert.ok(!html.includes(line));
  assert.ok(html.includes(DECISION_EXPORT_STRINGS.en.archiveNotice));
});

test('IR-DEC-006 AC-12: a supplied SVG whose sourceHash is the sha256 of the fence source is drawn in a figure, else the source is written', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><metadata>m</metadata><style>.a{fill:url(#g)}</style><a href="#x"><text>A</text></a></svg>';
  const drawn = build({ diagrams: [{ sourceHash: sha(FENCE), svg }] });
  assert.deepEqual(drawn.diagrams, { drawn: 1, asSource: 0 });
  assert.match(drawn.html, /<figure[^>]*>[\s\S]*<metadata>m<\/metadata>[\s\S]*<\/figure>/);
  assert.ok(drawn.html.includes(svg), 'the SVG is embedded as it came');
  const wrong = build({ diagrams: [{ sourceHash: sha('other'), svg }] });
  assert.deepEqual(wrong.diagrams, { drawn: 0, asSource: 1 });
  assert.ok(!wrong.html.includes('<svg') && wrong.html.includes('graph TD; A--&gt;B'));
  const inAnswer = build({ diagrams: [{ sourceHash: sha('graph LR; X-->Y'), svg }], explanations: [{ id: 'Q1', itemNo: 1, question: '', state: 'answered', askedAt: null, deliveryState: 'delivered',
    answers: [{ seq: 1, body: '```mermaid\ngraph LR; X-->Y\n```', answeredAt: 'x', answeredBySessionKey: null, answeredByAlias: null }] }] });
  assert.deepEqual(inAnswer.diagrams, { drawn: 1, asSource: 1 });
});

test('SEC-DEC-003 AC-8: an SVG over 1 MiB, beyond the fence count, not one svg element or on the deny list is written as source', () => {
  const wrap = (inner: string): string => '<svg xmlns="http://www.w3.org/2000/svg">' + inner + '</svg>';
  const refused = [
    wrap('<script>alert(1)</script>'), wrap('<SCRIPT>x</SCRIPT>'), wrap('<foreignObject><div>x</div></foreignObject>'), wrap('<image href="https://e.example/x.png"/>'),
    wrap('<img src="x">'), wrap('<iframe></iframe>'), wrap('<object></object>'), wrap('<embed>'), wrap('<meta http-equiv="refresh" content="0;url=https://e.example">'),
    wrap('<base href="https://e.example/">'), wrap('<link rel="stylesheet" href="https://e.example/a.css">'), wrap('<form><input><button>b</button><textarea></textarea><select></select></form>'),
    wrap('<input value="x">'), wrap('<button>x</button>'), wrap('<textarea></textarea>'), wrap('<select></select>'), wrap('<audio></audio>'), wrap('<video></video>'),
    wrap('<g onclick="x()"></g>'), wrap('<g ONLOAD = "x()"></g>'), wrap('<a href="javascript:alert(1)">x</a>'), wrap('<a href="data:text/html,x">x</a>'), wrap('<a xlink:href="file:///etc/passwd">x</a>'),
    wrap('<a href=//e.example>x</a>'), wrap('<style>@import "https://e.example/a.css";</style>'), wrap('<rect style="fill:url(https://e.example/a)"/>'), wrap('<rect fill="url(\'data:x\')"/>'),
    'hello ' + wrap(''), wrap('') + '<p>after</p>', wrap('') + wrap(''), '<div>' + wrap('') + '</div>', '',
  ];
  for (const svg of refused) {
    assert.equal(isExportableSvg(svg), false, svg.slice(0, 80));
    const built = build({ diagrams: [{ sourceHash: sha(FENCE), svg }] });
    assert.deepEqual(built.diagrams, { drawn: 0, asSource: 1 }, svg.slice(0, 80));
    assert.equal(built.html.includes('<svg'), false, svg.slice(0, 80));
  }
  for (const svg of [wrap('<metadata>x</metadata>'), '  ' + wrap('<a href="#f">z</a><use xlink:href="#f"/>') + '\n', wrap('<rect fill="url(#grad)"/><svg><g/></svg>')]) {
    assert.equal(isExportableSvg(svg), true, svg.slice(0, 80));
  }
  const big = wrap('<text>' + 'x'.repeat(1024 * 1024) + '</text>');
  assert.equal(isExportableSvg(big), false);
  assert.equal(build({ diagrams: [{ sourceHash: sha(FENCE), svg: big }] }).diagrams.drawn, 0);
  const good = wrap('<g/>');
  assert.equal(build({ diagrams: [{ sourceHash: sha('nothing'), svg: good }, { sourceHash: sha(FENCE), svg: good }] }).diagrams.drawn, 0, 'one fence takes one supplied SVG');
  assert.equal(build({ diagrams: [{ sourceHash: sha(FENCE), svg: good }] }).diagrams.drawn, 1);
});

// Review findings: an accepted SVG is inlined before the form, so it must not be able to stand in for the form or cut it off.
/** What the form script finds in a built file, parsed as a browser parses it (no script runs). */
function formOf(html: string): { requestTag: string; manifestReads: boolean; copyButton: boolean; formScript: boolean } {
  const dom = new JSDOM(html);
  try {
    const { document } = dom.window;
    const block = document.getElementById('bgdr-request');
    let manifestReads = false;
    try { manifestReads = (JSON.parse(block?.textContent ?? '') as { id?: unknown }).id === 'DR-3'; } catch { manifestReads = false; }
    return {
      requestTag: block?.tagName ?? '', manifestReads, copyButton: document.getElementById('bgdr-copy')?.tagName === 'BUTTON',
      formScript: [...document.querySelectorAll('script')].some((script) => script.textContent === DECISION_EXPORT_FORM_SCRIPT),
    };
  } finally {
    dom.window.close();
  }
}
const WHOLE_FORM = { requestTag: 'SCRIPT', manifestReads: true, copyButton: true, formScript: true };
const svgWrap = (inner: string, attributes = ''): string => '<svg xmlns="http://www.w3.org/2000/svg"' + attributes + '>' + inner + '</svg>';

test('SEC-DEC-003 AC-8: an SVG that carries an id starting with bgdr- or a data-bgdr- attribute is written as source, so the form script finds its own elements', () => {
  const taking = [
    svgWrap('<g/>', ' id="bgdr-request"'), svgWrap('<g id="bgdr-copy"/>'), svgWrap("<g id='bgdr-name'/>"), svgWrap('<g id=bgdr-status></g>'), svgWrap('<g ID = "bgdr-result"/>'),
    svgWrap('<g id="&#98;gdr-request"/>'), svgWrap('<g data-bgdr-option="1"/>'), svgWrap('<g DATA-BGDR-item="1"/>'),
  ];
  for (const svg of taking) {
    const built = build({ diagrams: [{ sourceHash: sha(FENCE), svg }] });
    assert.deepEqual(formOf(built.html), WHOLE_FORM, svg);
    assert.equal(isExportableSvg(svg), false, svg);
    assert.deepEqual(built.diagrams, { drawn: 0, asSource: 1 }, svg);
  }
  for (const svg of [svgWrap('<g id="mermaid-1"/>'), svgWrap('<g id="flowchart-bgdr-1" data-id="bgdr-x" class="bgdr-item"/>')]) assert.equal(isExportableSvg(svg), true, svg);
});

test('SEC-DEC-003 AC-8: an SVG that would swallow the rest of the file (a comment, a CDATA section, a raw text element) is written as source, so the form after it stays', () => {
  const swallowing = [
    '<svg><!--</svg>', '<svg><![CDATA[</svg>', '<svg><desc><plaintext></desc></svg>', '<svg><desc><xmp></desc></svg>', '<svg><desc><noscript></desc></svg>',
    '<svg><desc><template></desc></svg>', '<svg><desc><noembed></desc></svg>', '<svg><desc><noframes></desc></svg>', '<svg><desc><PlainText ></desc></svg>',
    '<svg><desc><style></desc></svg>', '<svg><title><style></title></svg>', '<svg><desc><title></desc></svg>', '<svg><g><plaintext></plaintext></g></svg>',
  ];
  for (const svg of swallowing) {
    const built = build({ diagrams: [{ sourceHash: sha(FENCE), svg }] });
    assert.deepEqual(formOf(built.html), WHOLE_FORM, svg);
    assert.equal(isExportableSvg(svg), false, svg);
    assert.deepEqual(built.diagrams, { drawn: 0, asSource: 1 }, svg);
  }
  const described = svgWrap('<title id="chart-title">A &lt;b&gt; chart</title><desc>plain text</desc><desc/><g/>');
  assert.equal(isExportableSvg(described), true, 'a title and a description of text only are drawn');
  assert.deepEqual(formOf(build({ diagrams: [{ sourceHash: sha(FENCE), svg: described }] }).html), WHOLE_FORM);
});

test('SEC-DEC-003 AC-8: an SVG that an HTML parser would let run into the form (an HTML breakout before a raw text element, an unclosed attribute quote) is written as source', () => {
  const running = [
    '<svg><p><style></svg>', '<svg><b><title>x</title><style>a{}</svg>', '<svg><p><math><annotation-xml encoding="text/html"><style></svg>', "<svg><g x='</svg>",
  ];
  for (const svg of running) {
    const built = build({ diagrams: [{ sourceHash: sha(FENCE), svg }] });
    assert.deepEqual(formOf(built.html), WHOLE_FORM, svg);
    assert.equal(isExportableSvg(svg), false, svg);
    assert.deepEqual(built.diagrams, { drawn: 0, asSource: 1 }, svg);
  }
  const drawn = [
    '<svg xmlns="http://www.w3.org/2000/svg"><g id="a"><text>x</text></g><title>T</title></svg>',
    svgWrap('<style>.a{fill:red} g > .b{stroke:#000}</style><g class="a"><rect class="b" width="1" height="1"/></g>'),
    svgWrap('<defs><marker id="arrow" viewBox="0 0 10 10" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 z"/></marker></defs>'
      + '<path d="M0,0 L5,5" marker-end="url(#arrow)"/><text x="1" y=\'2\'><tspan>A &amp; B</tspan></text>'),
  ];
  for (const svg of drawn) {
    assert.equal(isExportableSvg(svg), true, svg);
    const built = build({ diagrams: [{ sourceHash: sha(FENCE), svg }] });
    assert.deepEqual(built.diagrams, { drawn: 1, asSource: 0 }, svg);
    assert.deepEqual(formOf(built.html), WHOLE_FORM, svg);
  }
});

// Review findings of the final review (F-4).
test('SEC-DEC-003 AC-8 AC-2: an SVG with an address outside the document (an href that is not #…, or CSS with url(, @import, image-set( or a backslash escape) is written as source', () => {
  const outside = [
    svgWrap('<use href="https://evil.example/x.svg#a"/>'), svgWrap('<use xlink:href="https://evil.example/x.svg#a"/>'), svgWrap('<pattern id="p" href="http://evil.example/p.svg#p"/>'),
    svgWrap('<a href="https://e.example/">x</a>'), svgWrap('<a HREF = "http://e.example/">y</a>'), svgWrap('<use href="&#104;ttps://evil.example/x.svg#a"/>'), svgWrap('<use href=""/>'),
    svgWrap('<style>.a{fill:\\75rl(https://evil.example/x)}</style>'), svgWrap('<style>@\\69mport "https://evil.example/a.css";</style>'),
    svgWrap('<style>.a{background:image-set("https://evil.example/x.png" 1x)}</style>'), svgWrap('<style>.a{background:-webkit-image-set("https://evil.example/x.png" 1x)}</style>'),
    svgWrap('<style>.a{fill:u&#114;l(https://evil.example/x)}</style>'), svgWrap('<style>@&#105;mport "https://evil.example/a.css";</style>'), svgWrap('<style>.a{fill:\\000075rl&#40;https://evil.example/x)}</style>'),
    svgWrap('<rect fill="u&#114;l(https://evil.example/x)"/>'), svgWrap('<rect fill="u&#x72;l(https://evil.example/x)"/>'), svgWrap('<rect fill="url&lpar;https://evil.example/x)"/>'),
    svgWrap('<rect style="fill:\\75rl(https://evil.example/x)"/>'), svgWrap("<rect style='background:image-set(\"https://evil.example/x.png\" 1x)'/>"), svgWrap('<rect style="fill:&#92;75rl(https://evil.example/x)"/>'),
    svgWrap('<rect fill="\\75rl(https://evil.example/x)"/>'), svgWrap('<rect style="fill:red;\\62 ackground:blue"/>'),
  ];
  for (const svg of outside) {
    assert.equal(isExportableSvg(svg), false, svg);
    assert.deepEqual(build({ diagrams: [{ sourceHash: sha(FENCE), svg }] }).diagrams, { drawn: 0, asSource: 1 }, svg);
  }
});

test('SEC-DEC-003 AC-8: a diagram as mermaid draws it (a style scoped by its id, markers named by url(#id) in attributes, same-document hrefs, a backslash in a label) is still drawn', () => {
  const id = 'mermaid-1733367000000';
  const mermaidLike = '<svg id="' + id + '" width="100%" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" class="flowchart" style="max-width: 246.5px;" viewBox="0 0 246.5 174" role="graphics-document document" aria-roledescription="flowchart-v2">'
    + '<style>#' + id + '{font-family:"trebuchet ms",verdana,arial,sans-serif;font-size:16px;fill:#333;}@keyframes edge-animation-frame{from{stroke-dashoffset:0;}}@keyframes dash{to{stroke-dashoffset:0;}}'
    + '#' + id + ' .edge-animation-slow{stroke-dasharray:9,5!important;animation:dash 50s linear infinite;}#' + id + ' .error-icon{fill:#552222;}#' + id + ' .marker{fill:#333333;stroke:#333333;}'
    + '#' + id + ' .node rect,#' + id + ' .node polygon{fill:#ECECFF;stroke:#9370DB;stroke-width:1px;}#' + id + ' .flowchart-link{stroke:#333333;fill:none;}#' + id + ' :root{--mermaid-font-family:"trebuchet ms",verdana,arial,sans-serif;}</style>'
    + '<g><marker id="' + id + '_flowchart-v2-pointEnd" class="marker flowchart-v2" viewBox="0 0 10 10" refX="5" refY="5" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" orient="auto">'
    + '<path d="M 0 0 L 10 5 L 0 10 z" class="arrowMarkerPath" style="stroke-width: 1; stroke-dasharray: 1, 0;"/></marker>'
    + '<defs><linearGradient id="' + id + '-gradient" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="10" y2="0"><stop offset="0%" stop-color="#333" stop-opacity="1"/></linearGradient>'
    + '<clipPath id="' + id + '-clip"><rect x="0" y="0" width="10" height="10"/></clipPath><symbol id="' + id + '-database" fill-rule="evenodd" clip-rule="evenodd"><path transform="translate(1,-18)" d="M12.258.001l.256.004z"/></symbol></defs>'
    + '<g class="root"><g class="clusters"/><g class="edgePaths"><path d="M60,35L60,60C60,85,60,85,60,110" id="L_A_B_0" class="edge-thickness-normal edge-pattern-solid flowchart-link" style="" '
    + 'marker-start="url(#' + id + '_flowchart-v2-pointEnd)" marker-end="url(#' + id + '_flowchart-v2-pointEnd)" stroke="url(#' + id + '-gradient)" clip-path="url(#' + id + '-clip)" mask=\'url("#' + id + '-clip")\'/></g>'
    + '<g class="nodes"><a xlink:href="#' + id + '-database" href="#L_A_B_0"><g class="node default" id="flowchart-A-0" transform="translate(60, 35)"><rect class="basic label-container" style="fill:#fff !important" x="-52" y="-27" width="104" height="54"/>'
    + '<g class="label" style="" transform="translate(0, -12)"><text y="-10.1" text-anchor="middle"><tspan class="text-outer-tspan" x="0" y="-0.1em" dy="1.1em">C:\\work (start) &amp; go</tspan></text></g></g></a>'
    + '<use href="#' + id + '-database" x="1" y="2"/></g></g></g></svg>';
  assert.equal(isExportableSvg(mermaidLike), true);
  const built = build({ diagrams: [{ sourceHash: sha(FENCE), svg: mermaidLike }] });
  assert.deepEqual(built.diagrams, { drawn: 1, asSource: 0 });
  assert.deepEqual(formOf(built.html), WHOLE_FORM);
});

test('SEC-DEC-003 AC-8: the check takes time in step with the size: a diagram near 1 MiB of label text, of one attribute name or of one attribute value is judged within a second', () => {
  const near = 900_000;
  const judged = (svg: string): { taken: boolean; ms: number } => {
    const from = performance.now();
    const taken = isExportableSvg(svg);
    return { taken, ms: performance.now() - from };
  };
  const label = judged(svgWrap('<text>' + 'x'.repeat(near) + '</text>'));
  assert.deepEqual([label.taken, label.ms < 1000], [true, true], 'label text took ' + label.ms + ' ms');
  const value = judged(svgWrap('<path d="' + 'M0,0L1,1'.repeat(near / 8) + '"/>'));
  assert.deepEqual([value.taken, value.ms < 1000], [true, true], 'an attribute value took ' + value.ms + ' ms');
  const name = judged(svgWrap('<g ' + 'x'.repeat(near) + '></g>'));
  assert.ok(name.ms < 1000, 'an attribute name took ' + name.ms + ' ms');
  const escaped = judged(svgWrap('<text>' + 'x'.repeat(near) + '</text><rect style="fill:\\75rl(https://evil.example/x)"/>'));
  assert.deepEqual([escaped.taken, escaped.ms < 1000], [false, true], 'a late escape took ' + escaped.ms + ' ms');
});

// @req FR-DEC-017 AC-15
// @req SEC-DEC-003 AC-2
test('FR-DEC-017 AC-15 SEC-DEC-003 AC-2: a request with backgroundHtml gets one script-less sandboxed frame below the markdown background, from the shared wrapper', () => {
  const agent = '<p onclick="x()">Hi &amp; "there"</p><script>alert(1)</script>';
  for (const theme of ['dark', 'light'] as const) {
    const { html } = build({ request: { ...request, backgroundHtml: agent }, theme });
    assert.equal(count(html, /<iframe/g), 1, 'one frame and no other');
    const dom = new JSDOM(html);
    const frame = dom.window.document.querySelector('iframe');
    assert.ok(frame);
    const sandbox = frame.getAttribute('sandbox');
    assert.equal(sandbox, '', 'sandboxed with no permission at all');
    assert.equal(frame.getAttribute('srcdoc'), buildDecisionHtmlDocument(agent, { scripts: false, theme }), 'the escaped wrapped document, built without agent scripts');
    assert.ok(frame.getAttribute('title'));
    const section = dom.window.document.querySelector('.bgdr-background');
    assert.ok(section?.contains(frame), 'inside the background section');
    const markdown = section!.querySelector('strong');
    assert.ok(markdown && (markdown.compareDocumentPosition(frame) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING), 'below the markdown background');
    assert.equal(frame.hasAttribute('scrolling'), false, 'the frame keeps its own scroll');
    const cls = frame.getAttribute('class') ?? '';
    const css = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>'));
    const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((match) => match[1].split(',').map((part) => part.trim()).includes('.' + cls));
    assert.ok(cls !== '' && rule, 'a rule for the frame class ' + cls);
    assert.match(rule[2], /(^|;)height:\s*\d+px/, 'a fixed height: ' + rule[2]);
  }
  const { html: only } = build({ request: { ...request, background: undefined, backgroundHtml: '<p>x</p>' } });
  const section = new JSDOM(only).window.document.querySelector('.bgdr-background');
  assert.ok(section?.querySelector('iframe'), 'the HTML background alone still has its section');
  assert.equal(count(build().html, /<iframe/g), 0, 'no frame without backgroundHtml');
});
