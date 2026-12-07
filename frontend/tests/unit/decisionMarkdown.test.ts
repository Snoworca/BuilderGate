// FR-DEC-004: reference keys an agent uploaded with a request become chips in its markdown text.
// The pure matcher (decisionReferences.ts) and DecisionMarkdown rendered under jsdom. Runs in
// verify.sh through the decision*.test.ts glob (tsx + module mocks + the asset stub loader).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const refs = await import('../../src/components/decision/decisionReferences.ts');
const { DecisionMarkdown } = await import('../../src/components/decision/DecisionMarkdown.tsx');
type DecisionReference = import('../../src/components/decision/decisionReferences.ts').DecisionReference;

const h = React.createElement;
type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const mounted = new Set<() => Promise<void>>();
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return Object.assign(container, { rerender: async (next: React.ReactElement) => { await act(async () => { root.render(next); }); await settle(); } });
}

test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
});

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true })); });
  await settle();
}

/**
 * Asserts two DOM nodes (or a node and null) are the same. node:assert would put a failing jsdom node
 * into the error, and expanding it (window, document and all) for the message or the reporter grew
 * one test run past 60 GB; this reports only a short description of each side.
 */
function assertSameNode(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) assert.fail(`${message}: expected ${describeNode(expected)}, got ${describeNode(actual)}`);
}

function describeNode(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (!(value instanceof view().Element)) return typeof value;
  const attributes = ['class', 'id', 'data-decision-ref', 'data-decision-ref-panel']
    .map((name) => [name, value.getAttribute(name)] as const)
    .filter(([, attribute]) => attribute !== null)
    .map(([name, attribute]) => ` ${name}="${String(attribute).slice(0, 40)}"`);
  return `<${value.tagName.toLowerCase()}${attributes.join('')}>`;
}

/** The text pieces and reference keys a string splits into, in order. */
const pieces = (text: string, keys: readonly string[]) =>
  refs.splitReferenceText(text, keys).map((piece) => (piece.kind === 'reference' ? { ref: piece.key } : piece.text));

const chips = (root: ParentNode) => [...root.querySelectorAll('.decision-ref-chip')];
const chipKeys = (root: ParentNode) => chips(root).map((chip) => chip.getAttribute('data-decision-ref'));

// The shorter overlapping key comes first, so only a matcher that tries the longest key first passes.
const references: DecisionReference[] = [
  { key: 'D-053', title: 'Design item', body: null, source: 'docs/research/design.md' },
  { key: 'AC-1', title: 'Sign-in survives a reload', body: 'The token is read back on start; see **D-053 A8**.', source: 'docs/spec/40.auth.srs.md' },
  { key: 'D-053 A8', title: 'Chip rule', body: 'Longest key first.', source: null },
];
const keys = references.map((reference) => reference.key);

// ---- test harness ----------------------------------------------------------------------------

test('FR-DEC-004 test harness: a failed node comparison throws a short message at once and carries no DOM node', () => {
  const first = document.createElement('div');
  first.className = 'decision-md-p';
  const second = document.createElement('span');
  document.body.append(first, second);
  for (const [actual, expected] of [[first, second], [first, null], [null, second]] as const) {
    const started = performance.now();
    let caught: unknown = null;
    try { assertSameNode(actual, expected, 'distinct nodes'); } catch (error) { caught = error; }
    const elapsed = performance.now() - started;
    const threw = caught instanceof Error;
    const length = caught instanceof Error ? caught.message.length : -1;
    const fields = caught instanceof Error ? caught as Error & { actual?: unknown; expected?: unknown } : null;
    const carriesNode = fields !== null && [fields.actual, fields.expected].some((value) => typeof value === 'object' && value !== null);
    caught = null;
    assert.ok(threw, 'a failed comparison throws');
    assert.ok(length < 500, `the message is ${length} characters`);
    assert.ok(!carriesNode, 'the error carries no DOM node for the reporter to expand');
    assert.ok(elapsed < 1000, `the comparison failed in ${Math.round(elapsed)} ms`);
  }
  assertSameNode(first, first, 'the same node passes');
  assertSameNode(null, null, 'null and null pass');
  first.remove();
  second.remove();
});

// ---- pure matcher ----------------------------------------------------------------------------

test('FR-DEC-004 AC-1: a key matches exactly and case-sensitively, only on token boundaries', () => {
  assert.deepEqual(pieces('AC-1 holds, AC-10 and ac-1 and SDS-AC-1 and AC-1x do not, (AC-1).', ['AC-1']), [
    { ref: 'AC-1' },
    ' holds, AC-10 and ac-1 and SDS-AC-1 and AC-1x do not, (',
    { ref: 'AC-1' },
    ').',
  ]);
  assert.deepEqual(pieces('no key here', ['AC-1']), ['no key here']);
  assert.deepEqual(pieces('AC-1', []), ['AC-1'], 'no references, no chips');
  assert.deepEqual(pieces('AC-1', ['']), ['AC-1'], 'an empty key matches nothing');
});

test('FR-DEC-004 AC-1: a Korean key does not match inside a Korean word, whose letters join it into one token', () => {
  assert.deepEqual(pieces('미결정 사항과 설계서', ['결정', '설계']), ['미결정 사항과 설계서']);
  assert.deepEqual(pieces('결정 사항', ['결정']), [{ ref: '결정' }, ' 사항']);
});

test('FR-DEC-004 AC-1: a key written straight before a Korean particle still matches, the particle being no part of the token', () => {
  assert.deepEqual(pieces('AC-1을 보면 AC-1과 다르다', ['AC-1']), [{ ref: 'AC-1' }, '을 보면 ', { ref: 'AC-1' }, '과 다르다']);
});

test('FR-DEC-004 AC-1: the longest key wins where keys overlap', () => {
  assert.deepEqual(pieces('see D-053 A8 and D-053.', ['D-053', 'D-053 A8']), ['see ', { ref: 'D-053 A8' }, ' and ', { ref: 'D-053' }, '.']);
  assert.deepEqual(pieces('see D-053 A8 and D-053.', ['D-053 A8', 'D-053']), ['see ', { ref: 'D-053 A8' }, ' and ', { ref: 'D-053' }, '.'], 'whatever order the agent listed them in');
  assert.deepEqual(pieces('D-053 A80', keys), [{ ref: 'D-053' }, ' A80'], 'the longer key off its boundary falls back to the shorter one');
});

test('FR-DEC-004 AC-1: the references of a request document are read, keys without text dropped', () => {
  assert.deepEqual(refs.readDecisionReferences([
    { key: 'AC-1', title: 'T', body: 'B', source: 'S' },
    { key: 'R2' },
    { key: '', title: 'no key' },
    'junk',
  ]), [
    { key: 'AC-1', title: 'T', body: 'B', source: 'S' },
    { key: 'R2', title: 'R2', body: null, source: null },
  ]);
  assert.deepEqual(refs.readDecisionReferences(undefined), []);
});

test('FR-DEC-004 AC-1: a key of only spaces is dropped, so the spaces of the text never become chips', () => {
  const read = refs.readDecisionReferences([{ key: ' ', title: 'blank' }, { key: '\t\n', title: 'blank too' }, { key: 'A B', title: 'kept' }]);
  assert.deepEqual(read.map((reference) => reference.key), ['A B']);
  assert.deepEqual(pieces('a b c and A B', read.map((reference) => reference.key)), ['a b c and ', { ref: 'A B' }]);
});

// ---- DecisionMarkdown ------------------------------------------------------------------------

test('FR-DEC-004 AC-1: in agent markdown keys become chips, but not inside code blocks, inline code or link text', async () => {
  const text = [
    'Plain AC-1 and **D-053** here.',
    '',
    'Inline `AC-1` stays code. A [link to AC-1](https://example.com/AC-1) stays a link.',
    '',
    '```',
    'AC-1 in a code block',
    '```',
  ].join('\n');
  const container = await render(h(DecisionMarkdown, { text, references }));
  assert.deepEqual(chipKeys(container), ['AC-1', 'D-053']);
  assert.ok(container.querySelector('strong .decision-ref-chip'), 'a key in bold text is a chip too');
  assertSameNode(container.querySelector('code .decision-ref-chip, pre .decision-ref-chip, a .decision-ref-chip'), null, 'no chip in code or link text');
  assert.equal(container.querySelector('p code')?.textContent, 'AC-1');
  assert.match(container.querySelector('pre')?.textContent ?? '', /AC-1 in a code block/);
  assert.equal(container.querySelector('a')?.textContent, 'link to AC-1');
});

test('FR-DEC-004 AC-1: a key that markdown would read as inline HTML still becomes a chip, its text shown as written', async () => {
  const generic: DecisionReference[] = [{ key: 'Option<T>', title: 'Generic option', body: null, source: null }];
  const container = await render(h(DecisionMarkdown, { text: 'Use Option<T> here, not <b>raw</b>.', references: generic }));
  assert.deepEqual(chipKeys(container), ['Option<T>']);
  assert.equal(container.textContent, 'Use Option<T> here, not <b>raw</b>.', 'HTML is shown as text, never rendered');
  assert.equal(container.querySelector('b') === null, true, 'no element from the agent HTML');
});

test('FR-DEC-004 AC-1: text without references renders as markdown with no chips', async () => {
  const container = await render(h(DecisionMarkdown, { text: 'AC-1 **bold**', references: [] }));
  assert.equal(chips(container).length, 0);
  assert.equal(container.querySelector('strong')?.textContent, 'bold');
});

test('FR-DEC-004 AC-2: activating a chip expands the reference title, body and source in place, and again collapses it', async () => {
  const container = await render(h(DecisionMarkdown, { text: 'Before AC-1 after.', references }));
  const chip = chips(container)[0] as HTMLButtonElement;
  assert.equal(chip.tagName, 'BUTTON', 'a chip is a button, so keyboard and click both activate it');
  assert.equal(chip.getAttribute('aria-expanded'), 'false');
  assertSameNode(container.querySelector('.decision-ref-panel'), null, 'collapsed at first');

  await click(chip);
  assert.equal(chip.getAttribute('aria-expanded'), 'true');
  const panel = container.querySelector('.decision-ref-panel');
  assert.ok(panel, 'the expanded reference');
  assert.equal(chip.getAttribute('aria-controls'), panel.id, 'the chip names the region it opens');
  assertSameNode(panel.closest('.decision-md-p'), container.querySelector('.decision-md-p'), 'in place: inside the paragraph where the key appears');
  assertSameNode(panel.previousElementSibling, chip, 'right after the chip');
  assert.equal(panel.querySelector('.decision-ref-title')?.textContent, 'Sign-in survives a reload');
  assert.match(panel.querySelector('.decision-ref-body')?.textContent ?? '', /The token is read back on start/);
  assert.equal(panel.querySelector('.decision-ref-body strong .decision-ref-chip')?.getAttribute('data-decision-ref'), 'D-053 A8',
    'the reference body is markdown whose keys are chips too');
  const source = panel.querySelector('.decision-ref-source');
  assert.ok(source?.textContent?.includes(en['decision.reference.source'] ?? '\u0000'), 'the source is labelled from the catalog');
  assert.ok(source?.textContent?.includes('docs/spec/40.auth.srs.md'), 'the source as the agent wrote it');

  await click(chip);
  assert.equal(chip.getAttribute('aria-expanded'), 'false');
  assertSameNode(container.querySelector('.decision-ref-panel'), null, 'collapsed again');
});

test('FR-DEC-004 AC-2: each chip expands its own reference, without a body or source line it was not given', async () => {
  const container = await render(h(DecisionMarkdown, { text: 'Only D-053 A8 and D-053', references }));
  await click(chips(container)[1]);
  const panel = container.querySelector('[data-decision-ref-panel="D-053"]');
  assert.equal(panel?.querySelector('.decision-ref-title')?.textContent, 'Design item');
  assertSameNode(panel?.querySelector('.decision-ref-body'), null, 'no body line when the reference has none');
  assert.ok(panel?.querySelector('.decision-ref-source'));
  await click(chips(container)[0]);
  const second = container.querySelector('[data-decision-ref-panel="D-053 A8"]');
  assert.ok(second, 'the other chip expands its own reference');
  assertSameNode(second.querySelector('.decision-ref-source'), null, 'no source line when the reference names none');
  assert.equal(container.querySelectorAll('.decision-ref-panel').length, 2, 'two chips stay open independently');
});

test('FR-DEC-004 AC-2: where a key appears twice, only the activated chip expands, right where it is', async () => {
  const container = await render(h(DecisionMarkdown, { text: 'First AC-1, then AC-1 again.', references }));
  const [first, second] = chips(container);
  await click(second);
  const panels = container.querySelectorAll('.decision-ref-panel');
  assert.equal(panels.length, 1, 'one expansion');
  assertSameNode(panels[0].previousElementSibling, second, 'after the activated chip');
  assert.equal(first.getAttribute('aria-expanded'), 'false');
  assert.equal(second.getAttribute('aria-controls'), panels[0].id);
  await click(first);
  const ids = [...container.querySelectorAll('.decision-ref-panel')].map((panel) => panel.id);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2, 'each expansion has its own id');
  assert.equal(document.querySelectorAll('[id="' + ids[0] + '"]').length, 1, 'ids are unique in the document');
});

test('FR-DEC-004 AC-2: an expanded reference stays open when the same references arrive again in a new array', async () => {
  const container = await render(h(DecisionMarkdown, { text: 'Before AC-1 after.', references }));
  await click(chips(container)[0]);
  assert.ok(container.querySelector('.decision-ref-panel'));
  await container.rerender(h(DecisionMarkdown, { text: 'Before AC-1 after.', references: structuredClone(references) }));
  assert.ok(container.querySelector('.decision-ref-panel'), 'a reread of the request does not close what the user opened');
  assert.equal(chips(container)[0].getAttribute('aria-expanded'), 'true');
});

test('FR-DEC-004 AC-2: a reference body with a list and a code block expands without block elements inside a paragraph', async () => {
  const fence = '```';
  const listed: DecisionReference[] = [{ key: 'R-9', title: 'Steps', body: ['- one', '- two', '', fence, 'x = 1', fence].join('\n'), source: null }];
  const container = await render(h(DecisionMarkdown, { text: 'See R-9 now.', references: listed }));
  await click(chips(container)[0]);
  const body = container.querySelector('.decision-ref-panel .decision-ref-body');
  assert.equal(body?.querySelectorAll('li').length, 2, 'the list is drawn');
  assert.match(body?.querySelector('pre')?.textContent ?? '', /x = 1/);
  assertSameNode(container.querySelector('p ul, p ol, p pre, p div, p p'), null, 'no block element sits inside a paragraph');
});
