// FR-DEC-007 AC-29..AC-32: the additional-request field at the end of the summary. It is the last element of the
// scrolling summary, above the fixed Decide row, held to 2,000 code points by the hook the item notes use; its text is
// saved as overallNote through the draft saver of the item notes, goes with Decide again, and reads as plain text once
// the request is decided. Rendered under jsdom. DOM nodes are compared with === inside assert.ok, never passed to
// assert.equal: a failed assertion that carries a jsdom node as actual is serialized whole by the test runner.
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
const model = await import('../../src/components/decision/decisionModel.ts');
type DecisionSummaryProps = import('../../src/components/decision/DecisionSummary.tsx').DecisionSummaryProps;
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionDraftBody = import('../../src/components/decision/decisionModel.ts').DecisionDraftBody;
type DecisionAnswerInput = import('../../src/components/decision/decisionModel.ts').DecisionAnswerInput;

const h = React.createElement;
const nothing = () => undefined;
const LABEL = 'decision.summary.overallNote';
const PLACEHOLDER = 'decision.summary.overallNotePlaceholder';
const OPTIONAL = 'decision.summary.overallNoteOptional';

const props = (fields: Partial<DecisionSummaryProps> = {}): DecisionSummaryProps => ({
  readOnly: false, busy: false,
  answers: [{ no: 1, title: 'Token store', later: false, parts: ['Cookie'] }],
  targetAlias: 'api-server', preview: 'line 1', recorded: false,
  ...fields,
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

async function eventually(condition: () => boolean, rounds = 200): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) { if (condition()) return true; await settle(); }
  return condition();
}
const typeInto = async (field: HTMLTextAreaElement | null | undefined, value: string) => {
  assert.ok(field, 'the field to type in is on screen');
  await act(async () => {
    Object.getOwnPropertyDescriptor(view().HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new (view().Event)('input', { bubbles: true }));
  });
  await settle();
};
const press = async (element: Element | null | undefined) => {
  assert.ok(element, 'the element to press is on screen');
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true })); });
  await settle();
};
const overallField = (root: ParentNode) => root.querySelector<HTMLTextAreaElement>('.decision-summary textarea.decision-overall-input');

// @req FR-DEC-007 AC-29
test('FR-DEC-007 AC-29: the editable summary ends with a multi-line additional-request textarea, labelled from both catalogs, counting to 2000', async () => {
  for (const key of [LABEL, PLACEHOLDER, OPTIONAL]) {
    assert.ok(typeof en[key] === 'string' && en[key] !== '', 'en ' + key);
    assert.ok(typeof ko[key] === 'string' && ko[key] !== '', 'ko ' + key);
  }
  const shapes: Array<Partial<DecisionSummaryProps>> = [
    {},
    { fillable: 1, onFillRecommended: nothing, waitingQuestions: [1] },
    { correction: 'correcting', onKeepEarlier: nothing },
  ];
  for (const shape of shapes) {
    const { container, cleanup } = await render(h(DecisionSummary, props({ ...shape, overallNote: '', onOverallNoteChange: nothing })));
    const summary = container.querySelector('.decision-summary');
    const field = overallField(container);
    assert.ok(summary && field, 'the summary draws the field: ' + JSON.stringify(shape));
    const block = field.closest('.decision-overall');
    assert.ok(block, 'the field sits in its own block');
    assert.ok(summary.lastElementChild === block, 'the field is the last element of the summary: ' + JSON.stringify(shape));
    assert.ok(field.closest('.decision-decide-bar') === null, 'never inside the fixed Decide row');
    assert.ok(field.rows > 1, 'a multi-line field');
    assert.equal(field.readOnly, false);
    assert.equal(field.placeholder, en[PLACEHOLDER]);
    const label = container.querySelector<HTMLLabelElement>('label.decision-overall-label');
    assert.ok(label?.textContent?.includes(en[LABEL]), 'the label reads from the catalog: ' + label?.textContent);
    assert.equal(label?.htmlFor, field.id, 'the label names the field');
    assert.equal(block.querySelector('.decision-overall-count')?.textContent, en['decision.item.textCount'].replace('{count}', '0').replace('{max}', '2000'));
    await cleanup();
  }
});

// @req FR-DEC-007 AC-29
test('FR-DEC-007 AC-29: the field keeps at most 2,000 code points, cutting only what was typed past the limit', async () => {
  const notes: string[] = [];
  function Host() {
    const [note, setNote] = React.useState('');
    return h(DecisionSummary, props({ overallNote: note, onOverallNoteChange: (next: string) => { notes.push(next); setNote(next); } }));
  }
  const { container } = await render(h(Host));
  const typed = 'a'.repeat(1999) + '\u{1F600}\u{1F600}';
  await typeInto(overallField(container), typed);
  const kept = notes.at(-1) ?? '';
  assert.equal([...kept].length, model.DECISION_NOTE_MAX_CHARS, 'held to DECISION_NOTE_MAX_CHARS code points');
  assert.equal(kept, 'a'.repeat(1999) + '\u{1F600}', 'the cut is at a code point, never inside a surrogate pair');
  assert.equal(overallField(container)?.value, kept);
  assert.equal(container.querySelector('.decision-overall-count')?.textContent, en['decision.item.textCount'].replace('{count}', '2000').replace('{max}', '2000'));
});

// @req FR-DEC-007 AC-29
test('FR-DEC-007 AC-29: the limited-input hook lives in one shared module that the item card and the summary both import', () => {
  const shared = readText('../../src/components/decision/useLimitedInput.ts');
  assert.match(shared, /export function useLimitedInput\(/, 'the shared module exports the hook');
  const card = readText('../../src/components/decision/DecisionItemCard.tsx');
  const summary = readText('../../src/components/decision/DecisionSummary.tsx');
  assert.doesNotMatch(card, /function useLimitedInput\(/, 'the item card keeps no copy of it');
  for (const [name, text] of [['DecisionItemCard.tsx', card], ['DecisionSummary.tsx', summary]]) {
    assert.match(text, /import \{ useLimitedInput \} from '\.\/useLimitedInput\.ts';/, name + ' imports the shared hook');
  }
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const styled = new Set([...css.matchAll(/([^{}]+)\{/g)].flatMap((match) => [...match[1].matchAll(/\.(decision-[\w-]+)/g)].map((found) => found[1])));
  const used = [...new Set([...summary.matchAll(/className="([^"]*)"/g)].flatMap((match) => match[1].split(/\s+/)).filter((name) => name.startsWith('decision-overall')))];
  assert.ok(used.length >= 4, 'the field draws its own classes: ' + used.join(' '));
  assert.deepEqual(used.filter((name) => !styled.has(name)), [], 'every new decision-overall class has a rule');
});

// @req FR-DEC-007 AC-32
test('FR-DEC-007 AC-32: the read-only summary shows a saved overall note as plain text with no input, and nothing when there is none', async () => {
  const saved = await render(h(DecisionSummary, props({ readOnly: true, overallNote: 'Also write the rollback script', onOverallNoteChange: nothing })));
  assert.ok(saved.container.querySelector('.decision-summary textarea, .decision-summary input') === null, 'no input');
  const block = saved.container.querySelector('.decision-summary .decision-overall');
  assert.ok(block !== null && saved.container.querySelector('.decision-summary')?.lastElementChild === block, 'in the same place, the end of the summary');
  assert.equal(block?.querySelector('.decision-overall-text')?.textContent, 'Also write the rollback script');
  assert.ok(block?.textContent?.includes(en[LABEL]), 'under its label');
  await saved.cleanup();
  for (const overallNote of [null, '', '   ']) {
    const empty = await render(h(DecisionSummary, props({ readOnly: true, overallNote })));
    assert.ok(empty.container.querySelector('.decision-overall') === null, 'no block without a note: ' + JSON.stringify(overallNote));
    await empty.cleanup();
  }
});

// @req FR-DEC-007 AC-30
test('FR-DEC-007 AC-30: a failed overall note save keeps the note for the next request of the item-note saver, a newer note winning', async () => {
  const sent: Array<{ answers: DecisionAnswerInput[]; overallNote: string | undefined }> = [];
  let fail = true;
  const saver = model.createDraftSaver(async (answers, overallNote) => {
    sent.push({ answers, overallNote });
    if (fail) throw new Error('network down');
  }, nothing);
  const answer: DecisionAnswerInput = { itemNo: 1, itemKey: 'store', selectedOptionKeys: ['cookie'], otherText: null, text: null, note: null, via: 'user' };
  await saver.saveOverallNote('first');
  assert.deepEqual(sent, [{ answers: [], overallNote: 'first' }], 'a note goes alone when no answer waits');
  fail = false;
  await saver.save(answer);
  assert.deepEqual(sent[1], { answers: [answer], overallNote: 'first' }, 'the kept note goes with the next request');
  fail = true;
  await saver.saveOverallNote('second');
  fail = false;
  await saver.saveOverallNote('third');
  assert.equal(sent.at(-1)?.overallNote, 'third', 'a newer note replaces the failed one');
  const count = sent.length;
  saver.retry();
  assert.equal(sent.length, count, 'a saved note is not sent again');
  await saver.save(answer);
  assert.equal(sent.at(-1)?.overallNote, undefined, 'an answer save names no note once the note is saved');
});

function pendingRecord(overallNote: string | null): DecisionRecord {
  return {
    id: 'DR-7', title: 'Login persistence', status: 'pending', revision: 0, formTypes: ['single'],
    requesterSessionKey: 'k-api', requesterAlias: 'api-server', requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=DR-7', replacesId: null,
    overallNote, createdAt: '2026-12-02T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, draft: [], answers: [], stagedImport: null,
    request: { title: 'Login persistence', items: [
      { key: 'store', type: 'single', title: 'Token store', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] },
    ] },
  } as unknown as DecisionRecord;
}
function decidedRecord(overallNote: string | null): DecisionRecord {
  const answer = { requestId: 'DR-7', revision: 1, itemNo: 1, itemKey: 'store', formType: 'single', selectedOptionKeys: ['cookie'], otherText: null, text: null, note: null, via: 'user', updatedAt: '2026-12-02T03:01:00.000Z' };
  return { ...pendingRecord(overallNote), status: 'decided', revision: 1, decidedAt: '2026-12-02T03:01:00.000Z', deliveryState: 'delivered', deliveredAt: '2026-12-02T03:01:01.000Z', answers: [answer], draft: [answer] } as unknown as DecisionRecord;
}
function fakeClient(initial: DecisionRecord) {
  const control = { failDrafts: 0 };
  const drafts: DecisionDraftBody[] = [];
  const previews: DecisionDraftBody[] = [];
  const submits: DecisionDraftBody[] = [];
  let current = initial;
  let savedNote = initial.overallNote;
  const delivery = () => ({
    id: current.id, state: current.status === 'pending' ? 'none' : 'delivered', targetSessionKey: 'k-api', enter: true, reason: null, reasons: [],
    waitingSince: null, elapsedMs: null, insertNowEmphasised: false, failure: null, deliveredAt: current.deliveredAt,
    text: 'Token store: Cookie' + (savedNote ? '\nOverall note: ' + savedNote : ''), actions: [],
  });
  const client = {
    list: async () => [],
    get: async () => ({ ok: true as const, decision: current }),
    saveDraft: async (_id: string, body: DecisionDraftBody) => {
      drafts.push(body);
      if (control.failDrafts > 0) {
        control.failDrafts -= 1;
        throw new Error('network down');
      }
      if (body.overallNote !== undefined) savedNote = body.overallNote;
      current = { ...current, overallNote: savedNote };
      return { ok: true as const, decision: current };
    },
    submit: async (_id: string, body: DecisionDraftBody) => { submits.push(body); return { ok: true as const, decision: current }; },
    cancelDelivery: async () => ({ ok: true as const, decision: current }),
    delivery: async () => ({ ok: true as const, decision: current, delivery: delivery() }),
    deliveryAction: async () => ({ ok: false, code: 'x', message: 'x' }), targets: async () => [],
    correctionPreview: async (_id: string, body: DecisionDraftBody) => { previews.push(body); return { ok: true as const, previewText: 'corrected\nOverall note: ' + (body.overallNote ?? '') }; },
    exportHtml: async () => ({ ok: false, code: 'x', message: 'x' }),
    importResult: async () => ({ ok: false, code: 'x', message: 'x' }),
    fillImport: async () => ({ ok: true as const, decision: current }),
    discardImport: async () => ({ ok: true as const, decision: current }),
    backgroundFrame: async () => ({ ok: true as const, frame: null }),
  } as unknown as DecisionClient;
  return { client, drafts, previews, submits, control };
}

// @req FR-DEC-007 AC-29 AC-30
test('FR-DEC-007 AC-30: the window shows the saved note again on opening, saves a typed note as overallNote of the draft, and the preview shows its line', async () => {
  const fake = fakeClient(pendingRecord('Bring the rollback script'));
  const { container } = await render(h(DecisionWindow, { id: 'DR-7', surface: 'page', client: fake.client, onClose: nothing }));
  assert.ok(await eventually(() => overallField(container) !== null), 'the summary draws the field');
  const field = overallField(container)!;
  assert.equal(field.value, 'Bring the rollback script', 'the note saved before is shown again');
  assert.ok(field.closest('.decision-decide-bar') === null, 'FR-DEC-007 AC-29: not in the fixed Decide row');
  const summary = container.querySelector('.decision-summary');
  assert.ok(field.closest('.decision-overall') !== null && summary?.lastElementChild === field.closest('.decision-overall'), 'FR-DEC-007 AC-29: the last element of the summary');
  await typeInto(field, 'Also update the docs');
  assert.ok(await eventually(() => fake.drafts.some((body) => body.overallNote === 'Also update the docs')), 'the draft save carries overallNote: ' + JSON.stringify(fake.drafts));
  assert.ok(await eventually(() => (container.querySelector('.decision-summary-preview .decision-preview')?.textContent ?? '').includes('Overall note: Also update the docs')),
    'the preview shows the overall-request line: ' + container.querySelector('.decision-summary-preview')?.textContent);
});

// @req FR-DEC-007 AC-30
test('FR-DEC-007 AC-30: in the window a note whose draft save failed goes again with the next item answer, through the item-note saver', async () => {
  const fake = fakeClient(pendingRecord(null));
  const { container } = await render(h(DecisionWindow, { id: 'DR-7', surface: 'page', client: fake.client, onClose: nothing }));
  assert.ok(await eventually(() => overallField(container) !== null), 'the summary draws the field');
  fake.control.failDrafts = 1;
  await typeInto(overallField(container), 'Keep me');
  assert.ok(await eventually(() => fake.drafts.length === 1), 'the note was sent once: ' + JSON.stringify(fake.drafts));
  assert.equal(fake.drafts[0].overallNote, 'Keep me');
  await press(container.querySelector('.decision-option[data-option-key="local"] input'));
  assert.ok(await eventually(() => fake.drafts.length === 2), 'the item answer was saved: ' + JSON.stringify(fake.drafts));
  assert.equal(fake.drafts[1].overallNote, 'Keep me', 'the kept note goes with the item answer');
  assert.deepEqual(fake.drafts[1].answers.map((answer) => answer.selectedOptionKeys), [['local']], 'in the same request as the item answer');
});

// @req FR-DEC-007 AC-31 AC-32
test('FR-DEC-007 AC-31 AC-32: decided, the note reads as text; Decide again makes it editable and sends it with the correction preview and Decide again', async () => {
  const fake = fakeClient(decidedRecord('Old note'));
  const { container } = await render(h(DecisionWindow, { id: 'DR-7', surface: 'page', client: fake.client, onClose: nothing }));
  assert.ok(await eventually(() => container.querySelector('.decision-decide-again') !== null), 'Decide again is offered');
  assert.ok(overallField(container) === null, 'FR-DEC-007 AC-32: no input while decided');
  assert.equal(container.querySelector('.decision-summary .decision-overall-text')?.textContent, 'Old note', 'FR-DEC-007 AC-32: the saved note as text');
  await press(container.querySelector('.decision-decide-again'));
  assert.ok(await eventually(() => overallField(container) !== null), 'the field opens with the correction');
  const field = overallField(container)!;
  assert.equal(field.readOnly, false, 'editable during Decide again');
  assert.equal(field.value, 'Old note');
  await typeInto(field, 'New note');
  assert.ok(await eventually(() => fake.previews.some((body) => body.overallNote === 'New note' && body.expectedRevision === 1)),
    'the correction preview carries the note: ' + JSON.stringify(fake.previews));
  assert.equal(fake.drafts.length, 0, 'a correction saves no draft');
  await press(container.querySelector('.decision-decide'));
  assert.ok(await eventually(() => fake.submits.length > 0), 'Decide again submitted');
  assert.equal(fake.submits[0].overallNote, 'New note', 'Decide again carries the note');
  assert.equal(fake.submits[0].expectedRevision, 1);
});
