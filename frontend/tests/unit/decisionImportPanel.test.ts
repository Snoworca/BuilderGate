// FR-DEC-018: importing a result that came back from an exported file, rendered under jsdom through DecisionWindow with
// a fake client: how the text is taken, what the checks and refusals show, the staged banner, the preview and the fill.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
(view().Element.prototype as unknown as Record<string, unknown>).scrollIntoView = () => undefined;

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
const { openDecisionWithImport, pendingDecisionImport, closeDecision, openDecision, openDecisionIds, showDecisionPage, subscribeDecisionList, takeDecisionImport, decisionWindowDialogId } = await import('../../src/components/decision/decisionWindowStore.ts');
const dialogStack = await import('../../src/components/dialog/dialogStack.ts');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionExportResult = import('../../src/components/decision/decisionModel.ts').DecisionExportResult;
type DecisionImportResult = import('../../src/components/decision/decisionModel.ts').DecisionImportResult;
type DecisionStagedImport = import('../../src/components/decision/decisionModel.ts').DecisionStagedImport;

const h = React.createElement;
const request = {
  title: 'Login persistence',
  items: [
    { key: 'store', type: 'single', title: 'Token store', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] },
    { key: 'copy', type: 'text', title: 'Expiry message' },
  ],
};

function record(over: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'DR-0042', title: 'Login persistence', status: 'pending', revision: 0, formTypes: ['single', 'text'],
    requesterSessionKey: 'k-api', requesterAlias: 'api-server', requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=DR-0042', replacesId: null,
    overallNote: null, createdAt: '2026-12-02T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, request: structuredClone(request), draft: [], answers: [], stagedImport: null, ...over,
  } as DecisionRecord;
}

interface Fake {
  client: DecisionClient;
  calls: Array<[string, ...unknown[]]>;
  current: DecisionRecord;
  exportAnswer: () => Promise<DecisionExportResult>;
  importAnswer: (text: string) => Promise<DecisionImportResult>;
}

function fake(start: DecisionRecord = record()): Fake {
  const state: Fake = {
    calls: [],
    current: start,
    exportAnswer: async () => ({ ok: true, blob: new Blob(['<!doctype html>'], { type: 'text/html' }), fileName: 'DR-0042-Login persistence.html', diagrams: { drawn: 0, asSource: 0 } }),
    importAnswer: async () => ({ ok: false, code: 'DECISION_RESULT_UNREADABLE', message: 'unreadable' }),
    client: undefined as unknown as DecisionClient,
  };
  const answer = async () => ({ ok: true as const, decision: state.current });
  state.client = {
    list: async () => [],
    get: answer,
    saveDraft: async (...args: unknown[]) => { state.calls.push(['saveDraft', ...args]); return answer(); },
    submit: async (...args: unknown[]) => { state.calls.push(['submit', ...args]); return answer(); },
    delivery: async () => ({
      ok: true, decision: state.current,
      delivery: { id: 'DR-0042', state: 'none', targetSessionKey: null, enter: false, reason: null, reasons: [], waitingSince: null, elapsedMs: null, insertNowEmphasised: false, failure: null, deliveredAt: null, text: 'preview', actions: [] },
    }),
    deliveryAction: async () => ({ ok: false, code: 'x', message: 'x' }),
    cancelDelivery: answer,
    targets: async () => [],
    correctionPreview: async () => ({ ok: true, previewText: '' }),
    exportHtml: async (...args: unknown[]) => { state.calls.push(['exportHtml', ...args]); return state.exportAnswer(); },
    importResult: async (id: string, text: string) => { state.calls.push(['importResult', id, text]); return state.importAnswer(text); },
    fillImport: async (...args: unknown[]) => { state.calls.push(['fillImport', ...args]); return answer(); },
    discardImport: async (...args: unknown[]) => { state.calls.push(['discardImport', ...args]); state.current = { ...state.current, stagedImport: null }; return answer(); },
  } as unknown as DecisionClient;
  return state;
}

const mounted = new Set<() => Promise<void>>();
const settle = async (ms = 10) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };

async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return cleanup;
}

test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  view().localStorage.clear();
});

async function eventually(condition: () => boolean, rounds = 200): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) {
    if (condition()) return true;
    await settle();
  }
  return condition();
}

const one = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const press = async (element: Element | null) => {
  assert.ok(element, 'the element to press is on screen');
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true })); });
  await settle();
};
const close = () => undefined;
const windowOf = (state: Fake, surface: 'window' | 'page' | 'mobile' = 'page') => h(DecisionWindow, { id: 'DR-0042', surface, client: state.client, onClose: close });
const menuRow = (text: string): Element | null => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((row) => (row.textContent ?? '').includes(text)) ?? null;

const staged = (over: Partial<DecisionStagedImport> = {}): DecisionStagedImport => ({
  decidedBy: 'Kim Lee', decidedAt: '2026-12-05T01:02:03.000Z', stagedBy: 'user', stagedByAlias: null, stagedAt: '2026-12-05T02:00:00.000Z', filled: false,
  previewText: '[BuilderGate decision request DR-0042 answer] Login persistence\n1. Token store → (cookie) Cookie',
  answers: [{ itemNo: 1, itemKey: 'store', selectedOptionKeys: ['cookie'], otherText: null, text: null, note: null, via: 'user' }],
  ...over,
});
const RESULT = 'Summary\n-----\nBGDR1:abc;';
const CHECKS = [{ check: 'request', ok: true }, { check: 'document', ok: true }, { check: 'pending', ok: true }, { check: 'answers', ok: true, answered: 1, total: 2 }];

const type = async (element: HTMLTextAreaElement | null, value: string) => {
  assert.ok(element, 'the text field is on screen');
  await act(async () => {
    Object.getOwnPropertyDescriptor(view().HTMLTextAreaElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new (view().Event)('input', { bubbles: true }));
  });
  await settle();
};
const textFile = (text: string, name = 'result.txt') => new (view().File)([text], name, { type: 'text/plain' });
const panel = () => one('.decision-import-panel');
const field = () => one<HTMLTextAreaElement>('.decision-import-text');
const imports = (state: Fake) => state.calls.filter(([name]) => name === 'importResult');

async function openPanel(state: Fake): Promise<void> {
  await render(windowOf(state));
  assert.equal(await eventually(() => one('.decision-export-button') !== null), true);
  await press(one('.decision-export-button'));
  await press(menuRow(en['decision.export.importResult']));
  assert.ok(panel(), 'the import panel is open');
}

test('FR-DEC-018 AC-1 AC-2: the result is taken by paste, from a .txt file and from a file dropped on the window, and a text above 64 KiB is refused before any upload', async () => {
  const state = fake();
  await openPanel(state);
  await type(field(), RESULT);
  await press(one('.decision-import-check'));
  assert.deepEqual(imports(state), [['importResult', 'DR-0042', RESULT]]);

  const input = one<HTMLInputElement>('.decision-import-file');
  assert.ok(input);
  assert.deepEqual([input.type, input.accept], ['file', '.txt,text/plain']);
  Object.defineProperty(input, 'files', { configurable: true, value: [textFile('from a file\n-----\nBGDR1:file;')] });
  await act(async () => { input.dispatchEvent(new (view().Event)('change', { bubbles: true })); });
  assert.equal(await eventually(() => field()?.value === 'from a file\n-----\nBGDR1:file;'), true, 'the file is read as text into the field');

  await press(one('.decision-import-cancel'));
  assert.equal(panel(), null);
  const drop = new (view().Event)('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: { files: [textFile('dropped\n-----\nBGDR1:drop;')], types: ['Files'] } });
  await act(async () => { one('.decision-view')!.dispatchEvent(drop); });
  assert.equal(await eventually(() => field()?.value === 'dropped\n-----\nBGDR1:drop;'), true, 'a dropped file opens the panel with its text');
  assert.equal(drop.defaultPrevented, true, 'the browser does not open the dropped file');

  await type(field(), 'x'.repeat(64 * 1024 + 1));
  await press(one('.decision-import-check'));
  assert.equal(imports(state).length, 1, 'nothing is uploaded');
  const problem = one('.decision-import-problem');
  assert.deepEqual([problem?.getAttribute('role'), problem?.textContent], ['status', en['apiError.DECISION_RESULT_TOO_LARGE']]);
});

test('FR-DEC-018 AC-3: a refusal shows the one catalog line of its code, with a link to the replacing request when the request was superseded', async () => {
  const state = fake();
  await openPanel(state);
  for (const code of ['DECISION_RESULT_UNREADABLE', 'DECISION_RESULT_OTHER_REQUEST', 'DECISION_RESULT_STALE', 'DECISION_RESULT_TOO_LARGE']) {
    state.importAnswer = async () => ({ ok: false, code, message: 'server text for ' + code });
    await type(field(), RESULT + code);
    await press(one('.decision-import-check'));
    assert.equal(await eventually(() => one('.decision-import-problem')?.textContent === en['apiError.' + code]), true, code + ': ' + one('.decision-import-problem')?.textContent);
    assert.equal(document.querySelectorAll('.decision-import-problem').length, 1, 'one line');
    assert.equal(one('.decision-import-replaced'), null);
  }
  state.importAnswer = async () => ({ ok: false, code: 'DECISION_STATE_CONFLICT', message: 'conflict', decision: record({ status: 'superseded', replacedBy: 'DR-0043' }) });
  await type(field(), RESULT);
  await press(one('.decision-import-check'));
  assert.equal(await eventually(() => one('.decision-import-replaced') !== null), true);
  assert.equal(one('.decision-import-problem')?.textContent, en['apiError.DECISION_STATE_CONFLICT']);
  assert.ok(one('.decision-import-replaced')!.textContent?.includes('DR-0043'));
});

test('FR-DEC-018 AC-3 AC-5 AC-6 SEC-DEC-003 AC-14: an accepted result shows its checks and the preview: the decider with the not-verified wording and the file time, the server text as plain text, the items that differ and who put it here', async () => {
  const hostile = { decidedBy: '<img src=x onerror=alert(1)> **Kim**', previewText: 'line one\n<script>alert(1)</script>\n[link](javascript:alert(1))\n<b>bold</b>' };
  const state = fake();
  state.importAnswer = async () => {
    state.current = record({ stagedImport: staged(hostile) });
    return { ok: true, decidedBy: hostile.decidedBy, decidedAt: '2026-12-05T01:02:03.000Z', checks: CHECKS, previewText: hostile.previewText } as DecisionImportResult;
  };
  await openPanel(state);
  await type(field(), RESULT);
  await press(one('.decision-import-check'));
  assert.equal(await eventually(() => one('.decision-import-preview-text') !== null), true);
  const checks = one('.decision-import-checks');
  assert.equal(checks?.getAttribute('role'), 'status');
  assert.equal(checks?.querySelectorAll('li').length, 4);
  assert.ok(checks?.textContent?.includes(en['decision.import.check.request']) && checks.textContent.includes('1 / 2'), checks?.textContent ?? '');
  const decider = one('.decision-import-decider')!;
  assert.ok(decider.textContent?.includes(hostile.decidedBy) && decider.textContent.includes(en['decision.import.nameNotVerified']), decider.textContent ?? '');
  assert.ok(one('.decision-import-time')?.textContent?.includes('2026'), one('.decision-import-time')?.textContent ?? '');
  assert.equal(one('.decision-import-preview-text')!.textContent, hostile.previewText, 'the server preview, as plain text');
  assert.equal(panel()!.querySelector('img, script, a, b'), null, 'no markup comes out of the decider name or the result text');
  assert.equal(panel()!.querySelector('.decision-md'), null, 'not through the markdown renderer');
  assert.deepEqual([...panel()!.querySelectorAll('[data-import-diff-item]')].map((mark) => mark.getAttribute('data-import-diff-item')), ['1'], 'item 1 differs from the empty draft, item 2 does not');
  const origin = one('.decision-import-origin')!;
  assert.equal(origin.textContent, en['decision.import.stagedByYou']);
  assert.equal(origin.querySelector('svg'), null);
  assert.ok(one('.decision-import-cancel') && one('.decision-import-fill'));
});

test('FR-DEC-018 AC-4 AC-6: a pending request with an unfilled staged result shows the waiting banner, worded for an agent session with its alias and a warning icon in the preview, and discard removes it', async () => {
  const byAgent = fake(record({ stagedImport: staged({ stagedBy: 'k-worker', stagedByAlias: 'worker-2' }) }));
  await render(windowOf(byAgent));
  assert.equal(await eventually(() => one('.decision-import-banner') !== null), true);
  const banner = one('.decision-import-banner')!;
  assert.equal(banner.getAttribute('role'), 'status');
  assert.ok(banner.textContent?.includes(en['decision.import.waitingFromAgent'].replace('{alias}', 'worker-2')), banner.textContent ?? '');
  await press(one('.decision-import-banner-review'));
  assert.ok(one('.decision-import-preview-text'), 'the banner opens the same preview as a manual import');
  const origin = one('.decision-import-origin')!;
  assert.ok(origin.textContent?.includes(en['decision.import.stagedByAgent'].replace('{alias}', 'worker-2')), origin.textContent ?? '');
  assert.ok(origin.querySelector('svg'), 'the agent origin is drawn with the warning icon');
  await press(one('.decision-import-cancel'));
  await press(one('.decision-import-banner-discard'));
  assert.deepEqual(byAgent.calls.filter(([name]) => name === 'discardImport'), [['discardImport', 'DR-0042']]);
  assert.equal(await eventually(() => one('.decision-import-banner') === null), true);

  for (const cleanup of [...mounted]) await cleanup();
  await render(windowOf(fake(record({ stagedImport: staged() }))));
  assert.equal(await eventually(() => one('.decision-import-banner') !== null), true);
  assert.ok(one('.decision-import-banner')!.textContent?.includes(en['decision.import.waiting']));
  for (const cleanup of [...mounted]) await cleanup();
  await render(windowOf(fake(record({ stagedImport: staged({ filled: true }) }))));
  await eventually(() => one('.decision-export-button') !== null);
  assert.equal(one('.decision-import-banner'), null, 'a filled result needs no banner');
  for (const cleanup of [...mounted]) await cleanup();
  await render(windowOf(fake(record({ status: 'dismissed', stagedImport: null }))));
  await eventually(() => one('.decision-export-button') !== null);
  assert.equal(one('.decision-import-banner'), null);
});

test('FR-DEC-018 AC-7: fill with this calls the fill route, sets the form from the returned draft, closes the panel and never submits', async () => {
  const state = fake(record({ stagedImport: staged() }));
  state.client.fillImport = async (id: string) => {
    state.calls.push(['fillImport', id]);
    state.current = record({
      stagedImport: staged({ filled: true }),
      draft: [{ requestId: 'DR-0042', revision: 0, itemNo: 1, itemKey: 'store', formType: 'single', selectedOptionKeys: ['cookie'], otherText: null, text: null, note: null, via: 'user', updatedAt: '2026-12-05T02:00:01.000Z' }],
    });
    return { ok: true, decision: state.current };
  };
  await render(windowOf(state));
  assert.equal(await eventually(() => one('.decision-import-banner') !== null), true);
  assert.equal(document.querySelectorAll('[data-option-key] input:checked').length, 0, 'no option chosen; the Press Enter too switch is not an answer');
  await press(one('.decision-import-banner-review'));
  await press(one('.decision-import-fill'));
  assert.equal(await eventually(() => panel() === null), true, 'the panel closes');
  assert.deepEqual(state.calls.filter(([name]) => name === 'fillImport'), [['fillImport', 'DR-0042']]);
  const checked = [...document.querySelectorAll<HTMLInputElement>('[data-option-key] input:checked')];
  assert.equal(checked.length, 1, 'the form shows the filled choice');
  assert.ok(checked[0].closest('label, li, div')?.textContent?.includes('Cookie'));
  assert.equal(one('.decision-import-banner'), null);
  assert.equal(state.calls.some(([name]) => name === 'submit'), false, 'the panel never decides');
  assert.ok([...document.querySelectorAll('button')].some((button) => button.textContent === en['decision.summary.decide']), 'the normal Decide is still the way to decide');
});

test('FR-DEC-018 AC-2: a chosen or dropped file above 64 KiB is refused by its size and is never read', async () => {
  const reads: string[] = [];
  const bigFile = (name: string): File => {
    const file = textFile('small\n-----\nBGDR1:big;', name);
    Object.defineProperty(file, 'size', { configurable: true, value: 64 * 1024 + 1 });
    Object.defineProperty(file, 'text', { configurable: true, value: () => { reads.push(name); return Promise.resolve('the text of ' + name); } });
    return file;
  };
  const state = fake();
  await openPanel(state);
  await type(field(), 'typed before');
  const input = one<HTMLInputElement>('.decision-import-file');
  assert.ok(input);
  Object.defineProperty(input, 'files', { configurable: true, value: [bigFile('chosen.txt')] });
  await act(async () => { input.dispatchEvent(new (view().Event)('change', { bubbles: true })); });
  await settle(50);
  assert.deepEqual(reads, [], 'the chosen file is not read');
  const chosenProblem = one('.decision-import-problem');
  assert.deepEqual([chosenProblem?.getAttribute('role'), chosenProblem?.textContent], ['status', en['apiError.DECISION_RESULT_TOO_LARGE']]);
  assert.equal(field()?.value, 'typed before', 'the text field keeps what it had');

  await press(one('.decision-import-cancel'));
  assert.equal(panel(), null);
  const drop = new (view().Event)('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: { files: [bigFile('dropped.txt')], types: ['Files'] } });
  await act(async () => { one('.decision-view')!.dispatchEvent(drop); });
  assert.equal(await eventually(() => panel() !== null, 20), true, 'a dropped file that is too large opens the panel');
  assert.deepEqual(reads, [], 'the dropped file is not read');
  const droppedProblem = one('.decision-import-problem');
  assert.deepEqual([droppedProblem?.getAttribute('role'), droppedProblem?.textContent], ['status', en['apiError.DECISION_RESULT_TOO_LARGE']]);
  assert.equal(field()?.value, '');
  assert.equal(drop.defaultPrevented, true);
  assert.equal(imports(state).length, 0, 'nothing is uploaded');
});

// Review gap of the final review: no test named FR-DEC-016 AC-13.
test('FR-DEC-016 AC-13: the export and import strings are decision.export.* and decision.import.* keys of both catalogs, read at render time, with no Korean literal in the source, no particle right after a placeholder and the file time in the UI language', async () => {
  const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
  const own = (catalog: Record<string, string>) => Object.keys(catalog).filter((key) => /^decision\.(?:export|import)\./.test(key)).sort();
  assert.ok(own(en).length >= 30, 'the scan finds the keys (' + own(en).length + ')');
  assert.deepEqual(own(ko), own(en));
  assert.deepEqual(own(en).filter((key) => en[key].trim() === '' || ko[key].trim() === ''), []);

  const sources = ['DecisionExportButton.tsx', 'DecisionImportPanel.tsx', 'decisionExportModel.ts']
    .map((name) => readFileSync(new URL('../../src/components/decision/' + name, import.meta.url), 'utf8'));
  const named = new Set(sources.flatMap((source) => [...source.matchAll(/'(decision\.(?:export|import)\.[\w.]+)'/g)].map((match) => match[1])));
  assert.ok(named.size >= 20, 'the scan finds the keys the components name (' + named.size + ')');
  assert.deepEqual([...named].filter((key) => !(key in en) || !(key in ko)), [], 'keys named in the source and missing in a catalog');
  assert.deepEqual(sources.map((source) => /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]/.test(source)), [false, false, false], 'no Korean literal');
  const particle = /\}(?:을|를|이|가|은|는|와|과|로|으로)(?![\uac00-\ud7a3])/;
  assert.deepEqual(own(ko).filter((key) => particle.test(ko[key])), [], 'a sound-dependent particle right after a placeholder');

  const decidedAt = '2026-12-05T01:02:03.000Z';
  const inLanguage = (lang: string) => new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(decidedAt));
  assert.notEqual(inLanguage('ko'), inLanguage('en'), 'the two languages write this time differently');
  const state = fake(record({ stagedImport: staged({ decidedAt }) }));
  installCatalog('ko', ko);
  try {
    await render(windowOf(state));
    assert.equal(await eventually(() => one('.decision-export-button') !== null), true);
    await press(one('.decision-export-button'));
    const menu = one('[role="menu"]');
    assert.ok(menu?.textContent?.includes(ko['decision.export.menuTitle']) && menu.textContent.includes(ko['decision.export.importResult']), menu?.textContent ?? '');
    await press(one('.decision-import-banner-review'));
    assert.equal(await eventually(() => one('.decision-import-time') !== null), true);
    assert.equal(one('.decision-import-time')?.textContent, inLanguage('ko'));
    assert.ok(panel()?.textContent?.includes(ko['decision.import.nameNotVerified']) && !panel()?.textContent?.includes(en['decision.import.nameNotVerified']), panel()?.textContent ?? '');
  } finally {
    installCatalog('en', en);
  }
});

test('FR-MSG-039 AC-9: a result file from a room opens the import panel with its text, and the unchanged import checks it', async () => {
  const state = fake();
  openDecisionWithImport('DR-0042', RESULT);
  try {
    await render(windowOf(state));
    assert.equal(await eventually(() => panel() !== null), true, 'the import panel opens by itself');
    assert.equal(field()?.value, RESULT);
    assert.equal(pendingDecisionImport('DR-0042'), null, 'the text is taken once');
    await press(one('.decision-import-check'));
    assert.deepEqual(imports(state), [['importResult', 'DR-0042', RESULT]]);
  } finally {
    closeDecision('DR-0042');
  }
});

/** Drops a pending import a test left, so no later window opens its panel with it. */
function forgetPendingImport(id: string): void {
  const pending = pendingDecisionImport(id);
  if (pending !== null) takeDecisionImport(id, pending.n);
}

test('FR-MSG-039 AC-9 FR-DEC-010 AC-1: a result file for the request shown as the full page tells the page window and opens no second window', () => {
  showDecisionPage('DR-0042');
  let told = 0;
  const stop = subscribeDecisionList(() => { told += 1; });
  try {
    openDecisionWithImport('DR-0042', RESULT);
    assert.ok(told >= 1, 'the page window hears of the pending import, so its panel opens');
    assert.equal(pendingDecisionImport('DR-0042')?.text, RESULT);
    assert.equal(openDecisionIds().includes('DR-0042'), false, 'the page request opens no window');
  } finally {
    stop();
    showDecisionPage(null);
    forgetPendingImport('DR-0042');
  }
});

test('FR-MSG-039 AC-9: a result file for a request whose window is open brings that window to the front', () => {
  const unregisterWindow = dialogStack.registerDialogStackEntry({ token: 'decision-DR-0042', dialogId: decisionWindowDialogId('DR-0042'), mode: 'modeless' });
  // FR-DEC-020 AC-3: opening a request brings its window forward, so the other window opens after it.
  openDecision('DR-0042');
  const unregisterOther = dialogStack.registerDialogStackEntry({ token: 'other-window', dialogId: 'other-window', mode: 'modeless' });
  const frontId = () => dialogStack.getDialogStackEntries('modeless').at(-1)?.dialogId ?? '';
  try {
    assert.equal(frontId(), 'other-window', 'another window is in front');
    openDecisionWithImport('DR-0042', RESULT);
    assert.equal(frontId(), decisionWindowDialogId('DR-0042'), 'the window the text fills comes to the front');
  } finally {
    unregisterOther();
    unregisterWindow();
    closeDecision('DR-0042');
    forgetPendingImport('DR-0042');
  }
});
