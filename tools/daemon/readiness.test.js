const assert = require('node:assert/strict');
const test = require('node:test');

const {
  matchesHealthIdentity,
  waitForReadiness,
} = require('./readiness');

function createState() {
  return {
    appPid: 41001,
    startAttemptId: 'attempt-identity',
    stateGeneration: 7,
  };
}

test('matchesHealthIdentity rejects unrelated health 200 without daemon identity', () => {
  const state = createState();

  assert.equal(matchesHealthIdentity({ statusCode: 200, body: { status: 'ok' }, headers: {} }, state), false);
});

test('matchesHealthIdentity requires app pid and startAttemptId or stateGeneration match', () => {
  const state = createState();

  assert.equal(
    matchesHealthIdentity({
      statusCode: 200,
      body: { status: 'ok', pid: 41001, startAttemptId: 'attempt-identity' },
      headers: {},
    }, state),
    true,
  );
  assert.equal(
    matchesHealthIdentity({
      statusCode: 200,
      body: { status: 'ok', pid: 41001, stateGeneration: 7 },
      headers: {},
    }, state),
    true,
  );
  assert.equal(
    matchesHealthIdentity({
      statusCode: 200,
      body: { status: 'ok', pid: 41001, startAttemptId: 'other' },
      headers: {},
    }, state),
    false,
  );
  assert.equal(
    matchesHealthIdentity({
      statusCode: 200,
      body: { status: 'ok', pid: 49999, startAttemptId: 'attempt-identity' },
      headers: {},
    }, state),
    false,
  );
});

test('matchesHealthIdentity accepts identity supplied through response headers', () => {
  const state = createState();

  assert.equal(
    matchesHealthIdentity({
      statusCode: 200,
      body: { status: 'ok' },
      headers: {
        'x-buildergate-pid': '41001',
        'x-buildergate-start-attempt-id': 'attempt-identity',
      },
    }, state),
    true,
  );
});

test('waitForReadiness does not succeed on repeated unrelated /health responses', async () => {
  const result = await waitForReadiness({
    port: 2002,
    state: createState(),
    timeoutMs: 5,
    intervalMs: 1,
    fetchHealth: async () => ({ statusCode: 200, body: { status: 'ok' }, headers: {} }),
  });

  assert.equal(result.ok, false);
  assert.match(result.reason, /identity/i);
});

test('waitForReadiness succeeds only after matching identity is observed', async () => {
  const state = createState();
  let calls = 0;
  const result = await waitForReadiness({
    port: 2002,
    state,
    timeoutMs: 100,
    intervalMs: 1,
    fetchHealth: async () => {
      calls += 1;
      return calls === 1
        ? { statusCode: 200, body: { status: 'ok' }, headers: {} }
        : { statusCode: 200, body: { status: 'ok', pid: 41001, startAttemptId: 'attempt-identity' }, headers: {} };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(calls, 2);
});

// FR-BGSTAB-044 AC-3. The clock and the sleep are injected, so the 30 second timeout below is
// never waited for: the test fails by its own timeout if the wait ignores the injected clock.
test('FR-BGSTAB-044 AC-3: an app that exits before it is ready fails the wait within 5 seconds, not at the timeout', { timeout: 3000 }, async () => {
  let clock = 0;
  let appAlive = true;
  let exitedAt = null;

  const result = await waitForReadiness({
    port: 2002,
    state: createState(),
    timeoutMs: 30000,
    intervalMs: 500,
    fetchHealth: async () => {
      clock += 500;
      if (appAlive && clock >= 3000) {
        appAlive = false;
        exitedAt = clock;
      }
      throw new Error('connect ECONNREFUSED 127.0.0.1:2002');
    },
    isAppRunning: () => appAlive,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.appExited, true);
  assert.match(result.reason, /exited before it was ready/i);
  assert.notEqual(exitedAt, null);
  assert.ok(clock - exitedAt <= 5000, 'failure was decided ' + (clock - exitedAt) + 'ms after the exit');
  assert.ok(clock < 30000, 'the readiness timeout was not waited for');
});

test('FR-BGSTAB-044 AC-3: an app that is still running keeps the wait going until its identity answers', async () => {
  const state = createState();
  let calls = 0;
  let livenessChecks = 0;

  const result = await waitForReadiness({
    port: 2002,
    state,
    timeoutMs: 100,
    intervalMs: 1,
    fetchHealth: async () => {
      calls += 1;
      if (calls < 3) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:2002');
      }
      return { statusCode: 200, body: { status: 'ok', pid: 41001, startAttemptId: 'attempt-identity' }, headers: {} };
    },
    isAppRunning: () => {
      livenessChecks += 1;
      return true;
    },
  });

  assert.equal(result.ok, true);
  assert.equal(calls, 3);
  assert.equal(livenessChecks, 2, 'liveness is checked after each poll that found no ready app');
});
