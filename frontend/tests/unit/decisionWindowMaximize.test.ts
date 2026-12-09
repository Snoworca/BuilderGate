// FR-DEC-003 AC-17..AC-20: the decision window and the pending list window maximize over the terminal stage from a
// title bar control, return to where they were, and keep that apart from what is stored. Rendered under jsdom
// through DecisionWindow and DecisionListWindow with fake clients (test:unit:decision). A second jsdom window stands
// in for the separate browser window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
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
const { DecisionWindow, DecisionListWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
const { ICON_GLYPHS } = await import('../../src/components/common/iconGlyphs.ts');
const { readDialogGeometry, writeDialogGeometry } = await import('../../src/components/dialog/dialogGeometry.ts');
const { MOBILE_LAYOUT_QUERY } = await import('../../src/utils/layoutMode.ts');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionListClient = import('../../src/components/decision/decisionListModel.ts').DecisionListClient;

const h = React.createElement;
const MAXIMIZE = en['decision.window.maximize'] ?? '\u0000missing decision.window.maximize';

function record(id: string): DecisionRecord {
  return {
    id, title: 'Login persistence', status: 'pending', revision: 0, formTypes: ['single'],
    requesterSessionKey: 'k-api', requesterAlias: 'api-server', requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=' + id, replacesId: null,
    overallNote: null, createdAt: '2026-12-02T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, draft: [], answers: [], stagedImport: null,
    request: { title: 'Login persistence', items: [{ key: 'store', type: 'single', title: 'Token store', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] }] },
  } as unknown as DecisionRecord;
}

function client(id: string): DecisionClient {
  const answer = async () => ({ ok: true as const, decision: record(id) });
  return {
    list: async () => [], get: answer, saveDraft: answer, submit: answer, cancelDelivery: answer,
    delivery: async () => ({
      ok: true, decision: record(id),
      delivery: { id, state: 'none', targetSessionKey: null, enter: false, reason: null, reasons: [], waitingSince: null, elapsedMs: null, insertNowEmphasised: false, failure: null, deliveredAt: null, text: 'preview', actions: [] },
    }),
    deliveryAction: async () => ({ ok: false, code: 'x', message: 'x' }),
    targets: async () => [],
    correctionPreview: async () => ({ ok: true, previewText: '' }),
    exportHtml: async () => ({ ok: false, code: 'x', message: 'x' }),
    importResult: async () => ({ ok: false, code: 'x', message: 'x' }),
    fillImport: answer, discardImport: answer,
  } as unknown as DecisionClient;
}
const listClient: DecisionListClient = { listAll: async () => [], dismiss: async () => ({ ok: false, code: 'x', message: 'x' }) };

// ---- the separate window ----

const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';
function fakePopup(): View {
  const win = new JSDOM(POPOUT_PAGE, { url: 'https://localhost:2222/popout.html', pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  win.close = () => { closed = true; };
  win.focus = () => undefined;
  (win as unknown as Record<string, unknown>).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  return win;
}
let nextPopup: View | null = null;
view().open = (() => nextPopup) as View['open'];

// ---- the screen ----

// A desktop screen the stage fits in, so no window is fitted to the viewport while the test reads it.
Object.defineProperty(view(), 'innerWidth', { configurable: true, value: 1600 });
Object.defineProperty(view(), 'innerHeight', { configurable: true, value: 1000 });

/**
 * Rnd measures its offset from its parent once, at mount, from the position it mounts at; jsdom lays nothing out,
 * so the drawn translate is that position plus the window's rect. A window stored at the origin mounts there, and
 * its translate is then its rect.
 */
function storeAtOrigin(dialogId: string, size = { width: 760, height: 560 }): { x: number; y: number; width: number; height: number } {
  const rect = { x: 0, y: 0, ...size };
  writeDialogGeometry(dialogId, rect);
  return rect;
}

// ---- the stage the window maximizes over ----

let stageBox = { left: 240, top: 80, width: 1000, height: 600 };
const stage = document.createElement('div');
stage.className = 'terminal-workspace-stage';
stage.getBoundingClientRect = () => ({ ...stageBox, x: stageBox.left, y: stageBox.top, right: stageBox.left + stageBox.width, bottom: stageBox.top + stageBox.height, toJSON: () => ({}) }) as DOMRect;
document.body.appendChild(stage);

// ---- rendering ----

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
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  for (const cleanup of [...mounted]) await cleanup();
  view().localStorage.clear();
  stageBox = { left: 240, top: 80, width: 1000, height: 600 };
  nextPopup = null;
});

async function eventually(condition: () => boolean, rounds = 200): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) {
    if (condition()) return true;
    await settle();
  }
  return condition();
}
const press = async (element: Element | null | undefined) => {
  assert.ok(element, 'the element to press is on screen');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
};

/** The window of a dialog id, and its maximize control there. */
const windowOf = (dialogId: string, doc: Document = document) => doc.querySelector('[aria-labelledby="' + dialogId + '-title"]')?.closest('.window-dialog') as HTMLElement | null;
const maximizeIn = (root: ParentNode | null | undefined) => root?.querySelector<HTMLButtonElement>('.window-dialog-titlebar button[aria-label="' + MAXIMIZE + '"]') ?? null;
/** Where Rnd draws the window: its translate and its size. */
function drawnRect(element: HTMLElement | null): { x: number; y: number; width: number; height: number } {
  assert.ok(element, 'the window is drawn');
  const move = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(element.style.transform);
  assert.ok(move, 'transform: ' + element.style.transform);
  return { x: Number(move[1]), y: Number(move[2]), width: parseFloat(element.style.width), height: parseFloat(element.style.height) };
}
const resizeHandles = (element: HTMLElement | null) => [...(element?.querySelectorAll<HTMLElement>('div') ?? [])].filter((div) => /resize/.test(div.style.cursor)).length;
const paths = (button: Element | null) => [...(button?.querySelectorAll('path') ?? [])].map((path) => path.getAttribute('d') ?? '');

/** The title bar controls, left to right, by what they are. */
function titlebarOrder(dialogId: string): string[] {
  const bar = windowOf(dialogId)?.querySelector('.window-dialog-titlebar');
  assert.ok(bar, 'the title bar');
  return [...bar.querySelectorAll('button')].filter((button) => button.closest('[role="menu"]') === null).map((button) => {
    const label = button.getAttribute('aria-label') ?? '';
    if (button.className.includes('decision-export-button')) return 'export';
    if (button.className.includes('decision-theme-toggle')) return 'theme';
    if (label === MAXIMIZE) return 'maximize';
    if (label === en['dialog.popout.open']) return 'popout';
    if (label === en['common.close']) return 'close';
    // FR-DEC-021 AC-6: the list window docks to the sidebar.
    if (label === en['decision.dock.attach']) return 'dock';
    return '?' + label;
  });
}

const listWindow = (surface: 'window' | 'page' | 'mobile' = 'window', onClose: () => void = () => undefined) =>
  h(DecisionListWindow, { surface, rows: [], workspaceId: null, client: listClient, onClose });
const decisionWindow = (id: string, onClose: () => void = () => undefined) => h(DecisionWindow, { id, surface: 'window', client: client(id), onClose });

// @req FR-DEC-003 AC-17
test('FR-DEC-003 AC-17 FR-DEC-021 AC-6: the decision window title bar reads export, theme, maximize, pop-out, close; the list reads dock, theme, maximize, pop-out, close', async () => {
  await render(decisionWindow('DR-1'));
  assert.ok(await eventually(() => windowOf('decision-window-DR-1')?.querySelector('.decision-export-button') != null), 'the request loaded');
  assert.deepEqual(titlebarOrder('decision-window-DR-1'), ['export', 'theme', 'maximize', 'popout', 'close']);
  await render(listWindow());
  assert.deepEqual(titlebarOrder('decision-list'), ['dock', 'theme', 'maximize', 'popout', 'close']);
});

// @req FR-DEC-003 AC-17
test('FR-DEC-003 AC-17: the maximize control is an aria-pressed toggle drawing maximize, then restore, with its label in both catalogs', async () => {
  assert.ok(typeof en['decision.window.maximize'] === 'string' && en['decision.window.maximize'] !== '', 'en decision.window.maximize');
  assert.ok(typeof ko['decision.window.maximize'] === 'string' && ko['decision.window.maximize'] !== '', 'ko decision.window.maximize');
  await render(listWindow());
  const control = maximizeIn(windowOf('decision-list'));
  assert.ok(control, 'the maximize control');
  assert.equal(control.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(paths(control), [...ICON_GLYPHS.maximize.paths]);
  await press(control);
  const pressed = maximizeIn(windowOf('decision-list'));
  assert.equal(pressed?.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(paths(pressed), [...ICON_GLYPHS.restore.paths]);
});

// @req FR-DEC-003 AC-17
test('FR-DEC-003 AC-17: the phone and page surfaces show no maximize control', async () => {
  await render(listWindow('mobile'));
  await render(h(DecisionWindow, { id: 'DR-2', surface: 'page', client: client('DR-2'), onClose: () => undefined }));
  await settle(30);
  assert.equal(document.querySelectorAll('button[aria-label="' + MAXIMIZE + '"]').length, 0);
});

// @req FR-DEC-003 AC-18
test('FR-DEC-003 AC-18: maximized, the window fills the terminal stage, follows it when it resizes, and cannot be resized', async () => {
  storeAtOrigin('decision-list');
  await render(listWindow());
  const win = () => windowOf('decision-list');
  assert.ok(resizeHandles(win()) > 0, 'a normal window has resize handles');
  await press(maximizeIn(win()));
  assert.deepEqual(drawnRect(win()), { x: 240, y: 80, width: 1000, height: 600 });
  assert.equal(resizeHandles(win()), 0, 'no resize handles while maximized');
  stageBox = { left: 0, top: 80, width: 1240, height: 640 };
  await act(async () => { view().dispatchEvent(new (view().Event)('resize')); });
  await settle();
  assert.deepEqual(drawnRect(win()), { x: 0, y: 80, width: 1240, height: 640 }, 'the stage moved and grew');
});

// @req FR-DEC-003 AC-18
test('FR-DEC-003 AC-18: one shared stage-rect hook serves the file explorer and the decision window, and WindowDialog gains no maximize property', () => {
  const explorer = readText('../../src/components/fileExplorer/FileExplorerWindow.tsx');
  const decision = readText('../../src/components/decision/DecisionWindow.tsx');
  const hook = readText('../../src/hooks/useStageRect.ts');
  assert.match(hook, /export function useStageRect\(/);
  for (const [name, text] of [['FileExplorerWindow', explorer], ['DecisionWindow', decision]] as const) {
    assert.doesNotMatch(text, /function useStageRect\(/, name + ' keeps no copy of the hook');
    assert.match(text, /import \{ useStageRect \} from '\.\.\/\.\.\/hooks\/useStageRect(?:\.ts)?'/, name + ' imports the shared hook');
  }
  const dialog = readText('../../src/components/dialog/WindowDialog.tsx');
  assert.doesNotMatch(dialog.slice(dialog.indexOf('export interface WindowDialogHostProps'), dialog.indexOf('export function WindowDialog(')), /maximi[sz]/i);
});

// @req FR-DEC-003 AC-19
test('FR-DEC-003 AC-19: restore returns to the rect from before maximizing, and closing a maximized window stores that rect, so it reopens normal', async () => {
  const stored = storeAtOrigin('decision-list');
  const cleanup = await render(listWindow());
  const win = () => windowOf('decision-list');
  const before = drawnRect(win());
  assert.deepEqual(before, stored, 'the window opened where it was stored');
  await press(maximizeIn(win()));
  await press(maximizeIn(win()));
  assert.deepEqual(drawnRect(win()), before, 'restored');
  await press(maximizeIn(win()));
  await press(win()?.querySelector('.window-dialog-close'));
  await cleanup();
  const viewport = { width: view().innerWidth, height: view().innerHeight };
  assert.deepEqual(readDialogGeometry('decision-list', { x: 1, y: 1, width: 300, height: 300 }, viewport, { width: 1, height: 1 }), before, 'the stored rect is the one before maximizing');
  await render(listWindow());
  assert.equal(maximizeIn(windowOf('decision-list'))?.getAttribute('aria-pressed'), 'false', 'reopened as a normal window');
  assert.deepEqual(drawnRect(windowOf('decision-list')), before);
});

// @req FR-DEC-003 AC-17 AC-20
test('FR-DEC-003 AC-17 AC-20: while out the control is hidden, and a window maximized before it went out is maximized again back in the page', async () => {
  storeAtOrigin('decision-list');
  await render(listWindow());
  await press(maximizeIn(windowOf('decision-list')));
  const popup = fakePopup();
  nextPopup = popup;
  await press(windowOf('decision-list')?.querySelector('[aria-label="' + en['dialog.popout.open'] + '"]'));
  await act(async () => {
    if (popup.document.readyState !== 'complete') await new Promise<void>((resolve) => { popup.addEventListener('load', () => resolve(), { once: true }); });
  });
  await settle();
  assert.ok(popup.document.querySelector('.window-dialog-titlebar'), 'the window is out');
  assert.equal(maximizeIn(popup.document), null, 'no maximize control while out');
  await press(popup.document.querySelector('[aria-label="' + en['dialog.popout.dock'] + '"]'));
  await settle();
  assert.equal(maximizeIn(windowOf('decision-list'))?.getAttribute('aria-pressed'), 'true', 'still maximized');
  assert.deepEqual(drawnRect(windowOf('decision-list')), { x: 240, y: 80, width: 1000, height: 600 });
});

// @req FR-DEC-003 AC-20
test('FR-DEC-003 AC-20: each decision window maximizes on its own, and Escape does the same maximized or not', async () => {
  let closes = 0;
  await render(decisionWindow('DR-7', () => { closes += 1; }));
  await render(decisionWindow('DR-8'));
  assert.ok(await eventually(() => maximizeIn(windowOf('decision-window-DR-8')) !== null && maximizeIn(windowOf('decision-window-DR-7')) !== null));
  const escape = () => act(async () => { windowOf('decision-window-DR-7')?.querySelector('.decision-surface')?.dispatchEvent(new (view().KeyboardEvent)('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  await escape();
  const closesNormal = closes;
  assert.equal(closesNormal, 1, 'Escape closed the normal window once');
  await press(maximizeIn(windowOf('decision-window-DR-7')));
  assert.equal(maximizeIn(windowOf('decision-window-DR-7'))?.getAttribute('aria-pressed'), 'true');
  assert.equal(maximizeIn(windowOf('decision-window-DR-8'))?.getAttribute('aria-pressed'), 'false', 'the other window stays as it was');
  await escape();
  assert.equal(closes - closesNormal, closesNormal, 'Escape did what it does in a normal window');
  assert.equal(maximizeIn(windowOf('decision-window-DR-7'))?.getAttribute('aria-pressed'), 'true', 'Escape does not restore');
});

// @req FR-UIDS-033 AC-1 AC-3
test('FR-UIDS-033 AC-1 AC-3: double-clicking the decision title bar toggles maximize, and does nothing while the window is out', async () => {
  await render(listWindow());
  const title = () => windowOf('decision-list')?.querySelector('.window-dialog-title') ?? null;
  const doubleClick = async (element: Element | null) => {
    assert.ok(element, 'the title');
    const win = element.ownerDocument.defaultView as View;
    await act(async () => {
      element.dispatchEvent(new (win.PointerEvent ?? win.MouseEvent)('pointerdown', { bubbles: true, cancelable: true, clientX: 300, clientY: 90 }));
      element.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 300, clientY: 90 }));
    });
    await settle();
  };
  await doubleClick(title());
  assert.equal(maximizeIn(windowOf('decision-list'))?.getAttribute('aria-pressed'), 'true');
  await doubleClick(title());
  assert.equal(maximizeIn(windowOf('decision-list'))?.getAttribute('aria-pressed'), 'false');
  const popup = fakePopup();
  nextPopup = popup;
  await press(windowOf('decision-list')?.querySelector('[aria-label="' + en['dialog.popout.open'] + '"]'));
  await act(async () => {
    if (popup.document.readyState !== 'complete') await new Promise<void>((resolve) => { popup.addEventListener('load', () => resolve(), { once: true }); });
  });
  await settle();
  await doubleClick(popup.document.querySelector('.window-dialog-title'));
  await press(popup.document.querySelector('[aria-label="' + en['dialog.popout.dock'] + '"]'));
  await settle();
  assert.equal(maximizeIn(windowOf('decision-list'))?.getAttribute('aria-pressed'), 'false', 'the double click out of the page changed nothing');
});

/** Runs with the phone layout matched by width, a mouse still the pointer. */
async function inMobileLayout(run: () => Promise<void>): Promise<void> {
  const original = view().matchMedia;
  const matchMedia = (query: string) => ({ matches: query === MOBILE_LAYOUT_QUERY, media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
  view().matchMedia = matchMedia as never;
  (globalThis as Record<string, unknown>).matchMedia = matchMedia;
  try {
    await run();
  } finally {
    view().matchMedia = original;
    (globalThis as Record<string, unknown>).matchMedia = original;
  }
}
async function doubleClickTitle(dialogId: string) {
  const title = windowOf(dialogId)?.querySelector('.window-dialog-title');
  assert.ok(title, 'the title');
  await act(async () => {
    title.dispatchEvent(new (view().PointerEvent ?? view().MouseEvent)('pointerdown', { bubbles: true, cancelable: true, clientX: 200, clientY: 20 }));
    title.dispatchEvent(new (view().MouseEvent)('dblclick', { bubbles: true, cancelable: true, clientX: 200, clientY: 20 }));
  });
  await settle();
}

// @req FR-UIDS-033 AC-3
// @req FR-DEC-003 AC-17
test('FR-UIDS-033 AC-3 FR-DEC-003 AC-17: in the mobile layout, as for the file explorer, a decision or list window drawn as a window has no maximize control and a title double click changes nothing', async () => {
  await inMobileLayout(async () => {
    const listRect = storeAtOrigin('decision-list');
    await render(listWindow());
    assert.equal(maximizeIn(windowOf('decision-list')) === null, true, 'no maximize control');
    await doubleClickTitle('decision-list');
    assert.deepEqual(drawnRect(windowOf('decision-list')), listRect, 'not maximized over the stage');
    const decisionRect = storeAtOrigin('decision-window-DR-3');
    await render(decisionWindow('DR-3'));
    assert.ok(await eventually(() => windowOf('decision-window-DR-3')?.querySelector('.decision-export-button') != null), 'the request loaded');
    assert.equal(maximizeIn(windowOf('decision-window-DR-3')) === null, true, 'no maximize control on the request');
    await doubleClickTitle('decision-window-DR-3');
    assert.deepEqual(drawnRect(windowOf('decision-window-DR-3')), decisionRect);
  });
});

// @req FR-DEC-003 AC-18
test('FR-DEC-003 AC-18: a maximized window whose stage turns 0 by 0 (the Settings screen hides it) keeps the last stage rect instead of vanishing', async () => {
  storeAtOrigin('decision-list');
  await render(listWindow());
  await press(maximizeIn(windowOf('decision-list')));
  assert.deepEqual(drawnRect(windowOf('decision-list')), { x: 240, y: 80, width: 1000, height: 600 });
  stageBox = { left: 0, top: 0, width: 0, height: 0 };
  await act(async () => { view().dispatchEvent(new (view().Event)('resize')); });
  await settle();
  assert.deepEqual(drawnRect(windowOf('decision-list')), { x: 240, y: 80, width: 1000, height: 600 }, 'the last good stage rect');
  stageBox = { left: 0, top: 80, width: 1240, height: 640 };
  await act(async () => { view().dispatchEvent(new (view().Event)('resize')); });
  await settle();
  assert.deepEqual(drawnRect(windowOf('decision-list')), { x: 0, y: 80, width: 1240, height: 640 }, 'the stage is back and followed');
});

// @req FR-DEC-003 AC-18
test('FR-DEC-003 AC-18: with a 0 by 0 stage or no stage at all, maximize does nothing and the window keeps its rect', async () => {
  const stored = storeAtOrigin('decision-list');
  stageBox = { left: 0, top: 0, width: 0, height: 0 };
  const cleanup = await render(listWindow());
  await press(maximizeIn(windowOf('decision-list')));
  assert.equal(maximizeIn(windowOf('decision-list'))?.getAttribute('aria-pressed'), 'false', 'not maximized over a hidden stage');
  assert.deepEqual(drawnRect(windowOf('decision-list')), stored);
  await cleanup();
  stageBox = { left: 240, top: 80, width: 1000, height: 600 };
  stage.remove();
  try {
    await render(listWindow());
    await press(maximizeIn(windowOf('decision-list')));
    assert.equal(maximizeIn(windowOf('decision-list'))?.getAttribute('aria-pressed'), 'false', 'not maximized without a stage');
    assert.deepEqual(drawnRect(windowOf('decision-list')), stored);
  } finally {
    document.body.appendChild(stage);
  }
});
