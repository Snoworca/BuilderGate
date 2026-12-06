import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WsRouter, type TerminalAuthorityContinuityRecord } from './WsRouter.js';
import type { AuthService } from '../services/AuthService.js';
import type { SessionManager } from '../services/SessionManager.js';
import {
  createTerminalResourcePolicyLeaseIssuer,
  type TerminalResourcePolicyLease,
  type TerminalResourcePolicyLeaseAuthority,
} from '../services/TerminalResourcePolicyCanary.js';
import {
  createWsTransportMessage,
  createFairTerminalDeliveryScheduler,
  getRecoverySnapshotQueueMaxBytes,
  getTransportMessagesInPriorityOrder,
  RECOVERY_SNAPSHOT_JSON_WORST_CASE_EXPANSION,
  type WsTransportMessage,
  type WsTransportQueueState,
} from './wsSendPolicy.js';
import { RuntimeConfigStore } from '../services/RuntimeConfigStore.js';
import { config } from '../utils/config.js';
import type { FairSchedulerRuntimePolicyProfile } from '../benchmarks/terminalFairnessCharacterization.js';
import { jsonWirePayloadText, type WirePayload } from './wirePayload.js';

const FAIR_ARTIFACT_WS_LIMITS = new RuntimeConfigStore(config).getEditableValues().resourceLimits.ws;

function createFakeWs(options: {
  bufferedAmount?: number;
  deferSendCallbacks?: boolean;
  onSend?: (message: Record<string, unknown>) => void;
} = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const successful: Array<Record<string, unknown>> = [];
  const pendingCallbacks: Array<() => void> = [];
  let nextCallbackError: Error | undefined;
  let persistentCallbackError: Error | undefined;
  let lastFlushedCallback: (() => void) | undefined;
  let bufferedAmount = options.bufferedAmount ?? 0;
  let closeCode: number | undefined;
  let closeReason: string | undefined;
  const ws = {
    readyState: 1,
    get bufferedAmount() {
      return bufferedAmount;
    },
    send(payload: string, callback?: (error?: Error) => void) {
      const message = JSON.parse(payload) as Record<string, unknown>;
      sent.push(message);
      options.onSend?.(message);
      if (options.deferSendCallbacks && callback) {
        pendingCallbacks.push(() => {
          const error = nextCallbackError ?? persistentCallbackError;
          nextCallbackError = undefined;
          if (!error) successful.push(message);
          callback(error);
        });
        return;
      }
      successful.push(message);
      callback?.();
    },
    ping() {},
    close(code?: number, reason?: string) {
      closeCode = code;
      closeReason = reason;
      (this as { readyState: number }).readyState = 3;
    },
    terminate() {
      (this as { readyState: number }).readyState = 3;
    },
    on() {
      return this;
    },
  } as unknown as import('ws').WebSocket;

  return {
    ws,
    sent,
    successful,
    setBufferedAmount(value: number) {
      bufferedAmount = value;
    },
    getCloseCode() {
      return closeCode;
    },
    getCloseReason() {
      return closeReason;
    },
    flushNextSendCallback() {
      lastFlushedCallback = pendingCallbacks.shift();
      lastFlushedCallback?.();
    },
    flushLastSendCallbackAgain() {
      lastFlushedCallback?.();
    },
    setNextCallbackError(error: Error) {
      nextCallbackError = error;
    },
    setPersistentCallbackError(error: Error | undefined) {
      persistentCallbackError = error;
    },
  };
}

function createRouter(terminalResourcePolicyAuthority?: {
  validate(value: unknown): boolean;
  getLeaseMetadata(value: unknown): Readonly<{ issuanceSequence: number; targetEpoch: number }> | undefined;
  revokeTarget(target: unknown): number;
}, wsSendMode: 'direct' | 'safe-send-observe' | 'safe-send-enforce' | 'schema-default' = 'safe-send-enforce', screenSnapshot: Record<string, unknown> | null = null, wsLimits = {
  serverBufferedHighWaterBytes: 1024,
  serverBufferedHardLimitBytes: 2048,
  perClientOutputQueueMaxBytes: 4096,
  perClientControlQueueMaxBytes: 1024,
  outputCoalesceWindowMs: 1,
}): WsRouter {
  const authServiceStub = {
    verifyToken: () => ({ valid: true, payload: { sub: 'test-user' } }),
  } as unknown as AuthService;
  const sessionManagerStub = {
    getSession: (id: string) => ({ id, status: 'running' }),
    getLastCwd: () => undefined,
    isSessionReady: () => true,
    getScreenSnapshot: () => screenSnapshot,
    getReplayQueueLimit: () => 64,
    getMaxSnapshotBytes: () => 2_097_152,
    registerRetainedTerminalClientView: () => ({ ok: true }),
    establishRetainedTerminalMutationLease: (
      sessionId: string,
      clientId: string,
      viewGeneration: number,
    ) => ({
      ok: true,
      sessionId,
      clientId,
      viewGeneration,
      authorityEpoch: 'test-retained-authority-epoch',
      leaseGeneration: 'test-retained-mutation-lease',
    }),
    unregisterRetainedTerminalClientView: () => undefined,
    writeInput: () => true,
    writeInputDetailed: () => ({ ok: true }),
    resize: () => true,
  } as unknown as SessionManager;

  return new WsRouter(authServiceStub, sessionManagerStub, {
    inputReliabilityMode: 'queue',
    resourceLimits: {
      ws: wsLimits as never,
    },
    stabilityModes: wsSendMode === 'schema-default' ? undefined : {
      wsSendMode,
    },
    terminalResourcePolicyAuthority,
  } as ConstructorParameters<typeof WsRouter>[2] & {
    terminalResourcePolicyAuthority?: {
      validate(value: unknown): boolean;
      getLeaseMetadata(value: unknown): Readonly<{ issuanceSequence: number; targetEpoch: number }> | undefined;
      revokeTarget(target: unknown): number;
    };
  });
}

function createFairRouter(screenSnapshot: Record<string, unknown> | null = null): WsRouter {
  return createRouter(undefined, 'safe-send-enforce', screenSnapshot, FAIR_ARTIFACT_WS_LIMITS);
}

const CANARY_EVIDENCE = {
  requirementId: 'OBS-BGSTAB-005',
  status: 'implemented',
  manifestSha256: '2dfec602f8e22db0569e5ff67f75bceada37d1959af38ecdb52441ebca7b3b57',
} as const;

function createWsCanaryAuthority(decision = 2048): TerminalResourcePolicyLeaseAuthority {
  return createTerminalResourcePolicyLeaseIssuer({
    trustedEvidence: CANARY_EVIDENCE,
    contracts: [{
      contractId: `TEST-ONLY-WAVE3-STABLE-CONTRACT:${decision}`,
      policyId: 'test-only-wave3-reviewed',
      profileVersion: '1.0.0',
      schemaVersion: 'terminal-resource-policy/v1',
      stability: 'stable',
      requiredCapabilities: { 'server.ws.router': 7 },
      resources: { 'resourceLimits.ws.perClientOutputQueueMaxBytes': decision },
    }],
  });
}

function issueWsCanaryLease(
  authority: TerminalResourcePolicyLeaseAuthority,
  target: Extract<TerminalResourcePolicyLease['target'], { kind: 'ws' }>,
  decision = 2048,
): TerminalResourcePolicyLease {
  const issued = authority.issue({
    contractId: `TEST-ONLY-WAVE3-STABLE-CONTRACT:${decision}`,
    target,
    selectedTarget: target,
    resource: 'resourceLimits.ws.perClientOutputQueueMaxBytes',
    consumer: 'server.ws.router',
    capability: { version: 7, compilerSchemaVersion: 'terminal-resource-policy/v1' },
  });
  assert.equal(issued.mode, 'candidate');
  assert.ok(issued.lease);
  return issued.lease;
}

function subscribeForTest(
  router: WsRouter,
  ws: import('ws').WebSocket,
  clientId = 'client-1',
  sessionIds: readonly string[] = ['session-1'],
): void {
  (router as unknown as { clients: Map<typeof ws, unknown> }).clients.set(ws, {
    clientId,
    connectionId: clientId === 'client-a' ? 'connection-a' : clientId === 'client-b' ? 'connection-b' : `connection-${clientId}`,
    reconnectGeneration: 1,
    outputChannel: true,
    isAlive: true,
    subscribedSessions: new Set(sessionIds),
    replayPendingSessions: new Map(),
    screenRepairPendingSessions: new Map(),
  });
  const subscribers = (router as unknown as { sessionSubscribers: Map<string, Set<typeof ws>> })
    .sessionSubscribers;
  for (const sessionId of sessionIds) {
    subscribers.set(sessionId, new Set([ws]));
  }
}

test('PERF-BGSTAB-011 carries reserved source identity through fair delivery to two clients and a recreated lane', () => {
  const router = createRouter();
  const first = createFakeWs();
  const second = createFakeWs();
  const internals = router as unknown as {
    createFairDeliveryScheduler(ws: typeof first.ws, epoch: string): ReturnType<typeof createFairTerminalDeliveryScheduler>;
    fairDeliverySchedulers: Map<typeof first.ws, { connectionEpoch: string; scheduler: ReturnType<typeof createFairTerminalDeliveryScheduler> }>;
    sessionSubscribers: Map<string, Set<typeof first.ws>>;
  };
  assert.equal(typeof internals.createFairDeliveryScheduler, 'function');
  try {
    subscribeForTest(router, first.ws, 'source-first');
    subscribeForTest(router, second.ws, 'source-second');
    internals.sessionSubscribers.get('session-1')!.add(first.ws);
    // This fixture starts after capability admission; the existing capability
    // tests independently retain the published-evidence fail-closed gate.
    for (const [client, connectionEpoch] of [[first, 'source-epoch-a'], [second, 'source-epoch-b']] as const) {
      internals.fairDeliverySchedulers.set(client.ws, {
        connectionEpoch,
        scheduler: internals.createFairDeliveryScheduler(client.ws, connectionEpoch),
      });
    }
    router.routeSessionOutput('session-1', 'same-source', 1, { streamEpoch: '7', sourceSeq: '9007199254740993' });
    for (const client of [first, second]) {
      const output = client.sent.filter(row => row.type === 'output');
      assert.equal(output.length, 1);
      assert.equal(output[0].data, 'same-source');
      assert.equal(output[0].streamEpoch, '7');
      assert.equal(output[0].sourceSeq, '9007199254740993');
      assert.equal(output[0].deliverySeq, 1);
    }
    internals.fairDeliverySchedulers.get(first.ws)!.scheduler.terminateSession({ connectionEpoch: 'source-epoch-a', sessionId: 'session-1' });
    internals.fairDeliverySchedulers.set(first.ws, {
      connectionEpoch: 'source-epoch-new',
      scheduler: internals.createFairDeliveryScheduler(first.ws, 'source-epoch-new'),
    });
    router.routeSessionOutput('session-1', 'later-source', 2, { streamEpoch: '7', sourceSeq: '9007199254740995' });
    const recreated = first.sent.filter(row => row.type === 'output').at(-1)!;
    assert.equal(recreated.data, 'later-source');
    assert.equal(recreated.deliverySeq, 1);
    assert.equal(recreated.sourceSeq, '9007199254740995');
    assert.equal(recreated.streamEpoch, '7');
  } finally {
    router.destroy();
  }
});

function createAckRouteHarness(admit = true, screenSnapshot: Record<string, unknown> | null = null) {
  const router = createFairRouter(screenSnapshot);
  const socket = createFakeWs();
  const internals = router as unknown as {
    clients: Map<typeof socket.ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof socket.ws>>;
    splitSocketGroups: Map<typeof socket.ws, { control: typeof socket.ws; output: typeof socket.ws }>;
    fairDeliverySchedulers: Map<typeof socket.ws, { connectionEpoch: string; scheduler: ReturnType<typeof createFairTerminalDeliveryScheduler> }>;
    handleMessage(ws: typeof socket.ws, raw: string): void;
    runFairDeliveryMaintenance(ws: typeof socket.ws, now: number): void;
  };
  const meta = {
    clientId: 'p4a-client', connectionId: 'p4a-connection', channelRole: 'control',
    wsTransportMode: 'unified', isAlive: true, subscribedSessions: new Set(['p4a-session']),
    replayPendingSessions: new Map(), screenRepairPendingSessions: new Map(),
  };
  try {
    internals.clients.set(socket.ws, meta);
    internals.sessionSubscribers.set('p4a-session', new Set([socket.ws]));
    if (admit) {
      internals.handleMessage(socket.ws, JSON.stringify({
        type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
      }));
      assert.deepEqual(socket.sent.at(-1), {
        type: 'terminal-delivery:capability', protocolVersion: 1, accepted: true, connectionEpoch: 'p4a-connection',
      }, 'P4a requires actual published-policy admission');
    }
    return { router, socket, internals, meta };
  } catch (error) {
    router.destroy();
    throw error;
  }
}

for (const reason of ['stale-output-pair', 'inactive-capability', 'stale-connection-epoch', 'ACK_OVER_ACK']) {
  for (const domain of ['legacy', 'explicit-legacy', 'source']) {
    test(`P4a PERF-BGSTAB-011 ${reason} preserves ${domain} rejection identity`, () => {
      const h = createAckRouteHarness(reason !== 'inactive-capability');
      try {
        if (reason === 'ACK_OVER_ACK') {
          h.router.routeSessionOutput('p4a-session', 'abc', 1, { streamEpoch: '7', sourceSeq: '100' });
        }
        const identity = domain === 'source'
          ? { kind: 'sourceSeq', streamEpoch: '7', sourceSeq: '101' }
          : { ...(domain === 'explicit-legacy' ? { kind: 'deliverySeq' } : {}), deliverySeq: 2 };
        const message = {
          type: 'terminal-delivery:ack', sessionId: 'p4a-session',
          connectionEpoch: reason === 'stale-connection-epoch' ? 'p4a-stale' : 'p4a-connection',
          ...identity,
        };
        let ingress = h.socket.ws;
        if (reason === 'stale-output-pair') {
          const output = createFakeWs();
          h.internals.clients.set(output.ws, { ...h.meta, channelRole: 'output' });
          h.internals.splitSocketGroups.set(output.ws, { control: h.socket.ws, output: output.ws });
          ingress = output.ws;
        }
        h.internals.handleMessage(ingress, JSON.stringify(message));
        assert.deepEqual(h.socket.sent.at(-1), {
          type: 'terminal-delivery:ack-rejected', sessionId: message.sessionId,
          connectionEpoch: message.connectionEpoch, ...identity, reason,
        });
        if (reason === 'ACK_OVER_ACK') {
          assert.equal(h.internals.fairDeliverySchedulers.get(h.socket.ws)!.scheduler.snapshot()
            .lanes['p4a-connection/p4a-session'].creditBytes, 0);
        }
      } finally {
        h.router.destroy();
      }
    });
  }
}

for (const malformed of [
  { reason: 'ACK_DOMAIN_CONFLICT', identity: { kind: 'sourceSeq', streamEpoch: '7', sourceSeq: '100', deliverySeq: 1 } },
  { reason: 'ACK_DOMAIN_MISSING', identity: {} },
  { reason: 'ACK_DOMAIN_INVALID', identity: { kind: 'sourceSeq', streamEpoch: '7', sourceSeq: '01' } },
]) {
  test(`P4a PERF-BGSTAB-011 malformed ${malformed.reason} warns without dispatch or credit`, t => {
    const h = createAckRouteHarness();
    try {
      h.router.routeSessionOutput('p4a-session', 'abc', 1, { streamEpoch: '7', sourceSeq: '100' });
      const scheduler = h.internals.fairDeliverySchedulers.get(h.socket.ws)!.scheduler;
      const before = scheduler.snapshot().lanes;
      const sentBefore = h.socket.sent.length;
      const dispatch = t.mock.method(scheduler, 'acknowledge');
      const warnings: string[] = [];
      t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
      h.internals.handleMessage(h.socket.ws, JSON.stringify({
        type: 'terminal-delivery:ack', sessionId: 'p4a-session', connectionEpoch: 'p4a-connection', ...malformed.identity,
      }));
      assert.deepEqual(warnings, [`[WS] terminal delivery ACK rejected: ${malformed.reason}`]);
      assert.equal(dispatch.mock.callCount(), 0, 'malformed input must never reach the scheduler');
      assert.deepEqual(scheduler.snapshot().lanes, before);
      assert.equal(h.socket.sent.length, sentBefore, 'do not fabricate a valid rejection identity for malformed input');
    } finally {
      h.router.destroy();
    }
  });
}

test('P4a PERF-BGSTAB-011 actual source ACK handler settles exact body bytes and duplicate zero', () => {
  const h = createAckRouteHarness();
  try {
    h.router.routeSessionOutput('p4a-session', 'abc', 1, { streamEpoch: '7', sourceSeq: '100' });
    h.router.routeSessionOutput('p4a-session', '한글', 2, { streamEpoch: '7', sourceSeq: '103' });
    const scheduler = h.internals.fairDeliverySchedulers.get(h.socket.ws)!.scheduler;
    const ack = (sourceSeq: string) => h.internals.handleMessage(h.socket.ws, JSON.stringify({
      type: 'terminal-delivery:ack', sessionId: 'p4a-session', connectionEpoch: 'p4a-connection',
      kind: 'sourceSeq', streamEpoch: '7', sourceSeq,
    }));
    assert.equal(scheduler.snapshot().lanes['p4a-connection/p4a-session'].socketQueuedBytes, 9);
    ack('100');
    assert.equal(scheduler.snapshot().lanes['p4a-connection/p4a-session'].creditBytes, 3);
    ack('103');
    assert.equal(scheduler.snapshot().lanes['p4a-connection/p4a-session'].creditBytes, 9);
    assert.equal(scheduler.snapshot().lanes['p4a-connection/p4a-session'].socketQueuedBytes, 0);
    ack('103');
    assert.deepEqual(h.socket.sent.at(-1), {
      type: 'terminal-delivery:ack-rejected', sessionId: 'p4a-session', connectionEpoch: 'p4a-connection',
      kind: 'sourceSeq', streamEpoch: '7', sourceSeq: '103', reason: 'ACK_DUPLICATE',
    });
    assert.equal(scheduler.snapshot().lanes['p4a-connection/p4a-session'].creditBytes, 9);
  } finally {
    h.router.destroy();
  }
});

for (const trigger of ['ack-timeout', 'queue-overflow'] as const) {
  for (const withPeer of [false, true]) {
    test(`FRR ${trigger} snapshot-ready preserves two normal outputs ${withPeer ? 'with an active peer' : 'on the last lane'}`, t => {
      const h = createAckRouteHarness(true, {
        seq: 41, cols: 120, rows: 40, data: 'authoritative prefix at screen 41',
        truncated: false, generatedAt: 1, health: 'healthy', parserComplete: true,
        authorityEpoch: 'authority-frr', authorityRevision: 41,
      });
      try {
        const sessionId = 'p4a-session';
        const peerId = 'frr-peer';
        const connectionEpoch = 'p4a-connection';
        const affectedKey = `${connectionEpoch}/${sessionId}`;
        const peerKey = `${connectionEpoch}/${peerId}`;
        const originalScheduler = h.internals.fairDeliverySchedulers.get(h.socket.ws)!.scheduler;
        const sessionPort = (h.router as unknown as { sessionManager: { writeInput(): boolean; resize(): boolean } }).sessionManager;
        const writes = t.mock.method(sessionPort, 'writeInput');
        const resizes = t.mock.method(sessionPort, 'resize');
        if (withPeer) {
          h.meta.subscribedSessions.add(peerId);
          h.internals.sessionSubscribers.set(peerId, new Set([h.socket.ws]));
          h.router.routeSessionOutput(peerId, 'peer-before', 40, { streamEpoch: '7', sourceSeq: '200' });
          const peerOutput = h.socket.sent.filter(row => row.type === 'output' && row.sessionId === peerId).at(-1)!;
          assert.ok(peerOutput);
          h.internals.handleMessage(h.socket.ws, JSON.stringify({
            type: 'terminal-delivery:ack', sessionId: peerId,
            connectionEpoch: peerOutput.connectionEpoch, deliverySeq: peerOutput.deliverySeq,
          }));
          assert.equal(originalScheduler.snapshot().lanes[peerKey].creditBytes, 11);
          assert.equal(originalScheduler.snapshot().lanes[peerKey].socketQueuedBytes, 0);
        }
        const peerBefore = withPeer ? originalScheduler.snapshot().lanes[peerKey] : null;
        h.router.routeSessionOutput(sessionId, 'before-recovery', 40, { streamEpoch: '7', sourceSeq: '100' });
        if (trigger === 'ack-timeout') {
          h.internals.runFairDeliveryMaintenance(h.socket.ws, Date.now() + originalScheduler.snapshot().policy.ackTimeoutMs.value + 1);
        } else {
          const oversized = 'x'.repeat(originalScheduler.snapshot().policy.queueMaxBytes.value + 1);
          h.router.routeSessionOutput(sessionId, oversized, 41, { streamEpoch: '7', sourceSeq: '101' });
        }
        assert.equal(originalScheduler.snapshot().fallback[affectedKey]?.reason, trigger,
          'the intended fair fallback, not transport or snapshot failure, must be observed');
        const restore = h.socket.sent.filter(row => row.type === 'screen-repair:restore-needed' && row.sessionId === sessionId).at(-1)!;
        const snapshot = h.socket.sent.filter(row => row.type === 'screen-snapshot' && row.sessionId === sessionId).at(-1)!;
        assert.ok(restore && snapshot);
        assert.equal(restore.reason, 'delivery-recovery');
        assert.equal(restore.outcome, 'fresh-snapshot-started');
        assert.equal(snapshot.seq, 41);
        assert.equal(snapshot.mode, 'authoritative');
        assert.equal(typeof snapshot.replayToken, 'string');
        assert.ok((snapshot.replayToken as string).length > 0);
        assert.equal(restore.replayToken, snapshot.replayToken);
        assert.equal(h.meta.replayPendingSessions.has(sessionId), true);
        h.internals.handleMessage(h.socket.ws, JSON.stringify({
          type: 'screen-snapshot:ready', sessionId, replayToken: snapshot.replayToken,
        }));
        assert.equal(h.meta.replayPendingSessions.has(sessionId), false);
        assert.ok(h.socket.sent.some(row => row.type === 'session:ready' && row.sessionId === sessionId
          && row.replayToken === snapshot.replayToken), 'the real recovery handler must reach ready before new output');

        const outputStart = h.socket.sent.length;
        h.router.routeSessionOutput(sessionId, 'FRR first after snapshot', 42, { streamEpoch: '7', sourceSeq: '102' });
        h.router.routeSessionOutput(sessionId, 'FRR second after snapshot', 43, { streamEpoch: '7', sourceSeq: '103' });
        const postOutput = h.socket.sent.slice(outputStart).filter(row => row.type === 'output' && row.sessionId === sessionId);
        if (withPeer) {
          assert.equal(h.internals.fairDeliverySchedulers.get(h.socket.ws)!.scheduler, originalScheduler);
          assert.deepEqual(originalScheduler.snapshot().lanes[peerKey], peerBefore);
          assert.equal(h.socket.sent.some(row => row.sessionId === peerId
            && ['screen-snapshot', 'screen-repair:restore-needed', 'screen-repair:reconnect-required'].includes(String(row.type))), false);
          h.router.routeSessionOutput(peerId, 'peer-after', 44, { streamEpoch: '7', sourceSeq: '201' });
          const peerOutput = h.socket.sent.filter(row => row.type === 'output' && row.sessionId === peerId).at(-1)!;
          assert.equal(peerOutput.data, 'peer-after');
          h.internals.handleMessage(h.socket.ws, JSON.stringify({
            type: 'terminal-delivery:ack', sessionId: peerId,
            connectionEpoch: peerOutput.connectionEpoch, deliverySeq: peerOutput.deliverySeq,
          }));
          assert.equal(originalScheduler.snapshot().lanes[peerKey].creditBytes, 21);
          assert.equal(originalScheduler.snapshot().lanes[peerKey].socketQueuedBytes, 0);
        }
        assert.equal(writes.mock.callCount(), 0);
        assert.equal(resizes.mock.callCount(), 0);
        assert.equal(h.socket.sent.some(row => row.type === 'status'), false);
        const active = h.internals.fairDeliverySchedulers.get(h.socket.ws);
        console.log(JSON.stringify({
          reproduction: 'FRR', trigger, withPeer, recoveryReady: true,
          schedulerPresent: active !== undefined, activeLane: active?.scheduler.snapshot().lanes[affectedKey] ?? null,
          postOutput: postOutput.map(row => ({ data: row.data, screenSeq: row.screenSeq, chunkId: row.chunkId,
            connectionEpoch: row.connectionEpoch, deliverySeq: row.deliverySeq, streamEpoch: row.streamEpoch, sourceSeq: row.sourceSeq })),
          peerCredit: withPeer ? originalScheduler.snapshot().lanes[peerKey].creditBytes : null,
        }));
        assert.deepEqual(postOutput.map(row => row.data), ['FRR first after snapshot', 'FRR second after snapshot'],
          'successful recovery must preserve the next two normal outputs, including when another fair lane remains active');
        assert.deepEqual(postOutput.map(row => row.screenSeq), [42, 43], 'compare numeric screen coverage only with snapshot.seq=41');
        assert.equal(new Set(postOutput.map(row => row.chunkId)).size, 2);
        for (const [index, row] of postOutput.entries()) {
          if (row.sourceSeq !== undefined || row.streamEpoch !== undefined) {
            assert.equal(row.sourceSeq, ['102', '103'][index]);
            assert.equal(row.streamEpoch, '7');
          }
        }
        // JSON compatibility fallback may intentionally omit fair identity.
        // This reproduction does not establish binary frame membership.
      } finally {
        h.router.destroy();
      }
    });
  }
}

function createTimedOutFairPeerFixture(withPeer = true) {
  const h = createAckRouteHarness(true, {
    seq: 41, cols: 120, rows: 40, data: 'FRR lifecycle checkpoint', truncated: false,
    generatedAt: 1, health: 'healthy', parserComplete: true, authorityEpoch: 'frr-lifecycle', authorityRevision: 41,
  });
  try {
    const peerId = 'frr-lifecycle-peer';
    const scheduler = h.internals.fairDeliverySchedulers.get(h.socket.ws)!.scheduler;
    if (withPeer) {
      h.meta.subscribedSessions.add(peerId);
      h.internals.sessionSubscribers.set(peerId, new Set([h.socket.ws]));
      h.router.routeSessionOutput(peerId, 'peer-before', 40, { streamEpoch: '7', sourceSeq: '200' });
      const peer = h.socket.sent.filter(row => row.type === 'output' && row.sessionId === peerId).at(-1)!;
      h.internals.handleMessage(h.socket.ws, JSON.stringify({
        type: 'terminal-delivery:ack', sessionId: peerId, connectionEpoch: peer.connectionEpoch, deliverySeq: peer.deliverySeq,
      }));
      assert.equal(scheduler.snapshot().lanes[`p4a-connection/${peerId}`].creditBytes, 11);
    }
    h.router.routeSessionOutput('p4a-session', 'old', 40, { streamEpoch: '7', sourceSeq: '100' });
    h.internals.runFairDeliveryMaintenance(h.socket.ws, Date.now() + scheduler.snapshot().policy.ackTimeoutMs.value + 1);
    assert.equal(scheduler.snapshot().fallback['p4a-connection/p4a-session']?.reason, 'ack-timeout');
    const snapshot = h.socket.sent.filter(row => row.type === 'screen-snapshot' && row.sessionId === 'p4a-session').at(-1)!;
    assert.ok(snapshot && typeof snapshot.replayToken === 'string');
    return { ...h, scheduler, peerId, replayToken: snapshot.replayToken };
  } catch (error) {
    h.router.destroy();
    throw error;
  }
}

test('FRR repeated actual maintenance fallback produces only one recovery transaction', () => {
  const h = createTimedOutFairPeerFixture();
  try {
    h.internals.runFairDeliveryMaintenance(h.socket.ws, Date.now() + 20_000);
    h.internals.handleMessage(h.socket.ws, JSON.stringify({ type: 'screen-snapshot:ready', sessionId: 'p4a-session', replayToken: h.replayToken }));
    h.internals.runFairDeliveryMaintenance(h.socket.ws, Date.now() + 30_000);
    for (const type of ['screen-repair:restore-needed', 'screen-snapshot', 'session:ready']) {
      assert.equal(h.socket.sent.filter(row => row.type === type && row.sessionId === 'p4a-session').length, 1, type);
    }
    assert.equal(h.scheduler.snapshot().cleanup.releases['p4a-connection/p4a-session'], 1);
  } finally { h.router.destroy(); }
});

test('FRR stale affected ACKs after recovery return zero credit and preserve the peer', t => {
  const h = createTimedOutFairPeerFixture();
  try {
    h.internals.handleMessage(h.socket.ws, JSON.stringify({ type: 'screen-snapshot:ready', sessionId: 'p4a-session', replayToken: h.replayToken }));
    const before = h.scheduler.snapshot().lanes;
    const ack = t.mock.method(h.scheduler, 'acknowledge');
    for (const identity of [{ deliverySeq: 1 }, { kind: 'sourceSeq', streamEpoch: '7', sourceSeq: '100' }]) {
      h.internals.handleMessage(h.socket.ws, JSON.stringify({ type: 'terminal-delivery:ack', sessionId: 'p4a-session', connectionEpoch: 'p4a-connection', ...identity }));
      assert.deepEqual(ack.mock.calls.at(-1)?.result, { accepted: false, creditedBytes: 0, errorCode: 'ACK_STALE_EPOCH' });
      assert.deepEqual(h.socket.sent.at(-1), { type: 'terminal-delivery:ack-rejected', sessionId: 'p4a-session', connectionEpoch: 'p4a-connection', ...identity, reason: 'ACK_STALE_EPOCH' });
    }
    assert.equal(ack.mock.callCount(), 2);
    assert.deepEqual(h.scheduler.snapshot().lanes, before);
  } finally { h.router.destroy(); }
});

for (const lifecycle of ['unsubscribe', 'session-termination', 'disconnect'] as const) {
  test(`FRR post-fallback ${lifecycle} prevents new output through real router lifecycle entrypoints`, () => {
    const h = createTimedOutFairPeerFixture();
    try {
      h.internals.handleMessage(h.socket.ws, JSON.stringify({ type: 'screen-snapshot:ready', sessionId: 'p4a-session', replayToken: h.replayToken }));
      if (lifecycle === 'unsubscribe') {
        h.internals.handleMessage(h.socket.ws, JSON.stringify({ type: 'unsubscribe', sessionIds: ['p4a-session'] }));
      } else if (lifecycle === 'session-termination') {
        h.router.sendSessionEvent('p4a-session', 'session:exited', { exitCode: 0 });
        h.router.clearSessionState('p4a-session');
      } else {
        h.socket.ws.close();
        (h.router as unknown as { handleDisconnect(ws: typeof h.socket.ws): void }).handleDisconnect(h.socket.ws);
      }
      const before = h.socket.sent.length;
      h.router.routeSessionOutput('p4a-session', 'must-not-arrive', 42, { streamEpoch: '7', sourceSeq: '102' });
      assert.equal(h.socket.sent.length, before);
      assert.equal(h.router.getSubscribers('p4a-session')?.has(h.socket.ws) ?? false, false);
    } finally { h.router.destroy(); }
  });
}

for (const withPeer of [false, true]) {
  test(`FRR hidden-view request after actual timeout recovery preserves compatibility ${withPeer ? 'with a peer' : 'on the last lane'}`, t => {
    const h = createTimedOutFairPeerFixture(withPeer);
    try {
      h.internals.handleMessage(h.socket.ws, JSON.stringify({ type: 'screen-snapshot:ready', sessionId: 'p4a-session', replayToken: h.replayToken }));
      assert.equal(h.meta.replayPendingSessions.has('p4a-session'), false);
      assert.ok(h.socket.sent.some(row => row.type === 'session:ready' && row.replayToken === h.replayToken));
      const recoveryRecords: Array<{ sessionId: string; input: Record<string, unknown> }> = [];
      Object.assign((h.router as unknown as { sessionManager: Record<string, unknown> }).sessionManager, {
        recordTerminalAuthorityServerRecoveryApplied(sessionId: string, input: Record<string, unknown>) {
          recoveryRecords.push({ sessionId, input });
          return { ok: true };
        },
      });
      const issued: TerminalAuthorityContinuityRecord = {
        sessionId: 'p4a-session', connectionId: 'p4a-connection', viewGeneration: 7,
        visibilityGeneration: '5', lastDeliveredSeq: '41', streamEpoch: '11', checkpointEpoch: '9',
        snapshotSeq: '40', oldestRetainedSeq: '12', retentionPolicyId: 'retained-scrollback:10000', expiresAt: Date.now() + 60_000,
      };
      installIssuedContinuityFixture(h.router, issued);
      h.internals.handleMessage(h.socket.ws, JSON.stringify({
        type: 'terminal-checkpoint:negotiate', protocolVersion: 1,
        views: [{ sessionId: issued.sessionId, viewGeneration: issued.viewGeneration,
          queryReplyCapability: 'terminal.query-reply-input.v1', parserResponderCapability: 'terminal.parser-responder-disable.v1' }],
      }));
      const registered = (h.internals.clients.get(h.socket.ws)?.terminalAuthorityViewRegistrations as Map<string, Record<string, unknown>>).get(issued.sessionId);
      assert.equal(registered?.viewGeneration, 7, 'the actual negotiated view must exist');
      assert.equal(registered?.authorityStreamEpoch, '11');
      assert.equal(recoveryRecords.length, 1, 'late view registration must reuse the completed real snapshot recovery evidence');
      assert.equal(recoveryRecords[0].sessionId, issued.sessionId);
      assert.equal(recoveryRecords[0].input.replayToken, h.replayToken);
      assert.equal(recoveryRecords[0].input.snapshotSeq, 41);
      h.internals.handleMessage(h.socket.ws, JSON.stringify({
        type: 'terminal-delivery:visibility', sessionId: issued.sessionId,
        visibilityGeneration: issued.visibilityGeneration, isVisible: false, deliveryInterestRefCount: 1,
      }));
      if (withPeer) {
        const visibility = (h.router as unknown as {
          terminalDeliveryVisibilityBySocket: Map<typeof h.socket.ws, Map<string, { isVisible: boolean }>>;
        }).terminalDeliveryVisibilityBySocket.get(h.socket.ws)?.get(issued.sessionId);
        assert.equal(visibility?.isVisible, false, 'a valid hidden view must reach the existing dataGap branch');
      }
      const enqueue = t.mock.method(h.scheduler, 'enqueue');
      const peerBefore = withPeer ? h.scheduler.snapshot().lanes[`p4a-connection/${h.peerId}`] : null;
      const start = h.socket.sent.length;
      h.router.routeSessionOutput(issued.sessionId, 'hidden-after-one', 42, { streamEpoch: '11', sourceSeq: '102' });
      h.router.routeSessionOutput(issued.sessionId, 'hidden-after-two', 43, { streamEpoch: '11', sourceSeq: '103' });
      const gapAttempts = enqueue.mock.calls.filter(call => call.arguments[0].sessionId === issued.sessionId && call.arguments[0].kind === 'dataGap');
      const affected = h.socket.sent.slice(start).filter(row => row.sessionId === issued.sessionId);
      if (withPeer) {
        assert.deepEqual(h.scheduler.snapshot().lanes[`p4a-connection/${h.peerId}`], peerBefore);
        h.router.routeSessionOutput(h.peerId, 'peer-after', 44, { streamEpoch: '7', sourceSeq: '201' });
        const peerOutput = h.socket.sent.filter(row => row.type === 'output' && row.sessionId === h.peerId).at(-1)!;
        assert.equal(peerOutput.data, 'peer-after');
        h.internals.handleMessage(h.socket.ws, JSON.stringify({
          type: 'terminal-delivery:ack', sessionId: h.peerId, connectionEpoch: peerOutput.connectionEpoch, deliverySeq: peerOutput.deliverySeq,
        }));
        assert.equal(h.scheduler.snapshot().lanes[`p4a-connection/${h.peerId}`].creditBytes, 21);
      }
      console.log(JSON.stringify({ reproduction: 'FRR-hidden', withPeer, gapEnqueueAttempts: gapAttempts.length,
        affectedTypes: affected.map(row => row.type), output: affected.filter(row => row.type === 'output').map(row => row.data) }));
      assert.equal(gapAttempts.length, 0, 'a released fallback lane must not receive hidden dataGap enqueue attempts');
      assert.deepEqual(affected.map(row => row.type), ['output', 'output']);
      assert.deepEqual(affected.map(row => row.data), ['hidden-after-one', 'hidden-after-two']);
      assert.deepEqual(affected.map(row => row.screenSeq), [42, 43]);
    } finally { h.router.destroy(); }
  });
}

test('PERF-BGSTAB-010 runtime candidate delivery uses a server ledger and control-only cumulative ACK', () => {
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof ws, {
      scheduler: {
        snapshot(): {
          lanes: Record<string, { creditBytes: number }>;
          policy: {
            strategy: { source: string };
            socketSoftGateBytes: { source: string };
            creditWindowBytes: { source: string };
          };
        };
      };
    }>;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-fair',
      connectionId: 'epoch-fair',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-1']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-1', new Set([ws]));

    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    assert.deepEqual(sent.at(-1), {
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      accepted: true,
      connectionEpoch: 'epoch-fair',
    }, 'PERF-BGSTAB-010 candidate capability must be admitted only with a server epoch');

    router.routeSessionOutput('session-1', 'fair-output');
    const output = sent.at(-1);
    assert.deepEqual({
      type: output?.type,
      sessionId: output?.sessionId,
      data: output?.data,
      connectionEpoch: output?.connectionEpoch,
      deliverySeq: output?.deliverySeq,
    }, {
      type: 'output',
      sessionId: 'session-1',
      data: 'fair-output',
      connectionEpoch: 'epoch-fair',
      deliverySeq: 1,
    }, 'PERF-BGSTAB-010 output must carry the server-owned delivery identity');

    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:ack',
      sessionId: 'session-1',
      connectionEpoch: 'epoch-fair',
      deliverySeq: 1,
    }));
    const fairSnapshot = client.fairDeliverySchedulers.get(ws)?.scheduler.snapshot();
    assert.deepEqual({
      strategy: fairSnapshot?.policy.strategy.source,
      socketSoftGateBytes: fairSnapshot?.policy.socketSoftGateBytes.source,
      creditWindowBytes: fairSnapshot?.policy.creditWindowBytes.source,
    }, {
      strategy: 'fair-scheduler-decision.json#candidate',
      socketSoftGateBytes: 'resourceLimits.ws.serverBufferedHighWaterBytes',
      creditWindowBytes: 'resourceLimits.ws.perClientOutputQueueMaxBytes',
    }, 'PERF-BGSTAB-010 policy must be projected by TerminalResourcePolicy');
    const fairLane = fairSnapshot?.lanes['epoch-fair/session-1'];
    assert.equal((fairLane?.creditBytes ?? 0) > 0,
      true,
      'PERF-BGSTAB-010 only control ACK should return server-owned encoded-byte credit');
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 AC-6 unknown-lane ACK keeps an active fair ledger credit unchanged', () => {
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof ws, {
      connectionEpoch: string;
      scheduler: { snapshot(): { lanes: Record<string, { creditBytes: number }> } };
    }>;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-ac6-active-ledger',
      connectionId: 'epoch-ac6-active-ledger',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-ac6-active-ledger']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-ac6-active-ledger', new Set([ws]));
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-ac6-active-ledger', 'known-lane-output');
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:ack',
      sessionId: 'session-ac6-active-ledger',
      connectionEpoch: 'epoch-ac6-active-ledger',
      deliverySeq: 1,
    }));

    const active = client.fairDeliverySchedulers.get(ws);
    assert.ok(active);
    const creditBefore = active.scheduler.snapshot().lanes['epoch-ac6-active-ledger/session-ac6-active-ledger']?.creditBytes;
    assert.ok(creditBefore && creditBefore > 0, 'the valid ACK must establish non-zero credit before rejection');

    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:ack',
      sessionId: 'session-ac6-browser-probe',
      connectionEpoch: active.connectionEpoch,
      deliverySeq: 1,
    }));

    assert.deepEqual(sent.at(-1), {
      type: 'terminal-delivery:ack-rejected',
      sessionId: 'session-ac6-browser-probe',
      connectionEpoch: active.connectionEpoch,
      deliverySeq: 1,
      reason: 'ACK_UNKNOWN_LANE',
    });
    assert.equal(
      active.scheduler.snapshot().lanes['epoch-ac6-active-ledger/session-ac6-active-ledger']?.creditBytes,
      creditBefore,
      'an unknown-lane ACK must not credit an active fair-delivery ledger',
    );
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 refuses fair delivery when the browser cannot recover hidden dropped output', () => {
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    handleMessage(socket: typeof ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof ws, unknown>;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-hidden-fence',
      connectionId: 'epoch-hidden-fence',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });

    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      supportsHiddenDataGapRecovery: false,
    }));

    assert.deepEqual(sent.at(-1), {
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      accepted: false,
      connectionEpoch: 'epoch-hidden-fence',
      reason: 'hidden-continuity-unsupported',
    });
    assert.equal(client.fairDeliverySchedulers.has(ws), false,
      'a hidden snapshot-restore browser must retain legacy reliable delivery until REL-BGSTAB-012 owns its dataGap recovery');
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 candidate transport callback failure releases its failed delivery ledger', () => {
  const router = createFairRouter();
  const socket = createFakeWs({ deferSendCallbacks: true });
  const client = router as unknown as {
    clients: Map<typeof socket.ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof socket.ws>>;
    handleMessage(ws: typeof socket.ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof socket.ws, {
      scheduler: { snapshot(): { lanes: Record<string, { sentDeliverySeqs: number[] }> } };
    }>;
  };
  try {
    client.clients.set(socket.ws, {
      clientId: 'client-fair-send-error',
      connectionId: 'epoch-fair-send-error',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-send-error']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-send-error', new Set([socket.ws]));
    client.handleMessage(socket.ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    socket.flushNextSendCallback();

    router.routeSessionOutput('session-send-error', 'failed-browser-wire');
    socket.setNextCallbackError(new Error('browser wire rejected'));
    socket.flushNextSendCallback();

    assert.equal(client.fairDeliverySchedulers.has(socket.ws), false,
      'the callback error must release the failed delivery ledger before authoritative recovery');
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 invalid or inactive delivery ACKs emit an observable protocol rejection', () => {
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    handleMessage(socket: typeof ws, raw: string): void;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-fair-rejected-ack',
      connectionId: 'epoch-fair-rejected-ack',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-rejected-ack']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });

    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:ack',
      sessionId: 'session-rejected-ack',
      connectionEpoch: 'epoch-fair-rejected-ack',
      deliverySeq: 1,
    }));

    assert.deepEqual(sent.at(-1), {
      type: 'terminal-delivery:ack-rejected',
      sessionId: 'session-rejected-ack',
      connectionEpoch: 'epoch-fair-rejected-ack',
      deliverySeq: 1,
      reason: 'inactive-capability',
    });
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 runtime maintenance replaces an expired delivery with an authoritative screen-repair snapshot', () => {
  const router = createFairRouter({
    seq: 41,
    cols: 120,
    rows: 40,
    data: 'authoritative terminal state',
    truncated: false,
    generatedAt: 1,
    health: 'healthy',
    authorityEpoch: 'authority-41',
    authorityRevision: 41,
  });
  const { ws, sent } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    runFairDeliveryMaintenance(control: typeof ws, now: number): void;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-fair-timeout',
      connectionId: 'epoch-fair-timeout',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-timeout']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-timeout', new Set([ws]));
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-timeout', 'unacknowledged-output');

    client.runFairDeliveryMaintenance(ws, Date.now() + 5_001);

    const recovery = sent.filter(message => message.sessionId === 'session-timeout');
    assert.deepEqual(recovery.map(message => message.type), [
      'output',
      'screen-repair:restore-needed',
      'screen-snapshot',
    ]);
    assert.equal(recovery.some(message => message.data === 'fair-delivery-gap'
      || message.data === 'fair-delivery-checkpoint'), false,
    'fallback must never render synthetic recovery markers as terminal output');
    assert.equal(recovery.at(-1)?.data, 'authoritative terminal state');
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 capability withdrawal releases every fair ledger and its maintenance timer', () => {
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof ws, {
      scheduler: { snapshot(): { lanes: Record<string, unknown>; cleanup: { heldBytes: number } } };
      maintenanceTimer: NodeJS.Timeout;
    }>;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-fair-withdraw',
      connectionId: 'epoch-fair-withdraw',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-fair-withdraw']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-fair-withdraw', new Set([ws]));
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-fair-withdraw', 'held-before-withdraw');

    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      enabled: false,
    }));

    assert.equal(client.fairDeliverySchedulers.has(ws), false);
    assert.deepEqual(sent.at(-1), {
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      accepted: false,
      connectionEpoch: 'epoch-fair-withdraw',
      reason: 'client-withdrew',
    });
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 hidden-continuity capability downgrade releases the active fair ledger', () => {
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof ws, {
      scheduler: { snapshot(): { lanes: Record<string, unknown>; cleanup: { heldBytes: number } } };
      maintenanceTimer: NodeJS.Timeout;
    }>;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-fair-hidden-downgrade',
      connectionId: 'epoch-fair-hidden-downgrade',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-fair-hidden-downgrade']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-fair-hidden-downgrade', new Set([ws]));
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-fair-hidden-downgrade', 'queued-before-hidden-downgrade');
    const fairOutput = sent.find(message => message.data === 'queued-before-hidden-downgrade');
    assert.equal(client.fairDeliverySchedulers.has(ws), true);
    assert.equal(typeof fairOutput?.deliverySeq, 'number');

    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: false,
    }));

    assert.equal(client.fairDeliverySchedulers.has(ws), false,
      'a rejected replacement capability must clear the active lane, ledger, and maintenance timer');
    assert.deepEqual(sent.at(-1), {
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      accepted: false,
      connectionEpoch: 'epoch-fair-hidden-downgrade',
      reason: 'hidden-continuity-unsupported',
    });
    router.routeSessionOutput('session-fair-hidden-downgrade', 'legacy-after-hidden-downgrade');
    const legacyOutput = sent.at(-1);
    assert.equal(legacyOutput?.data, 'legacy-after-hidden-downgrade');
    assert.equal(legacyOutput?.deliverySeq, undefined,
      'late output after the downgrade must follow legacy delivery rather than the released fair epoch');
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 artifact rejection on capability re-admission releases the active fair ledger', () => {
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof ws, {
      scheduler: { snapshot(): { lanes: Record<string, unknown>; cleanup: { heldBytes: number } } };
      maintenanceTimer: NodeJS.Timeout;
    }>;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-fair-artifact-rejection',
      connectionId: 'epoch-fair-artifact-rejection',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-fair-artifact-rejection']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-fair-artifact-rejection', new Set([ws]));
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-fair-artifact-rejection', 'queued-before-artifact-rejection');
    assert.equal(client.fairDeliverySchedulers.has(ws), true);

    router.updateRuntimeConfig({ resourceLimits: { ws: { perClientOutputQueueMaxBytes: 8192 } } });
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));

    assert.equal(client.fairDeliverySchedulers.has(ws), false,
      'a rejected re-admission must clear the active lane, ledger, and maintenance timer');
    assert.deepEqual(sent.at(-1), {
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      accepted: false,
      connectionEpoch: 'epoch-fair-artifact-rejection',
      reason: 'decision-artifact-runtime-policy-hash-mismatch',
    });
    router.routeSessionOutput('session-fair-artifact-rejection', 'legacy-after-artifact-rejection');
    assert.equal(sent.at(-1)?.deliverySeq, undefined,
      'late output after artifact rejection must follow legacy delivery rather than the released fair epoch');
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 capability re-enable rotates the delivery epoch and rejects delayed old ACKs', () => {
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof ws, {
      connectionEpoch: string;
      scheduler: { snapshot(): { lanes: Record<string, { creditBytes: number }> } };
    }>;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-fair-rotate',
      connectionId: 'epoch-fair-rotate',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-fair-rotate']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-fair-rotate', new Set([ws]));
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-fair-rotate', 'old-epoch-output');
    const oldOutput = sent.find(message => message.data === 'old-epoch-output');
    assert.equal(oldOutput?.connectionEpoch, 'epoch-fair-rotate');

    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, enabled: false,
    }));
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    const active = client.fairDeliverySchedulers.get(ws);
    assert.ok(active);
    assert.notEqual(active.connectionEpoch, oldOutput?.connectionEpoch);

    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:ack',
      sessionId: 'session-fair-rotate',
      connectionEpoch: oldOutput?.connectionEpoch,
      deliverySeq: oldOutput?.deliverySeq,
    }));
    assert.deepEqual(sent.at(-1), {
      type: 'terminal-delivery:ack-rejected',
      sessionId: 'session-fair-rotate',
      connectionEpoch: oldOutput?.connectionEpoch,
      deliverySeq: oldOutput?.deliverySeq,
      reason: 'stale-connection-epoch',
    });
    assert.equal(Object.values(active.scheduler.snapshot().lanes)
      .every(lane => lane.creditBytes === 0), true);
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 delayed old-epoch transport callback cannot settle a re-enabled scheduler', () => {
  const router = createFairRouter();
  const socket = createFakeWs({ deferSendCallbacks: true });
  const client = router as unknown as {
    clients: Map<typeof socket.ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof socket.ws>>;
    handleMessage(ws: typeof socket.ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof socket.ws, {
      connectionEpoch: string;
      scheduler: { snapshot(): { lanes: Record<string, unknown> } };
    }>;
  };
  try {
    client.clients.set(socket.ws, {
      clientId: 'client-fair-callback-rotate',
      connectionId: 'epoch-fair-callback-rotate',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-fair-callback-rotate']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-fair-callback-rotate', new Set([socket.ws]));
    client.handleMessage(socket.ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    socket.flushNextSendCallback();
    router.routeSessionOutput('session-fair-callback-rotate', 'old-callback-output');

    client.handleMessage(socket.ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, enabled: false,
    }));
    client.handleMessage(socket.ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-fair-callback-rotate', 'new-epoch-output');
    const active = client.fairDeliverySchedulers.get(socket.ws);
    assert.ok(active);
    assert.notEqual(active.connectionEpoch, 'epoch-fair-callback-rotate');
    const lanesBeforeDelayedCallback = structuredClone(active.scheduler.snapshot().lanes);
    assert.equal(Object.keys(lanesBeforeDelayedCallback)
      .some(key => key.startsWith(`${active.connectionEpoch}/session-fair-callback-rotate`)), true);

    socket.setNextCallbackError(new Error('late old-epoch callback'));
    socket.flushNextSendCallback();

    assert.equal(client.fairDeliverySchedulers.get(socket.ws), active);
    assert.deepEqual(active.scheduler.snapshot().lanes, lanesBeforeDelayedCallback);
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 last terminated fair lane releases the maintenance timer without disturbing another session', () => {
  const router = createFairRouter();
  const { ws } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof ws, unknown>;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-fair-last-lane',
      connectionId: 'epoch-fair-last-lane',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-fair-last-lane']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-fair-last-lane', new Set([ws]));
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-fair-last-lane', 'held-before-exit');

    router.sendSessionEvent('session-fair-last-lane', 'session:exited', { exitCode: 0 });

    assert.equal(client.fairDeliverySchedulers.has(ws), false);
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 session termination releases the fair delivery ledger exactly once', () => {
  const router = createFairRouter();
  const { ws } = createFakeWs();
  const client = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    fairDeliverySchedulers: Map<typeof ws, {
      scheduler: { snapshot(): { lanes: Record<string, unknown>; cleanup: { releases: Record<string, number> } } };
    }>;
  };
  try {
    client.clients.set(ws, {
      clientId: 'client-fair-exit',
      connectionId: 'epoch-fair-exit',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-fair-exit']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-fair-exit', new Set([ws]));
    client.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-fair-exit', 'pending-before-exit');

    router.sendSessionEvent('session-fair-exit', 'session:exited', { exitCode: 0 });
    router.sendSessionEvent('session-fair-exit', 'session:exited', { exitCode: 0 });

    assert.equal(client.fairDeliverySchedulers.has(ws), false,
      'the final terminated lane must remove the scheduler and its maintenance timer exactly once');
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 session termination removes queued fair delivery wire frames before transport drain', () => {
  const router = createFairRouter();
  const socket = createFakeWs({ bufferedAmount: FAIR_ARTIFACT_WS_LIMITS.serverBufferedHighWaterBytes });
  const client = router as unknown as {
    clients: Map<typeof socket.ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof socket.ws>>;
    handleMessage(target: typeof socket.ws, raw: string): void;
    flushTransportQueue(target: typeof socket.ws): void;
  };
  try {
    client.clients.set(socket.ws, {
      clientId: 'client-fair-queued-exit',
      connectionId: 'epoch-fair-queued-exit',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-fair-queued-exit']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-fair-queued-exit', new Set([socket.ws]));
    client.handleMessage(socket.ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-fair-queued-exit', 'must-not-drain-after-exit');
    router.sendSessionEvent('session-fair-queued-exit', 'session:exited', { exitCode: 0 });

    socket.setBufferedAmount(0);
    client.flushTransportQueue(socket.ws);
    client.flushTransportQueue(socket.ws);
    client.flushTransportQueue(socket.ws);

    assert.equal(
      socket.sent.some(message => message.type === 'output' && message.data === 'must-not-drain-after-exit'),
      false,
    );
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 unsubscribe removes queued fair delivery and releases the final lane', () => {
  const router = createFairRouter();
  const socket = createFakeWs({ bufferedAmount: FAIR_ARTIFACT_WS_LIMITS.serverBufferedHighWaterBytes });
  const client = router as unknown as {
    clients: Map<typeof socket.ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof socket.ws>>;
    fairDeliverySchedulers: Map<typeof socket.ws, unknown>;
    transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
    handleMessage(target: typeof socket.ws, raw: string): void;
    flushTransportQueue(target: typeof socket.ws): void;
  };
  try {
    client.clients.set(socket.ws, {
      clientId: 'client-fair-queued-unsubscribe',
      connectionId: 'epoch-fair-queued-unsubscribe',
      channelRole: 'control',
      wsTransportMode: 'unified',
      isAlive: true,
      subscribedSessions: new Set(['session-fair-queued-unsubscribe']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    client.sessionSubscribers.set('session-fair-queued-unsubscribe', new Set([socket.ws]));
    client.handleMessage(socket.ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    router.routeSessionOutput('session-fair-queued-unsubscribe', 'must-not-drain-after-unsubscribe');
    assert.equal(socket.sent.some(message => (
      message.type === 'output' && message.data === 'must-not-drain-after-unsubscribe'
    )), false, 'precondition: the fair output must be queued behind backpressure');

    client.handleMessage(socket.ws, JSON.stringify({
      type: 'unsubscribe', sessionIds: ['session-fair-queued-unsubscribe'],
    }));
    const remainingQueuedPayloads = getTransportMessagesInPriorityOrder(
      client.transportQueues.get(socket.ws)!,
    ).map(message => jsonWirePayloadText(message.payload));
    assert.equal(
      remainingQueuedPayloads.some(payload => payload.includes('must-not-drain-after-unsubscribe')),
      false,
      `unsubscribe retained fair wire payload: ${JSON.stringify(remainingQueuedPayloads)}`,
    );

    socket.setBufferedAmount(0);
    client.flushTransportQueue(socket.ws);
    client.flushTransportQueue(socket.ws);
    client.flushTransportQueue(socket.ws);

    assert.equal(
      socket.sent.some(message => message.type === 'output' && message.data === 'must-not-drain-after-unsubscribe'),
      false,
    );
    assert.equal(client.fairDeliverySchedulers.has(socket.ws), false,
      'unsubscribe of the final fair lane must release the scheduler maintenance timer');
  } finally {
    router.destroy();
  }
});

test('safe-send drains independent control before queued output backlog', () => {
  const router = createRouter();
  const { ws, sent, setBufferedAmount } = createFakeWs({ bufferedAmount: 1500 });

  try {
    subscribeForTest(router, ws);
    router.routeSessionOutput('session-1', 'queued-output');
    router.sendTo(ws, { type: 'pong' });
    assert.equal(sent.length, 0);

    setBufferedAmount(0);
    (router as unknown as { flushTransportQueue: (socket: typeof ws) => void })
      .flushTransportQueue(ws);

    assert.equal(sent[0].type, 'pong');
    assert.equal(sent[1].type, 'output');
    assert.equal(sent[1].data, 'queued-output');
  } finally {
    router.destroy();
  }
});

test('safe-send queues output when projected buffered amount crosses high-water', () => {
  const router = createRouter();
  const { ws, sent } = createFakeWs({ bufferedAmount: 900 });

  try {
    subscribeForTest(router, ws);
    router.routeSessionOutput('session-1', 'x'.repeat(400));

    assert.equal(sent.length, 0);
    assert.equal(
      (router.getObservabilitySnapshot() as unknown as { transportQueuedClientCount: number })
        .transportQueuedClientCount,
      1,
    );
  } finally {
    router.destroy();
  }
});

test('safe-send closes when projected buffered amount crosses hard limit', () => {
  const router = createRouter();
  const { ws, sent, getCloseCode, getCloseReason } = createFakeWs({ bufferedAmount: 1900 });

  try {
    subscribeForTest(router, ws);
    router.routeSessionOutput('session-1', 'x'.repeat(400));

    assert.equal(sent.length, 0);
    assert.equal(getCloseCode(), 1013);
    assert.match(getCloseReason() ?? '', /hard-limit/i);
  } finally {
    router.destroy();
  }
});

test('safe-send preserves output queued while a previous output send is in flight', () => {
  const router = createRouter();
  const { ws, sent, setBufferedAmount, flushNextSendCallback } = createFakeWs({
    bufferedAmount: 1500,
    deferSendCallbacks: true,
  });

  try {
    subscribeForTest(router, ws);
    router.routeSessionOutput('session-1', 'first-output');
    assert.equal(sent.length, 0);

    setBufferedAmount(0);
    (router as unknown as { flushTransportQueue: (socket: typeof ws) => void })
      .flushTransportQueue(ws);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].data, 'first-output');

    router.routeSessionOutput('session-1', 'second-output');
    assert.equal(sent.length, 1);

    flushNextSendCallback();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].data, 'second-output');
    assert.equal(
      (router.getObservabilitySnapshot() as unknown as { transportOutputQueuedBytes: number })
        .transportOutputQueuedBytes,
      0,
    );
  } finally {
    router.destroy();
  }
});

const RECOVERY_BUDGET_WS_LIMITS = {
  serverBufferedHighWaterBytes: 8 * 1024 * 1024,
  serverBufferedHardLimitBytes: 32 * 1024 * 1024,
  perClientOutputQueueMaxBytes: 2 * 1024 * 1024,
  perClientControlQueueMaxBytes: 262_144,
  outputCoalesceWindowMs: 1,
};

function createRecoveryBudgetRouter(
  snapshotData: string,
  maxSnapshotBytes = 2_097_152,
  wsSendMode: 'safe-send-enforce' | 'schema-default' = 'safe-send-enforce',
): WsRouter {
  const router = createRouter(undefined, wsSendMode, {
    seq: 7,
    cols: 120,
    rows: 40,
    data: snapshotData,
    truncated: false,
    generatedAt: 1,
    health: 'healthy',
    authorityEpoch: 'authority-7',
    authorityRevision: 7,
  }, RECOVERY_BUDGET_WS_LIMITS);
  (router as unknown as { sessionManager: { getMaxSnapshotBytes(): number } })
    .sessionManager.getMaxSnapshotBytes = () => maxSnapshotBytes;
  return router;
}

function readTransportQueuedBytes(router: WsRouter): { recovery: number; control: number } {
  const snapshot = router.getObservabilitySnapshot() as unknown as {
    transportRecoveryQueuedBytes: number;
    transportControlQueuedBytes: number;
  };
  return { recovery: snapshot.transportRecoveryQueuedBytes, control: snapshot.transportControlQueuedBytes };
}

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-6 a 16-session subscribe behind an in-flight send queues every recovery snapshot and delivers them in subscription order', () => {
  // One session of budget (6 x 100 KiB) holds nine 64 KiB snapshots, so only a budget that grows
  // with every subscribed session lets fifteen wait.
  const router = createRecoveryBudgetRouter('x'.repeat(64 * 1024), 100 * 1024);
  const socket = createFakeWs({ deferSendCallbacks: true });
  const sessionIds = Array.from({ length: 16 }, (_, index) => `session-${index + 1}`);

  try {
    subscribeForTest(router, socket.ws, 'client-recovery', []);
    (router as unknown as { handleMessage(ws: typeof socket.ws, raw: string): void })
      .handleMessage(socket.ws, JSON.stringify({ type: 'subscribe', sessionIds }));

    assert.equal(socket.getCloseCode(), undefined,
      `a multi-session subscribe must not close the client: ${socket.getCloseReason()}`);
    assert.equal(socket.sent.length, 1, 'the first snapshot is in flight and the rest wait in the queue');
    const queuedRecoveryBytes = readTransportQueuedBytes(router).recovery;
    assert.ok(queuedRecoveryBytes > RECOVERY_BUDGET_WS_LIMITS.perClientControlQueueMaxBytes,
      'the waiting snapshots are larger than the control budget, so this run exercises the overflow case');

    for (let drained = 0; drained < sessionIds.length + 8; drained += 1) {
      socket.flushNextSendCallback();
    }

    const delivered = socket.successful
      .filter(message => message.type === 'screen-snapshot' || message.type === 'subscribed');
    assert.deepEqual(
      delivered.map(message => (message.type === 'subscribed' ? 'subscribed' : message.sessionId)),
      [...sessionIds, 'subscribed'],
    );
    assert.deepEqual(
      (delivered.at(-1)?.sessions as Array<{ sessionId: string }>).map(entry => entry.sessionId),
      sessionIds,
    );
    assert.equal(
      queuedRecoveryBytes,
      delivered.slice(1, -1).reduce((total, message) => total + Buffer.byteLength(JSON.stringify(message)), 0),
      'the recovery budget held exactly the fifteen snapshots that waited behind the first',
    );
    assert.equal(socket.getCloseCode(), undefined);
    assert.deepEqual(readTransportQueuedBytes(router), { recovery: 0, control: 0 });
  } finally {
    router.destroy();
  }
});

// @req MIG-BGSTAB-007
test('MIG-BGSTAB-007 AC-5 a router built without stabilityModes.wsSendMode queues a 16-session reconnect behind an in-flight send and does not close the client', () => {
  const router = createRecoveryBudgetRouter('x'.repeat(64 * 1024), 100 * 1024, 'schema-default');
  const socket = createFakeWs({ deferSendCallbacks: true });
  const sessionIds = Array.from({ length: 16 }, (_, index) => `session-${index + 1}`);

  try {
    subscribeForTest(router, socket.ws, 'client-recovery', []);
    (router as unknown as { handleMessage(ws: typeof socket.ws, raw: string): void })
      .handleMessage(socket.ws, JSON.stringify({ type: 'subscribe', sessionIds }));

    assert.equal(socket.getCloseCode(), undefined,
      `the default send mode must not close a reconnecting client: ${socket.getCloseReason()}`);
    assert.equal(socket.sent.length, 1,
      'the default send mode holds the rest behind the in-flight send; direct writes every frame at once');
    assert.ok(readTransportQueuedBytes(router).recovery > RECOVERY_BUDGET_WS_LIMITS.perClientControlQueueMaxBytes,
      'the waiting snapshots are larger than the control budget, so this run exercises the overflow case');

    for (let drained = 0; drained < sessionIds.length + 8; drained += 1) {
      socket.flushNextSendCallback();
    }

    assert.deepEqual(
      socket.successful
        .filter(message => message.type === 'screen-snapshot' || message.type === 'subscribed')
        .map(message => (message.type === 'subscribed' ? 'subscribed' : message.sessionId)),
      [...sessionIds, 'subscribed'],
    );
    assert.equal(socket.getCloseCode(), undefined);
    assert.deepEqual(readTransportQueuedBytes(router), { recovery: 0, control: 0 });
  } finally {
    router.destroy();
  }
});

for (const recoveryType of ['screen-snapshot', 'screen-repair'] as const) {
  // @req FR-BGSTAB-016
  test(`FR-BGSTAB-016 AC-7 a waiting ${recoveryType} is counted in the recovery budget and leaves the control budget whole`, () => {
    const router = createRecoveryBudgetRouter('');
    const socket = createFakeWs({ deferSendCallbacks: true });
    const recovery = { type: recoveryType, sessionId: 'session-1', data: 'r'.repeat(300 * 1024) };
    const recoveryBytes = createWsTransportMessage(recovery).byteLength;
    const control = { type: 'workspace:updated', data: 'c'.repeat(200 * 1024) };
    const controlBytes = createWsTransportMessage(control).byteLength;

    try {
      subscribeForTest(router, socket.ws);
      router.sendTo(socket.ws, { type: 'pong' });
      assert.equal(socket.sent.length, 1, 'one send is in flight');

      router.sendTo(socket.ws, recovery);
      assert.equal(socket.getCloseCode(), undefined,
        `a recovery snapshot above the control budget must wait, not close: ${socket.getCloseReason()}`);
      assert.deepEqual(readTransportQueuedBytes(router), { recovery: recoveryBytes, control: recoveryBytes },
        'transportControlQueuedBytes keeps counting every waiting non-output byte');

      router.sendTo(socket.ws, control);
      assert.equal(socket.getCloseCode(), undefined,
        `control below perClientControlQueueMaxBytes must still queue: ${socket.getCloseReason()}`);
      assert.deepEqual(readTransportQueuedBytes(router), {
        recovery: recoveryBytes,
        control: recoveryBytes + controlBytes,
      });

      router.sendTo(socket.ws, control);
      assert.equal(socket.getCloseCode(), 1013);
      assert.match(socket.getCloseReason() ?? '', /control-queue-overflow/);
    } finally {
      router.destroy();
    }
  });
}

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 control messages that are not recovery snapshots keep lossless-or-close at perClientControlQueueMaxBytes', () => {
  const router = createRecoveryBudgetRouter('');
  const socket = createFakeWs({ deferSendCallbacks: true });
  const control = { type: 'workspace:updated', data: 'c'.repeat(100 * 1024) };

  try {
    subscribeForTest(router, socket.ws);
    router.sendTo(socket.ws, { type: 'pong' });
    router.sendTo(socket.ws, control);
    router.sendTo(socket.ws, control);
    assert.equal(socket.getCloseCode(), undefined);

    router.sendTo(socket.ws, control);
    assert.equal(socket.getCloseCode(), 1013);
    assert.match(socket.getCloseReason() ?? '', /control-queue-overflow/);
  } finally {
    router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 the recovery budget is the subscribed session count times pty.maxSnapshotBytes times the JSON expansion', () => {
  const maxSnapshotBytes = 100 * 1024;
  // 90 KiB of ESC is within pty.maxSnapshotBytes and takes 540 KiB on the wire.
  const snapshot = (replayToken: string) => ({
    type: 'screen-snapshot',
    sessionId: 'session-1',
    replayToken,
    data: '\x1b'.repeat(90 * 1024),
  });

  const oneSession = createRecoveryBudgetRouter('', maxSnapshotBytes);
  const oneSocket = createFakeWs({ deferSendCallbacks: true });
  try {
    subscribeForTest(oneSession, oneSocket.ws, 'client-one', ['session-1']);
    oneSession.sendTo(oneSocket.ws, { type: 'pong' });
    oneSession.sendTo(oneSocket.ws, snapshot('replay-1'));
    assert.equal(oneSocket.getCloseCode(), undefined, 'one snapshot fits one session of budget');

    oneSession.sendTo(oneSocket.ws, snapshot('replay-2'));
    assert.equal(oneSocket.getCloseCode(), 1013);
    assert.match(oneSocket.getCloseReason() ?? '', /recovery-queue-overflow/);
  } finally {
    oneSession.destroy();
  }

  const twoSessions = createRecoveryBudgetRouter('', maxSnapshotBytes);
  const twoSocket = createFakeWs({ deferSendCallbacks: true });
  try {
    subscribeForTest(twoSessions, twoSocket.ws, 'client-two', ['session-1', 'session-2']);
    twoSessions.sendTo(twoSocket.ws, { type: 'pong' });
    twoSessions.sendTo(twoSocket.ws, snapshot('replay-1'));
    twoSessions.sendTo(twoSocket.ws, snapshot('replay-2'));
    assert.equal(twoSocket.getCloseCode(), undefined,
      `two sessions of budget hold both snapshots: ${twoSocket.getCloseReason()}`);

    twoSessions.sendTo(twoSocket.ws, snapshot('replay-3'));
    assert.equal(twoSocket.getCloseCode(), 1013);
    assert.match(twoSocket.getCloseReason() ?? '', /recovery-queue-overflow/);
  } finally {
    twoSessions.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 a snapshot queued for a socket that holds no subscribed session keeps one session of recovery budget', () => {
  const router = createRecoveryBudgetRouter('', 100 * 1024);
  const socket = createFakeWs({ deferSendCallbacks: true });
  const repair = (repairToken: string) => ({
    type: 'screen-repair',
    sessionId: 'session-1',
    repairToken,
    data: '\x1b'.repeat(90 * 1024),
  });

  try {
    subscribeForTest(router, socket.ws, 'client-left', []);
    router.sendTo(socket.ws, { type: 'pong' });
    router.sendTo(socket.ws, repair('repair-1'));
    assert.equal(socket.getCloseCode(), undefined,
      `a late snapshot below pty.maxSnapshotBytes must wait, not close: ${socket.getCloseReason()}`);

    router.sendTo(socket.ws, repair('repair-2'));
    assert.equal(socket.getCloseCode(), 1013);
    assert.match(socket.getCloseReason() ?? '', /recovery-queue-overflow/);
  } finally {
    router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 the JSON expansion constant is the worst case of the snapshot serialization', () => {
  // screen-snapshot and screen-repair have no binary frame, so JSON.stringify is the only encoder.
  let worstCase = 0;
  for (let codeUnit = 0; codeUnit <= 0xffff; codeUnit += 1) {
    const character = String.fromCharCode(codeUnit);
    const wireBytes = Buffer.byteLength(JSON.stringify(character), 'utf8') - 2;
    worstCase = Math.max(worstCase, wireBytes / Buffer.byteLength(character, 'utf8'));
  }
  assert.equal(RECOVERY_SNAPSHOT_JSON_WORST_CASE_EXPANSION, worstCase);

  // The production frame builder decides, not a stub: it frames OUTPUT only, so a snapshot
  // offered to a socket that negotiated binary still goes out as JSON.
  const router = createRouter();
  const production = router as unknown as {
    buildTerminalBinaryFrame(group: unknown, message: object, opcode: number): Uint8Array | undefined;
  };
  try {
    for (const type of ['screen-snapshot', 'screen-repair']) {
      let offered = 0;
      const queued = createWsTransportMessage(
        { type, sessionId: 'session-1', data: 'plain' },
        1,
        {},
        {
          binding: { codec: 'binary', codecEpoch: 1 },
          encodeBinary: (candidate, opcode) => {
            offered += 1;
            return production.buildTerminalBinaryFrame(undefined, candidate, opcode);
          },
        },
      );
      assert.equal(offered, 1, `${type} must reach the production frame builder`);
      assert.equal(queued.payload.codec, 'json', `${type} has no binary frame`);
    }
  } finally {
    router.destroy();
  }

  const controlQueueMaxBytes = 262_144;
  assert.equal(
    getRecoverySnapshotQueueMaxBytes({ subscribedSessionCount: 1, maxSnapshotBytes: 2_097_152, controlQueueMaxBytes }),
    12_582_912,
  );
  assert.equal(
    getRecoverySnapshotQueueMaxBytes({ subscribedSessionCount: 3, maxSnapshotBytes: 102_400, controlQueueMaxBytes }),
    1_843_200,
  );
  assert.equal(
    getRecoverySnapshotQueueMaxBytes({ subscribedSessionCount: 0, maxSnapshotBytes: 102_400, controlQueueMaxBytes }),
    614_400,
    'a socket with no subscribed session keeps one session of budget',
  );
  assert.equal(
    getRecoverySnapshotQueueMaxBytes({ subscribedSessionCount: 1, maxSnapshotBytes: 1024, controlQueueMaxBytes }),
    controlQueueMaxBytes,
    'the budget never falls below perClientControlQueueMaxBytes',
  );
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 one snapshot close to pty.maxSnapshotBytes that is mostly ESC waits behind an in-flight send', () => {
  const maxSnapshotBytes = 300 * 1024;
  const data = '\x1b'.repeat(maxSnapshotBytes - 1024);
  const router = createRecoveryBudgetRouter(data, maxSnapshotBytes);
  const socket = createFakeWs({ deferSendCallbacks: true });

  try {
    subscribeForTest(router, socket.ws, 'client-escape', []);
    router.sendTo(socket.ws, { type: 'pong' });
    (router as unknown as { handleMessage(ws: typeof socket.ws, raw: string): void })
      .handleMessage(socket.ws, JSON.stringify({ type: 'subscribe', sessionIds: ['session-1'] }));

    assert.equal(socket.getCloseCode(), undefined,
      `a snapshot within pty.maxSnapshotBytes must not close the client: ${socket.getCloseReason()}`);
    assert.ok(readTransportQueuedBytes(router).recovery > 5 * maxSnapshotBytes,
      'the waiting snapshot takes several times its raw size on the wire');

    for (let drained = 0; drained < 4; drained += 1) {
      socket.flushNextSendCallback();
    }
    const snapshot = socket.successful.find(message => message.type === 'screen-snapshot');
    assert.equal(snapshot?.data, data);
    assert.equal(socket.getCloseCode(), undefined);
  } finally {
    router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 a 60 KiB snapshot under pty.maxSnapshotBytes 65536 waits behind an in-flight send', () => {
  const router = createRecoveryBudgetRouter('\x1b[m'.repeat(20 * 1024), 65_536);
  const socket = createFakeWs({ deferSendCallbacks: true });

  try {
    subscribeForTest(router, socket.ws, 'client-small-cap', []);
    router.sendTo(socket.ws, { type: 'pong' });
    (router as unknown as { handleMessage(ws: typeof socket.ws, raw: string): void })
      .handleMessage(socket.ws, JSON.stringify({ type: 'subscribe', sessionIds: ['session-1'] }));

    assert.equal(socket.getCloseCode(), undefined,
      `the snapshot must wait, not close: ${socket.getCloseReason()}`);
    assert.ok(readTransportQueuedBytes(router).recovery > 65_536);
  } finally {
    router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 the recovery budget never falls below perClientControlQueueMaxBytes', () => {
  const maxSnapshotBytes = 1024;
  const router = createRecoveryBudgetRouter('', maxSnapshotBytes);
  const socket = createFakeWs({ deferSendCallbacks: true });
  const repair = (index: number) => ({
    type: 'screen-repair',
    sessionId: 'session-1',
    repairToken: `repair-${index}`,
    data: '\x1b'.repeat(maxSnapshotBytes),
  });
  const repairBytes = createWsTransportMessage(repair(10)).byteLength;
  const fitting = Math.floor(RECOVERY_BUDGET_WS_LIMITS.perClientControlQueueMaxBytes / repairBytes);

  try {
    assert.ok(repairBytes > maxSnapshotBytes * RECOVERY_SNAPSHOT_JSON_WORST_CASE_EXPANSION,
      'the envelope alone puts this snapshot over one session of the scaled budget');
    subscribeForTest(router, socket.ws);
    router.sendTo(socket.ws, { type: 'pong' });
    for (let index = 0; index < fitting; index += 1) {
      router.sendTo(socket.ws, repair(10 + index));
    }
    assert.equal(socket.getCloseCode(), undefined,
      `snapshots within perClientControlQueueMaxBytes must wait: ${socket.getCloseReason()}`);
    assert.equal(readTransportQueuedBytes(router).recovery, fitting * repairBytes);

    router.sendTo(socket.ws, repair(10 + fitting));
    assert.equal(socket.getCloseCode(), 1013);
    assert.match(socket.getCloseReason() ?? '', /recovery-queue-overflow/);
  } finally {
    router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 unsubscribing drops the waiting recovery snapshots of that session and frees their budget', () => {
  const maxSnapshotBytes = 100 * 1024;
  const data = '\x1b'.repeat(90 * 1024);
  const router = createRecoveryBudgetRouter(data, maxSnapshotBytes);
  const socket = createFakeWs({ deferSendCallbacks: true });
  const internals = router as unknown as { handleMessage(ws: typeof socket.ws, raw: string): void };
  const sessionIds = ['session-1', 'session-2', 'session-3', 'session-4'];

  try {
    subscribeForTest(router, socket.ws, 'client-unsubscribe', []);
    internals.handleMessage(socket.ws, JSON.stringify({ type: 'subscribe', sessionIds }));
    assert.equal(socket.sent.length, 1, 'the first snapshot is in flight and three wait');
    const queuedBeforeUnsubscribe = readTransportQueuedBytes(router).recovery;

    internals.handleMessage(socket.ws, JSON.stringify({
      type: 'unsubscribe',
      sessionIds: ['session-2', 'session-3'],
    }));
    const queuedAfterUnsubscribe = readTransportQueuedBytes(router).recovery;
    assert.ok(queuedAfterUnsubscribe < queuedBeforeUnsubscribe);

    // Two sessions stay subscribed. Their budget holds the waiting session-4 snapshot and this
    // repair, but not the two dropped snapshots as well.
    router.sendTo(socket.ws, { type: 'screen-repair', sessionId: 'session-4', repairToken: 'repair-4', data });
    assert.equal(socket.getCloseCode(), undefined,
      `the freed budget must hold the next snapshot: ${socket.getCloseReason()}`);

    for (let drained = 0; drained < 12; drained += 1) {
      socket.flushNextSendCallback();
    }
    const delivered = socket.successful.filter(message => (
      message.type === 'screen-snapshot'
      || message.type === 'screen-repair'
      || message.type === 'subscribed'
      || message.type === 'unsubscribed'
    ));
    assert.deepEqual(
      delivered.map(message => `${String(message.type)}:${String(message.sessionId ?? '')}`),
      [
        'screen-snapshot:session-1',
        'screen-snapshot:session-4',
        'subscribed:',
        'unsubscribed:session-2',
        'unsubscribed:session-3',
        'screen-repair:session-4',
      ],
    );
    assert.equal(queuedAfterUnsubscribe, Buffer.byteLength(JSON.stringify(delivered[1])),
      'only the session-4 snapshot kept waiting after the unsubscribe');
    assert.equal(socket.getCloseCode(), undefined);
    assert.deepEqual(readTransportQueuedBytes(router), { recovery: 0, control: 0 });
  } finally {
    router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 direct mode with no transport queue sends recovery snapshots straight out', () => {
  const router = createRouter(undefined, 'direct', null, RECOVERY_BUDGET_WS_LIMITS);
  const socket = createFakeWs({ deferSendCallbacks: true });
  const snapshot = (replayToken: string) => ({
    type: 'screen-snapshot',
    sessionId: 'session-1',
    replayToken,
    data: 'r'.repeat(300 * 1024),
  });

  try {
    subscribeForTest(router, socket.ws);
    router.sendTo(socket.ws, snapshot('replay-1'));
    router.sendTo(socket.ws, snapshot('replay-2'));
    router.sendTo(socket.ws, snapshot('replay-3'));

    assert.equal(socket.sent.length, 3, 'direct mode does not hold snapshots behind an in-flight send');
    assert.equal(socket.getCloseCode(), undefined);
    assert.deepEqual(readTransportQueuedBytes(router), { recovery: 0, control: 0 });
  } finally {
    router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-7 a snapshot sent in direct mode while a safe-send queue still drains uses the recovery budget', () => {
  const router = createRecoveryBudgetRouter('');
  const socket = createFakeWs({ deferSendCallbacks: true });
  const snapshot = { type: 'screen-snapshot', sessionId: 'session-1', replayToken: 'replay-1', data: 'r'.repeat(300 * 1024) };

  try {
    subscribeForTest(router, socket.ws);
    router.sendTo(socket.ws, { type: 'pong' });
    router.updateRuntimeConfig({ stabilityModes: { wsSendMode: 'direct' } });

    router.sendTo(socket.ws, snapshot);
    assert.equal(socket.getCloseCode(), undefined,
      `the snapshot must wait behind the in-flight send: ${socket.getCloseReason()}`);
    assert.equal(socket.sent.length, 1);
    assert.equal(readTransportQueuedBytes(router).recovery, createWsTransportMessage(snapshot).byteLength);

    socket.flushNextSendCallback();
    socket.flushNextSendCallback();
    assert.deepEqual(socket.successful.map(message => message.type), ['pong', 'screen-snapshot']);
    assert.equal(socket.getCloseCode(), undefined);
  } finally {
    router.destroy();
  }
});

// The shapes a browser sends after a reconnect: one negotiation names every view it holds.
function createNegotiationBurstHarness(sessionCount: number) {
  const router = createRecoveryBudgetRouter('');
  router.applyTerminalWireFormat('binary');
  const socket = createFakeWs({ deferSendCallbacks: true });
  const sessionIds = Array.from({ length: sessionCount }, (_, index) => (
    `6f1c2a9e-3b7d-4e58-9a10-${String(index + 1).padStart(12, '0')}`
  ));
  const internals = router as unknown as {
    handleMessage(ws: typeof socket.ws, raw: string): void;
    transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
    sessionManager: { getTerminalAuthorityState(sessionId: string): unknown };
    terminalAuthorityStreamEpochReader: ((sessionId: string) => string | null) | null;
    terminalAuthorityViewAttributesChallengeReader: ((input: { sessionId: string }) => string | null) | null;
  };
  internals.sessionManager.getTerminalAuthorityState = sessionId => ({
    sessionId,
    streamEpoch: '4',
    authorityEpoch: `authority-${sessionId}`,
  });
  internals.terminalAuthorityStreamEpochReader = () => '4';
  internals.terminalAuthorityViewAttributesChallengeReader = input => `challenge-${input.sessionId}`;
  subscribeForTest(router, socket.ws, 'client-negotiate', sessionIds);
  const viewOf = (sessionId: string, viewGeneration = 1) => ({
    sessionId,
    viewGeneration,
    queryReplyCapability: 'terminal.query-reply-input.v1',
    parserResponderCapability: 'terminal.parser-responder-disable.v1',
  });
  return {
    router,
    socket,
    sessionIds,
    viewOf,
    negotiateCheckpoint(views: ReadonlyArray<ReturnType<typeof viewOf>> = sessionIds.map(id => viewOf(id))): void {
      internals.handleMessage(socket.ws, JSON.stringify({
        type: 'terminal-checkpoint:negotiate',
        protocolVersion: 1,
        views,
      }));
    },
    answerViewAttributesChallengesWith(prefix: string): void {
      internals.terminalAuthorityViewAttributesChallengeReader = input => `${prefix}-${input.sessionId}`;
    },
    negotiateBinary(): void {
      internals.handleMessage(socket.ws, JSON.stringify({
        type: 'terminal-binary:negotiate',
        supportedFrameVersions: [1],
        acceptedFlagMask: 0x0001 | 0x0008,
      }));
    },
    waiting(type: string): Array<Record<string, unknown>> {
      const state = internals.transportQueues.get(socket.ws);
      assert.ok(state, 'the socket must hold a transport queue');
      return getTransportMessagesInPriorityOrder(state)
        .filter(message => message.type === type)
        .map(message => JSON.parse(jsonWirePayloadText(message.payload)) as Record<string, unknown>);
    },
    drain(): void {
      for (let drained = 0; drained < 4 * sessionCount + 16; drained += 1) {
        socket.flushNextSendCallback();
      }
    },
  };
}

const registeredSessionIdsOf = (capability: Record<string, unknown>): string[] => (
  (capability.registeredViews as Array<{ sessionId: string }> | undefined ?? []).map(view => view.sessionId)
);

for (const sessionCount of [20, 40]) {
  // @req FR-BGSTAB-016
  test(`FR-BGSTAB-016 AC-8 ${sessionCount} negotiations of ${sessionCount} views behind an in-flight send keep one waiting reply per view and do not close`, () => {
    const h = createNegotiationBurstHarness(sessionCount);

    try {
      h.router.sendTo(h.socket.ws, { type: 'pong' });
      assert.equal(h.socket.sent.length, 1, 'one send is in flight');

      h.negotiateCheckpoint();
      h.negotiateBinary();
      const oneNegotiationBytes = readTransportQueuedBytes(h.router).control;
      assert.equal(h.waiting('terminal-checkpoint:capability').length, sessionCount,
        'the server answers one negotiation with one capability per view');
      assert.equal(h.waiting('terminal-binary:capability').length, 1,
        `the binary offer must be accepted: ${JSON.stringify(h.waiting('terminal-binary:rejected'))}`);
      assert.ok(oneNegotiationBytes * sessionCount > RECOVERY_BUDGET_WS_LIMITS.perClientControlQueueMaxBytes,
        `the replies to every negotiation together must exceed the control budget for this run to exercise the overflow: ${oneNegotiationBytes} x ${sessionCount}`);

      for (let negotiation = 1; negotiation < sessionCount; negotiation += 1) {
        h.negotiateCheckpoint();
        h.negotiateBinary();
      }

      assert.equal(h.socket.getCloseCode(), undefined,
        `a burst of negotiations must not close the client: ${h.socket.getCloseReason()}`);
      assert.deepEqual(h.waiting('terminal-checkpoint:capability').flatMap(registeredSessionIdsOf), h.sessionIds,
        'one capability reply per view waits, whatever the number of negotiations');
      assert.equal(h.waiting('terminal-binary:capability').length, 1,
        'one channel table waits, whatever the number of negotiations');
      assert.equal(readTransportQueuedBytes(h.router).control, oneNegotiationBytes,
        'the waiting replies cost what the replies to one negotiation cost');

      h.drain();

      const capabilities = h.socket.successful.filter(message => message.type === 'terminal-checkpoint:capability');
      assert.deepEqual(capabilities.flatMap(registeredSessionIdsOf), h.sessionIds,
        'every view receives its capability');
      assert.deepEqual(
        capabilities.flatMap(capability => (
          (capability.mutationLeases as Array<{ sessionId: string }>).map(lease => lease.sessionId)
        )),
        h.sessionIds,
        'every capability carries the mutation lease of its view',
      );
      const tables = h.socket.successful.filter(message => message.type === 'terminal-binary:capability');
      assert.equal(tables.length, 1);
      assert.deepEqual(
        (tables[0].channels as Array<{ sessionId: string }>).map(channel => channel.sessionId),
        h.sessionIds,
        'the channel table names every subscribed session',
      );
      assert.equal(h.socket.getCloseCode(), undefined);
      assert.deepEqual(readTransportQueuedBytes(h.router), { recovery: 0, control: 0 });
    } finally {
      h.router.destroy();
    }
  });
}

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-8 the waiting replies are those of the latest negotiation', () => {
  const h = createNegotiationBurstHarness(2);
  const [first, second] = h.sessionIds;

  try {
    h.router.sendTo(h.socket.ws, { type: 'pong' });
    h.negotiateCheckpoint([h.viewOf(first, 1), h.viewOf(second, 1)]);
    h.negotiateCheckpoint([h.viewOf(first, 2)]);

    assert.deepEqual(
      h.waiting('terminal-checkpoint:capability').map(capability => capability.registeredViews),
      [[{
        ...h.viewOf(first, 2),
        authorityStreamEpoch: '4',
        driverLeaseGeneration: '4',
        acceptedViewAttributesGeneration: '4',
        viewAttributesChallengeId: `challenge-${first}`,
      }]],
      'the reply for the replaced generation and the reply for the view the client dropped do not wait',
    );
  } finally {
    h.router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-8 a negotiation of the same views keeps the replies the server built last', () => {
  const h = createNegotiationBurstHarness(2);

  try {
    h.router.sendTo(h.socket.ws, { type: 'pong' });
    h.negotiateCheckpoint();
    h.answerViewAttributesChallengesWith('later-challenge');
    h.negotiateCheckpoint();

    assert.deepEqual(
      h.waiting('terminal-checkpoint:capability').flatMap(capability => (
        (capability.registeredViews as Array<{ viewAttributesChallengeId: string }>)
          .map(view => view.viewAttributesChallengeId)
      )),
      h.sessionIds.map(sessionId => `later-challenge-${sessionId}`),
      'the replies of the negotiation before do not wait, and those of the latest one are not dropped',
    );
  } finally {
    h.router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-8 negotiations that name no view keep one waiting reply', () => {
  const h = createNegotiationBurstHarness(1);

  try {
    h.router.sendTo(h.socket.ws, { type: 'pong' });
    for (let negotiation = 0; negotiation < 400; negotiation += 1) {
      h.negotiateCheckpoint([]);
    }

    assert.equal(h.socket.getCloseCode(), undefined);
    assert.equal(h.waiting('terminal-checkpoint:capability').length, 1);
  } finally {
    h.router.destroy();
  }
});

// @req FR-BGSTAB-016
test('FR-BGSTAB-016 AC-8 a capability the server sent outside a negotiation keeps waiting when a negotiation follows', () => {
  const h = createNegotiationBurstHarness(1);
  const [sessionId] = h.sessionIds;
  const adopted = {
    type: 'terminal-checkpoint:capability',
    protocolVersion: 1,
    accepted: true,
    authorityMode: 'legacy',
    checkpointDeliveryActive: false,
    ordinalEncoding: 'canonical-uint64-decimal',
    digestAlgorithms: ['sha256'],
    registeredViews: [{ sessionId, viewGeneration: 1 }],
    mutationLeases: [{
      sessionId,
      authorityEpoch: 'adopted-authority-epoch',
      viewGeneration: 1,
      leaseGeneration: 'adopted-lease',
    }],
  };

  try {
    h.router.sendTo(h.socket.ws, { type: 'pong' });
    h.router.sendTo(h.socket.ws, adopted);
    h.negotiateCheckpoint();

    assert.deepEqual(
      h.waiting('terminal-checkpoint:capability').map(capability => (
        (capability.mutationLeases as Array<{ leaseGeneration: string }>)[0].leaseGeneration
      )),
      ['adopted-lease', 'test-retained-mutation-lease'],
    );
  } finally {
    h.router.destroy();
  }
});

// @req REL-BGSTAB-010
test('REL-BGSTAB-010 AC-6 RED — policy rollback does not direct-flush queued output past an in-flight callback', () => {
  const signature = 'REL-BGSTAB-010 AC-6 deferred WS rollback drain 계약 부재 때문에 실패';
  const router = createFairRouter();
  const {
    ws, sent, setBufferedAmount, flushNextSendCallback, flushLastSendCallbackAgain, getCloseCode,
  } = createFakeWs({
    bufferedAmount: 1500,
    deferSendCallbacks: true,
  });

  try {
    subscribeForTest(router, ws);
    router.routeSessionOutput('session-1', 'first-before-rollback');
    setBufferedAmount(0);
    (router as unknown as { flushTransportQueue: (socket: typeof ws) => void })
      .flushTransportQueue(ws);
    assert.equal(sent.length, 1);

    router.routeSessionOutput('session-1', 'second-before-rollback');
    assert.equal(sent.length, 1);
    router.updateRuntimeConfig({ stabilityModes: { wsSendMode: 'direct' } });
    router.routeSessionOutput('session-1', 'third-after-rollback');

    assert.equal(sent.length, 1, signature);
    assert.equal(getCloseCode(), undefined, signature);
    flushNextSendCallback();
    assert.deepEqual(sent.map(message => message.data), [
      'first-before-rollback',
      'second-before-rollback',
    ], signature);
    const afterFirstCallback = sent.length;
    flushLastSendCallbackAgain();
    assert.equal(sent.length, afterFirstCallback, 'duplicate callback must not advance rollback drain');
    flushNextSendCallback();
    assert.deepEqual(sent.map(message => message.data), [
      'first-before-rollback',
      'second-before-rollback',
      'third-after-rollback',
    ], signature);
    assert.equal(getCloseCode(), undefined, signature);
  } finally {
    router.destroy();
  }
});

// @req REL-BGSTAB-010
test('REL-BGSTAB-010 AC-6 RED — target rollback isolates client B and drains client A callback-by-callback', async () => {
  const signature = 'REL-BGSTAB-010 AC-6 per-target WS rollback isolation 계약 부재 때문에 실패';
  let router: WsRouter | undefined;
  let readRollbackStateAtLegacySend: (() => 'inactive' | 'draining' | 'closed') | undefined;
  let rollbackStateAtLegacySend: 'inactive' | 'draining' | 'closed' | undefined;
  const a = createFakeWs({
    bufferedAmount: 1500,
    deferSendCallbacks: true,
    onSend(message) {
      if (message.data === 'third-a-after-rollback') {
        rollbackStateAtLegacySend = readRollbackStateAtLegacySend?.();
      }
    },
  });
  const b = createFakeWs({ bufferedAmount: 1500, deferSendCallbacks: true });
  const c = createFakeWs({ bufferedAmount: 1500, deferSendCallbacks: true });
  const targetA = {
    kind: 'ws' as const, connectionId: 'connection-a', clientId: 'client-a', channel: 'output' as const,
    reconnectGeneration: 1,
  };
  const targetB = {
    kind: 'ws' as const, connectionId: 'connection-b', clientId: 'client-b', channel: 'output' as const,
    reconnectGeneration: 1,
  };
  const targetC = {
    kind: 'ws' as const, connectionId: 'connection-client-c', clientId: 'client-c', channel: 'output' as const,
    reconnectGeneration: 1,
  };
  type CanaryRouter = {
    activateTerminalResourcePolicyLease(input: { lease: TestValidatedLease }): { mode: 'candidate' | 'legacy'; reason: string };
    rollbackTerminalResourcePolicyLease(input: { lease: TestValidatedLease }): { state: 'draining' | 'closed'; reason: string };
    admitTerminalResourcePolicyCanaryMessage(input: {
      lease: TestValidatedLease;
      incomingMessage: WsTransportMessage;
    }): {
      accepted: boolean;
      mode: 'candidate' | 'legacy';
      reason: string;
      enqueuedExactlyOnce: boolean;
    };
    getTerminalResourcePolicyCanaryState(target: typeof targetA): {
      mode: 'candidate' | 'legacy';
      policyGeneration: number;
      queuedBytes: number;
      ledgerHash: string;
      legacyAdmissionCount: number;
      rollbackState: 'inactive' | 'draining' | 'closed';
      cleanup: { targetHandles: number; listeners: number; timers: number };
    };
  };
  type TestValidatedLease = Readonly<{
    leaseId: string;
    policyId: string;
    target: typeof targetA;
  }>;
  type IssuerModule = {
    createTerminalResourcePolicyLeaseIssuer(options: {
      trustedEvidence: {
        requirementId: string;
        status: string;
        manifestSha256: string;
      };
      contracts: Array<{
          contractId: string;
          policyId: string;
          profileVersion: string;
          schemaVersion: string;
          stability: 'stable';
          requiredCapabilities: Record<string, number>;
          resources: Record<string, number>;
      }>;
    }): {
      issue(input: {
        contractId: string;
        target: typeof targetA;
        selectedTarget: typeof targetA;
        resource: string;
        consumer: string;
        capability: { version: number; compilerSchemaVersion: string };
      }): { mode: 'candidate' | 'legacy'; reason: string; lease?: TestValidatedLease };
      validate(value: unknown): value is TestValidatedLease;
      getLeaseMetadata(value: unknown): Readonly<{ issuanceSequence: number; targetEpoch: number }> | undefined;
      revokeTarget(target: typeof targetA): number;
    };
  };

  try {
    const canaryModulePath: string = '../services/TerminalResourcePolicyCanary.js';
    let module: Partial<IssuerModule>;
    try {
      module = await import(canaryModulePath) as Partial<IssuerModule>;
    } catch {
      assert.fail(`${signature}: runtime-unforgeable issuer module is absent`);
    }
    assert.equal(typeof module.createTerminalResourcePolicyLeaseIssuer, 'function', signature);
    const stableProfile = {
      contractId: 'TEST-ONLY-WAVE3-STABLE-CONTRACT',
      policyId: 'test-only-wave3-reviewed',
      profileVersion: '1.0.0',
      schemaVersion: 'terminal-resource-policy/v1',
      stability: 'stable' as const,
      requiredCapabilities: { 'server.ws.router': 7 },
      resources: { 'resourceLimits.ws.perClientOutputQueueMaxBytes': 2048 },
    };
    const issuer = module.createTerminalResourcePolicyLeaseIssuer!({
      trustedEvidence: {
        requirementId: 'OBS-BGSTAB-005',
        status: 'implemented',
        manifestSha256: '2dfec602f8e22db0569e5ff67f75bceada37d1959af38ecdb52441ebca7b3b57',
      },
      contracts: [stableProfile],
    });
    const rogueIssuer = module.createTerminalResourcePolicyLeaseIssuer!({
      trustedEvidence: {
        requirementId: 'OBS-BGSTAB-005',
        status: 'implemented',
        manifestSha256: '2dfec602f8e22db0569e5ff67f75bceada37d1959af38ecdb52441ebca7b3b57',
      },
      contracts: [stableProfile],
    });
    const issue = (
      authority: ReturnType<IssuerModule['createTerminalResourcePolicyLeaseIssuer']>,
      target: typeof targetA,
    ): TestValidatedLease => {
      const decision = authority.issue({
        contractId: stableProfile.contractId,
        target,
        selectedTarget: target,
        resource: 'resourceLimits.ws.perClientOutputQueueMaxBytes',
        consumer: 'server.ws.router',
        capability: { version: 7, compilerSchemaVersion: 'terminal-resource-policy/v1' },
      });
      assert.equal(decision.mode, 'candidate');
      assert.ok(decision.lease);
      return decision.lease;
    };
    const leaseA = issue(issuer, targetA);
    const spareLeaseA = issue(issuer, targetA);
    const leaseB = issue(issuer, targetB);
    const leaseC = issue(issuer, targetC);
    const rogueLeaseA = issue(rogueIssuer, targetA);
    assert.equal(issuer.validate(leaseA), true);
    assert.equal(rogueIssuer.validate(rogueLeaseA), true);
    assert.equal(issuer.validate(rogueLeaseA), false,
      'identically configured issuers have disjoint runtime provenance');
    const spareMetadata = issuer.getLeaseMetadata(spareLeaseA);
    assert.ok(spareMetadata);
    assert.equal(spareMetadata.targetEpoch, 0);
    router = createRouter(issuer);
    const canaryRouter = router as unknown as Partial<CanaryRouter>;
    readRollbackStateAtLegacySend = () => canaryRouter
      .getTerminalResourcePolicyCanaryState!(targetA).rollbackState;
    subscribeForTest(router, a.ws, targetA.clientId, ['session-a1', 'session-a2']);
    subscribeForTest(router, b.ws, targetB.clientId, ['session-b1']);
    subscribeForTest(router, c.ws, targetC.clientId, ['session-c1']);
    assert.equal(typeof canaryRouter.activateTerminalResourcePolicyLease, 'function', signature);
    assert.equal(typeof canaryRouter.rollbackTerminalResourcePolicyLease, 'function', signature);
    assert.equal(typeof canaryRouter.getTerminalResourcePolicyCanaryState, 'function', signature);
    assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: leaseA }), {
      mode: 'candidate', reason: 'candidate-selected',
    });
    assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: leaseB }), {
      mode: 'candidate', reason: 'candidate-selected',
    });
    assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: leaseC }), {
      mode: 'candidate', reason: 'candidate-selected',
    });
    const beforeInvalidProvenance = {
      a: structuredClone(canaryRouter.getTerminalResourcePolicyCanaryState!(targetA)),
      b: structuredClone(canaryRouter.getTerminalResourcePolicyCanaryState!(targetB)),
    };
    for (const invalidLease of [{ ...leaseA } as TestValidatedLease, rogueLeaseA]) {
      assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: invalidLease }), {
        mode: 'legacy', reason: 'invalid-policy-lease',
      });
      assert.deepEqual({
        a: canaryRouter.getTerminalResourcePolicyCanaryState!(targetA),
        b: canaryRouter.getTerminalResourcePolicyCanaryState!(targetB),
      }, beforeInvalidProvenance, 'invalid provenance rejection must not mutate either target');
    }
    const candidateGeneration = canaryRouter.getTerminalResourcePolicyCanaryState!(targetA).policyGeneration;

    router.routeSessionOutput('session-a1', 'first-a');
    a.setBufferedAmount(0);
    (router as unknown as { flushTransportQueue: (socket: typeof a.ws) => void }).flushTransportQueue(a.ws);
    router.routeSessionOutput('session-a2', 'second-a');
    router.routeSessionOutput('session-b1', 'only-b');
    const bBefore = canaryRouter.getTerminalResourcePolicyCanaryState!(targetB);

    assert.deepEqual(canaryRouter.rollbackTerminalResourcePolicyLease!({ lease: leaseA }), {
      state: 'draining', reason: 'rollback-draining',
    });
    const aAfterRollback = canaryRouter.getTerminalResourcePolicyCanaryState!(targetA);
    assert.equal(aAfterRollback.mode, 'legacy');
    assert.equal(aAfterRollback.rollbackState, 'draining');
    assert.ok(aAfterRollback.policyGeneration > candidateGeneration);
    router.routeSessionOutput('session-a1', 'third-a-after-rollback');
    assert.equal(canaryRouter.getTerminalResourcePolicyCanaryState!(targetA).legacyAdmissionCount, 1);
    const queueState = (router as unknown as {
      transportQueues: Map<typeof a.ws, WsTransportQueueState>;
    }).transportQueues.get(a.ws);
    assert.ok(queueState);
    const pending = getTransportMessagesInPriorityOrder(queueState) as Array<{
      outputData?: string; policyGeneration?: number; payload: WirePayload;
    }>;
    const second = pending.find(message => message.outputData === 'second-a');
    const third = pending.find(message => message.outputData === 'third-a-after-rollback');
    assert.equal(second?.policyGeneration, candidateGeneration, 'old entry retains its candidate generation');
    assert.equal(third?.policyGeneration, aAfterRollback.policyGeneration, 'new admission uses the new legacy generation');
    assert.notEqual(third?.policyGeneration, second?.policyGeneration);
    assert.deepEqual(a.sent.map(message => message.data), ['first-a'], signature);
    assert.equal(a.getCloseCode(), undefined, signature);
    assert.deepEqual(canaryRouter.getTerminalResourcePolicyCanaryState!(targetB), bBefore, signature);

    a.flushNextSendCallback();
    assert.deepEqual(a.sent.map(message => message.data), ['first-a', 'second-a'], signature);
    assert.equal(canaryRouter.getTerminalResourcePolicyCanaryState!(targetA).rollbackState, 'draining');
    const sentAfterFirstCallback = a.sent.length;
    a.flushLastSendCallbackAgain();
    assert.equal(a.sent.length, sentAfterFirstCallback, 'duplicate callback must be rejected');
    a.flushNextSendCallback();
    assert.deepEqual(a.sent.map(message => message.data), ['first-a', 'second-a', 'third-a-after-rollback'], signature);
    assert.equal(rollbackStateAtLegacySend, 'closed',
      'rollback must already be closed at the later legacy frame send boundary');
    const closedAfterOldEntries = canaryRouter.getTerminalResourcePolicyCanaryState!(targetA);
    assert.equal(closedAfterOldEntries.rollbackState, 'closed',
      'rollback closes as soon as the last pre-rollback candidate entry drains, without waiting on later legacy output');
    assert.deepEqual(closedAfterOldEntries.cleanup, { targetHandles: 0, listeners: 0, timers: 0 });
    assert.equal(a.sent.every(message => !('policyGeneration' in message)), true, 'internal generation must never reach the wire');
    a.flushNextSendCallback();
    assert.deepEqual(canaryRouter.getTerminalResourcePolicyCanaryState!(targetB), bBefore, signature);
    const finalA = canaryRouter.getTerminalResourcePolicyCanaryState!(targetA);
    assert.equal(finalA.rollbackState, 'closed');
    assert.equal(finalA.policyGeneration, closedAfterOldEntries.policyGeneration,
      'the later legacy callback is stale to the already-closed rollback ledger');
    assert.deepEqual(finalA.cleanup, { targetHandles: 0, listeners: 0, timers: 0 });
    assert.equal(typeof canaryRouter.admitTerminalResourcePolicyCanaryMessage, 'function', signature);
    const queueBeforeRevokedReuse = (router as unknown as {
      transportQueues: Map<typeof a.ws, WsTransportQueueState>;
    }).transportQueues.get(a.ws);
    const revokedReuseBefore = {
      a: structuredClone(finalA),
      b: structuredClone(canaryRouter.getTerminalResourcePolicyCanaryState!(targetB)),
      queue: queueBeforeRevokedReuse
        ? structuredClone(getTransportMessagesInPriorityOrder(queueBeforeRevokedReuse))
        : [],
      sent: structuredClone(a.sent),
    };
    for (const [index, revokedLease] of [leaseA, spareLeaseA].entries()) {
      assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: revokedLease }), {
        mode: 'legacy', reason: 'lease-revoked',
      }, 'neither the used lease nor a pre-issued spare can reactivate the rolled-back target');
      assert.deepEqual(canaryRouter.admitTerminalResourcePolicyCanaryMessage!({
        lease: revokedLease,
        incomingMessage: createWsTransportMessage({
          type: 'output', sessionId: 'session-a1', data: `revoked-lease-output-${index}`,
        }, 500 + index),
      }), {
        accepted: false, mode: 'legacy', reason: 'lease-revoked', enqueuedExactlyOnce: false,
      }, 'neither the used lease nor a pre-issued spare can admit output after target rollback');
    }
    const queueAfterRevokedReuse = (router as unknown as {
      transportQueues: Map<typeof a.ws, WsTransportQueueState>;
    }).transportQueues.get(a.ws);
    assert.deepEqual({
      a: canaryRouter.getTerminalResourcePolicyCanaryState!(targetA),
      b: canaryRouter.getTerminalResourcePolicyCanaryState!(targetB),
      queue: queueAfterRevokedReuse
        ? getTransportMessagesInPriorityOrder(queueAfterRevokedReuse)
        : [],
      sent: a.sent,
    }, revokedReuseBefore, 'revoked lease rejection must be state-preserving');

    const freshLeaseA = issue(issuer, targetA);
    assert.notEqual(freshLeaseA.leaseId, leaseA.leaseId);
    const freshMetadata = issuer.getLeaseMetadata(freshLeaseA);
    assert.ok(freshMetadata);
    assert.ok(freshMetadata.targetEpoch > spareMetadata.targetEpoch,
      'rollback revokes the whole target epoch, including unused pre-issued leases');
    assert.ok(freshMetadata.issuanceSequence > spareMetadata.issuanceSequence,
      'the post-rollback lease has a fresh monotonic issuance sequence');
    assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: freshLeaseA }), {
      mode: 'candidate', reason: 'candidate-selected',
    });
    const reactivatedA = canaryRouter.getTerminalResourcePolicyCanaryState!(targetA);
    assert.ok(reactivatedA.policyGeneration > finalA.policyGeneration,
      're-activation requires a fresh lease and a fresh monotonic generation');
    assert.deepEqual(canaryRouter.rollbackTerminalResourcePolicyLease!({ lease: freshLeaseA }), {
      state: 'closed', reason: 'rollback-closed',
    });
    const throwingLeaseA = issue(issuer, targetA);
    assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: throwingLeaseA }), {
      mode: 'candidate', reason: 'candidate-selected',
    });
    const originalASend = a.ws.send.bind(a.ws);
    let throwCandidateAOnce = true;
    (a.ws as unknown as { send(payload: string, callback?: (error?: Error) => void): void }).send = (
      payload,
      callback,
    ) => {
      if (throwCandidateAOnce) {
        throwCandidateAOnce = false;
        throw new Error('synchronous candidate send failure');
      }
      originalASend(payload, callback);
    };
    a.setBufferedAmount(0);
    router.routeSessionOutput('session-a1', 'candidate-sync-throw');
    assert.equal(a.getCloseCode(), undefined,
      'candidate application failure settles only target A without closing the peer');
    assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: throwingLeaseA }), {
      mode: 'legacy', reason: 'lease-revoked',
    }, 'synchronous send failure must settle and revoke the target');
    await Promise.resolve();
    a.flushNextSendCallback();
    assert.equal(canaryRouter.getTerminalResourcePolicyCanaryState!(targetA).rollbackState, 'closed');

    router.routeSessionOutput('session-c1', 'candidate-c-in-flight');
    c.setBufferedAmount(0);
    (router as unknown as { flushTransportQueue: (socket: typeof c.ws) => void }).flushTransportQueue(c.ws);
    router.routeSessionOutput('session-c1', 'candidate-c-queued');
    c.setNextCallbackError(new Error('candidate callback failure'));
    c.flushNextSendCallback();
    await Promise.resolve();
    assert.equal(c.getCloseCode(), undefined,
      'candidate callback failure preserves target C transport while settling its policy');
    assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: leaseC }), {
      mode: 'legacy', reason: 'lease-revoked',
    }, 'callback error with queued candidate output must settle and revoke the target');
    assert.equal(canaryRouter.getTerminalResourcePolicyCanaryState!(targetC).rollbackState, 'draining');
    c.flushNextSendCallback();
    c.flushNextSendCallback();
    assert.equal(canaryRouter.getTerminalResourcePolicyCanaryState!(targetC).rollbackState, 'closed');

    const disconnectMetadata = issuer.getLeaseMetadata(leaseB);
    assert.ok(disconnectMetadata);
    (router as unknown as { handleDisconnect(socket: typeof b.ws): void }).handleDisconnect(b.ws);
    assert.deepEqual(canaryRouter.activateTerminalResourcePolicyLease!({ lease: leaseB }), {
      mode: 'legacy', reason: 'lease-revoked',
    }, 'transport disconnect revokes the active target epoch');
    const postDisconnectLease = issue(issuer, targetB);
    const postDisconnectMetadata = issuer.getLeaseMetadata(postDisconnectLease);
    assert.ok(postDisconnectMetadata);
    assert.ok(postDisconnectMetadata.targetEpoch > disconnectMetadata.targetEpoch);
    const disconnectedState = canaryRouter.getTerminalResourcePolicyCanaryState!(targetB);
    assert.equal(disconnectedState.rollbackState, 'closed');
    assert.deepEqual(disconnectedState.cleanup, { targetHandles: 0, listeners: 0, timers: 0 });
  } finally {
    router?.destroy();
  }
});

test('REL-BGSTAB-010 WS rollback blocks fresh activation until the old callback fence closes', () => {
  const authority = createWsCanaryAuthority();
  const target = {
    kind: 'ws' as const, connectionId: 'connection-client-fence', clientId: 'client-fence',
    channel: 'output' as const, reconnectGeneration: 1,
  };
  const socket = createFakeWs({ bufferedAmount: 1500, deferSendCallbacks: true });
  const router = createRouter(authority);
  try {
    subscribeForTest(router, socket.ws, target.clientId, ['session-fence']);
    const oldLease = issueWsCanaryLease(authority, target);
    assert.deepEqual(router.activateTerminalResourcePolicyLease({ lease: oldLease }), {
      mode: 'candidate', reason: 'candidate-selected',
    });
    router.routeSessionOutput('session-fence', 'candidate-in-flight');
    socket.setBufferedAmount(0);
    (router as unknown as { flushTransportQueue(ws: typeof socket.ws): void })
      .flushTransportQueue(socket.ws);
    router.routeSessionOutput('session-fence', 'candidate-queued');
    assert.deepEqual(router.rollbackTerminalResourcePolicyLease({ lease: oldLease }), {
      state: 'draining', reason: 'rollback-draining',
    });

    const freshLease = issueWsCanaryLease(authority, target);
    assert.deepEqual(router.activateTerminalResourcePolicyLease({ lease: freshLease }), {
      mode: 'legacy', reason: 'rollback-draining',
    }, 'a new-epoch lease cannot overlap the old candidate callback fence');
    socket.flushNextSendCallback();
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'draining');
    socket.flushNextSendCallback();
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed');
    assert.deepEqual(socket.sent.map(message => message.data), [
      'candidate-in-flight', 'candidate-queued',
    ]);
    assert.deepEqual(router.activateTerminalResourcePolicyLease({ lease: freshLease }), {
      mode: 'candidate', reason: 'candidate-selected',
    }, 'fresh activation becomes legal only after the old callback closes rollback');
  } finally {
    router.destroy();
  }
});

test('REL-BGSTAB-010 WS rollback fences every pre-boundary generation before closing', () => {
  const authority = createWsCanaryAuthority();
  const target = {
    kind: 'ws' as const, connectionId: 'connection-client-all-generations', clientId: 'client-all-generations',
    channel: 'output' as const, reconnectGeneration: 1,
  };
  const socket = createFakeWs({ bufferedAmount: 1500, deferSendCallbacks: true });
  const router = createRouter(authority);
  try {
    subscribeForTest(router, socket.ws, target.clientId, ['session-all-generations']);
    const generationALease = issueWsCanaryLease(authority, target);
    router.activateTerminalResourcePolicyLease({ lease: generationALease });
    router.routeSessionOutput('session-all-generations', 'generation-a-first');
    router.routeSessionOutput('session-all-generations', 'generation-a-second');
    const generationBLease = issueWsCanaryLease(authority, target);
    router.activateTerminalResourcePolicyLease({ lease: generationBLease });
    assert.deepEqual(router.rollbackTerminalResourcePolicyLease({ lease: generationBLease }), {
      state: 'draining', reason: 'rollback-draining',
    }, 'older generation A entries are part of the rollback pre-boundary even when B has no output');
    const freshLease = issueWsCanaryLease(authority, target);
    assert.deepEqual(router.activateTerminalResourcePolicyLease({ lease: freshLease }), {
      mode: 'legacy', reason: 'rollback-draining',
    });
    router.routeSessionOutput('session-all-generations', 'post-boundary-legacy');
    socket.setBufferedAmount(0);
    (router as unknown as { flushTransportQueue(ws: typeof socket.ws): void })
      .flushTransportQueue(socket.ws);
    socket.flushNextSendCallback();
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'draining');
    socket.flushNextSendCallback();
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed',
      'rollback closes after every captured pre-boundary entry, without waiting for later legacy output');
    socket.flushNextSendCallback();
    assert.deepEqual(socket.sent.map(message => message.data), [
      'generation-a-first', 'generation-a-second', 'post-boundary-legacy',
    ]);
  } finally {
    router.destroy();
  }
});

test('REL-BGSTAB-010 production route grandfathers preserved backlog above a smaller candidate cap', () => {
  const authority = createWsCanaryAuthority(128);
  const target = {
    kind: 'ws' as const, connectionId: 'connection-client-production-grandfather',
    clientId: 'client-production-grandfather', channel: 'output' as const, reconnectGeneration: 1,
  };
  const socket = createFakeWs({ bufferedAmount: 1500 });
  const router = createRouter(authority);
  try {
    subscribeForTest(router, socket.ws, target.clientId, ['session-production-grandfather']);
    router.routeSessionOutput('session-production-grandfather', 'legacy-a'.repeat(12));
    router.routeSessionOutput('session-production-grandfather', 'legacy-b'.repeat(12));
    const queue = (router as unknown as {
      transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
    }).transportQueues.get(socket.ws)!;
    const before = structuredClone(getTransportMessagesInPriorityOrder(queue));
    assert.ok(queue.outputBytes > 128);
    const lease = issueWsCanaryLease(authority, target, 128);
    router.activateTerminalResourcePolicyLease({ lease });
    router.routeSessionOutput('session-production-grandfather', 'n');
    assert.equal(socket.getCloseCode(), undefined,
      'candidate selection cannot turn a valid preserved backlog into a forced reconnect');
    const after = getTransportMessagesInPriorityOrder(queue);
    assert.deepEqual(after.slice(0, before.length), before,
      'existing queue bytes, order and identity remain unchanged');
    assert.equal(after.at(-1)?.outputData, 'n');
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).mode, 'candidate');
  } finally {
    router.destroy();
  }
});

test('REL-BGSTAB-010 explicit admission flushes in direct and observe modes without a permanent queue', () => {
  for (const mode of ['direct', 'safe-send-observe'] as const) {
    const authority = createWsCanaryAuthority();
    const target = {
      kind: 'ws' as const, connectionId: `connection-client-${mode}`, clientId: `client-${mode}`,
      channel: 'output' as const, reconnectGeneration: 1,
    };
    const socket = createFakeWs({ bufferedAmount: 1500 });
    const router = createRouter(authority, mode);
    try {
      subscribeForTest(router, socket.ws, target.clientId, [`session-${mode}`]);
      const lease = issueWsCanaryLease(authority, target);
      router.activateTerminalResourcePolicyLease({ lease });
      const admitted = router.admitTerminalResourcePolicyCanaryMessage({
        lease,
        incomingMessage: createWsTransportMessage({
          type: 'output', sessionId: `session-${mode}`, data: `explicit-${mode}`,
        }, 100),
      });
      assert.equal(admitted.accepted, true);
      assert.equal(admitted.enqueuedExactlyOnce, true);
      assert.deepEqual(socket.sent.map(message => message.data), [`explicit-${mode}`],
        `${mode} explicit admission must reach the actual socket`);
      const queue = (router as unknown as {
        transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
      }).transportQueues.get(socket.ws);
      assert.equal(queue ? getTransportMessagesInPriorityOrder(queue).length : 0, 0,
        `${mode} explicit admission cannot remain permanently queued`);
    } finally {
      router.destroy();
    }
  }
});

test('REL-BGSTAB-010 direct and observe candidate send failures settle to legacy without forced reconnect', async () => {
  for (const [mode, failureKind] of [
    ['direct', 'sync-throw'],
    ['safe-send-observe', 'callback-error'],
  ] as const) {
    const authority = createWsCanaryAuthority();
    const target = {
      kind: 'ws' as const, connectionId: `connection-client-error-${mode}`, clientId: `client-error-${mode}`,
      channel: 'output' as const, reconnectGeneration: 1,
    };
    const socket = createFakeWs({ bufferedAmount: 0, deferSendCallbacks: failureKind === 'callback-error' });
    const router = createRouter(authority, mode);
    try {
      subscribeForTest(router, socket.ws, target.clientId, [`session-error-${mode}`]);
      const lease = issueWsCanaryLease(authority, target);
      router.activateTerminalResourcePolicyLease({ lease });
      if (failureKind === 'sync-throw') {
        const originalSend = socket.ws.send.bind(socket.ws);
        let throwOnce = true;
        (socket.ws as unknown as { send(payload: string, callback?: (error?: Error) => void): void }).send = (
          payload,
          callback,
        ) => {
          if (throwOnce) {
            throwOnce = false;
            throw new Error('candidate direct synchronous failure');
          }
          originalSend(payload, callback);
        };
      }
      const admitted = router.admitTerminalResourcePolicyCanaryMessage({
        lease,
        incomingMessage: createWsTransportMessage({
          type: 'output', sessionId: `session-error-${mode}`, data: `candidate-error-${mode}`,
        }, 200),
      });
      assert.equal(admitted.enqueuedExactlyOnce, true);
      if (failureKind === 'sync-throw') await Promise.resolve();
      if (failureKind === 'callback-error') {
        const queued = router.admitTerminalResourcePolicyCanaryMessage({
          lease,
          incomingMessage: createWsTransportMessage({
            type: 'output', sessionId: `session-error-${mode}`, data: `preserved-after-error-${mode}`,
          }, 201),
        });
        assert.equal(queued.enqueuedExactlyOnce, true);
      }
      if (failureKind === 'callback-error') {
        socket.setNextCallbackError(new Error('candidate observe callback failure'));
        socket.flushNextSendCallback();
        await Promise.resolve();
      }
      assert.equal(socket.getCloseCode(), undefined,
        `${mode} candidate failure must retain the original legacy no-close transport semantics`);
      assert.equal(router.getTerminalResourcePolicyCanaryState(target).mode, 'legacy');
      if (failureKind === 'callback-error') {
        const queue = (router as unknown as {
          transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
        }).transportQueues.get(socket.ws);
        assert.equal(queue ? getTransportMessagesInPriorityOrder(queue).length : 0, 1,
          'the failed front entry retries in-flight before the preserved second entry');
        assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'draining');
        socket.flushNextSendCallback();
        socket.flushNextSendCallback();
      }
      assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed');
      assert.deepEqual(router.activateTerminalResourcePolicyLease({ lease }), {
        mode: 'legacy', reason: 'lease-revoked',
      });
    } finally {
      router.destroy();
    }
  }
});

test('REL-BGSTAB-010 enforce candidate synchronous failure settles only the canary target', async () => {
  const authority = createWsCanaryAuthority();
  const clientId = 'client-error-safe-send-enforce';
  const target = {
    kind: 'ws' as const, connectionId: `connection-${clientId}`, clientId,
    channel: 'output' as const, reconnectGeneration: 1,
  };
  const socket = createFakeWs();
  const router = createRouter(authority, 'safe-send-enforce');
  try {
    subscribeForTest(router, socket.ws, clientId, ['session-error-safe-send-enforce']);
    const lease = issueWsCanaryLease(authority, target);
    router.activateTerminalResourcePolicyLease({ lease });
    assert.equal(router.admitTerminalResourcePolicyCanaryMessage({
      lease,
      incomingMessage: createWsTransportMessage({
        type: 'output', sessionId: 'session-error-safe-send-enforce', data: 'candidate-error-enforce',
      }, 250),
    }).accepted, true);
    const originalSend = socket.ws.send.bind(socket.ws);
    let throwOnce = true;
    (socket.ws as unknown as { send(payload: string, callback?: (error?: Error) => void): void }).send = (
      payload,
      callback,
    ) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error('candidate enforce synchronous failure');
      }
      originalSend(payload, callback);
    };
    (router as unknown as { flushTransportQueue(ws: typeof socket.ws): void })
      .flushTransportQueue(socket.ws);
    await Promise.resolve();

    assert.equal(socket.getCloseCode(), undefined,
      'an application-level candidate failure must not inherit legacy enforce reconnect semantics');
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).mode, 'legacy');
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed');
    assert.deepEqual(router.activateTerminalResourcePolicyLease({ lease }), {
      mode: 'legacy', reason: 'lease-revoked',
    });
  } finally {
    router.destroy();
  }
});

test('REL-BGSTAB-010 candidate callback failure automatically resumes the preserved queue in every mode', async () => {
  for (const mode of ['direct', 'safe-send-observe', 'safe-send-enforce'] as const) {
    const authority = createWsCanaryAuthority();
    const clientId = `client-auto-resume-${mode}`;
    const target = {
      kind: 'ws' as const, connectionId: `connection-${clientId}`, clientId,
      channel: 'output' as const, reconnectGeneration: 1,
    };
    const socket = createFakeWs({ deferSendCallbacks: true });
    const router = createRouter(authority, mode);
    try {
      subscribeForTest(router, socket.ws, clientId, [`session-auto-resume-${mode}`]);
      const lease = issueWsCanaryLease(authority, target);
      router.activateTerminalResourcePolicyLease({ lease });
      for (const [index, data] of ['candidate-first', 'candidate-second'].entries()) {
        assert.equal(router.admitTerminalResourcePolicyCanaryMessage({
          lease,
          incomingMessage: createWsTransportMessage({
            type: 'output', sessionId: `session-auto-resume-${mode}`, data,
          }, 300 + index),
        }).accepted, true);
      }
      if (mode === 'safe-send-enforce') {
        (router as unknown as { flushTransportQueue(ws: typeof socket.ws): void })
          .flushTransportQueue(socket.ws);
      }
      socket.setNextCallbackError(new Error(`candidate callback failure ${mode}`));
      socket.flushNextSendCallback();
      await Promise.resolve();

      const queue = (router as unknown as {
        transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
      }).transportQueues.get(socket.ws);
      assert.equal(queue ? getTransportMessagesInPriorityOrder(queue).length : 0, 1,
        `${mode} retries the failed front entry before the preserved second entry`);
      assert.equal(socket.getCloseCode(), undefined);
      assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'draining');
      socket.flushNextSendCallback();
      socket.flushNextSendCallback();
      assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed');
    } finally {
      router.destroy();
    }
  }
});

test('REL-BGSTAB-010 persistent candidate callback failure holds the complete boundary without a retry loop', async () => {
  for (const mode of ['direct', 'safe-send-observe', 'safe-send-enforce'] as const) {
    const authority = createWsCanaryAuthority();
    const clientId = `client-persistent-${mode}`;
    const sessionId = `session-persistent-${mode}`;
    const target = {
      kind: 'ws' as const, connectionId: `connection-${clientId}`, clientId,
      channel: 'output' as const, reconnectGeneration: 1,
    };
    const socket = createFakeWs({ deferSendCallbacks: true });
    const router = createRouter(authority, mode);
    try {
      subscribeForTest(router, socket.ws, clientId, [sessionId]);
      const lease = issueWsCanaryLease(authority, target);
      router.activateTerminalResourcePolicyLease({ lease });
      for (const [index, data] of ['persistent-first', 'persistent-second', 'persistent-third'].entries()) {
        assert.equal(router.admitTerminalResourcePolicyCanaryMessage({
          lease,
          incomingMessage: createWsTransportMessage({ type: 'output', sessionId, data }, 350 + index),
        }).accepted, true);
      }
      if (mode === 'safe-send-enforce') {
        (router as unknown as { flushTransportQueue(ws: typeof socket.ws): void })
          .flushTransportQueue(socket.ws);
      }
      socket.setPersistentCallbackError(new Error(`persistent callback failure ${mode}`));
      socket.flushNextSendCallback();
      await Promise.resolve();
      socket.flushNextSendCallback();
      await Promise.resolve();

      const queueState = (router as unknown as {
        transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
      }).transportQueues.get(socket.ws);
      const held = queueState ? getTransportMessagesInPriorityOrder(queueState) : [];
      assert.deepEqual(held.map(message => message.outputData), [
        'persistent-first', 'persistent-second', 'persistent-third',
      ], `${mode} retains the failed front entry and every later boundary entry in original order`);
      assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'draining');
      assert.equal(socket.getCloseCode(), undefined);
      assert.ok(router.getTerminalResourcePolicyCanaryLedger({ lease }).entries
        .some(entry => entry.reason.includes('send-callback-error')),
      `${mode} exposes the persistent transport failure in the target ledger`);
      const heldAttemptCount = socket.sent.length;
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(socket.sent.length, heldAttemptCount,
        `${mode} does not create a busy microtask retry loop after the bounded retry is held`);

      socket.setPersistentCallbackError(undefined);
      router.routeSessionOutput(sessionId, 'recovery-trigger');
      for (let index = 0; index < 4; index += 1) {
        socket.flushNextSendCallback();
        await Promise.resolve();
      }
      assert.deepEqual(socket.successful.map(message => message.data), [
        'persistent-first', 'persistent-second', 'persistent-third', 'recovery-trigger',
      ], `${mode} recovery drains retained output exactly once in original order`);
      assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed');
    } finally {
      router.destroy();
    }
  }
});

test('REL-BGSTAB-010 persistent candidate synchronous failure holds the complete boundary without a retry loop', async () => {
  const authority = createWsCanaryAuthority();
  const clientId = 'client-persistent-sync-enforce';
  const sessionId = 'session-persistent-sync-enforce';
  const target = {
    kind: 'ws' as const, connectionId: `connection-${clientId}`, clientId,
    channel: 'output' as const, reconnectGeneration: 1,
  };
  const socket = createFakeWs({ deferSendCallbacks: true });
  const router = createRouter(authority, 'safe-send-enforce');
  const originalSend = socket.ws.send.bind(socket.ws);
  let failing = true;
  try {
    subscribeForTest(router, socket.ws, clientId, [sessionId]);
    const lease = issueWsCanaryLease(authority, target);
    router.activateTerminalResourcePolicyLease({ lease });
    for (const [index, data] of ['sync-first', 'sync-second', 'sync-third'].entries()) {
      assert.equal(router.admitTerminalResourcePolicyCanaryMessage({
        lease,
        incomingMessage: createWsTransportMessage({ type: 'output', sessionId, data }, 380 + index),
      }).accepted, true);
    }
    (socket.ws as unknown as { send(payload: string, callback?: (error?: Error) => void): void }).send = (
      payload,
      callback,
    ) => {
      if (failing) throw new Error('persistent synchronous enforce failure');
      originalSend(payload, callback);
    };
    (router as unknown as { flushTransportQueue(ws: typeof socket.ws): void })
      .flushTransportQueue(socket.ws);
    await Promise.resolve();
    await Promise.resolve();

    const queueState = (router as unknown as {
      transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
    }).transportQueues.get(socket.ws);
    assert.deepEqual(
      queueState ? getTransportMessagesInPriorityOrder(queueState).map(message => message.outputData) : [],
      ['sync-first', 'sync-second', 'sync-third'],
    );
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'draining');
    assert.equal(socket.getCloseCode(), undefined);
    const heldAttemptCount = socket.sent.length;
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(socket.sent.length, heldAttemptCount,
      'persistent synchronous failure has no busy microtask retry loop after hold');

    failing = false;
    router.routeSessionOutput(sessionId, 'sync-recovery-trigger');
    for (let index = 0; index < 4; index += 1) {
      socket.flushNextSendCallback();
      await Promise.resolve();
    }
    assert.deepEqual(socket.successful.map(message => message.data), [
      'sync-first', 'sync-second', 'sync-third', 'sync-recovery-trigger',
    ]);
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed');
  } finally {
    failing = false;
    router.destroy();
  }
});

test('REL-BGSTAB-010 rollback-boundary send failures preserve queued transport in direct and observe modes', async () => {
  for (const [mode, failureKind] of [
    ['direct', 'in-flight-callback'],
    ['safe-send-observe', 'queued-sync-throw'],
  ] as const) {
    const authority = createWsCanaryAuthority();
    const clientId = `client-rollback-error-${mode}`;
    const target = {
      kind: 'ws' as const, connectionId: `connection-${clientId}`,
      clientId, channel: 'output' as const, reconnectGeneration: 1,
    };
    const socket = createFakeWs({ deferSendCallbacks: true });
    const router = createRouter(authority, mode);
    try {
      subscribeForTest(router, socket.ws, target.clientId, [`session-rollback-error-${mode}`]);
      const lease = issueWsCanaryLease(authority, target);
      router.activateTerminalResourcePolicyLease({ lease });
      for (const [index, data] of ['pre-boundary-first', 'pre-boundary-second'].entries()) {
        assert.equal(router.admitTerminalResourcePolicyCanaryMessage({
          lease,
          incomingMessage: createWsTransportMessage({
            type: 'output', sessionId: `session-rollback-error-${mode}`, data,
          }, 500 + index),
        }).accepted, true);
      }
      assert.deepEqual(router.rollbackTerminalResourcePolicyLease({ lease }), {
        state: 'draining', reason: 'rollback-draining',
      });
      if (failureKind === 'in-flight-callback') {
        socket.setNextCallbackError(new Error('rollback boundary callback failure'));
        socket.flushNextSendCallback();
        await Promise.resolve();
        const queue = (router as unknown as {
          transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
        }).transportQueues.get(socket.ws);
        assert.equal(queue ? getTransportMessagesInPriorityOrder(queue).length : 0, 1);
        assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'draining');
        socket.flushNextSendCallback();
        socket.flushNextSendCallback();
      } else {
        const originalSend = socket.ws.send.bind(socket.ws);
        let throwOnce = true;
        (socket.ws as unknown as { send(payload: string, callback?: (error?: Error) => void): void }).send = (
          payload,
          callback,
        ) => {
          if (throwOnce) {
            throwOnce = false;
            throw new Error('rollback queued synchronous failure');
          }
          originalSend(payload, callback);
        };
        socket.flushNextSendCallback();
        await Promise.resolve();
        socket.flushNextSendCallback();
      }
      assert.equal(socket.getCloseCode(), undefined,
        `${mode} rollback error retains the baseline no-close transport contract`);
      assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed');
      assert.deepEqual(router.activateTerminalResourcePolicyLease({ lease }), {
        mode: 'legacy', reason: 'lease-revoked',
      });
    } finally {
      router.destroy();
    }
  }
});

test('REL-BGSTAB-010 enforce rollback callback failure preserves the remaining pre-boundary queue', async () => {
  const authority = createWsCanaryAuthority();
  const clientId = 'client-rollback-error-safe-send-enforce';
  const target = {
    kind: 'ws' as const, connectionId: `connection-${clientId}`, clientId,
    channel: 'output' as const, reconnectGeneration: 1,
  };
  const socket = createFakeWs({ deferSendCallbacks: true });
  const router = createRouter(authority, 'safe-send-enforce');
  try {
    subscribeForTest(router, socket.ws, clientId, ['session-rollback-error-safe-send-enforce']);
    const lease = issueWsCanaryLease(authority, target);
    router.activateTerminalResourcePolicyLease({ lease });
    for (const [index, data] of ['pre-boundary-first', 'pre-boundary-second'].entries()) {
      assert.equal(router.admitTerminalResourcePolicyCanaryMessage({
        lease,
        incomingMessage: createWsTransportMessage({
          type: 'output', sessionId: 'session-rollback-error-safe-send-enforce', data,
        }, 550 + index),
      }).accepted, true);
    }
    (router as unknown as { flushTransportQueue(ws: typeof socket.ws): void })
      .flushTransportQueue(socket.ws);
    assert.deepEqual(router.rollbackTerminalResourcePolicyLease({ lease }), {
      state: 'draining', reason: 'rollback-draining',
    });
    socket.setNextCallbackError(new Error('rollback boundary enforce callback failure'));
    socket.flushNextSendCallback();
    await Promise.resolve();

    assert.equal(socket.getCloseCode(), undefined,
      'a rollback-boundary application failure must not close the peer in enforce mode');
    const queue = (router as unknown as {
      transportQueues: Map<typeof socket.ws, WsTransportQueueState>;
    }).transportQueues.get(socket.ws);
    assert.equal(queue ? getTransportMessagesInPriorityOrder(queue).length : 0, 1,
      'the failed front entry retries before the remaining exact pre-boundary entry');
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'draining');
    socket.flushNextSendCallback();
    socket.flushNextSendCallback();
    assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed');
  } finally {
    router.destroy();
  }
});

test('REL-BGSTAB-010 legacy overflow records rejection before bounded target close cleanup', () => {
  const authority = createWsCanaryAuthority(8);
  const target = {
    kind: 'ws' as const, connectionId: 'connection-client-overflow', clientId: 'client-overflow',
    channel: 'output' as const, reconnectGeneration: 1,
  };
  const socket = createFakeWs();
  const router = createRouter(authority);
  try {
    subscribeForTest(router, socket.ws, target.clientId, ['session-overflow']);
    const lease = issueWsCanaryLease(authority, target, 8);
    router.activateTerminalResourcePolicyLease({ lease });
    const result = router.admitTerminalResourcePolicyCanaryMessage({
      lease,
      incomingMessage: createWsTransportMessage({
        type: 'output', sessionId: 'session-overflow', data: 'x'.repeat(8_192),
      }, 300),
    });
    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'legacy-output-queue-overflow');
    assert.equal(socket.getCloseCode(), 1013);
    const ledger = router.getTerminalResourcePolicyCanaryLedger({ lease });
    const tail = ledger.entries.slice(-4).map(entry => entry.event);
    assert.deepEqual(tail, [
      'admission-rejected', 'rollback-requested', 'rollback-draining', 'rollback-closed',
    ], 'overflow rejection is recorded before the target enters terminal closed state');
    assert.ok(ledger.entries.length <= ledger.capacity);
  } finally {
    router.destroy();
  }
});

test('REL-BGSTAB-010 direct and observe admission overflow fences only the target without reconnect', () => {
  for (const mode of ['direct', 'safe-send-observe'] as const) {
    const authority = createWsCanaryAuthority(8);
    const clientId = `client-overflow-${mode}`;
    const target = {
      kind: 'ws' as const, connectionId: `connection-${clientId}`,
      clientId, channel: 'output' as const, reconnectGeneration: 1,
    };
    const socket = createFakeWs();
    const router = createRouter(authority, mode);
    try {
      subscribeForTest(router, socket.ws, target.clientId, [`session-overflow-${mode}`]);
      const lease = issueWsCanaryLease(authority, target, 8);
      router.activateTerminalResourcePolicyLease({ lease });
      const result = router.admitTerminalResourcePolicyCanaryMessage({
        lease,
        incomingMessage: createWsTransportMessage({
          type: 'output', sessionId: `session-overflow-${mode}`, data: 'x'.repeat(8_192),
        }, 400),
      });
      assert.equal(result.accepted, false);
      assert.equal(socket.getCloseCode(), undefined,
        `${mode} keeps its legacy no-close overflow semantics`);
      assert.equal(router.getTerminalResourcePolicyCanaryState(target).mode, 'legacy');
      assert.equal(router.getTerminalResourcePolicyCanaryState(target).rollbackState, 'closed');
      assert.deepEqual(router.activateTerminalResourcePolicyLease({ lease }), {
        mode: 'legacy', reason: 'lease-revoked',
      });
    } finally {
      router.destroy();
    }
  }
});

test('REL-BGSTAB-010 disconnect cleanup uses measured registries and bounds retained ledgers', () => {
  const authority = createWsCanaryAuthority();
  const router = createRouter(authority);
  try {
    for (let index = 0; index < 70; index += 1) {
      const clientId = `cleanup-${index}`;
      const target = {
        kind: 'ws' as const, connectionId: `connection-${clientId}`, clientId,
        channel: 'output' as const, reconnectGeneration: 1,
      };
      const socket = createFakeWs();
      subscribeForTest(router, socket.ws, clientId, [`session-${clientId}`]);
      const lease = issueWsCanaryLease(authority, target);
      router.activateTerminalResourcePolicyLease({ lease });
      (router as unknown as { handleDisconnect(ws: typeof socket.ws): void }).handleDisconnect(socket.ws);
    }
    const cleanup = (router as unknown as {
      getTerminalResourcePolicyCanaryCleanupTelemetry(): {
        activeTargetHandles: number;
        retainedLedgerCount: number;
        retainedLedgerCapacity: number;
        prunedLedgerCount: number;
      };
    }).getTerminalResourcePolicyCanaryCleanupTelemetry();
    assert.deepEqual({
      activeTargetHandles: cleanup.activeTargetHandles,
      retainedLedgerCapacity: cleanup.retainedLedgerCapacity,
    }, { activeTargetHandles: 0, retainedLedgerCapacity: 64 });
    assert.ok(cleanup.retainedLedgerCount <= cleanup.retainedLedgerCapacity);
    assert.ok(cleanup.prunedLedgerCount >= 6,
      'disconnect cleanup prunes old closed target ledgers beyond the measured bound');
  } finally {
    router.destroy();
  }
});

test('safe-send preserves same-session lifecycle ordering behind queued output', () => {
  const router = createRouter();
  const { ws, sent, setBufferedAmount } = createFakeWs({ bufferedAmount: 1500 });

  try {
    subscribeForTest(router, ws);
    router.routeSessionOutput('session-1', 'queued-output');
    router.sendSessionEvent('session-1', 'session:exited', { exitCode: 0 });
    assert.equal(sent.length, 0);

    setBufferedAmount(0);
    (router as unknown as { flushTransportQueue: (socket: typeof ws) => void })
      .flushTransportQueue(ws);
    (router as unknown as { flushTransportQueue: (socket: typeof ws) => void })
      .flushTransportQueue(ws);

    assert.equal(sent[0].type, 'output');
    assert.equal(sent[0].data, 'queued-output');
    assert.equal(sent[1].type, 'session:exited');
  } finally {
    router.destroy();
  }
});

test('PERF-BGSTAB-010 atomic authority promotion preserves current identity', async () => {
  const signature = 'PERF-BGSTAB-010 default authority publication must preserve current identity and bind RuntimeConfigStore';
  const fairness = await import('../benchmarks/terminalFairnessCharacterization.js') as {
    createFairSchedulerRuntimePolicyProfile(runtimeConfig: RuntimeConfigStore): FairSchedulerRuntimePolicyProfile;
    publishFairSchedulerAuthorityGeneration(input: {
      authorityRoot: string;
      clients: readonly number[];
      wanLatencyMs: number;
      wanJitterMs: number;
      wanLossPercent: number;
      seed: number;
      repeats: number;
      samples: number;
      beforeCurrentPointerPromotion?: () => Promise<void>;
    }): Promise<{ generationId: string; generationRoot: string }>;
  };
  const authorityRoot = await mkdtemp(join(tmpdir(), 'buildergate-fair-atomic-authority-'));
  const currentPointerPath = join(authorityRoot, 'current.json');
  const priorPointerBytes = '{"generation_id":"prior"}\n';
  const runtimePolicyProfile = fairness.createFairSchedulerRuntimePolicyProfile(new RuntimeConfigStore(config));
  const benchmark = {
    authorityRoot,
    clients: [1, 2, 8],
    wanLatencyMs: 150,
    wanJitterMs: 20,
    wanLossPercent: 0,
    seed: 20260723,
    repeats: 5,
    samples: 30,
  } as const;
  try {
    await writeFile(currentPointerPath, priorPointerBytes, 'utf8');
    await assert.rejects(
      fairness.publishFairSchedulerAuthorityGeneration({
        ...benchmark,
        beforeCurrentPointerPromotion: async () => {
          throw new Error('interrupt atomic current promotion');
        },
      }),
      /interrupt atomic current promotion/u,
      signature,
    );
    assert.equal(await readFile(currentPointerPath, 'utf8'), priorPointerBytes, signature);

    const published = await fairness.publishFairSchedulerAuthorityGeneration(benchmark);
    const pointer = JSON.parse(await readFile(currentPointerPath, 'utf8')) as {
      generation_id: string;
      publication_generation: string;
      decision_artifact: string;
    };
    const decision = JSON.parse(await readFile(
      join(published.generationRoot, pointer.decision_artifact),
      'utf8',
    )) as { runtimePolicyProfile: unknown };
    assert.equal(pointer.generation_id, published.generationId, signature);
    assert.equal(pointer.publication_generation, published.generationId, signature);
    assert.deepEqual(decision.runtimePolicyProfile, runtimePolicyProfile, signature);
  } finally {
    await rm(authorityRoot, { recursive: true, force: true });
  }
});

test('REL-BGSTAB-012 rejects stale visibility and latches ordered dataGap', () => {
  const signature = 'REL-BGSTAB-012 AC-1/AC-2: stale visibility must not reopen hidden delivery before its ordered dataGap is latched';
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const internals = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
  };
  const sessionId = 'hidden-visibility-session';
  const issued = {
    sessionId,
    connectionId: 'hidden-visibility-connection',
    viewGeneration: 5,
    visibilityGeneration: '5',
    lastDeliveredSeq: '40',
    streamEpoch: '11',
    checkpointEpoch: '9',
    snapshotSeq: '39',
    oldestRetainedSeq: '12',
    retentionPolicyId: 'retained-scrollback:10000',
    expiresAt: Date.now() + 60_000,
  };
  try {
    installIssuedContinuityFixture(router, issued);
    internals.clients.set(ws, {
      clientId: 'hidden-visibility-client',
      connectionId: issued.connectionId,
      reconnectGeneration: 5,
      outputChannel: true,
      isAlive: true,
      subscribedSessions: new Set([sessionId]),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    internals.sessionSubscribers.set(sessionId, new Set([ws]));

    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: '5',
      isVisible: false,
    }));
    router.routeSessionOutput(sessionId, 'unadmitted-visibility-must-not-drop-output');
    assert.equal(
      sent.some(message => (
        message.type === 'terminal-delivery:data-gap' && message.sessionId === sessionId
      )),
      false,
      signature,
    );
    assert.equal(
      sent.some(message => (
        message.type === 'output'
        && message.sessionId === sessionId
        && message.data === 'unadmitted-visibility-must-not-drop-output'
      )),
      true,
      signature,
    );
    sent.length = 0;
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      supportsHiddenDataGapRecovery: true,
    }));
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-checkpoint:negotiate',
      protocolVersion: 1,
      views: [{
        sessionId,
        viewGeneration: issued.viewGeneration,
        queryReplyCapability: 'terminal.query-reply-input.v1',
        parserResponderCapability: 'terminal.parser-responder-disable.v1',
      }],
    }));
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: issued.visibilityGeneration,
      isVisible: false,
    }));
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: '4',
      isVisible: true,
    }));
    router.routeSessionOutput(sessionId, 'must-not-bypass-hidden-gap');

    const dataGap = sent.find(message => message.type === 'terminal-delivery:data-gap');
    assert.ok(dataGap, signature);
    assert.equal(dataGap.sessionId, sessionId, signature);
    assert.equal(dataGap.visibilityGeneration, '5', signature);
    assert.equal(
      sent.some(message => (
        message.type === 'output'
        && message.sessionId === 'hidden-visibility-session'
      )),
      false,
      signature,
    );
  } finally {
    router.destroy();
  }
});

test('REL-BGSTAB-012 latches one ordered dataGap after authoritative hidden delivery', () => {
  const signature = 'REL-BGSTAB-012 AC-1/AC-2: two client interests must retain their own visibility generations, commit model and facts before one ordered dataGap, and reject stale reopening';
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const { ws: peerWs, sent: peerSent } = createFakeWs();
  const internals = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
  };
  const sessionId = 'rel012-authoritative-hidden-session';
  const issued = {
    sessionId,
    connectionId: 'rel012-authoritative-hidden-connection',
    viewGeneration: 5,
    visibilityGeneration: '5',
    lastDeliveredSeq: '40',
    streamEpoch: '11',
    checkpointEpoch: '9',
    snapshotSeq: '39',
    oldestRetainedSeq: '12',
    retentionPolicyId: 'retained-scrollback:10000',
    expiresAt: Date.now() + 60_000,
  };
  try {
    router.installTerminalAuthorityHooks({
      queryReplyIngress: { handle: () => ({ handled: false, accepted: false }) } as never,
      onClientFrame: () => false,
      onTopologyChanged: () => undefined,
      readViewAuthorityStreamEpoch: () => issued.streamEpoch,
      readFreshAuthoritativeCheckpoint: () => ({
        continuity: issued,
        fullCheckpoint: {
          streamEpoch: issued.streamEpoch,
          checkpointEpoch: issued.checkpointEpoch,
          snapshotSeq: issued.snapshotSeq,
          oldestRetainedSeq: issued.oldestRetainedSeq,
          retentionPolicyId: issued.retentionPolicyId,
          geometry: { cols: 80, rows: 24 },
          modes: { bracketedPasteMode: true },
          chunks: [{
            sequence: 0,
            chunkIndex: 0,
            chunkCount: 1,
            encoding: 'base64',
            data: 'YQ==',
            encodedBytes: 1,
          }],
          digest: {
            algorithm: 'sha256',
            hex: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
          },
          parserTail: { encoding: 'base64', data: '', encodedBytes: 0 },
          tailOnly: false,
        },
      }),
    });
    internals.clients.set(ws, {
      clientId: 'rel012-authoritative-hidden-client',
      connectionId: issued.connectionId,
      reconnectGeneration: 5,
      outputChannel: true,
      isAlive: true,
      subscribedSessions: new Set([sessionId]),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    internals.clients.set(peerWs, {
      clientId: 'rel012-peer-interest-client',
      connectionId: 'rel012-peer-interest-connection',
      reconnectGeneration: 9,
      outputChannel: true,
      isAlive: true,
      subscribedSessions: new Set([sessionId]),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    internals.sessionSubscribers.set(sessionId, new Set([ws, peerWs]));

    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: '5',
      isVisible: false,
      deliveryInterestRefCount: 2,
    }));
    router.routeSessionOutput(sessionId, 'unadmitted-visibility-must-not-drop-output');
    assert.equal(
      sent.some(message => (
        message.type === 'terminal-delivery:data-gap' && message.sessionId === sessionId
      )),
      false,
      signature,
    );
    assert.equal(
      sent.some(message => (
        message.type === 'output'
        && message.sessionId === sessionId
        && message.data === 'unadmitted-visibility-must-not-drop-output'
      )),
      true,
      signature,
    );
    sent.length = 0;
    peerSent.length = 0;
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      supportsHiddenDataGapRecovery: true,
    }));
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-checkpoint:negotiate',
      protocolVersion: 1,
      views: [{
        sessionId,
        viewGeneration: issued.viewGeneration,
        queryReplyCapability: 'terminal.query-reply-input.v1',
        parserResponderCapability: 'terminal.parser-responder-disable.v1',
      }],
    }));
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: issued.visibilityGeneration,
      isVisible: false,
      deliveryInterestRefCount: 2,
    }));
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: '4',
      isVisible: true,
      deliveryInterestRefCount: 2,
    }));
    router.routeSessionOutput(sessionId, 'authoritative-hidden-tail');

    const dataGaps = sent.filter(message => message.type === 'terminal-delivery:data-gap');
    assert.equal(dataGaps.length, 1, signature);
    const dataGap = dataGaps[0];
    assert.equal(dataGap?.sessionId, sessionId, signature);
    assert.deepEqual({
      visibilityGeneration: dataGap?.visibilityGeneration,
      deliveryInterestRefCount: dataGap?.deliveryInterestRefCount,
      authoritativeModelCommitted: dataGap?.authoritativeModelCommitted,
      terminalFactsCommitted: dataGap?.terminalFactsCommitted,
    }, {
      visibilityGeneration: '5',
      deliveryInterestRefCount: 2,
      authoritativeModelCommitted: true,
      terminalFactsCommitted: true,
    }, signature);
    assert.equal(
      sent.some(message => (
        message.type === 'output'
        && message.sessionId === sessionId
      )),
      false,
      signature,
    );
    assert.equal(
      (dataGap as Record<string, unknown> | undefined)?.authoritativeModelCommitted,
      true,
      signature,
    );
    assert.equal(
      peerSent.some(message => (
        message.type === 'output'
        && message.sessionId === 'rel012-authoritative-hidden-session'
        && message.data === 'authoritative-hidden-tail'
      )),
      true,
      signature,
    );

    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: '6',
      isVisible: true,
      deliveryInterestRefCount: 1,
    }));
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: '5',
      isVisible: false,
      deliveryInterestRefCount: 1,
    }));
    router.routeSessionOutput(sessionId, 'post-committed-gap-output');
    const resumedOutputIndex = sent.findIndex(message => (
      message.type === 'output'
      && message.sessionId === sessionId
      && message.data === 'post-committed-gap-output'
    ));
    assert.ok(resumedOutputIndex > sent.indexOf(dataGap!), signature);
  } finally {
    router.destroy();
  }
});

test('REL-BGSTAB-012 settles revoked delivery interest exactly once without pausing producer', () => {
  const signature = 'REL-BGSTAB-012 AC-5/AC-7: checkpoint start must settle queued, in-flight, late, and invalidated ledger frames exactly once while releasing only matching post-snapshot output';
  const router = createFairRouter();
  const { ws, sent, flushNextSendCallback } = createFakeWs({ deferSendCallbacks: true });
  const internals = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    handleDisconnect(socket: typeof ws): void;
  };
  try {
    internals.clients.set(ws, {
      clientId: 'rel012-revoked-interest-client',
      connectionId: 'rel012-revoked-interest-connection',
      reconnectGeneration: 5,
      outputChannel: true,
      isAlive: true,
      subscribedSessions: new Set(['rel012-revoked-interest-session']),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    internals.sessionSubscribers.set('rel012-revoked-interest-session', new Set([ws]));

    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability', protocolVersion: 1, supportsHiddenDataGapRecovery: true,
    }));
    flushNextSendCallback();
    router.routeSessionOutput('rel012-revoked-interest-session', 'queued-before-checkpoint');
    router.routeSessionOutput('rel012-revoked-interest-session', 'inflight-before-checkpoint');
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:checkpoint-start',
      sessionId: 'rel012-revoked-interest-session',
      connectionEpoch: 'rel012-revoked-interest-connection',
      snapshotSeq: 2,
      checkpointEpoch: '1',
    }));
    router.routeSessionOutput('rel012-revoked-interest-session', 'late-before-invalidation');
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:checkpoint-invalidate',
      sessionId: 'rel012-revoked-interest-session',
      connectionEpoch: 'rel012-revoked-interest-connection',
      snapshotSeq: 2,
      checkpointEpoch: '1',
    }));
    flushNextSendCallback();
    flushNextSendCallback();
    router.routeSessionOutput('rel012-revoked-interest-session', 'post-snapshot-matching-output');

    const settlements = sent.filter(message => message.type === 'terminal-delivery:checkpoint-ledger-settled');
    assert.deepEqual(settlements.map(message => ({
      sessionId: message.sessionId,
      checkpointEpoch: message.checkpointEpoch,
      settledThroughSeq: message.settledThroughSeq,
      queued: message.queued,
      inFlight: message.inFlight,
      late: message.late,
      invalidated: message.invalidated,
    })), [{
      sessionId: 'rel012-revoked-interest-session',
      checkpointEpoch: '1',
      settledThroughSeq: 2,
      queued: 1,
      inFlight: 1,
      late: 1,
      invalidated: 1,
    }], signature);
    assert.deepEqual(
      sent.filter(message => message.type === 'output').map(message => message.data),
      ['queued-before-checkpoint', 'post-snapshot-matching-output'],
      signature,
    );
    assert.equal(internals.sessionSubscribers.get('rel012-revoked-interest-session')?.has(ws) ?? false, true, signature);
  } finally {
    router.destroy();
  }
});

function createStaleVisibilityHarness() {
  // The capability admission that installs the scheduler is covered by the tests above; this
  // fixture starts after it, with a visibility entry the socket recorded while it was hidden.
  const router = createRouter(undefined, 'safe-send-enforce', {
    seq: 7,
    cols: 120,
    rows: 40,
    data: 'snapshot',
    truncated: false,
    generatedAt: 1,
    health: 'healthy',
    authorityEpoch: 'authority-7',
    authorityRevision: 7,
  }, RECOVERY_BUDGET_WS_LIMITS);
  const socket = createFakeWs();
  const sessionId = 'visibility-resubscribe-session';
  const connectionEpoch = 'visibility-resubscribe-epoch';
  const internals = router as unknown as {
    handleMessage(target: typeof socket.ws, raw: string): void;
    createFairDeliveryScheduler(target: typeof socket.ws, epoch: string): ReturnType<typeof createFairTerminalDeliveryScheduler>;
    fairDeliverySchedulers: Map<typeof socket.ws, {
      connectionEpoch: string;
      scheduler: ReturnType<typeof createFairTerminalDeliveryScheduler>;
    }>;
    terminalDeliveryVisibilityBySocket: Map<typeof socket.ws, Map<string, Record<string, unknown>>>;
  };
  const ensureFairScheduler = (): void => {
    if (internals.fairDeliverySchedulers.has(socket.ws)) return;
    internals.fairDeliverySchedulers.set(socket.ws, {
      connectionEpoch,
      scheduler: internals.createFairDeliveryScheduler(socket.ws, connectionEpoch),
    });
  };
  subscribeForTest(router, socket.ws, 'visibility-resubscribe-client', [sessionId]);
  ensureFairScheduler();
  internals.terminalDeliveryVisibilityBySocket.set(socket.ws, new Map([[sessionId, {
    visibilityGeneration: 5n,
    visibilityGenerationWire: '5',
    isVisible: false,
    deliveryInterestRefCount: 1,
    dataGapLatched: false,
  }]]));
  return {
    router,
    socket,
    sessionId,
    internals,
    ensureFairScheduler,
    wasDelivered: (data: string): boolean => socket.sent.some(message => (
      message.type === 'output' && message.sessionId === sessionId && message.data === data
    )),
  };
}

// @req REL-BGSTAB-012
test('REL-BGSTAB-012 AC-10: unsubscribe removes the delivery visibility entry of that socket for that session', () => {
  const h = createStaleVisibilityHarness();
  try {
    h.internals.terminalDeliveryVisibilityBySocket.get(h.socket.ws)!.set('still-subscribed-session', {
      visibilityGeneration: 6n,
      visibilityGenerationWire: '6',
      isVisible: false,
      deliveryInterestRefCount: 1,
      dataGapLatched: false,
    });

    h.internals.handleMessage(h.socket.ws, JSON.stringify({ type: 'unsubscribe', sessionIds: [h.sessionId] }));

    const remaining = [...(h.internals.terminalDeliveryVisibilityBySocket.get(h.socket.ws)?.keys() ?? [])];
    assert.deepEqual(remaining, ['still-subscribed-session'],
      'REL-BGSTAB-012 AC-10: only the unsubscribed session loses its visibility entry');
  } finally {
    h.router.destroy();
  }
});

test('REL-BGSTAB-012 AC-10: unsubscribe on a split output socket removes the entry its control socket holds', () => {
  const h = createStaleVisibilityHarness();
  const output = createFakeWs();
  const internals = h.router as unknown as {
    clients: Map<typeof output.ws, Record<string, unknown>>;
    splitSocketGroups: Map<typeof output.ws, Record<string, unknown>>;
  };
  try {
    internals.clients.set(output.ws, {
      clientId: 'visibility-resubscribe-client',
      connectionId: 'connection-visibility-resubscribe-client',
      channelRole: 'output',
      isAlive: true,
      subscribedSessions: new Set([h.sessionId]),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    internals.splitSocketGroups.set(output.ws, {
      clientGroupId: 'visibility-resubscribe-group',
      connectionId: 'connection-visibility-resubscribe-client',
      pairToken: 'pair',
      pairTokenExpiresAt: Date.now() + 60_000,
      mode: 'split',
      control: h.socket.ws,
      output: output.ws,
    });

    h.internals.handleMessage(output.ws, JSON.stringify({ type: 'unsubscribe', sessionIds: [h.sessionId] }));

    assert.equal(h.internals.terminalDeliveryVisibilityBySocket.get(h.socket.ws)?.has(h.sessionId) ?? false, false,
      'REL-BGSTAB-012 AC-10: the control socket of the pair must not keep the entry');
  } finally {
    h.router.destroy();
  }
});

test('REL-BGSTAB-012 AC-10: a later subscribe to the same session does not withhold output for the earlier isVisible:false', () => {
  const h = createStaleVisibilityHarness();
  try {
    h.router.routeSessionOutput(h.sessionId, 'withheld-while-hidden');
    assert.equal(h.wasDelivered('withheld-while-hidden'), false,
      'precondition: the recorded isVisible:false withholds output of the first subscription');

    h.internals.handleMessage(h.socket.ws, JSON.stringify({ type: 'unsubscribe', sessionIds: [h.sessionId] }));
    h.socket.sent.length = 0;
    h.internals.handleMessage(h.socket.ws, JSON.stringify({ type: 'subscribe', sessionIds: [h.sessionId] }));
    const snapshot = h.socket.sent.find(message => (
      message.type === 'screen-snapshot' && message.sessionId === h.sessionId
    ));
    assert.ok(snapshot, 'precondition: the new subscription starts with its recovery snapshot');
    h.internals.handleMessage(h.socket.ws, JSON.stringify({
      type: 'screen-snapshot:ready', sessionId: h.sessionId, replayToken: snapshot.replayToken,
    }));
    // The fair path must be live for the hold to apply at all, so the assertion below cannot pass
    // because the scheduler was released by the unsubscribe.
    h.ensureFairScheduler();
    const fair = h.internals.fairDeliverySchedulers.get(h.socket.ws)!;
    assert.equal(fair.scheduler.getFallbackReason({ connectionEpoch: fair.connectionEpoch, sessionId: h.sessionId }), undefined,
      'precondition: fair delivery is active for the new subscription');

    h.router.routeSessionOutput(h.sessionId, 'delivered-after-resubscribe');

    assert.equal(h.wasDelivered('delivered-after-resubscribe'), true,
      'REL-BGSTAB-012 AC-10: the new subscription must not see the earlier isVisible value');
    assert.equal(
      h.socket.sent.some(message => message.type === 'terminal-checkpoint:fresh-checkpoint-required'),
      false,
      'REL-BGSTAB-012 AC-10: no hidden-view recovery may start for a view that never said it is hidden',
    );
  } finally {
    h.router.destroy();
  }
});

test('REL-BGSTAB-012 AC-11: a visibility message the server drops records no generation, so the same generation is accepted after the view negotiation', () => {
  const router = createRouter();
  const { ws } = createFakeWs();
  const sessionId = 'visibility-resend-session';
  const issued = {
    sessionId,
    connectionId: 'visibility-resend-connection',
    viewGeneration: 5,
    visibilityGeneration: '5',
    lastDeliveredSeq: '40',
    streamEpoch: '11',
    checkpointEpoch: '9',
    snapshotSeq: '39',
    oldestRetainedSeq: '12',
    retentionPolicyId: 'retained-scrollback:10000',
    expiresAt: Date.now() + 60_000,
  };
  const internals = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
    createFairDeliveryScheduler(target: typeof ws, epoch: string): ReturnType<typeof createFairTerminalDeliveryScheduler>;
    fairDeliverySchedulers: Map<typeof ws, {
      connectionEpoch: string;
      scheduler: ReturnType<typeof createFairTerminalDeliveryScheduler>;
    }>;
    terminalDeliveryVisibilityBySocket: Map<typeof ws, Map<string, Record<string, unknown>>>;
  };
  const subscribedSessions = new Set<string>();
  const sendVisibility = (): void => internals.handleMessage(ws, JSON.stringify({
    type: 'terminal-delivery:visibility',
    sessionId,
    visibilityGeneration: '5',
    isVisible: false,
  }));
  const recorded = () => internals.terminalDeliveryVisibilityBySocket.get(ws)?.get(sessionId);
  try {
    installIssuedContinuityFixture(router, issued);
    internals.clients.set(ws, {
      clientId: 'visibility-resend-client',
      connectionId: issued.connectionId,
      reconnectGeneration: 5,
      outputChannel: true,
      isAlive: true,
      subscribedSessions,
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    internals.fairDeliverySchedulers.set(ws, {
      connectionEpoch: 'visibility-resend-epoch',
      scheduler: internals.createFairDeliveryScheduler(ws, 'visibility-resend-epoch'),
    });

    sendVisibility();
    assert.equal(recorded(), undefined, 'a message before the subscribe must record nothing');

    subscribedSessions.add(sessionId);
    internals.sessionSubscribers.set(sessionId, new Set([ws]));
    sendVisibility();
    assert.equal(recorded(), undefined, 'a message before the view negotiation must record nothing');

    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-checkpoint:negotiate',
      protocolVersion: 1,
      views: [{
        sessionId,
        viewGeneration: issued.viewGeneration,
        queryReplyCapability: 'terminal.query-reply-input.v1',
        parserResponderCapability: 'terminal.parser-responder-disable.v1',
      }],
    }));
    sendVisibility();
    assert.equal(recorded()?.visibilityGenerationWire, '5',
      'REL-BGSTAB-012 AC-11: the resent message with the same generation replaces the dropped one');
    assert.equal(recorded()?.isVisible, false);
  } finally {
    router.destroy();
  }
});

function installIssuedContinuityFixture(router: WsRouter, issued: TerminalAuthorityContinuityRecord): void {
  router.installTerminalAuthorityHooks({
    queryReplyIngress: { handle: () => ({ handled: false, accepted: false }) } as never,
    onClientFrame: () => false,
    onTopologyChanged: () => undefined,
    readViewAuthorityStreamEpoch: () => issued.streamEpoch,
    readFreshAuthoritativeCheckpoint: () => ({
      continuity: issued,
      fullCheckpoint: {
        streamEpoch: issued.streamEpoch,
        checkpointEpoch: issued.checkpointEpoch,
        snapshotSeq: issued.snapshotSeq,
        oldestRetainedSeq: issued.oldestRetainedSeq,
        retentionPolicyId: issued.retentionPolicyId,
        geometry: { cols: 80, rows: 24 },
        modes: { bracketedPasteMode: true },
        chunks: [{
          sequence: 0,
          chunkIndex: 0,
          chunkCount: 1,
          encoding: 'base64',
          data: 'YQ==',
          encodedBytes: 1,
        }],
        digest: {
          algorithm: 'sha256',
          hex: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
        },
        parserTail: { encoding: 'base64', data: '', encodedBytes: 0 },
        tailOnly: false,
      },
    }),
  });
}

test('REL-BGSTAB-012 binds dataGap to issued continuity and current hidden view', () => {
  const signature = 'REL-BGSTAB-012 AC-3: an ordered hidden dataGap is bound to the negotiated current browser view and server-issued continuity, while an identity mismatch emits no marker and requires authoritative recovery';
  const router = createFairRouter();
  const { ws, sent } = createFakeWs();
  const internals = router as unknown as {
    clients: Map<typeof ws, Record<string, unknown>>;
    sessionSubscribers: Map<string, Set<typeof ws>>;
    handleMessage(socket: typeof ws, raw: string): void;
  };
  const sessionId = 'rel012-issued-continuity-session';
  const issued = {
    sessionId,
    connectionId: 'rel012-issued-continuity-connection',
    viewGeneration: 7,
    visibilityGeneration: '5',
    lastDeliveredSeq: '41',
    streamEpoch: '11',
    checkpointEpoch: '9',
    snapshotSeq: '40',
    oldestRetainedSeq: '12',
    retentionPolicyId: 'retained-scrollback:10000',
    expiresAt: Date.now() + 60_000,
  };
  try {
    router.installTerminalAuthorityHooks({
      queryReplyIngress: { handle: () => ({ handled: false, accepted: false }) } as never,
      onClientFrame: () => false,
      onTopologyChanged: () => undefined,
      readViewAuthorityStreamEpoch: () => issued.streamEpoch,
      readFreshAuthoritativeCheckpoint: () => ({
        continuity: issued,
        fullCheckpoint: {
          streamEpoch: issued.streamEpoch,
          checkpointEpoch: issued.checkpointEpoch,
          snapshotSeq: issued.snapshotSeq,
          oldestRetainedSeq: issued.oldestRetainedSeq,
          retentionPolicyId: issued.retentionPolicyId,
          geometry: { cols: 80, rows: 24 },
          modes: { bracketedPasteMode: true },
          chunks: [{
            sequence: 0,
            chunkIndex: 0,
            chunkCount: 1,
            encoding: 'base64',
            data: 'YQ==',
            encodedBytes: 1,
          }],
          digest: {
            algorithm: 'sha256',
            hex: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
          },
          parserTail: { encoding: 'base64', data: '', encodedBytes: 0 },
          tailOnly: false,
        },
      }),
    });
    internals.clients.set(ws, {
      clientId: 'rel012-issued-continuity-client',
      connectionId: issued.connectionId,
      reconnectGeneration: 5,
      outputChannel: true,
      isAlive: true,
      subscribedSessions: new Set([sessionId]),
      replayPendingSessions: new Map(),
      screenRepairPendingSessions: new Map(),
    });
    internals.sessionSubscribers.set(sessionId, new Set([ws]));

    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      supportsHiddenDataGapRecovery: true,
    }));
    assert.deepEqual(sent.at(-1), {
      type: 'terminal-delivery:capability',
      protocolVersion: 1,
      accepted: true,
      connectionEpoch: issued.connectionId,
    }, signature);
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-checkpoint:negotiate',
      protocolVersion: 1,
      views: [{
        sessionId,
        viewGeneration: issued.viewGeneration,
        queryReplyCapability: 'terminal.query-reply-input.v1',
        parserResponderCapability: 'terminal.parser-responder-disable.v1',
      }],
    }));
    const registeredCurrentView = (
      internals.clients.get(ws)?.terminalAuthorityViewRegistrations as Map<string, Record<string, unknown>> | undefined
    )?.get(sessionId);
    assert.deepEqual({
      viewGeneration: registeredCurrentView?.viewGeneration,
      authorityStreamEpoch: registeredCurrentView?.authorityStreamEpoch,
    }, {
      viewGeneration: issued.viewGeneration,
      authorityStreamEpoch: issued.streamEpoch,
    }, signature);
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: issued.visibilityGeneration,
      isVisible: false,
      deliveryInterestRefCount: 1,
    }));
    router.routeSessionOutput(sessionId, 'hidden-output-with-issued-continuity');

    const dataGap = sent.find(message => message.type === 'terminal-delivery:data-gap');
    assert.deepEqual({
      sessionId: dataGap?.sessionId,
      connectionId: dataGap?.connectionId,
      viewGeneration: dataGap?.viewGeneration,
      visibilityGeneration: dataGap?.visibilityGeneration,
      lastDeliveredSeq: dataGap?.lastDeliveredSeq,
      streamEpoch: dataGap?.streamEpoch,
      checkpointEpoch: dataGap?.checkpointEpoch,
      snapshotSeq: dataGap?.snapshotSeq,
      oldestRetainedSeq: dataGap?.oldestRetainedSeq,
      retentionPolicyId: dataGap?.retentionPolicyId,
      continuityAuthority: dataGap?.continuityAuthority,
    }, {
      sessionId,
      connectionId: issued.connectionId,
      viewGeneration: issued.viewGeneration,
      visibilityGeneration: issued.visibilityGeneration,
      lastDeliveredSeq: issued.lastDeliveredSeq,
      streamEpoch: issued.streamEpoch,
      checkpointEpoch: issued.checkpointEpoch,
      snapshotSeq: issued.snapshotSeq,
      oldestRetainedSeq: issued.oldestRetainedSeq,
      retentionPolicyId: issued.retentionPolicyId,
      continuityAuthority: 'server-issued',
    }, signature);

    issued.visibilityGeneration = '6';
    issued.lastDeliveredSeq = '';
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: issued.visibilityGeneration,
      isVisible: false,
      deliveryInterestRefCount: 1,
    }));
    router.routeSessionOutput(sessionId, 'hidden-output-without-server-last-delivered-seq');
    assert.equal(
      sent.filter(message => message.type === 'terminal-delivery:data-gap').length,
      1,
      signature,
    );
    const missingServerSequenceRecovery = sent.at(-1);
    assert.deepEqual({
      type: missingServerSequenceRecovery?.type,
      sessionId: missingServerSequenceRecovery?.sessionId,
      reason: missingServerSequenceRecovery?.reason,
    }, {
      type: 'terminal-checkpoint:fresh-checkpoint-required',
      sessionId,
      reason: 'continuity-identity-mismatch',
    }, signature);

    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-checkpoint:negotiate',
      protocolVersion: 1,
      views: [{
        sessionId,
        viewGeneration: issued.viewGeneration + 1,
        queryReplyCapability: 'terminal.query-reply-input.v1',
        parserResponderCapability: 'terminal.parser-responder-disable.v1',
      }],
    }));
    internals.handleMessage(ws, JSON.stringify({
      type: 'terminal-delivery:visibility',
      sessionId,
      visibilityGeneration: '7',
      isVisible: false,
      deliveryInterestRefCount: 1,
    }));
    router.routeSessionOutput(sessionId, 'hidden-output-with-stale-issued-continuity');
    assert.equal(
      sent.filter(message => message.type === 'terminal-delivery:data-gap').length,
      1,
      signature,
    );
    const mismatchRecovery = sent.at(-1);
    assert.deepEqual({
      type: mismatchRecovery?.type,
      sessionId: mismatchRecovery?.sessionId,
      reason: mismatchRecovery?.reason,
      checkpointAuthority: mismatchRecovery?.checkpointAuthority,
      fullCheckpointRetentionPolicyId: (
        mismatchRecovery?.fullCheckpoint as Record<string, unknown> | undefined
      )?.retentionPolicyId,
    }, {
      type: 'terminal-checkpoint:fresh-checkpoint-required',
      sessionId,
      reason: 'continuity-identity-mismatch',
      checkpointAuthority: 'server-full-retained-state',
      fullCheckpointRetentionPolicyId: issued.retentionPolicyId,
    }, signature);
  } finally {
    router.destroy();
  }
});
