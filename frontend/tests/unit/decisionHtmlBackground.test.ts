// SEC-DEC-004, FR-DEC-003 AC-23, FR-DEC-011 AC-14: an agent HTML background in the decision window. It shows below the
// markdown background in an opaque-origin frame whose document the server built; agent scripts in it wait for the user.
// Rendered under jsdom (test:unit:decision).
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
const { DecisionWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
const { chooseDecisionTheme } = await import('../../src/components/decision/decisionTheme.ts');
/** Loaded per test, so a missing module fails the tests that need it and no other. */
const loadFrame = async () => await import('../../src/components/decision/decisionHtmlFrame.ts');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;

const h = React.createElement;
const KEY = 'buildergate.decision.htmlScripts';
const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
/** The frame route URLs of the two documents, as the client turns the issued tokens into them. */
const BLOCKED = '/api/decision-frames/DR-9/blocked-token';
const ALLOWED = '/api/decision-frames/DR-9/allowed-token';
/** How many times a window asked the server for frame tokens. */
let frameCalls = 0;
const nothing = () => undefined;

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
test.afterEach(async () => { for (const cleanup of [...mounted]) await cleanup(); view().localStorage.clear(); chooseDecisionTheme('light'); frameCalls = 0; });

const press = async (element: Element | null | undefined) => {
  assert.ok(element, 'the element to press is on screen');
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true })); });
  await settle();
};
async function eventually(condition: () => boolean, rounds = 200): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) { if (condition()) return true; await settle(); }
  return condition();
}

interface Shape { background?: string; html?: 'plain' | 'scripted' | null }
function record(shape: Shape = {}): DecisionRecord {
  // An explicit undefined background means none; only a missing one takes the default.
  const background = 'background' in shape ? shape.background : 'Why **now**.';
  const html = shape.html === undefined ? 'plain' : shape.html;
  return {
    id: 'DR-9', title: 'Login persistence', status: 'pending', revision: 0, formTypes: ['single'],
    requesterSessionKey: 'k-api', requesterAlias: 'api-server', requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=DR-9', replacesId: null,
    overallNote: null, createdAt: '2026-12-02T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, draft: [], answers: [], stagedImport: null,
    request: {
      title: 'Login persistence', ...(background === undefined ? {} : { background }),
      ...(html === null ? {} : { backgroundHtml: html === 'scripted' ? '<script>x()</script>' : '<p>x</p>' }),
      items: [
        { key: 'store', type: 'single', title: 'Token store', detail: 'A **detail**.', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] },
      ],
    },
  } as unknown as DecisionRecord;
}
function client(shape: Shape = {}): DecisionClient {
  const answer = async () => ({ ok: true as const, decision: record(shape) });
  return {
    list: async () => [], get: answer, saveDraft: answer, submit: answer, cancelDelivery: answer,
    delivery: async () => ({ ok: true, decision: record(shape), delivery: { id: 'DR-9', state: 'none', targetSessionKey: null, enter: false, reason: null, reasons: [], waitingSince: null, elapsedMs: null, insertNowEmphasised: false, failure: null, deliveredAt: null, text: 'preview', actions: [] } }),
    deliveryAction: async () => ({ ok: false, code: 'x', message: 'x' }), targets: async () => [],
    correctionPreview: async () => ({ ok: true, previewText: '' }), exportHtml: async () => ({ ok: false, code: 'x', message: 'x' }),
    importResult: async () => ({ ok: false, code: 'x', message: 'x' }), fillImport: answer, discardImport: answer,
    backgroundFrame: async () => {
      frameCalls += 1;
      const html = shape.html === undefined ? 'plain' : shape.html;
      return { ok: true, frame: html === null ? null : { scripted: html === 'scripted', blocked: BLOCKED, allowed: html === 'scripted' ? ALLOWED : null } };
    },
  } as unknown as DecisionClient;
}
async function openWindow(shape: Shape = {}) {
  const shown = await render(h(DecisionWindow, { id: 'DR-9', surface: 'page', client: client(shape), onClose: nothing }));
  assert.ok(await eventually(() => shown.container.querySelector('.decision-items') !== null), 'the request loaded');
  return shown;
}
const frameOf = (root: ParentNode) => root.querySelector<HTMLIFrameElement>('.decision-background iframe');
const warningOf = (root: ParentNode) => root.querySelector<HTMLElement>('.decision-html-warning');

// @req SEC-DEC-004 AC-1
test('SEC-DEC-004 AC-1: the HTML background shows in one iframe of the server document with exactly the three sandbox tokens and a catalog title', async () => {
  const { container } = await openWindow();
  const frames = container.querySelectorAll('iframe');
  assert.equal(frames.length, 1);
  const frame = frameOf(container);
  assert.ok(frame, 'the frame sits in the background section');
  assert.equal(frame.getAttribute('sandbox'), SANDBOX);
  const tokens = (frame.getAttribute('sandbox') ?? '').split(/\s+/);
  for (const token of ['allow-same-origin', 'allow-top-navigation', 'allow-forms', 'allow-modals']) assert.equal(tokens.includes(token), false, token);
  assert.equal(frame.getAttribute('src'), BLOCKED, 'the blocked document from the frame route');
  assert.equal(frame.hasAttribute('srcdoc'), false, 'not a srcdoc frame, which would inherit the app policy');
  assert.equal(frame.getAttribute('title'), en['decision.background.htmlFrameTitle']);
  const { DECISION_HTML_FRAME_SANDBOX } = await loadFrame();
  assert.equal(DECISION_HTML_FRAME_SANDBOX, SANDBOX);
});

// @req FR-DEC-003 AC-23
test('FR-DEC-003 AC-23: the markdown background comes first and the HTML frame below it; each shows alone when the other is absent; item details stay markdown', async () => {
  const both = await openWindow();
  const section = both.container.querySelector('.decision-background');
  assert.ok(section);
  const markdown = section.querySelector('.decision-md');
  const frame = frameOf(both.container);
  assert.ok(markdown && frame);
  assert.ok(markdown.compareDocumentPosition(frame) & view().Node.DOCUMENT_POSITION_FOLLOWING, 'the frame follows the markdown');
  assert.equal(both.container.querySelector('.decision-items iframe') === null, true, 'no frame in an item');
  assert.ok(both.container.querySelector('.decision-items .decision-md'), 'the item detail is markdown');
  await both.cleanup();

  const htmlOnly = await openWindow({ background: undefined });
  assert.ok(frameOf(htmlOnly.container), 'the HTML background alone still shows in the background section');
  assert.equal(htmlOnly.container.querySelector('.decision-background .decision-md') === null, true);
  await htmlOnly.cleanup();

  const markdownOnly = await openWindow({ html: null });
  assert.ok(markdownOnly.container.querySelector('.decision-background .decision-md'));
  assert.equal(markdownOnly.container.querySelector('iframe') === null, true);
});

// @req SEC-DEC-004 AC-5 AC-6
test('SEC-DEC-004 AC-5 AC-6: HTML with scripts shows a warning bar at the top with Allow this time and Always allow, and the frame stays blocked', async () => {
  const plain = await openWindow();
  assert.equal(warningOf(plain.container) === null, true, 'HTML without scripts shows no warning');
  await plain.cleanup();

  const { container } = await openWindow({ html: 'scripted' });
  const warning = warningOf(container);
  assert.ok(warning, 'the warning bar');
  const scroller = container.querySelector('.decision-view');
  assert.equal(scroller?.firstElementChild === warning, true, 'at the top of the window');
  assert.ok(warning.textContent?.includes(en['decision.htmlScripts.warning']));
  const labels = [...warning.querySelectorAll('button')].map((button) => button.textContent);
  assert.deepEqual(labels, [en['decision.htmlScripts.allowOnce'], en['decision.htmlScripts.allowAlways']]);
  assert.equal(frameOf(container)?.getAttribute('src'), BLOCKED, 'blocked until the user chooses');
});

// @req SEC-DEC-004 AC-7
test('SEC-DEC-004 AC-7: Allow this time runs the scripts in this window only and asks again on the next showing', async () => {
  const first = await openWindow({ html: 'scripted' });
  await press(warningOf(first.container)?.querySelector('.decision-html-allow-once'));
  assert.equal(warningOf(first.container) === null, true);
  assert.equal(frameOf(first.container)?.getAttribute('src'), ALLOWED);
  assert.equal(view().localStorage.getItem(KEY), null, 'nothing stored');
  await first.cleanup();
  const again = await openWindow({ html: 'scripted' });
  assert.ok(warningOf(again.container), 'asked again when the window opens again');
  assert.equal(frameOf(again.container)?.getAttribute('src'), BLOCKED);
});

// @req SEC-DEC-004 AC-7
test('SEC-DEC-004 AC-7: Always allow stores the choice and every window shows scripted backgrounds allowed without the warning', async () => {
  const first = await openWindow({ html: 'scripted' });
  const second = await openWindow({ html: 'scripted' });
  await press(warningOf(first.container)?.querySelector('.decision-html-allow-always'));
  assert.equal(view().localStorage.getItem(KEY), 'true');
  for (const shown of [first, second]) {
    assert.equal(warningOf(shown.container) === null, true);
    assert.equal(frameOf(shown.container)?.getAttribute('src'), ALLOWED);
  }
  await first.cleanup();
  await second.cleanup();
  const later = await openWindow({ html: 'scripted' });
  assert.equal(warningOf(later.container) === null, true, 'remembered');
});

// @req SEC-DEC-004 AC-8
test('SEC-DEC-004 AC-8: a stored false, an invalid value or a blocked storage asks each time; turning the stored value off brings the warning back', async () => {
  for (const stored of ['false', 'yes']) {
    view().localStorage.setItem(KEY, stored);
    const shown = await openWindow({ html: 'scripted' });
    assert.ok(warningOf(shown.container), 'asks with ' + stored);
    await shown.cleanup();
  }
  view().localStorage.setItem(KEY, 'true');
  const shown = await openWindow({ html: 'scripted' });
  assert.equal(warningOf(shown.container) === null, true);
  const { decisionHtmlScriptsAlways } = await loadFrame();
  await act(async () => { decisionHtmlScriptsAlways.write(false); });
  await settle();
  assert.ok(warningOf(shown.container), 'the warning is back');
  assert.equal(frameOf(shown.container)?.getAttribute('src'), BLOCKED);
});

// @req SEC-DEC-004 AC-9
test('SEC-DEC-004 AC-9: a height is read only from the frame window, of type bgdr-html-height with a finite h, clamped to 0..20,000', async () => {
  const { readDecisionHtmlHeight } = await loadFrame();
  const frame = {} as Window;
  const other = {} as Window;
  const at = (data: unknown, source: unknown = frame) => readDecisionHtmlHeight({ data, source } as MessageEvent, frame);
  assert.equal(at({ type: 'bgdr-html-height', h: 480 }), 480);
  assert.equal(at({ type: 'bgdr-html-height', h: 25_000 }), 20_000);
  assert.equal(at({ type: 'bgdr-html-height', h: -5 }), 0);
  assert.equal(at({ type: 'bgdr-html-height', h: 480 }, other), null, 'another window');
  assert.equal(at({ type: 'bgdr-html-height', h: 480 }, null), null);
  assert.equal(at({ type: 'bgdr-theme', h: 480 }), null);
  for (const h of [Number.NaN, Number.POSITIVE_INFINITY, '480', null, undefined]) assert.equal(at({ type: 'bgdr-html-height', h }), null, String(h));
  assert.equal(at(null), null);
  assert.equal(at('bgdr-html-height'), null);
  assert.equal(readDecisionHtmlHeight({ data: { type: 'bgdr-html-height', h: 1 }, source: null } as MessageEvent, null), null, 'no frame window yet');
});

// @req SEC-DEC-004 AC-9
test('SEC-DEC-004 AC-9: the window sets the frame height from its own message and ignores the rest', async () => {
  const { container } = await openWindow();
  const frame = frameOf(container);
  assert.ok(frame?.contentWindow, 'the frame has a window');
  const post = async (data: unknown, source: Window | null) => {
    await act(async () => { view().dispatchEvent(new (view().MessageEvent)('message', { data, source: source as never })); });
    await settle();
  };
  await post({ type: 'bgdr-html-height', h: 432 }, frame.contentWindow);
  assert.equal(frame.style.height, '432px');
  await post({ type: 'bgdr-html-height', h: 99 }, view());
  assert.equal(frame.style.height, '432px', 'a message from another window is ignored');
  await post({ type: 'bgdr-html-height', h: 50_000 }, frame.contentWindow);
  assert.equal(frame.style.height, '20000px');
});

// @req FR-DEC-011 AC-14
test('FR-DEC-011 AC-14: the frame starts in the window theme and gets {type: bgdr-theme, theme} when the decision theme changes, without a rebuild', async () => {
  chooseDecisionTheme('dark');
  const { container } = await openWindow();
  const frame = frameOf(container);
  assert.ok(frame?.contentWindow);
  assert.equal(frame.getAttribute('name'), 'dark', 'the frame name carries the theme the height script starts in');
  const posted: Array<{ data: unknown; origin: unknown }> = [];
  (frame.contentWindow as unknown as { postMessage: (data: unknown, origin: unknown) => void }).postMessage = (data, origin) => { posted.push({ data, origin }); };
  await act(async () => { chooseDecisionTheme('light'); });
  await settle();
  assert.deepEqual(posted, [{ data: { type: 'bgdr-theme', theme: 'light' }, origin: '*' }]);
  assert.equal(frameOf(container) === frame, true, 'the same frame');
  assert.equal(frame.getAttribute('src'), BLOCKED, 'not rebuilt');
});

// @req SEC-DEC-004 AC-12
test('SEC-DEC-004 AC-12: the frame title, the warning and its actions, and the Settings switch read keys present in both catalogs', () => {
  for (const key of [
    'decision.background.htmlFrameTitle', 'decision.htmlScripts.warning', 'decision.htmlScripts.allowOnce', 'decision.htmlScripts.allowAlways',
    'settings.decision.title', 'settings.decision.htmlScripts', 'settings.decision.htmlScriptsHelp',
  ]) {
    assert.ok(typeof en[key] === 'string' && en[key] !== '', 'en ' + key);
    assert.ok(typeof ko[key] === 'string' && ko[key] !== '', 'ko ' + key);
  }
});

// @req SEC-DEC-004 AC-1
test('SEC-DEC-004 AC-1: frame URLs are the frame route of the request and the token; each window asks for fresh tokens, and a request without HTML asks nothing', async () => {
  const { decisionFrameUrl } = await loadFrame();
  assert.equal(decisionFrameUrl('DR-9', 'abc_-1'), '/api/decision-frames/DR-9/abc_-1');
  assert.equal(decisionFrameUrl('DR 9/x', 't'), '/api/decision-frames/DR%209%2Fx/t');
  const first = await openWindow();
  assert.ok(await eventually(() => frameOf(first.container) !== null));
  assert.equal(frameCalls, 1);
  await first.cleanup();
  await openWindow();
  assert.ok(await eventually(() => frameCalls === 2), 'a window opened again gets tokens of its own');
  frameCalls = 0;
  const markdownOnly = await openWindow({ html: null });
  assert.equal(frameOf(markdownOnly.container) === null, true);
  assert.equal(frameCalls, 0, 'no HTML background, no token');
});

/** Runs with a localStorage that refuses every call, as a browser that blocks site data does. */
async function withBlockedStorage(run: () => Promise<void>): Promise<void> {
  const blocked = { getItem: () => { throw new Error('SecurityError'); }, setItem: () => { throw new Error('SecurityError'); }, removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0 };
  const own = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => blocked });
  try {
    await run();
  } finally {
    if (own) Object.defineProperty(globalThis, 'localStorage', own);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
}

// @req SEC-DEC-004 AC-8
test('SEC-DEC-004 AC-8: with the storage blocked, Always allow is not kept in memory: the flag still reads off and the next window asks again', async () => {
  const { decisionHtmlScriptsAlways } = await loadFrame();
  await withBlockedStorage(async () => {
    assert.equal(decisionHtmlScriptsAlways.read(), false);
    decisionHtmlScriptsAlways.write(true);
    assert.equal(decisionHtmlScriptsAlways.read(), false, 'nothing could be stored, so nothing is remembered');
    const first = await openWindow({ html: 'scripted' });
    await press(warningOf(first.container)?.querySelector('.decision-html-allow-always'));
    assert.equal(warningOf(first.container) === null, true, 'the user asked to run them, so this window runs them');
    assert.equal(frameOf(first.container)?.getAttribute('src'), ALLOWED);
    await first.cleanup();
    const again = await openWindow({ html: 'scripted' });
    assert.ok(warningOf(again.container), 'asked again: the choice could not be stored');
    assert.equal(frameOf(again.container)?.getAttribute('src'), BLOCKED);
  });
});

// @req SEC-DEC-004 AC-1
test('SEC-DEC-004 AC-1: a frame drawn again in the same window (it went out or came back) loads freshly issued addresses, never the ones it used before', async () => {
  let issued = 0;
  const base = client();
  const reissuing = {
    ...base,
    backgroundFrame: async () => {
      issued += 1;
      return { ok: true as const, frame: { scripted: false, blocked: '/api/decision-frames/DR-9/blocked-' + issued, allowed: null } };
    },
  } as unknown as DecisionClient;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const draw = async (surface: 'page' | 'window') => {
    await act(async () => { root.render(h(DecisionWindow, { id: 'DR-9', surface, client: reissuing, onClose: nothing })); });
    await settle();
  };
  try {
    await draw('page');
    assert.ok(await eventually(() => frameOf(document)?.getAttribute('src') === '/api/decision-frames/DR-9/blocked-1'), 'the first frame');
    assert.equal(issued, 1);
    const srcsSeen = new Set<string>();
    const observer = new (view().MutationObserver)(() => {
      for (const frame of document.querySelectorAll('.decision-background iframe')) srcsSeen.add(frame.getAttribute('src') ?? '');
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
    await draw('window');
    assert.ok(await eventually(() => frameOf(document)?.getAttribute('src') === '/api/decision-frames/DR-9/blocked-2'), 'the frame drawn again has a fresh address');
    observer.disconnect();
    assert.equal(issued, 2, 'one more issue for the frame drawn again');
    assert.equal(srcsSeen.has('/api/decision-frames/DR-9/blocked-1'), false, 'the frame drawn again never loaded the address it used before');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
