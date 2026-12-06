// SEC-DEC-004 AC-1: the tokens a decision window loads its HTML background frame with. Issued only behind the JWT,
// each names one request and whether its scripts may run, cannot be guessed and expires. A hand-set clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DECISION_FRAME_TOKEN_TTL_MS, DecisionFrameTokens } from './decisionFrameTokens.js';

test('SEC-DEC-004 AC-1: a token gives back the request and the script choice it was issued for, and only for that request', () => {
  const tokens = new DecisionFrameTokens();
  const blocked = tokens.issue({ decisionId: 'DR-0001', scripts: false });
  const allowed = tokens.issue({ decisionId: 'DR-0001', scripts: true });
  assert.deepEqual(tokens.use(blocked, 'DR-0001'), { decisionId: 'DR-0001', scripts: false });
  assert.deepEqual(tokens.use(allowed, 'DR-0001'), { decisionId: 'DR-0001', scripts: true });
  assert.equal(tokens.use(blocked, 'DR-0002'), null, 'another request');
  assert.equal(tokens.use('not-a-token', 'DR-0001'), null, 'unknown');
});

test('SEC-DEC-004 AC-1: tokens are 32 random bytes in base64url and never repeat', () => {
  const tokens = new DecisionFrameTokens();
  const issued = new Set(Array.from({ length: 200 }, () => tokens.issue({ decisionId: 'DR-0001', scripts: false })));
  assert.equal(issued.size, 200);
  for (const token of issued) assert.match(token, /^[A-Za-z0-9_-]{43}$/);
});

test('SEC-DEC-004 AC-1: a token expires a short time after it was issued, used or not', () => {
  let now = 1_000_000;
  const tokens = new DecisionFrameTokens({ now: () => now });
  const token = tokens.issue({ decisionId: 'DR-0001', scripts: false });
  now += DECISION_FRAME_TOKEN_TTL_MS - 1;
  assert.ok(tokens.use(token, 'DR-0001'));
  now += 1;
  assert.equal(tokens.use(token, 'DR-0001'), null, 'expired');
  assert.ok(DECISION_FRAME_TOKEN_TTL_MS <= 10 * 60_000, 'short-lived');
});

test('SEC-DEC-004 AC-1: the store keeps a bounded number of tokens, dropping the oldest first', () => {
  const tokens = new DecisionFrameTokens({ capacity: 3 });
  const first = tokens.issue({ decisionId: 'DR-1', scripts: false });
  const kept = [2, 3, 4].map((n) => tokens.issue({ decisionId: 'DR-' + n, scripts: false }));
  assert.equal(tokens.use(first, 'DR-1'), null);
  kept.forEach((token, index) => assert.ok(tokens.use(token, 'DR-' + (index + 2))));
});
