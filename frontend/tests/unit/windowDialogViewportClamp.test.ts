import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fitWindowRectToViewport, VIEWPORT_FIT_MARGIN } from '../../src/components/dialog/windowDialogModel.ts';

// FR-UIDS-026 AC-3: a window left outside a viewport that shrank is pulled back in, so its title bar
// and close button can be reached.

const M = VIEWPORT_FIT_MARGIN;

test('FR-UIDS-026 AC-3: the measured messenger case (720 wide at x=160 on a 390 wide screen) is pulled back in', () => {
  const fitted = fitWindowRectToViewport({ x: 160, y: 80, width: 720, height: 600 }, { width: 390, height: 844 });
  assert.deepEqual(fitted, { x: M, y: 80, width: 390 - 2 * M, height: 600 });
  assert.ok(fitted.x + fitted.width <= 390, 'the close button at the right end of the title bar is on screen');
});

test('FR-UIDS-026 AC-3: a window that already fits is left exactly where it is, full-screen windows included', () => {
  const rect = { x: 100, y: 50, width: 400, height: 300 };
  assert.equal(fitWindowRectToViewport(rect, { width: 1280, height: 800 }), rect);
  const full = { x: 0, y: 0, width: 390, height: 844 };
  assert.equal(fitWindowRectToViewport(full, { width: 390, height: 844 }), full);
});

test('FR-UIDS-026 AC-3: a window that fits in size but sits past the edge is moved, not shrunk', () => {
  assert.deepEqual(
    fitWindowRectToViewport({ x: 900, y: 700, width: 400, height: 300 }, { width: 1024, height: 768 }),
    { x: 1024 - M - 400, y: 768 - M - 300, width: 400, height: 300 },
  );
  assert.deepEqual(
    fitWindowRectToViewport({ x: -50, y: -20, width: 400, height: 300 }, { width: 1024, height: 768 }),
    { x: M, y: M, width: 400, height: 300 },
  );
});

test('FR-UIDS-026 AC-3: a window taller than the screen is shrunk to it minus the margin', () => {
  assert.deepEqual(
    fitWindowRectToViewport({ x: 20, y: 100, width: 300, height: 900 }, { width: 390, height: 600 }),
    { x: 20, y: M, width: 300, height: 600 - 2 * M },
  );
});

test('FR-UIDS-026 AC-3: an unmeasured (zero) rect or viewport is left alone', () => {
  const zero = { x: 0, y: 0, width: 0, height: 0 };
  assert.equal(fitWindowRectToViewport(zero, { width: 390, height: 844 }), zero);
  const rect = { x: 160, y: 80, width: 720, height: 600 };
  assert.equal(fitWindowRectToViewport(rect, { width: 0, height: 0 }), rect);
});

test('FR-UIDS-026 AC-3: WindowDialog refits on window resize, orientation change and visualViewport resize', () => {
  const source = readFileSync(new URL('../../src/components/dialog/WindowDialog.tsx', import.meta.url), 'utf8');
  assert.match(source, /fitWindowRectToViewport\(/);
  assert.match(source, /visualViewport\?\.addEventListener\('resize'/);
  assert.match(source, /addEventListener\('orientationchange'/);
  assert.match(source, /@req FR-UIDS-026 AC-3/);
});
