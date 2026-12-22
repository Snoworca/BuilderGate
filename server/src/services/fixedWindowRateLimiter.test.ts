import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixedWindowRateLimiter } from './fixedWindowRateLimiter.js';

test('SEC-MCP-005 AC-7: a key is refused over its limit with the seconds left, and allowed again in the next window', () => {
  let now = 1_000;
  const limiter = createFixedWindowRateLimiter({ windowMs: 60_000, now: () => now });
  assert.equal(limiter.take('a', 2), 0);
  now += 10_000;
  assert.equal(limiter.take('a', 2), 0);
  assert.equal(limiter.take('a', 2), 50);
  assert.equal(limiter.take('b', 2), 0);
  now += 49_500;
  assert.equal(limiter.take('a', 2), 1);
  now += 500;
  assert.equal(limiter.take('a', 2), 0);
});
