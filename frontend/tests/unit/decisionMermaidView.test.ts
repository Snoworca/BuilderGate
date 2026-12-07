// FR-DEC-015: the view of a decision mermaid diagram as values -- scale and offset relative to the
// fitted size, and every transition between them. No DOM: the rules are judged on numbers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FITTED_VIEW,
  MAX_SCALE,
  MIN_SCALE,
  ZOOM_STEP,
  canZoomIn,
  canZoomOut,
  diagramWindowSize,
  heightCapApplies,
  keyAction,
  naturalSize,
  panBy,
  pinchFactor,
  touchActionFor,
  touchPans,
  viewAfterKey,
  viewTransform,
  viewWhenCapStarts,
  wheelFactor,
  wheelZooms,
  zoomBy,
  zoomIn,
  zoomOut,
} from '../../src/components/decision/decisionMermaidView.ts';

const ORIGIN = { x: 0, y: 0 };
const close = (actual: number, expected: number) => Math.abs(actual - expected) < 1e-9;
const key = (name: string, extra: Partial<{ shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) =>
  ({ key: name, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...extra });

test('FR-DEC-015 AC-4: the fitted view has no zoom and no offset, and is what reset answers', () => {
  assert.equal(FITTED_VIEW.scale, 1);
  assert.equal(FITTED_VIEW.x, 0);
  assert.equal(FITTED_VIEW.y, 0);
  assert.equal(viewTransform(FITTED_VIEW), 'translate(0px, 0px) scale(1)');
  const moved = panBy(zoomIn(FITTED_VIEW, ORIGIN), 30, -12);
  const reset = viewAfterKey(moved, key('0'), ORIGIN);
  assert.ok(reset !== null);
  assert.equal(viewTransform(reset), viewTransform(FITTED_VIEW));
});

test('FR-DEC-015 AC-3: zoom in multiplies the scale by 1.25 and zoom out divides it', () => {
  assert.equal(ZOOM_STEP, 1.25);
  assert.equal(zoomIn(FITTED_VIEW, ORIGIN).scale, 1.25);
  assert.equal(zoomOut(FITTED_VIEW, ORIGIN).scale, 0.8);
  assert.ok(close(zoomOut(zoomIn(FITTED_VIEW, ORIGIN), ORIGIN).scale, 1));
});

test('FR-DEC-015 AC-3: the scale stays within 0.25 to 4 and the button at a reached end is off', () => {
  assert.equal(MIN_SCALE, 0.25);
  assert.equal(MAX_SCALE, 4);
  let view = FITTED_VIEW;
  for (let press = 0; press < 20; press += 1) view = zoomIn(view, ORIGIN);
  assert.equal(view.scale, 4);
  assert.equal(canZoomIn(view), false);
  assert.equal(canZoomOut(view), true);
  for (let press = 0; press < 40; press += 1) view = zoomOut(view, ORIGIN);
  assert.equal(view.scale, 0.25);
  assert.equal(canZoomOut(view), false);
  assert.equal(canZoomIn(view), true);
  assert.equal(canZoomIn(FITTED_VIEW) && canZoomOut(FITTED_VIEW), true);
});

test('FR-DEC-015 AC-5: a zoom around a point keeps what is under that point where it is', () => {
  const point = { x: 120, y: 80 };
  const start = { scale: 1.6, x: -20, y: 14 };
  const under = { x: (point.x - start.x) / start.scale, y: (point.y - start.y) / start.scale };
  const next = zoomBy(start, 1.25, point);
  assert.equal(next.scale, 2);
  assert.ok(close(next.x + under.x * next.scale, point.x));
  assert.ok(close(next.y + under.y * next.scale, point.y));
  const pinned = zoomBy({ scale: 4, x: 5, y: 6 }, 2, point);
  assert.equal(viewTransform(pinned), viewTransform({ scale: 4, x: 5, y: 6 }), 'a zoom past the end moves nothing');
});

test('FR-DEC-015 AC-5: Ctrl or Cmd with the wheel zooms inline, the plain wheel does not', () => {
  assert.equal(wheelZooms({ ctrlKey: true, metaKey: false }, false), true);
  assert.equal(wheelZooms({ ctrlKey: false, metaKey: true }, false), true);
  assert.equal(wheelZooms({ ctrlKey: false, metaKey: false }, false), false);
  assert.ok(wheelFactor(-100) > 1, 'wheel up zooms in');
  assert.ok(wheelFactor(100) < 1, 'wheel down zooms out');
  assert.ok(wheelFactor(-100000) <= ZOOM_STEP && wheelFactor(100000) >= 1 / ZOOM_STEP, 'one wheel event is at most one step');
  assert.equal(wheelFactor(0), 1);
});

test('FR-DEC-015 AC-8: in the separate window the plain wheel zooms', () => {
  assert.equal(wheelZooms({ ctrlKey: false, metaKey: false }, true), true);
  assert.equal(wheelZooms({ ctrlKey: true, metaKey: false }, true), true);
});

test('FR-DEC-015 AC-5: a drag pans by the distance dragged', () => {
  const next = panBy({ scale: 2, x: 10, y: -4 }, 15, 9);
  assert.equal(next.scale, 2);
  assert.equal(next.x, 25);
  assert.equal(next.y, 5);
});

test('FR-DEC-015 AC-6: a one-finger drag pans only above the fitted size, and touch-action is set from the zoom state', () => {
  assert.equal(touchPans(FITTED_VIEW, false), false);
  assert.equal(touchPans(zoomOut(FITTED_VIEW, ORIGIN), false), false);
  assert.equal(touchPans(zoomIn(FITTED_VIEW, ORIGIN), false), true);
  assert.equal(touchActionFor(FITTED_VIEW, false), 'pan-x pan-y');
  assert.equal(touchActionFor(zoomOut(FITTED_VIEW, ORIGIN), false), 'pan-x pan-y');
  assert.equal(touchActionFor(zoomIn(FITTED_VIEW, ORIGIN), false), 'none');
});

test('FR-DEC-015 AC-6: on touch the inline height cap applies only above the fitted size, and always for a fine pointer', () => {
  const below = zoomOut(FITTED_VIEW, ORIGIN);
  const above = zoomIn(FITTED_VIEW, ORIGIN);
  const smallest = { scale: MIN_SCALE, x: 0, y: 0 };
  assert.equal(heightCapApplies(FITTED_VIEW, { touchInput: true, standalone: false }), false, 'touch, fitted: the whole height, reached by the page scroll');
  assert.equal(heightCapApplies(below, { touchInput: true, standalone: false }), false, 'touch, below the fitted size');
  assert.equal(heightCapApplies(smallest, { touchInput: true, standalone: false }), false, 'touch, the smallest scale');
  assert.equal(heightCapApplies(above, { touchInput: true, standalone: false }), true, 'touch, zoomed in: the box the finger pans in');
  for (const view of [FITTED_VIEW, below, above]) {
    assert.equal(heightCapApplies(view, { touchInput: false, standalone: false }), true, 'a fine pointer is capped at every scale ' + view.scale);
    assert.equal(heightCapApplies(view, { touchInput: false, standalone: true }), false, 'the separate window fills its page ' + view.scale);
    assert.equal(heightCapApplies(view, { touchInput: true, standalone: true }), false);
    assert.equal(heightCapApplies(view, { touchInput: true, standalone: false }), touchPans(view, false), 'on touch the cap goes with the one-finger pan ' + view.scale);
  }
});

test('FR-DEC-015 AC-6: a pinch zooms by the ratio of the finger distances', () => {
  assert.equal(pinchFactor(100, 150), 1.5);
  assert.equal(pinchFactor(200, 100), 0.5);
  assert.equal(pinchFactor(0, 100), 1, 'two fingers on one spot give no ratio');
});

test('FR-DEC-015 AC-7: the key map -- + and = zoom in, - zooms out, 0 resets, arrows pan by 40 px and 160 px with Shift', () => {
  assert.equal(keyAction(key('+'))?.kind, 'zoomIn');
  assert.equal(keyAction(key('=', { shiftKey: true }))?.kind, 'zoomIn');
  assert.equal(keyAction(key('='))?.kind, 'zoomIn');
  assert.equal(keyAction(key('-'))?.kind, 'zoomOut');
  assert.equal(keyAction(key('0'))?.kind, 'reset');
  const pans: Array<[string, number, number]> = [['ArrowLeft', 40, 0], ['ArrowRight', -40, 0], ['ArrowUp', 0, 40], ['ArrowDown', 0, -40]];
  for (const [name, dx, dy] of pans) {
    const plain = keyAction(key(name));
    assert.ok(plain !== null && plain.kind === 'pan', name);
    assert.equal(plain.dx, dx, name + ' dx');
    assert.equal(plain.dy, dy, name + ' dy');
    const fast = keyAction(key(name, { shiftKey: true }));
    assert.ok(fast !== null && fast.kind === 'pan', name + ' with Shift');
    assert.equal(fast.dx, dx * 4, name + ' Shift dx');
    assert.equal(fast.dy, dy * 4, name + ' Shift dy');
  }
});

test('FR-DEC-015 AC-7: any other key, and a key with Ctrl, Cmd or Alt, is left alone', () => {
  for (const name of ['a', 'j', 'k', 'Enter', 'Escape', 'Tab', ' ', '1', '?']) assert.equal(keyAction(key(name)), null, name);
  assert.equal(keyAction(key('0', { ctrlKey: true })), null, 'Ctrl+0 is the browser zoom reset');
  assert.equal(keyAction(key('+', { metaKey: true })), null);
  assert.equal(keyAction(key('ArrowLeft', { altKey: true })), null, 'Alt+Left is the browser back');
  assert.equal(viewAfterKey(FITTED_VIEW, key('j'), ORIGIN), null);
});

test('FR-DEC-015 AC-7: a handled key gives the next view', () => {
  assert.equal(viewAfterKey(FITTED_VIEW, key('+'), ORIGIN)?.scale, 1.25);
  assert.equal(viewAfterKey(FITTED_VIEW, key('-'), ORIGIN)?.scale, 0.8);
  assert.equal(viewAfterKey(FITTED_VIEW, key('ArrowRight'), ORIGIN)?.x, -40);
  assert.equal(viewAfterKey(FITTED_VIEW, key('ArrowDown', { shiftKey: true }), ORIGIN)?.y, -160);
});

test('FR-DEC-015 AC-8: in the separate window a one-finger drag always pans', () => {
  assert.equal(touchPans(FITTED_VIEW, true), true);
  assert.equal(touchActionFor(FITTED_VIEW, true), 'none');
});

test('FR-DEC-015 AC-8: the natural size of a diagram is read from its viewBox', () => {
  const size = naturalSize('0 0 640.5 320');
  assert.equal(size.width, 640.5);
  assert.equal(size.height, 320);
  const comma = naturalSize('-8,-8,300,200');
  assert.equal(comma.width, 300);
  assert.equal(comma.height, 200);
  for (const broken of [null, '', '0 0 abc 10', '0 0 0 0', '1 2 3']) {
    const fallback = naturalSize(broken);
    assert.ok(fallback.width > 0 && fallback.height > 0, 'a diagram without a usable viewBox still gets a window: ' + String(broken));
  }
});

test('FR-DEC-015 AC-8: the window is the natural size plus chrome, capped at 90 % of the screen', () => {
  const screen = { availWidth: 1920, availHeight: 1080 };
  const small = diagramWindowSize({ width: 400, height: 300 }, screen);
  assert.ok(small.width > 400 && small.width < 600, 'natural width plus chrome: ' + small.width);
  assert.ok(small.height > 300 && small.height < 500, 'natural height plus chrome: ' + small.height);
  const huge = diagramWindowSize({ width: 9000, height: 9000 }, screen);
  assert.equal(huge.width, 1728);
  assert.equal(huge.height, 972);
  const tiny = diagramWindowSize({ width: 10, height: 10 }, screen);
  assert.ok(tiny.width >= 320 && tiny.height >= 240, 'never too small to hold the toolbar');
  const phone = diagramWindowSize({ width: 10, height: 10 }, { availWidth: 200, availHeight: 200 });
  assert.equal(phone.width, 180, 'the cap wins over the minimum');
  assert.equal(phone.height, 180);
});

// ---- AC-15: the first zoom-in on touch, when the tall box becomes the capped one ----------------

/** The measured case: a 322 x 2391 px box whose page scroller shows the screen from y 61 down. */
const MEASURED_CENTRE = { x: 161, y: 1195.5 };
const SCREEN_TOP = 61;

test('FR-DEC-015 AC-15: with the top of the box on screen the first zoom-in keeps the top of the diagram at the top of the box', () => {
  const centred = zoomIn(FITTED_VIEW, MEASURED_CENTRE);
  assert.equal(centred.y, -298.875, 'the centre anchor alone leaves the top of the diagram 299 px above the box');
  const anchored = viewWhenCapStarts(FITTED_VIEW, centred, { boxTop: 383, boxHeight: 2391, visibleTop: SCREEN_TOP });
  assert.equal(viewTransform(anchored), 'translate(-40.25px, 0px) scale(1.25)');
});

test('FR-DEC-015 AC-15: with the page scrolled 1200 px into the box the diagram row that was at the top of the screen is at the top of the box', () => {
  const centred = zoomIn(FITTED_VIEW, MEASURED_CENTRE);
  const anchored = viewWhenCapStarts(FITTED_VIEW, centred, { boxTop: SCREEN_TOP - 1200, boxHeight: 2391, visibleTop: SCREEN_TOP });
  assert.equal(viewTransform(anchored), 'translate(-40.25px, -1500px) scale(1.25)');
  assert.equal((0 - anchored.y) / anchored.scale, 1200, 'the fitted row drawn at the top of the box');
});

test('FR-DEC-015 AC-15: the row is the one the view before the zoom showed there, and a box that is off screen anchors at its nearest end', () => {
  const before = { scale: 0.5, x: 10, y: 100 };
  const after = { scale: 1.25, x: -7, y: 999 };
  const anchored = viewWhenCapStarts(before, after, { boxTop: -1200, boxHeight: 2391, visibleTop: 0 });
  assert.equal(viewTransform(anchored), 'translate(-7px, -2750px) scale(1.25)', 'row (1200 - 100) / 0.5 = 2200 of the fitted diagram');
  const above = viewWhenCapStarts(FITTED_VIEW, zoomIn(FITTED_VIEW, ORIGIN), { boxTop: -9000, boxHeight: 2391, visibleTop: 0 });
  assert.equal(above.y, -2391 * 1.25, 'a box wholly above the screen: its bottom row');
  const below = viewWhenCapStarts(FITTED_VIEW, zoomIn(FITTED_VIEW, ORIGIN), { boxTop: 5000, boxHeight: 2391, visibleTop: 0 });
  assert.equal(below.y, 0, 'a box wholly below the screen: its top row');
});
