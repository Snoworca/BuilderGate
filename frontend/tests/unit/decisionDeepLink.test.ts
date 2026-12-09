// FR-DEC-010: a decision address opens the request after login, and phones show the window full screen. The parser
// module decisionDeepLink.ts against fake address windows and the jsdom history, the surface a device gets, the
// phone view of DecisionWindow drawn under jsdom with a fake decision client, and the phone rules of its stylesheet.
// Runs through tsx with module mocks and the asset stub loader: from frontend/, npx tsx --tsconfig tsconfig.test.json
// --experimental-test-module-mocks --import ./tests/unit/assetStubLoader-register.mjs --test tests/unit/decisionDeepLink.test.ts
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

(document.defaultView as unknown as { Element: typeof Element }).Element.prototype.scrollIntoView = function scrollIntoView() {};

mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status: 'connected', clientId: null }),
    useWebSocketActions: () => ({ registerAppEventHandler: () => () => undefined }),
  },
});

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

/** A catalog value the tests compare with; a missing key fails here instead of matching anything. */
function msg(key: string): string {
  const value = en[key];
  assert.ok(typeof value === 'string' && value !== '', 'the catalog lacks ' + key);
  return value;
}

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const deepLink = await import('../../src/components/decision/decisionDeepLink.ts');
const store = await import('../../src/components/decision/decisionWindowStore.ts');
const { DecisionWindow, decisionSurfaceFor } = await import('../../src/components/decision/DecisionWindow.tsx');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionAddressWindow = import('../../src/components/decision/decisionDeepLink.ts').DecisionAddressWindow;
type View = Window & typeof globalThis;

const h = React.createElement;
const view = () => document.defaultView as View;

// ---- fake address windows ---------------------------------------------------------------------

interface FakeAddressWindow extends DecisionAddressWindow {
  location: { href: string };
  replaced: string[];
  states: unknown[];
}

/** A browser tab at href whose replaceState moves the address the way a browser does. */
function addressWindow(href: string, state: unknown = null): FakeAddressWindow {
  const win: FakeAddressWindow = {
    location: { href },
    history: {
      state,
      replaceState: (data: unknown, _unused: string, url?: string | URL | null) => {
        win.states.push(data);
        const next = new URL(String(url ?? win.location.href), win.location.href);
        win.replaced.push(next.pathname + next.search + next.hash);
        win.location = { href: next.href };
      },
    },
    replaced: [],
    states: [],
  };
  return win;
}

// ---- the parser module -----------------------------------------------------------------------

test('FR-DEC-010 AC-1 AC-4: the url decision.request returns names the request, and reading it removes only the parameter with replaceState', () => {
  const state = { kept: true };
  const tab = addressWindow('https://localhost:2222/?decision=DR-0042', state);
  assert.equal(deepLink.consumeDecisionDeepLink(tab), 'DR-0042');
  assert.deepEqual(tab.replaced, ['/'], 'the address no longer names the request');
  assert.equal(tab.states[0], state, 'the history entry keeps its state');

  const withMore = addressWindow('https://localhost:2222/app?x=1&decision=DR-0007&y=2#tail');
  assert.equal(deepLink.consumeDecisionDeepLink(withMore), 'DR-0007');
  assert.deepEqual(withMore.replaced, ['/app?x=1&y=2#tail'], 'other parameters and the hash stay');
});

test('FR-DEC-010 AC-2: once read, the address does not name the request again, as after a refresh', () => {
  const tab = addressWindow('https://localhost:2222/?decision=DR-0042');
  assert.equal(deepLink.consumeDecisionDeepLink(tab), 'DR-0042');
  assert.equal(deepLink.consumeDecisionDeepLink(tab), null, 'the second read finds nothing');
  assert.equal(tab.replaced.length, 1, 'replaceState ran once');
});

test('FR-DEC-010 AC-3: two browser tabs with different decision addresses each read their own request', () => {
  const first = addressWindow('https://localhost:2222/?decision=DR-0001');
  const second = addressWindow('https://localhost:2222/?decision=DR-0002');
  assert.equal(deepLink.consumeDecisionDeepLink(first), 'DR-0001');
  assert.equal(deepLink.consumeDecisionDeepLink(second), 'DR-0002');
  assert.deepEqual([first.replaced.length, second.replaced.length], [1, 1], 'each tab cleans only its own address');
});

test('FR-DEC-010 AC-1: an address without a decision is left alone, and an empty one is removed without opening anything', () => {
  const plain = addressWindow('https://localhost:2222/?x=1');
  assert.equal(deepLink.consumeDecisionDeepLink(plain), null);
  assert.equal(plain.replaced.length, 0, 'an address without the parameter is not rewritten');
  const empty = addressWindow('https://localhost:2222/?decision=%20');
  assert.equal(deepLink.consumeDecisionDeepLink(empty), null);
  assert.deepEqual(empty.replaced, ['/'], 'an empty parameter is removed as well');
});

test('FR-DEC-010 AC-1 FR-DEC-003 AC-1: a request the address opened as a full page is not drawn again in a window, before or after the page opens', () => {
  try {
    store.openDecision('DR-0060');
    store.showDecisionPage('DR-0060');
    assert.equal(store.openDecisionIds().includes('DR-0060'), false, 'a window already open for the page request makes way for the page');

    store.openDecision('DR-0060');
    store.openDecisionInsteadOfList('DR-0060');
    assert.equal(store.openDecisionIds().includes('DR-0060'), false, 'opening the page request from the list, the notice or the header opens no second window');
    assert.equal(store.isOpenedInsteadOfList('DR-0060'), false);

    store.openDecision('DR-0061');
    assert.equal(store.openDecisionIds().includes('DR-0061'), true, 'another request still opens in a window');

    store.showDecisionPage(null);
    store.openDecision('DR-0060');
    assert.equal(store.openDecisionIds().includes('DR-0060'), true, 'once the page is closed the request opens in a window again');
  } finally {
    store.showDecisionPage(null);
    for (const id of store.openDecisionIds()) store.closeDecision(id);
  }
});

test('FR-DEC-010 AC-1: opening the page request from a list row closes the list, so the page that shows it is in front', () => {
  try {
    store.showDecisionPage('DR-0071');
    store.showDecisionList();
    store.openDecision('DR-0071');
    assert.equal(store.isDecisionListOpen(), false, 'the list makes way for the page that already shows the request');
    assert.equal(store.openDecisionIds().includes('DR-0071'), false, 'no second view of the page request opens');

    store.showDecisionList();
    store.openDecision('DR-0072');
    assert.equal(store.isDecisionListOpen(), true, 'another request opens in its window and the list stays');
    assert.equal(store.openDecisionIds().includes('DR-0072'), true);
  } finally {
    store.closeDecisionList();
    store.showDecisionPage(null);
    for (const id of store.openDecisionIds()) store.closeDecision(id);
  }
});

test('FR-DEC-008 AC-6 FR-DEC-010 AC-1: opening the page request in place of the list closes the list, so the page that shows it is in front', () => {
  try {
    store.showDecisionPage('DR-0070');
    store.showDecisionList();
    assert.equal(store.isDecisionListOpen(), true, 'the list floats above the page');

    store.openDecisionInsteadOfList('DR-0070');
    assert.equal(store.isDecisionListOpen(), false, 'the list makes way for the page, as it does for any request opened in its place');
    assert.equal(store.openDecisionIds().includes('DR-0070'), false, 'no second view of the page request opens');
    assert.equal(store.isOpenedInsteadOfList('DR-0070'), false, 'the page is not a window that leads back to the list');
  } finally {
    store.closeDecisionList();
    store.showDecisionPage(null);
    for (const id of store.openDecisionIds()) store.closeDecision(id);
  }
});

// ---- the hook the app reads it with ------------------------------------------------------------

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
  return { container, cleanup };
}

test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  view().history.replaceState(null, '', '/');
});

/** Shows the request the hook opened, and closes it on a click. */
function AddressProbe() {
  const address = deepLink.useDecisionDeepLink();
  return h('button', { className: 'probe', onClick: address.close }, address.id ?? 'none');
}

test('FR-DEC-010 AC-1 AC-2: the app reads the address once when it mounts after login, cleans it, and a refresh opens nothing', async () => {
  view().history.replaceState(null, '', '/?decision=DR-0042');
  const first = await render(h(React.StrictMode, null, h(AddressProbe)));
  assert.equal(first.container.querySelector('.probe')?.textContent, 'DR-0042', 'the request opens, under StrictMode too');
  assert.equal(view().location.search, '', 'the parameter is gone from the address bar');
  await act(async () => { (first.container.querySelector('.probe') as HTMLElement).click(); });
  assert.equal(first.container.querySelector('.probe')?.textContent, 'none', 'closing the page forgets the request');
  await first.cleanup();

  const refreshed = await render(h(AddressProbe));
  assert.equal(refreshed.container.querySelector('.probe')?.textContent, 'none', 'a refresh does not reopen it');
});

test('FR-DEC-010 AC-2 AC-3: a refresh while the request is still open does not reopen it, and nothing is kept for another tab', async () => {
  view().localStorage.clear();
  view().sessionStorage.clear();
  view().history.replaceState(null, '', '/?decision=DR-0042');
  const open = await render(h(AddressProbe));
  assert.equal(open.container.querySelector('.probe')?.textContent, 'DR-0042');
  assert.equal(view().localStorage.length + view().sessionStorage.length, 0, 'the request is not stored where a refresh or another tab could read it');
  await open.cleanup();
  const refreshed = await render(h(AddressProbe));
  assert.equal(refreshed.container.querySelector('.probe')?.textContent, 'none', 'the remounted app opens nothing');
});

// ---- the surface a device gets -----------------------------------------------------------------

test('FR-DEC-010 AC-1 AC-5: a decision address opens a full page on a desktop and the full-screen phone view on a phone or touch device', () => {
  assert.equal(decisionSurfaceFor({ touch: false, page: true }), 'page');
  assert.equal(decisionSurfaceFor({ touch: false, page: false }), 'window');
  assert.equal(decisionSurfaceFor({ touch: true, page: true }), 'mobile');
  assert.equal(decisionSurfaceFor({ touch: true, page: false }), 'mobile');
});

test('FR-DEC-010 AC-1 AC-5: the app opens the address with the hook and picks every decision surface by touch input', () => {
  const source = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('function AppContent(');
  const end = source.indexOf('function App()');
  assert.ok(start >= 0 && end > start, 'App.tsx has AppContent before App');
  const app = source.slice(start, end);
  assert.match(app, /const decisionAddress = useDecisionDeepLink\(\);/, 'AppContent, which mounts only after login, reads the decision address');
  assert.doesNotMatch(source.slice(end), /useDecisionDeepLink/, 'App, which also runs before login, does not');
  assert.match(app, /useEffect\(\(\) => \{ showDecisionPage\(decisionAddress\.id\); \}, \[decisionAddress\.id\]\);/,
    'AppContent hands the request the address shows to the window store whenever it changes, so no second window opens for it');
  assert.match(app, /<DecisionWindow[^>]*id=\{decisionAddress\.id\}[^>]*surface=\{decisionSurfaceFor\(\{ touch: isTouchInput, page: true \}\)\}[^>]*onClose=\{decisionAddress\.close\}/,
    'the request the address names opens as a full page or the phone view and closes through the hook');
  assert.match(app, /decisionSurfaceFor\(\{ touch: isTouchInput, page: false \}\)/, 'a decision window becomes the phone view on a touch device');
  assert.doesNotMatch(app, /<Decision(List)?Window[^>]*surface="window"/, 'no decision surface is fixed to a window');
});

// ---- the phone view ----------------------------------------------------------------------------

const request = {
  title: 'Login persistence',
  background: 'Refreshing logs the user out.',
  items: [
    { key: 'storage', type: 'single', title: 'Where is the token kept?', options: [{ key: 'a', label: 'Cookie' }, { key: 'b', label: 'Storage' }] },
    { key: 'devices', type: 'single', title: 'Which devices stay signed in?', options: [{ key: 'p', label: 'Phone' }, { key: 'd', label: 'Desktop' }] },
    { key: 'notice', type: 'single', title: 'Show a notice?', options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }] },
  ],
};

function record(fields: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'DR-0042', title: 'Login persistence', status: 'pending', revision: 0, formTypes: ['single', 'single', 'single'],
    requesterSessionKey: 'k-api', requesterAlias: 'api-server', requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=DR-0042', replacesId: null,
    overallNote: null, createdAt: '2026-12-02T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, request: structuredClone(request), draft: [], answers: [], ...fields,
  };
}

interface FakeClient extends DecisionClient {
  submits: number;
  /** A submit answer that refuses with this message instead of deciding. */
  refuseSubmit: string | null;
}

function fakeClient(): FakeClient {
  let current = record();
  const client: FakeClient = {
    submits: 0,
    refuseSubmit: null,
    list: async () => [],
    get: async () => ({ ok: true, decision: structuredClone(current) }),
    saveDraft: async () => ({ ok: true, decision: structuredClone(current) }),
    submit: async () => {
      client.submits += 1;
      if (client.refuseSubmit !== null) return { ok: false, code: 'REFUSED', message: client.refuseSubmit };
      current = record({ status: 'decided', revision: 1, decidedAt: '2026-12-02T03:05:00.000Z' });
      return { ok: true, decision: structuredClone(current) };
    },
    delivery: async () => ({
      ok: true, decision: structuredClone(current), delivery: {
        id: 'DR-0042', state: 'none', targetSessionKey: null, enter: false, reason: null, reasons: [], waitingSince: null, elapsedMs: null,
        insertNowEmphasised: false, failure: null, deliveredAt: null, text: null, actions: [],
      },
    }),
    deliveryAction: async () => ({ ok: false, code: 'UNUSED', message: 'unused' }),
    cancelDelivery: async () => ({ ok: true, decision: structuredClone(current) }),
    targets: async () => [],
    correctionPreview: async () => ({ ok: true, previewText: '' }),
    exportHtml: async () => ({ ok: false, code: 'UNUSED', message: '' }),
    importResult: async () => ({ ok: false, code: 'UNUSED', message: '' }),
    fillImport: async () => ({ ok: false, code: 'UNUSED', message: '' }),
    discardImport: async () => ({ ok: false, code: 'UNUSED', message: '' }),
  };
  return client;
}

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true })); });
  await settle();
}

const shown = (element: Element | null) => element !== null && element.closest('[hidden]') === null;
const visibleItems = (root: ParentNode) => [...root.querySelectorAll('[data-decision-item]')].filter(shown).map((element) => element.getAttribute('data-decision-item')).join(',');
const bar = (root: ParentNode) => root.querySelector('.decision-mobile-bar');
const barButtons = (root: ParentNode) => [...(bar(root)?.querySelectorAll('button') ?? [])].map((button) => (button.disabled ? '!' : '') + (button.textContent ?? '').trim()).join('|');
const pick = (root: ParentNode, itemNo: number, key: string) => root.querySelector('[data-decision-item="' + itemNo + '"] [data-option-key="' + key + '"] .decision-option-label');

test('FR-DEC-010 AC-5: on a phone the window is full screen without pop-out, one item at a time, with Previous and Next that become View summary and then Decide', async () => {
  const client = fakeClient();
  const { container } = await render(h(DecisionWindow, { id: 'DR-0042', surface: 'mobile', client, onClose: () => undefined }));
  const surface = container.querySelector('[data-decision-surface]');
  assert.equal(surface?.getAttribute('data-decision-surface'), 'mobile');
  assert.equal(container.querySelector('.window-dialog-surface') === null, true, 'not a WindowDialog, so there is no pop-out');
  assert.equal(visibleItems(container), '1', 'the first item alone');
  assert.equal(bar(container) !== null && surface?.lastElementChild === bar(container), true, 'the bar is the last part of the screen');
  assert.equal(bar(container)?.closest('.decision-view') === null, true, 'the bar stays out of the scrolling view');
  assert.equal(shown(container.querySelector('.decision-summary')), false, 'the summary waits for its own step');
  assert.equal(barButtons(container), '!' + msg('decision.mobile.previous') + '|' + msg('decision.mobile.next'));

  await click(pick(container, 1, 'a'));
  await click(bar(container)?.querySelector('.decision-mobile-next'));
  assert.equal(visibleItems(container), '2');
  assert.equal(barButtons(container), msg('decision.mobile.previous') + '|' + msg('decision.mobile.next'));

  await click(pick(container, 2, 'p'));
  await click(bar(container)?.querySelector('.decision-mobile-next'));
  assert.equal(visibleItems(container), '3');
  assert.equal(barButtons(container), msg('decision.mobile.previous') + '|' + msg('decision.mobile.viewSummary'), 'the last item leads to the summary');

  await click(pick(container, 3, 'y'));
  await click(bar(container)?.querySelector('.decision-mobile-next'));
  assert.equal(visibleItems(container), '', 'the summary step shows no item');
  assert.equal(shown(container.querySelector('.decision-summary')), true, 'the summary shows');
  assert.equal(barButtons(container), msg('decision.mobile.previous') + '|' + msg('decision.summary.decide'), 'View summary became Decide');

  await click(bar(container)?.querySelector('.decision-mobile-previous'));
  assert.equal(visibleItems(container), '3', 'Previous goes back to the last item');
  await click(bar(container)?.querySelector('.decision-mobile-next'));
  await click(bar(container)?.querySelector('.decision-mobile-decide'));
  assert.equal(client.submits, 1, 'Decide on the bar decides');
});

test('FR-DEC-010 AC-5: Decide on the phone with an item left open goes back to that item', async () => {
  const client = fakeClient();
  const { container } = await render(h(DecisionWindow, { id: 'DR-0042', surface: 'mobile', client, onClose: () => undefined }));
  await click(pick(container, 1, 'a'));
  for (let step = 0; step < 3; step += 1) await click(bar(container)?.querySelector('.decision-mobile-next'));
  await click(bar(container)?.querySelector('.decision-mobile-decide'));
  assert.equal(client.submits, 0, 'nothing is submitted');
  assert.equal(visibleItems(container), '2', 'the first open item shows');
});

test('FR-DEC-010 AC-5: a decide on the phone from an item step shows the summary, so its error is on screen', async () => {
  const client = fakeClient();
  client.refuseSubmit = 'refused by the server';
  const { container } = await render(h(DecisionWindow, { id: 'DR-0042', surface: 'mobile', client, onClose: () => undefined }));
  await click(pick(container, 1, 'a'));
  await click(bar(container)?.querySelector('.decision-mobile-next'));
  await click(pick(container, 2, 'p'));
  await click(bar(container)?.querySelector('.decision-mobile-next'));
  await click(pick(container, 3, 'y'));
  const third = container.querySelector('[data-decision-item="3"]');
  assert.ok(third, 'the third card');
  await act(async () => { third.dispatchEvent(new (view().KeyboardEvent)('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })); });
  await settle();
  assert.equal(client.submits, 1, 'the shortcut decided');
  assert.equal(visibleItems(container), '', 'the phone view turned to the summary');
  const error = container.querySelector('.decision-error');
  assert.equal(shown(error), true, 'the error shows');
  assert.equal(error?.textContent, 'refused by the server');
});

test('FR-DEC-010 AC-5: opening a request on the phone leaves the focus alone until the user turns a step', async () => {
  const client = fakeClient();
  const { container } = await render(h(DecisionWindow, { id: 'DR-0042', surface: 'mobile', client, onClose: () => undefined }));
  assert.equal(document.activeElement?.closest('[data-decision-item]')?.getAttribute('data-decision-item') ?? 'none', 'none', 'no card took the focus on open');
  await click(bar(container)?.querySelector('.decision-mobile-next'));
  assert.equal(document.activeElement?.closest('[data-decision-item]')?.getAttribute('data-decision-item'), '2', 'Next gives the focus to the next card');
});

test('FR-DEC-010 AC-5: on a phone a decision opened from the list or the page is drawn above them', () => {
  const source = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const list = source.indexOf('<DecisionListWindow');
  const page = source.indexOf('{decisionAddress.id !== null && (');
  // FR-DEC-020 AC-1: the phone views are the per-request branch beside the desktop's tabbed window.
  const windows = source.indexOf(': openDecisions.map((id) => (');
  assert.ok(list >= 0 && page >= 0 && windows >= 0, 'App renders the list, the page and the windows');
  assert.ok(list < windows && page < windows, 'full-screen surfaces share one z-index, so the windows come last in the tree');
});

test('FR-DEC-010 AC-5: the desktop window and full page keep every item on screen and have no phone bar', async () => {
  for (const surface of ['window', 'page'] as const) {
    const { container, cleanup } = await render(h(DecisionWindow, { id: 'DR-0042', surface, client: fakeClient(), onClose: () => undefined }));
    const root = surface === 'window' ? document : container;
    assert.equal(visibleItems(root), '1,2,3', surface + ' shows every item');
    assert.equal(bar(root) === null, true, surface + ' has no phone bar');
    await cleanup();
  }
});

// ---- the phone rules of the stylesheet ---------------------------------------------------------

const css = readFileSync(new URL('../../src/components/decision/DecisionWindow.css', import.meta.url), 'utf8');
const tokens = readFileSync(new URL('../../src/styles/tokens.css', import.meta.url), 'utf8');

/** The declarations of every rule whose selector list holds exactly this selector, a later one winning; fails when there is none. */
function declarations(selector: string): Record<string, string> {
  let found: Record<string, string> | null = null;
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].replace(/\/\*[\s\S]*?\*\//g, '').split(',').map((part) => part.trim());
    if (!selectors.includes(selector)) continue;
    found = {
      ...(found ?? {}),
      ...Object.fromEntries(match[2].split(';').map((line) => line.split(':')).filter((pair) => pair.length >= 2)
        .map(([name, ...value]) => [name.trim(), value.join(':').trim()])),
    };
  }
  if (found === null) assert.fail('DecisionWindow.css has no rule for ' + selector);
  return found;
}

test('FR-DEC-010 AC-6: on a phone option rows are at least 52 px and buttons at least 44 px high', () => {
  assert.equal(declarations('.decision-surface-mobile .decision-option-row')['min-height'], '52px');
  assert.equal(declarations('.decision-surface-mobile button')['min-height'], 'var(--ctl-touch)');
  assert.match(tokens, /--ctl-touch:\s*44px;/, 'the touch control height is 44 px');
});

test('FR-DEC-010 AC-6: on a phone a reference opens as a bottom sheet, under the bar so Previous, Next and Decide stay reachable', () => {
  const sheet = declarations('.decision-surface-mobile .decision-ref-panel');
  assert.equal(sheet.position, 'fixed');
  assert.equal(sheet.bottom, '0');
  assert.equal(sheet.left, '0');
  assert.equal(sheet.right, '0');
  const barRule = declarations('.decision-mobile-bar');
  assert.equal(barRule.position, 'relative', 'the bar takes part in stacking');
  assert.ok(Number(barRule['z-index']) > Number(sheet['z-index']), 'the bar is drawn above the sheet');
});

test('FR-DEC-010 AC-6: the phone view does not overflow horizontally', () => {
  assert.equal(declarations('.decision-surface-mobile')['overflow-x'], 'hidden');
  assert.equal(declarations('.decision-surface-mobile .decision-view')['overflow-x'], 'hidden');
  const wide: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!/\.decision-(surface-mobile|mobile-bar)/.test(selector)) continue;
    for (const width of match[2].matchAll(/(?:^|;)\s*(?:min-)?width\s*:\s*([1-9]\d*)px/g)) wide.push(selector + ' ' + width[1] + 'px');
  }
  assert.deepEqual(wide, [], 'no phone rule sets a width in pixels');
});

test('FR-DEC-010 AC-5: the phone bar sits at the bottom of the screen', () => {
  const rule = declarations('.decision-mobile-bar');
  assert.equal(rule.display, 'flex');
  assert.match(rule['padding-bottom'] ?? rule.padding ?? '', /safe-area-inset-bottom/, 'it clears the phone home indicator');
});
