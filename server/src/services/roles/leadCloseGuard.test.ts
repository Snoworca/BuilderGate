// SEC-MEM-003 AC-3 (review L-1): close_self is refused for the lead when called, and the deferred close
// that follows checks again when it runs -- the session may have become the lead in between.
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeUnlessLead } from './leadCloseGuard.js';

test('SEC-MEM-003 AC-3: a deferred close runs for a session that is not the lead', () => {
  const closed: string[] = [];
  assert.equal(closeUnlessLead('B', () => 'A', () => closed.push('B')), 'closed');
  assert.deepEqual(closed, ['B']);
  assert.equal(closeUnlessLead('C', () => null, () => closed.push('C')), 'closed');
  assert.deepEqual(closed, ['B', 'C']);
});

test('SEC-MEM-003 AC-3: a deferred close is dropped when the session became the lead meanwhile', () => {
  const closed: string[] = [];
  assert.equal(closeUnlessLead('A', () => 'A', () => closed.push('A')), 'lead-protected');
  assert.deepEqual(closed, []);
});
