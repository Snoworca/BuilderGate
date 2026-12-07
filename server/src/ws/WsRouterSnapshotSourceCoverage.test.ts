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
}

function atomicPayload(snapshotSeq: number, coversThroughSourceSeq?: string): AtomicPayload {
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
    ...(coversThroughSourceSeq === undefined ? {} : { coversThroughSourceSeq }),
  };
}

function createHarness(readAtomic: () => unknown) {
  const sent: Array<Record<string, unknown>> = [];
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
    getReplayQueueLimit: () => 64,
    getMaxSnapshotBytes: () => 2_097_152,
  } as unknown as SessionManager;
  const auth = {
    verifyToken: () => ({ valid: true, payload: { sub: 'test-user' } }),
  } as unknown as AuthService;
  const router = new WsRouter(auth, manager, { inputReliabilityMode: 'queue' });
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    send(payload: string, callback?: (error?: Error) => void) {
      sent.push(JSON.parse(payload) as Record<string, unknown>);
      callback?.();
    },
    ping() {},
    close() {},
    terminate() {},
    on() { return this; },
  } as unknown as WebSocket;
  (router as any).clients.set(ws, {
    clientId: 'client-1',
    isAlive: true,
    subscribedSessions: new Set<string>(),
    replayPendingSessions: new Map(),
    screenRepairPendingSessions: new Map(),
  });
  return {
    router,
    snapshots: () => sent.filter(message => message.type === 'screen-snapshot'),
    subscribe: () => (router as any).handleSubscribe(ws, [SESSION_ID]),
  };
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
