// FR-DEC-024 AC-1: the browser tells the server that a visible page is in use, at most once every 30 seconds.
// @req FR-DEC-024
import test from 'node:test';
import assert from 'node:assert/strict';
import { SCREEN_REPORT_EVERY_MS, watchScreenActivity } from '../../src/utils/screenActivity.ts';

function fakeWindow() {
  const target = new EventTarget();
  const document = { visibilityState: 'visible' as DocumentVisibilityState };
  return Object.assign(target, { document }) as EventTarget & { document: { visibilityState: DocumentVisibilityState } };
}

function harness() {
  const page = fakeWindow();
  const popouts: Array<ReturnType<typeof fakeWindow>> = [];
  const listeners = new Set<() => void>();
  const clock = { now: 0 };
  let reports = 0;
  const stop = watchScreenActivity({
    page, popouts: () => popouts, onPopoutsChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    report: () => { reports += 1; }, now: () => clock.now,
  });
  return {
    page, popouts, clock, stop, reports: () => reports,
    popoutsChanged: () => { for (const listener of listeners) listener(); },
    fire: (type: string, target: EventTarget = page) => target.dispatchEvent(new Event(type)),
  };
}

test('FR-DEC-024 AC-1: the first use is reported at once, further use once every 30 seconds, and no use not at all', () => {
  const h = harness();
  assert.equal(h.reports(), 0, 'an open page nobody touches is not in use');
  for (const type of ['keydown', 'pointermove', 'pointerdown', 'wheel', 'touchmove']) h.fire(type);
  assert.equal(h.reports(), 1);
  h.clock.now = SCREEN_REPORT_EVERY_MS - 1;
  h.fire('keydown');
  assert.equal(h.reports(), 1);
  h.clock.now = SCREEN_REPORT_EVERY_MS;
  h.fire('wheel');
  assert.equal(h.reports(), 2);
});

test('FR-DEC-024 AC-1: a hidden page reports nothing; a separate window counts while it is open', () => {
  const h = harness();
  h.page.document.visibilityState = 'hidden';
  h.fire('pointermove');
  assert.equal(h.reports(), 0);
  const popout = fakeWindow();
  h.popouts.push(popout);
  h.popoutsChanged();
  h.popoutsChanged();
  h.fire('keydown', popout);
  assert.equal(h.reports(), 1);
  h.popouts.length = 0;
  h.popoutsChanged();
  h.clock.now = SCREEN_REPORT_EVERY_MS;
  h.fire('keydown', popout);
  assert.equal(h.reports(), 1, 'a window that is gone is let go');
  h.page.document.visibilityState = 'visible';
  h.stop();
  h.fire('keydown');
  assert.equal(h.reports(), 1);
});
