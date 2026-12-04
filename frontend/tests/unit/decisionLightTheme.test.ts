// FR-DEC-011: decision surfaces switch between light and dark on their own. The token and color-scheme
// rules that make the switch (tokens.css, index.css), and every decision surface rendered under jsdom with
// a fake client: the attribute on its outermost element, the header toggle, and mermaid drawn again in the
// new palette. Real mermaid runs here with the jsdom stand-ins decisionSecurity.test.ts uses. Runs in
// verify.sh through the decision*.test.ts glob (tsx + module mocks + the asset stub loader).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const globals = globalThis as unknown as Record<string, unknown>;
for (const key of ['SVGElement', 'DOMParser', 'XMLSerializer']) {
  if (globals[key] === undefined) globals[key] = (view() as unknown as Record<string, unknown>)[key];
}
/** The style sheet a mermaid render builds; jsdom has no CSSStyleSheet constructor. */
class LayoutStyleSheet {
  cssRules: unknown[] = [];
  replaceSync(): void {}
  insertRule(): number { return 0; }
}
globals.CSSStyleSheet = LayoutStyleSheet;
const svgProto = view().SVGElement.prototype as unknown as Record<string, unknown>;
svgProto.getBBox = () => ({ x: 0, y: 0, width: 40, height: 20 });
svgProto.getComputedTextLength = () => 40;
(view().Element.prototype as unknown as Record<string, unknown>).scrollIntoView = () => undefined;

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionWindow, DecisionListWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
const { ICON_GLYPHS } = await import('../../src/components/common/iconGlyphs.ts');
const appTheme = await import('../../src/theme/appTheme.ts');
type DecisionRecord = import('../../src/components/decision/decisionModel.ts').DecisionRecord;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionListClient = import('../../src/components/decision/decisionListModel.ts').DecisionListClient;

const h = React.createElement;
const KEY = 'buildergate.decision.theme';

// ---- CSS -------------------------------------------------------------------------------------------

const readSrc = (path: string) => readFileSync(new URL('../../src/' + path, import.meta.url), 'utf8');
const stripComments = (css: string) => css.replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
const normalizeSelector = (selector: string) => selector.replace(/\s+/g, ' ').replace(/'/g, '"').trim();

/** The innermost rules of a stylesheet: their selectors and declarations. */
function cssRules(css: string): Array<{ selectors: string[]; decls: Map<string, string> }> {
  return [...stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => {
    const decls = new Map<string, string>();
    for (const declaration of match[2].split(';')) {
      const at = declaration.indexOf(':');
      if (at > 0) decls.set(declaration.slice(0, at).trim(), declaration.slice(at + 1).trim());
    }
    return { selectors: (match[1].split(';').pop() ?? '').split(',').map(normalizeSelector).filter(Boolean), decls };
  });
}

/** The one rule that selects `selector`; it fails when none or several do. */
function onlyRule(css: string, selector: string) {
  const found = cssRules(css).filter((rule) => rule.selectors.includes(selector));
  assert.equal(found.length, 1, found.length + ' rules select ' + selector);
  return found[0];
}

const TOKENS = readSrc('styles/tokens.css');

test('FR-DEC-011 AC-6: the light token block also selects [data-decision-theme="light"], added before its last selector', () => {
  assert.deepEqual(onlyRule(TOKENS, ':root[data-theme="light"]').selectors, ['[data-decision-theme="light"]', ':root[data-theme="light"]']);
  assert.ok(stripComments(TOKENS).includes('[data-decision-theme="light"],\n:root[data-theme="light"] {'), 'the decision selector sits on the line before the block literal');
  assert.ok(TOKENS.includes(':root[data-theme="light"] {'), 'the literal parseTokenBlock looks for remains');
});

test('FR-DEC-011 AC-6 AC-8: the dark token block selectors are exactly the night editor, the night decision surface and :root', () => {
  assert.deepEqual(onlyRule(TOKENS, ':root').selectors, [
    ':root[data-theme="light"] [data-editor-theme="dark"]',
    ':root[data-theme="light"] [data-decision-theme="dark"]',
    ':root',
  ]);
  assert.ok(stripComments(TOKENS).includes(':root[data-theme="light"] [data-decision-theme="dark"],\n:root {'), 'the decision selector sits on the line before the block literal');
});

test('FR-DEC-011 AC-6: the decision theme copies no palette: only the two existing token blocks name data-decision-theme', () => {
  const named = cssRules(TOKENS).filter((rule) => rule.selectors.some((selector) => selector.includes('data-decision-theme')));
  assert.equal(named.length, 2);
});

test('FR-DEC-011 AC-7: index.css sets color-scheme light for a light decision surface and dark for a dark one under the light app', () => {
  const css = readSrc('index.css');
  assert.equal(onlyRule(css, '[data-decision-theme="light"]').decls.get('color-scheme'), 'light');
  assert.equal(onlyRule(css, ':root[data-theme="light"] [data-decision-theme="dark"]').decls.get('color-scheme'), 'dark');
});

// ---- the surfaces ----------------------------------------------------------------------------------

/** The palette the vendored editor draws mermaid in, read from its source: [light, dark] maps of name to colour. */
function editorPalette(): { light: Record<string, string>; dark: Record<string, string> } {
  const source = readSrc('editor/core/mermaid-render.ts');
  const body = source.slice(source.indexOf('function paletteFor'), source.indexOf('defaultMermaidRenderer'));
  const [lightPart, darkPart] = body.split(/\n\s*:\s*\{/);
  const read = (part: string) => Object.fromEntries([...part.matchAll(/(\w+):\s*'(#[0-9a-fA-F]{3,8})'/g)].map((m) => [m[1], m[2].toLowerCase()]));
  return { light: read(lightPart), dark: read(darkPart) };
}
const palette = editorPalette();
/** A colour only the light palette has and one only the dark palette has. */
const LIGHT_MARK = palette.light.primaryBorderColor;
const DARK_MARK = palette.dark.primaryColor;

const FLOW = 'graph TD\nA[Start] --> B[End]';
const request = {
  title: 'Theme check',
  lang: 'en',
  background: ['Before.', '', '~~~mermaid', FLOW, '~~~'].join('\n'),
  items: [{ key: 'pick', type: 'single', title: 'Pick one', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }],
};

function record(): DecisionRecord {
  return {
    id: 'DR-0042', title: 'Theme check', status: 'pending', revision: 0, formTypes: ['single'],
    requesterSessionKey: 'k-api', requesterAlias: 'api-server', requesterTabId: null, agentKind: 'claude',
    workspaceId: 'w1', workspaceName: 'A', cwd: '/work', docHash: 'h', urlPath: '/?decision=DR-0042', replacesId: null,
    overallNote: null, createdAt: '2026-12-02T03:00:00.000Z', decidedAt: null, deliveryState: 'none', deliveryFailureCode: null,
    deliveryTargetSessionKey: null, deliveryEnter: null, deliveredAt: null, deliveredText: null,
    stale: false, requesterAlive: true, request: structuredClone(request), draft: [], answers: [],
  } as DecisionRecord;
}

const client: DecisionClient = {
  list: async () => [],
  get: async () => ({ ok: true, decision: record() }),
  saveDraft: async () => ({ ok: true, decision: record() }),
  submit: async () => ({ ok: true, decision: record() }),
  delivery: async () => ({
    ok: true,
    decision: record(),
    delivery: { id: 'DR-0042', state: 'none', targetSessionKey: null, enter: false, reason: null, reasons: [], waitingSince: null, elapsedMs: null, insertNowEmphasised: false, failure: null, deliveredAt: null, text: 'preview', actions: [] },
  }),
  deliveryAction: async () => ({ ok: false, code: 'x', message: 'x' }),
  cancelDelivery: async () => ({ ok: true, decision: record() }),
  targets: async () => [],
  correctionPreview: async () => ({ ok: true, previewText: '' }),
} as DecisionClient;
const listClient: DecisionListClient = { listAll: async () => [], dismiss: async () => ({ ok: true, decision: record() }) } as DecisionListClient;

type Surface = 'window' | 'page' | 'mobile';
type Case = { name: string; element: () => React.ReactElement; header: string };
const close = () => undefined;
const CASES: Case[] = [
  { name: 'window', element: () => h(DecisionWindow, { id: 'DR-0042', surface: 'window', client, onClose: close }), header: '.window-dialog-titlebar' },
  { name: 'page', element: () => h(DecisionWindow, { id: 'DR-0042', surface: 'page', client, onClose: close }), header: '.decision-surface-bar' },
  { name: 'mobile', element: () => h(DecisionWindow, { id: 'DR-0042', surface: 'mobile', client, onClose: close }), header: '.decision-surface-bar' },
  { name: 'list window', element: () => h(DecisionListWindow, { surface: 'window', rows: [], workspaceId: null, client: listClient, onClose: close }), header: '.window-dialog-titlebar' },
  { name: 'list page', element: () => h(DecisionListWindow, { surface: 'page' as Surface, rows: [], workspaceId: null, client: listClient, onClose: close }), header: '.decision-surface-bar' },
];

const mounted = new Set<() => Promise<void>>();
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); }); };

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
  appTheme.applyTheme('dark');
});

/** Waits for a condition an async render brings about; false when it never came. */
async function eventually(condition: () => boolean, rounds = 200): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) {
    if (condition()) return true;
    await settle();
  }
  return condition();
}

/**
 * The outermost element of the one decision surface on screen: the surface itself on a page or a phone,
 * the whole window (title bar included, the part a pop-out moves) for a window.
 */
function themedRoot(): Element | null {
  const surfaces = document.querySelectorAll('[data-decision-surface]');
  assert.equal(surfaces.length, 1, surfaces.length + ' decision surfaces on screen');
  return surfaces[0].closest('.window-dialog-surface') ?? surfaces[0];
}

/** The decision theme of the one surface on screen, as a string. */
function surfaceTheme(): string {
  return themedRoot()?.getAttribute('data-decision-theme') ?? '(none)';
}

/** The one theme toggle on screen: its label, its glyph paths, and whether it sits in the surface header. */
function toggle(header: string): { label: string; paths: string[]; inHeader: boolean; themed: boolean; count: number } {
  const toggles = document.querySelectorAll('.decision-theme-toggle');
  const first = toggles[0];
  return {
    count: toggles.length,
    label: first?.getAttribute('aria-label') ?? '(none)',
    paths: first === undefined ? [] : [...first.querySelectorAll('path')].map((path) => path.getAttribute('d') ?? ''),
    inHeader: first?.closest(header) != null,
    themed: first !== undefined && first.closest('[data-decision-theme]') === themedRoot(),
  };
}

async function clickToggle() {
  const button = document.querySelector('.decision-theme-toggle');
  assert.ok(button !== null, 'no decision theme toggle');
  await act(async () => { button.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true })); });
  await settle();
}

test('FR-DEC-011 AC-5: every decision surface, window, page, mobile and list, carries data-decision-theme on its outermost element', async () => {
  for (const { name, element } of CASES) {
    const cleanup = await render(element());
    await eventually(() => document.querySelector('[data-decision-surface]') !== null);
    assert.equal(surfaceTheme(), 'dark', name + ': nothing stored, the dark app theme');
    const root = themedRoot();
    assert.equal(root?.parentElement?.closest('[data-decision-theme]') == null, true, name + ': no element around it carries the theme');
    if (name.includes('window')) {
      assert.equal(root?.classList.contains('window-dialog-surface'), true, name + ': the window surface, which a pop-out moves whole');
    }
    await cleanup();
  }
});

test('FR-DEC-011 AC-9: each decision surface header shows one toggle, a sun labelled toLight in dark and a moon labelled toDark in light', async () => {
  for (const { name, element, header } of CASES) {
    const cleanup = await render(element());
    await eventually(() => document.querySelector('.decision-theme-toggle') !== null);
    const dark = toggle(header);
    assert.equal(dark.count, 1, name + ': one toggle');
    assert.equal(dark.inHeader, true, name + ': in the surface header');
    assert.equal(dark.themed, true, name + ': inside the themed surface, so the toggle switches with it');
    assert.equal(dark.label, en['decision.theme.toLight'], name + ': labelled to light');
    assert.deepEqual(dark.paths, [...ICON_GLYPHS.sun.paths], name + ': the shared sun glyph');
    await clickToggle();
    const light = toggle(header);
    assert.equal(light.label, en['decision.theme.toDark'], name + ': labelled to dark');
    assert.deepEqual(light.paths, [...ICON_GLYPHS.moon.paths], name + ': the shared moon glyph');
    await cleanup();
    view().localStorage.clear();
  }
});

test('FR-DEC-011 AC-1 AC-2: toggling changes only the decision surface and stores the choice; the app theme and the other theme choices stay', async () => {
  view().localStorage.setItem('buildergate.editor.theme', 'dark');
  await render(CASES[1].element());
  await eventually(() => document.querySelector('.decision-theme-toggle') !== null);
  const appKey = view().localStorage.getItem('buildergate.theme');
  await clickToggle();
  assert.equal(surfaceTheme(), 'light');
  assert.equal(view().localStorage.getItem(KEY), 'light');
  assert.equal(document.documentElement.getAttribute('data-theme'), 'dark', 'the app root keeps its theme');
  assert.equal(view().localStorage.getItem('buildergate.theme'), appKey, 'the app theme choice is untouched');
  assert.equal(view().localStorage.getItem('buildergate.editor.theme'), 'dark', 'the editor theme choice is untouched');
  const themed = [...document.querySelectorAll('[data-decision-theme]')];
  assert.equal(themed.length, 1, 'one element carries the decision theme');
  assert.equal(themed[0] === themedRoot(), true, 'and it is the decision surface, nothing outside it');
});

test('FR-DEC-011 AC-2: the choice stays after a reload and when another request opens', async () => {
  const first = await render(CASES[1].element());
  await eventually(() => document.querySelector('.decision-theme-toggle') !== null);
  await clickToggle();
  await first();
  await render(h(DecisionWindow, { id: 'DR-0043', surface: 'window', client, onClose: close }));
  await eventually(() => document.querySelector('[data-decision-surface]') !== null);
  assert.equal(surfaceTheme(), 'light');
});

test('FR-DEC-011 AC-10: a theme change draws the mermaid blocks again in the palette of the new theme', async () => {
  await render(CASES[1].element());
  const DRAWN = '.decision-md-mermaid[data-decision-mermaid="drawn"]';
  const drawnHtml = () => document.querySelector(DRAWN)?.innerHTML.toLowerCase() ?? '';
  assert.ok(await eventually(() => drawnHtml().includes(DARK_MARK)), 'first drawn in the dark palette');
  await clickToggle();
  assert.ok(await eventually(() => drawnHtml().includes(LIGHT_MARK) && !drawnHtml().includes(DARK_MARK)), 'drawn again in the light palette');
  await clickToggle();
  assert.ok(await eventually(() => drawnHtml().includes(DARK_MARK) && !drawnHtml().includes(LIGHT_MARK)), 'and back in the dark palette');
});
