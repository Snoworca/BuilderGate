// FR-DEC-016: the export button of a decision surface, rendered under jsdom through DecisionWindow with a fake client:
// where it sits, what its menu offers, and how it shows preparing, done and failed. No network, no mermaid.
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
const { DecisionWindow, DecisionListWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionExportResult = import('../../src/components/decision/decisionModel.ts').DecisionExportResult;
type DecisionImportResult = import('../../src/components/decision/decisionModel.ts').DecisionImportResult;
type DecisionStagedImport = import('../../src/components/decision/decisionModel.ts').DecisionStagedImport;
type DecisionListClient = import('../../src/components/decision/decisionListModel.ts').DecisionListClient;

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
const menuRows = (): string[] => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((row) => row.textContent ?? '');
const menuRow = (text: string): Element | null => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((row) => (row.textContent ?? '').includes(text)) ?? null;

const listClient = { listAll: async () => [], dismiss: async () => ({ ok: true, decision: record() }) } as unknown as DecisionListClient;

/** The Blob link a download clicks: jsdom has no object URLs and does not download. */
const downloads: Array<{ href: string; download: string }> = [];
const revoked: string[] = [];
const urls = view().URL as unknown as Record<string, unknown>;
urls.createObjectURL = () => 'blob:decision-file';
urls.revokeObjectURL = (url: string) => { revoked.push(url); };
(globalThis.URL as unknown as Record<string, unknown>).createObjectURL = urls.createObjectURL;
(globalThis.URL as unknown as Record<string, unknown>).revokeObjectURL = urls.revokeObjectURL;
(view().HTMLAnchorElement.prototype as unknown as Record<string, unknown>).click = function click(this: HTMLAnchorElement) { downloads.push({ href: this.href, download: this.download }); };

const exportButton = () => one<HTMLButtonElement>('.decision-export-button');

test('FR-DEC-016 AC-1 FR-DEC-011 AC-12: the export button sits directly left of the one theme toggle on the window, page and mobile surfaces, and the list window has none', async () => {
  for (const [surface, header] of [['window', '.window-dialog-titlebar'], ['page', '.decision-surface-bar'], ['mobile', '.decision-surface-bar']] as const) {
    const cleanup = await render(windowOf(fake(), surface));
    assert.equal(await eventually(() => exportButton() !== null), true, surface + ': the button shows once the record is loaded');
    const button = exportButton()!;
    assert.equal(button.getAttribute('aria-label'), en['decision.export.label'], surface);
    assert.ok(button.closest(header), surface + ': in ' + header);
    assert.equal(button.nextElementSibling?.classList.contains('decision-theme-toggle'), true, surface + ': directly left of the theme toggle');
    assert.equal(document.querySelectorAll('.decision-theme-toggle').length, 1, surface + ': exactly one theme toggle');
    await cleanup();
  }
  await render(h(DecisionListWindow, { surface: 'window', rows: [], workspaceId: null, client: listClient, onClose: close }));
  assert.equal(document.querySelectorAll('.decision-theme-toggle').length, 1);
  assert.equal(exportButton(), null, 'the request list has no export button');
});

test('FR-DEC-016 AC-1: no export button shows before the record is loaded', async () => {
  const state = fake();
  let release: () => void = () => undefined;
  state.client.get = () => new Promise((resolve) => { release = () => resolve({ ok: true, decision: state.current }); });
  await render(windowOf(state));
  assert.equal(exportButton(), null);
  assert.equal(document.querySelectorAll('.decision-theme-toggle').length, 1);
  release();
  assert.equal(await eventually(() => exportButton() !== null), true);
});

test('FR-DEC-016 AC-2 AC-14: the menu names itself, warns that the file holds the whole request, offers the download in any status and the import only while pending, and Escape closes it with the focus back on the button', async () => {
  await render(windowOf(fake()));
  await eventually(() => exportButton() !== null);
  assert.equal(document.querySelector('[role="menu"]'), null);
  await press(exportButton());
  const rows = menuRows();
  assert.equal(rows.length, 3, JSON.stringify(rows));
  assert.ok(rows[0].includes(en['decision.export.menuTitle']) && rows[0].includes(en['decision.export.wholeRequest']), rows[0]);
  assert.deepEqual(rows.slice(1), [en['decision.export.download'], en['decision.export.importResult']]);
  assert.equal(menuRow(en['decision.export.menuTitle'])?.getAttribute('aria-disabled'), 'true', 'the warning line is not an action');
  await act(async () => { document.dispatchEvent(new (view().KeyboardEvent)('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  await settle();
  assert.equal(document.querySelector('[role="menu"]'), null, 'Escape closes the menu');
  assert.equal(document.activeElement, exportButton(), 'the focus is back on the export button');

  for (const cleanup of [...mounted]) await cleanup();
  await render(windowOf(fake(record({ status: 'decided', revision: 1, decidedAt: '2026-12-02T04:00:00.000Z', deliveryState: 'delivered' }))));
  await eventually(() => exportButton() !== null);
  await press(exportButton());
  assert.deepEqual(menuRows().slice(1), [en['decision.export.download']], 'a request that is not pending offers the download only');
});

test('FR-DEC-016 AC-3 AC-5 AC-6 AC-10 FR-DEC-011 AC-13: a download sets aria-busy, starts no second export, sends the theme and UI language, saves through a Blob link named by the server and announces the file', async () => {
  const state = fake();
  let release: (value: DecisionExportResult) => void = () => undefined;
  const ready = state.exportAnswer;
  state.exportAnswer = () => new Promise((resolve) => { release = resolve; });
  await render(windowOf(state));
  await eventually(() => exportButton() !== null);
  assert.equal(exportButton()!.getAttribute('aria-busy'), null);
  await press(exportButton());
  await press(menuRow(en['decision.export.download']));
  assert.equal(exportButton()!.getAttribute('aria-busy'), 'true');
  assert.equal(exportButton()!.getAttribute('data-export-phase'), 'preparing');
  assert.equal(one('.decision-export-preparing'), null, 'the preparing state is not drawn before 300 ms');
  await press(exportButton());
  assert.equal(document.querySelector('[role="menu"]'), null, 'a press while preparing opens nothing');
  await settle(330);
  assert.ok(one('.decision-export-preparing'), 'the preparing state is drawn after 300 ms');
  const sent = state.calls.filter(([name]) => name === 'exportHtml');
  assert.equal(sent.length, 1, 'no second export');
  assert.deepEqual(sent[0].slice(1), ['DR-0042', { theme: one('[data-decision-theme]')!.getAttribute('data-decision-theme'), uiLang: 'en', diagrams: [] }]);
  release(await ready());
  assert.equal(await eventually(() => exportButton()!.getAttribute('data-export-phase') === 'done'), true);
  assert.equal(exportButton()!.getAttribute('aria-busy'), null);
  assert.deepEqual(downloads, [{ href: 'blob:decision-file', download: 'DR-0042-Login persistence.html' }]);
  assert.equal(await eventually(() => revoked.length === 1), true, 'the object URL is revoked');
  const status = one('.decision-export-status');
  assert.equal(status?.getAttribute('role'), 'status');
  assert.ok(status?.textContent?.includes('DR-0042-Login persistence.html'), status?.textContent ?? '');
  await settle(2100);
  assert.equal(exportButton()!.getAttribute('data-export-phase'), 'idle', 'the check mark goes after 2 s');
  assert.equal(state.calls.some(([name]) => name === 'submit'), false);
});

test('FR-DEC-016 AC-7: a refused export returns the button to idle at once and shows the catalog reason with a retry that exports again', async () => {
  const state = fake();
  state.exportAnswer = async () => ({ ok: false, code: 'DECISION_EXPORT_TOO_LARGE', message: 'server text' });
  await render(windowOf(state));
  await eventually(() => exportButton() !== null);
  await press(exportButton());
  await press(menuRow(en['decision.export.download']));
  assert.equal(await eventually(() => one('.decision-export-failure') !== null), true);
  assert.deepEqual([exportButton()!.getAttribute('data-export-phase'), exportButton()!.getAttribute('aria-busy')], ['idle', null]);
  const failure = one('.decision-export-failure')!;
  assert.equal(failure.getAttribute('role'), 'status');
  assert.ok(failure.textContent?.includes(en['apiError.DECISION_EXPORT_TOO_LARGE']), failure.textContent ?? '');
  await press(one('.decision-export-retry'));
  assert.equal(state.calls.filter(([name]) => name === 'exportHtml').length, 2);
});
