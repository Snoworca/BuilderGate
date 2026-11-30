// FR-MEM-021, FR-MEM-022: the screen's reading of the memory search state and the 3-second rule that
// decides when the header indicator shows. Pure functions; the clock is passed in.
// @req FR-MEM-021 FR-MEM-022
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INDICATOR_DELAY_MS,
  msUntilShown,
  progressPercent,
  readSearchStatus,
} from '../../src/components/MemoryIndex/memorySearchModel.ts';

const status = (over: Record<string, unknown> = {}) => ({
  state: 'indexing', analyzer: 'kiwi', progress: { done: 31, total: 100 }, since: '2026-11-30T00:00:00.000Z',
  busySince: '2026-11-30T00:00:00.000Z', busyElapsedMs: 0, reason: null, ...over,
});

// @req FR-MEM-021 AC-1 FR-MEM-023 AC-4
test('FR-MEM-021 AC-1: a well-formed status is read, every state of the contract including disabled', () => {
  for (const state of ['idle', 'starting', 'loading', 'indexing', 'ready', 'failed', 'unavailable', 'disabled']) {
    assert.equal(readSearchStatus(status({ state }))?.state, state, state);
  }
  assert.deepEqual(readSearchStatus(status()), status());
  assert.equal(readSearchStatus(status({ progress: null, busyElapsedMs: null, busySince: null, analyzer: null }))?.progress, null);
});

// @req FR-MEM-021 AC-1
test('FR-MEM-021 AC-1: anything else is not a status', () => {
  for (const bad of [null, 'x', 42, {}, status({ state: 'sleeping' }), status({ busyElapsedMs: 'soon' }),
    status({ progress: { done: 1 } }), status({ reason: 3 }), status({ analyzer: 'other' })]) {
    assert.equal(readSearchStatus(bad), null, JSON.stringify(bad));
  }
});

// @req FR-MEM-022 AC-2
test('FR-MEM-022 AC-2: a busy state shows after 3 s counted from busyElapsedMs plus the time since it arrived', () => {
  assert.equal(INDICATOR_DELAY_MS, 3000);
  const at = 1000;
  const received = (over: Record<string, unknown>) => ({ status: readSearchStatus(status(over))!, receivedAt: at });
  assert.equal(msUntilShown(received({ state: 'starting', busyElapsedMs: 0 }), at), 3000);
  assert.equal(msUntilShown(received({ state: 'loading', busyElapsedMs: 1200 }), at + 500), 1300);
  assert.equal(msUntilShown(received({ state: 'indexing', busyElapsedMs: 2999 }), at + 1), 0, 'exactly 3 s shows');
  assert.equal(msUntilShown(received({ state: 'indexing', busyElapsedMs: 10_000 }), at), 0, 'opened mid-way: shown at once');
  assert.equal(msUntilShown(received({ state: 'starting', busyElapsedMs: null }), at + 3000), 0, 'a missing count starts from zero');
});

// @req FR-MEM-022 AC-4 AC-7
test('FR-MEM-022 AC-4 AC-7: no other state ever shows, and nothing read yet shows nothing', () => {
  for (const state of ['idle', 'ready', 'failed', 'unavailable', 'disabled']) {
    const received = { status: readSearchStatus(status({ state, busyElapsedMs: 60_000 }))!, receivedAt: 0 };
    assert.equal(msUntilShown(received, 60_000), null, state);
  }
  assert.equal(msUntilShown(null, 0), null);
});

// @req FR-MEM-022 AC-3
test('FR-MEM-022 AC-3: the percent is rounded down, so 100 % never shows before the end; no total, no percent', () => {
  assert.equal(progressPercent({ done: 31, total: 100 }), 31);
  assert.equal(progressPercent({ done: 6200, total: 20_000 }), 31);
  assert.equal(progressPercent({ done: 19_999, total: 20_000 }), 99);
  assert.equal(progressPercent({ done: 20_000, total: 20_000 }), 100);
  assert.equal(progressPercent({ done: 0, total: 0 }), null);
  assert.equal(progressPercent(null), null);
});
