// FR-DEC-007 AC-10..AC-12: the chosen answers fold under their own heading, the fold is one value for the whole
// browser that every open decision surface follows at once, and the summary is the last section of the scrolling
// content with only the progress and Decide fixed at the bottom. Rendered under jsdom (test:unit:decision).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
(view().Element.prototype as unknown as Record<string, unknown>).scrollIntoView = () => undefined;

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const ko = JSON.parse(readText('../../public/locales/messages.ko.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionSummary } = await import('../../src/components/decision/DecisionSummary.tsx');
const { DecisionWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
/** Loaded per test, so a missing module fails the tests that need it and no other. */
const loadFlag = async () => await import('../../src/components/decision/decisionStoredFlag.ts');
type DecisionSummaryProps = import('../../src/components/decision/DecisionSummary.tsx').DecisionSummaryProps;
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;

const h = React.createElement;
const KEY = 'buildergate.decision.summaryCollapsed';
const nothing = () => undefined;
const props = (fields: Partial<DecisionSummaryProps> = {}): DecisionSummaryProps => ({
  answered: 1, total: 3, readOnly: false, busy: false, error: null, onDecide: nothing,
  answers: [
    { no: 1, title: 'Token store', later: false, parts: ['Cookie'] },
    { no: 2, title: 'Notes', later: false, parts: [] },
    { no: 3, title: 'Expiry', later: false, parts: [] },
  ],
  targetAlias: 'api-server', pressEnter: true, onPressEnterChange: nothing,
  preview: 'line 1\nline 2', recorded: false,
  enterWarning: false, onEnterConfirm: nothing, onEnterBack: nothing, waitingQuestions: [2], ...fields,
});

const mounted = new Set<() => Promise<void>>();
const settle = async (ms = 10) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };
async function render(element: React.ReactElement): Promise<{ container: HTMLElement; cleanup: () => Promise<void> }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return { container, cleanup };
}
test.afterEach(async () => { for (const cleanup of [...mounted]) await cleanup(); view().localStorage.clear(); });

const press = async (element: Element | null | undefined) => {
  assert.ok(element, 'the element to press is on screen');
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true })); });
  await settle();
};
const foldOf = (root: ParentNode) => root.querySelector<HTMLButtonElement>('.decision-summary-answers h3 button');
const listOf = (root: ParentNode) => {
  const list = root.querySelector<HTMLElement>('.decision-summary-answer-list');
  return list !== null && !list.hidden && list.closest('[hidden]') === null;
};

// @req FR-DEC-007 AC-10
test('FR-DEC-007 AC-10: the chosen answers heading is itself a fold button with a chevron, aria-expanded and catalog labels', async () => {
  for (const key of ['decision.summary.collapseAnswers', 'decision.summary.expandAnswers', 'decision.summary.unansweredItems', 'decision.summary.allAnswered']) {
    assert.ok(typeof en[key] === 'string' && en[key] !== '', 'en ' + key);
    assert.ok(typeof ko[key] === 'string' && ko[key] !== '', 'ko ' + key);
  }
  const { container } = await render(h(DecisionSummary, props()));
  const fold = foldOf(container);
  assert.ok(fold, 'the heading is a button');
  assert.ok(fold.textContent?.includes(en['decision.summary.answersTitle']), 'it reads as the heading');
  assert.equal(fold.getAttribute('aria-expanded'), 'true', 'expanded at first');
  assert.equal(fold.getAttribute('title'), en['decision.summary.collapseAnswers']);
  assert.equal(fold.querySelectorAll('svg').length, 1, 'a chevron');
  assert.equal(listOf(container), true);
});

// @req FR-DEC-007 AC-10
test('FR-DEC-007 AC-10: collapsed, only the answer list hides; the heading line names the unanswered items, and Decide-side parts stay', async () => {
  const { container } = await render(h(DecisionSummary, props()));
  await press(foldOf(container));
  const fold = foldOf(container);
  assert.equal(fold?.getAttribute('aria-expanded'), 'false');
  assert.equal(fold?.getAttribute('title'), en['decision.summary.expandAnswers']);
  assert.equal(listOf(container), false, 'the list of chosen answers is hidden');
  const line = container.querySelector('.decision-summary-answers')?.textContent ?? '';
  assert.ok(line.includes(en['decision.summary.unansweredItems'].replace('{items}', '2, 3')), 'the unanswered items on the heading line: ' + line);
  assert.ok(container.querySelector('.decision-summary-target')?.textContent?.includes('api-server'), 'the target session stays');
  assert.ok(container.querySelector('.decision-summary-preview .decision-preview')?.textContent?.startsWith('line 1'), 'the preview stays');
  assert.ok(container.querySelector('.decision-summary-questions-waiting'), 'the waiting-questions notice stays');
});

// @req FR-DEC-007 AC-10
test('FR-DEC-007 AC-10: with every item answered the collapsed heading line says all answered', async () => {
  const answers = [{ no: 1, title: 'Token store', later: false, parts: ['Cookie'] }, { no: 2, title: 'Notes', later: true, parts: [] }];
  const { container } = await render(h(DecisionSummary, props({ answers, answered: 2, total: 2 })));
  await press(foldOf(container));
  assert.ok((container.querySelector('.decision-summary-answers')?.textContent ?? '').includes(en['decision.summary.allAnswered']));
});

// @req FR-DEC-007 AC-11
test('FR-DEC-007 AC-11: folding stores one browser value and every open surface follows at once; a reopened summary starts folded', async () => {
  const first = await render(h(DecisionSummary, props()));
  const second = await render(h(DecisionSummary, props({ readOnly: true })));
  await press(foldOf(first.container));
  assert.equal(view().localStorage.getItem(KEY), 'true');
  assert.equal(foldOf(second.container)?.getAttribute('aria-expanded'), 'false', 'the other open surface folded at once');
  await first.cleanup();
  await second.cleanup();
  const again = await render(h(DecisionSummary, props()));
  assert.equal(foldOf(again.container)?.getAttribute('aria-expanded'), 'false', 'reopened folded');
  await press(foldOf(again.container));
  assert.equal(view().localStorage.getItem(KEY), 'false');
});

// @req FR-DEC-007 AC-11
test('FR-DEC-007 AC-11: a missing, invalid or blocked value starts expanded', async () => {
  view().localStorage.setItem(KEY, 'yes');
  const { container } = await render(h(DecisionSummary, props()));
  assert.equal(foldOf(container)?.getAttribute('aria-expanded'), 'true', 'an invalid value');
  const { readStoredFlag } = await loadFlag();
  const blocked = { getItem: () => { throw new Error('blocked'); } };
  assert.equal(readStoredFlag(blocked, KEY), false, 'blocked storage reads as expanded');
  assert.equal(readStoredFlag(null, KEY), false, 'no storage reads as expanded');
  assert.equal(readStoredFlag({ getItem: () => null }, KEY), false, 'missing');
  assert.equal(readStoredFlag({ getItem: () => 'true' }, KEY), true);
});

function record(): DecisionRecord {
  return {
    id: 'DR-9', title: 'Login persistence', status: 'pending', revision: 0, formTypes: ['single'],
    requesterSessionKey: 'k-api', requesterAlias: 'api-server', requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=DR-9', replacesId: null,
    overallNote: null, createdAt: '2026-12-02T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, draft: [], answers: [], stagedImport: null,
    request: { title: 'Login persistence', items: [
      { key: 'store', type: 'single', title: 'Token store', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] },
      { key: 'notes', type: 'text', title: 'Notes' },
    ] },
  } as unknown as DecisionRecord;
}
function client(): DecisionClient {
  const answer = async () => ({ ok: true as const, decision: record() });
  return {
    list: async () => [], get: answer, saveDraft: answer, submit: answer, cancelDelivery: answer,
    delivery: async () => ({ ok: true, decision: record(), delivery: { id: 'DR-9', state: 'none', targetSessionKey: null, enter: false, reason: null, reasons: [], waitingSince: null, elapsedMs: null, insertNowEmphasised: false, failure: null, deliveredAt: null, text: 'preview', actions: [] } }),
    deliveryAction: async () => ({ ok: false, code: 'x', message: 'x' }), targets: async () => [],
    correctionPreview: async () => ({ ok: true, previewText: '' }), exportHtml: async () => ({ ok: false, code: 'x', message: 'x' }),
    importResult: async () => ({ ok: false, code: 'x', message: 'x' }), fillImport: answer, discardImport: answer,
  } as unknown as DecisionClient;
}
async function eventually(condition: () => boolean, rounds = 200): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) { if (condition()) return true; await settle(); }
  return condition();
}

// @req FR-DEC-007 AC-12
test('FR-DEC-007 AC-12: on the page surface the summary is the last section of the scrolling content, and only progress and Decide stay fixed', async () => {
  const { container } = await render(h(DecisionWindow, { id: 'DR-9', surface: 'page', client: client(), onClose: nothing }));
  assert.ok(await eventually(() => container.querySelector('.decision-summary') !== null), 'the request loaded');
  const view = container.querySelector('.decision-view');
  assert.ok(view, 'the scrolling view');
  const children = [...view.children].map((child) => child.className);
  const summaryAt = children.findIndex((name) => name.split(/\s+/).includes('decision-summary'));
  const itemsAt = children.findIndex((name) => name.split(/\s+/).includes('decision-items'));
  assert.ok(summaryAt > itemsAt && itemsAt >= 0, 'the summary follows the item cards: ' + children.join(' | '));
  const bar = container.querySelector('.decision-decide-bar');
  assert.ok(bar, 'the fixed decide line');
  assert.equal(bar.parentElement, view, 'the line sticks in the scrolling view');
  assert.equal(children.indexOf(bar.className), children.length - 1, 'the line is the last child, after the summary');
  assert.equal(bar.closest('.decision-summary'), null, 'the line is not part of the summary');
  assert.deepEqual([...bar.querySelectorAll('button')].map((button) => button.className.split(/\s+/).includes('decision-decide')), [true], 'only Decide');
  assert.ok(bar.querySelector('.decision-progress')?.textContent?.includes('2'), 'the answered progress');
  assert.equal(container.querySelector('.decision-summary .decision-decide'), null, 'no second Decide in the summary');
  assert.equal(container.querySelector('.decision-summary .decision-progress'), null, 'no second progress in the summary');
});

// @req FR-DEC-007 AC-12
test('FR-DEC-007 AC-12: the summary is not a footer fixed over the cards, while the decide line sticks to the bottom', () => {
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((match) => match[1].split(',').map((part) => part.trim()).includes(selector)).map((match) => match[2]).join('\n');
  assert.doesNotMatch(rules('.decision-summary'), /position:\s*sticky/, 'the summary scrolls with the content');
  assert.doesNotMatch(rules('.decision-summary-details'), /max-height|overflow-y:\s*auto/, 'the answers no longer scroll in a box of their own');
  const bar = rules('.decision-decide-bar');
  assert.match(bar, /position:\s*sticky/, bar);
  assert.match(bar, /bottom:/, bar);
});
