import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebSocket } from 'ws';
import type { AuthService } from '../services/AuthService.js';
import type { SessionManager } from '../services/SessionManager.js';
import { WsRouter } from './WsRouter.js';

/**
 * #385 HIGH-1. The screen-snapshot that starts a post-ACK convergence tells the browser
 * the last terminal-authority sourceSeq it holds, taken from the same atomic read as the
 * snapshot. Authority output is numbered by sourceSeq only, so without this the browser
 * cannot tell an output the snapshot holds from one it does not.
 */

const SESSION_ID = 'session-1';
const RETAINED_STREAM_EPOCH = '7';

interface AtomicPayload {
  authorityRevision: number;
  snapshotSeq: number;
  cols: number;
  rows: number;
  serializedData: string;
  truncated: boolean;
  generatedAt: number;
  health: 'healthy';
  parserComplete: boolean;
  pendingEscapeTailAnsi: string;
  coversThroughSourceSeq?: string;
  coversStreamEpoch?: string;
}

function atomicPayload(
  snapshotSeq: number,
  coversThroughSourceSeq?: string,
  coversStreamEpoch = RETAINED_STREAM_EPOCH,
): AtomicPayload {
  return {
    authorityRevision: snapshotSeq,
    snapshotSeq,
    cols: 80,
    rows: 24,
    serializedData: `snapshot-${snapshotSeq}`,
    truncated: false,
    generatedAt: Date.now(),
    health: 'healthy',
    parserComplete: true,
    pendingEscapeTailAnsi: '',
    ...(coversThroughSourceSeq === undefined ? {} : { coversThroughSourceSeq, coversStreamEpoch }),
  };
}

function createHarness(readAtomic: () => unknown) {
  const sent: Array<Record<string, unknown>> = [];
  const retained = { streamEpoch: RETAINED_STREAM_EPOCH, sourceSeq: '0' };
  const authority: { mode: string } = { mode: 'legacy' };
  const session = {
    id: SESSION_ID,
    name: 'Session 1',
    status: 'running',
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    sortOrder: 0,
  };
  const manager = {
    getSession: (id: string) => id === SESSION_ID ? session : null,
    getLastCwd: () => null,
    isSessionReady: () => true,
    getScreenSnapshot: (id: string) => id === SESSION_ID ? {
      seq: 3,
      cols: 80,
      rows: 24,
      data: 'degraded-snapshot',
      truncated: false,
      generatedAt: Date.now(),
      health: 'degraded',
    } : null,
    getAtomicRestoreSnapshot: readAtomic,
    getRetainedTerminalAuthorityOrdinal: (id: string) => id === SESSION_ID ? { ...retained } : undefined,
    getTerminalAuthorityState: (id: string) => id === SESSION_ID ? { ...authority } : undefined,
    getReplayQueueLimit: () => 64,
    getMaxSnapshotBytes: () => 2_097_152,
  } as unknown as SessionManager;
  const auth = {
    verifyToken: () => ({ valid: true, payload: { sub: 'test-user' } }),
  } as unknown as AuthService;
  const router = new WsRouter(auth, manager, { inputReliabilityMode: 'queue' });
  const sentBy = new Map<string, Array<Record<string, unknown>>>();
  const connect = (clientId: string): WebSocket => {
    const received: Array<Record<string, unknown>> = [];
    sentBy.set(clientId, received);
    const ws = {
      readyState: 1,
      bufferedAmount: 0,
      send(payload: string, callback?: (error?: Error) => void) {
        const message = JSON.parse(payload) as Record<string, unknown>;
        received.push(message);
        if (clientId === 'client-1') sent.push(message);
        callback?.();
      },
      ping() {},
      close() {},
      terminate() {},
      on() { return this; },
    } as unknown as WebSocket;
    (router as any).clients.set(ws, {
      clientId,
      isAlive: true,
      wsTransportMode: 'unified',
      subscribedSessions: new Set<string>(),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    return ws;
  };
  const ws = connect('client-1');
  const otherWs = connect('client-2');
  return {
    router,
    retained,
    authority,
    snapshots: () => sent.filter(message => message.type === 'screen-snapshot'),
    subscribe: () => (router as any).handleSubscribe(ws, [SESSION_ID]),
    subscribeOther: () => (router as any).handleSubscribe(otherWs, [SESSION_ID]),
    unsubscribe: () => (router as any).handleUnsubscribe(ws, [SESSION_ID]),
    /** Sends one terminal-authority output frame the way the adapter's per-view pump does. */
    sendAuthorityOutput(clientId: string, sourceSeq: string) {
      const settlements: Array<Error | undefined> = [];
      const result = harnessRouter(router).sendTerminalAuthorityFrameToConnection(
        clientId,
        {
          type: 'output',
          sessionId: SESSION_ID,
          data: `out-${sourceSeq}`,
          sourceSeq,
          streamEpoch: '3',
          responderLeaseId: 'responder-browser-3',
          connectionId: clientId,
          viewGeneration: 1,
        },
        'terminal',
        error => { settlements.push(error); },
      );
      return { sent: result.sent, settlements };
    },
    outputsTo: (clientId: string) => (sentBy.get(clientId) ?? [])
      .filter(message => message.type === 'output')
      .map(message => message.sourceSeq),
    coveredEvents: () => ((router as any).recentReplayEvents as Array<{ kind: string }>)
      .filter(event => event.kind === 'authority_output_covered_by_snapshot'),
  };
}

function harnessRouter(router: WsRouter): Pick<WsRouter, 'sendTerminalAuthorityFrameToConnection'> {
  return router;
}

test('FR-BGSTAB-022 the subscribe snapshot carries the sourceSeq the atomic snapshot covers', () => {
  const harness = createHarness(() => ({ ok: true, payload: atomicPayload(7, '8123') }));
  try {
    harness.subscribe();
    const [snapshot] = harness.snapshots();
    assert.equal(snapshot?.seq, 7);
    assert.equal(snapshot?.coversThroughSourceSeq, '8123', 'the snapshot does not say which outputs it holds');
  } finally {
    harness.router.destroy();
  }
});

test('FR-BGSTAB-022 a refreshed replay snapshot carries the sourceSeq of the newer read', () => {
  let reads = 0;
  const harness = createHarness(() => {
    reads += 1;
    return { ok: true, payload: atomicPayload(6 + reads, String(8122 + reads)) };
  });
  try {
    harness.subscribe();
    harness.router.refreshReplaySnapshots(SESSION_ID);
    const snapshots = harness.snapshots();
    assert.equal(snapshots.length, 2, 'the replay was not refreshed');
    assert.deepEqual(
      snapshots.map(snapshot => snapshot.coversThroughSourceSeq),
      ['8123', '8124'],
      'a refreshed snapshot kept an old coverage or dropped it',
    );
  } finally {
    harness.router.destroy();
  }
});

test('FR-BGSTAB-022 a snapshot with no atomic source coverage sends no coversThroughSourceSeq', () => {
  // The browser then keeps every unnumbered output, as before. An empty or invented
  // value would make it skip outputs the snapshot may not hold.
  for (const [label, readAtomic] of [
    ['atomic read without the field', () => ({ ok: true, payload: atomicPayload(7) })],
    ['degraded fallback snapshot', () => ({ ok: false, reason: 'headless-degraded' })],
  ] as const) {
    const harness = createHarness(readAtomic);
    try {
      harness.subscribe();
      const [snapshot] = harness.snapshots();
      assert.equal(snapshot?.type, 'screen-snapshot', label);
      assert.equal('coversThroughSourceSeq' in snapshot!, false, label);
    } finally {
      harness.router.destroy();
    }
  }
});

// The browser skip above only runs inside its post-ACK convergence, which ends at
// session:ready, and session:ready does not wait for the frames queued behind the
// snapshot. The server is the one place that knows, per view, which snapshot it sent
// and which frames are still to go, so it filters them there.

test('FR-BGSTAB-022 an authority output the view\'s snapshot holds is not sent to that view, but is sent to a view without the snapshot', () => {
  const harness = createHarness(() => ({ ok: true, payload: atomicPayload(7, '10') }));
  try {
    harness.subscribe();
    for (const sourceSeq of ['9', '10']) {
      const toSnapshotView = harness.sendAuthorityOutput('client-1', sourceSeq);
      assert.equal(toSnapshotView.sent, true, `${sourceSeq}: a covered frame was reported as a failed send`);
      const toOtherView = harness.sendAuthorityOutput('client-2', sourceSeq);
      assert.equal(toOtherView.sent, true);
    }
    assert.deepEqual(harness.outputsTo('client-1'), [], 'outputs the snapshot holds were sent after it');
    assert.deepEqual(harness.outputsTo('client-2'), ['9', '10'], 'a view that never got the snapshot lost output');
    assert.equal(harness.coveredEvents().length, 2, 'a withheld frame left no trace');
  } finally {
    harness.router.destroy();
  }
});

test('FR-BGSTAB-022 the first authority output past the snapshot is sent, and coverage ends there', () => {
  const harness = createHarness(() => ({ ok: true, payload: atomicPayload(7, '10') }));
  try {
    harness.subscribe();
    harness.sendAuthorityOutput('client-1', '10');
    harness.sendAuthorityOutput('client-1', '11');
    // Not a real sequence: it only shows the filter let go of the coverage once a frame
    // past it went out, instead of holding it for the life of the connection.
    harness.sendAuthorityOutput('client-1', '10');
    assert.deepEqual(harness.outputsTo('client-1'), ['11', '10']);
  } finally {
    harness.router.destroy();
  }
});

test('FR-BGSTAB-022 a withheld frame settles at once, so the view\'s next frame is not held behind it', () => {
  // The adapter pump sends a view's next frame only after the previous settle callback.
  const harness = createHarness(() => ({ ok: true, payload: atomicPayload(7, '10') }));
  try {
    harness.subscribe();
    const covered = harness.sendAuthorityOutput('client-1', '10');
    assert.deepEqual(covered.settlements, [undefined], 'the withheld frame never settled, or settled as a failure');
    const next = harness.sendAuthorityOutput('client-1', '11');
    assert.deepEqual(next.settlements, [undefined]);
    assert.deepEqual(harness.outputsTo('client-1'), ['11']);
  } finally {
    harness.router.destroy();
  }
});

test('FR-BGSTAB-022 each new snapshot to a view replaces the coverage of the previous one', () => {
  const payloads = [atomicPayload(7, '10'), atomicPayload(8, '20'), atomicPayload(9)];
  const harness = createHarness(() => ({ ok: true, payload: payloads.shift() }));
  try {
    harness.subscribe();
    harness.router.refreshReplaySnapshots(SESSION_ID);
    harness.sendAuthorityOutput('client-1', '15');
    assert.deepEqual(harness.outputsTo('client-1'), [], 'the newer snapshot did not extend the coverage');

    // A snapshot that names no coverage holds nothing the filter may rely on, even when an
    // earlier snapshot to the same view did.
    harness.router.refreshReplaySnapshots(SESSION_ID);
    assert.equal(harness.snapshots().length, 3, 'the replay was not refreshed twice');
    harness.sendAuthorityOutput('client-1', '8');
    assert.deepEqual(harness.outputsTo('client-1'), ['8'], 'an older coverage outlived the snapshot that replaced it');
  } finally {
    harness.router.destroy();
  }
});

test('FR-BGSTAB-022 an output from another retained stream epoch is sent without comparing its sourceSeq', () => {
  // A stream reset (u64 rollover, debug-isolation restore) starts sourceSeq again, so a
  // small number after it is new output, not output the snapshot holds.
  const harness = createHarness(() => ({ ok: true, payload: atomicPayload(7, '10') }));
  try {
    harness.subscribe();
    harness.retained.streamEpoch = '8';
    harness.sendAuthorityOutput('client-1', '5');
    assert.deepEqual(harness.outputsTo('client-1'), ['5'], 'output of a new stream was dropped as covered');
  } finally {
    harness.router.destroy();
  }
});

test('FR-BGSTAB-022 unsubscribing ends the coverage, so a resubscribe that has no snapshot yet withholds nothing', () => {
  // The old snapshot may still have been queued, and unsubscribe discards queued recovery
  // snapshots, so the view's screen cannot be assumed to hold it.
  const reads: unknown[] = [
    { ok: true, payload: atomicPayload(7, '10') },
    { ok: false, reason: 'generation-failed' },
  ];
  const harness = createHarness(() => reads.shift() ?? { ok: false, reason: 'generation-failed' });
  try {
    harness.subscribe();
    harness.unsubscribe();
    harness.subscribe();
    assert.equal(harness.snapshots().length, 1, 'the resubscribe was expected to wait for a retry');
    harness.sendAuthorityOutput('client-1', '9');
    assert.deepEqual(harness.outputsTo('client-1'), ['9'], 'a coverage outlived the subscription it was recorded for');
  } finally {
    harness.router.destroy();
  }
});

// A browser whose checkpoint runtime is active does not apply an authoritative snapshot
// (TerminalContainer screen_snapshot_checkpoint_authority_ignored); its screen is built from
// the checkpoint and the output after it. Withholding output there loses it, so coverage
// applies only while the session is in a mode whose views apply the snapshot.

test('FR-BGSTAB-022 in server authority mode a snapshot records no coverage, so every output is sent', () => {
  const harness = createHarness(() => ({ ok: true, payload: atomicPayload(7, '10') }));
  try {
    harness.authority.mode = 'server';
    harness.subscribe();
    // Back to legacy before any frame goes out, so only the mode at recording decides.
    harness.authority.mode = 'legacy';
    harness.sendAuthorityOutput('client-1', '9');
    harness.sendAuthorityOutput('client-1', '10');
    assert.deepEqual(harness.outputsTo('client-1'), ['9', '10'], 'output was withheld from a view that ignored the snapshot');
  } finally {
    harness.router.destroy();
  }
});

test('FR-BGSTAB-022 a coverage recorded in legacy mode stops applying once the session leaves it', () => {
  const harness = createHarness(() => ({ ok: true, payload: atomicPayload(7, '10') }));
  try {
    harness.subscribe();
    harness.sendAuthorityOutput('client-1', '8');
    assert.deepEqual(harness.outputsTo('client-1'), [], 'legacy mode no longer withholds a covered output');
    harness.authority.mode = 'server';
    harness.sendAuthorityOutput('client-1', '9');
    harness.authority.mode = 'legacy';
    harness.sendAuthorityOutput('client-1', '10');
    assert.deepEqual(harness.outputsTo('client-1'), ['9', '10'], 'a coverage outlived the mode it was recorded in');
  } finally {
    harness.router.destroy();
  }
});
