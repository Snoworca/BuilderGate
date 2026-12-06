// FR-DEC-015: the viewer around a drawn decision mermaid diagram -- toolbar, zoom, pan, keys and
// the separate window -- rendered under jsdom with an SVG string standing in for the renderer's
// output. A second jsdom window stands in for the separate one and window.open is a fake; a
// closed window is told through pagehide, never by waiting on the clock (D-040).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const ko = JSON.parse(readText('../../public/locales/messages.ko.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { TOUCH_INPUT_QUERY } = await import('../../src/utils/touchInput.ts');
/** Loaded per test, so a missing module fails the tests that need it and no other. */
const loadViewer = async () => (await import('../../src/components/decision/DecisionMermaidViewer.tsx')).DecisionMermaidViewer;

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const h = React.createElement;
const label = (name: string) => en['decision.mermaid.' + name] ?? '\u0000missing ' + name;

// ---- media queries the test can flip; useResponsive listens for their changes ----

type MediaListener = (event: { matches: boolean }) => void;
const media = new Map<string, { matches: boolean; listeners: Set<MediaListener> }>();
function mediaEntry(query: string) {
  let entry = media.get(query);
  if (entry === undefined) {
    entry = { matches: false, listeners: new Set() };
    media.set(query, entry);
  }
  return entry;
}
const matchMedia = (query: string) => {
  const entry = mediaEntry(query);
  return {
    get matches() { return entry.matches; },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: MediaListener) => { entry.listeners.add(listener); },
    removeEventListener: (_type: string, listener: MediaListener) => { entry.listeners.delete(listener); },
    addListener: (listener: MediaListener) => { entry.listeners.add(listener); },
    removeListener: (listener: MediaListener) => { entry.listeners.delete(listener); },
    dispatchEvent: () => false,
  };
};
(globalThis as Record<string, unknown>).matchMedia = matchMedia;
(view() as unknown as Record<string, unknown>).matchMedia = matchMedia;
async function setMedia(query: string, matches: boolean) {
  const entry = mediaEntry(query);
  entry.matches = matches;
  await act(async () => { for (const listener of [...entry.listeners]) listener({ matches }); });
}

// ---- the separate window ----

interface FakePopup { win: View; closes: number; focuses: number }
const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';

/** jsdom has no pointer capture; every browser element does. */
function givePointerCapture(win: View): void {
  const proto = win.Element.prototype as unknown as Record<string, unknown>;
  proto.setPointerCapture ??= () => undefined;
  proto.releasePointerCapture ??= () => undefined;
  proto.hasPointerCapture ??= () => false;
}
givePointerCapture(view());

/** jsdom's screen has no size; a browser's does. */
function setScreen(availWidth: number, availHeight: number): void {
  const screen = view().screen as unknown as Record<string, unknown>;
  Object.defineProperty(screen, 'availWidth', { configurable: true, value: availWidth });
  Object.defineProperty(screen, 'availHeight', { configurable: true, value: availHeight });
}
setScreen(1920, 1080);

/** A separate window as window.open hands it back. jsdom has no `closed`, and its own close() would tear the window down. */
function fakePopup(): FakePopup {
  const win = new JSDOM(POPOUT_PAGE, { url: 'https://localhost:2222/popout.html', pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  const popup: FakePopup = { win, closes: 0, focuses: 0 };
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  win.close = () => { popup.closes += 1; closed = true; };
  win.focus = () => { popup.focuses += 1; };
  (win as unknown as Record<string, unknown>).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  givePointerCapture(win);
  return popup;
}

let opens: Array<{ url: string; features: string }> = [];
/** What the next window.open answers with; null is a blocked pop-up. */
let nextPopup: FakePopup | null = null;
const popups: FakePopup[] = [];
view().open = ((url?: string | URL, _name?: string, features?: string) => {
  opens.push({ url: String(url), features: String(features) });
  return nextPopup?.win ?? null;
}) as View['open'];
function willOpen(): FakePopup {
  const popup = fakePopup();
  popups.push(popup);
  nextPopup = popup;
  return popup;
}

// ---- rendering ----

const SVG = (mark: string) => '<svg id="m-' + mark + '" width="100%" viewBox="0 0 400 300" style="max-width: 400px;"><g><text>' + mark + '</text></g></svg>';
const mounted = new Set<() => Promise<void>>();
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

async function mount(props: { svg: string; theme: 'light' | 'dark' }) {
  const DecisionMermaidViewer = await loadViewer();
  const surface = document.createElement('div');
  surface.className = 'window-dialog-surface';
  const container = document.createElement('div');
  surface.appendChild(container);
  document.body.appendChild(surface);
  const root = createRoot(container);
  const draw = async (next: { svg: string; theme: 'light' | 'dark' }) => {
    await act(async () => { root.render(h(DecisionMermaidViewer, next)); });
    await settle();
  };
  await draw(props);
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); surface.remove(); };
  mounted.add(cleanup);
  return { container, surface, draw, cleanup };
}

test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  for (const popup of popups.splice(0)) popup.win.close();
  for (const query of [...media.keys()]) await setMedia(query, false);
  opens = [];
  nextPopup = null;
});

/** Counts and strings, never nodes: node:assert expands a jsdom node in a failure message without bound. */
const count = (root: ParentNode, selector: string) => root.querySelectorAll(selector).length;
const button = (root: ParentNode, action: string) => root.querySelector<HTMLButtonElement>('[data-decision-mermaid-action="' + action + '"]');
const transformOf = (root: ParentNode) => root.querySelector<HTMLElement>('.decision-mermaid-canvas')?.style.transform ?? 'no canvas';
const scaleOf = (root: ParentNode) => Number(/scale\(([^)]+)\)/.exec(transformOf(root))?.[1] ?? Number.NaN);
const viewportOf = (root: ParentNode) => {
  const viewport = root.querySelector<HTMLElement>('.decision-mermaid-viewport');
  assert.ok(viewport !== null, 'the viewport');
  return viewport;
};
const FITTED = 'translate(0px, 0px) scale(1)';

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
}

/** Dispatches a key on the element and answers whether the viewer claimed it. */
async function press(element: Element, key: string, init: KeyboardEventInit = {}): Promise<boolean> {
  const win = element.ownerDocument.defaultView as View;
  const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { element.dispatchEvent(event); });
  return event.defaultPrevented;
}

async function wheel(element: Element, init: WheelEventInit): Promise<boolean> {
  const win = element.ownerDocument.defaultView as View;
  const event = new win.WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
  await act(async () => { element.dispatchEvent(event); });
  return event.defaultPrevented;
}

async function pointer(element: Element, type: string, init: PointerEventInit) {
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', pointerId: 1, ...init })); });
}

// ---- AC-1, AC-13: the toolbar ------------------------------------------------------------------

test('FR-DEC-015 AC-1 AC-13: the diagram has a labelled toolbar of four icon buttons, each with an aria-label and a tooltip from the catalog', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const toolbar = container.querySelector('.decision-mermaid-toolbar');
  assert.ok(toolbar !== null, 'the toolbar');
  assert.equal(toolbar.getAttribute('role'), 'toolbar');
  assert.equal(toolbar.getAttribute('aria-label'), label('toolbar'));
  assert.equal(count(toolbar, 'button'), 4);
  for (const action of ['zoomIn', 'zoomOut', 'reset', 'openWindow']) {
    const control = button(toolbar, action);
    assert.ok(control !== null, action);
    assert.equal(control.getAttribute('aria-label'), label(action), action + ' aria-label');
    assert.equal(control.getAttribute('title'), label(action), action + ' tooltip');
    assert.equal(count(control, 'svg'), 1, action + ' is an icon button');
    assert.equal(control.textContent, '', action + ' has no letters on it');
  }
  assert.equal(count(container, '.decision-mermaid-canvas svg#m-a'), 1, 'the diagram it was given');
});

// @req FR-DEC-015 AC-17
test('FR-DEC-015 AC-17: the original size button draws a shared glyph other than maximize, so it is not mistaken for the window maximize control', async () => {
  const { ICON_GLYPHS } = await import('../../src/components/common/iconGlyphs.ts');
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const reset = button(container, 'reset');
  assert.ok(reset !== null, 'the original size button');
  const drawn = [...reset.querySelectorAll('path')].map((path) => path.getAttribute('d') ?? '');
  assert.notDeepEqual(drawn, [...ICON_GLYPHS.maximize.paths], 'not the maximize glyph');
  assert.notDeepEqual(drawn, [...ICON_GLYPHS.restore.paths], 'not the restore glyph either');
  const glyph = Object.entries(ICON_GLYPHS).find(([, value]) => JSON.stringify(value.paths) === JSON.stringify(drawn));
  assert.ok(glyph !== undefined, 'a glyph of the shared icon set');
});

test('FR-DEC-015 AC-13: the eight viewer keys are in both catalogs', () => {
  for (const name of ['toolbar', 'zoomIn', 'zoomOut', 'reset', 'openWindow', 'viewport', 'windowTitle', 'windowBlocked']) {
    const key = 'decision.mermaid.' + name;
    assert.ok(typeof en[key] === 'string' && en[key] !== '', 'en ' + key);
    assert.ok(typeof ko[key] === 'string' && ko[key] !== '', 'ko ' + key);
  }
  assert.equal(ko['decision.mermaid.toolbar'], '다이어그램 도구');
});

test('FR-DEC-015 AC-1: the toolbar sits at the top-right, shows on hover and focus within, and always where nothing can hover', () => {
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const toolbarRule = /\.decision-mermaid-toolbar\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(toolbarRule, /position:\s*sticky/);
  assert.match(toolbarRule, /top:/);
  assert.match(toolbarRule, /justify-self:\s*end/);
  assert.match(toolbarRule, /opacity:\s*0/, 'hidden until asked for');
  assert.match(css, /\.decision-mermaid-viewer:hover\s+\.decision-mermaid-toolbar/, 'shown on hover');
  assert.match(css, /\.decision-mermaid-viewer:focus-within\s+\.decision-mermaid-toolbar/, 'shown on focus within');
  const noHover = /@media\s*\(hover:\s*none\)\s*\{([\s\S]*?\})\s*\}/.exec(css)?.[1] ?? '';
  assert.match(noHover, /\.decision-mermaid-toolbar\s*\{[^}]*opacity:\s*1/, 'always shown on a device that cannot hover');
});

// ---- AC-3, AC-4: buttons -----------------------------------------------------------------------

test('FR-DEC-015 AC-4: a diagram first shows the fitted view', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  assert.equal(transformOf(container), FITTED);
});

test('FR-DEC-015 AC-3: zoom in and zoom out change a CSS transform by 1.25 and leave the drawn SVG in place', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  container.querySelector('.decision-mermaid-canvas svg')?.setAttribute('data-probe', 'same-node');
  await click(button(container, 'zoomIn'));
  assert.equal(transformOf(container), 'translate(0px, 0px) scale(1.25)');
  await click(button(container, 'zoomOut'));
  await click(button(container, 'zoomOut'));
  assert.equal(transformOf(container), 'translate(0px, 0px) scale(0.8)');
  assert.equal(count(container, 'svg[data-probe="same-node"]'), 1, 'the SVG was not drawn again');
});

test('FR-DEC-015 AC-3: the button whose end of the range is reached is disabled', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  assert.equal(button(container, 'zoomIn')?.disabled, false);
  assert.equal(button(container, 'zoomOut')?.disabled, false);
  for (let round = 0; round < 8; round += 1) await click(button(container, 'zoomIn'));
  assert.equal(scaleOf(container), 4);
  assert.equal(button(container, 'zoomIn')?.disabled, true);
  assert.equal(button(container, 'zoomOut')?.disabled, false);
  for (let round = 0; round < 14; round += 1) await click(button(container, 'zoomOut'));
  assert.equal(scaleOf(container), 0.25);
  assert.equal(button(container, 'zoomOut')?.disabled, true);
  assert.equal(button(container, 'zoomIn')?.disabled, false);
});

test('FR-DEC-015 AC-4: original size returns to the fitted view after a zoom and a pan', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  await click(button(container, 'zoomIn'));
  await press(viewport, 'ArrowRight');
  assert.notEqual(transformOf(container), FITTED);
  await click(button(container, 'reset'));
  assert.equal(transformOf(container), FITTED);
});

// ---- AC-5: mouse -------------------------------------------------------------------------------

test('FR-DEC-015 AC-5: a left-button drag pans the diagram and shows it as being dragged', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  assert.equal(viewport.getAttribute('data-decision-mermaid-dragging'), 'false');
  await pointer(viewport, 'pointerdown', { clientX: 10, clientY: 10 });
  assert.equal(viewport.getAttribute('data-decision-mermaid-dragging'), 'true');
  await pointer(viewport, 'pointermove', { clientX: 30, clientY: 25 });
  assert.equal(transformOf(container), 'translate(20px, 15px) scale(1)');
  await pointer(viewport, 'pointerup', { clientX: 30, clientY: 25 });
  assert.equal(viewport.getAttribute('data-decision-mermaid-dragging'), 'false');
  await pointer(viewport, 'pointermove', { clientX: 90, clientY: 90 });
  assert.equal(transformOf(container), 'translate(20px, 15px) scale(1)', 'a move after the button is up pans nothing');
  const css = readText('../../src/components/decision/DecisionWindow.css');
  assert.match(css, /\.decision-mermaid-viewport\s*\{[^}]*cursor:\s*grab/);
  assert.match(css, /\.decision-mermaid-viewport\[data-decision-mermaid-dragging=["']true["']\]\s*\{[^}]*cursor:\s*grabbing/);
});

test('FR-DEC-015 AC-5: another mouse button does not pan', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  await pointer(viewport, 'pointerdown', { clientX: 10, clientY: 10, button: 2 });
  await pointer(viewport, 'pointermove', { clientX: 60, clientY: 60, button: 2 });
  assert.equal(transformOf(container), FITTED);
});

test('FR-DEC-015 AC-5: a mouse drag pans, and does not pinch, after a touch that never ended', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  await pointer(viewport, 'pointerdown', { pointerType: 'touch', pointerId: 7, clientX: 100, clientY: 100 });
  await pointer(viewport, 'pointerdown', { clientX: 0, clientY: 0 });
  await pointer(viewport, 'pointermove', { clientX: 5, clientY: 5 });
  assert.equal(transformOf(container), 'translate(5px, 5px) scale(1)');
  await pointer(viewport, 'pointerup', { clientX: 5, clientY: 5 });
  assert.equal(viewport.getAttribute('data-decision-mermaid-dragging'), 'false');
});

test('FR-DEC-015 AC-5: a pointer whose capture is lost has ended', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  await pointer(viewport, 'pointerdown', { clientX: 10, clientY: 10 });
  await pointer(viewport, 'lostpointercapture', { clientX: 10, clientY: 10 });
  assert.equal(viewport.getAttribute('data-decision-mermaid-dragging'), 'false');
  await pointer(viewport, 'pointermove', { clientX: 60, clientY: 60 });
  assert.equal(transformOf(container), FITTED, 'a move after the capture is lost pans nothing');
  await click(button(container, 'zoomIn'));
  await pointer(viewport, 'pointerdown', { pointerType: 'touch', pointerId: 7, clientX: 100, clientY: 100 });
  await pointer(viewport, 'lostpointercapture', { pointerType: 'touch', pointerId: 7, clientX: 100, clientY: 100 });
  await pointer(viewport, 'pointerdown', { pointerType: 'touch', pointerId: 8, clientX: 0, clientY: 0 });
  await pointer(viewport, 'pointermove', { pointerType: 'touch', pointerId: 8, clientX: 5, clientY: 5 });
  assert.equal(transformOf(container), 'translate(5px, 5px) scale(1.25)', 'the next finger pans alone');
});

test('FR-DEC-015 AC-5: Ctrl or Cmd with the wheel zooms and keeps the browser from zooming the page; the plain wheel is left to scroll the page', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  assert.equal(await wheel(viewport, { deltaY: 120 }), false, 'the plain wheel is not claimed');
  assert.equal(transformOf(container), FITTED);
  assert.equal(await wheel(viewport, { deltaY: -120, ctrlKey: true, clientX: 100, clientY: 50 }), true, 'ctrl+wheel is claimed');
  assert.equal(transformOf(container), 'translate(-25px, -12.5px) scale(1.25)', 'zoomed in around the pointer');
  const zoomedIn = scaleOf(container);
  assert.equal(await wheel(viewport, { deltaY: 120, metaKey: true }), true, 'cmd+wheel is claimed');
  assert.ok(scaleOf(container) < zoomedIn, 'zoomed out: ' + transformOf(container));
});

// ---- AC-6: touch -------------------------------------------------------------------------------

test('FR-DEC-015 AC-6: a one-finger drag pans only above the fitted size, with touch-action set ahead from the zoom state', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  assert.equal(viewport.style.touchAction, 'pan-x pan-y');
  await pointer(viewport, 'pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10 });
  await pointer(viewport, 'pointermove', { pointerType: 'touch', clientX: 40, clientY: 50 });
  await pointer(viewport, 'pointerup', { pointerType: 'touch', clientX: 40, clientY: 50 });
  assert.equal(transformOf(container), FITTED, 'at the fitted size the drag is the page scroll');
  await click(button(container, 'zoomIn'));
  assert.equal(viewport.style.touchAction, 'none');
  await pointer(viewport, 'pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10 });
  await pointer(viewport, 'pointermove', { pointerType: 'touch', clientX: 40, clientY: 50 });
  await pointer(viewport, 'pointerup', { pointerType: 'touch', clientX: 40, clientY: 50 });
  assert.equal(transformOf(container), 'translate(30px, 40px) scale(1.25)');
});

test('FR-DEC-015 AC-6: a pinch zooms the diagram', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  await pointer(viewport, 'pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 100 });
  await pointer(viewport, 'pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 200, clientY: 100 });
  await pointer(viewport, 'pointermove', { pointerType: 'touch', pointerId: 2, clientX: 300, clientY: 100 });
  assert.equal(transformOf(container), 'translate(-100px, -100px) scale(2)', 'twice the finger distance, around the middle of the fingers');
  await pointer(viewport, 'pointerup', { pointerType: 'touch', pointerId: 2, clientX: 300, clientY: 100 });
  await pointer(viewport, 'pointerup', { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 100 });
});

const heightCapOf = (root: ParentNode) => viewportOf(root).getAttribute('data-decision-mermaid-height-capped') ?? 'no marker';

test('FR-DEC-015 AC-6: the 70 % height cap is a rule of the marked viewport only', () => {
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /\.decision-mermaid-viewport\[data-decision-mermaid-height-capped="true"\]\s*\{[^}]*max-height:\s*70vh/);
  const base = /\.decision-mermaid-viewport\s*\{([^}]*)\}/.exec(css)?.[1] ?? 'no rule';
  assert.doesNotMatch(base, /max-height/, 'an unmarked viewport is as tall as its diagram');
  assert.match(base, /overflow:\s*hidden/);
});

test('FR-DEC-015 AC-6: on touch input the viewport shows the whole height at or below the fitted size and is capped only while zoomed in', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  await setMedia(TOUCH_INPUT_QUERY, true);
  assert.equal(heightCapOf(container), 'no marker', 'fitted');
  assert.equal(viewportOf(container).style.maxHeight, '');
  await click(button(container, 'zoomIn'));
  assert.equal(scaleOf(container), 1.25);
  assert.equal(heightCapOf(container), 'true', 'zoomed in');
  await click(button(container, 'reset'));
  assert.equal(heightCapOf(container), 'no marker', 'back at the fitted size');
  await click(button(container, 'zoomOut'));
  assert.equal(scaleOf(container), 0.8);
  assert.equal(heightCapOf(container), 'no marker', 'below the fitted size');
});

test('FR-DEC-015 AC-6: for a fine pointer the viewport is capped at every scale, as before', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  assert.equal(heightCapOf(container), 'true', 'fitted');
  await click(button(container, 'zoomIn'));
  assert.equal(heightCapOf(container), 'true', 'zoomed in');
  await click(button(container, 'reset'));
  await click(button(container, 'zoomOut'));
  assert.equal(heightCapOf(container), 'true', 'zoomed out');
});

test('FR-DEC-015 AC-6 AC-8: the viewport of the separate window carries no height cap', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const popup = willOpen();
  await click(button(container, 'openWindow'));
  const doc = popup.win.document;
  assert.equal(count(doc, '.decision-mermaid-viewport'), 1);
  assert.equal(heightCapOf(doc), 'no marker');
  await click(button(doc, 'zoomIn'));
  assert.equal(heightCapOf(doc), 'no marker');
});

// ---- AC-7: keys --------------------------------------------------------------------------------

test('FR-DEC-015 AC-7: the focused viewport shows the focus ring, which is a box-shadow token', () => {
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = /\.decision-mermaid-viewport:focus-visible\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(rule, /box-shadow:[^;]*var\(--focus-ring\)/, 'the ring token is a shadow value');
  assert.doesNotMatch(rule, /outline:[^;]*var\(--focus-ring\)/, 'as an outline colour the token is invalid and no ring is drawn');
});

test('FR-DEC-015 AC-4: the fitted diagram is at most as wide as its box and centred', () => {
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(/\.decision-mermaid-canvas svg\s*\{([^}]*)\}/.exec(css)?.[1] ?? '', /margin:\s*0 auto/);
  assert.match(/\.decision-md-mermaid-svg svg\s*\{([^}]*)\}/.exec(css)?.[1] ?? '', /max-width:\s*100%/);
  assert.match(/\.decision-mermaid-canvas\s*\{([^}]*)\}/.exec(css)?.[1] ?? '', /transform-origin:\s*0 0/);
});

test('FR-DEC-015 AC-7: the viewport is focusable, a labelled group', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  assert.equal(viewport.getAttribute('tabindex'), '0');
  assert.equal(viewport.getAttribute('role'), 'group');
  assert.equal(viewport.getAttribute('aria-label'), label('viewport'));
});

test('FR-DEC-015 AC-7: with focus on the viewport the keys zoom, reset and pan, and do not reach the decision window', async () => {
  const { container, surface } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  const reached: string[] = [];
  surface.addEventListener('keydown', (event) => { reached.push((event as KeyboardEvent).key); });
  assert.equal(await press(viewport, '+'), true);
  assert.equal(transformOf(container), 'translate(0px, 0px) scale(1.25)');
  assert.equal(await press(viewport, '-'), true);
  assert.equal(scaleOf(container), 1);
  assert.equal(await press(viewport, '='), true);
  assert.equal(scaleOf(container), 1.25);
  assert.equal(await press(viewport, '0'), true);
  assert.equal(transformOf(container), FITTED);
  assert.equal(await press(viewport, 'ArrowRight'), true);
  assert.equal(transformOf(container), 'translate(-40px, 0px) scale(1)');
  assert.equal(await press(viewport, 'ArrowDown', { shiftKey: true }), true);
  assert.equal(transformOf(container), 'translate(-40px, -160px) scale(1)');
  assert.equal(await press(viewport, 'ArrowLeft'), true);
  assert.equal(await press(viewport, 'ArrowUp', { shiftKey: true }), true);
  assert.equal(transformOf(container), FITTED);
  assert.equal(reached.join(','), '', 'no handled key reached the decision window');
});

test('FR-DEC-015 AC-7: a key the viewer does not handle, and any key pressed elsewhere, is left alone', async () => {
  const { container, surface } = await mount({ svg: SVG('a'), theme: 'dark' });
  const viewport = viewportOf(container);
  const reached: string[] = [];
  surface.addEventListener('keydown', (event) => { reached.push((event as KeyboardEvent).key); });
  assert.equal(await press(viewport, 'j'), false, 'the decision window shortcut is not claimed');
  const zoomIn = button(container, 'zoomIn');
  assert.ok(zoomIn !== null);
  assert.equal(await press(zoomIn, '+'), false, 'focus is on a button, not the viewport');
  assert.equal(await press(surface, '0'), false);
  assert.equal(transformOf(container), FITTED);
  assert.equal(reached.join(','), 'j,+,0');
});

// ---- AC-8..AC-12: the separate window ---------------------------------------------------------

test('FR-DEC-015 AC-8: open in a new window opens the pop-out page sized to the diagram plus chrome, titled from the catalog, with the same controls', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const popup = willOpen();
  await click(button(container, 'openWindow'));
  assert.equal(opens.length, 1);
  assert.equal(opens[0].url, 'https://localhost:2222/popout.html');
  const width = Number(/width=(\d+)/.exec(opens[0].features)?.[1]);
  const height = Number(/height=(\d+)/.exec(opens[0].features)?.[1]);
  assert.match(opens[0].features, /^popup,/);
  assert.ok(width > 400 && width < 600, 'the natural 400 px plus chrome: ' + opens[0].features);
  assert.ok(height > 300 && height < 500, 'the natural 300 px plus chrome: ' + opens[0].features);
  const doc = popup.win.document;
  assert.equal(doc.title, label('windowTitle'));
  assert.equal(count(doc, '.decision-mermaid-window'), 1, 'one wrapper');
  assert.equal(count(doc, '.decision-mermaid-window .decision-mermaid-canvas svg#m-a'), 1, 'the diagram');
  assert.equal(count(doc, '.decision-mermaid-toolbar[role="toolbar"] button'), 3, 'zoom in, zoom out and original size');
  assert.equal(count(doc, '[data-decision-mermaid-action="openWindow"]'), 0, 'the window does not open another');
  await click(button(doc, 'zoomIn'));
  assert.equal(transformOf(doc), 'translate(0px, 0px) scale(1.25)');
  assert.equal(transformOf(container), FITTED, 'the page keeps its own view');
  await click(button(doc, 'reset'));
  assert.equal(transformOf(doc), FITTED);
  const viewport = viewportOf(doc);
  assert.equal(await press(viewport, '+'), true, 'keys work there');
  assert.equal(scaleOf(doc), 1.25);
  await pointer(viewport, 'pointerdown', { clientX: 0, clientY: 0 });
  await pointer(viewport, 'pointermove', { clientX: 8, clientY: 6 });
  await pointer(viewport, 'pointerup', { clientX: 8, clientY: 6 });
  assert.equal(transformOf(doc), 'translate(8px, 6px) scale(1.25)', 'a drag pans there');
});

test('FR-DEC-015 AC-8: in the separate window the plain wheel zooms', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const popup = willOpen();
  await click(button(container, 'openWindow'));
  const viewport = viewportOf(popup.win.document);
  assert.equal(await wheel(viewport, { deltaY: -120 }), true);
  assert.ok(scaleOf(popup.win.document) > 1, transformOf(popup.win.document));
});

test('FR-DEC-015 AC-8: the window is capped at 90 % of the screen', async () => {
  setScreen(1000, 800);
  try {
    const { container } = await mount({ svg: '<svg id="m-big" viewBox="0 0 5000 4000"><g></g></svg>', theme: 'dark' });
    willOpen();
    await click(button(container, 'openWindow'));
    assert.match(opens[0].features, /width=900,height=720/);
  } finally {
    setScreen(1920, 1080);
  }
});

test('FR-DEC-015 AC-9: pressing the button while the window is open focuses it instead of opening a second one', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const popup = willOpen();
  await click(button(container, 'openWindow'));
  const focusedAtOpen = popup.focuses;
  willOpen();
  await click(button(container, 'openWindow'));
  assert.equal(opens.length, 1, 'no second window');
  assert.equal(popup.focuses, focusedAtOpen + 1, 'the open window is brought forward');
});

test('FR-DEC-015 AC-9: after the user closed the window (pagehide) the next press opens a new one', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const first = willOpen();
  await click(button(container, 'openWindow'));
  assert.equal(count(first.win.document, '.decision-mermaid-window'), 1);
  await act(async () => { first.win.dispatchEvent(new first.win.Event('pagehide')); });
  await settle();
  assert.equal(count(first.win.document, '.decision-mermaid-window'), 0, 'nothing stays drawn in the closed window');
  assert.equal(first.closes, 1, 'a window that only reloaded is closed too, so no empty window is left behind');
  const second = willOpen();
  await click(button(container, 'openWindow'));
  assert.equal(opens.length, 2, 'window.open was called again');
  assert.equal(count(second.win.document, '.decision-mermaid-window svg#m-a'), 1, 'the new window shows the diagram');
});

test('FR-DEC-015 AC-10: removing the diagram closes its window', async () => {
  const { container, cleanup } = await mount({ svg: SVG('a'), theme: 'dark' });
  const popup = willOpen();
  await click(button(container, 'openWindow'));
  assert.equal(popup.closes, 0);
  await cleanup();
  assert.equal(popup.closes, 1);
  assert.equal(count(popup.win.document, '.decision-mermaid-window'), 0);
});

test('FR-DEC-015 AC-10: the main tab unloading closes the diagram window', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const popup = willOpen();
  await click(button(container, 'openWindow'));
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  await settle();
  assert.equal(popup.closes, 1);
});

test('FR-DEC-015 AC-8 AC-10: from a popped-out decision window the diagram window is opened by that window and closes with it', async () => {
  const DecisionMermaidViewer = await loadViewer();
  const { OwnerDocumentContext } = await import('../../src/components/popout/ownerDocument.ts');
  const decisionWindow = fakePopup();
  popups.push(decisionWindow);
  const diagramWindow = fakePopup();
  popups.push(diagramWindow);
  let opensThere = 0;
  decisionWindow.win.open = (() => { opensThere += 1; return diagramWindow.win; }) as View['open'];
  const host = decisionWindow.win.document.createElement('div');
  decisionWindow.win.document.body.appendChild(host);
  const root = createRoot(host);
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); host.remove(); };
  mounted.add(cleanup);
  const owner = { document: decisionWindow.win.document, window: decisionWindow.win };
  await act(async () => { root.render(h(OwnerDocumentContext.Provider, { value: owner }, h(DecisionMermaidViewer, { svg: SVG('a'), theme: 'dark' }))); });
  await settle();
  await click(button(host, 'openWindow'));
  assert.equal(opensThere, 1, 'the window that was clicked opens it');
  assert.equal(opens.length, 0, 'the main tab does not');
  assert.equal(count(diagramWindow.win.document, '.decision-mermaid-window svg#m-a'), 1);
  await act(async () => { decisionWindow.win.dispatchEvent(new decisionWindow.win.Event('pagehide')); });
  await settle();
  assert.equal(diagramWindow.closes, 1, 'the decision window going away closes the diagram window');
});

test('FR-DEC-015 AC-11: a blocked window shows an inline notice under the diagram and throws nothing', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  nextPopup = null;
  assert.equal(count(container, '.decision-mermaid-notice'), 0);
  await click(button(container, 'openWindow'));
  assert.equal(opens.length, 1, 'the open was tried');
  assert.equal(container.querySelector('.decision-mermaid-notice')?.textContent, label('windowBlocked'));
  assert.equal(count(container, '.decision-mermaid-canvas svg#m-a'), 1, 'the diagram stays');
  willOpen();
  await click(button(container, 'openWindow'));
  assert.equal(count(container, '.decision-mermaid-notice'), 0, 'the notice goes once a window opens');
});

test('FR-DEC-015 AC-12: on a touch input device the new-window button is hidden and zoom, pan and original size stay', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  assert.equal(count(container, '[data-decision-mermaid-action="openWindow"]'), 1);
  await setMedia(TOUCH_INPUT_QUERY, true);
  assert.equal(count(container, '[data-decision-mermaid-action="openWindow"]'), 0);
  for (const action of ['zoomIn', 'zoomOut', 'reset']) assert.equal(count(container, '[data-decision-mermaid-action="' + action + '"]'), 1, action);
  assert.equal(count(container, 'a[target="_blank"]'), 0, 'no new-tab path in its place');
  await click(button(container, 'zoomIn'));
  assert.equal(scaleOf(container), 1.25);
  assert.equal(opens.length, 0);
});

// ---- FR-DEC-011 AC-11, SEC-DEC-002 AC-9: what the window shows ------------------------------------

test('FR-DEC-011 AC-11: the window wrapper carries the decision theme and follows a change without reopening', async () => {
  const { container, draw } = await mount({ svg: SVG('dark'), theme: 'dark' });
  const popup = willOpen();
  await click(button(container, 'openWindow'));
  const doc = popup.win.document;
  assert.equal(doc.querySelector('.decision-mermaid-window')?.getAttribute('data-decision-theme'), 'dark');
  assert.equal(count(doc, '.decision-mermaid-window svg#m-dark'), 1);
  await draw({ svg: SVG('light'), theme: 'light' });
  assert.equal(doc.querySelector('.decision-mermaid-window')?.getAttribute('data-decision-theme'), 'light');
  assert.equal(count(doc, '.decision-mermaid-window svg#m-light'), 1, 'the diagram drawn for the new theme');
  assert.equal(count(doc, 'svg#m-dark'), 0);
  assert.equal(opens.length, 1, 'the window was not reopened');
  assert.equal(popup.closes, 0);
});

test('SEC-DEC-002 AC-9: the window holds the given SVG through the component tree, and no script', async () => {
  const { container } = await mount({ svg: SVG('a'), theme: 'dark' });
  const popup = willOpen();
  await click(button(container, 'openWindow'));
  assert.equal(count(popup.win.document, 'script, iframe, object, embed'), 0);
  for (const file of ['DecisionMermaidViewer.tsx', 'decisionMermaidView.ts']) {
    const source = readText('../../src/components/decision/' + file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(source, /document\.write|createObjectURL|\bBlob\b|data:|blob:|\.innerHTML\s*=/, file + ' has no second way to put content in a window');
    assert.doesNotMatch(source, /renderDecisionMermaid|from 'mermaid'|import\(\s*'mermaid'/, file + ' never renders mermaid');
  }
});

// ---- AC-15: the first zoom-in on touch keeps the place ------------------------------------------

interface Scrolled { className: string; block: string }
/** jsdom has no scrollIntoView; every browser element does. The stub records who was asked and how. */
function recordScrollIntoView(): Scrolled[] {
  const calls: Scrolled[] = [];
  const proto = view().Element.prototype as unknown as Record<string, unknown>;
  proto.scrollIntoView = function scrollIntoView(this: Element, options?: ScrollIntoViewOptions) {
    calls.push({ className: this.getAttribute('class') ?? '', block: String(options?.block) });
  };
  return calls;
}
test.afterEach(() => { delete (view().Element.prototype as unknown as Record<string, unknown>).scrollIntoView; });

const rectAt = (top: number, height: number) => () => ({ x: 0, y: top, left: 0, top, width: 322, height, right: 322, bottom: top + height, toJSON: () => ({}) }) as DOMRect;
const SCREEN_TOP = 61;

/**
 * The measured phone case, as far as jsdom can hold it: a 322 x 2391 px diagram box inside a page
 * scroller whose visible part starts at y 61, with the box top `scrolledIn` px above that line
 * (negative: below it).
 */
async function mountTallDiagram(scrolledIn: number) {
  const mountedViewer = await mount({ svg: SVG('a'), theme: 'dark' });
  mountedViewer.surface.style.overflowY = 'auto';
  mountedViewer.surface.getBoundingClientRect = rectAt(SCREEN_TOP, 722);
  const viewport = viewportOf(mountedViewer.container);
  viewport.getBoundingClientRect = rectAt(SCREEN_TOP - scrolledIn, 2391);
  Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 322 });
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 2391 });
  return { ...mountedViewer, viewport };
}

test('FR-DEC-015 AC-15: on touch the first zoom-in with the top of the box on screen keeps the top of the diagram at the top of the box and brings the box into view', async () => {
  const { container } = await mountTallDiagram(-322);
  await setMedia(TOUCH_INPUT_QUERY, true);
  const scrolled = recordScrollIntoView();
  await click(button(container, 'zoomIn'));
  assert.equal(transformOf(container), 'translate(-40.25px, 0px) scale(1.25)', 'not the centre anchor, which is y -298.875');
  assert.equal(scrolled.length, 1, 'the box was brought into view once');
  assert.match(scrolled[0].className, /\bdecision-mermaid-view(?:er|port)\b/, 'the diagram box');
  assert.equal(scrolled[0].block, 'nearest');
});

test('FR-DEC-015 AC-15: on touch the first zoom-in 1200 px into the box puts the row that was at the top of the screen at the top of the box', async () => {
  const { container } = await mountTallDiagram(1200);
  await setMedia(TOUCH_INPUT_QUERY, true);
  const scrolled = recordScrollIntoView();
  await click(button(container, 'zoomIn'));
  assert.equal(transformOf(container), 'translate(-40.25px, -1500px) scale(1.25)');
  assert.equal(scrolled.length, 1);
  await click(button(container, 'zoomIn'));
  assert.equal(transformOf(container), 'translate(-90.5625px, -2173.875px) scale(1.5625)', 'a zoom inside the capped box is around its middle, as before');
  assert.equal(scrolled.length, 1, 'and scrolls nothing');
});

test('FR-DEC-015 AC-15: the + key zooms in from the fitted size the same way', async () => {
  const { container, viewport } = await mountTallDiagram(1200);
  await setMedia(TOUCH_INPUT_QUERY, true);
  const scrolled = recordScrollIntoView();
  assert.equal(await press(viewport, '+'), true);
  await settle();
  assert.equal(transformOf(container), 'translate(-40.25px, -1500px) scale(1.25)');
  assert.equal(scrolled.length, 1);
});

test('FR-DEC-015 AC-15: for a fine pointer the first zoom-in stays around the middle of the box and scrolls nothing', async () => {
  const { container } = await mountTallDiagram(1200);
  const scrolled = recordScrollIntoView();
  await click(button(container, 'zoomIn'));
  assert.equal(transformOf(container), 'translate(-40.25px, -298.875px) scale(1.25)');
  assert.equal(scrolled.length, 0);
  await setMedia(TOUCH_INPUT_QUERY, true);
  await setMedia(TOUCH_INPUT_QUERY, false);
  assert.equal(scrolled.length, 0, 'a change of input device is not a zoom');
});

// ---- AC-16: the toolbar stays on screen --------------------------------------------------------

test('FR-DEC-015 AC-16: inline the toolbar is sticky with a top offset over the diagram box, on every input device, and no ancestor rule of the diagram traps it', () => {
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selector: match[1].trim(), body: match[2] }));
  const exact = (selector: string) => rules.filter((rule) => rule.selector === selector).map((rule) => rule.body).join('\n');
  const toolbar = exact('.decision-mermaid-toolbar');
  assert.match(toolbar, /position:\s*sticky/);
  assert.match(toolbar, /(?:^|[\s;])top:\s*var\(--sp-\d\)/, 'a top offset from a token');
  // Sticky and still over the box, not above it: the toolbar and the viewport share one grid cell.
  assert.match(exact('.decision-mermaid-viewer'), /display:\s*grid/);
  assert.match(toolbar, /grid-area:\s*1\s*\/\s*1/);
  assert.match(exact('.decision-mermaid-viewport'), /grid-area:\s*1\s*\/\s*1/);
  // Every other rule that places the toolbar belongs to the separate window; none is for touch or a phone.
  const placedElsewhere = rules.filter((rule) => rule.selector.includes('.decision-mermaid-toolbar') && /(?:^|[\s;])position:/.test(rule.body) && !/position:\s*sticky/.test(rule.body));
  assert.equal(placedElsewhere.filter((rule) => !rule.selector.includes('.decision-mermaid-window')).map((rule) => rule.selector).join(' | '), '', 'rules that take the sticky place away inline');
  // A box that scrolls sideways is a scroll container, and a sticky toolbar would stick to it instead of the page.
  const wrapper = rules.filter((rule) => rule.selector.includes('.decision-md-mermaid[data-decision-mermaid="drawn"]')).map((rule) => rule.body).join('\n');
  assert.match(wrapper, /overflow(?:-x)?:\s*visible/, 'the wrapper of a drawn diagram does not scroll');
});

test('FR-DEC-015 AC-16 AC-8: in the separate window the toolbar keeps its fixed top-right place', () => {
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = /\.decision-mermaid-window\s+\.decision-mermaid-toolbar\s*\{([^}]*)\}/.exec(css)?.[1] ?? 'no rule';
  assert.match(rule, /position:\s*absolute/);
  assert.match(rule, /right:\s*var\(--sp-1\)/);
  assert.match(rule, /opacity:\s*1/);
  const viewer = /\.decision-mermaid-window\s+\.decision-mermaid-viewer\s*\{([^}]*)\}/.exec(css)?.[1] ?? 'no rule';
  assert.match(viewer, /display:\s*block/);
});

// ---- AC-14: styles -----------------------------------------------------------------------------

test('FR-DEC-015 AC-14: every decision-mermaid-* class the viewer draws has a rule, and those rules hold no colour literal', () => {
  const tsx = readText('../../src/components/decision/DecisionMermaidViewer.tsx');
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const used = new Set([...tsx.matchAll(/className="([^"]*)"/g)].flatMap((match) => match[1].split(/\s+/)).filter((name) => name.startsWith('decision-mermaid-')));
  assert.ok(used.size >= 5, 'the scan finds the class names (' + used.size + ')');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((match) => match[1].includes('.decision-mermaid-'));
  const styled = new Set(rules.flatMap((match) => [...match[1].matchAll(/\.(decision-mermaid-[a-z-]+)/g)].map((found) => found[1])));
  assert.equal([...used].filter((name) => !styled.has(name)).join(' '), '', 'class names with no rule');
  const literal = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|color-mix)\(|\b(?:white|black|red|blue|green|gray|grey)\b/;
  assert.equal(rules.filter((match) => literal.test(match[2])).map((match) => match[1].trim()).join(' | '), '', 'rules with a colour literal');
});
