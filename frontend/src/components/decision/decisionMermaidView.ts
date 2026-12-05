// FR-DEC-015: the view of a drawn decision mermaid diagram, as values. A view is a scale and an
// offset relative to the fitted size (the diagram at most as wide as its box); every way the user
// changes it -- buttons, wheel, drag, pinch, keys -- is a function here, so the rules can be judged
// without a DOM. The viewer applies a view as one CSS transform whose origin is the top-left of
// the fitted diagram.

export interface MermaidView {
  /** Times the fitted size. */
  readonly scale: number;
  /** Offset of the diagram from its fitted place, in CSS pixels. */
  readonly x: number;
  readonly y: number;
}

/** A place measured from the top-left of the fitted diagram, in CSS pixels. */
export interface ViewPoint {
  readonly x: number;
  readonly y: number;
}

export interface ViewSize {
  readonly width: number;
  readonly height: number;
}

export const ZOOM_STEP = 1.25;
export const MIN_SCALE = 0.25;
export const MAX_SCALE = 4;
const PAN_STEP_PX = 40;
const PAN_FAST_STEP_PX = 160;
/** Repeated steps leave rounding dust; a scale this close to an end or to the fitted size is that value. */
const SCALE_SLACK = 1e-9;

// @req FR-DEC-015 AC-4
/** What a diagram first shows and what original size returns to. */
export const FITTED_VIEW: MermaidView = { scale: 1, x: 0, y: 0 };

// @req FR-DEC-015 AC-3
function settleScale(scale: number): number {
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
  for (const landmark of [MIN_SCALE, 1, MAX_SCALE]) {
    if (Math.abs(clamped - landmark) < SCALE_SLACK) return landmark;
  }
  return clamped;
}

// @req FR-DEC-015 AC-3 AC-5 AC-6
/** Zooms by `factor` within the range, keeping what is under `around` where it is. */
export function zoomBy(view: MermaidView, factor: number, around: ViewPoint): MermaidView {
  const scale = settleScale(view.scale * factor);
  if (scale === view.scale) return view;
  const ratio = scale / view.scale;
  return { scale, x: around.x - (around.x - view.x) * ratio, y: around.y - (around.y - view.y) * ratio };
}

// @req FR-DEC-015 AC-3
export function zoomIn(view: MermaidView, around: ViewPoint): MermaidView {
  return zoomBy(view, ZOOM_STEP, around);
}

// @req FR-DEC-015 AC-3
export function zoomOut(view: MermaidView, around: ViewPoint): MermaidView {
  return zoomBy(view, 1 / ZOOM_STEP, around);
}

// @req FR-DEC-015 AC-3
export function canZoomIn(view: MermaidView): boolean {
  return view.scale < MAX_SCALE;
}

// @req FR-DEC-015 AC-3
export function canZoomOut(view: MermaidView): boolean {
  return view.scale > MIN_SCALE;
}

// @req FR-DEC-015 AC-5
export function panBy(view: MermaidView, dx: number, dy: number): MermaidView {
  return { scale: view.scale, x: view.x + dx, y: view.y + dy };
}

// @req FR-DEC-015 AC-3
/** The CSS transform of a view, for an element whose transform origin is its top-left. */
export function viewTransform(view: MermaidView): string {
  return 'translate(' + view.x + 'px, ' + view.y + 'px) scale(' + view.scale + ')';
}

// @req FR-DEC-015 AC-5 AC-8
/**
 * Whether a wheel turn zooms. Inline only with Ctrl or Cmd, which is also how a trackpad pinch
 * arrives, so the plain wheel scrolls the page; in the separate window, which has nothing else to
 * scroll, always.
 */
export function wheelZooms(event: { ctrlKey: boolean; metaKey: boolean }, standalone: boolean): boolean {
  return standalone || event.ctrlKey || event.metaKey;
}

// @req FR-DEC-015 AC-5
/** The zoom of one wheel event: smooth for the small deltas of a trackpad pinch, one step at most. */
export function wheelFactor(deltaY: number): number {
  return Math.min(ZOOM_STEP, Math.max(1 / ZOOM_STEP, Math.exp(-deltaY * 0.01)));
}

// @req FR-DEC-015 AC-6
/** The zoom of a pinch whose fingers went from one distance apart to another. */
export function pinchFactor(before: number, after: number): number {
  return before > 0 && after > 0 ? after / before : 1;
}

// @req FR-DEC-015 AC-6 AC-8
/**
 * Whether a one-finger drag pans the diagram. Inline only above the fitted size, so a phone page
 * stays scrollable past a diagram; always in the separate window.
 */
export function touchPans(view: MermaidView, standalone: boolean): boolean {
  return standalone || view.scale > 1;
}

// @req FR-DEC-015 AC-6
/**
 * The touch-action of the viewport for a view. The browser fixes it when a finger goes down, so
 * it is set from the view ahead of the gesture.
 */
export function touchActionFor(view: MermaidView, standalone: boolean): 'none' | 'pan-x pan-y' {
  return touchPans(view, standalone) ? 'none' : 'pan-x pan-y';
}

// @req FR-DEC-015 AC-6
/**
 * Whether the inline viewport is held to 70 % of the view height. For a fine pointer always: the
 * diagram is dragged inside that box. On touch input only while a finger pans the diagram; at or
 * below the fitted size the finger scrolls the page, so the box is as tall as the diagram and the
 * page scroll reaches all of it. Never in the separate window, which fills its page.
 */
export function heightCapApplies(view: MermaidView, surface: { touchInput: boolean; standalone: boolean }): boolean {
  if (surface.standalone) return false;
  return !surface.touchInput || touchPans(view, false);
}

/** Where the diagram box is on the screen before a zoom, on the vertical axis, in CSS pixels. */
export interface BoxPlace {
  readonly boxTop: number;
  readonly boxHeight: number;
  /** The top of what the page scroller shows. */
  readonly visibleTop: number;
}

// @req FR-DEC-015 AC-15
/**
 * The view for a zoom that starts the height cap. The tall box becomes a short one at the same
 * top, so a zoom around the middle of the tall box would leave the user far from where they were:
 * instead the diagram row that `current` showed at the top of the visible part of the box is at
 * the top of the box in the answer. Scale and sideways offset are those of `next`.
 */
export function viewWhenCapStarts(current: MermaidView, next: MermaidView, place: BoxPlace): MermaidView {
  const boxRow = Math.min(place.boxHeight, Math.max(0, place.visibleTop - place.boxTop));
  const diagramRow = (boxRow - current.y) / current.scale;
  return { scale: next.scale, x: next.x, y: 0 - diagramRow * next.scale };
}

export type ViewKeyAction =
  | { readonly kind: 'zoomIn' }
  | { readonly kind: 'zoomOut' }
  | { readonly kind: 'reset' }
  | { readonly kind: 'pan'; readonly dx: number; readonly dy: number };

export interface ViewKey {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}

// @req FR-DEC-015 AC-7
/**
 * What a key does while the viewport has the focus, or null for a key that is not the viewer's.
 * An arrow moves the view that way, as a scroll does, so the diagram moves the other way. A key
 * with Ctrl, Cmd or Alt belongs to the browser.
 */
export function keyAction(event: ViewKey): ViewKeyAction | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  const step = event.shiftKey ? PAN_FAST_STEP_PX : PAN_STEP_PX;
  switch (event.key) {
    case '+':
    case '=': return { kind: 'zoomIn' };
    case '-': return { kind: 'zoomOut' };
    case '0': return { kind: 'reset' };
    case 'ArrowLeft': return { kind: 'pan', dx: step, dy: 0 };
    case 'ArrowRight': return { kind: 'pan', dx: -step, dy: 0 };
    case 'ArrowUp': return { kind: 'pan', dx: 0, dy: step };
    case 'ArrowDown': return { kind: 'pan', dx: 0, dy: -step };
    default: return null;
  }
}

// @req FR-DEC-015 AC-7
/** The view after a key, zooming around `centre`; null when the key is not the viewer's. */
export function viewAfterKey(view: MermaidView, event: ViewKey, centre: ViewPoint): MermaidView | null {
  const action = keyAction(event);
  if (action === null) return null;
  switch (action.kind) {
    case 'zoomIn': return zoomIn(view, centre);
    case 'zoomOut': return zoomOut(view, centre);
    case 'reset': return FITTED_VIEW;
    case 'pan': return panBy(view, action.dx, action.dy);
  }
}

/** The size given to a diagram that does not say its own. */
const FALLBACK_NATURAL_SIZE: ViewSize = { width: 800, height: 600 };
/** Room around the diagram in its window: the padding and the toolbar row. */
const WINDOW_CHROME: ViewSize = { width: 48, height: 96 };
const WINDOW_MIN_SIZE: ViewSize = { width: 320, height: 240 };
const WINDOW_SCREEN_SHARE = 0.9;

// @req FR-DEC-015 AC-8
/** The size a diagram was drawn at, from the viewBox of its SVG. */
export function naturalSize(viewBox: string | null): ViewSize {
  const numbers = (viewBox ?? '').trim().split(/[\s,]+/).map(Number);
  const [width, height] = [numbers[2], numbers[3]];
  if (numbers.length !== 4 || !(width > 0) || !(height > 0)) return FALLBACK_NATURAL_SIZE;
  return { width, height };
}

// @req FR-DEC-015 AC-8
/** The page area of a diagram's separate window: the natural size plus chrome, at most 90 % of the screen. */
export function diagramWindowSize(natural: ViewSize, screen: { availWidth: number; availHeight: number }): ViewSize {
  const fit = (wanted: number, chrome: number, least: number, available: number) =>
    Math.round(Math.min(Math.max(wanted + chrome, least), available * WINDOW_SCREEN_SHARE));
  return {
    width: fit(natural.width, WINDOW_CHROME.width, WINDOW_MIN_SIZE.width, screen.availWidth),
    height: fit(natural.height, WINDOW_CHROME.height, WINDOW_MIN_SIZE.height, screen.availHeight),
  };
}
