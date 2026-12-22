// FR-DEC-003: the decision window. The pure model (decisionModel.ts) and the window rendered under
// jsdom with a fake decision client and a faked socket. Runs in verify.sh and through
// test:unit:decision (tsx + module mocks + the asset stub loader).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const confirms: string[] = [];
const scrolled: Element[] = [];
(globalThis as Record<string, unknown>).confirm = (message: string) => { confirms.push(message); return true; };
(document.defaultView as unknown as Record<string, unknown>).confirm = (globalThis as Record<string, unknown>).confirm;
(document.defaultView as unknown as { Element: typeof Element }).Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };

type Handler = (data: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
let socketStatus = 'connected';
const emit = (type: string, data: unknown) => { for (const handler of handlers.get(type) ?? []) handler(data); };

/** How many times remark-gfm was attached, which is once for every parse of agent markdown. */
let gfmAttaches = 0;
const { default: realRemarkGfm } = await import('remark-gfm');
mock.module('remark-gfm', {
  defaultExport: function countedRemarkGfm(this: unknown, ...args: unknown[]) {
    gfmAttaches += 1;
    return (realRemarkGfm as unknown as (...input: unknown[]) => unknown).apply(this, args);
  },
});

mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status: socketStatus, clientId: null }),
    useWebSocketActions: () => ({
      registerAppEventHandler: (type: string, handler: Handler) => {
        const set = handlers.get(type) ?? new Set<Handler>();
        set.add(handler);
        handlers.set(type, set);
        return () => { set.delete(handler); };
      },
    }),
  },
});

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');

/** A catalog value the tests compare with; a missing key fails here instead of matching anything. */
function msg(key: string, catalog: Record<string, string> = en): string {
  const value = catalog[key];
  assert.ok(typeof value === 'string' && value !== '', 'the catalog lacks ' + key);
  return value;
}
function has(text: string | null | undefined, key: string, catalog: Record<string, string> = en): void {
  const value = msg(key, catalog);
  assert.ok(typeof text === 'string' && text.includes(value), JSON.stringify(text) + ' does not show ' + key + ' (' + value + ')');
}
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const model = await import('../../src/components/decision/decisionModel.ts');
const { DecisionWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
const { useDecisions } = await import('../../src/components/decision/useDecisions.ts');
const store = await import('../../src/components/decision/decisionWindowStore.ts');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionAnswerInput = import('../../src/components/decision/decisionModel.ts').DecisionAnswerInput;
type DecisionListRow = import('../../src/components/decision/decisionModel.ts').DecisionListRow;
type DecisionDeliveryView = import('../../src/components/decision/decisionModel.ts').DecisionDeliveryView;
type DecisionTargetCandidate = import('../../src/components/decision/decisionModel.ts').DecisionTargetCandidate;

const h = React.createElement;

// ---- fixtures --------------------------------------------------------------------------------

const request = {
  title: 'Login persistence',
  lang: 'en',
  background: 'Refreshing the page logs the user out (#212).',
  items: [
    {
      key: 'storage', type: 'single', title: 'Where should the token be kept?', detail: 'Cookies are sent on every request.',
      options: [
        { key: 'a', label: 'httpOnly cookie', description: 'The server sets it.', pros: ['Safe from XSS'], cons: ['Needs CSRF care'], recommended: true, recommendReason: 'Least code' },
        { key: 'b', label: 'localStorage', description: 'The client keeps it.', pros: ['Simple'], cons: ['Exposed to XSS'] },
        { key: 'c', label: 'Do not persist', kind: 'decline' },
      ],
    },
    {
      key: 'devices', type: 'multiple', title: 'Which devices stay signed in?', min: 1, max: 2,
      options: [{ key: 'p', label: 'Phone' }, { key: 't', label: 'Tablet' }, { key: 'd', label: 'Desktop' }],
    },
    { key: 'message', type: 'text', title: 'What should the logout notice say?', placeholder: 'Notice text', maxLength: 40 },
    { key: 'strict', type: 'single', title: 'Strict item', allowOther: false, options: [{ key: 'x', label: 'Ex' }, { key: 'y', label: 'Why' }] },
  ],
};

type Answer = DecisionRecord['draft'][number];
const answerRow = (itemNo: number, fields: Partial<Answer>): Answer => ({
  requestId: 'DR-0042', revision: 0, itemNo, itemKey: null, formType: request.items[itemNo - 1].type as Answer['formType'],
  selectedOptionKeys: [], otherText: null, text: null, note: null, via: 'user', updatedAt: '2026-12-02T03:01:00.000Z', ...fields,
});

function record(fields: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'DR-0042', title: 'Login persistence', status: 'pending', revision: 0, formTypes: ['single', 'multiple', 'text', 'single'],
    requesterSessionKey: 'k-api', requesterAlias: 'api-server', requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=DR-0042', replacesId: null,
    overallNote: null, createdAt: '2026-12-02T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, request: structuredClone(request), draft: [], answers: [], ...fields,
  };
}

interface FakeClient extends DecisionClient {
  current: DecisionRecord;
  gets: number;
  lists: number;
  drafts: Array<{ id: string; answers: DecisionAnswerInput[]; uiLang: string }>;
  submits: Array<{ id: string; answers: DecisionAnswerInput[]; uiLang: string; expectedRevision?: number }>;
  submitAnswer: (() => ReturnType<DecisionClient['submit']>) | null;
  draftAnswer: (() => ReturnType<DecisionClient['saveDraft']>) | null;
  rows: DecisionListRow[];
  /** A pending promise here holds that call until it settles, to order answers against each other. */
  holds: { get?: Promise<void>; draft?: Promise<void>; submit?: Promise<void> };
  /** FR-DEC-007: the delivery the server reports, the previewText a draft save answers, and the calls the window made. */
  deliveryView: DecisionDeliveryView;
  submitEnters: Array<boolean | undefined>;
  deliveryCalls: Array<{ id: string; action: string; sessionKey?: string }>;
  cancels: string[];
  sessions: DecisionTargetCandidate[];
  /** FR-DEC-007 AC-1: the correction previews asked for, and the previewText the server answers them with. */
  correctionPreviews: Array<{ id: string; answers: DecisionAnswerInput[]; expectedRevision?: number }>;
  correctionPreviewText: string;
}

/** What the server would type for the draft; the window shows it as the preview and never formats one itself. */
const SERVER_PREVIEW = '[server preview] exactly as the formatter built it\n1. kept verbatim';

/** What the server would type for a correction being decided again. */
const CORRECTION_PREVIEW = '[server correction preview]\nChanged item: 1';

function deliveryOf(fields: Partial<DecisionDeliveryView> = {}): DecisionDeliveryView {
  return {
    id: 'DR-0042', state: 'none', targetSessionKey: null, enter: false, reason: null, reasons: [], waitingSince: null, elapsedMs: null,
    insertNowEmphasised: false, failure: null, deliveredAt: null, text: SERVER_PREVIEW, actions: [], ...fields,
  };
}

/** A promise the test settles when it wants the held call to answer. */
function hold(): { promise: Promise<void>; release: () => void } {
  let release = () => undefined as void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

/** Each draft the client got, as itemNo:selectedKeys per answer. */
const draftSelections = (client: FakeClient) => client.drafts.map((draft) => draft.answers.map((answer) => answer.itemNo + ':' + answer.selectedOptionKeys.join(',')));

function fakeClient(initial: DecisionRecord = record()): FakeClient {
  const client: FakeClient = {
    current: initial, gets: 0, lists: 0, drafts: [], submits: [], submitAnswer: null, draftAnswer: null, rows: [], holds: {},
    deliveryView: deliveryOf(), submitEnters: [], deliveryCalls: [], cancels: [], sessions: [], correctionPreviews: [], correctionPreviewText: CORRECTION_PREVIEW,
    list: async () => { client.lists += 1; return structuredClone(client.rows); },
    get: async () => {
      client.gets += 1;
      const reply = structuredClone(client.current);
      if (client.holds.get) await client.holds.get;
      return { ok: true, decision: reply };
    },
    saveDraft: async (id, input) => {
      client.drafts.push({ id, answers: structuredClone(input.answers), uiLang: input.uiLang });
      const reply = structuredClone(client.current);
      if (client.holds.draft) await client.holds.draft;
      if (client.draftAnswer) return client.draftAnswer();
      return { ok: true, decision: reply };
    },
    submit: async (id, input) => {
      client.submits.push({ id, answers: structuredClone(input.answers), uiLang: input.uiLang, ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }) });
      client.submitEnters.push(input.pressEnter);
      if (client.holds.submit) await client.holds.submit;
      if (client.submitAnswer) return client.submitAnswer();
      client.current = record({ status: 'decided', revision: 1, decidedAt: '2026-12-02T03:05:00.000Z' });
      return { ok: true, decision: structuredClone(client.current) };
    },
    delivery: async () => ({ ok: true, decision: structuredClone(client.current), delivery: structuredClone(client.deliveryView) }),
    deliveryAction: async (id, action, sessionKey) => {
      client.deliveryCalls.push({ id, action, ...(sessionKey === undefined ? {} : { sessionKey }) });
      return { ok: true, decision: structuredClone(client.current), delivery: structuredClone(client.deliveryView) };
    },
    cancelDelivery: async (id) => {
      client.cancels.push(id);
      return { ok: true, decision: structuredClone(client.current) };
    },
    targets: async () => structuredClone(client.sessions),
    correctionPreview: async (id, input) => {
      client.correctionPreviews.push({ id, answers: structuredClone(input.answers), ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }) });
      return { ok: true, previewText: client.correctionPreviewText };
    },
    exportHtml: async () => ({ ok: false, code: 'UNUSED', message: '' }),
    importResult: async () => ({ ok: false, code: 'UNUSED', message: '' }),
    fillImport: async () => ({ ok: false, code: 'UNUSED', message: '' }),
    discardImport: async () => ({ ok: false, code: 'UNUSED', message: '' }),
  };
  return client;
}

// ---- DOM helpers -----------------------------------------------------------------------------

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const mounted = new Set<() => Promise<void>>();
const settle = async (ms = 0) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };

async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return { container, root, cleanup };
}

test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  handlers.clear();
  socketStatus = 'connected';
  installCatalog('en', en);
  for (const id of store.openDecisionIds()) store.closeDecision(id);
  view().localStorage.clear();
  confirms.length = 0;
  scrolled.length = 0;
});

async function openWindow(client: FakeClient, surface: 'window' | 'page' | 'mobile' = 'window') {
  return render(h(DecisionWindow, { id: 'DR-0042', surface, client, onClose: () => undefined }));
}

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
}

async function type(element: Element | null | undefined, value: string) {
  assert.ok(element, 'nothing to type into');
  const field = element as HTMLTextAreaElement | HTMLInputElement;
  const win = field.ownerDocument.defaultView as View;
  const proto = field.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
  await settle();
}

/** One character outside the Basic Multilingual Plane: one code point, two UTF-16 units. */
const ASTRAL = '\u{1F600}';

/** Starts or ends an IME composition in a field. */
async function compose(element: Element, kind: 'compositionstart' | 'compositionend') {
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.CompositionEvent(kind, { bubbles: true })); });
  await settle();
}

const card = (root: ParentNode, itemNo: number) => root.querySelector('[data-decision-item="' + itemNo + '"]');
const option = (root: ParentNode, itemNo: number, key: string) => card(root, itemNo)?.querySelector('[data-option-key="' + key + '"]');
const inputOf = (row: Element | null | undefined) => row?.querySelector('input') as HTMLInputElement | null | undefined;
// FR-DEC-007 AC-12: Decide sits on the line fixed at the bottom, outside the summary.
const decide = (root: ParentNode) => root.querySelector('.decision-decide-bar button.decision-decide') as HTMLButtonElement | null;
const checkedKeys = (root: ParentNode) => [...root.querySelectorAll('[data-option-key] input:checked')].map((input) => input.closest('[data-option-key]')?.getAttribute('data-option-key'));

// ---- pure model ------------------------------------------------------------------------------

test('FR-DEC-003 AC-3 AC-5: the request document is read in the agent order, with Write my own unless allowOther is false', () => {
  const doc = model.readDecisionDocument(request);
  assert.equal(doc.title, 'Login persistence');
  assert.equal(doc.background, 'Refreshing the page logs the user out (#212).');
  assert.deepEqual(doc.items.map((item) => item.no), [1, 2, 3, 4]);
  assert.deepEqual(doc.items[0].options.map((o) => o.key), ['a', 'b', 'c']);
  assert.deepEqual(doc.items[0].options[0], {
    key: 'a', label: 'httpOnly cookie', description: 'The server sets it.', pros: ['Safe from XSS'], cons: ['Needs CSRF care'],
    recommended: true, recommendReason: 'Least code', decline: false,
  });
  assert.equal(doc.items[0].options[2].decline, true);
  assert.deepEqual(doc.items.map((item) => item.allowOther), [true, true, false, false], 'text items never offer own text, allowOther:false removes it');
  assert.equal(doc.items[1].max, 2);
  assert.equal(doc.items[1].min, 1);
  assert.equal(doc.items[2].placeholder, 'Notice text');
  assert.equal(doc.items[2].maxLength, 40);
});

test('FR-DEC-003 AC-3: a malformed document reads as an empty one rather than throwing', () => {
  assert.deepEqual(model.readDecisionDocument(null).items, []);
  const doc = model.readDecisionDocument({ items: [{ type: 'single', options: [{ key: 7 }] }] });
  assert.equal(doc.items[0].options[0].key, '7');
  assert.deepEqual(doc.items[0].options[0].pros, []);
});

test('FR-DEC-003 AC-3: the item heading is the first non-blank of title, question and key, and a question that differs from it is kept as the question sentence', () => {
  const where = 'Where should the login token be kept?';
  const doc = model.readDecisionDocument({ items: [
    { key: 'store', type: 'single', title: 'Token store', question: where, options: [{ key: 'a' }] },
    { key: 'empty-title', type: 'single', title: '', question: where, options: [{ key: 'a' }] },
    { key: 'question-only', type: 'single', question: where, options: [{ key: 'a' }] },
    { key: 'blank-both', type: 'single', title: '  ', question: ' ', options: [{ key: 'a' }] },
    { key: 'same', type: 'single', title: where, question: where, options: [{ key: 'a' }] },
  ] });
  assert.deepEqual(doc.items.map((item) => item.title), ['Token store', where, where, 'blank-both', where]);
  assert.deepEqual(doc.items.map((item) => item.question), [where, null, null, null, null]);
});

test('FR-DEC-003 AC-7: with no saved draft every item starts empty, the recommended option not chosen', () => {
  const doc = model.readDecisionDocument(request);
  const choices = model.choicesFromAnswers(doc, []);
  assert.deepEqual(choices, doc.items.map(() => model.EMPTY_CHOICE));
  assert.deepEqual(model.EMPTY_CHOICE, { selected: [], other: false, otherText: '', text: '', note: '', later: false });
  assert.equal(choices.every((choice, index) => model.isUnanswered(doc.items[index], choice)), true);
});

test('FR-DEC-003 AC-4: single replaces, multiple toggles up to max, and own text or Decide later clear the options', () => {
  const doc = model.readDecisionDocument(request);
  const [single, multiple] = doc.items;
  let choice = model.pickOption(single, model.EMPTY_CHOICE, 'a');
  choice = model.pickOption(single, choice, 'b');
  assert.deepEqual(choice.selected, ['b']);
  choice = model.pickOther(single, choice);
  assert.deepEqual([choice.selected, choice.other], [[], true]);
  choice = model.pickLater(choice);
  assert.deepEqual([choice.selected, choice.other, choice.later], [[], false, true]);
  assert.equal(model.pickOption(single, choice, 'a').later, false);

  let many = model.pickOption(multiple, model.EMPTY_CHOICE, 'p');
  many = model.pickOption(multiple, many, 't');
  assert.equal(model.canPick(multiple, many, 'd'), false, 'max 2 reached');
  assert.deepEqual(model.pickOption(multiple, many, 'd').selected, ['p', 't'], 'a third option is refused');
  assert.equal(model.canPick(multiple, many, 't'), true, 'a chosen one can always be cleared');
  assert.deepEqual(model.pickOption(multiple, many, 't').selected, ['p']);
  assert.equal(model.isUnanswered(multiple, model.pickOption(multiple, many, 'p')), false);
  assert.equal(model.isUnanswered(multiple, model.EMPTY_CHOICE), true);
});

test('FR-DEC-003 AC-4 AC-5: on a multiple item max counts only the chosen options, as the server does, so Write my own stays open at max and does not lower it', () => {
  const doc = model.readDecisionDocument(request);
  const multiple = doc.items[1];
  const atMax = model.pickOption(multiple, model.pickOption(multiple, model.EMPTY_CHOICE, 'p'), 't');
  assert.equal(model.canPickOther(multiple, atMax), true, 'Write my own can still be chosen at max');
  const withOwn = model.pickOther(multiple, atMax);
  assert.deepEqual([withOwn.selected, withOwn.other], [['p', 't'], true], 'Write my own is added at max');
  assert.equal(model.canPick(multiple, withOwn, 'd'), false, 'no third option');

  const ownFirst = model.pickOther(multiple, model.pickOption(multiple, model.EMPTY_CHOICE, 'p'));
  assert.equal(model.canPick(multiple, ownFirst, 't'), true, 'Write my own does not take an option place');
  const two = model.pickOption(multiple, ownFirst, 't');
  assert.deepEqual([two.selected, two.other], [['p', 't'], true]);
  assert.equal(model.answerOf(multiple, { ...two, otherText: 'Watch' }).selectedOptionKeys.length, 2, 'the server takes it: no more option keys than max');

  const strict = model.readDecisionDocument({ items: [{ type: 'multiple', allowOther: false, max: 2, options: [{ key: 'p' }, { key: 't' }] }] }).items[0];
  assert.equal(model.canPickOther(strict, model.EMPTY_CHOICE), false, 'allowOther:false takes no own text');
  assert.equal(model.pickOther(strict, model.EMPTY_CHOICE).other, false);
});

test('FR-DEC-003 AC-8: the first unanswered item is the first empty one; Decide later and own text count as answers', () => {
  const doc = model.readDecisionDocument(request);
  const choices = model.choicesFromAnswers(doc, []);
  assert.equal(model.firstUnanswered(doc, choices), 1);
  const answered = [
    model.pickLater(model.EMPTY_CHOICE),
    { ...model.pickOther(doc.items[1], model.EMPTY_CHOICE), otherText: 'Watch' },
    { ...model.EMPTY_CHOICE, text: '   ' },
    model.pickOption(doc.items[3], model.EMPTY_CHOICE, 'x'),
  ];
  assert.equal(model.firstUnanswered(doc, answered), 3, 'blank text is empty');
  answered[2] = { ...model.EMPTY_CHOICE, text: 'Bye' };
  assert.equal(model.firstUnanswered(doc, answered), null);
  assert.equal(model.isUnanswered(doc.items[1], model.pickOther(doc.items[1], model.EMPTY_CHOICE)), true, 'own text picked but not written');
});

test('FR-DEC-003 AC-4 AC-8: a multiple item below its min is still unanswered', () => {
  const doc = model.readDecisionDocument({ items: [{ type: 'multiple', title: 'Two at least', min: 2, options: [{ key: 'p' }, { key: 't' }, { key: 'd' }] }] });
  const one = model.pickOption(doc.items[0], model.EMPTY_CHOICE, 'p');
  assert.equal(model.isUnanswered(doc.items[0], one), true);
  assert.equal(model.firstUnanswered(doc, [one]), 1);
  const two = model.pickOption(doc.items[0], one, 't');
  assert.equal(model.isUnanswered(doc.items[0], two), false);
  assert.equal(model.isUnanswered(doc.items[0], model.pickLater(one)), false, 'Decide later answers it');
});

test('FR-DEC-003 AC-9 AC-15: answers are encoded exactly as entered and read back to the same choices', () => {
  const doc = model.readDecisionDocument(request);
  const choices = [
    { ...model.pickOption(doc.items[0], model.EMPTY_CHOICE, 'a'), note: 'Use SameSite=Strict' },
    { ...model.pickOther(doc.items[1], model.pickOption(doc.items[1], model.EMPTY_CHOICE, 'p')), otherText: 'Watch  ' },
    { ...model.EMPTY_CHOICE, text: 'Bye now\nsee you', note: 'short' },
    model.pickLater(model.EMPTY_CHOICE),
  ];
  const answers = doc.items.map((item, index) => model.answerOf(item, choices[index]));
  assert.deepEqual(answers, [
    { itemNo: 1, itemKey: 'storage', selectedOptionKeys: ['a'], otherText: null, text: null, note: 'Use SameSite=Strict', via: 'user' },
    { itemNo: 2, itemKey: 'devices', selectedOptionKeys: ['p'], otherText: 'Watch  ', text: null, note: null, via: 'user' },
    { itemNo: 3, itemKey: 'message', selectedOptionKeys: [], otherText: null, text: 'Bye now\nsee you', note: 'short', via: 'user' },
    { itemNo: 4, itemKey: 'strict', selectedOptionKeys: [], otherText: null, text: null, note: null, via: 'deferred' },
  ]);
  const stored = answers.map((answer) => answerRow(answer.itemNo, answer as Partial<Answer>));
  assert.deepEqual(model.choicesFromAnswers(doc, stored), choices);
});

test('FR-DEC-003 AC-9: draft saves go one at a time and merge per item, so no change is lost and the latest wins', async () => {
  const sent: DecisionAnswerInput[][] = [];
  const gates: Array<() => void> = [];
  const saver = model.createDraftSaver(async (answers) => {
    sent.push(answers);
    await new Promise<void>((resolve) => gates.push(resolve));
  });
  const doc = model.readDecisionDocument(request);
  const a = (key: string) => model.answerOf(doc.items[0], model.pickOption(doc.items[0], model.EMPTY_CHOICE, key));
  const note = model.answerOf(doc.items[2], { ...model.EMPTY_CHOICE, text: 'x' });
  const first = saver.save(a('a'));
  void saver.save(a('b'));
  const last = saver.save(note);
  assert.equal(sent.length, 1, 'one request at a time');
  gates[0]();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sent[1].map((answer) => [answer.itemNo, answer.selectedOptionKeys, answer.text]), [[1, ['b'], null], [3, [], 'x']]);
  gates[1]();
  await last;
  assert.equal(sent.length, 2);
});

test('FR-DEC-003 AC-9: a failed draft save keeps its answers for the next request, a newer answer of the same item winning, without retrying on its own', async () => {
  const sent: DecisionAnswerInput[][] = [];
  const errors: string[] = [];
  let fail = true;
  const saver = model.createDraftSaver(async (answers) => {
    sent.push(answers);
    if (fail) throw new Error('network down');
  }, (error) => errors.push((error as Error).message));
  const doc = model.readDecisionDocument(request);
  const pick = (key: string) => model.answerOf(doc.items[0], model.pickOption(doc.items[0], model.EMPTY_CHOICE, key));
  const text = model.answerOf(doc.items[2], { ...model.EMPTY_CHOICE, text: 'x' });
  const items = (answers: DecisionAnswerInput[] | undefined) => (answers ?? []).map((answer) => answer.itemNo + ':' + answer.selectedOptionKeys.join(',') + (answer.text ?? ''));
  await saver.save(pick('a'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(errors, ['network down']);
  assert.equal(sent.length, 1, 'a failed request is not retried on its own');
  fail = false;
  await saver.save(text);
  assert.deepEqual(items(sent[1]), ['1:a', '3:x'], 'the failed answer goes with the next request');
  fail = true;
  await saver.save(pick('b'));
  fail = false;
  await saver.save(pick('c'));
  assert.deepEqual(items(sent.at(-1)), ['1:c'], 'a newer answer of the same item replaces the failed one');
  assert.equal(sent.length, 4);
});

test('FR-DEC-003 AC-9 AC-10: retry sends the answers a failed request kept, once, and does nothing with nothing waiting or a request in flight', async () => {
  const sent: DecisionAnswerInput[][] = [];
  let fail = true;
  let gate: (() => void) | null = null;
  const saver = model.createDraftSaver(async (answers) => {
    sent.push(answers);
    if (gate === null && fail) throw new Error('network down');
    if (gate !== null) await new Promise<void>((resolve) => { gate = resolve; });
  });
  const doc = model.readDecisionDocument(request);
  const pick = (key: string) => model.answerOf(doc.items[0], model.pickOption(doc.items[0], model.EMPTY_CHOICE, key));
  saver.retry();
  assert.equal(sent.length, 0, 'nothing waiting, nothing sent');
  await saver.save(pick('a'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sent.length, 1);
  fail = false;
  gate = () => undefined;
  saver.retry();
  assert.equal(sent.length, 2, 'the kept answer is sent again');
  assert.deepEqual(sent[1].map((answer) => answer.itemNo + ':' + answer.selectedOptionKeys.join(',')), ['1:a']);
  saver.retry();
  assert.equal(sent.length, 2, 'no second send while one is in flight');
  (gate as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 0));
  saver.retry();
  assert.equal(sent.length, 2, 'a saved answer is not sent again');
});

test('FR-DEC-003 AC-11: a decided record is decided elsewhere only when this screen saw it pending and neither decided it nor sent those answers', () => {
  const doc = model.readDecisionDocument(request);
  const choices = [
    model.pickOption(doc.items[0], model.EMPTY_CHOICE, 'a'),
    model.pickOption(doc.items[1], model.EMPTY_CHOICE, 'p'),
    { ...model.EMPTY_CHOICE, text: 'Bye', note: 'short' },
    model.pickLater(model.EMPTY_CHOICE),
  ];
  const sent = doc.items.map((item, index) => model.answerOf(item, choices[index]));
  const decided = record({
    status: 'decided', revision: 1, decidedAt: '2026-12-02T03:06:00.000Z',
    answers: [...sent].reverse().map((answer) => answerRow(answer.itemNo, { ...answer, revision: 1 })),
  });
  const seen = { sawPending: true, submitting: false, ownDecidedAt: null, lastSubmitted: null };
  assert.equal(model.isDecidedElsewhere(decided, seen), true);
  assert.equal(model.isDecidedElsewhere(decided, { ...seen, lastSubmitted: sent }), false, 'the answers this screen sent, whose reply was lost');
  assert.equal(model.isDecidedElsewhere(decided, { ...seen, ownDecidedAt: '2026-12-02T03:06:00.000Z' }), false, 'decided by this screen');
  assert.equal(model.isDecidedElsewhere(decided, { ...seen, submitting: true }), false, 'a submit of this screen is on its way');
  assert.equal(model.isDecidedElsewhere(decided, { ...seen, sawPending: false }), false, 'never seen pending here');
  assert.equal(model.isDecidedElsewhere(record(), seen), false, 'not decided');
  const other = sent.map((answer, index) => (index === 0 ? { ...answer, selectedOptionKeys: ['b'] } : answer));
  assert.equal(model.isDecidedElsewhere(decided, { ...seen, lastSubmitted: other }), true, 'answers this screen did not send');
});

test('FR-DEC-003 AC-11: a refused change carries the current state, which the screen shows', () => {
  const current = record({ status: 'decided' });
  assert.deepEqual(model.readDecisionAnswer(200, { decision: current }, 'x'), { ok: true, decision: current });
  assert.deepEqual(model.readDecisionAnswer(409, { error: { code: 'DECISION_STATE_CONFLICT' }, decision: current }, 'changed'),
    { ok: false, code: 'DECISION_STATE_CONFLICT', message: 'changed', decision: current });
  assert.deepEqual(model.readDecisionAnswer(404, { error: { code: 'DECISION_NOT_FOUND' } }, 'gone'), { ok: false, code: 'DECISION_NOT_FOUND', message: 'gone' });
  assert.deepEqual(model.readDecisionAnswer(500, null, 'boom'), { ok: false, code: 'HTTP_500', message: 'boom' });
});

// ---- the window ------------------------------------------------------------------------------

test('FR-DEC-003 AC-1: an opened request shows as a React view in a modeless WindowDialog with pop-out, never as HTML of the agent', async () => {
  const client = fakeClient(record({ request: { ...request, background: '<script>window.__pwned = 1</script><b>bold</b>' } }));
  const { container } = await openWindow(client);
  const dialog = document.querySelector('.window-dialog-surface.decision-window');
  assert.ok(dialog, 'the WindowDialog surface of the decision window');
  assert.equal(dialog.getAttribute('aria-modal'), 'false', 'modeless');
  assert.ok(dialog.querySelector('[aria-label="Open in a separate window"]'), 'the pop-out control');
  assert.ok(dialog.querySelector('.decision-view'), 'the React view');
  assert.equal(document.querySelector('iframe'), null, 'not the open_html viewer');
  assert.equal(dialog.querySelector('script, b'), null, 'agent text is not HTML');
  assert.match(dialog.querySelector('.decision-background')?.textContent ?? '', /<script>/);
  assert.equal((view() as unknown as Record<string, unknown>).__pwned, undefined);
  assert.ok(container);
});

test('FR-DEC-003 AC-2: header, background, item cards and the summary with Decide, in that order', async () => {
  const { container } = await openWindow(fakeClient());
  const viewEl = document.querySelector('.decision-view');
  assert.ok(viewEl);
  const order = [...viewEl.children].map((child) => child.className.split(' ')[0]);
  assert.deepEqual(order.filter((name) => ['decision-header', 'decision-background', 'decision-items', 'decision-summary'].includes(name)),
    ['decision-header', 'decision-background', 'decision-items', 'decision-summary']);
  const header = viewEl.querySelector('.decision-header')!;
  assert.match(header.querySelector('.decision-title')?.textContent ?? '', /Login persistence/);
  assert.match(header.textContent ?? '', /api-server/);
  assert.equal(header.querySelector('time')?.getAttribute('dateTime'), '2026-12-02T03:00:00.000Z');
  has(header.querySelector('.decision-status')?.textContent ?? '', 'decision.status.pending');
  has(header.querySelector('.decision-agent-mark')?.textContent ?? '', 'decision.header.agentMark');
  assert.match(viewEl.querySelector('.decision-background')?.textContent ?? '', /logs the user out/);
  assert.equal(viewEl.querySelectorAll('.decision-items [data-decision-item]').length, 4);
  assert.equal(decide(viewEl)?.textContent, msg('decision.summary.decide'));
  assert.ok(container);
});

test('FR-DEC-003 AC-3: a card with a title and a question shows the title as its heading and the question sentence under it; with an empty title the question is the heading', async () => {
  const where = 'Where should the login token be kept?';
  const devices = 'Which devices should stay signed in?';
  const asked = { ...request, items: [
    { ...request.items[0], title: 'Token store', question: where },
    { ...request.items[1], title: '', question: devices },
    request.items[2],
    request.items[3],
  ] };
  const { container } = await openWindow(fakeClient(record({ request: asked })));
  const first = card(document, 1)!;
  const heading = first.querySelector('.decision-item-question');
  assert.equal(heading?.textContent, 'Token store');
  assert.equal(first.querySelector('.decision-item-qtext')?.textContent, where, 'the question sentence is shown under the heading');
  assert.equal(first.getAttribute('aria-labelledby'), heading?.id, 'the card is still named by its heading');
  const second = card(document, 2)!;
  assert.equal(second.querySelector('.decision-item-question')?.textContent, devices, 'an empty title gives way to the question');
  assert.equal(second.querySelectorAll('.decision-item-qtext').length, 0, 'the question is not shown twice');
  assert.equal(card(document, 3)!.querySelectorAll('.decision-item-qtext').length, 0, 'an item with only a title shows no question sentence');
  assert.ok(container);
});

test('FR-DEC-003 AC-3: a card shows the question, the detail expanded by default and foldable, the options in order with description, pros, cons and the reasoned recommendation, and a note field', async () => {
  const { container } = await openWindow(fakeClient());
  const first = card(document, 1)!;
  assert.equal(first.querySelector('.decision-item-question')?.textContent, 'Where should the token be kept?');
  const detail = first.querySelector('details.decision-item-detail') as HTMLDetailsElement | null;
  assert.ok(detail, 'foldable detail');
  assert.equal(detail.open, true, 'expanded at first (#414)');
  assert.equal(detail.querySelector('summary')?.textContent, msg('decision.item.detail'), 'the summary line folds it');
  await act(async () => { (detail.querySelector('summary') as HTMLElement).click(); });
  assert.equal(detail.open, false, 'a click on the summary folds it');
  await act(async () => { (option(document, 1, 'b') as HTMLElement).click(); });
  assert.equal((card(document, 1)!.querySelector('details.decision-item-detail') as HTMLDetailsElement).open, false, 'a re-render after choosing keeps it folded');
  assert.match(detail.textContent ?? '', /Cookies are sent on every request\./);
  assert.deepEqual([...first.querySelectorAll('[data-option-key]')].map((row) => row.getAttribute('data-option-key')), ['a', 'b', 'c', 'other', 'later']);
  const a = option(document, 1, 'a')!;
  assert.equal(a.querySelector('.decision-option-label')?.textContent, 'httpOnly cookie');
  assert.equal(a.querySelector('.decision-option-description')?.textContent, 'The server sets it.');
  assert.equal(a.querySelector('.decision-option-pros')?.textContent, '+ Safe from XSS');
  assert.equal(a.querySelector('.decision-option-cons')?.textContent, '− Needs CSRF care');
  const recommended = a.querySelector('.decision-option-recommended');
  has(recommended?.textContent ?? '', 'decision.option.recommended');
  assert.match(recommended?.textContent ?? '', /Least code/);
  assert.equal(option(document, 1, 'b')?.querySelector('.decision-option-recommended'), null);
  for (const itemNo of [1, 2, 3, 4]) {
    const note = card(document, itemNo)?.querySelector('textarea.decision-item-note') as HTMLTextAreaElement | null;
    assert.ok(note, 'item ' + itemNo + ' has a note field');
    assert.equal(note.placeholder, msg('decision.item.notePlaceholder'));
  }
  assert.ok(container);
});

test('FR-DEC-003 AC-4: radio rows, checkboxes within max, a text field with placeholder and maxLength, the whole row the click target', async () => {
  const client = fakeClient();
  const { container } = await openWindow(client);
  assert.equal(inputOf(option(document, 1, 'a'))?.type, 'radio');
  assert.equal(inputOf(option(document, 2, 'p'))?.type, 'checkbox');
  const text = card(document, 3)?.querySelector('textarea.decision-item-text') as HTMLTextAreaElement | null;
  assert.ok(text);
  assert.equal(text.placeholder, 'Notice text');
  // FR-DEC-003 AC-16: maxLength is held by script in Unicode code points, not by the native attribute, which counts UTF-16 units.
  assert.equal(text.hasAttribute('maxlength'), false, 'no native maxlength');
  await type(text, ASTRAL.repeat(40));
  assert.equal(text.value === ASTRAL.repeat(40), true, '40 astral characters fit maxLength 40');
  await type(text, ASTRAL.repeat(41));
  assert.equal([...text.value].length, 40, 'a 41st character is cut');
  await type(text, '');

  await click(option(document, 1, 'b')?.querySelector('.decision-option-description'));
  assert.equal(inputOf(option(document, 1, 'b'))?.checked, true, 'a click on the description chose the row');
  await click(option(document, 1, 'a')?.querySelector('.decision-option-pros'));
  assert.equal(inputOf(option(document, 1, 'a'))?.checked, true);
  assert.equal(inputOf(option(document, 1, 'b'))?.checked, false, 'one choice on a single item');

  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  await click(option(document, 2, 't')?.querySelector('.decision-option-label'));
  assert.equal(inputOf(option(document, 2, 'd'))?.disabled, true, 'max 2 reached');
  await click(option(document, 2, 'd')?.querySelector('.decision-option-label'));
  assert.deepEqual(checkedKeys(card(document, 2)!), ['p', 't']);
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  assert.equal(inputOf(option(document, 2, 'd'))?.disabled, false, 'below max again');
  assert.ok(container);
});

test('FR-DEC-003 AC-4 AC-5: on a multiple item at max the remaining options are disabled but Write my own is not, and choosing it leaves the option limit as it was', async () => {
  const client = fakeClient();
  await openWindow(client);
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  await click(option(document, 2, 'other')?.querySelector('.decision-option-label'));
  assert.equal(inputOf(option(document, 2, 't'))?.disabled, false, 'Write my own takes no option place');
  await click(option(document, 2, 't')?.querySelector('.decision-option-label'));
  assert.deepEqual(checkedKeys(card(document, 2)!), ['p', 't', 'other']);
  assert.equal(inputOf(option(document, 2, 'd'))?.disabled, true, 'max 2 options reached');
  await click(option(document, 2, 'other')?.querySelector('.decision-option-label'));
  assert.deepEqual(checkedKeys(card(document, 2)!), ['p', 't']);
  assert.equal(inputOf(option(document, 2, 'other'))?.disabled, false, 'Write my own can be chosen at max');
  await click(option(document, 2, 'other')?.querySelector('.decision-option-label'));
  assert.deepEqual(checkedKeys(card(document, 2)!), ['p', 't', 'other']);
});

test('FR-DEC-003 AC-5: Write my own is added to single and multiple items unless allowOther is false', async () => {
  const client = fakeClient();
  const { container } = await openWindow(client);
  for (const itemNo of [1, 2]) {
    const other = option(document, itemNo, 'other');
    has(other?.textContent ?? '', 'decision.option.writeOwn');
  }
  assert.equal(option(document, 3, 'other'), null, 'a text item');
  assert.equal(option(document, 4, 'other'), null, 'allowOther:false');
  await click(option(document, 1, 'other')?.querySelector('.decision-option-label'));
  const field = option(document, 1, 'other')?.querySelector('input.decision-option-other-text') as HTMLInputElement | null;
  assert.ok(field, 'choosing Write my own opens its field');
  await type(field, 'Session cookie');
  assert.deepEqual(client.drafts.at(-1)?.answers, [{ itemNo: 1, itemKey: 'storage', selectedOptionKeys: [], otherText: 'Session cookie', text: null, note: null, via: 'user' }]);
  assert.ok(container);
});

test('FR-DEC-003 AC-6: Decide later sits below a divider on every item, apart from an agent decline option that looks like the others', async () => {
  const { container } = await openWindow(fakeClient());
  for (const itemNo of [1, 2, 3, 4]) {
    const later = option(document, itemNo, 'later');
    has(later?.textContent, 'decision.option.decideLater');
    assert.ok(later?.classList.contains('decision-later'));
    const divider = later?.previousElementSibling;
    assert.ok(divider?.matches('hr.decision-divider'), 'a divider right above Decide later on item ' + itemNo);
  }
  const decline = option(document, 1, 'c')!;
  const plain = option(document, 1, 'b')!;
  assert.equal(decline.className, plain.className, 'a decline option looks like any other option');
  assert.equal(decline.closest('.decision-later'), null);
  assert.ok(container);
});

test('FR-DEC-003 AC-7: a request with no saved draft opens with nothing chosen and nothing written', async () => {
  const { container } = await openWindow(fakeClient());
  assert.deepEqual(checkedKeys(document), []);
  assert.equal(inputOf(option(document, 1, 'a'))?.checked, false, 'the recommended option is not preselected');
  for (const field of document.querySelectorAll('.decision-view textarea')) assert.equal((field as HTMLTextAreaElement).value, '');
  assert.ok(container);
});

test('FR-DEC-003 AC-8: Decide with an empty item stays enabled, moves to the first empty item and hints there, with no confirmation', async () => {
  const client = fakeClient();
  const { container } = await openWindow(client);
  await click(option(document, 1, 'a')?.querySelector('.decision-option-label'));
  const button = decide(document)!;
  assert.equal(button.disabled, false);
  await click(button);
  assert.equal(client.submits.length, 0, 'nothing is submitted');
  assert.equal(document.querySelector('[role="alertdialog"]'), null, 'no confirmation dialog');
  assert.deepEqual(confirms, [], 'no confirm()');
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1, 'no second window');
  assert.equal(document.querySelector('.window-dialog-layer-modal'), null, 'no modal layer');
  assert.equal(scrolled.at(-1), card(document, 2), 'scrolled to the first empty item');
  const second = card(document, 2)!;
  assert.equal(document.activeElement, second, 'moved to the first empty item');
  assert.equal(second.querySelector('.decision-item-hint')?.textContent, msg('decision.item.emptyHint'));
  assert.equal(card(document, 1)?.querySelector('.decision-item-hint'), null);
  assert.equal(decide(document)?.disabled, false, 'still enabled');
  assert.ok(container);
});

test('FR-DEC-003 AC-4 AC-8: Decide with a multiple item below its min moves there and names the min', async () => {
  const twoAtLeast = structuredClone(request);
  twoAtLeast.items[1].min = 2;
  const client = fakeClient(record({ request: twoAtLeast }));
  await openWindow(client);
  await click(option(document, 1, 'a')?.querySelector('.decision-option-label'));
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  await type(card(document, 3)?.querySelector('textarea.decision-item-text'), 'Bye');
  await click(option(document, 4, 'x')?.querySelector('.decision-option-label'));
  await click(decide(document));
  assert.equal(client.submits.length, 0);
  assert.equal(document.activeElement, card(document, 2));
  assert.equal(card(document, 2)?.querySelector('.decision-item-hint')?.textContent, msg('decision.item.minHint').replace('{min}', '2'));
  await click(option(document, 2, 't')?.querySelector('.decision-option-label'));
  await click(decide(document));
  assert.equal(client.submits.length, 1);
});

test('FR-DEC-003 AC-9: each change is saved as the server draft, and a reopened window shows the saved choices', async () => {
  const client = fakeClient();
  const first = await openWindow(client);
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  await type(card(document, 1)?.querySelector('textarea.decision-item-note'), 'keep it short');
  await type(card(document, 3)?.querySelector('textarea.decision-item-text'), 'Signed out');
  assert.equal(client.drafts.length, 3);
  assert.deepEqual(client.drafts.map((d) => [d.id, d.uiLang]), [['DR-0042', 'en'], ['DR-0042', 'en'], ['DR-0042', 'en']]);
  assert.deepEqual(client.drafts[0].answers, [{ itemNo: 1, itemKey: 'storage', selectedOptionKeys: ['b'], otherText: null, text: null, note: null, via: 'user' }]);
  assert.deepEqual(client.drafts[1].answers, [{ itemNo: 1, itemKey: 'storage', selectedOptionKeys: ['b'], otherText: null, text: null, note: 'keep it short', via: 'user' }]);
  assert.deepEqual(client.drafts[2].answers, [{ itemNo: 3, itemKey: 'message', selectedOptionKeys: [], otherText: null, text: 'Signed out', note: null, via: 'user' }]);
  await first.cleanup();

  client.current = record({ draft: [
    answerRow(1, { itemKey: 'storage', selectedOptionKeys: ['b'], note: 'keep it short' }),
    answerRow(2, { itemKey: 'devices', selectedOptionKeys: ['t'], otherText: 'Watch' }),
    answerRow(3, { itemKey: 'message', text: 'Signed out' }),
    answerRow(4, { itemKey: 'strict', via: 'deferred' }),
  ] });
  await openWindow(client);
  assert.deepEqual(checkedKeys(document), ['b', 't', 'other', 'later']);
  assert.equal((card(document, 1)?.querySelector('textarea.decision-item-note') as HTMLTextAreaElement).value, 'keep it short');
  assert.equal((option(document, 2, 'other')?.querySelector('input.decision-option-other-text') as HTMLInputElement).value, 'Watch');
  assert.equal((card(document, 3)?.querySelector('textarea.decision-item-text') as HTMLTextAreaElement).value, 'Signed out');
});

test('FR-DEC-003 AC-10 AC-12: decisions:changed updates useDecisions and rereads the open request by REST, keeping the selections on screen', async () => {
  const client = fakeClient();
  client.rows = [{ id: 'DR-0042', title: 'Login persistence', status: 'pending' } as DecisionListRow];
  let seen: ReturnType<typeof useDecisions> | null = null;
  const keep = (value: ReturnType<typeof useDecisions>) => { seen = value; };
  function Harness({ onRender }: { onRender: (value: ReturnType<typeof useDecisions>) => void }) {
    onRender(useDecisions(client));
    return h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: () => undefined });
  }
  await render(h(Harness, { onRender: keep }));
  assert.equal(client.lists, 1, 'the list is read when the socket is connected');
  assert.deepEqual(seen!.rows.map((row) => row.id), ['DR-0042']);
  assert.equal(seen!.pending, 1);
  const getsBefore = client.gets;

  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  await type(card(document, 3)?.querySelector('textarea.decision-item-text'), 'typing');
  const revised = structuredClone(request);
  revised.background = 'Refreshing the page logs the user out on every browser (#212).';
  (revised.items[0].options as Array<{ description?: string }>)[1].description = 'The client keeps it in the browser.';
  client.current = record({
    request: revised,
    draft: [answerRow(1, { selectedOptionKeys: ['a'] })],
  });
  client.rows = [];
  await act(async () => { emit('decisions:changed', { id: 'DR-0042', pending: 3 }); });
  await settle();
  assert.equal(client.gets, getsBefore + 1, 'the open request is reread');
  assert.equal(client.lists, 2, 'the list is reread');
  assert.equal(seen!.pending, 3, 'the broadcast count');
  assert.deepEqual(seen!.rows, []);
  assert.equal(inputOf(option(document, 1, 'b'))?.checked, true, 'the selection on screen is kept');
  assert.equal(inputOf(option(document, 1, 'a'))?.checked, false);
  assert.equal((card(document, 3)?.querySelector('textarea.decision-item-text') as HTMLTextAreaElement).value, 'typing');
  assert.equal(document.querySelector('.decision-background')?.textContent?.includes('on every browser'), true, 'refreshed explanation');
  assert.equal(option(document, 1, 'b')?.querySelector('.decision-option-description')?.textContent, 'The client keeps it in the browser.');

  client.current = record({ status: 'cancelled' });
  await act(async () => { emit('decisions:changed', { id: 'DR-0042', pending: 2 }); });
  await settle();
  has(document.querySelector('.decision-status')?.textContent ?? '', 'decision.status.cancelled');
  assert.equal(inputOf(option(document, 1, 'b'))?.checked, true, 'selections still kept');

  const otherGets = client.gets;
  await act(async () => { emit('decisions:changed', { id: 'DR-0099', pending: 2 }); });
  await settle();
  assert.equal(client.gets, otherGets, 'another request does not reread this one');
});

test('FR-DEC-003 AC-10 AC-12: when the socket connects again the open request is reread by REST, keeping the selections and text on screen', async () => {
  const client = fakeClient();
  function Harness() {
    useDecisions(client);
    return h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: () => undefined });
  }
  const { root } = await render(h(Harness));
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  await type(card(document, 3)?.querySelector('textarea.decision-item-text'), 'typing');
  const revised = structuredClone(request);
  revised.background = 'Refreshing the page logs the user out on every browser (#212).';
  client.current = record({ request: revised, draft: [answerRow(1, { selectedOptionKeys: ['a'] })] });
  const getsBefore = client.gets;
  const listsBefore = client.lists;
  socketStatus = 'disconnected';
  await act(async () => { root.render(h(Harness)); });
  await settle();
  assert.equal(client.gets, getsBefore, 'nothing is read while the socket is down');
  socketStatus = 'connected';
  await act(async () => { root.render(h(Harness)); });
  await settle();
  assert.equal(client.lists, listsBefore + 1, 'the list is read on reconnect');
  assert.equal(client.gets, getsBefore + 1, 'the open request is reread on reconnect');
  assert.equal(document.querySelector('.decision-background')?.textContent?.includes('on every browser'), true, 'the server state is replaced');
  assert.equal(inputOf(option(document, 1, 'b'))?.checked, true, 'the selection on screen is kept');
  assert.equal(inputOf(option(document, 1, 'a'))?.checked, false);
  assert.equal((card(document, 3)?.querySelector('textarea.decision-item-text') as HTMLTextAreaElement).value, 'typing', 'the text on screen is kept');
});

/** A server that keeps drafts, as the real one does, each save later than the one before. */
function keepingDrafts(client: FakeClient): (answers: Array<Partial<Answer> & { itemNo: number }>) => void {
  let second = 0;
  const store = (answers: Array<Partial<Answer> & { itemNo: number }>) => {
    const updatedAt = new Date(Date.parse('2026-12-02T03:02:00.000Z') + 1000 * (second += 1)).toISOString();
    const rows = answers.map((answer) => answerRow(answer.itemNo, { ...answer, updatedAt }));
    client.current = { ...client.current, draft: [...client.current.draft.filter((row) => !rows.some((next) => next.itemNo === row.itemNo)), ...rows] };
  };
  const { saveDraft } = client;
  client.saveDraft = (id, input) => { store(input.answers); return saveDraft(id, input); };
  return store;
}

test('FR-DEC-003 AC-10: an answer saved later on another device shows in the open window and is what Decide sends', async () => {
  const client = fakeClient();
  const elsewhere = keepingDrafts(client);
  await openWindow(client);
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  await type(card(document, 3)?.querySelector('textarea.decision-item-text'), 'typed here');
  await settle();
  elsewhere([{ itemNo: 1, selectedOptionKeys: ['a'] }, { itemNo: 2, selectedOptionKeys: ['p'], otherText: 'Watch' }, { itemNo: 4, selectedOptionKeys: ['x'] }]);
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.deepEqual(checkedKeys(document), ['a', 'p', 'other', 'x']);
  assert.equal((card(document, 3)?.querySelector('textarea.decision-item-text') as HTMLTextAreaElement).value, 'typed here');
  await click(decide(document));
  assert.deepEqual(client.submits.at(-1)?.answers.map((answer) => [answer.selectedOptionKeys, answer.otherText, answer.text]),
    [[['a'], null, null], [['p'], 'Watch', null], [[], null, 'typed here'], [['x'], null, null]]);
});

test('FR-DEC-003 AC-10: what is typed here and not saved yet is not replaced by an answer from another device', async () => {
  const client = fakeClient();
  const elsewhere = keepingDrafts(client);
  await openWindow(client);
  const field = () => card(document, 3)?.querySelector('textarea.decision-item-text') as HTMLTextAreaElement;
  await type(field(), 'one');
  await settle();
  const gate = hold();
  client.holds.draft = gate.promise;
  await type(field(), 'one two');
  await type(field(), 'one two three');
  elsewhere([{ itemNo: 3, text: 'from the phone' }]);
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(field().value, 'one two three');
  gate.release();
  await settle();
  assert.equal(field().value, 'one two three');
  assert.equal(client.current.draft.find((row) => row.itemNo === 3)?.text, 'one two three', 'the last words win on the server too');
});

test('FR-DEC-003 AC-5 AC-10 AC-11: a reread of Write my own decided on another screen leaves the focus where the user is', async () => {
  const client = fakeClient();
  await openWindow(client);
  const note = card(document, 3)?.querySelector('textarea.decision-item-note') as HTMLTextAreaElement | null;
  assert.ok(note, 'item 3 has a note field');
  await act(async () => { note.focus(); });
  assert.ok(document.activeElement === note, 'the note of item 3 has the focus before the reread');
  client.current = record({ status: 'decided', revision: 1, decidedAt: '2026-12-02T03:05:00.000Z', answers: [answerRow(1, { revision: 1, otherText: 'Elsewhere text' })] });
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'));
  assert.equal((option(document, 1, 'other')?.querySelector('input.decision-option-other-text') as HTMLInputElement | null)?.value, 'Elsewhere text', 'the decided own text is shown');
  assert.ok(document.activeElement === note, 'the focus stays on the note of item 3, not the read-only own text field');
});

test('FR-DEC-003 AC-9 AC-10: when the socket connects again a draft save that failed is sent once more and its error goes', async () => {
  const client = fakeClient();
  function Harness() {
    useDecisions(client);
    return h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: () => undefined });
  }
  const { root } = await render(h(Harness));
  socketStatus = 'disconnected';
  await act(async () => { root.render(h(Harness)); });
  await settle();
  client.draftAnswer = async () => { throw new Error('Failed to fetch'); };
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  assert.equal(client.drafts.length, 1);
  assert.equal(document.querySelector('.decision-error')?.textContent, 'Failed to fetch');
  client.draftAnswer = null;
  socketStatus = 'connected';
  await act(async () => { root.render(h(Harness)); });
  await settle();
  assert.deepEqual(draftSelections(client), [['1:b'], ['1:b']], 'the failed answer is sent once more on reconnect');
  assert.ok(document.querySelector('.decision-error') === null, 'the error goes once the answer is saved');
  await settle(10);
  assert.equal(client.drafts.length, 2, 'no further sends without a new signal');
});

test('FR-DEC-003 AC-11: a request decided on another screen turns this one read-only and says so', async () => {
  const client = fakeClient();
  await openWindow(client);
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  client.current = record({ status: 'decided', revision: 1, answers: [answerRow(1, { revision: 1, selectedOptionKeys: ['a'] })] });
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'));
  assert.equal(decide(document), null, 'no Decide on a decided request');
  const fields = [...document.querySelectorAll('.decision-view input, .decision-view textarea')] as HTMLInputElement[];
  assert.ok(fields.length > 0);
  assert.equal(fields.every((field) => field.disabled || field.readOnly), true, 'read-only');
  assert.equal(inputOf(option(document, 1, 'a'))?.checked, true, 'the decided answers are shown');
});

test('FR-DEC-003 AC-11: losing a submit to another screen also shows the decided-elsewhere state', async () => {
  const client = fakeClient();
  client.submitAnswer = async () => ({ ok: false, code: 'DECISION_STATE_CONFLICT', message: 'changed', decision: record({ status: 'decided', revision: 1 }) });
  await openWindow(client);
  await click(option(document, 1, 'a')?.querySelector('.decision-option-label'));
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  await type(card(document, 3)?.querySelector('textarea.decision-item-text'), 'Bye');
  await click(option(document, 4, 'later')?.querySelector('.decision-option-label'));
  await click(decide(document));
  assert.equal(client.submits.length, 1);
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'));
  assert.equal(decide(document), null);
});

test('FR-DEC-003 AC-11: a request this screen decided is read-only without the decided-elsewhere notice', async () => {
  const client = fakeClient();
  await openWindow(client);
  await click(option(document, 1, 'a')?.querySelector('.decision-option-label'));
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  await type(card(document, 3)?.querySelector('textarea.decision-item-text'), 'Bye');
  await click(option(document, 4, 'later')?.querySelector('.decision-option-label'));
  await click(decide(document));
  assert.equal(document.querySelector('.decision-elsewhere'), null);
  has(document.querySelector('.decision-status')?.textContent ?? '', 'decision.status.decided');
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(document.querySelector('.decision-elsewhere'), null, 'a later reread of its own decision is not elsewhere');
});

test('FR-DEC-003 AC-13: window strings come from the catalogs with the same keys, agent text untranslated', async () => {
  const keys = Object.keys(en).filter((key) => key.startsWith('decision.'));
  assert.ok(keys.length >= 10, 'the window keys are in the en catalog');
  assert.deepEqual(keys.filter((key) => !(key in ko)), [], 'every window key is in the ko catalog');
  assert.deepEqual(Object.keys(ko).filter((key) => key.startsWith('decision.') && !(key in en)), [], 'and no ko-only key');
  installCatalog('ko', ko);
  await openWindow(fakeClient());
  assert.equal(decide(document)?.textContent, msg('decision.summary.decide', ko));
  has(document.querySelector('.decision-agent-mark')?.textContent ?? '', 'decision.header.agentMark', ko);
  has(option(document, 1, 'later')?.textContent ?? '', 'decision.option.decideLater', ko);
  assert.equal(document.querySelector('.decision-title')?.textContent, 'Login persistence', 'agent text as written');
  assert.equal(option(document, 1, 'a')?.querySelector('.decision-option-label')?.textContent, 'httpOnly cookie');
});

test('FR-DEC-003 AC-13: under ko no English window string is left on the screen in any state', async () => {
  installCatalog('ko', ko);
  const client = fakeClient();
  await openWindow(client);
  await click(option(document, 1, 'other')?.querySelector('.decision-option-label'));
  await click(decide(document));
  assert.ok(card(document, 1)?.querySelector('.decision-item-hint'), 'the hint is shown');
  const agentText = JSON.stringify(request);
  const english = Object.entries(en)
    .filter(([key, value]) => key.startsWith('decision.') && value !== ko[key] && !agentText.includes(value) && !value.includes('{'));
  assert.ok(english.length >= 10);
  const shown = () => {
    const viewEl = document.querySelector('.window-dialog-surface.decision-window')!;
    const attrs = [...viewEl.querySelectorAll('*')].flatMap((el) => ['placeholder', 'aria-label', 'title'].map((name) => el.getAttribute(name) ?? ''));
    return [viewEl.textContent ?? '', ...attrs].join('\n');
  };
  assert.deepEqual(english.filter(([, value]) => shown().includes(value)).map(([key]) => key), []);
  client.current = record({ status: 'decided', revision: 1 });
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  has(document.querySelector('.decision-elsewhere')?.textContent, 'decision.readOnly.decidedElsewhere', ko);
  assert.deepEqual(english.filter(([, value]) => shown().includes(value)).map(([key]) => key), []);
});

test('FR-DEC-003 AC-14: the window, the full page and the mobile view are one DecisionWindow tree with surface modes', async () => {
  const shape = (root: Element) => [...root.querySelectorAll('[data-decision-item], [data-option-key], .decision-header, .decision-summary')]
    .map((element) => element.getAttribute('data-decision-item') ?? element.getAttribute('data-option-key') ?? element.className.split(' ')[0]);
  const shapes = new Map<string, string[]>();
  for (const surface of ['window', 'page', 'mobile'] as const) {
    const { cleanup } = await openWindow(fakeClient(), surface);
    const viewEl = document.querySelector('.decision-view');
    assert.ok(viewEl, surface + ' renders the decision view');
    const host = viewEl.closest('[data-decision-surface]');
    assert.equal(host?.getAttribute('data-decision-surface'), surface);
    assert.equal(Boolean(viewEl.closest('.window-dialog-surface')), surface === 'window', 'only the window surface is a WindowDialog');
    shapes.set(surface, shape(viewEl));
    await cleanup();
  }
  assert.deepEqual(shapes.get('page'), shapes.get('window'));
  assert.deepEqual(shapes.get('mobile'), shapes.get('window'));
});

test('FR-DEC-003 AC-15: a mixed request answered with notes is submitted with selections, own text and notes exactly as entered', async () => {
  const client = fakeClient();
  await openWindow(client);
  await click(option(document, 1, 'a')?.querySelector('.decision-option-label'));
  await type(card(document, 1)?.querySelector('textarea.decision-item-note'), 'Use SameSite=Strict');
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  await click(option(document, 2, 'other')?.querySelector('.decision-option-label'));
  await type(option(document, 2, 'other')?.querySelector('input.decision-option-other-text'), ' Watch ');
  await type(card(document, 3)?.querySelector('textarea.decision-item-text'), 'Bye now\nsee you');
  await type(card(document, 3)?.querySelector('textarea.decision-item-note'), 'tone: friendly');
  await click(option(document, 4, 'later')?.querySelector('.decision-option-label'));
  await click(decide(document));
  assert.equal(client.submits.length, 1);
  assert.equal(client.submits[0].id, 'DR-0042');
  assert.equal(client.submits[0].uiLang, 'en');
  assert.deepEqual(client.submits[0].answers, [
    { itemNo: 1, itemKey: 'storage', selectedOptionKeys: ['a'], otherText: null, text: null, note: 'Use SameSite=Strict', via: 'user' },
    { itemNo: 2, itemKey: 'devices', selectedOptionKeys: ['p'], otherText: ' Watch ', text: null, note: null, via: 'user' },
    { itemNo: 3, itemKey: 'message', selectedOptionKeys: [], otherText: null, text: 'Bye now\nsee you', note: 'tone: friendly', via: 'user' },
    { itemNo: 4, itemKey: 'strict', selectedOptionKeys: [], otherText: null, text: null, note: null, via: 'deferred' },
  ]);
  has(document.querySelector('.decision-status')?.textContent ?? '', 'decision.status.decided');
});

test('FR-DEC-003 AC-9 AC-15: the HTTP client reads, drafts through PUT /api/decisions/:id/draft and submits through POST /submit', async () => {
  const { decisionApi } = await import('../../src/services/api.ts');
  const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
  const replies: Response[] = [];
  const originalFetch = globalThis.fetch;
  view().localStorage.setItem('cws_auth_token', 'jwt-for-decisions');
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), auth: new Headers(init?.headers).get('Authorization') });
    return replies.shift()!;
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  try {
    const current = record();
    const answers = [{ itemNo: 1, itemKey: 'storage', selectedOptionKeys: ['a'], otherText: null, text: null, note: null, via: 'user' as const }];
    replies.push(json(200, { decision: current }), json(200, { decision: current, previewText: 'x' }), json(409, { error: { code: 'DECISION_STATE_CONFLICT', message: 'm' }, decision: record({ status: 'decided' }) }), json(200, { decisions: [{ id: 'DR-0042' }] }), json(503, { error: { code: 'DECISION_STORE_UNAVAILABLE' } }));
    assert.deepEqual(await decisionApi.get('DR-0042'), { ok: true, decision: current });
    assert.deepEqual(await decisionApi.saveDraft('DR-0042', { answers, uiLang: 'en' }), { ok: true, decision: current });
    const lost = await decisionApi.submit('DR-0042', { answers, uiLang: 'en' });
    assert.equal(lost.ok, false);
    assert.equal(!lost.ok && lost.code, 'DECISION_STATE_CONFLICT');
    assert.equal(!lost.ok && lost.decision?.status, 'decided');
    assert.deepEqual(await decisionApi.list(), [{ id: 'DR-0042' }]);
    assert.equal(await decisionApi.list(), null, 'a server without the store has no list');
    assert.deepEqual(calls.map((call) => [call.method, call.url]), [
      ['GET', '/api/decisions/DR-0042'],
      ['PUT', '/api/decisions/DR-0042/draft'],
      ['POST', '/api/decisions/DR-0042/submit'],
      ['GET', '/api/decisions'],
      ['GET', '/api/decisions'],
    ]);
    assert.deepEqual(calls[1].body, { answers, uiLang: 'en' });
    assert.deepEqual(calls[2].body, { answers, uiLang: 'en' });
    assert.equal(calls.every((call) => call.auth === 'Bearer jwt-for-decisions'), true);
  } finally {
    globalThis.fetch = originalFetch;
    view().localStorage.removeItem('cws_auth_token');
  }
});

test('FR-DEC-003 AC-1: the store opens a request once and closes it', () => {
  store.openDecision('DR-0042');
  store.openDecision('DR-0042');
  store.openDecision('DR-0043');
  assert.deepEqual(store.openDecisionIds(), ['DR-0042', 'DR-0043']);
  store.closeDecision('DR-0042');
  assert.deepEqual(store.openDecisionIds(), ['DR-0043']);
});

// ---- answers that cross each other ---------------------------------------------------------

async function answerEveryItem() {
  await click(option(document, 1, 'a')?.querySelector('.decision-option-label'));
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  await type(card(document, 3)?.querySelector('textarea.decision-item-text'), 'Bye');
  await click(option(document, 4, 'later')?.querySelector('.decision-option-label'));
}

const decidedWith = (keyOfItem1: string) => record({
  status: 'decided', revision: 1, decidedAt: '2026-12-02T03:07:00.000Z',
  answers: [answerRow(1, { revision: 1, itemKey: 'storage', selectedOptionKeys: [keyOfItem1] })],
});

test('FR-DEC-003 AC-11 AC-15: while Decide is being sent the choices are locked, and the decided screen shows what the server stored', async () => {
  const client = fakeClient();
  const gate = hold();
  client.holds.submit = gate.promise;
  await openWindow(client);
  await answerEveryItem();
  client.submitAnswer = async () => ({ ok: true, decision: decidedWith('a') });
  const drafts = client.drafts.length;
  await click(decide(document));
  assert.equal(client.submits.length, 1);
  assert.equal(inputOf(option(document, 1, 'b'))?.disabled, true, 'an option cannot be chosen while Decide is sent');
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  assert.equal(client.drafts.length, drafts, 'no draft is saved after Decide');
  gate.release();
  await settle();
  has(document.querySelector('.decision-status')?.textContent ?? '', 'decision.status.decided');
  assert.deepEqual(checkedKeys(card(document, 1)!), ['a'], 'the decided answer is the one shown');
});

test('FR-DEC-003 AC-10 AC-11: a draft answer that arrives late does not undo a decision read after it', async () => {
  const client = fakeClient();
  await openWindow(client);
  const draftGate = hold();
  client.holds.draft = draftGate.promise;
  await type(card(document, 1)?.querySelector('textarea.decision-item-note'), 'n');
  client.current = decidedWith('a');
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'));
  draftGate.release();
  await settle();
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'), 'still decided elsewhere');
  assert.equal(decide(document), null, 'still read-only');
  has(document.querySelector('.decision-status')?.textContent ?? '', 'decision.status.decided');
});

test('FR-DEC-003 AC-10 AC-11: a reread sent before a draft answer arrives is still shown', async () => {
  const client = fakeClient();
  await openWindow(client);
  const draftGate = hold();
  client.holds.draft = draftGate.promise;
  await type(card(document, 1)?.querySelector('textarea.decision-item-note'), 'n');
  client.current = decidedWith('a');
  const getGate = hold();
  client.holds.get = getGate.promise;
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  draftGate.release();
  await settle();
  getGate.release();
  await settle();
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'));
  assert.equal(decide(document), null);
});

test('FR-DEC-003 AC-11: after Cancel and edit, a decision made on another screen is shown as decided elsewhere', async () => {
  const client = fakeClient();
  await openWindow(client);
  await answerEveryItem();
  await click(decide(document));
  assert.equal(document.querySelector('.decision-elsewhere'), null, 'decided here');
  client.current = record({ status: 'pending', revision: 0, draft: [answerRow(1, { itemKey: 'storage', selectedOptionKeys: ['a'] })] });
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.ok(decide(document), 'pending again after Cancel and edit');
  client.current = decidedWith('b');
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'));
  assert.deepEqual(checkedKeys(card(document, 1)!), ['b'], 'the other screen answer is shown');
});

test('FR-DEC-003 AC-9: Write my own chosen but not yet written is saved and comes back on reopen', async () => {
  const client = fakeClient();
  const first = await openWindow(client);
  await click(option(document, 1, 'other')?.querySelector('.decision-option-label'));
  assert.deepEqual(client.drafts.at(-1)?.answers, [{ itemNo: 1, itemKey: 'storage', selectedOptionKeys: [], otherText: '', text: null, note: null, via: 'user' }]);
  await first.cleanup();
  client.current = record({ draft: [answerRow(1, { itemKey: 'storage', otherText: '' })] });
  await openWindow(client);
  assert.equal(inputOf(option(document, 1, 'other'))?.checked, true, 'Write my own is still chosen');
  assert.ok(option(document, 1, 'other')?.querySelector('input.decision-option-other-text'), 'and its field is open');
});

test('FR-DEC-003 AC-11: a draft save refused without the current state does not drop a reread sent before it', async () => {
  const client = fakeClient();
  await openWindow(client);
  const draftGate = hold();
  client.holds.draft = draftGate.promise;
  client.draftAnswer = async () => ({ ok: false, code: 'DECISION_STORE_UNAVAILABLE', message: 'unavailable' });
  await type(card(document, 1)?.querySelector('textarea.decision-item-note'), 'n');
  client.current = decidedWith('a');
  const getGate = hold();
  client.holds.get = getGate.promise;
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  draftGate.release();
  await settle();
  getGate.release();
  await settle();
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'));
  assert.equal(decide(document), null);
});

test('FR-DEC-003 AC-11: a decision of another screen after this screen decided is elsewhere even when the pending reread in between is missed', async () => {
  const client = fakeClient();
  await openWindow(client);
  await answerEveryItem();
  await click(decide(document));
  assert.equal(document.querySelector('.decision-elsewhere'), null, 'decided here');
  client.current = decidedWith('b');
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'));
  assert.deepEqual(checkedKeys(card(document, 1)!), ['b']);
});

test('FR-DEC-003 AC-9: a failed draft save is sent again with the next change, and its error stays until that answer is saved', async () => {
  const client = fakeClient();
  await openWindow(client);
  let failNext = true;
  client.draftAnswer = async () => {
    if (failNext) {
      failNext = false;
      throw new Error('network down');
    }
    return { ok: true, decision: structuredClone(client.current) };
  };
  await click(option(document, 1, 'a')?.querySelector('.decision-option-label'));
  assert.equal(document.querySelector('.decision-error')?.textContent, 'network down');
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  const sent = draftSelections(client);
  assert.deepEqual(sent, [['1:a'], ['1:a', '2:p']], 'the failed answer goes with the next change');
  assert.ok(document.querySelector('.decision-error') === null, 'the error goes once the failed answer is saved');
});

test('FR-DEC-003 AC-9: a draft save refused without the current state is sent again with the next change', async () => {
  const client = fakeClient();
  await openWindow(client);
  let refuseNext = true;
  client.draftAnswer = async () => {
    if (refuseNext) {
      refuseNext = false;
      return { ok: false, code: 'DECISION_STORE_UNAVAILABLE', message: 'unavailable' };
    }
    return { ok: true, decision: structuredClone(client.current) };
  };
  await click(option(document, 1, 'a')?.querySelector('.decision-option-label'));
  assert.equal(document.querySelector('.decision-error')?.textContent, 'unavailable');
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  const sent = draftSelections(client);
  assert.deepEqual(sent, [['1:a'], ['1:a', '2:p']]);
  assert.ok(document.querySelector('.decision-error') === null);
});

test('FR-DEC-003 AC-11: a submit whose reply was lost and is sent again is this screen decision, not one made elsewhere', async () => {
  const client = fakeClient();
  await openWindow(client);
  await answerEveryItem();
  let lose = true;
  client.submitAnswer = async () => {
    if (lose) {
      lose = false;
      const answers = client.submits[0].answers.map((answer) => answerRow(answer.itemNo, { ...answer, revision: 1 }));
      client.current = record({ status: 'decided', revision: 1, decidedAt: '2026-12-02T03:06:00.000Z', answers });
      throw new Error('Failed to fetch');
    }
    return { ok: false, code: 'DECISION_STATE_CONFLICT', message: 'changed', decision: structuredClone(client.current) };
  };
  await click(decide(document));
  assert.equal(document.querySelector('.decision-error')?.textContent, 'Failed to fetch');
  await click(decide(document));
  assert.equal(client.submits.length, 2);
  has(document.querySelector('.decision-status')?.textContent ?? '', 'decision.status.decided');
  assert.ok(document.querySelector('.decision-elsewhere') === null, 'the answers on screen are the ones this screen sent');
  assert.ok(document.querySelector('.decision-error') === null, 'the failure of the lost reply is not shown on the decision that went through');
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.ok(document.querySelector('.decision-elsewhere') === null, 'a reread of it is not elsewhere either');
  assert.ok(document.querySelector('.decision-error') === null, 'nor after a reread');
});

test('FR-DEC-003 AC-11: a reread that shows this screen decision while its submit is on the way leaves no error when that submit reply is lost', async () => {
  const client = fakeClient();
  await openWindow(client);
  await answerEveryItem();
  const gate = hold();
  client.holds.submit = gate.promise;
  client.submitAnswer = async () => { throw new Error('Failed to fetch'); };
  await click(decide(document));
  assert.equal(client.submits.length, 1);
  const answers = client.submits[0].answers.map((answer) => answerRow(answer.itemNo, { ...answer, revision: 1 }));
  client.current = record({ status: 'decided', revision: 1, decidedAt: '2026-12-02T03:06:00.000Z', answers });
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  has(document.querySelector('.decision-status')?.textContent ?? '', 'decision.status.decided');
  gate.release();
  await settle();
  has(document.querySelector('.decision-status')?.textContent ?? '', 'decision.status.decided');
  assert.ok(document.querySelector('.decision-elsewhere') === null, 'the decided answers are the ones this screen sent');
  assert.ok(document.querySelector('.decision-error') === null, 'the lost reply of a decision that went through shows no error: ' + document.querySelector('.decision-error')?.textContent);
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.ok(document.querySelector('.decision-elsewhere') === null && document.querySelector('.decision-error') === null, 'nor after another reread');
});

test('FR-DEC-003 AC-9: typing in a note does not parse the agent markdown of the window again', async () => {
  const opened = gfmAttaches;
  await openWindow(fakeClient());
  assert.ok(gfmAttaches > opened, 'the window parsed its background and detail');
  const note = card(document, 2)?.querySelector('textarea.decision-item-note');
  const before = gfmAttaches;
  for (let length = 1; length <= 10; length += 1) await type(note, 'x'.repeat(length));
  assert.equal(gfmAttaches - before, 0, 'parses for ten keystrokes');
});

test('FR-DEC-003 AC-9: typing in a note does not parse the agent markdown again when the server echoes each draft save', async () => {
  const client = fakeClient();
  await openWindow(client);
  const note = card(document, 2)?.querySelector('textarea.decision-item-note');
  const before = gfmAttaches;
  const readsBefore = client.gets;
  for (let length = 1; length <= 10; length += 1) {
    await type(note, 'x'.repeat(length));
    await act(async () => { store.noteDecisionChanged('DR-0042'); });
    await settle();
  }
  assert.equal(client.gets - readsBefore, 10, 'each draft save is echoed by decisions:changed and read again');
  assert.equal(gfmAttaches - before, 0, 'parses for ten keystrokes with server echo');
});

// ---- FR-DEC-004: reference chips in the window ------------------------------------------------

const referencedRequest = {
  ...request,
  background: 'The session cookie rule is REF-A; see REF-A again.',
  references: [
    { key: 'REF-A', title: 'Cookie rule', body: 'Cookies carry **REF-B**.', source: 'docs/auth.md' },
    { key: 'REF-B', title: 'Second rule', body: 'Nested.', source: null },
  ],
  items: [{ ...request.items[0], detail: 'Weigh REF-B before choosing.' }, ...request.items.slice(1)],
};

test('FR-DEC-004 AC-1: the window reads the references of the request document', () => {
  const doc = model.readDecisionDocument(referencedRequest);
  assert.deepEqual(doc.references.map((reference) => reference.key), ['REF-A', 'REF-B']);
  assert.deepEqual(model.readDecisionDocument({ title: 'x' }).references, []);
});

test('FR-DEC-004 AC-1: keys in the background and an item detail are chips; the question and options stay plain text', async () => {
  const first = referencedRequest.items[0]!;
  const options = first.options ?? [];
  const client = fakeClient(record({ request: structuredClone({
    ...referencedRequest,
    items: [{
      ...first,
      title: 'Does REF-A apply?',
      options: [{ ...options[0], label: 'Follow REF-A', description: 'As REF-B says.' }, ...options.slice(1)],
    }, ...referencedRequest.items.slice(1)],
  }) }));
  await openWindow(client);
  const dialog = document.querySelector('.decision-view');
  assert.ok(dialog);
  const backgroundChips = [...dialog.querySelectorAll('.decision-background .decision-ref-chip')].map((chip) => chip.getAttribute('data-decision-ref'));
  assert.deepEqual(backgroundChips, ['REF-A', 'REF-A']);
  const detailChips = [...(card(dialog, 1)?.querySelectorAll('.decision-item-detail .decision-ref-chip') ?? [])].map((chip) => chip.getAttribute('data-decision-ref'));
  assert.deepEqual(detailChips, ['REF-B']);
  assert.ok(card(dialog, 1)?.querySelector('.decision-item-question .decision-ref-chip') === null, 'the question is plain text');
  assert.equal(card(dialog, 1)?.querySelector('.decision-item-question')?.textContent, 'Does REF-A apply?');
  assert.ok(option(dialog, 1, 'a')?.querySelector('.decision-ref-chip') === null, 'option label and description are plain text');
  assert.match(option(dialog, 1, 'a')?.textContent ?? '', /Follow REF-A/);
});

test('FR-DEC-004 AC-2: a chip in the background expands its reference in place and collapses again', async () => {
  await openWindow(fakeClient(record({ request: structuredClone(referencedRequest) })));
  const [chip, again] = [...document.querySelectorAll('.decision-background .decision-ref-chip')];
  await click(chip);
  assert.equal(document.querySelectorAll('.decision-ref-panel').length, 1, 'only the activated occurrence expands');
  assert.equal(again.getAttribute('aria-expanded'), 'false');
  const panel = document.querySelector('.decision-background .decision-ref-panel');
  assert.ok(panel, 'expanded inside the background');
  assert.ok(panel.previousElementSibling === chip, 'in place, after the chip');
  assert.equal(panel.querySelector('.decision-ref-title')?.textContent, 'Cookie rule');
  assert.equal(panel.querySelector('.decision-ref-body .decision-ref-chip')?.getAttribute('data-decision-ref'), 'REF-B', 'the reference body has chips too');
  assert.ok(panel.querySelector('.decision-ref-source')?.textContent?.includes('docs/auth.md'));
  await click(chip);
  assert.ok(document.querySelector('.decision-background .decision-ref-panel') === null, 'collapsed again');
});

test('FR-DEC-004 AC-2: a reference opened in the window stays open when the request is reread', async () => {
  const client = fakeClient(record({ request: structuredClone(referencedRequest) }));
  await openWindow(client);
  await click(document.querySelector('.decision-background .decision-ref-chip'));
  const gets = client.gets;
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(client.gets, gets + 1, 'the request was reread');
  assert.ok(document.querySelector('.decision-background .decision-ref-panel'), 'the reference the user opened is still open');
});

// ---- FR-DEC-007: summary, delivery banner and target picker ---------------------------------

/** Every item answered, so Decide submits. */
const fullDraft = () => [
  answerRow(1, { selectedOptionKeys: ['a'] }),
  answerRow(2, { selectedOptionKeys: ['p'] }),
  answerRow(3, { text: 'Signed out' }),
  answerRow(4, { selectedOptionKeys: ['x'] }),
];
const decidedRecord = (fields: Partial<DecisionRecord> = {}) => record({
  status: 'decided', revision: 1, decidedAt: '2026-12-02T03:05:00.000Z', deliveryState: 'waiting', deliveryTargetSessionKey: 'k-api',
  draft: fullDraft(), answers: fullDraft().map((answer) => ({ ...answer, revision: 1 })), ...fields,
});
const summary = () => document.querySelector('.decision-summary');
const banner = () => document.querySelector('.decision-delivery-banner');
// FR-DEC-007 AC-16 AC-17: the delivery bar in the bottom row, its action box a native select with Submit and a description line.
const deliveryBar = () => document.querySelector('.decision-delivery-bar');
const actionBox = () => document.querySelector('.decision-delivery-bar select.decision-delivery-select') as HTMLSelectElement | null;
const boxActions = () => [...(actionBox()?.options ?? [])].filter((entry) => entry.value !== '').map((entry) => entry.value);
/** The selected action, '' while nothing is selected, null without a box. */
const boxSelected = () => actionBox()?.value ?? null;
const submitButton = () => document.querySelector('.decision-delivery-bar button.decision-delivery-submit') as HTMLButtonElement | null;
const actionHelp = () => document.querySelector('.decision-delivery-bar .decision-delivery-help');
async function selectAction(value: string) {
  const box = actionBox();
  assert.ok(box, 'no action box');
  const win = box.ownerDocument.defaultView as View;
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value')!.set!.call(box, value);
    box.dispatchEvent(new win.Event('change', { bubbles: true }));
  });
  await settle();
}
const ACTION_KEY = {
  'insert-now': 'decision.delivery.action.insertNow',
  retry: 'decision.delivery.action.retry',
  'choose-session': 'decision.delivery.action.chooseSession',
  'record-only': 'decision.delivery.action.recordOnly',
  'cancel-and-edit': 'decision.delivery.action.cancelAndEdit',
  'copy-text': 'decision.delivery.action.copyText',
} as const;
const HELP_KEY = {
  'insert-now': 'decision.delivery.actionHelp.insertNow',
  retry: 'decision.delivery.actionHelp.retry',
  'choose-session': 'decision.delivery.actionHelp.chooseSession',
  'record-only': 'decision.delivery.actionHelp.recordOnly',
  'cancel-and-edit': 'decision.delivery.actionHelp.cancelAndEdit',
  'copy-text': 'decision.delivery.actionHelp.copyText',
} as const;
const DELIVERY_ACTION_KEY = 'buildergate.decision.deliveryAction';
const HELD_ACTIONS: DecisionDeliveryView['actions'] = ['insert-now', 'copy-text', 'choose-session', 'record-only', 'cancel-and-edit'];
const PASTE_OFF_ACTIONS: DecisionDeliveryView['actions'] = ['copy-text', 'choose-session', 'record-only', 'cancel-and-edit'];
const FAILED_ACTIONS: DecisionDeliveryView['actions'] = ['retry', 'choose-session', 'record-only', 'copy-text'];
const heldView = (fields: Partial<DecisionDeliveryView> = {}) => deliveryOf({
  state: 'waiting', targetSessionKey: 'k-api', reason: 'SESSION_BUSY', reasons: ['SESSION_BUSY'], waitingSince: '2026-12-02T03:05:00.000Z',
  elapsedMs: 5_000, actions: [...HELD_ACTIONS], ...fields,
});
const pasteOffView = (fields: Partial<DecisionDeliveryView> = {}) => heldView({ reason: 'BRACKETED_PASTE_OFF', reasons: ['BRACKETED_PASTE_OFF'], actions: [...PASTE_OFF_ACTIONS], ...fields });
const failedView = (failure: NonNullable<DecisionDeliveryView['failure']>) => deliveryOf({ state: 'failed', targetSessionKey: 'k-api', failure, actions: [...FAILED_ACTIONS] });
const failedRecord = (failure: string) => decidedRecord({ deliveryState: 'failed', deliveryFailureCode: failure });
const picker = () => document.querySelector('.decision-target-picker');
const pickerRows = () => [...(picker()?.querySelectorAll('[data-target-session]') ?? [])].map((row) => row.getAttribute('data-target-session'));
const pickerChecked = () => (picker()?.querySelector('input:checked')?.closest('[data-target-session]')?.getAttribute('data-target-session')) ?? null;
const fill = (key: string, params: Record<string, string | number>) => Object.entries(params).reduce((text, [name, value]) => text.replace('{' + name + '}', String(value)), msg(key));
const session = (sessionKey: string, fields: Partial<DecisionTargetCandidate> = {}): DecisionTargetCandidate => ({
  sessionKey, alias: 'alias-' + sessionKey, cwd: null, agentKind: null, workspaceId: null, ...fields,
});

test('FR-DEC-007 AC-1: the summary shows the chosen answers, the target session and the server preview verbatim, and no Press Enter too switch', async () => {
  const client = fakeClient(record({ draft: [answerRow(1, { selectedOptionKeys: ['a'] }), answerRow(3, { text: 'Signed out' }), answerRow(4, { via: 'deferred' })] }));
  await openWindow(client);
  const answers = summary()?.querySelector('.decision-summary-answers');
  assert.ok(answers, 'the chosen answers are listed');
  assert.match(answers.textContent ?? '', /httpOnly cookie/);
  assert.match(answers.textContent ?? '', /Signed out/);
  has(answers.textContent, 'decision.option.decideLater');
  assert.match(summary()?.querySelector('.decision-summary-target')?.textContent ?? '', /api-server/);
  assert.equal(noEnterSwitch(), true, 'no Press Enter too switch');
  assert.equal(summary()?.querySelector('.decision-preview')?.textContent, SERVER_PREVIEW, 'the preview is the text the server built');
  client.deliveryView = deliveryOf({ text: 'second server preview' });
  await click(option(document, 2, 'p')?.querySelector('.decision-option-label'));
  await settle();
  assert.equal(client.drafts.length, 1, 'the change was saved');
  assert.equal(summary()?.querySelector('.decision-preview')?.textContent, 'second server preview', 'a saved draft brings the new server preview');
});

test('FR-DEC-007 AC-1: without a server preview the summary says so and formats none of its own', async () => {
  const client = fakeClient(record({ draft: [answerRow(1, { selectedOptionKeys: ['a'] })] }));
  client.deliveryView = deliveryOf({ text: null });
  await openWindow(client);
  assert.ok(summary()?.querySelector('.decision-preview') === null);
  has(summary()?.textContent, 'decision.summary.previewUnavailable');
});

test('FR-DEC-007 AC-1: a request whose requester session is gone shows its target as closed in the summary', async () => {
  await openWindow(fakeClient(record({ requesterAlive: false })));
  has(summary()?.querySelector('.decision-summary-target')?.textContent, 'decision.summary.targetGone');
});

const PRESS_ENTER_KEY = 'buildergate.decision.pressEnter';
/** No switch or checkbox in the summary: it has no Press Enter too switch, nor anything to turn Enter off with. */
function noEnterSwitch(): boolean {
  const shown = summary();
  return shown !== null && shown !== undefined && shown.querySelector('.decision-summary-enter, input[type="checkbox"], [role="switch"]') === null;
}

test('FR-DEC-007 AC-2: Decide submits with pressEnter true, asks nothing first and offers no switch to turn Enter off', async () => {
  const client = fakeClient(record({ draft: fullDraft() }));
  await openWindow(client);
  assert.equal(noEnterSwitch(), true, 'no switch');
  await click(decide(document));
  assert.ok(document.querySelector('.decision-enter-warning') === null, 'no warning before inserting');
  assert.equal(client.submits.length, 1, 'submitted at once');
  assert.deepEqual(client.submitEnters, [true], 'always with Enter');
});

test('FR-DEC-007 AC-2: a value left in localStorage buildergate.decision.pressEnter, false or anything else, is ignored', async () => {
  for (const stored of ['false', 'maybe', 'true']) {
    view().localStorage.setItem(PRESS_ENTER_KEY, stored);
    const client = fakeClient(record({ draft: fullDraft() }));
    const shown = await openWindow(client);
    assert.equal(noEnterSwitch(), true, 'no switch with ' + stored);
    await click(decide(document));
    assert.deepEqual(client.submitEnters, [true], 'with Enter whatever was stored: ' + stored);
    assert.equal(view().localStorage.getItem(PRESS_ENTER_KEY), stored, 'the stored value is neither read nor rewritten');
    await shown.cleanup();
  }
});

test('FR-DEC-007 AC-2: the decision window, the address page and the phone all submit with pressEnter true', async () => {
  view().localStorage.setItem(PRESS_ENTER_KEY, 'false');
  for (const surface of ['window', 'page', 'mobile'] as const) {
    const client = fakeClient(record({ draft: fullDraft() }));
    const shown = await openWindow(client, surface);
    if (surface === 'mobile') {
      // The phone view decides from its summary step, after the items.
      for (let step = 0; step < 10 && document.querySelector('button.decision-mobile-next'); step += 1) await click(document.querySelector('button.decision-mobile-next'));
      assert.equal(noEnterSwitch(), true, 'no switch on the phone');
      await click(document.querySelector('button.decision-mobile-decide'));
    } else {
      assert.equal(noEnterSwitch(), true, 'no switch on ' + surface);
      await click(decide(document));
    }
    assert.deepEqual(client.submitEnters, [true], surface);
    await shown.cleanup();
  }
});

test('FR-DEC-007 AC-3 AC-17: a waiting delivery shows its reason, the elapsed wait and the action box with the actions offered in their order', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView({ reason: 'AGENT_NOT_FOREGROUND', reasons: ['AGENT_NOT_FOREGROUND'], elapsedMs: 75_000, insertNowEmphasised: true });
  await openWindow(client);
  assert.equal(banner()?.getAttribute('data-delivery-state'), 'waiting');
  has(banner()?.textContent, 'decision.delivery.reason.AGENT_NOT_FOREGROUND');
  assert.ok(banner()?.textContent?.includes(fill('decision.delivery.elapsedMinutes', { minutes: 1, seconds: 15 })), banner()?.textContent ?? '');
  assert.deepEqual(boxActions(), HELD_ACTIONS, 'FR-DEC-007 AC-17: one option per action, in the order of the actions list');
  assert.deepEqual([...(actionBox()?.options ?? [])].filter((entry) => entry.value !== '').map((entry) => entry.textContent), HELD_ACTIONS.map((action) => msg(ACTION_KEY[action])));
  assert.deepEqual([...(deliveryBar()?.querySelectorAll('button') ?? [])].map((button) => button.classList.contains('decision-delivery-submit')), [true], 'Submit is the one button: no action buttons');
  assert.equal(boxSelected(), 'insert-now', 'FR-DEC-007 AC-18: Insert now once the wait reached a minute');
});

test('FR-DEC-007 AC-3: a delivered bar shows the time, and Go to terminal and View typed text as two buttons outside any action box', async () => {
  const client = fakeClient(decidedRecord({ deliveryState: 'delivered', deliveredAt: '2026-12-02T03:06:00.000Z', deliveredText: 'TYPED TEXT' }));
  client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', deliveredAt: '2026-12-02T03:06:00.000Z', text: 'TYPED TEXT' });
  const went: string[] = [];
  await render(h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: () => undefined, onGoToTerminal: (key: string) => { went.push(key); } }));
  assert.equal(banner()?.getAttribute('data-delivery-state'), 'delivered');
  assert.equal(banner()?.querySelector('time')?.getAttribute('dateTime'), '2026-12-02T03:06:00.000Z');
  assert.ok(actionBox() === null && submitButton() === null, 'no action box once delivered');
  await click(banner()?.querySelector('button.decision-go-to-terminal'));
  assert.deepEqual(went, ['k-api']);
  assert.ok(banner()?.querySelector('.decision-typed-text') === null, 'the typed text opens on request');
  await click(banner()?.querySelector('button.decision-view-typed'));
  assert.equal(banner()?.querySelector('.decision-typed-text')?.textContent, 'TYPED TEXT');
});

test('FR-DEC-007 AC-3 FR-DEC-006 AC-9: a failed bar shows the reason and the action box with Retry, Choose another session, Record only and Copy text', async () => {
  const client = fakeClient(failedRecord('PASTE_NOT_ACCEPTED'));
  client.deliveryView = failedView('PASTE_NOT_ACCEPTED');
  await openWindow(client);
  assert.equal(banner()?.getAttribute('data-delivery-state'), 'failed');
  has(banner()?.textContent, 'decision.delivery.failure.PASTE_NOT_ACCEPTED');
  assert.deepEqual(boxActions(), FAILED_ACTIONS);
  assert.ok(picker() === null, 'the session is there: no picker until Choose another session is selected');
  await selectAction('choose-session');
  assert.ok(picker(), 'FR-DEC-007 AC-19: selecting Choose another session expands the picker');
});

test('FR-DEC-007 AC-4 AC-18: with the requester session gone the picker opens, ordered by the rules, preselecting the one session meeting the first', async () => {
  const client = fakeClient(decidedRecord({ requesterAlive: false, deliveryState: 'failed', deliveryFailureCode: 'SESSION_GONE' }));
  client.deliveryView = failedView('SESSION_GONE');
  client.sessions = [
    session('k-rest'),
    session('k-ws', { workspaceId: 'w1' }),
    session('k-cwd', { cwd: '/work', agentKind: 'codex' }),
    session('k-both', { cwd: '/work', agentKind: 'claude' }),
  ];
  await openWindow(client);
  assert.equal(boxSelected(), 'choose-session', 'FR-DEC-007 AC-18: SESSION_GONE preselects Choose another session');
  assert.ok(picker(), 'the picker is offered');
  assert.deepEqual(pickerRows(), ['k-both', 'k-cwd', 'k-ws', 'k-rest']);
  assert.equal(pickerChecked(), 'k-both');
});

test('FR-DEC-007 AC-4 AC-18 AC-19: bracketed paste off preselects Choose another session; its picker opens directly above the bar with no buttons of its own, and Submit types into the session picked', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = pasteOffView({ elapsedMs: 1000 });
  client.sessions = [session('k-api', { cwd: '/work', agentKind: 'claude' }), session('k-1', { cwd: '/work', agentKind: 'claude' }), session('k-2', { cwd: '/work', agentKind: 'claude' })];
  await openWindow(client);
  assert.equal(boxSelected(), 'choose-session');
  assert.ok(picker(), 'the picker is expanded');
  assert.equal(picker()?.closest('.decision-delivery-bar') === deliveryBar(), true, 'part of the bottom bar');
  assert.equal(picker()?.nextElementSibling === banner(), true, 'directly above the delivery bar');
  assert.equal(picker()?.querySelectorAll('button').length, 0, 'no Type into this session, Record only or Close button');
  assert.deepEqual(pickerRows(), ['k-1', 'k-2'], 'the current target is not offered again');
  assert.equal(pickerChecked(), null);
  assert.equal(submitButton()?.disabled, true, 'nothing chosen yet');
  await click(picker()?.querySelector('[data-target-session="k-2"] input'));
  assert.equal(pickerChecked(), 'k-2');
  assert.equal(submitButton()?.disabled, false);
  assert.deepEqual(client.deliveryCalls, [], 'picking a session runs nothing');
  await selectAction('copy-text');
  assert.ok(picker() === null, 'another action collapses the picker');
  await selectAction('choose-session');
  await click(picker()?.querySelector('[data-target-session="k-2"] input'));
  await click(submitButton());
  assert.deepEqual(client.deliveryCalls, [{ id: 'DR-0042', action: 'choose-session', sessionKey: 'k-2' }], 'the session the user picked');
});

test('FR-DEC-007 AC-5 AC-17: Record only selected and Submit end the delivery as recorded in the held, paste-off and failed states, and the picker has no Record only button', async () => {
  const cases: Array<[string, DecisionRecord, DecisionDeliveryView]> = [
    ['held', decidedRecord(), heldView()],
    ['bracketed paste off', decidedRecord(), pasteOffView()],
    ['failed', decidedRecord({ requesterAlive: false, deliveryState: 'failed', deliveryFailureCode: 'SESSION_GONE' }), failedView('SESSION_GONE')],
  ];
  for (const [label, decided, held] of cases) {
    const client = fakeClient(decided);
    client.deliveryView = held;
    client.sessions = [session('k-1')];
    const shown = await openWindow(client);
    if (picker() !== null) assert.equal(picker()?.querySelector('.decision-target-record-only') === null && picker()?.querySelectorAll('button').length === 0, true, label + ': no Record only in the picker');
    client.deliveryView = deliveryOf({ state: 'recorded', targetSessionKey: 'k-api', text: null });
    await selectAction('record-only');
    assert.deepEqual(client.deliveryCalls, [], label + ': selecting runs nothing');
    await click(submitButton());
    assert.deepEqual(client.deliveryCalls, [{ id: 'DR-0042', action: 'record-only' }], label);
    assert.ok(picker() === null, label);
    assert.equal(banner()?.getAttribute('data-delivery-state'), 'recorded', label);
    has(banner()?.textContent, 'decision.delivery.recorded');
    await shown.cleanup();
  }
});

test('FR-DEC-007 AC-6: insert now, retry and another session are POST /api/decisions/:id/delivery, cancel and edit is DELETE', () => {
  assert.deepEqual(model.decisionDeliveryCall('DR-0042', 'insert-now'), { method: 'POST', path: '/api/decisions/DR-0042/delivery', body: { action: 'insert-now' } });
  assert.deepEqual(model.decisionDeliveryCall('DR-0042', 'retry'), { method: 'POST', path: '/api/decisions/DR-0042/delivery', body: { action: 'retry' } });
  assert.deepEqual(model.decisionDeliveryCall('DR-0042', 'choose-session', 'k-2'), { method: 'POST', path: '/api/decisions/DR-0042/delivery', body: { action: 'choose-session', sessionKey: 'k-2' } });
  assert.deepEqual(model.decisionDeliveryCall('DR-0042', 'record-only'), { method: 'POST', path: '/api/decisions/DR-0042/delivery', body: { action: 'record-only' } });
  assert.deepEqual(model.decisionDeliveryCall('DR 1/x', 'cancel-and-edit'), { method: 'DELETE', path: '/api/decisions/DR%201%2Fx/delivery' });
});

test('FR-DEC-007 AC-6: the HTTP client reads the delivery, posts the actions, deletes for cancel and edit, all with the JWT', async () => {
  const { decisionApi } = await import('../../src/services/api.ts');
  const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
  const replies: Response[] = [];
  const originalFetch = globalThis.fetch;
  view().localStorage.setItem('cws_auth_token', 'jwt-for-decisions');
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), auth: new Headers(init?.headers).get('Authorization') });
    return replies.shift()!;
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  try {
    const current = decidedRecord();
    const delivery = deliveryOf({ state: 'waiting', actions: ['insert-now'] });
    for (let n = 0; n < 5; n += 1) replies.push(json(200, { decision: current, delivery }));
    replies.push(json(200, { decision: record() }));
    replies.push(json(200, { includeSelf: true, sessions: [{ sessionKey: 'k-1', alias: 'one', cwd: '/work', agentKind: 'claude', workspaceId: 'w1', status: 'idle' }, { sessionKey: 'k-2', alias: 'two' }] }));
    assert.deepEqual(await decisionApi.delivery('DR-0042'), { ok: true, decision: current, delivery });
    assert.equal((await decisionApi.deliveryAction('DR-0042', 'insert-now')).ok, true);
    assert.equal((await decisionApi.deliveryAction('DR-0042', 'retry')).ok, true);
    assert.equal((await decisionApi.deliveryAction('DR-0042', 'choose-session', 'k-2')).ok, true);
    assert.equal((await decisionApi.deliveryAction('DR-0042', 'record-only')).ok, true);
    assert.equal((await decisionApi.cancelDelivery('DR-0042')).ok, true);
    assert.deepEqual(await decisionApi.targets(), [
      { sessionKey: 'k-1', alias: 'one', cwd: '/work', agentKind: 'claude', workspaceId: 'w1' },
      { sessionKey: 'k-2', alias: 'two', cwd: null, agentKind: null, workspaceId: null },
    ]);
    assert.deepEqual(calls.slice(0, 6).map((call) => [call.method, call.url, call.body]), [
      ['GET', '/api/decisions/DR-0042/delivery', undefined],
      ['POST', '/api/decisions/DR-0042/delivery', { action: 'insert-now' }],
      ['POST', '/api/decisions/DR-0042/delivery', { action: 'retry' }],
      ['POST', '/api/decisions/DR-0042/delivery', { action: 'choose-session', sessionKey: 'k-2' }],
      ['POST', '/api/decisions/DR-0042/delivery', { action: 'record-only' }],
      ['DELETE', '/api/decisions/DR-0042/delivery', undefined],
    ]);
    assert.equal(calls.every((call) => call.auth === 'Bearer jwt-for-decisions'), true, 'every call carries the JWT');
  } finally {
    globalThis.fetch = originalFetch;
    view().localStorage.removeItem('cws_auth_token');
  }
});

test('FR-DEC-007 AC-6 AC-17: the action selected in the box calls the delivery endpoint on Submit, and Cancel and edit the cancel', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  await openWindow(client);
  await selectAction('insert-now');
  await click(submitButton());
  assert.deepEqual(client.deliveryCalls, [{ id: 'DR-0042', action: 'insert-now' }]);
  await selectAction('cancel-and-edit');
  await click(submitButton());
  assert.deepEqual(client.cancels, ['DR-0042']);
  assert.equal(client.deliveryCalls.length, 1, 'cancel and edit is not a delivery POST');
  client.current = failedRecord('INPUT_BUSY');
  client.deliveryView = failedView('INPUT_BUSY');
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(boxSelected(), 'retry', 'FR-DEC-007 AC-18 AC-21: Cancel and edit is not offered for a failed delivery, so INPUT_BUSY preselects Retry');
  await click(submitButton());
  assert.deepEqual(client.deliveryCalls.map((call) => call.action), ['insert-now', 'retry']);
});

test('FR-DEC-007 AC-7: when recovery replaced the requester session the user picks the new session and the result is inserted there', async () => {
  const client = fakeClient(decidedRecord({ requesterAlive: false, deliveryState: 'failed', deliveryFailureCode: 'SESSION_GONE' }));
  client.deliveryView = failedView('SESSION_GONE');
  client.sessions = [session('k-web', { cwd: '/web', agentKind: 'claude', workspaceId: 'w1' }), session('k-recovered', { alias: 'api-server', cwd: '/work', agentKind: 'claude', workspaceId: 'w1' })];
  await openWindow(client);
  assert.equal(pickerChecked(), 'k-recovered');
  client.current = decidedRecord({ requesterAlive: false, deliveryState: 'delivered', deliveryTargetSessionKey: 'k-recovered', deliveredAt: '2026-12-02T03:09:00.000Z' });
  client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-recovered', deliveredAt: '2026-12-02T03:09:00.000Z', text: 'TYPED' });
  await click(submitButton());
  assert.deepEqual(client.deliveryCalls, [{ id: 'DR-0042', action: 'choose-session', sessionKey: 'k-recovered' }]);
  assert.ok(picker() === null);
  assert.equal(banner()?.getAttribute('data-delivery-state'), 'delivered');
});

test('FR-DEC-007 AC-4 AC-7: a session that appears after the window opened is offered once the request is read again', async () => {
  const client = fakeClient(decidedRecord({ requesterAlive: false, deliveryState: 'failed', deliveryFailureCode: 'SESSION_GONE' }));
  client.deliveryView = failedView('SESSION_GONE');
  await openWindow(client);
  has(picker()?.textContent, 'decision.target.empty');
  client.sessions = [session('k-recovered', { cwd: '/work', agentKind: 'claude', workspaceId: 'w1' })];
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.deepEqual(pickerRows(), ['k-recovered']);
  assert.equal(pickerChecked(), 'k-recovered');
});

test('FR-DEC-007 AC-5: a decision recorded without typing says so where the preview would be', async () => {
  const client = fakeClient(decidedRecord({ deliveryState: 'recorded' }));
  client.deliveryView = deliveryOf({ state: 'recorded', targetSessionKey: 'k-api', text: null });
  await openWindow(client);
  assert.ok(summary()?.querySelector('.decision-preview-unavailable') === null, 'nothing is coming to preview');
  has(summary()?.querySelector('.decision-summary-preview')?.textContent, 'decision.delivery.recorded');
});


test('FR-DEC-007 AC-18: with nothing remembered the action box preselects by the state of the delivery', () => {
  const pick = (shown: DecisionDeliveryView, targetGone = false) => model.preselectedDeliveryAction(shown, { elapsedMs: shown.elapsedMs, targetGone, remembered: null });
  assert.equal(pick(heldView({ elapsedMs: 59_999 })), null, 'held under a minute: nothing, so Submit is disabled');
  assert.equal(pick(heldView({ elapsedMs: 60_000 })), 'insert-now', 'held a minute');
  assert.equal(pick(heldView({ elapsedMs: 10, insertNowEmphasised: true })), 'insert-now', 'insertNowEmphasised from the server');
  assert.equal(pick(pasteOffView({ elapsedMs: 90_000 })), 'choose-session', 'bracketed paste off');
  assert.equal(pick(failedView('SESSION_GONE')), 'choose-session', 'SESSION_GONE');
  assert.equal(pick(failedView('PASTE_NOT_ACCEPTED')), 'retry', 'PASTE_NOT_ACCEPTED');
  assert.equal(pick(failedView('INPUT_BUSY')), 'retry', 'INPUT_BUSY');
  assert.equal(pick(heldView({ elapsedMs: 5_000 }), true), 'choose-session', 'FR-DEC-007 AC-4: the requester session it types into is gone');
});

test('FR-DEC-007 AC-20: a remembered action is preselected where the state offers it, Insert now only from a minute, and otherwise AC-18 decides', () => {
  const pick = (shown: DecisionDeliveryView, remembered: DecisionDeliveryView['actions'][number]) => model.preselectedDeliveryAction(shown, { elapsedMs: shown.elapsedMs, targetGone: false, remembered });
  assert.equal(pick(heldView({ elapsedMs: 5_000 }), 'record-only'), 'record-only');
  assert.equal(pick(failedView('PASTE_NOT_ACCEPTED'), 'record-only'), 'record-only', 'over Retry');
  assert.equal(pick(failedView('SESSION_GONE'), 'copy-text'), 'copy-text', 'over Choose another session');
  assert.equal(pick(heldView({ elapsedMs: 5_000 }), 'insert-now'), null, 'Insert now is not preselected before a minute');
  assert.equal(pick(heldView({ elapsedMs: 60_000 }), 'insert-now'), 'insert-now');
  assert.equal(pick(failedView('INPUT_BUSY'), 'cancel-and-edit'), 'retry', 'not offered: AC-18');
  assert.equal(pick(pasteOffView(), 'insert-now'), 'choose-session', 'not offered: AC-18');
});

test('FR-DEC-007 AC-12 AC-16: once decided the delivery bar takes the fixed bottom row: the last child of the scrolling view, with no Decide row and no bar at the top', async () => {
  for (const surface of ['window', 'page'] as const) {
    const client = fakeClient(decidedRecord());
    client.deliveryView = heldView();
    const shown = await openWindow(client, surface);
    const scroller = document.querySelector('.decision-view');
    const bar = deliveryBar();
    assert.ok(scroller && bar, surface + ': the delivery bar is shown');
    assert.equal(bar.parentElement === scroller, true, surface + ': it sticks in the scrolling view');
    assert.equal(scroller.lastElementChild === bar, true, surface + ': the last child, after the summary');
    assert.equal(document.querySelector('.decision-decide-bar') === null, true, surface + ': no Decide row');
    assert.equal(document.querySelectorAll('.decision-delivery-banner').length, 1, surface + ': no second bar at the top');
    await shown.cleanup();
  }
});

test('FR-DEC-007 AC-16: Decide again brings the progress and Decide row back in that row, and Keep the earlier decision gives the row back to the delivery bar', async () => {
  const client = fakeClient(deliveredRecord());
  client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', deliveredAt: '2026-12-02T03:06:00.000Z', text: 'TYPED TEXT' });
  await openWindow(client);
  assert.ok(deliveryBar(), 'decided: the delivery bar');
  assert.equal(document.querySelector('.decision-decide-bar') === null, true);
  await click(decideAgain());
  assert.ok(decide(document), 'Decide again: the Decide row is back');
  assert.equal(deliveryBar() === null, true, 'and the delivery bar left the row');
  assert.equal(document.querySelector('.decision-view')?.lastElementChild === document.querySelector('.decision-decide-bar'), true, 'in the same bottom row');
  await click(document.querySelector('.decision-summary button.decision-correction-keep'));
  assert.ok(deliveryBar(), 'kept: the delivery bar is back');
  assert.equal(document.querySelector('.decision-decide-bar') === null, true);
});

test('FR-DEC-010 AC-5 FR-DEC-007 AC-16: on the phone the delivery bar sits outside the scrolling area directly above the previous/next bar, which stays the last element', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  await openWindow(client, 'mobile');
  for (let step = 0; step < 6; step += 1) {
    const bar = deliveryBar();
    const pager = document.querySelector('.decision-mobile-bar');
    assert.ok(bar && pager, 'step ' + step + ': the delivery bar and the pager');
    assert.equal(bar.closest('.decision-view') === null, true, 'outside the scrolling area');
    assert.equal(bar.nextElementSibling === pager, true, 'directly above the previous/next bar');
    assert.equal(pager.parentElement?.lastElementChild === pager, true, 'the previous/next bar is the last element');
    assert.equal(document.querySelector('.decision-decide-bar') === null, true, 'no Decide row on the summary step either');
    const next = document.querySelector('button.decision-mobile-next');
    if (next === null) break;
    await click(next);
  }
});

test('FR-DEC-007 AC-17: a delivery offering one action shows it as one button, with no select and no Submit', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView({ reason: null, reasons: [], actions: ['cancel-and-edit'] });
  await openWindow(client);
  assert.ok(deliveryBar(), 'the bar is shown');
  assert.equal(actionBox() === null && submitButton() === null, true, 'no select and no Submit');
  const buttons = [...(deliveryBar()?.querySelectorAll('[data-delivery-action]') ?? [])].map((button) => button.getAttribute('data-delivery-action'));
  assert.deepEqual(buttons, ['cancel-and-edit']);
  has(deliveryBar()?.querySelector('[data-delivery-action]')?.textContent, ACTION_KEY['cancel-and-edit']);
  await click(deliveryBar()?.querySelector('[data-delivery-action="cancel-and-edit"]'));
  assert.deepEqual(client.cancels, ['DR-0042']);
});

test('FR-DEC-007 AC-17: the labels, Submit and the description lines come from keys in both catalogs, and the selected action runs only when Submit is pressed', async () => {
  for (const key of [...Object.values(ACTION_KEY), ...Object.values(HELP_KEY), 'decision.delivery.submit', 'decision.delivery.actionBox', 'decision.delivery.actionNone', 'decision.delivery.actionHelp.none']) {
    msg(key);
    msg(key, ko);
  }
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  await openWindow(client);
  has(submitButton()?.textContent, 'decision.delivery.submit');
  assert.equal(actionBox()?.getAttribute('aria-label'), msg('decision.delivery.actionBox'));
  assert.equal(actionHelp()?.textContent, msg('decision.delivery.actionHelp.none'), 'nothing selected: what waiting does');
  for (const action of ['record-only', 'copy-text', 'choose-session', 'cancel-and-edit', 'insert-now'] as const) {
    await selectAction(action);
    assert.equal(actionHelp()?.textContent, msg(HELP_KEY[action]), action + ': its one-line description');
  }
  assert.deepEqual(client.deliveryCalls, [], 'selecting runs nothing');
  assert.deepEqual(client.cancels, []);
  await selectAction('record-only');
  await click(submitButton());
  assert.deepEqual(client.deliveryCalls, [{ id: 'DR-0042', action: 'record-only' }]);
});

test('FR-DEC-007 AC-18: a held delivery shows nothing selected with Submit disabled, turns to Insert now when the wait reaches a minute, and keeps a selection the user made', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView({ elapsedMs: 59_200 });
  const first = await openWindow(client);
  assert.equal(boxSelected(), '', 'nothing selected under a minute');
  assert.equal(submitButton()?.disabled, true, 'Submit disabled');
  await settle(1_100);
  assert.equal(boxSelected(), 'insert-now', 'a minute reached: Insert now');
  assert.equal(submitButton()?.disabled, false);
  await first.cleanup();
  view().localStorage.clear();
  const again = fakeClient(decidedRecord());
  again.deliveryView = heldView({ elapsedMs: 59_200 });
  await openWindow(again);
  await selectAction('copy-text');
  await settle(1_100);
  assert.equal(boxSelected(), 'copy-text', 'the user changed the selection: kept');
});

test('FR-DEC-007 AC-18: the window preselects by state, the SESSION_GONE picker already expanded', async () => {
  const cases: Array<[string, DecisionRecord, DecisionDeliveryView, string]> = [
    ['bracketed paste off', decidedRecord(), pasteOffView(), 'choose-session'],
    ['session gone', failedRecord('SESSION_GONE'), failedView('SESSION_GONE'), 'choose-session'],
    ['paste not accepted', failedRecord('PASTE_NOT_ACCEPTED'), failedView('PASTE_NOT_ACCEPTED'), 'retry'],
    ['input busy', failedRecord('INPUT_BUSY'), failedView('INPUT_BUSY'), 'retry'],
  ];
  for (const [label, decided, shownView, expected] of cases) {
    const client = fakeClient(decided);
    client.deliveryView = shownView;
    const shown = await openWindow(client);
    assert.equal(boxSelected(), expected, label);
    assert.equal(picker() !== null, expected === 'choose-session', label + ': the picker shows exactly when Choose another session is selected');
    await shown.cleanup();
  }
});

test('FR-DEC-007 AC-20: the action the user selects is stored under buildergate.decision.deliveryAction and preselected the next time the state offers it', async () => {
  const storage = view().localStorage;
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  const first = await openWindow(client);
  assert.equal(storage.getItem(DELIVERY_ACTION_KEY), null, 'a preselection is not stored');
  await selectAction('record-only');
  assert.equal(storage.getItem(DELIVERY_ACTION_KEY), 'record-only', 'the user selection is stored');
  await first.cleanup();
  const later = fakeClient(failedRecord('PASTE_NOT_ACCEPTED'));
  later.deliveryView = failedView('PASTE_NOT_ACCEPTED');
  const second = await openWindow(later);
  assert.equal(boxSelected(), 'record-only', 'preselected over Retry');
  await second.cleanup();
  for (const [stored, expected] of [['explode', 'insert-now'], ['', 'insert-now'], ['retry', 'insert-now']] as const) {
    storage.setItem(DELIVERY_ACTION_KEY, stored);
    const other = fakeClient(decidedRecord());
    other.deliveryView = heldView({ elapsedMs: 75_000, insertNowEmphasised: true });
    const shown = await openWindow(other);
    assert.equal(boxSelected(), expected, 'stored ' + JSON.stringify(stored) + ': AC-18');
    await shown.cleanup();
  }
  storage.setItem(DELIVERY_ACTION_KEY, 'record-only');
  const proto = view().Storage.prototype;
  const getItem = Object.getOwnPropertyDescriptor(proto, 'getItem')!;
  Object.defineProperty(proto, 'getItem', { configurable: true, writable: true, value: () => { throw new Error('blocked'); } });
  try {
    const blocked = fakeClient(decidedRecord());
    blocked.deliveryView = heldView({ elapsedMs: 75_000, insertNowEmphasised: true });
    // The page surface: the window frame reads its own geometry from the storage, which this test blocks too.
    await openWindow(blocked, 'page');
    assert.equal(boxSelected(), 'insert-now', 'a blocked storage falls back to AC-18');
  } finally {
    Object.defineProperty(proto, 'getItem', getItem);
  }
});

test('FR-DEC-007 AC-21: when the delivery changes the selected action stays while offered and gives way to the preselection once it is not', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  await openWindow(client);
  await selectAction('record-only');
  client.current = failedRecord('INPUT_BUSY');
  client.deliveryView = failedView('INPUT_BUSY');
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(boxSelected(), 'record-only', 'still offered: kept');
  client.current = decidedRecord();
  client.deliveryView = heldView();
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  await selectAction('cancel-and-edit');
  client.current = failedRecord('INPUT_BUSY');
  client.deliveryView = failedView('INPUT_BUSY');
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(boxSelected(), 'retry', 'Cancel and edit is not offered for a failed delivery: the AC-20 and AC-18 preselection');
});

test('FR-DEC-007 AC-22: Insert now selected shows its description as a warning, and Submit inserts at once with no confirmation', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView({ elapsedMs: 75_000, insertNowEmphasised: true });
  await openWindow(client);
  assert.equal(boxSelected(), 'insert-now');
  assert.equal(actionHelp()?.textContent, msg(HELP_KEY['insert-now']));
  assert.equal(actionHelp()?.getAttribute('data-tone'), 'warning', 'the warning text colour');
  await selectAction('copy-text');
  assert.equal(actionHelp()?.getAttribute('data-tone') === 'warning', false, 'only Insert now warns');
  await selectAction('insert-now');
  await click(submitButton());
  assert.deepEqual(client.deliveryCalls, [{ id: 'DR-0042', action: 'insert-now' }], 'inserted at once');
  assert.deepEqual(confirms, [], 'no confirm()');
  assert.equal(document.querySelector('[role="dialog"][aria-modal="true"]') === null, true, 'no dialog');
});

test('FR-DEC-007 AC-23: no keyboard shortcut runs Submit, the Decide shortcut included', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView({ elapsedMs: 75_000, insertNowEmphasised: true });
  await render(h(DecisionWindow, { id: 'DR-0042', surface: 'page', client, onClose: () => undefined }));
  assert.equal(submitButton()?.disabled, false, 'Submit could run Insert now');
  await press(actionBox(), 'Enter', { ctrlKey: true });
  await press(actionBox(), 'Enter', { metaKey: true });
  await press(document.querySelector('.decision-view'), 'Enter', { ctrlKey: true });
  await press(banner(), 'Enter');
  assert.deepEqual(client.deliveryCalls, [], 'nothing ran');
  assert.equal(client.submits.length, 0, 'and nothing was decided');
});

test('FR-DEC-007 AC-24: deciding on this screen moves the focus to the title of the delivery bar that replaces the Decide row', async () => {
  const client = fakeClient(record({ draft: fullDraft() }));
  const shown = await openWindow(client);
  client.deliveryView = heldView();
  await click(decide(document));
  await settle();
  const title = document.querySelector('.decision-delivery-bar .decision-delivery-title');
  assert.ok(title, 'the bar has a title');
  assert.equal(title.getAttribute('tabindex'), '-1', 'focusable from code only');
  assert.equal(document.activeElement === title, true, 'the focus is on the title');
  await shown.cleanup();
  const opened = fakeClient(decidedRecord());
  opened.deliveryView = heldView();
  await openWindow(opened);
  const reopened = document.querySelector('.decision-delivery-bar .decision-delivery-title');
  assert.ok(reopened);
  assert.equal(document.activeElement === reopened, false, 'opening a request decided before does not move the focus');
});

test('FR-DEC-007 AC-25: the elapsed wait is outside every live region of the bar, and a failure reason is in role="alert"', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView({ elapsedMs: 75_000 });
  const shown = await openWindow(client);
  const elapsed = deliveryBar()?.querySelector('.decision-delivery-elapsed');
  assert.ok(elapsed, 'the elapsed wait');
  assert.equal(elapsed.textContent, fill('decision.delivery.elapsedMinutes', { minutes: 1, seconds: 15 }));
  assert.equal(elapsed.closest('[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"], [role="log"]') === null, true, 'not announced every second');
  const live = deliveryBar()?.querySelector('[role="status"]');
  assert.ok(live, 'the state is announced');
  has(live.textContent, 'decision.delivery.waiting');
  has(live.textContent, 'decision.delivery.reason.SESSION_BUSY');
  await shown.cleanup();
  const failed = fakeClient(failedRecord('PASTE_NOT_ACCEPTED'));
  failed.deliveryView = failedView('PASTE_NOT_ACCEPTED');
  await openWindow(failed);
  has(deliveryBar()?.querySelector('[role="alert"]')?.textContent, 'decision.delivery.failure.PASTE_NOT_ACCEPTED');
});

test('FR-DEC-007 AC-26: the scrolling content gets scroll-padding-bottom of the bar height, the expanded picker included, and loses it with the bar', async () => {
  const proto = view().HTMLElement.prototype;
  const measure = Object.getOwnPropertyDescriptor(view().Element.prototype, 'getBoundingClientRect')!;
  Object.defineProperty(proto, 'getBoundingClientRect', {
    configurable: true,
    writable: true,
    value(this: HTMLElement) {
      const height = !this.classList.contains('decision-delivery-bar') ? 0 : this.querySelector('.decision-target-picker') !== null ? 300 : 96;
      return { x: 0, y: 0, top: 0, left: 0, right: 0, width: 0, height, bottom: height, toJSON: () => ({}) };
    },
  });
  try {
    const padding = () => (document.querySelector('.decision-view') as HTMLElement | null)?.style.getPropertyValue('scroll-padding-bottom');
    const client = fakeClient(decidedRecord());
    client.deliveryView = heldView();
    client.sessions = [session('k-1')];
    const shown = await openWindow(client);
    assert.equal(padding(), '96px', 'the bar height');
    await selectAction('choose-session');
    assert.equal(padding(), '300px', 'the expanded picker included');
    await selectAction('copy-text');
    assert.equal(padding(), '96px');
    await shown.cleanup();
    const delivered = fakeClient(deliveredRecord());
    delivered.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', deliveredAt: '2026-12-02T03:06:00.000Z', text: 'TYPED TEXT' });
    await openWindow(delivered);
    assert.equal(padding(), '96px');
    await click(decideAgain());
    assert.equal(padding(), '', 'the Decide row is back: no bar to clear');
  } finally {
    delete (proto as unknown as Record<string, unknown>).getBoundingClientRect;
    Object.defineProperty(view().Element.prototype, 'getBoundingClientRect', measure);
  }
});

test('FR-DEC-007 AC-16: with the Decide row gone, a refused delivery action shows its error in the delivery bar', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  client.deliveryAction = async (id, action, sessionKey) => {
    client.deliveryCalls.push({ id, action, ...(sessionKey === undefined ? {} : { sessionKey }) });
    return { ok: false, code: 'DECISION_STATE_CONFLICT', message: 'the delivery moved on' };
  };
  await openWindow(client);
  await selectAction('record-only');
  await click(submitButton());
  assert.equal(client.deliveryCalls.length, 1);
  assert.equal(deliveryBar()?.querySelector('.decision-error[role="alert"]')?.textContent, 'the delivery moved on');
});

test('FR-DEC-007 AC-27: the decided-elsewhere notice stays at the top of the surface, outside the bottom bar', async () => {
  const client = fakeClient(record({ draft: fullDraft() }));
  await openWindow(client);
  client.current = decidedRecord({ answers: [answerRow(1, { revision: 1, selectedOptionKeys: ['b'] })] });
  client.deliveryView = heldView();
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  const notice = document.querySelector('.decision-elsewhere');
  assert.ok(notice && deliveryBar(), 'the notice and the bar are both shown');
  assert.equal(notice.closest('.decision-delivery-bar') === null, true, 'the notice is not in the bar');
  const items = document.querySelector('.decision-items');
  assert.ok(items);
  assert.equal((notice.compareDocumentPosition(items) & view().Node.DOCUMENT_POSITION_FOLLOWING) !== 0, true, 'above the item cards');
  assert.equal(deliveryBar()?.querySelector('.decision-import-banner, .decision-elsewhere, .decision-html-warning') === null, true, 'no top banner moved into the bar');
});

test('FR-DEC-007 AC-24: after Cancel and edit, a decision made on another screen shows the bar without taking the focus', async () => {
  const client = fakeClient(record({ draft: fullDraft() }));
  await openWindow(client);
  client.deliveryView = heldView();
  await click(decide(document));
  await settle();
  assert.equal(document.activeElement === document.querySelector('.decision-delivery-title'), true, 'decided here: the focus is on the title');
  client.current = record({ draft: fullDraft() });
  client.deliveryView = deliveryOf();
  await selectAction('cancel-and-edit');
  await click(submitButton());
  assert.deepEqual(client.cancels, ['DR-0042']);
  assert.equal(deliveryBar() === null, true, 'back to pending: the Decide row');
  const note = card(document, 1)?.querySelector('textarea.decision-item-note') as HTMLTextAreaElement | null;
  assert.ok(note, 'item 1 has a note field');
  await act(async () => { note.focus(); });
  client.current = decidedRecord({ decidedAt: '2026-12-02T03:20:00.000Z', answers: [answerRow(1, { revision: 1, selectedOptionKeys: ['b'] })] });
  client.deliveryView = heldView();
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.ok(deliveryBar(), 'the decision of the other screen shows its bar');
  assert.equal(document.activeElement === document.querySelector('.decision-delivery-title'), false, 'the focus is not taken from the user');
});

test('FR-DEC-007 AC-17: the description line describes the action box through aria-describedby', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  await openWindow(client);
  const help = actionHelp();
  assert.ok(help && help.id !== '', 'the description line has an id');
  assert.equal(actionBox()?.getAttribute('aria-describedby'), help.id);
});

test('FR-DEC-007 AC-20: an action box reads the remembered action as it appears and when its actions change, not on every render', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  await openWindow(client);
  assert.equal(boxSelected(), '', 'nothing remembered: nothing selected');
  view().localStorage.setItem(DELIVERY_ACTION_KEY, 'record-only');
  await settle(1_100);
  assert.equal(boxSelected(), '', 'another window storing a choice leaves this untouched box alone');
  client.current = failedRecord('INPUT_BUSY');
  client.deliveryView = failedView('INPUT_BUSY');
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(boxSelected(), 'record-only', 'the actions changed: the remembered action is read again');
});

test('FR-DEC-007 AC-19: a successful Submit of Choose another session collapses the picker and selects again by the defaults', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  client.sessions = [session('k-1')];
  await openWindow(client);
  await selectAction('choose-session');
  await click(picker()?.querySelector('[data-target-session="k-1"] input'));
  client.current = decidedRecord({ deliveryTargetSessionKey: 'k-1' });
  client.deliveryView = heldView({ targetSessionKey: 'k-1', elapsedMs: 0 });
  await click(submitButton());
  assert.deepEqual(client.deliveryCalls, [{ id: 'DR-0042', action: 'choose-session', sessionKey: 'k-1' }]);
  assert.equal(picker() === null, true, 'the picker is collapsed');
  assert.equal(boxSelected(), '', 'held under a minute in the new session: nothing selected');
});

test('FR-DEC-007 AC-19: the bar names the session the delivery waits for, the requester session and a chosen one alike, and Submit of another session collapses the picker', async () => {
  for (const key of ['decision.delivery.targetSession']) { msg(key); msg(key, ko); }
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView();
  client.sessions = [session('k-1', { alias: 'live-other' })];
  await openWindow(client);
  assert.ok(deliveryBar()?.textContent?.includes(fill('decision.delivery.targetSession', { session: 'api-server' })), 'the requester session: ' + deliveryBar()?.textContent);
  await selectAction('choose-session');
  await click(picker()?.querySelector('[data-target-session="k-1"] input'));
  client.current = decidedRecord({ deliveryTargetSessionKey: 'k-1' });
  client.deliveryView = heldView({ targetSessionKey: 'k-1', elapsedMs: 0 });
  await click(submitButton());
  assert.deepEqual(client.deliveryCalls, [{ id: 'DR-0042', action: 'choose-session', sessionKey: 'k-1' }]);
  assert.equal(picker() === null, true, 'the picker is collapsed');
  assert.equal(banner()?.getAttribute('data-delivery-state'), 'waiting', 'the chosen session may be held too');
  const status = deliveryBar()?.querySelector('[role="status"]');
  assert.ok(status?.textContent?.includes(fill('decision.delivery.targetSession', { session: 'live-other' })), 'the chosen session is named where it is announced: ' + status?.textContent);
  assert.equal(deliveryBar()?.textContent?.includes('api-server'), false, 'the requester session is no longer named');
});

test('FR-DEC-007 AC-28: Copy text submitted from the box copies the result and confirms it in the bar for a few seconds, a failed copy says so, and the delivery stays as it was', async () => {
  for (const key of ['decision.delivery.copied', 'decision.delivery.copyFailed']) { msg(key); msg(key, ko); }
  const copied: string[] = [];
  let refuse = false;
  const clipboard = { writeText: async (text: string) => { if (refuse) throw new Error('denied'); copied.push(text); } };
  const owner = navigator as unknown as Record<string, unknown>;
  const before = Object.getOwnPropertyDescriptor(owner, 'clipboard');
  Object.defineProperty(owner, 'clipboard', { configurable: true, value: clipboard });
  try {
    const client = fakeClient(decidedRecord());
    client.deliveryView = heldView({ text: 'THE RESULT' });
    await openWindow(client);
    await selectAction('copy-text');
    await click(submitButton());
    await settle();
    assert.deepEqual(copied, ['THE RESULT']);
    has(deliveryBar()?.querySelector('.decision-delivery-copied')?.textContent, 'decision.delivery.copied');
    assert.equal(banner()?.getAttribute('data-delivery-state'), 'waiting', 'the delivery is unchanged');
    assert.deepEqual(client.deliveryCalls, [], 'no server call');
    await settle(3_200);
    assert.equal(deliveryBar()?.querySelector('.decision-delivery-copied') === null, true, 'the confirmation goes after a few seconds');
    refuse = true;
    await click(submitButton());
    await settle();
    has(deliveryBar()?.querySelector('.decision-delivery-copied')?.textContent, 'decision.delivery.copyFailed');
    assert.equal(banner()?.getAttribute('data-delivery-state'), 'waiting');
  } finally {
    if (before === undefined) delete owner.clipboard;
    else Object.defineProperty(owner, 'clipboard', before);
  }
});

// ---- FR-DEC-013: Decide again, and a request replaced by a new one ---------------------------------------------------

const deliveredRecord = (fields: Partial<DecisionRecord> = {}) => decidedRecord({
  deliveryState: 'delivered', deliveredAt: '2026-12-02T03:06:00.000Z', deliveredText: 'TYPED TEXT', ...fields,
});
const decideAgain = () => document.querySelector('.decision-summary button.decision-decide-again') as HTMLButtonElement | null;

test('FR-DEC-013 AC-1: Decide again is offered only for a decided request whose delivery was delivered or recorded', () => {
  assert.equal(model.offersDecideAgain(deliveredRecord()), true);
  assert.equal(model.offersDecideAgain(deliveredRecord({ deliveryState: 'recorded' })), true);
  for (const deliveryState of ['waiting', 'failed', 'none']) {
    assert.equal(model.offersDecideAgain(deliveredRecord({ deliveryState })), false, deliveryState);
  }
  for (const status of ['pending', 'cancelled', 'dismissed', 'superseded'] as const) {
    assert.equal(model.offersDecideAgain(deliveredRecord({ status })), false, status);
  }
});

test('FR-DEC-013 AC-1 AC-2: a delivered request offers Decide again with the note, and its Decide sends a correction with expectedRevision', async () => {
  const client = fakeClient(deliveredRecord());
  client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', deliveredAt: '2026-12-02T03:06:00.000Z', text: 'TYPED TEXT' });
  await openWindow(client);
  assert.ok(decideAgain(), 'Decide again is offered');
  has(summary()?.textContent, 'decision.correction.note');
  has(decideAgain()?.textContent, 'decision.correction.decideAgain');
  assert.equal(decide(document), null, 'read-only until Decide again is pressed');
  assert.equal(inputOf(option(document, 1, 'b'))?.disabled, true);
  await click(decideAgain());
  assert.ok(decide(document), 'the choices open again with Decide');
  assert.equal(inputOf(option(document, 1, 'b'))?.disabled, false);
  assert.deepEqual(checkedKeys(document).slice(0, 2), ['a', 'p'], 'the correction starts from the earlier answers');
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  assert.deepEqual(checkedKeys(document).slice(0, 1), ['b']);
  assert.equal(client.drafts.length, 0, 'the earlier decision stays the draft until the correction is sent');
  client.submitAnswer = async () => {
    client.current = deliveredRecord({
      revision: 2, decidedAt: '2026-12-02T03:09:00.000Z', deliveryState: 'waiting', deliveredAt: null, deliveredText: null,
      answers: [answerRow(1, { selectedOptionKeys: ['b'], revision: 2 }), ...fullDraft().slice(1).map((answer) => ({ ...answer, revision: 2 }))],
    });
    return { ok: true, decision: structuredClone(client.current) };
  };
  await click(decide(document));
  assert.equal(client.submits.length, 1);
  assert.equal(client.submits[0].expectedRevision, 1, 'the revision the screen read');
  assert.deepEqual(client.submits[0].answers.map((answer) => answer.selectedOptionKeys.join(',')), ['b', 'p', '', 'x']);
  assert.equal(decide(document), null, 'read-only again once corrected');
  assert.equal(document.querySelector('.decision-elsewhere'), null, 'this screen made the correction');
});

test('FR-DEC-013 AC-1: Keep the earlier decision leaves the correction and puts the earlier answers back', async () => {
  const client = fakeClient(deliveredRecord({ deliveryState: 'recorded' }));
  client.deliveryView = deliveryOf({ state: 'recorded', targetSessionKey: 'k-api', text: null });
  await openWindow(client);
  await click(decideAgain());
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  assert.deepEqual(checkedKeys(document).slice(0, 1), ['b'], 'the correction took the change');
  await click(document.querySelector('.decision-summary button.decision-correction-keep'));
  assert.equal(decide(document), null);
  assert.ok(decideAgain(), 'Decide again is offered again');
  assert.deepEqual(checkedKeys(document).slice(0, 2), ['a', 'p']);
  assert.equal(client.submits.length, 0);
});

test('FR-DEC-013 AC-1: a delivery still waiting or failed, and a replaced request, offer no Decide again', async () => {
  for (const [fields, state] of [[{ deliveryState: 'waiting' }, 'waiting'], [{ deliveryState: 'failed', deliveryFailureCode: 'PASTE_NOT_ACCEPTED' }, 'failed']] as const) {
    const client = fakeClient(decidedRecord(fields));
    client.deliveryView = deliveryOf({ state, targetSessionKey: 'k-api' });
    const { cleanup } = await openWindow(client);
    assert.equal(decideAgain(), null, state);
    await cleanup();
  }
  const client = fakeClient(record({ status: 'superseded', replacedBy: 'DR-0043' }));
  await openWindow(client);
  assert.equal(decideAgain(), null, 'superseded');
});

test('FR-DEC-013 AC-2: a correction that lost to another screen shows the decision that won, read-only', async () => {
  const client = fakeClient(deliveredRecord());
  client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', text: 'TYPED TEXT' });
  await openWindow(client);
  await click(decideAgain());
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  const winner = deliveredRecord({
    revision: 2, decidedAt: '2026-12-02T03:08:00.000Z', deliveryState: 'waiting',
    answers: [answerRow(1, { selectedOptionKeys: ['c'], revision: 2 }), ...fullDraft().slice(1).map((answer) => ({ ...answer, revision: 2 }))],
  });
  client.submitAnswer = async () => ({ ok: false, code: 'DECISION_STATE_CONFLICT', message: 'conflict', decision: structuredClone(winner) });
  await click(decide(document));
  assert.equal(decide(document), null, 'read-only');
  assert.deepEqual(checkedKeys(document).slice(0, 1), ['c'], 'the winning correction is shown');
  // FR-DEC-007 AC-12 AC-16: the request is decided, so the error of Decide shows in the delivery bar that holds the bottom row.
  assert.equal(document.querySelector('.decision-delivery-bar .decision-error')?.textContent, 'conflict', 'the user is told the correction was not taken');
});

test('FR-DEC-007 AC-1 FR-DEC-013 AC-3: while deciding again the summary shows the server-built preview of the correction it will type', async () => {
  const client = fakeClient(deliveredRecord());
  client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', deliveredAt: '2026-12-02T03:06:00.000Z', text: 'TYPED TEXT' });
  await openWindow(client);
  await click(decideAgain());
  assert.equal(summary()?.querySelector('.decision-preview')?.textContent ?? null, CORRECTION_PREVIEW, 'the preview of the correction as it starts');
  client.correctionPreviewText = CORRECTION_PREVIEW + ' after the change';
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  await settle();
  assert.equal(summary()?.querySelector('.decision-preview-unavailable'), null, 'the summary before Decide of a correction shows what will be typed');
  assert.equal(summary()?.querySelector('.decision-preview')?.textContent ?? null, CORRECTION_PREVIEW + ' after the change', 'the preview follows the change');
  const last = client.correctionPreviews[client.correctionPreviews.length - 1];
  assert.equal(last.expectedRevision, 1, 'the revision being corrected');
  assert.deepEqual(last.answers.map((answer) => answer.selectedOptionKeys.join(',')), ['b', 'p', '', 'x'], 'the whole correction is previewed');
  assert.equal(client.drafts.length, 0, 'a preview is no draft save');
  await click(document.querySelector('.decision-summary button.decision-correction-keep'));
  assert.equal(summary()?.querySelector('.decision-preview')?.textContent ?? null, 'TYPED TEXT', 'Keep the earlier decision shows the text typed before');
});

test('FR-DEC-007 AC-6 FR-DEC-013 AC-3: the HTTP client asks the correction preview through POST /api/decisions/:id/correction-preview with the JWT', async () => {
  const { decisionApi } = await import('../../src/services/api.ts');
  const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
  const replies: Response[] = [];
  const originalFetch = globalThis.fetch;
  view().localStorage.setItem('cws_auth_token', 'jwt-for-decisions');
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), auth: new Headers(init?.headers).get('Authorization') });
    return replies.shift()!;
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  try {
    const body = { answers: [], uiLang: 'en', expectedRevision: 1 };
    replies.push(json(200, { previewText: 'PREVIEW' }));
    replies.push(json(409, { error: { code: 'DECISION_STATE_CONFLICT', message: 'decision request DR-0042 is decided' }, decision: decidedRecord() }));
    assert.deepEqual(await decisionApi.correctionPreview('DR-0042', body), { ok: true, previewText: 'PREVIEW' });
    const refused = await decisionApi.correctionPreview('DR-0042', body);
    assert.equal(refused.ok, false);
    assert.equal(refused.ok ? '' : refused.code, 'DECISION_STATE_CONFLICT');
    assert.deepEqual(calls.map((call) => [call.method, call.url, call.body, call.auth]), [
      ['POST', '/api/decisions/DR-0042/correction-preview', body, 'Bearer jwt-for-decisions'],
      ['POST', '/api/decisions/DR-0042/correction-preview', body, 'Bearer jwt-for-decisions'],
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    view().localStorage.removeItem('cws_auth_token');
  }
});

test('FR-DEC-007 AC-19 AC-21: the picker goes away with the delivery that offered it, and a new delivery starts from its own preselection', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = heldView({ elapsedMs: 1000 });
  client.sessions = [session('k-1')];
  await openWindow(client);
  await selectAction('choose-session');
  assert.ok(picker(), 'opened by the selection');
  client.current = deliveredRecord();
  client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', deliveredAt: '2026-12-02T03:06:00.000Z', text: 'TYPED TEXT', actions: [] });
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.ok(picker() === null, 'the delivery got through on its own, the picker went away');
  view().localStorage.removeItem(DELIVERY_ACTION_KEY);
  await click(decideAgain());
  client.submitAnswer = async () => {
    client.current = deliveredRecord({ revision: 2, decidedAt: '2026-12-02T03:09:00.000Z', deliveryState: 'waiting', deliveredAt: null, deliveredText: null,
      answers: fullDraft().map((answer) => ({ ...answer, revision: 2 })) });
    client.deliveryView = heldView({ elapsedMs: 0 });
    return { ok: true, decision: structuredClone(client.current) };
  };
  await click(decide(document));
  await settle();
  assert.equal(client.submits.length, 1);
  assert.equal(banner()?.getAttribute('data-delivery-state'), 'waiting');
  assert.equal(boxSelected(), '', 'nothing remembered and under a minute: nothing selected');
  assert.equal(picker() === null, true, 'the requester session is alive and nothing asked for another one');
  await selectAction('choose-session');
  assert.ok(picker(), 'selected again for this delivery, the picker opens');
});

test('FR-DEC-007 AC-4 AC-19: a reread does not change the session the user picked in the open picker', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = pasteOffView({ elapsedMs: 1000 });
  client.sessions = [session('k-1', { cwd: '/work', agentKind: 'claude' }), session('k-2', { cwd: '/work', agentKind: 'claude' }), session('k-3')];
  await openWindow(client);
  assert.equal(pickerChecked(), null, 'two sessions meet the first rule: nothing preselected');
  await click(picker()?.querySelector('[data-target-session="k-3"] input'));
  assert.equal(pickerChecked(), 'k-3', 'the user picked k-3');
  client.sessions = [session('k-1', { cwd: '/work', agentKind: 'claude' }), session('k-3')];
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(pickerChecked(), 'k-3', 'the reread keeps the pick although k-1 is now the one preselection');
  await click(submitButton());
  assert.deepEqual(client.deliveryCalls, [{ id: 'DR-0042', action: 'choose-session', sessionKey: 'k-3' }], 'the result goes to the session the user picked');
});

test('FR-DEC-007 AC-4 AC-19: when the session the user picked closes, the picker selects nothing rather than another session', async () => {
  const client = fakeClient(decidedRecord());
  client.deliveryView = pasteOffView({ elapsedMs: 1000 });
  client.sessions = [session('k-1', { cwd: '/work', agentKind: 'claude' }), session('k-3')];
  await openWindow(client);
  assert.equal(pickerChecked(), 'k-1', 'the one session meeting the first rule is preselected');
  await click(picker()?.querySelector('[data-target-session="k-3"] input'));
  client.sessions = [session('k-1', { cwd: '/work', agentKind: 'claude' })];
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(pickerChecked(), null, 'the picked session is gone; nothing else is chosen for the user');
  assert.equal(submitButton()?.disabled, true);
});

test('FR-DEC-013 AC-4: a replaced request says so and links to the request that replaced it', async () => {
  const client = fakeClient(record({ status: 'superseded', replacedBy: 'DR-0043' }));
  await openWindow(client);
  const notice = document.querySelector('.decision-replaced');
  assert.ok(notice, 'the replaced notice is shown');
  has(notice?.textContent, 'decision.replaced.notice');
  assert.ok(notice?.textContent?.includes(fill('decision.replaced.open', { id: 'DR-0043' })), notice?.textContent ?? '');
  assert.equal(decide(document), null, 'a replaced request is read-only');
  await click(notice?.querySelector('button.decision-replaced-open'));
  assert.ok(store.openDecisionIds().includes('DR-0043'), 'the link opens the new request');
});

test('FR-DEC-013 AC-6: a request that replaces another opens with nothing chosen and nothing written', async () => {
  const client = fakeClient(record({ id: 'DR-0043', replacesId: 'DR-0042', draft: [] }));
  await openWindow(client);
  assert.deepEqual(checkedKeys(document), []);
  assert.deepEqual([...document.querySelectorAll('textarea')].map((field) => (field as HTMLTextAreaElement).value).filter((value) => value !== ''), []);
});

// ---- FR-DEC-014: Fill with recommendations, the table of contents, collapsed cards and keyboard shortcuts -------------

/** Seven items, so the table of contents shows: recommended options on 1, 2, 3, 6 and 7, none on 4, a text item at 5. */
const longRequest = {
  title: 'Release plan',
  lang: 'en',
  items: [
    { key: 'channel', type: 'single', title: 'Release channel', options: [{ key: 'a', label: 'Stable', recommended: true }, { key: 'b', label: 'Beta' }] },
    { key: 'notes', type: 'single', title: 'Release notes', options: [{ key: 'a', label: 'Short' }, { key: 'b', label: 'Long', recommended: true }] },
    { key: 'targets', type: 'multiple', title: 'Targets', max: 2, options: [{ key: 'p', label: 'Linux', recommended: true }, { key: 't', label: 'Windows', recommended: true }, { key: 'd', label: 'macOS' }] },
    { key: 'owner', type: 'single', title: 'Owner', options: [{ key: 'x', label: 'Me' }, { key: 'y', label: 'You' }] },
    { key: 'tagline', type: 'text', title: 'Tagline' },
    { key: 'date', type: 'single', title: 'Date', options: [{ key: 'x', label: 'Today', recommended: true }, { key: 'y', label: 'Tomorrow' }] },
    { key: 'freeze', type: 'single', title: 'Freeze', options: [{ key: 'x', label: 'Yes', recommended: true }, { key: 'y', label: 'No' }] },
  ],
};
const longForms = longRequest.items.map((item) => item.type) as DecisionRecord['formTypes'];
const longRow = (itemNo: number, fields: Partial<Answer>): Answer => ({ ...answerRow(1, {}), itemNo, formType: longForms[itemNo - 1], ...fields });
const longRecord = (fields: Partial<DecisionRecord> = {}) => record({ title: 'Release plan', formTypes: longForms, request: structuredClone(longRequest), ...fields });
const fillButton = () => document.querySelector('.decision-summary button.decision-fill-recommended') as HTMLButtonElement | null;
const toc = () => document.querySelector('.decision-toc');
const tocStates = () => [...(toc()?.querySelectorAll('[data-toc-item]') ?? [])].map((entry) => entry.getAttribute('data-toc-item') + ':' + entry.getAttribute('data-toc-state'));
const collapsed = (itemNo: number) => card(document, itemNo)?.getAttribute('data-collapsed') === 'true';
/** The last answer of each item the drafts sent, as itemNo:keys:via. */
const draftedAnswers = (client: FakeClient) => {
  const last = new Map<number, DecisionAnswerInput>();
  for (const draft of client.drafts) for (const answer of draft.answers) last.set(answer.itemNo, answer);
  return [...last.values()].sort((a, b) => a.itemNo - b.itemNo).map((answer) => answer.itemNo + ':' + answer.selectedOptionKeys.join(',') + ':' + answer.via);
};

async function press(target: Element | null | undefined, key: string, mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean } = {}) {
  assert.ok(target, 'nothing to press a key on');
  const win = target.ownerDocument.defaultView as View;
  const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
  await act(async () => { target.dispatchEvent(event); });
  await settle();
  return event.defaultPrevented;
}
async function focus(element: Element | null | undefined) {
  assert.ok(element, 'nothing to focus');
  await act(async () => { (element as HTMLElement).focus(); });
}
const focusedItem = () => document.activeElement?.closest('[data-decision-item]')?.getAttribute('data-decision-item') ?? null;

test('FR-DEC-014 AC-1: Fill with recommendations fills only unanswered items with their recommended options, marked as filled', () => {
  const doc = model.readDecisionDocument(longRequest);
  const empty = model.EMPTY_CHOICE;
  const choices = [
    empty,
    { ...empty, selected: ['a'] },
    empty,
    empty,
    empty,
    { ...empty, later: true },
    { ...empty, other: true, otherText: '' },
  ];
  const filled = model.fillWithRecommendations(doc, choices);
  assert.deepEqual(filled.filled, [1, 3]);
  assert.deepEqual(filled.choices.map((choice) => choice.selected.join(',') + (choice.recommendedFill ? ':filled' : '')), ['a:filled', 'a', 'p,t:filled', '', '', '', '']);
  assert.equal(filled.choices[1], choices[1], 'an item the user chose is left as it is');
  assert.equal(filled.choices[5], choices[5], 'Decide later is left as it is');
  assert.equal(filled.choices[6], choices[6], 'Write my own chosen but empty is the user choice too');
  assert.equal(filled.choices[3], choices[3], 'an item with no recommended option stays unanswered');
  assert.equal(filled.choices[4], choices[4], 'a text item is never filled');
});

test('FR-DEC-014 AC-1: a fill keeps the note, respects max, and leaves a multiple item the user began below its min', () => {
  const doc = model.readDecisionDocument({ title: 't', items: [
    { key: 'm', type: 'multiple', title: 'M', max: 1, options: [{ key: 'p', label: 'P', recommended: true }, { key: 't', label: 'T', recommended: true }] },
    { key: 'n', type: 'multiple', title: 'N', min: 2, options: [{ key: 'p', label: 'P', recommended: true }, { key: 't', label: 'T', recommended: true }, { key: 'd', label: 'D' }] },
  ] });
  const begun = { ...model.EMPTY_CHOICE, selected: ['d'] };
  const filled = model.fillWithRecommendations(doc, [{ ...model.EMPTY_CHOICE, note: 'keep me' }, begun]);
  assert.deepEqual(filled.filled, [1]);
  assert.deepEqual(filled.choices[0].selected, ['p'], 'no more than max');
  assert.equal(filled.choices[0].note, 'keep me');
  assert.equal(filled.choices[1], begun);
});

test('FR-DEC-014 AC-1: a filled answer is stored with via recommended-fill and reads back filled; changing it makes it the user answer', () => {
  const doc = model.readDecisionDocument(longRequest);
  const filled = model.fillWithRecommendations(doc, doc.items.map(() => model.EMPTY_CHOICE)).choices;
  const answer = model.answerOf(doc.items[0], filled[0]);
  assert.equal(answer.via, 'recommended-fill');
  assert.deepEqual(answer.selectedOptionKeys, ['a']);
  const back = model.choicesFromAnswers(doc, [longRow(1, { selectedOptionKeys: ['a'], via: 'recommended-fill' })]);
  assert.equal(back[0].recommendedFill, true);
  assert.equal(model.answerOf(doc.items[0], model.pickOption(doc.items[0], filled[0], 'b')).via, 'user');
  assert.equal(model.answerOf(doc.items[0], model.pickOption(doc.items[0], filled[0], 'a')).via, 'user', 'choosing it again is the user choice');
  assert.equal(model.answerOf(doc.items[2], model.pickOther(doc.items[2], filled[2])).via, 'user');
  assert.equal(model.answerOf(doc.items[0], model.pickLater(filled[0])).via, 'deferred');
  assert.equal(model.answerOf(doc.items[0], { ...filled[0], note: 'a note' }).via, 'recommended-fill', 'a note does not change the choice');
});

test('FR-DEC-014 AC-1: the Fill button fills the unanswered items, marks their cards and saves them as recommended-fill, leaving the user choices', async () => {
  const client = fakeClient(longRecord({ draft: [longRow(2, { selectedOptionKeys: ['a'] }), longRow(6, { via: 'deferred' })] }));
  await openWindow(client);
  assert.ok(fillButton(), 'Fill with recommendations is offered');
  has(fillButton()?.textContent, 'decision.summary.fillRecommended');
  await click(fillButton());
  assert.deepEqual(draftedAnswers(client), ['1:a:recommended-fill', '3:p,t:recommended-fill', '7:x:recommended-fill'], 'only the unanswered items with a recommendation are filled');
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((no) => card(document, no)?.getAttribute('data-recommended-fill') ?? '-'), ['true', '-', 'true', '-', '-', '-', 'true']);
  has(card(document, 1)?.textContent, 'decision.item.recommendedFill');
  assert.ok(card(document, 1)?.textContent?.includes('Stable'), 'the folded line shows the filled option');
  assert.ok(card(document, 2)?.textContent?.includes('Short'), 'the user choice of item 2 stays');
  has(card(document, 6)?.textContent, 'decision.option.decideLater');
  assert.deepEqual(checkedKeys(card(document, 4)!), [], 'no recommendation, nothing filled');
  assert.equal(fillButton(), null, 'nothing is left to fill');
  await click(card(document, 1)?.querySelector('button.decision-item-change'));
  assert.deepEqual(checkedKeys(card(document, 1)!), ['a'], 'the filled card opens with the recommended option chosen');
  await focus(inputOf(option(document, 1, 'b')));
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  assert.equal(card(document, 1)?.getAttribute('data-recommended-fill'), null, 'a changed answer is the user answer');
  assert.deepEqual(draftedAnswers(client).slice(0, 1), ['1:b:user']);
});

test('FR-DEC-014 AC-1: a read-only request offers no Fill with recommendations', async () => {
  const client = fakeClient(decidedRecord({ answers: [], draft: [] }));
  await openWindow(client);
  assert.equal(fillButton(), null);
});

test('FR-DEC-014 AC-2: Decide sends the filled items as recommended-fill and the items the user chose as user', async () => {
  const client = fakeClient(record({ draft: [answerRow(2, { selectedOptionKeys: ['p'] }), answerRow(3, { text: 'Signed out' }), answerRow(4, { selectedOptionKeys: ['x'] })] }));
  await openWindow(client);
  await click(fillButton());
  await click(decide(document));
  assert.equal(client.submits.length, 1);
  assert.deepEqual(client.submits[0].answers.map((answer) => answer.itemNo + ':' + answer.via), ['1:recommended-fill', '2:user', '3:user', '4:user']);
});

test('FR-DEC-014 AC-3: a request with fewer than six items shows no table of contents and keeps chosen cards open', async () => {
  const client = fakeClient(record({ draft: fullDraft() }));
  await openWindow(client);
  assert.equal(toc(), null);
  assert.deepEqual([1, 2, 3, 4].map(collapsed), [false, false, false, false]);
});

test('FR-DEC-014 AC-3: six or more items show a table of contents with progress, and chosen cards fold to one line', async () => {
  const client = fakeClient(longRecord({ draft: [longRow(2, { selectedOptionKeys: ['b'] }), longRow(6, { via: 'deferred' })] }));
  await openWindow(client);
  assert.ok(toc(), 'the table of contents is shown');
  assert.ok(toc()?.textContent?.includes(fill('decision.summary.progress', { decided: 2, total: 7 })), toc()?.textContent ?? '');
  const bar = toc()?.querySelector('[role="progressbar"]');
  assert.equal(bar?.getAttribute('aria-valuenow'), '2');
  assert.equal(bar?.getAttribute('aria-valuemax'), '7');
  assert.deepEqual(tocStates(), ['1:open', '2:done', '3:open', '4:open', '5:open', '6:done', '7:open']);
  assert.ok(toc()?.textContent?.includes('Release notes'), 'entries name the items');
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(collapsed), [false, true, false, false, false, true, false]);
  assert.equal(card(document, 2)?.querySelectorAll('input, textarea').length, 0, 'a folded card is one line, without its options');
  assert.ok(card(document, 2)?.textContent?.includes('Release notes'));
  assert.ok(card(document, 2)?.textContent?.includes('Long'), 'the folded line shows the answer');
  has(card(document, 6)?.textContent, 'decision.option.decideLater');
});

test('FR-DEC-014 AC-3: five items show no table of contents and six do, folding their chosen cards', async () => {
  for (const [count, shown] of [[5, false], [6, true]] as const) {
    const items = longRequest.items.slice(0, count);
    const client = fakeClient(longRecord({ formTypes: longForms.slice(0, count), request: { ...structuredClone(longRequest), items: structuredClone(items) }, draft: [longRow(2, { selectedOptionKeys: ['b'] })] }));
    const { cleanup } = await openWindow(client);
    assert.equal(toc() !== null, shown, count + ' items');
    assert.equal(collapsed(2), shown, count + ' items: the chosen card folds only with the table of contents');
    await cleanup();
  }
});

test('FR-DEC-014 AC-3: Change opens a folded card, a card being answered stays open, and it folds once the user moves on', async () => {
  const client = fakeClient(longRecord({ draft: [longRow(2, { selectedOptionKeys: ['b'] })] }));
  await openWindow(client);
  const change = card(document, 2)?.querySelector('button.decision-item-change');
  has(change?.textContent, 'decision.item.change');
  await click(change);
  assert.equal(collapsed(2), false);
  assert.ok(inputOf(option(document, 2, 'a')), 'its options are back');
  assert.deepEqual(tocStates()[1], '2:current');
  await focus(inputOf(option(document, 1, 'a')));
  await click(option(document, 1, 'a')?.querySelector('.decision-option-label'));
  assert.equal(collapsed(1), false, 'the card just answered stays open');
  assert.equal(collapsed(2), true, 'the card left behind folds');
  await click(toc()?.querySelector('[data-toc-item="4"]'));
  assert.equal(collapsed(1), true);
  assert.equal(focusedItem(), '4', 'the entry moves to its card');
});

test('FR-DEC-014 AC-4: J, K and Alt+Up or Down move between items, N to the next unanswered one', async () => {
  const client = fakeClient(record({ draft: [answerRow(2, { selectedOptionKeys: ['p'] })] }));
  await openWindow(client);
  await focus(card(document, 1));
  assert.equal(await press(card(document, 1), 'j'), true, 'a handled key is not passed on');
  assert.equal(focusedItem(), '2');
  await press(document.activeElement, 'k');
  assert.equal(focusedItem(), '1');
  await press(document.activeElement, 'ArrowDown', { altKey: true });
  assert.equal(focusedItem(), '2');
  await press(document.activeElement, 'ArrowUp', { altKey: true });
  assert.equal(focusedItem(), '1');
  await press(document.activeElement, 'n');
  assert.equal(focusedItem(), '3', 'item 2 is answered, so N skips it');
});

test('FR-DEC-014 AC-4: 1 to 9 choose that option of the item with focus, but inside a text field they are typed', async () => {
  const client = fakeClient();
  await openWindow(client);
  await focus(card(document, 1));
  await press(card(document, 1), '2');
  assert.deepEqual(checkedKeys(card(document, 1)!), ['b']);
  assert.deepEqual(draftedAnswers(client), ['1:b:user']);
  const note = card(document, 1)?.querySelector('textarea.decision-item-note');
  await focus(note);
  assert.equal(await press(note, '1'), false, 'the digit is left to the text field');
  assert.equal(await press(note, 'j'), false);
  assert.equal(document.activeElement === note, true, 'J inside a text field does not move');
  assert.deepEqual(checkedKeys(card(document, 1)!), ['b']);
  assert.equal(client.drafts.length, 1);
});

test('FR-DEC-014 AC-4: Ctrl or Cmd+Enter decides, even from a text field, and Esc closes the window', async () => {
  const closes: string[] = [];
  const client = fakeClient(record({ draft: fullDraft() }));
  await render(h(DecisionWindow, { id: 'DR-0042', surface: 'page', client, onClose: () => { closes.push('closed'); } }));
  const note = card(document, 1)?.querySelector('textarea.decision-item-note');
  await focus(note);
  assert.equal(await press(note, 'Enter', { ctrlKey: true }), true);
  assert.equal(client.submits.length, 1);
  await press(card(document, 2), 'Escape');
  assert.deepEqual(closes, ['closed']);
});

test('FR-DEC-014 AC-4: Ctrl+Enter with an item still empty submits nothing and moves to that item', async () => {
  const client = fakeClient(record({ draft: [answerRow(1, { selectedOptionKeys: ['a'] })] }));
  await openWindow(client);
  await focus(card(document, 1));
  await press(card(document, 1), 'Enter', { ctrlKey: true });
  assert.equal(client.submits.length, 0);
  assert.equal(focusedItem(), '2', 'the first empty item');
});

test('FR-DEC-014 AC-4: with the focus on an option of a card, J moves on and a digit picks in that card', async () => {
  const client = fakeClient();
  await openWindow(client);
  await focus(inputOf(option(document, 1, 'a')));
  await press(document.activeElement, '2');
  assert.deepEqual(checkedKeys(card(document, 1)!), ['b']);
  await focus(inputOf(option(document, 1, 'b')));
  await press(document.activeElement, 'j');
  assert.equal(focusedItem(), '2');
  await focus(inputOf(option(document, 2, 'p')));
  await press(document.activeElement, '3');
  assert.deepEqual(checkedKeys(card(document, 2)!), ['d'], 'the digit counts in the card with focus');
});

test('FR-DEC-014 AC-4: Cmd+Enter decides too', async () => {
  const client = fakeClient(record({ draft: fullDraft() }));
  await openWindow(client);
  await focus(card(document, 1));
  await press(card(document, 1), 'Enter', { metaKey: true });
  assert.equal(client.submits.length, 1);
});

test('FR-DEC-014 AC-5: with the focus outside the decision window its keys are left to the rest of the app', async () => {
  const closes: string[] = [];
  const client = fakeClient(record({ draft: fullDraft() }));
  await render(h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: () => { closes.push('closed'); } }));
  const outside = document.createElement('button');
  document.body.appendChild(outside);
  try {
    await focus(outside);
    const passedOn = [] as boolean[];
    passedOn.push(await press(outside, 'j'));
    passedOn.push(await press(outside, '2'));
    passedOn.push(await press(outside, 'n'));
    passedOn.push(await press(outside, 'ArrowDown', { altKey: true }));
    passedOn.push(await press(outside, 'Enter', { ctrlKey: true }));
    passedOn.push(await press(outside, 'Escape'));
    assert.deepEqual(passedOn, [false, false, false, false, false, false], 'no key was taken from the app');
    assert.equal(document.activeElement === outside, true, 'the focus stays outside');
    assert.equal(client.submits.length, 0);
    assert.equal(client.drafts.length, 0);
    assert.deepEqual(closes, []);
  } finally {
    outside.remove();
  }
});

test('FR-DEC-014 AC-4: with the focus on the window itself, outside any card, the shortcuts still act', async () => {
  const closes: string[] = [];
  const client = fakeClient();
  await render(h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: () => { closes.push('closed'); } }));
  const surface = document.querySelector('.window-dialog-surface');
  assert.ok(surface, 'the window dialog surface is drawn');
  await focus(surface);
  assert.equal(await press(surface, 'j'), true);
  assert.equal(focusedItem(), '1', 'J from the window goes to the first item');
  await focus(surface);
  await press(surface, 'Escape');
  assert.deepEqual(closes, ['closed']);
});

test('FR-DEC-014 AC-4: Esc closes the window the way its close button does, keeping where the window was', async () => {
  const closes: string[] = [];
  const client = fakeClient();
  await render(h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: () => { closes.push('closed'); } }));
  await focus(card(document, 1));
  await press(card(document, 1), 'Escape');
  assert.deepEqual(closes, ['closed']);
  const storage = view().localStorage;
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? '');
  assert.ok(keys.some((key) => key.includes('decision-window-DR-0042')), 'the window geometry was saved as on close: ' + keys.join(','));
});

test('FR-DEC-014 AC-1 AC-4: after Fill with recommendations the focus stays in the window, on the first item still empty', async () => {
  const client = fakeClient(longRecord({ draft: [longRow(2, { selectedOptionKeys: ['a'] })] }));
  await openWindow(client);
  await focus(fillButton());
  await click(fillButton());
  assert.equal(focusedItem(), '4', 'item 4 has no recommendation and is still empty');
  await press(document.activeElement, 'n');
  assert.equal(focusedItem(), '5', 'the shortcuts keep working');
});

test('FR-DEC-014 AC-1 AC-4: when the fill answers every item the focus goes to Decide', async () => {
  const client = fakeClient(record({ draft: [answerRow(2, { selectedOptionKeys: ['p'] }), answerRow(3, { text: 'Bye' }), answerRow(4, { selectedOptionKeys: ['x'] })] }));
  await openWindow(client);
  await focus(fillButton());
  await click(fillButton());
  assert.equal(document.activeElement === decide(document), true, 'Decide has the focus');
});

test('FR-DEC-008 AC-6: a request opened instead of the list offers All requests, which opens the list; one opened another way does not', async () => {
  const listModel = await import('../../src/components/decision/decisionListModel.ts');
  try {
    listModel.openDecisionList([{ id: 'DR-0042', status: 'pending' } as DecisionListRow]);
    const { cleanup } = await openWindow(fakeClient());
    const link = document.querySelector('.decision-all-requests');
    assert.equal(link?.textContent, msg('decision.window.allRequests'));
    await click(link);
    assert.equal(listModel.isDecisionListOpen(), true, 'the list opens, not the request again');
    assert.equal(store.openDecisionIds().includes('DR-0042'), false);
    await cleanup();
    listModel.closeDecisionList();
    await openWindow(fakeClient());
    assert.ok(document.querySelector('.decision-all-requests') === null, 'a window opened another way has no link');
  } finally {
    listModel.closeDecisionList();
    for (const id of store.openDecisionIds()) store.closeDecision(id);
  }
});

test('FR-DEC-008 AC-6: opening the list while the one pending request already has its window open brings that window forward with All requests; closing it forgets the request', async () => {
  const listModel = await import('../../src/components/decision/decisionListModel.ts');
  const dialogStack = await import('../../src/components/dialog/dialogStack.ts');
  let unregisterOther: () => void = () => undefined;
  try {
    store.openDecision('DR-0042');
    await openWindow(fakeClient());
    assert.ok(document.querySelector('.decision-all-requests') === null, 'opened from a notice: no link yet');
    unregisterOther = dialogStack.registerDialogStackEntry({ token: 'other-window', dialogId: 'other-window', mode: 'modeless' });
    const frontId = () => dialogStack.getDialogStackEntries('modeless').at(-1)?.dialogId ?? '';
    assert.equal(frontId(), 'other-window', 'another window is in front');
    await act(async () => {
      listModel.openDecisionList([{ id: 'DR-0042', status: 'pending' } as DecisionListRow, { id: 'DR-0043', status: 'decided', deliveryState: 'waiting' } as unknown as DecisionListRow]);
    });
    await settle();
    assert.equal(listModel.isDecisionListOpen(), false, 'the list was opened instead as the request');
    assert.equal(frontId(), 'decision-window-DR-0042', 'the open window comes to the front');
    assert.ok(document.querySelector('.decision-all-requests') !== null, 'the window the list opened offers All requests, so the waiting delivery is reachable');
    await act(async () => { store.closeDecision('DR-0042'); });
    assert.equal(listModel.isOpenedInsteadOfList('DR-0042'), false, 'closing the window forgets that it stood for the list');
  } finally {
    unregisterOther();
    listModel.closeDecisionList();
    for (const id of store.openDecisionIds()) store.closeDecision(id);
  }
});

// ---- FR-DEC-012: Explain more per item ---------------------------------------------------------

type DecisionExplanationView = import('../../src/components/decision/decisionModel.ts').DecisionExplanationView;
type DecisionExplanationClient = import('../../src/components/decision/decisionModel.ts').DecisionExplanationClient;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function explanationOf(fields: Partial<DecisionExplanationView> = {}): DecisionExplanationView {
  return {
    id: 'Q1', itemNo: 2, question: 'Why two devices?', state: 'asked', askedAt: minutesAgo(1), deliveryState: 'delivered',
    targetSessionKey: 'k-api', deliveredAt: minutesAgo(1), readAt: null, reasons: [], actions: ['withdraw', 'ask-again'], text: 'prompt', answers: [], ...fields,
  };
}

const answered = (fields: Partial<DecisionExplanationView> = {}) => explanationOf({
  state: 'answered', actions: [], answers: [{ seq: 1, body: 'Two **devices** keep the tests short.', answeredAt: minutesAgo(0), answeredBySessionKey: 'k-api', answeredByAlias: 'api-server' }],
  ...fields,
});

interface ExplainCalls {
  list: DecisionExplanationView[];
  asks: Array<{ id: string; itemNo: number; question: string; uiLang: string; sessionKey?: string }>;
  withdraws: string[];
  acts: Array<{ q: string; action: string; sessionKey?: string }>;
  reads: number;
  askAnswer: (() => ReturnType<DecisionExplanationClient['ask']>) | null;
}

/** The fake client with the explanation calls, recording what the window asks. */
function explainClient(initial: DecisionRecord = record(), list: DecisionExplanationView[] = []): FakeClient & { calls: ExplainCalls } {
  const calls: ExplainCalls = { list, asks: [], withdraws: [], acts: [], reads: 0, askAnswer: null };
  const client = fakeClient(initial) as FakeClient & { calls: ExplainCalls };
  client.calls = calls;
  const reply = async () => ({ ok: true as const, explanations: structuredClone(calls.list) });
  client.explanation = {
    list: reply,
    ask: async (id, itemNo, body) => {
      calls.asks.push({ id, itemNo, question: body.question, uiLang: body.uiLang, ...(body.sessionKey === undefined ? {} : { sessionKey: body.sessionKey }) });
      if (calls.askAnswer) return calls.askAnswer();
      return reply();
    },
    withdraw: async (_id, q) => { calls.withdraws.push(q); return reply(); },
    act: async (_id, q, action, sessionKey) => { calls.acts.push({ q, action, ...(sessionKey === undefined ? {} : { sessionKey }) }); return reply(); },
    markRead: async () => { calls.reads += 1; calls.list = calls.list.map((entry) => ({ ...entry, readAt: entry.readAt ?? new Date().toISOString() })); return reply(); },
  };
  return client;
}

const questionField = (itemNo: number) => card(document, itemNo)?.querySelector('textarea.decision-explain-question') as HTMLTextAreaElement | null;
const explainButton = (itemNo: number) => card(document, itemNo)?.querySelector('button.decision-explain-more') as HTMLButtonElement | null;
const threadLog = (itemNo: number) => card(document, itemNo)?.querySelector('.decision-explain-log');

async function keyIn(element: Element | null | undefined, key: string, shiftKey = false) {
  assert.ok(element, 'no field');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })); });
  await settle();
}

test('FR-DEC-012 AC-13: Explain more is offered only on a pending request', () => {
  assert.deepEqual((['pending', 'decided', 'cancelled', 'dismissed', 'superseded'] as const).map((status) => model.offersExplainMore(status)), [true, false, false, false, false]);
});

test('FR-DEC-012 AC-1: in the question field Enter sends and Shift+Enter adds a line; Ctrl or Cmd+Enter and composing text are left alone', () => {
  const key = (fields: Partial<{ key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean; isComposing: boolean }>) =>
    model.questionKeyIntent({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, ...fields });
  assert.deepEqual([key({}), key({ shiftKey: true }), key({ ctrlKey: true }), key({ metaKey: true }), key({ isComposing: true }), key({ key: 'a' })],
    ['send', 'newline', null, null, null, null]);
});

test('FR-DEC-012 AC-4: a question over 1,000 characters is too long, counted as characters', () => {
  assert.equal(model.DECISION_QUESTION_MAX_CHARS, 1000);
  assert.deepEqual([model.isQuestionTooLong('x'.repeat(1000)), model.isQuestionTooLong('x'.repeat(1001)), model.isQuestionTooLong('😀'.repeat(1000))], [false, true, false]);
});

test('FR-DEC-012 AC-2 AC-9: an item thread lists its questions, keeps one waiting question, and turns late two minutes after delivery without an answer', () => {
  const now = Date.parse('2026-12-02T03:10:00.000Z');
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const list = [answered({ id: 'Q1', itemNo: 2 }), explanationOf({ id: 'Q2', itemNo: 2, deliveredAt: at(1) }), explanationOf({ id: 'Q3', itemNo: 1 })];
  const thread = model.explanationThread(list, 2, now);
  assert.deepEqual([thread.entries.map((entry) => entry.id), thread.waiting?.id, thread.canAsk, thread.late], [['Q1', 'Q2'], 'Q2', false, false]);
  assert.equal(model.explanationThread(list, 2, now + 60_000).late, true, 'two minutes after delivery');
  assert.equal(model.explanationThread([explanationOf({ deliveryState: 'waiting', deliveredAt: null })], 2, now + 10 * 60_000).late, false, 'a question not delivered is not late');
  assert.deepEqual([model.explanationThread([answered()], 2, now).canAsk, model.explanationThread([], 3, now).canAsk], [true, true]);
});

test('FR-DEC-012 AC-7 AC-8 AC-11: unread items, waiting items and newly arrived answers are read from the explanations', () => {
  const list = [answered({ id: 'Q1', itemNo: 2 }), answered({ id: 'Q2', itemNo: 4, readAt: minutesAgo(0) }), explanationOf({ id: 'Q3', itemNo: 1 }), explanationOf({ id: 'Q4', itemNo: 3, state: 'withdrawn' })];
  assert.deepEqual(model.unreadExplanationItems(list), [2]);
  assert.deepEqual(model.waitingExplanationItems(list), [1]);
  const before = [explanationOf({ id: 'Q1', itemNo: 2 }), answered({ id: 'Q2', itemNo: 4 })];
  const after = [answered({ id: 'Q1', itemNo: 2 }), answered({ id: 'Q2', itemNo: 4 })];
  assert.deepEqual(model.arrivedExplanationItems(before, after), [2]);
  assert.deepEqual(model.arrivedExplanationItems(null, after), [], 'the first read is no arrival');
});

test('FR-DEC-012 AC-8: a list row shows the unread dot and the waiting mark from its counts', () => {
  const unreadRow: DecisionListRow = { id: 'DR-1', title: 't', status: 'pending', unreadAnswers: 1, pendingQuestions: 0 };
  const waitingRow: DecisionListRow = { id: 'DR-1', title: 't', status: 'pending', pendingQuestions: 2 };
  assert.deepEqual(model.decisionRowMarks(unreadRow), { unread: true, waiting: false });
  assert.deepEqual(model.decisionRowMarks(waitingRow), { unread: false, waiting: true });
});

test('FR-DEC-012 AC-2 AC-8 AC-10: the HTTP client asks, lists, withdraws, acts on and marks read the explanations, all with the JWT', async () => {
  const { decisionApi } = await import('../../src/services/api.ts');
  const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
  const originalFetch = globalThis.fetch;
  view().localStorage.setItem('cws_auth_token', 'jwt-for-decisions');
  const list = [explanationOf()];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), auth: new Headers(init?.headers).get('Authorization') });
    return calls.length === 6
      ? new Response(JSON.stringify({ error: { code: 'DECISION_QUESTION_TOO_LONG', message: 'too long' } }), { status: 400, headers: { 'Content-Type': 'application/json' } })
      : new Response(JSON.stringify({ explanations: list }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const client = decisionApi.explanation!;
    assert.deepEqual(await client.list('DR-0042'), { ok: true, explanations: list });
    assert.equal((await client.ask('DR-0042', 2, { question: 'Why?', uiLang: 'en' })).ok, true);
    assert.equal((await client.withdraw('DR-0042', 'Q1')).ok, true);
    assert.equal((await client.act('DR-0042', 'Q1', 'choose-session', 'k-2')).ok, true);
    assert.equal((await client.markRead('DR-0042')).ok, true);
    const refused = await client.ask('DR-0042', 1, { question: 'x', uiLang: 'en', sessionKey: 'k-2' });
    assert.deepEqual([refused.ok, (refused as { code: string }).code], [false, 'DECISION_QUESTION_TOO_LONG']);
    assert.deepEqual(calls.map((call) => [call.method, call.url, call.body]), [
      ['GET', '/api/decisions/DR-0042/explanations', undefined],
      ['POST', '/api/decisions/DR-0042/items/2/explanations', { question: 'Why?', uiLang: 'en' }],
      ['DELETE', '/api/decisions/DR-0042/explanations/Q1', undefined],
      ['POST', '/api/decisions/DR-0042/explanations/Q1', { action: 'choose-session', sessionKey: 'k-2' }],
      ['POST', '/api/decisions/DR-0042/explanations/read', undefined],
      ['POST', '/api/decisions/DR-0042/items/1/explanations', { question: 'x', uiLang: 'en', sessionKey: 'k-2' }],
    ]);
    assert.equal(calls.every((call) => call.auth === 'Bearer jwt-for-decisions'), true, 'every call carries the JWT');
  } finally {
    globalThis.fetch = originalFetch;
    view().localStorage.removeItem('cws_auth_token');
  }
});

test('FR-DEC-012 AC-1 AC-2 AC-7: every undecided card ends with a question field and Explain more in a polite log; Enter asks, Shift+Enter does not', async () => {
  const client = explainClient();
  await openWindow(client);
  for (const itemNo of [1, 2, 3, 4]) {
    assert.ok(questionField(itemNo), 'item ' + itemNo + ' has a question field');
    assert.equal(explainButton(itemNo)?.textContent, msg('decision.explain.button'));
    assert.equal(explainButton(itemNo)?.disabled, false, 'works with the field empty');
    assert.deepEqual([threadLog(itemNo)?.getAttribute('role'), threadLog(itemNo)?.getAttribute('aria-live')], ['log', 'polite']);
  }
  await type(questionField(2), 'Why two?');
  await keyIn(questionField(2), 'Enter', true);
  assert.equal(client.calls.asks.length, 0, 'Shift+Enter adds a line');
  await keyIn(questionField(2), 'Enter');
  assert.deepEqual(client.calls.asks, [{ id: 'DR-0042', itemNo: 2, question: 'Why two?', uiLang: 'en' }]);
  assert.equal(questionField(2)?.value, '', 'the field is emptied once asked');
  await click(explainButton(3));
  assert.deepEqual(client.calls.asks.at(-1), { id: 'DR-0042', itemNo: 3, question: '', uiLang: 'en' }, 'an empty question asks too');
});

test('FR-DEC-012 AC-4: a question over 1,000 characters is not sent and the card says why', async () => {
  const client = explainClient();
  await openWindow(client);
  await type(questionField(1), 'x'.repeat(1001));
  await click(explainButton(1));
  assert.equal(client.calls.asks.length, 0);
  assert.equal(card(document, 1)?.querySelector('.decision-explain-error')?.textContent, fill('decision.explain.tooLong', { max: 1000 }));
});

test('FR-DEC-012 AC-13: a decided, cancelled, dismissed or superseded request shows no Explain more, but keeps its record of questions', async () => {
  for (const status of ['decided', 'cancelled', 'dismissed', 'superseded'] as const) {
    const client = explainClient(record({ status, revision: status === 'decided' ? 1 : 0 }), [answered()]);
    const shown = await openWindow(client);
    assert.equal(explainButton(2), null, status);
    assert.equal(questionField(2), null, status);
    assert.ok(threadLog(2)?.textContent?.includes('Why two devices?'), status + ': the record stays');
    await shown.cleanup();
  }
});

/** The window under the decisions:changed feed, as App draws it, so a broadcast rereads the open request. */
async function openWithFeed(client: FakeClient, surface: 'window' | 'page' | 'mobile' = 'window') {
  function Harness() {
    useDecisions(client);
    return h(DecisionWindow, { id: 'DR-0042', surface, client, onClose: () => undefined });
  }
  return render(h(Harness));
}

test('FR-DEC-012 AC-7: an answer that arrives shows under its item without a reload and leaves the selections on screen', async () => {
  const client = explainClient(record(), [explanationOf()]);
  await openWithFeed(client);
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  client.calls.list = [answered()];
  await act(async () => { emit('decisions:changed', { id: 'DR-0042', pending: 1 }); });
  await settle();
  assert.ok(card(document, 2)?.querySelector('.decision-explain-answer')?.textContent?.includes('Two devices keep the tests short.'), card(document, 2)?.textContent ?? '');
  assert.deepEqual(checkedKeys(document), ['b'], 'the selection stays');
});

test('FR-DEC-012 AC-8: unread answers are marked read once the request is shown with them', async () => {
  const client = explainClient(record(), [answered()]);
  await openWithFeed(client);
  await settle(50);
  assert.equal(client.calls.reads, 1);
  const listsBefore = client.lists;
  await act(async () => { emit('decisions:changed', { id: 'DR-0042', pending: 1 }); });
  await settle();
  assert.equal(client.lists, listsBefore + 1, 'the feed was read again');
  assert.equal(client.calls.reads, 1, 'nothing unread is left to mark');
});

test('FR-DEC-012 AC-8: the table of contents and the list show the unread dot', async () => {
  const client = explainClient(longRecord(), [answered({ itemNo: 3 })]);
  client.explanation!.markRead = async () => { client.calls.reads += 1; return { ok: true, explanations: structuredClone(client.calls.list) }; };
  await openWindow(client);
  assert.equal(client.calls.reads, 1, 'answers the server still reports unread are not marked again and again');
  const entry = toc()?.querySelector('[data-toc-item="3"]');
  assert.ok(entry?.querySelector('.decision-toc-unread'), entry?.outerHTML ?? 'no toc');
  const { DecisionList } = await import('../../src/components/decision/DecisionList.tsx');
  const rows = [{ id: 'DR-0042', title: 'Login persistence', status: 'pending' as const, unreadAnswers: 1, pendingQuestions: 1, createdAt: '2026-12-02T03:00:00.000Z' }];
  const listed = await render(h(DecisionList, { rows, workspaceId: null, client: { listAll: async () => rows, dismiss: async () => ({ ok: false as const, code: 'X', message: '' }) }, nowMs: Date.parse('2026-12-02T03:05:00.000Z') }));
  assert.ok(listed.container.querySelector('[data-decision-row="DR-0042"] .decision-list-unread'));
  assert.ok(listed.container.querySelector('[data-decision-row="DR-0042"] .decision-list-questions-waiting'));
});

test('FR-DEC-012 AC-9 AC-10: two minutes without an answer shows a late notice with Go to terminal and Ask again; Withdraw withdraws', async () => {
  const goTo: string[] = [];
  const client = explainClient(record(), [explanationOf({ deliveredAt: minutesAgo(3) })]);
  const shown = await render(h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: () => undefined, onGoToTerminal: (key: string) => { goTo.push(key); } }));
  const late = card(document, 2)?.querySelector('.decision-explain-late');
  has(late?.textContent, 'decision.explain.late');
  await click(late?.querySelector('button.decision-explain-go-to-terminal'));
  assert.deepEqual(goTo, ['k-api']);
  await click(late?.querySelector('button.decision-explain-ask-again'));
  assert.deepEqual(client.calls.acts, [{ q: 'Q1', action: 'ask-again' }]);
  await click(card(document, 2)?.querySelector('button[data-explain-action="withdraw"]'));
  assert.deepEqual(client.calls.withdraws, ['Q1']);
  await shown.cleanup();

  await openWindow(explainClient(record(), [explanationOf({ deliveredAt: minutesAgo(1) })]));
  assert.equal(document.querySelector('.decision-explain-late'), null, 'a minute is not late');
});

test('FR-DEC-012 AC-6: a prompt held because bracketed paste is off offers Copy text, Choose another session and Withdraw, not Insert now', async () => {
  const client = explainClient(record(), [explanationOf({ deliveryState: 'waiting', deliveredAt: null, reasons: ['BRACKETED_PASTE_OFF'], actions: ['copy-text', 'choose-session', 'withdraw'] })]);
  await openWindow(client);
  const actions = [...(card(document, 2)?.querySelectorAll('[data-explain-action]') ?? [])].map((button) => button.getAttribute('data-explain-action'));
  assert.deepEqual(actions, ['copy-text', 'choose-session', 'withdraw']);
});

test('FR-DEC-012 AC-5 AC-7: a question the server holds after answering the ask shows its hold and Insert now without a reload', async () => {
  const client = explainClient(record());
  const waitingFields = { deliveryState: 'waiting', deliveredAt: null } as const;
  const replied = hold();
  client.calls.askAnswer = async () => {
    const asked = [explanationOf({ ...waitingFields, reasons: [], actions: ['withdraw'] })];
    // The server holds the prompt after it built this reply, and its broadcast reaches the window first.
    client.calls.list = [explanationOf({ ...waitingFields, reasons: ['AGENT_NOT_FOREGROUND'], actions: ['insert-now', 'copy-text', 'choose-session', 'withdraw'] })];
    emit('decisions:changed', { id: 'DR-0042', pending: 1 });
    await replied.promise;
    return { ok: true as const, explanations: asked };
  };
  await openWithFeed(client);
  await click(explainButton(2));
  replied.release();
  await settle();
  const actions = [...(card(document, 2)?.querySelectorAll('[data-explain-action]') ?? [])].map((button) => button.getAttribute('data-explain-action'));
  assert.deepEqual(actions, ['insert-now', 'copy-text', 'choose-session', 'withdraw'], card(document, 2)?.textContent ?? '');
  has(card(document, 2)?.querySelector('.decision-explain-status')?.textContent, 'decision.explain.status.notDelivered');
});

test('FR-DEC-012 AC-11: while a question waits the summary says so in one line, and Decide proceeds at once', async () => {
  const client = explainClient(record({ draft: fullDraft() }), [explanationOf()]);
  await openWindow(client);
  const notice = summary()?.querySelector('.decision-summary-questions-waiting');
  assert.ok(notice, 'the notice is in the summary');
  assert.equal(notice?.querySelectorAll('button').length, 0, 'no extra button');
  assert.equal(document.querySelector('[role="dialog"][aria-modal="true"]'), null, 'no dialog');
  await click(decide(document));
  assert.equal(client.submits.length, 1, 'Decide proceeds at once');
  assert.equal(confirms.length, 0);
});

test('FR-DEC-012 AC-12: with the requester session gone Explain more opens the target picker without Record only, and asks the chosen session', async () => {
  const client = explainClient(record({ requesterAlive: false }));
  client.sessions = [session('k-other', { cwd: '/work', agentKind: 'claude' })];
  await openWindow(client);
  await type(questionField(1), 'Why?');
  await click(explainButton(1));
  assert.equal(client.calls.asks.length, 0, 'nothing asked before a session is chosen');
  const shown = card(document, 1)?.querySelector('.decision-target-picker');
  assert.ok(shown, 'the picker opens');
  assert.equal(shown?.querySelector('.decision-target-record-only'), null, 'no Record only');
  await click(shown?.querySelector('input[type="radio"]'));
  await click(shown?.querySelector('.decision-target-choose'));
  assert.deepEqual(client.calls.asks, [{ id: 'DR-0042', itemNo: 1, question: 'Why?', uiLang: 'en', sessionKey: 'k-other' }]);
});

test('FR-DEC-012 AC-7 FR-DEC-004 AC-1 SEC-DEC-002 AC-1: an explanation answer renders like the request body: reference keys are chips and raw HTML does not render', async () => {
  const client = explainClient(record({ request: structuredClone(referencedRequest) }), [answered({
    itemNo: 1,
    answers: [{ seq: 1, body: 'Per REF-A the cookie wins.\n\n<img src="x" onerror="globalThis.hacked = 1"><script>globalThis.hacked = 1</script>\n\n| a | b |\n|---|---|\n| 1 | 2 |', answeredAt: minutesAgo(0), answeredBySessionKey: 'k-api', answeredByAlias: 'api-server' }],
  })]);
  await openWindow(client);
  const answer = card(document, 1)?.querySelector('.decision-explain-answer');
  assert.ok(answer, 'the answer is drawn');
  assert.deepEqual([...answer.querySelectorAll('.decision-ref-chip')].map((chip) => chip.getAttribute('data-decision-ref')), ['REF-A']);
  assert.equal(answer.querySelectorAll('img, script').length, 0, 'raw HTML is not rendered');
  assert.equal(answer.querySelectorAll('table').length, 1, 'GFM tables render');
  assert.equal((globalThis as Record<string, unknown>).hacked, undefined);
});

test('FR-DEC-012 AC-7 AC-8 AC-9: in a long request a card with an unread answer or a waiting question does not fold, so its answer and actions show', async () => {
  const client = explainClient(longRecord({ draft: [longRow(3, { selectedOptionKeys: ['p'] }), longRow(4, { selectedOptionKeys: ['a'] })] }), [
    answered({ id: 'Q1', itemNo: 3 }), explanationOf({ id: 'Q2', itemNo: 4 }),
  ]);
  client.explanation!.markRead = async () => ({ ok: true, explanations: structuredClone(client.calls.list) });
  await openWindow(client);
  assert.equal(collapsed(3), false, 'an unread answer keeps the card open');
  assert.ok(card(document, 3)?.querySelector('.decision-explain-answer'));
  assert.equal(collapsed(4), false, 'a waiting question keeps the card open');
  assert.ok(card(document, 4)?.querySelector('[data-explain-action="withdraw"]'));
});

test('FR-DEC-012 AC-8: answers are marked read only while they can be seen: not in a hidden tab, not on another step of the phone view', async () => {
  const doc = document as unknown as { visibilityState: string };
  let hiddenState = 'hidden';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hiddenState });
  try {
    const client = explainClient(record(), [answered()]);
    await openWindow(client);
    assert.equal(client.calls.reads, 0, 'a hidden tab marks nothing');
    hiddenState = 'visible';
    await act(async () => { document.dispatchEvent(new (view().Event)('visibilitychange')); });
    await settle();
    assert.equal(client.calls.reads, 1, 'shown again, the answers are marked read');
    assert.equal(doc.visibilityState, 'visible');
  } finally {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  }
  const phone = explainClient(record(), [answered()]);
  await openWindow(phone, 'mobile');
  assert.equal(phone.calls.reads, 0, 'item 2 is not the step on screen');
});

test('FR-DEC-012 AC-8 IR-DEC-004 AC-4 AC-5: an answer not read is unread whatever its question became, withdrawn or superseded', () => {
  const list = [
    answered({ id: 'Q1', itemNo: 2, state: 'superseded' }),
    answered({ id: 'Q2', itemNo: 3, state: 'withdrawn' }),
    explanationOf({ id: 'Q3', itemNo: 4, state: 'withdrawn' }),
    answered({ id: 'Q4', itemNo: 1, state: 'superseded', readAt: minutesAgo(0) }),
  ];
  assert.deepEqual(model.unreadExplanationItems(list), [2, 3]);
});

test('FR-DEC-012 AC-8: on the phone, answers on two items are marked read once both items were shown', async () => {
  const phone = explainClient(record(), [answered({ id: 'Q1', itemNo: 1 }), answered({ id: 'Q2', itemNo: 2 })]);
  await openWindow(phone, 'mobile');
  assert.equal(phone.calls.reads, 0, 'the answer of item 2 was not shown yet');
  await click(document.querySelector('.decision-mobile-next'));
  assert.equal(phone.calls.reads, 1, 'both answers were shown, so they are marked read');
  assert.equal(document.querySelectorAll('.decision-explain-answer[data-unread="true"]').length, 0);
});

test('FR-DEC-012 AC-8: a mark read that failed is tried again the next time the answers are shown', async () => {
  const hidable = document as unknown as { visibilityState: string };
  let state = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  try {
    const client = explainClient(record(), [answered()]);
    const markRead = client.explanation!.markRead;
    let fail = true;
    client.explanation!.markRead = async (id) => {
      if (!fail) return markRead(id);
      fail = false;
      client.calls.reads += 1;
      return { ok: false, code: 'NETWORK', message: 'offline' };
    };
    await openWindow(client);
    assert.equal(client.calls.reads, 1, 'the first mark read failed');
    state = 'hidden';
    await act(async () => { document.dispatchEvent(new (view().Event)('visibilitychange')); });
    await settle();
    state = 'visible';
    await act(async () => { document.dispatchEvent(new (view().Event)('visibilitychange')); });
    await settle();
    assert.equal(client.calls.reads, 2, 'shown again, the answers are marked read again');
    assert.equal(document.querySelectorAll('.decision-explain-answer[data-unread="true"]').length, 0);
    assert.equal(hidable.visibilityState, 'visible');
  } finally {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  }
});

/** Opens the window with item 3 asked, then lets its answer arrive while item 3 is out of view. */
async function arriveOffscreen(initial: DecisionRecord) {
  const client = explainClient(initial, [explanationOf({ id: 'Q1', itemNo: 3 })]);
  await openWithFeed(client);
  client.calls.list = [answered({ id: 'Q1', itemNo: 3 })];
  await act(async () => { emit('decisions:changed', { id: 'DR-0042', pending: 1 }); });
  await settle();
  assert.ok(document.querySelector('.decision-explain-arrived'), 'the arrival strip shows');
  assert.equal(client.calls.reads, 0, 'an answer that arrived out of view is not read yet');
  assert.ok(card(document, 3)?.querySelector('.decision-explain-answer[data-unread="true"]'));
  return client;
}

test('FR-DEC-012 AC-7 AC-8: an answer that arrives out of view stays unread until View on the arrival strip goes to it', async () => {
  const client = await arriveOffscreen(record());
  await click(document.querySelector('.decision-explain-arrived-view'));
  assert.equal(client.calls.reads, 1, 'View went to the answer, so it is read');
});

test('FR-DEC-012 AC-7 AC-8: an answer that arrives out of view is marked read once the table of contents goes to its item', async () => {
  const client = await arriveOffscreen(longRecord());
  assert.ok(toc()?.querySelector('[data-toc-item="3"] .decision-toc-unread'), 'the unread dot points to it');
  await click(toc()?.querySelector('[data-toc-item="1"]'));
  assert.equal(client.calls.reads, 0, 'another item is not the answer');
  await click(toc()?.querySelector('[data-toc-item="3"]'));
  assert.equal(client.calls.reads, 1);
});

test('FR-DEC-012 AC-7 AC-8: an answer that arrives out of view is marked read once it is scrolled into view', async () => {
  const client = await arriveOffscreen(record());
  const scroller = document.querySelector('.decision-view') as HTMLElement;
  const item3 = card(document, 3) as HTMLElement;
  const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
  scroller.getBoundingClientRect = () => rect(0, 500);
  item3.getBoundingClientRect = () => rect(600, 800);
  await act(async () => { scroller.dispatchEvent(new (view().Event)('scroll')); });
  await settle();
  assert.equal(client.calls.reads, 0, 'still below the visible part');
  item3.getBoundingClientRect = () => rect(100, 300);
  await act(async () => { scroller.dispatchEvent(new (view().Event)('scroll')); });
  await settle();
  assert.equal(client.calls.reads, 1, 'scrolled into view, the answer is read');
});

test('FR-DEC-012 AC-8 FR-DEC-010 AC-5: on the phone, Decide that turns to an unanswered item whose answer came out of view marks that answer read', async () => {
  const client = explainClient(record({ draft: [answerRow(1, { selectedOptionKeys: ['a'] }), answerRow(3, { text: 'Bye' }), answerRow(4, { selectedOptionKeys: ['x'] })] }), [explanationOf({ id: 'Q1', itemNo: 2 })]);
  await openWithFeed(client, 'mobile');
  for (let i = 0; i < 4; i += 1) await click(document.querySelector('.decision-mobile-next'));
  assert.ok(document.querySelector('.decision-mobile-decide'), 'the summary step is shown');
  client.calls.list = [answered({ id: 'Q1', itemNo: 2 })];
  await act(async () => { emit('decisions:changed', { id: 'DR-0042', pending: 1 }); });
  await settle();
  assert.equal(client.calls.reads, 0, 'the answer arrived on another step');
  await click(document.querySelector('.decision-mobile-decide'));
  assert.equal(client.submits.length, 0, 'item 2 is unanswered, so Decide turns to it');
  assert.equal(client.calls.reads, 1, 'Decide showed item 2 with its answer, so the answer is read');
});

test('FR-DEC-012 AC-8: the window marks read only the answers it showed, bounded by the latest answeredAt among them (D-095, D-097)', async () => {
  const client = explainClient(record(), [
    answered({ id: 'Q1', itemNo: 1, answers: [{ seq: 1, body: 'One.', answeredAt: '2026-12-02T03:01:00.000Z', answeredBySessionKey: 'k-api', answeredByAlias: 'api-server' }] }),
    answered({ id: 'Q2', itemNo: 2, answers: [
      { seq: 1, body: 'Two.', answeredAt: '2026-12-02T03:02:00.000Z', answeredBySessionKey: 'k-api', answeredByAlias: 'api-server' },
      { seq: 2, body: 'Three.', answeredAt: '2026-12-02T03:03:00.000Z', answeredBySessionKey: 'k-api', answeredByAlias: 'api-server' },
    ] }),
    answered({ id: 'Q3', itemNo: 3, readAt: '2026-12-02T03:05:00.000Z', answers: [{ seq: 1, body: 'Read.', answeredAt: '2026-12-02T03:04:00.000Z', answeredBySessionKey: 'k-api', answeredByAlias: 'api-server' }] }),
  ]);
  const bounds: Array<string | undefined> = [];
  const markRead = client.explanation!.markRead;
  client.explanation!.markRead = async (id: string, answeredThrough?: string) => { bounds.push(answeredThrough); return markRead(id); };
  await openWindow(client);
  assert.deepEqual(bounds, ['2026-12-02T03:03:00.000Z'], 'the latest unread answer shown, not the one already read');
});

test('FR-DEC-012 AC-8: the HTTP client sends the bound of the answers shown in the body of the mark read', async () => {
  const { decisionApi } = await import('../../src/services/api.ts');
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  view().localStorage.setItem('cws_auth_token', 'jwt-for-decisions');
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ explanations: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    assert.equal((await decisionApi.explanation!.markRead('DR-0042', '2026-12-02T03:03:00.000Z')).ok, true);
    assert.deepEqual(calls, [{ url: '/api/decisions/DR-0042/explanations/read', method: 'POST', body: { answeredThrough: '2026-12-02T03:03:00.000Z' } }]);
  } finally {
    globalThis.fetch = originalFetch;
    view().localStorage.removeItem('cws_auth_token');
  }
});

test('FR-DEC-003 AC-16: one helper counts and limits text in Unicode code points, and the note limit is 2,000', () => {
  assert.equal(model.DECISION_NOTE_MAX_CHARS, 2000);
  assert.deepEqual([model.codePointLength(''), model.codePointLength('abc'), model.codePointLength(ASTRAL + 'a' + ASTRAL)], [0, 3, 3]);
  assert.equal(model.limitCodePoints(ASTRAL.repeat(41), 40), ASTRAL.repeat(40));
  assert.equal(model.limitCodePoints('abc', 3), 'abc');
  assert.equal(model.limitCodePoints('abc', null), 'abc', 'no limit');
  assert.equal(model.limitCodePoints('a' + ASTRAL + 'b', 2), 'a' + ASTRAL, 'never cuts inside a surrogate pair');
});

test('FR-DEC-003 AC-16: a text item over its maxLength is cut only after an IME composition ends, never during it', async () => {
  await openWindow(fakeClient());
  const text = card(document, 3)?.querySelector('textarea.decision-item-text') as HTMLTextAreaElement | null;
  assert.ok(text);
  const count = () => card(document, 3)?.querySelector('.decision-item-count')?.textContent;
  await type(text, ASTRAL.repeat(39));
  assert.equal(count(), fill('decision.item.textCount', { count: 39, max: 40 }), 'the count is in code points');
  await compose(text, 'compositionstart');
  await type(text, ASTRAL.repeat(39) + '\uD55C\uAE00');
  assert.equal([...text.value].length, 41, 'nothing is cut while the IME composes');
  await compose(text, 'compositionend');
  assert.equal(text.value === ASTRAL.repeat(39) + '\uD55C', true, 'cut to 40 code points once the composition ended');
  assert.equal(count(), fill('decision.item.textCount', { count: 40, max: 40 }));
});

test('FR-DEC-003 AC-16: a note is limited to 2,000 code points, cut only after an IME composition ends', async () => {
  await openWindow(fakeClient());
  const note = card(document, 1)?.querySelector('textarea.decision-item-note') as HTMLTextAreaElement | null;
  assert.ok(note);
  assert.equal(note.hasAttribute('maxlength'), false, 'no native maxlength');
  await type(note, ASTRAL.repeat(2000));
  assert.equal(note.value === ASTRAL.repeat(2000), true, '2,000 astral characters fit');
  await type(note, ASTRAL.repeat(2001));
  assert.equal([...note.value].length, 2000, 'a 2,001st character is cut');
  await compose(note, 'compositionstart');
  await type(note, ASTRAL.repeat(2000) + 'x');
  assert.equal([...note.value].length, 2001, 'nothing is cut while the IME composes');
  await compose(note, 'compositionend');
  assert.equal(note.value === ASTRAL.repeat(2000), true, 'cut once the composition ended');
});

test('FR-DEC-003 AC-16: an edit over the limit loses only what it inserted: the text already in the field is kept', () => {
  const limit = model.limitInsertedCodePoints;
  assert.equal(limit('abcde', 'abXcde', 5), 'abcde', 'a character typed into the middle of a full field is not taken');
  assert.equal(limit('abcde', 'PASTEabcde', 5), 'abcde', 'a paste in front of a full field is not taken');
  assert.equal(limit('abc', 'aXYZbc', 5), 'aXYbc', 'an insertion is cut to the room that is left');
  assert.equal(limit('abc', 'abcXYZ', 5), 'abcXY', 'text added at the end is cut at the limit');
  assert.equal(limit('', 'abcdefg', 5), 'abcde', 'a paste into an empty field is cut at the limit');
  assert.equal(limit('abcde', 'aXYe', 5), 'aXYe', 'a selection replaced by less text is taken whole');
  assert.equal(limit('abcde', 'aWXYZde', 5), 'aWXde', 'a selection replaced by more text keeps the text around it');
  assert.equal(limit('abcde', 'abde', 5), 'abde', 'a deletion is taken');
  assert.equal(limit('aaaa', 'aaaaa', 4), 'aaaa', 'a repeated character over the limit is not taken');
  assert.equal(limit('abc', 'abXc', null), 'abXc', 'no limit');
  const full = ASTRAL.repeat(3);
  assert.equal(limit(full, ASTRAL + 'x' + ASTRAL.repeat(2), 3) === full, true, 'code points are counted, not UTF-16 units');
  assert.equal(limit(ASTRAL + 'b', ASTRAL + ASTRAL + ASTRAL + 'b', 3) === ASTRAL + ASTRAL + 'b', true, 'an insertion is never cut inside a surrogate pair');
  assert.equal(limit('a' + ASTRAL, 'a\u{1F601}' + ASTRAL, 2) === 'a' + ASTRAL, true, 'characters that share a first surrogate are told apart');
  assert.equal(limit('abcdefg', 'abXcdefg', 5), 'abcde', 'a field already over the limit takes nothing new and is cut at the limit');
  assert.equal(limit('abcdefg', 'abcdef', 5), 'abcde', 'a field already over the limit is cut at the limit when it shrinks');
});

test('FR-DEC-003 AC-16: typing or pasting into the middle of a full text answer or note keeps the answer already written', async () => {
  await openWindow(fakeClient());
  const text = card(document, 3)?.querySelector('textarea.decision-item-text') as HTMLTextAreaElement | null;
  assert.ok(text);
  const answer = 'abcdefghij'.repeat(4);
  await type(text, answer);
  await type(text, answer.slice(0, 20) + 'X' + answer.slice(20));
  assert.equal(text.value, answer, 'a character typed into the middle is not taken');
  await type(text, 'PASTE' + answer);
  assert.equal(text.value, answer, 'a paste in front does not push the answer out');
  await type(text, answer.slice(0, 10) + answer.slice(15));
  await type(text, answer.slice(0, 10) + 'PASTED TEXT' + answer.slice(15));
  assert.equal(text.value, answer.slice(0, 10) + 'PASTE' + answer.slice(15), 'a paste into the middle is cut to the room that is left');
  // An IME composition in the middle of a full field: nothing is cut while it composes, then only the composed text goes.
  await type(text, answer);
  await compose(text, 'compositionstart');
  await type(text, answer.slice(0, 20) + '\uD55C' + answer.slice(20));
  assert.equal([...text.value].length, 41, 'nothing is cut while the IME composes');
  await compose(text, 'compositionend');
  assert.equal(text.value, answer, 'the composed character goes, the answer stays');
  await type(text, '');

  const note = card(document, 1)?.querySelector('textarea.decision-item-note') as HTMLTextAreaElement | null;
  assert.ok(note);
  const written = 'n'.repeat(1000) + 'm'.repeat(1000);
  await type(note, written);
  await type(note, written.slice(0, 1000) + 'X' + written.slice(1000));
  assert.equal(note.value === written, true, 'a character typed into the middle of a full note is not taken');
  await type(note, '');
});


// ---- FR-DEC-007 AC-13 to AC-15, FR-DEC-010 AC-7, FR-DEC-013 AC-8: a decision delivered from this screen closes it and goes to the terminal ----

const waitingView = (targetSessionKey = 'k-api') => deliveryOf({ state: 'waiting', targetSessionKey, reason: 'AGENT_NOT_FOREGROUND', reasons: ['AGENT_NOT_FOREGROUND'], elapsedMs: 0,
  actions: ['insert-now', 'copy-text', 'choose-session', 'record-only', 'cancel-and-edit'] });
/** The server now reports the decision this screen made (decided at 03:05) as typed into targetSessionKey at deliveredAt. */
function deliverTo(client: FakeClient, targetSessionKey: string, deliveredAt = '2026-12-02T03:06:00.000Z', fields: Partial<DecisionRecord> = {}) {
  client.current = decidedRecord({ deliveryState: 'delivered', deliveryTargetSessionKey: targetSessionKey, deliveredAt, deliveredText: 'TYPED TEXT', ...fields });
  client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey, deliveredAt, text: 'TYPED TEXT' });
}
async function reread(id = 'DR-0042') {
  await act(async () => { store.noteDecisionChanged(id); });
  await settle();
}
/** The window as App draws it, counting closes and the sessions it was asked to go to. */
async function openTracked(client: FakeClient, surface: 'window' | 'page' | 'mobile' = 'window', id = 'DR-0042') {
  const closes: string[] = [];
  const went: string[] = [];
  const shown = await render(h(DecisionWindow, { id, surface, client, onClose: () => { closes.push(id); }, onGoToTerminal: (key: string) => { went.push(key); } }));
  return { closes, went, ...shown };
}

test('FR-DEC-007 AC-13 AC-14 AC-15: a decision made here waits with the window open, and once delivered the window closes as its close button does and goes to the target session once', async () => {
  const client = fakeClient(record({ draft: fullDraft() }));
  client.deliveryView = waitingView();
  const tracked = await openTracked(client);
  await click(decide(document));
  assert.equal(banner()?.getAttribute('data-delivery-state'), 'waiting');
  assert.deepEqual(tracked.closes, [], 'a waiting delivery keeps the window open');
  assert.deepEqual(tracked.went, []);
  deliverTo(client, 'k-chosen');
  await reread();
  assert.deepEqual(tracked.closes, ['DR-0042'], 'the window closed');
  assert.deepEqual(tracked.went, ['k-chosen'], 'to the session the delivery went to, the chosen one included');
  const storage = view().localStorage;
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? '');
  assert.ok(keys.some((key) => key.includes('decision-window-DR-0042')), 'closed through its close button, so where it was is kept: ' + keys.join(','));
  await reread();
  assert.deepEqual(tracked.closes, ['DR-0042'], 'only once');
  assert.deepEqual(tracked.went, ['k-chosen']);
});

// @req FR-DEC-020 AC-2 AC-4
test('FR-DEC-020 AC-2 AC-4: a tab delivered while another tab is shown closes quietly; the shown tab still goes to the terminal', async () => {
  for (const shown of [false, true]) {
    const client = fakeClient(record({ draft: fullDraft() }));
    client.deliveryView = waitingView();
    const closes: string[] = [];
    const went: string[] = [];
    const tab = { active: true, strip: true, actionsHost: null, close: () => { closes.push('tab'); }, panelId: 'panel-x', tabId: 'tab-x' };
    const shownView = await render(h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: () => { closes.push('window'); }, onGoToTerminal: (key: string) => { went.push(key); }, tab }));
    await click(decide(document));
    tab.active = shown;
    deliverTo(client, 'k-chosen');
    await reread();
    assert.deepEqual(closes, ['tab'], 'the tab closed, not the window');
    assert.deepEqual(went, shown ? ['k-chosen'] : [], shown ? 'the shown tab goes to the terminal' : 'a hidden tab does not pull the user away');
    await shownView.cleanup?.();
  }
});

test('FR-DEC-010 AC-7 FR-DEC-007 AC-13 AC-15: the decision page and the phone view close and go to the target session the same way', async () => {
  for (const surface of ['page', 'mobile'] as const) {
    const client = fakeClient(record({ draft: fullDraft() }));
    client.deliveryView = waitingView();
    const tracked = await openTracked(client, surface);
    if (surface === 'mobile') {
      // The phone view decides from its summary step, after the items.
      for (let step = 0; step < 10 && document.querySelector('button.decision-mobile-next'); step += 1) await click(document.querySelector('button.decision-mobile-next'));
      await click(document.querySelector('button.decision-mobile-decide'));
    } else await click(decide(document));
    assert.equal(client.submits.length, 1, surface + ' decided');
    assert.deepEqual(tracked.closes, [], surface);
    deliverTo(client, 'k-api');
    await reread();
    assert.deepEqual(tracked.closes, ['DR-0042'], surface + ' closed');
    assert.deepEqual(tracked.went, ['k-api'], surface + ' went to the terminal');
    await tracked.cleanup();
  }
});

test('FR-DEC-007 AC-14: failed and recorded deliveries keep the window open and do not move', async () => {
  for (const state of ['failed', 'recorded'] as const) {
    const client = fakeClient(record({ draft: fullDraft() }));
    client.deliveryView = state === 'failed'
      ? deliveryOf({ state: 'failed', targetSessionKey: 'k-api', failure: 'SESSION_GONE', actions: ['retry', 'choose-session', 'copy-text'] })
      : deliveryOf({ state: 'recorded', targetSessionKey: 'k-api', text: null });
    const tracked = await openTracked(client);
    await click(decide(document));
    client.current = decidedRecord({ deliveryState: state });
    await reread();
    assert.equal(banner()?.getAttribute('data-delivery-state'), state, 'the banner shows the ' + state + ' delivery');
    assert.deepEqual(tracked.closes, [], state);
    assert.deepEqual(tracked.went, [], state);
    await tracked.cleanup();
  }
});

test('FR-DEC-007 AC-14: a request decided on another screen stays open read-only when it is delivered, and so does one opened already delivered', async () => {
  const client = fakeClient(record({ draft: fullDraft() }));
  const tracked = await openTracked(client);
  deliverTo(client, 'k-api');
  await reread();
  assert.equal(document.querySelector('.decision-elsewhere')?.textContent, msg('decision.readOnly.decidedElsewhere'));
  assert.deepEqual(tracked.closes, []);
  assert.deepEqual(tracked.went, []);
  await tracked.cleanup();
  const opened = fakeClient(deliveredRecord());
  opened.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', deliveredAt: '2026-12-02T03:06:00.000Z', text: 'TYPED TEXT' });
  const later = await openTracked(opened);
  assert.equal(banner()?.getAttribute('data-delivery-state'), 'delivered', 'shown as delivered when opened again');
  assert.deepEqual(later.closes, []);
  assert.deepEqual(later.went, []);
});

test('FR-DEC-007 AC-14: a window closed while its delivery waited does not move when the delivery later gets through', async () => {
  const client = fakeClient(record({ draft: fullDraft() }));
  client.deliveryView = waitingView();
  const tracked = await openTracked(client);
  await click(decide(document));
  await tracked.cleanup();
  deliverTo(client, 'k-api');
  await reread();
  assert.deepEqual(tracked.went, []);
});

test('FR-DEC-007 AC-15: of several open windows only the one whose decision was delivered closes', async () => {
  const first = fakeClient(record({ draft: fullDraft() }));
  first.deliveryView = waitingView();
  const other = fakeClient(record({ id: 'DR-0043', urlPath: '/?decision=DR-0043', draft: fullDraft() }));
  const a = await openTracked(first);
  const b = await openTracked(other, 'window', 'DR-0043');
  const buttons = [...document.querySelectorAll('.decision-decide-bar button.decision-decide')];
  assert.equal(buttons.length, 2);
  await click(buttons[0]);
  assert.equal(first.submits.length, 1);
  assert.equal(other.submits.length, 0);
  deliverTo(first, 'k-api');
  await reread();
  assert.deepEqual(a.closes, ['DR-0042']);
  assert.deepEqual(b.closes, [], 'the other window stays');
  assert.deepEqual([...a.went, ...b.went], ['k-api']);
});

test('FR-DEC-013 AC-8 FR-DEC-007 AC-2: Decide again shows no Press Enter too switch and submits the correction with pressEnter true, whatever the earlier decision or the stored value said', async () => {
  view().localStorage.setItem(PRESS_ENTER_KEY, 'false');
  for (const deliveryEnter of [false, true]) {
    const client = fakeClient(deliveredRecord({ deliveryEnter }));
    client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', deliveredAt: '2026-12-02T03:06:00.000Z', text: 'TYPED TEXT' });
    const shown = await openTracked(client);
    assert.equal(noEnterSwitch(), true, 'no switch on the decided request');
    await click(decideAgain());
    assert.equal(noEnterSwitch(), true, 'no switch while deciding again');
    await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
    await click(decide(document));
    assert.equal(client.submits.length, 1, 'the correction was submitted');
    assert.equal(client.submits[0].expectedRevision !== undefined, true, 'as a correction');
    assert.deepEqual(client.submitEnters, [true], 'with Enter after an earlier decision with deliveryEnter ' + deliveryEnter);
    await shown.cleanup();
  }
});

test('FR-DEC-013 AC-8 FR-DEC-007 AC-13: a correction made here closes and moves only once the correction itself is delivered', async () => {
  const client = fakeClient(deliveredRecord());
  client.deliveryView = deliveryOf({ state: 'delivered', targetSessionKey: 'k-api', deliveredAt: '2026-12-02T03:06:00.000Z', text: 'TYPED TEXT' });
  const tracked = await openTracked(client);
  assert.deepEqual(tracked.closes, [], 'opened on a decision delivered before');
  await click(decideAgain());
  await click(option(document, 1, 'b')?.querySelector('.decision-option-label'));
  const corrected = { revision: 2, decidedAt: '2026-12-02T03:09:00.000Z', answers: [answerRow(1, { selectedOptionKeys: ['b'], revision: 2 }), ...fullDraft().slice(1).map((answer) => ({ ...answer, revision: 2 }))] };
  client.submitAnswer = async () => {
    client.current = deliveredRecord({ ...corrected, deliveryState: 'waiting', deliveredAt: null, deliveredText: null });
    return { ok: true, decision: structuredClone(client.current) };
  };
  client.deliveryView = waitingView();
  // The delivery on screen is still the earlier one, delivered at 03:06, until the delivery is read again.
  client.delivery = async () => new Promise(() => undefined);
  await click(decide(document));
  assert.equal(client.submits.length, 1);
  assert.equal(banner()?.getAttribute('data-delivery-state'), 'delivered', 'the earlier delivery is still on screen');
  assert.deepEqual(tracked.closes, [], 'the earlier delivery is not the correction being delivered');
  client.delivery = async () => ({ ok: true, decision: structuredClone(client.current), delivery: structuredClone(client.deliveryView) });
  deliverTo(client, 'k-api', '2026-12-02T03:10:00.000Z', corrected);
  await reread();
  assert.deepEqual(tracked.closes, ['DR-0042'], 'the correction was delivered');
  assert.deepEqual(tracked.went, ['k-api']);
});
