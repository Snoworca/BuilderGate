// FR-DEC-026: the decision window shows what an agent revised in a pending request, lets the user mark it seen, keeps the
// draft saver from sending a removed option, and lists the stored versions. Rendered under jsdom with a fake decision
// client (no network) and a faked socket. Compares strings, numbers and booleans only.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
(document.defaultView as unknown as { Element: typeof Element }).Element.prototype.scrollIntoView = function scrollIntoView() { /* jsdom has none */ };

type Handler = (data: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status: 'connected', clientId: null }),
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

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const ko = JSON.parse(readText('../../public/locales/messages.ko.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const model = await import('../../src/components/decision/decisionModel.ts');
const { DecisionWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
const store = await import('../../src/components/decision/decisionWindowStore.ts');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionAnswerInput = import('../../src/components/decision/decisionModel.ts').DecisionAnswerInput;
type DecisionCallResult = import('../../src/components/decision/decisionModel.ts').DecisionCallResult;
type DecisionBodyChange = import('../../src/components/decision/decisionModel.ts').DecisionBodyChange;

const h = React.createElement;

const KEYS = [
  'decision.revise.banner', 'decision.revise.confirm', 'decision.revise.history', 'decision.revise.version', 'decision.revise.changed',
  'decision.revise.itemAdded', 'decision.revise.optionAdded', 'decision.revise.removed', 'decision.revise.before', 'decision.revise.empty',
  'decision.revise.on', 'decision.revise.off', 'decision.revise.field.question', 'decision.revise.field.detail', 'decision.revise.field.label',
  'decision.revise.field.description', 'decision.revise.field.pros', 'decision.revise.field.cons', 'decision.revise.field.recommended',
  'decision.revise.field.recommendReason', 'decision.revise.field.background',
] as const;

/** A catalog value; a missing key fails here instead of matching anything. */
function msg(key: string, params: Record<string, string> = {}): string {
  const value = en[key];
  assert.ok(typeof value === 'string' && value !== '', 'the catalog lacks ' + key);
  return Object.entries(params).reduce((text, [name, param]) => text.split('{' + name + '}').join(param), value);
}

// The request after one revise: the question of item 1 was edited, option b relabelled, option c removed, option s added,
// and item 3 added.
const revised = {
  title: 'Login persistence',
  lang: 'en',
  background: 'Refreshing the page logs the user out.',
  items: [
    {
      key: 'storage', type: 'single', title: 'Token store', question: 'Where should the session token be kept?',
      options: [{ key: 'a', label: 'httpOnly cookie' }, { key: 'b', label: 'localStorage, encrypted' }, { key: 's', label: 'sessionStorage' }],
    },
    { key: 'devices', type: 'multiple', title: 'Which devices stay signed in?', options: [{ key: 'p', label: 'Phone' }, { key: 'd', label: 'Desktop' }] },
    { key: 'ttl', type: 'single', title: 'Lifetime', options: [{ key: 'short', label: '10 minutes' }, { key: 'long', label: '1 hour' }] },
  ],
};

const CHANGES: DecisionBodyChange[] = [
  { target: 'item', kind: 'edited', itemNo: 1, before: { question: 'Where should the token be kept?' }, after: { question: 'Where should the session token be kept?' } },
  { target: 'option', kind: 'edited', itemNo: 1, optionKey: 'b', before: { label: 'localStorage' }, after: { label: 'localStorage, encrypted' } },
  { target: 'option', kind: 'removed', itemNo: 1, optionKey: 'c', before: { key: 'c', label: 'Do not persist' }, after: null },
  { target: 'option', kind: 'added', itemNo: 1, optionKey: 's', before: null, after: { key: 's', label: 'sessionStorage' } },
  { target: 'item', kind: 'added', itemNo: 3, before: null, after: { key: 'ttl', type: 'single', title: 'Lifetime' } },
];

function record(fields: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'DR-0042', title: 'Login persistence', status: 'pending', revision: 0, formTypes: ['single', 'multiple', 'single'],
    requesterSessionKey: 'k-api', requesterAlias: 'api-server', requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=DR-0042', replacesId: null,
    overallNote: null, createdAt: '2026-12-14T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, request: structuredClone(revised), draft: [], answers: [],
    requestVersion: 2, changes: structuredClone(CHANGES), ...fields,
  };
}

interface Fake {
  client: DecisionClient;
  current: DecisionRecord;
  gets: Array<{ includeVersions: boolean }>;
  drafts: DecisionAnswerInput[][];
  submits: Array<{ requestVersion: number | null }>;
  reads: Array<{ answeredThrough: string | null; requestVersion: number | null }>;
  /** Answers the next draft saves with this result instead of the current record. */
  draftAnswers: DecisionCallResult[];
  /** The versions an includeVersions read carries. */
  versions: NonNullable<DecisionRecord['versions']>;
}

function fake(initial: DecisionRecord = record()): Fake {
  const state: Fake = {
    client: undefined as unknown as DecisionClient, current: initial, gets: [], drafts: [], submits: [], reads: [], draftAnswers: [],
    versions: [{ version: 2, reason: 'Redis is not in production', createdAt: '2026-12-14T03:10:00.000Z', questionId: null, answerSeq: null }],
  };
  const unused = async () => ({ ok: false as const, code: 'UNUSED', message: '' });
  state.client = {
    list: async () => [],
    get: async (_id, options) => {
      const includeVersions = options?.includeVersions === true;
      state.gets.push({ includeVersions });
      const reply = structuredClone(state.current);
      return { ok: true, decision: includeVersions ? { ...reply, versions: structuredClone(state.versions) } : reply };
    },
    saveDraft: async (_id, body) => {
      state.drafts.push(structuredClone(body.answers));
      const answer = state.draftAnswers.shift();
      return answer ?? { ok: true, decision: structuredClone(state.current) };
    },
    submit: async (_id, body) => {
      state.submits.push({ requestVersion: body.requestVersion ?? null });
      state.current = record({ status: 'decided', revision: 1, decidedAt: '2026-12-14T03:20:00.000Z' });
      return { ok: true, decision: structuredClone(state.current) };
    },
    delivery: unused, deliveryAction: unused, cancelDelivery: unused, targets: async () => [],
    correctionPreview: unused, exportHtml: unused, importResult: unused, fillImport: unused, discardImport: unused,
    backgroundFrame: async () => ({ ok: true, frame: null }),
    explanation: {
      list: async () => ({ ok: true, explanations: [] }),
      ask: async () => ({ ok: true, explanations: [] }),
      withdraw: async () => ({ ok: true, explanations: [] }),
      act: async () => ({ ok: true, explanations: [] }),
      markRead: async (_id, answeredThrough, requestVersion) => {
        state.reads.push({ answeredThrough: answeredThrough ?? null, requestVersion: requestVersion ?? null });
        if (requestVersion !== undefined) state.current = { ...state.current, changes: [] };
        return { ok: true, explanations: [] };
      },
    },
  } as DecisionClient;
  return state;
}

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const mounted = new Set<() => Promise<void>>();
const settle = async (ms = 0) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };

async function openWindow(state: Fake, surface: 'window' | 'page' | 'mobile' = 'page') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(h(DecisionWindow, { id: 'DR-0042', surface, client: state.client, onClose: () => undefined })); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return { container, cleanup };
}

test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  handlers.clear();
  installCatalog('en', en);
  for (const id of store.openDecisionIds()) store.closeDecision(id);
  view().localStorage.clear();
});

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
}

const card = (root: ParentNode, itemNo: number) => root.querySelector('[data-decision-item="' + itemNo + '"]');
const option = (root: ParentNode, itemNo: number, key: string) => card(root, itemNo)?.querySelector('[data-option-key="' + key + '"]');
const textOf = (element: Element | null | undefined) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
const marks = (element: Element | null | undefined) => [...(element?.querySelectorAll(':scope > .decision-change-mark, :scope .decision-item-head .decision-change-mark') ?? [])]
  .map((mark) => mark.getAttribute('data-kind') + ':' + textOf(mark));

// ---- catalog and style ------------------------------------------------------------------------

test('FR-DEC-026 AC-12: every label of the revise marks, the change line, the confirm button and the history is a key of both catalogs', () => {
  for (const key of KEYS) {
    assert.equal(typeof en[key] === 'string' && en[key] !== '', true, 'en ' + key);
    assert.equal(typeof ko[key] === 'string' && ko[key] !== '', true, 'ko ' + key);
  }
  assert.equal(ko['decision.revise.confirm'], '변경 확인');
  assert.equal(ko['decision.revise.history'], '변경 기록');
});

const cssText = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
const cssRules = [...cssText.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selector: match[1].trim(), body: match[2] }));

test('FR-DEC-026 AC-12: every new class of the revise marks has a rule in DecisionWindow.css, with a tint on the changed card and no left colour strip', () => {
  for (const name of ['decision-revised', 'decision-revised-text', 'decision-revised-confirm', 'decision-change-mark', 'decision-diffline', 'decision-diffline-field',
    'decision-diffline-before', 'decision-diffline-after', 'decision-history', 'decision-history-list', 'decision-history-entry', 'decision-history-version',
    'decision-history-time', 'decision-history-reason', 'decision-item-divider']) {
    assert.equal(new RegExp('\\.' + name + '(?![\\w-])').test(cssText), true, name + ' has a rule');
  }
  const changed = cssRules.filter((rule) => /\.decision-item\[data-changed="true"\]/.test(rule.selector));
  assert.equal(changed.some((rule) => /background/.test(rule.body)), true, 'a changed card is tinted');
  const revise = cssRules.filter((rule) => /decision-(revised|change-mark|diffline|history)|data-changed|data-change=/.test(rule.selector));
  assert.equal(revise.length > 0, true);
  assert.equal(revise.some((rule) => /border-left|inset/.test(rule.body)), false, 'no left colour strip on a revise mark');
});

test('FR-DEC-026 AC-16: the explanation answer card has no left colour strip, and item cards and list rows are parted by a 1px var(--line) line', () => {
  const answerRules = cssRules.filter((rule) => /\.decision-explain-answer(?![\w-])/.test(rule.selector));
  assert.equal(answerRules.length > 0, true);
  assert.equal(answerRules.some((rule) => /border-left|inset/.test(rule.body)), false, 'no left strip on the explanation answer');
  const divider = cssRules.filter((rule) => /\.decision-item-divider(?![\w-])/.test(rule.selector));
  assert.equal(divider.some((rule) => /border-top:\s*1px solid var\(--line\)/.test(rule.body)), true, 'the item divider is one 1px line');
  const listRow = cssRules.filter((rule) => /^\.decision-list-row$/.test(rule.selector));
  assert.equal(listRow.some((rule) => /border-bottom:\s*1px solid var\(--line\)/.test(rule.body)), true, 'list rows are parted by one line');
});

test('FR-DEC-026 AC-16: the window draws one divider between each two item cards, none before the first', async () => {
  const state = fake(record({ changes: [], requestVersion: 1 }));
  const { container } = await openWindow(state);
  const items = container.querySelector('.decision-items');
  const sequence = [...(items?.children ?? [])].map((child) => (child.classList.contains('decision-item-divider') ? '|' : child.getAttribute('data-decision-item') ?? '?')).join('');
  assert.equal(sequence, '1|2|3');
});

// ---- marks ------------------------------------------------------------------------------------

test('FR-DEC-026 AC-12: a changed item card is tinted with a Changed mark and a before and after line; other cards are not', async () => {
  const state = fake();
  const { container } = await openWindow(state);
  const first = card(container, 1);
  assert.equal(first?.getAttribute('data-changed'), 'true');
  assert.equal(first?.querySelector('.decision-item-head .decision-change-mark')?.getAttribute('data-kind'), 'edited');
  assert.equal(textOf(first?.querySelector('.decision-item-head .decision-change-mark')), msg('decision.revise.changed'));
  const line = first?.querySelector(':scope > .decision-diffline');
  assert.equal(textOf(line?.querySelector('.decision-diffline-field')), msg('decision.revise.field.question'));
  assert.equal(textOf(line?.querySelector('.decision-diffline-before')), 'Where should the token be kept?');
  assert.equal(textOf(line?.querySelector('.decision-diffline-after')), 'Where should the session token be kept?');
  assert.equal(line?.querySelector('.decision-diffline-before')?.tagName, 'DEL');
  assert.equal(line?.querySelector('.decision-diffline-after')?.tagName, 'INS');
  assert.equal(card(container, 2)?.getAttribute('data-changed'), null, 'an unchanged card is not tinted');
  assert.equal(card(container, 2)?.querySelector('.decision-change-mark'), null);
  const added = card(container, 3);
  assert.equal(added?.getAttribute('data-changed'), 'true');
  assert.equal(added?.querySelector('.decision-item-head .decision-change-mark')?.getAttribute('data-kind'), 'added');
  assert.equal(textOf(added?.querySelector('.decision-item-head .decision-change-mark')), msg('decision.revise.itemAdded'));
});

test('FR-DEC-026 AC-12: an edited option shows its before and after, an added option a New option mark, a removed option stays as a struck row without a control', async () => {
  const state = fake();
  const { container } = await openWindow(state);
  const edited = option(container, 1, 'b');
  assert.equal(edited?.getAttribute('data-change'), 'edited');
  assert.equal(textOf(edited?.querySelector('.decision-change-mark')), msg('decision.revise.changed'));
  assert.equal(textOf(edited?.querySelector('.decision-diffline-before')), 'localStorage');
  assert.equal(textOf(edited?.querySelector('.decision-diffline-after')), 'localStorage, encrypted');
  const added = option(container, 1, 's');
  assert.equal(added?.getAttribute('data-change'), 'added');
  assert.equal(textOf(added?.querySelector('.decision-change-mark')), msg('decision.revise.optionAdded'));
  const removed = option(container, 1, 'c');
  assert.equal(removed?.getAttribute('data-change'), 'removed');
  assert.equal(textOf(removed?.querySelector('.decision-option-label')), 'Do not persist');
  assert.equal(textOf(removed?.querySelector('.decision-change-mark')), msg('decision.revise.removed'));
  assert.equal(removed?.querySelector('input'), null, 'a removed option cannot be chosen');
  assert.equal(option(container, 1, 'a')?.getAttribute('data-change'), null);
});

test('FR-DEC-026 AC-12: the marks are drawn in the UI language', async () => {
  installCatalog('ko', ko);
  const state = fake();
  const { container } = await openWindow(state);
  assert.equal(textOf(card(container, 1)?.querySelector('.decision-item-head .decision-change-mark')), ko['decision.revise.changed']);
  assert.equal(textOf(option(container, 1, 's')?.querySelector('.decision-change-mark')), ko['decision.revise.optionAdded']);
  assert.equal(textOf(container.querySelector('.decision-revised-confirm')), '변경 확인');
});

// ---- AC-13 ------------------------------------------------------------------------------------

test('FR-DEC-026 AC-13: Mark changes seen sends the shown requestVersion through the read-mark call and the marks go once the request is read again', async () => {
  const state = fake();
  const { container } = await openWindow(state);
  const banner = container.querySelector('.decision-revised');
  assert.equal(banner?.getAttribute('role'), 'status');
  assert.equal(textOf(banner?.querySelector('.decision-revised-text')), msg('decision.revise.banner', { version: '2' }));
  await click(container.querySelector('.decision-revised-confirm'));
  await settle();
  assert.equal(JSON.stringify(state.reads), JSON.stringify([{ answeredThrough: null, requestVersion: 2 }]));
  assert.equal(container.querySelector('.decision-revised'), null, 'the banner is gone');
  assert.equal(container.querySelectorAll('.decision-change-mark').length, 0, 'the marks are gone');
  assert.equal(card(container, 1)?.getAttribute('data-changed'), null);
});

test('FR-DEC-026 AC-13: closing and opening the window again before confirming keeps the marks', async () => {
  const state = fake();
  const first = await openWindow(state);
  assert.equal(first.container.querySelectorAll('.decision-change-mark').length > 0, true);
  await first.cleanup();
  const again = await openWindow(state);
  assert.equal(again.container.querySelector('.decision-revised') !== null, true);
  assert.equal(card(again.container, 1)?.getAttribute('data-changed'), 'true');
  assert.equal(state.reads.length, 0, 'nothing was marked seen');
});

test('FR-DEC-026 AC-13 AC-14: Decide sends the shown requestVersion and, the decision taken, marks that version seen', async () => {
  const state = fake(record({ draft: [] }));
  const { container } = await openWindow(state);
  await click(option(container, 1, 'a')?.querySelector('input'));
  await click(option(container, 2, 'p')?.querySelector('input'));
  await click(option(container, 3, 'short')?.querySelector('input'));
  await click(container.querySelector('.decision-decide-bar button.decision-decide'));
  await settle();
  assert.equal(JSON.stringify(state.submits), JSON.stringify([{ requestVersion: 2 }]));
  assert.equal(JSON.stringify(state.reads.map((read) => read.requestVersion)), JSON.stringify([2]));
});

// ---- AC-10 ------------------------------------------------------------------------------------

test('FR-DEC-026 AC-10: a reread after a revise removes a removed option from the local choices and from the draft that waits to be saved again', async () => {
  const before = structuredClone(revised) as typeof revised;
  before.items[0].options.push({ key: 'c', label: 'Do not persist' });
  const state = fake(record({ request: before, requestVersion: 1, changes: [] }));
  state.draftAnswers.push({ ok: false, code: 'NETWORK', message: 'offline' });
  const { container } = await openWindow(state);
  await click(option(container, 1, 'c')?.querySelector('input'));
  assert.equal(JSON.stringify(state.drafts.map((answers) => answers.map((answer) => answer.itemNo + ':' + answer.selectedOptionKeys.join(',')))), JSON.stringify([['1:c']]),
    'the save failed and waits to be sent again');
  state.current = record();
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal((option(container, 1, 'c')?.querySelector('input') ?? null) === null, true, 'the removed option has no control');
  assert.equal(JSON.stringify([...container.querySelectorAll('[data-option-key] input:checked')].map((input) => input.closest('[data-option-key]')?.getAttribute('data-option-key'))), '[]');
  const sent = state.drafts.slice(1).flat().filter((answer) => answer.itemNo === 1);
  assert.equal(sent.some((answer) => answer.selectedOptionKeys.includes('c')), false, 'the retried draft no longer names the removed option');
});

test('FR-DEC-026 AC-10: the draft saver forgets a removed option in an answer that waits and in one whose save failed, until the item is answered again', async () => {
  const sent: string[] = [];
  let fail = true;
  let release: () => void = () => undefined;
  const saver = model.createDraftSaver(async (answers) => {
    sent.push(answers.map((answer) => answer.itemNo + ':' + answer.selectedOptionKeys.join(',')).join(' '));
    if (fail) {
      await new Promise<void>((resolve) => { release = resolve; });
      return false;
    }
    return true;
  });
  const answer = (itemNo: number, keys: string[]): DecisionAnswerInput => ({ itemNo, itemKey: null, selectedOptionKeys: keys, otherText: null, text: null, note: null, via: 'user' });
  void saver.save(answer(1, ['c']));
  void saver.save(answer(2, ['p', 'x']));
  saver.forgetOptions(1, ['c']);
  saver.forgetOptions(2, ['x']);
  fail = false;
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(JSON.stringify(sent), JSON.stringify(['1:c', '1: 2:p']), 'the failed answer and the waiting one go again without the removed keys');
  saver.forgetOptions(1, ['a']);
  await saver.save(answer(1, ['a']));
  assert.equal(sent[sent.length - 1], '1:a', 'an answer given after the removal is sent as it is');
});

// ---- AC-15 ------------------------------------------------------------------------------------

test('FR-DEC-026 AC-15: a revised request has a folded Change history that reads every version with includeVersions when opened', async () => {
  const state = fake();
  const { container } = await openWindow(state);
  const history = container.querySelector('details.decision-history') as HTMLDetailsElement | null;
  assert.equal(history !== null, true);
  assert.equal(history?.open, false, 'folded at first');
  assert.equal(textOf(history?.querySelector('summary')), msg('decision.revise.history'));
  assert.equal(state.gets.some((read) => read.includeVersions), false, 'nothing is read before it is opened');
  await act(async () => {
    history!.open = true;
    history!.dispatchEvent(new (view().Event)('toggle'));
  });
  await settle();
  assert.equal(state.gets.filter((read) => read.includeVersions).length >= 1, true);
  const entries = [...(history?.querySelectorAll('.decision-history-entry') ?? [])];
  assert.equal(entries.length, 1);
  assert.equal(textOf(entries[0].querySelector('.decision-history-version')), msg('decision.revise.version', { version: '2' }));
  assert.equal(textOf(entries[0].querySelector('.decision-history-reason')), 'Redis is not in production');
  assert.equal(entries[0].querySelector('.decision-history-time')?.getAttribute('dateTime'), '2026-12-14T03:10:00.000Z');
});

test('FR-DEC-026 AC-15: while the Change history is open, a new revise reads the versions again and lists the newest version with its reason', async () => {
  const state = fake();
  const { container } = await openWindow(state);
  const history = container.querySelector('details.decision-history') as HTMLDetailsElement | null;
  await act(async () => {
    history!.open = true;
    history!.dispatchEvent(new (view().Event)('toggle'));
  });
  await settle();
  assert.equal(container.querySelectorAll('.decision-history-entry').length, 1);
  state.versions = [...state.versions, { version: 3, reason: 'Keep the phone signed in', createdAt: '2026-12-14T03:30:00.000Z', questionId: null, answerSeq: null }];
  state.current = record({ requestVersion: 3 });
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  assert.equal(textOf(container.querySelector('.decision-revised-text')), msg('decision.revise.banner', { version: '3' }));
  const open = container.querySelector('details.decision-history') as HTMLDetailsElement | null;
  assert.equal(open?.open, true, 'the fold stays open');
  const entries = [...(open?.querySelectorAll('.decision-history-entry') ?? [])];
  assert.equal(JSON.stringify(entries.map((entry) => textOf(entry.querySelector('.decision-history-version')))),
    JSON.stringify([msg('decision.revise.version', { version: '2' }), msg('decision.revise.version', { version: '3' })]));
  assert.equal(textOf(entries[1]?.querySelector('.decision-history-reason')), 'Keep the phone signed in');
});

test('FR-DEC-026 AC-15: a request never revised has no Change history and no marks', async () => {
  const state = fake(record({ requestVersion: 1, changes: [] }));
  const { container } = await openWindow(state);
  assert.equal(container.querySelector('.decision-history'), null);
  assert.equal(container.querySelector('.decision-revised'), null);
  assert.equal(container.querySelectorAll('.decision-change-mark').length, 0);
});


test('FR-DEC-026 AC-10: a reread after a revise keeps every other unsaved choice on screen and in the draft that waits to be saved again', async () => {
  const before = structuredClone(revised) as typeof revised;
  before.items[0].options.push({ key: 'c', label: 'Do not persist' });
  const state = fake(record({ request: before, requestVersion: 1, changes: [] }));
  state.draftAnswers.push({ ok: false, code: 'NETWORK', message: 'offline' }, { ok: false, code: 'NETWORK', message: 'offline' });
  const { container } = await openWindow(state);
  await click(option(container, 1, 'c')?.querySelector('input'));
  await click(option(container, 2, 'p')?.querySelector('input'));
  const failed = state.drafts.length;
  state.current = record();
  await act(async () => { store.noteDecisionChanged('DR-0042'); });
  await settle();
  const checked = [...container.querySelectorAll('[data-option-key] input:checked')].map((input) => input.closest('[data-decision-item]')?.getAttribute('data-decision-item') + ':' + input.closest('[data-option-key]')?.getAttribute('data-option-key'));
  assert.equal(JSON.stringify(checked), JSON.stringify(['2:p']), 'the other choice stays on screen');
  const retried = state.drafts.slice(failed).flat().map((answer) => answer.itemNo + ':' + answer.selectedOptionKeys.join(','));
  assert.equal(retried.includes('2:p'), true, 'the other choice still waits to be saved: ' + JSON.stringify(retried));
  assert.equal(retried.some((entry) => entry.startsWith('1:') && entry.includes('c')), false, 'the removed option is not sent: ' + JSON.stringify(retried));
});

test('FR-DEC-026 AC-16: the explanation answer card is tinted and bordered like a changed card of AC-12, instead of a left strip', () => {
  const answer = cssRules.filter((rule) => /^\.decision-explain-answer$/.test(rule.selector));
  assert.equal(answer.some((rule) => /background:\s*color-mix\(in srgb, var\(--bg-surface\), var\(--accent\) \d+%\)/.test(rule.body)), true, 'tinted');
  assert.equal(answer.some((rule) => /border:\s*1px solid var\(--line\)/.test(rule.body)), true, 'one 1px border all round');
});


// ---- banner reason (variant 1 of the mockup) ------------------------------------------------------

test('FR-DEC-026 AC-12: the revise banner follows variant 1: a dot, the bold notice and the reason of the latest revise', async () => {
  const state = fake(record({ reviseReason: 'Redis is not in production' } as Partial<DecisionRecord>));
  const { container } = await openWindow(state);
  const text = container.querySelector('.decision-revised .decision-revised-text');
  assert.equal(text?.querySelectorAll('.decision-revised-dot').length, 1, 'one dot');
  assert.equal(textOf(text?.querySelector('b')), msg('decision.revise.banner', { version: '2' }));
  assert.equal(textOf(text?.querySelector('.decision-revised-reason')), msg('decision.revise.reason', { reason: 'Redis is not in production' }));
});

test('FR-DEC-026 AC-12: without a reason the banner shows no reason part, and the reason prefix is a key of both catalogs ending in its placeholder', async () => {
  const state = fake(record({ reviseReason: null } as Partial<DecisionRecord>));
  const { container } = await openWindow(state);
  assert.equal(container.querySelectorAll('.decision-revised-reason').length, 0);
  for (const catalog of [en, ko]) {
    const value = catalog['decision.revise.reason'];
    assert.equal(typeof value === 'string' && value.endsWith('{reason}'), true, String(value));
  }
  assert.equal(ko['decision.revise.reason'], '— 이유: {reason}');
});

test('FR-DEC-026 AC-12: the dot and the reason of the banner have rules in DecisionWindow.css, with no left colour strip', () => {
  for (const name of ['decision-revised-dot', 'decision-revised-reason']) {
    const rules = cssRules.filter((rule) => new RegExp('\\.' + name + '(?![\\w-])').test(rule.selector));
    assert.equal(rules.length > 0, true, name + ' has a rule');
    assert.equal(rules.some((rule) => /border-left|inset/.test(rule.body)), false, name);
  }
});

// ---- AC-16: the explanation answer card -----------------------------------------------------------

type DecisionExplanationView = import('../../src/components/decision/decisionModel.ts').DecisionExplanationView;

function explanation(id: string, readAt: string | null, body: string): DecisionExplanationView {
  return {
    id, itemNo: 2, question: 'Why two devices?', state: 'answered', askedAt: '2026-12-14T03:05:00.000Z', deliveryState: 'delivered',
    targetSessionKey: 'k-api', deliveredAt: '2026-12-14T03:05:00.000Z', readAt, reasons: [], actions: [], text: 'prompt', enterNotPressed: false,
    answers: [{ seq: 1, body, answeredAt: '2026-12-14T03:06:00.000Z', answeredBySessionKey: 'k-api', answeredByAlias: 'api-server' }],
  } as DecisionExplanationView;
}

test('FR-DEC-026 AC-16: an explanation answer card has a head with its author and, while unread, the badge of AC-12 beside it; a read answer has no badge', async () => {
  const state = fake(record({ changes: [], requestVersion: 1 }));
  const list = [explanation('Q1', null, 'Unread answer.'), explanation('Q2', '2026-12-14T03:07:00.000Z', 'Read answer.')];
  state.client.explanation!.list = async () => ({ ok: true, explanations: structuredClone(list) });
  state.client.explanation!.markRead = async () => ({ ok: true, explanations: structuredClone(list) });
  const { container } = await openWindow(state);
  const unread = container.querySelector('[data-explain-question="Q1"] .decision-explain-answer');
  const read = container.querySelector('[data-explain-question="Q2"] .decision-explain-answer');
  assert.equal(unread?.getAttribute('data-unread'), 'true');
  assert.equal(textOf(unread?.querySelector('.decision-explain-answer-head .decision-explain-who')), 'api-server');
  assert.equal(JSON.stringify([...(unread?.querySelectorAll('.decision-explain-answer-head .decision-change-mark') ?? [])].map((mark) => textOf(mark))),
    JSON.stringify([msg('decision.explain.unreadMark')]));
  assert.equal(textOf(read?.querySelector('.decision-explain-answer-head .decision-explain-who')), 'api-server');
  assert.equal(read?.querySelectorAll('.decision-change-mark').length, 0, 'a read answer has no badge');
});

test('FR-DEC-026 AC-16: the head of the explanation answer card has a rule in DecisionWindow.css and no left colour strip', () => {
  const head = cssRules.filter((rule) => /\.decision-explain-answer-head(?![\w-])/.test(rule.selector));
  assert.equal(head.some((rule) => /display:\s*flex/.test(rule.body)), true, 'the head lines up the author and the badge');
  assert.equal(head.some((rule) => /border-left|inset/.test(rule.body)), false);
});
