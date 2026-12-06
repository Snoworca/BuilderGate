// SEC-DEC-004, FR-DEC-011 AC-14: the wrapped document of an agent HTML background, built by one pure server function
// for the decision window and the exported file, and the fixed height script that runs inside it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import {
  DECISION_BACKGROUND_HTML_MAX_BYTES, DECISION_HTML_FRAME_SCRIPT, DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE,
  buildDecisionHtmlDocument, decisionBackgroundHtml, decisionHtmlFramePolicy, decisionHtmlHasScripts,
} from './decisionHtmlFrame.js';
import { DECISION_EXPORT_THEME_TOKENS } from './decisionExportForm.js';

const FIXED_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; script-src ";
const AGENT = '<style>td{color:red}</style>\n<table><tr><td>a &amp; b</td></tr></table>\n<p onclick="go()">x</p><script>var a = "</body>";</script>';
const headOf = (doc: string): string => doc.slice(doc.indexOf('<head>') + '<head>'.length, doc.indexOf('</head>'));
const policyOf = (doc: string): string => {
  const match = /^<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(headOf(doc));
  assert.ok(match, 'the policy meta opens the head: ' + headOf(doc).slice(0, 120));
  return match[1];
};
const scriptSrcOf = (doc: string): string => {
  const policy = policyOf(doc);
  assert.ok(policy.startsWith(FIXED_POLICY), policy);
  return policy.slice(FIXED_POLICY.length);
};

// @req SEC-DEC-004 AC-2
test('SEC-DEC-004 AC-2: the policy meta comes first in head, then the base stylesheet, then the agent HTML in body unchanged', () => {
  for (const scripts of [false, true]) {
    const doc = buildDecisionHtmlDocument(AGENT, { scripts });
    assert.match(doc, /^<!doctype html>/i);
    policyOf(doc);
    const head = headOf(doc);
    const afterMeta = head.slice(head.indexOf('>') + 1);
    assert.ok(afterMeta.startsWith('<style>'), 'the base stylesheet follows the policy: ' + afterMeta.slice(0, 40));
    const body = doc.slice(doc.indexOf('<body>') + '<body>'.length, doc.lastIndexOf('</body>'));
    assert.equal(body, AGENT, 'the agent HTML is neither sanitised nor rewritten');
  }
});

// @req SEC-DEC-004 AC-3
test('SEC-DEC-004 AC-3: without agent scripts script-src is only the sha256 of the fixed height script, computed from the constant', () => {
  const hash = "'sha256-" + createHash('sha256').update(DECISION_HTML_FRAME_SCRIPT, 'utf8').digest('base64') + "'";
  assert.equal(DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE, hash);
  const doc = buildDecisionHtmlDocument(AGENT, { scripts: false });
  assert.equal(scriptSrcOf(doc), hash);
  assert.ok(headOf(doc).includes('<script>' + DECISION_HTML_FRAME_SCRIPT + '</script>'), 'the height script is the constant, byte for byte');
  assert.ok(!DECISION_HTML_FRAME_SCRIPT.includes('</script') && !DECISION_HTML_FRAME_SCRIPT.includes('<!--'));
});

// @req SEC-DEC-004 AC-4
test("SEC-DEC-004 AC-4: with agent scripts script-src is 'unsafe-inline' alone, and default-src stays 'none'", () => {
  const doc = buildDecisionHtmlDocument(AGENT, { scripts: true });
  assert.equal(scriptSrcOf(doc), "'unsafe-inline'");
  assert.doesNotMatch(policyOf(doc), /sha256-|nonce-/);
  assert.match(policyOf(doc), /^default-src 'none';/);
});

// @req SEC-DEC-004 AC-5
test('SEC-DEC-004 AC-5: one shared function finds script elements, on…= attributes and javascript: URLs without regard to case', () => {
  for (const html of [
    '<SCRIPT>alert(1)</SCRIPT>', '<script src="x.js"></script>', '<img src=x OnError=alert(1)>', '<div\nonmouseover = "x()">',
    '<svg><g onload="x()"/></svg>', '<a href="JavaScript:alert(1)">x</a>', "<a href = ' javascript:x'>x</a>", '<iframe src=javascript:x>',
  ]) assert.equal(decisionHtmlHasScripts(html), true, html);
  for (const html of [
    '<p>Upon = here</p>', '<table><tr><td>onion</td></tr></table>', '<p>javascript is a language</p>', '<p data-on="x">plain</p>',
    '<h1>Plan</h1><ul><li>one</li></ul>', '<style>a::after{content:"onclick="}</style>',
  ]) assert.equal(decisionHtmlHasScripts(html), false, html);
});

// @req SEC-DEC-004 AC-5
test('SEC-DEC-004 AC-5: the check takes time in line with the text, also on tags that never close', () => {
  const started = Date.now();
  for (const html of ['<a'.repeat(DECISION_BACKGROUND_HTML_MAX_BYTES / 2), '<a ' + 'x '.repeat(DECISION_BACKGROUND_HTML_MAX_BYTES / 2 - 2), '= '.repeat(DECISION_BACKGROUND_HTML_MAX_BYTES / 2), '=' + ' '.repeat(DECISION_BACKGROUND_HTML_MAX_BYTES - 1)]) {
    assert.equal(decisionHtmlHasScripts(html), false);
  }
  assert.ok(Date.now() - started < 1_000, 'took ' + (Date.now() - started) + ' ms');
});

/** The rule blocks of the base stylesheet, by selector. */
function stylesheetBlocks(doc: string): Array<{ selector: string; body: string }> {
  const head = headOf(doc);
  const css = head.slice(head.indexOf('<style>') + '<style>'.length, head.indexOf('</style>'));
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selector: match[1].trim(), body: match[2] }));
}

// @req FR-DEC-011 AC-14
test('FR-DEC-011 AC-14: the base stylesheet gives --bg --fg --muted --line --accent --raised and the fonts for both themes from the export palette, on a transparent frame', () => {
  const blocks = stylesheetBlocks(buildDecisionHtmlDocument('<p>x</p>', { scripts: false }));
  for (const theme of ['light', 'dark'] as const) {
    const tokens = DECISION_EXPORT_THEME_TOKENS[theme];
    const block = blocks.find((entry) => entry.selector.split(',').map((part) => part.trim()).includes('html[data-theme="' + theme + '"]'));
    assert.ok(block, 'a block keyed on html[data-theme="' + theme + '"]');
    const want: Record<string, string> = { '--bg': tokens.bg, '--fg': tokens.text, '--muted': tokens.muted, '--line': tokens.line, '--accent': tokens.accentText, '--raised': tokens.raised };
    for (const [name, value] of Object.entries(want)) assert.match(block.body, new RegExp(name + ':\\s*' + value + '(;|$)'), theme + ' ' + name);
    assert.match(block.body, /--font-sans:/, theme + ' sans font');
    assert.match(block.body, /--font-mono:/, theme + ' mono font');
    assert.match(block.body, new RegExp('color-scheme:\\s*' + theme), theme + ' color-scheme');
  }
  const page = blocks.filter((entry) => /(^|,)\s*(html|body)\s*(,|$)/.test(entry.selector)).map((entry) => entry.body).join(';');
  assert.match(page, /background:\s*transparent/, 'the frame background is transparent');
});

// @req FR-DEC-011 AC-14
test('FR-DEC-011 AC-14: a fixed theme is written on html; without one the frame starts in the theme its name carries', () => {
  assert.match(buildDecisionHtmlDocument('<p>x</p>', { scripts: false, theme: 'dark' }), /<html data-theme="dark">/);
  assert.match(buildDecisionHtmlDocument('<p>x</p>', { scripts: false }), /<html>/);
});

interface FrameRun { window: JSDOM['window']; posted: unknown[]; opened: unknown[][] }
/** The wrapped document in jsdom with its scripts running, the frame name set and parent.postMessage and window.open recorded. */
function runFrame(agent: string, name = '', theme?: 'light' | 'dark'): FrameRun {
  const posted: unknown[] = [];
  const opened: unknown[][] = [];
  const dom = new JSDOM(buildDecisionHtmlDocument(agent, { scripts: false, ...(theme ? { theme } : {}) }), {
    runScripts: 'dangerously',
    beforeParse(window) {
      window.name = name;
      (window as unknown as { postMessage: (data: unknown) => void }).postMessage = (data: unknown) => { posted.push(data); };
      (window as unknown as { open: (...args: unknown[]) => null }).open = (...args: unknown[]) => { opened.push(args); return null; };
    },
  });
  return { window: dom.window, posted, opened };
}

// @req FR-DEC-011 AC-14
test('FR-DEC-011 AC-14: the height script starts in the theme of the frame name and switches data-theme and color-scheme on bgdr-theme from the parent only', () => {
  const run = runFrame('<p>x</p>', 'dark');
  const html = run.window.document.documentElement;
  assert.equal(html.getAttribute('data-theme'), 'dark');
  assert.equal(html.style.colorScheme, 'dark');
  run.window.dispatchEvent(new run.window.MessageEvent('message', { data: { type: 'bgdr-theme', theme: 'light' }, source: run.window as never }));
  assert.equal(html.getAttribute('data-theme'), 'light');
  assert.equal(html.style.colorScheme, 'light');
  run.window.dispatchEvent(new run.window.MessageEvent('message', { data: { type: 'bgdr-theme', theme: 'dark' } }));
  assert.equal(html.getAttribute('data-theme'), 'light', 'a message from anywhere but the parent changes nothing');
  run.window.dispatchEvent(new run.window.MessageEvent('message', { data: { type: 'bgdr-theme', theme: 'purple' }, source: run.window as never }));
  assert.equal(html.getAttribute('data-theme'), 'light', 'an unknown theme changes nothing');
  assert.equal(runFrame('<p>x</p>', '').window.document.documentElement.getAttribute('data-theme'), 'light', 'no name starts light');
  assert.equal(runFrame('<p>x</p>', 'light', 'dark').window.document.documentElement.getAttribute('data-theme'), 'dark', 'a fixed theme stays');
});

// @req SEC-DEC-004 AC-9
test('SEC-DEC-004 AC-9: the height script posts {type: bgdr-html-height, h} with a finite h to the parent', () => {
  const run = runFrame('<p>x</p>');
  run.window.dispatchEvent(new run.window.Event('load'));
  const heights = run.posted.filter((data) => (data as { type?: unknown }).type === 'bgdr-html-height') as Array<{ h: unknown }>;
  assert.ok(heights.length > 0, JSON.stringify(run.posted));
  for (const { h } of heights) assert.ok(typeof h === 'number' && Number.isFinite(h) && h >= 0, String(h));
});

// @req SEC-DEC-004 AC-10
test('SEC-DEC-004 AC-10: an http or https link opens a new tab without an opener and the frame does not navigate; any other link does nothing', () => {
  const run = runFrame('<a id="w" href="https://example.com/a">w</a><a id="h" href="http://example.com/b"><span id="in">h</span></a><a id="j" href="javascript:alert(1)">j</a><a id="f" href="file:///etc/passwd">f</a>');
  const click = (id: string): boolean => {
    const event = new run.window.MouseEvent('click', { bubbles: true, cancelable: true });
    run.window.document.getElementById(id)!.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(click('w'), true, 'the frame does not follow the link');
  assert.equal(click('in'), true, 'a click inside the link counts');
  assert.deepEqual(run.opened, [['https://example.com/a', '_blank', 'noopener'], ['http://example.com/b', '_blank', 'noopener']]);
  assert.equal(click('j'), true);
  assert.equal(click('f'), true);
  assert.equal(run.opened.length, 2, 'only web links open');
});

// @req SEC-DEC-004 AC-2 AC-3 AC-4
// @req FR-DEC-003 AC-23
test('SEC-DEC-004 AC-2 AC-3 AC-4 FR-DEC-003 AC-23: blank or missing HTML is no background, and one policy function gives the meta and the frame route the same policy', () => {
  assert.equal(decisionBackgroundHtml({ title: 't' }), null);
  assert.equal(decisionBackgroundHtml({ title: 't', backgroundHtml: '  \n ' }), null, 'blank HTML is no background');
  assert.equal(decisionBackgroundHtml({ title: 't', backgroundHtml: 42 }), null);
  assert.equal(decisionBackgroundHtml(null), null);
  assert.equal(decisionBackgroundHtml({ backgroundHtml: AGENT }), AGENT);
  for (const scripts of [false, true]) assert.equal(policyOf(buildDecisionHtmlDocument(AGENT, { scripts })), decisionHtmlFramePolicy(scripts));
  assert.equal(decisionHtmlFramePolicy(false), FIXED_POLICY + DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE);
  assert.equal(decisionHtmlFramePolicy(true), FIXED_POLICY + "'unsafe-inline'");
  assert.equal(DECISION_BACKGROUND_HTML_MAX_BYTES, 131_072);
});
