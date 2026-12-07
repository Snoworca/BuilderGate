import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '../types/index.js';
import {
  createHeadlessTerminalState,
  disposeHeadlessTerminal,
} from '../utils/headlessTerminal.js';
import { createCloseSignal } from '../utils/closeSignal.js';
import { SessionManager } from './SessionManager.js';

/**
 * #385 HIGH-1. Terminal-authority output is sent one frame at a time, each waiting for
 * the previous send callback (`TerminalAuthorityController` `terminalDeliverySettlementChain`).
 * An output is written into the headless model before its frame is queued, so while
 * output flows, outputs that are already in the model wait in that chain. A reload's
 * atomic snapshot holds them, and their frames go to the new view after the snapshot.
 * Those frames carry a sourceSeq and no screenSeq, so the snapshot has to say, in
 * sourceSeq terms, how far it reaches.
 *
 * The sourceSeq an output is sent with is the one reserved for it when it was queued
 * (`queueAcceptedHeadlessOutput`: the controller record and `reservedSourceSeq` come
 * from the same reservation). Without a controller the same value reaches
 * `routeSessionOutput`, which is what this harness records.
 */

interface RoutedOutput {
  data: string;
  sourceSeq: string | undefined;
}

function createHarness(options: { maxSnapshotBytes?: number } = {}) {
  const manager = new SessionManager({
    pty: {
      termName: 'xterm-256color',
      defaultCols: 24,
      defaultRows: 4,
      useConpty: false,
      scrollbackLines: 100,
      maxSnapshotBytes: options.maxSnapshotBytes ?? 64 * 1024,
      shell: 'auto',
    },
    session: { idleDelayMs: 200 },
  }, {
    platform: 'linux',
    execFileSyncFn: (() => Buffer.from('')) as any,
  });
  const routed: RoutedOutput[] = [];
  const router = new Proxy({}, {
    get(_target, property) {
      if (property === 'routeSessionOutput') {
        return (_sessionId: string, data: string, _screenSeq?: number, authority?: { sourceSeq?: string }) => {
          routed.push({ data, sourceSeq: authority?.sourceSeq });
        };
      }
      return () => undefined;
    },
  });
  manager.setWsRouter(router as never);
  const headless = createHeadlessTerminalState({ cols: 24, rows: 4, scrollbackLines: 100 });
  const session: Session = {
    id: `source-coverage-${Math.random().toString(36).slice(2)}`,
    name: 'Snapshot source coverage harness',
    status: 'idle',
    createdAt: new Date(),
    lastActiveAt: new Date(),
    sortOrder: 0,
  };
  const closeSignal = createCloseSignal();
  const sessionData = {
    session,
    pty: { resize() {}, kill() {}, write() {}, pid: 1 } as never,
    finalized: false,
    idleTimer: null,
    headless,
    headlessHealth: 'healthy',
    headlessWriteChain: Promise.resolve(),
    headlessCloseSignal: closeSignal,
    pendingHeadlessWrites: 0,
    headlessApplyInFlight: 0,
    nextTerminalAuthoritySourceSeq: 0n,
    cols: 24,
    rows: 4,
    // Far from the sourceSeq on purpose: the two counters are separate (the reload that
    // found #385 had snapshot seq 1227 next to sourceSeq 1219), and equal starting values
    // would let a snapshot that reports its screenSeq pass for one that reports sourceSeq.
    screenSeq: 500,
    authorityRevision: 0,
    parserComplete: true,
    pendingEscapeTailAnsi: '',
    parserTailOverflow: false,
    snapshotCache: null,
    degradedReplayBuffer: '',
    degradedReplayTruncated: false,
    headlessDegradedPhase: null,
    headlessOutputQueue: (manager as any).createHeadlessOutputQueue(),
    headlessQueueMode: 'bounded',
    pendingHeadlessOutputs: new Map(),
    pendingHeadlessOutputBytes: 0,
    maxPendingHeadlessOutputBytes: 0,
    maxPendingHeadlessOutputChunks: 0,
    nextHeadlessOutputId: 0,
    unsnapshottedOutput: '',
    unsnapshottedOutputTruncated: false,
    initialCwd: process.cwd(),
  };
  (manager as any).sessions.set(session.id, sessionData);
  return {
    manager,
    sessionId: session.id,
    sessionData,
    routed,
    queue(data: string): void {
      (manager as any).queueHeadlessOutput(session.id, sessionData, data);
    },
    async ingest(data: string): Promise<void> {
      (manager as any).queueHeadlessOutput(session.id, sessionData, data);
      await sessionData.headlessWriteChain;
    },
    snapshot(): { ok: boolean; reason?: string; payload?: Record<string, unknown> } {
      return manager.getAtomicRestoreSnapshot(session.id) as never;
    },
    dispose() {
      (manager as any).sessions.delete(session.id);
      closeSignal.close();
      disposeHeadlessTerminal(headless);
    },
  };
}

test('FR-BGSTAB-022 the atomic snapshot names the sourceSeq of the last output it holds', async () => {
  const harness = createHarness();
  try {
    for (const data of ['first\\r\\n', 'second\\r\\n', 'third\\r\\n']) {
      await harness.ingest(data);
      const last = harness.routed.at(-1);
      assert.equal(last?.data, data, 'the output was not delivered, so there is nothing to compare');
      assert.match(String(last?.sourceSeq), /^[1-9][0-9]*$/u, 'the delivered output carried no sourceSeq');
      const snapshot = harness.snapshot();
      assert.equal(snapshot.ok, true, `snapshot refused: ${snapshot.reason}`);
      assert.equal(
        snapshot.payload?.coversThroughSourceSeq,
        last?.sourceSeq,
        'the snapshot does not name the sourceSeq of the last output it holds',
      );
    }
    const sourceSeqs = harness.routed.map(output => BigInt(output.sourceSeq!));
    assert.ok(
      sourceSeqs[0]! < sourceSeqs[1]! && sourceSeqs[1]! < sourceSeqs[2]!,
      'the outputs were not numbered in order, so the comparison above proves nothing',
    );
  } finally {
    harness.dispose();
  }
});

test('FR-BGSTAB-022 an output queued but not yet in the model is not claimed by the snapshot', async () => {
  // The reservation counter runs ahead of the model: a queued output already has its
  // sourceSeq. Claiming it would make the browser skip an output the snapshot lacks.
  const harness = createHarness();
  try {
    await harness.ingest('held\\r\\n');
    const applied = harness.routed.at(-1)?.sourceSeq;
    assert.match(String(applied), /^[1-9][0-9]*$/u);

    harness.queue('queued\\r\\n');
    assert.equal(harness.sessionData.headlessApplyInFlight, 0, 'the queued output is already applying');
    const whileQueued = harness.snapshot();
    assert.equal(whileQueued.ok, true, `snapshot refused: ${whileQueued.reason}`);
    assert.equal(
      whileQueued.payload?.coversThroughSourceSeq,
      applied,
      'the snapshot claimed an output that is only queued',
    );

    await harness.sessionData.headlessWriteChain;
    const queued = harness.routed.at(-1);
    assert.equal(queued?.data, 'queued\\r\\n');
    assert.notEqual(queued?.sourceSeq, applied);
    assert.equal(harness.snapshot().payload?.coversThroughSourceSeq, queued?.sourceSeq);
  } finally {
    harness.dispose();
  }
});

test('FR-BGSTAB-022 a snapshot taken inside an unfinished escape sequence claims no coverage', async () => {
  // The default apply path does not write pendingEscapeTailAnsi to xterm, so the browser
  // screen lacks the start of that sequence. Skipping the output that finishes it would
  // leave its remainder to print as text; sending it twice is the lesser fault.
  const harness = createHarness();
  try {
    await harness.ingest('held\r\n');
    await harness.ingest('\x1b[38;2;255');
    const split = harness.snapshot();
    assert.equal(split.ok, true, `snapshot refused: ${split.reason}`);
    assert.equal(split.payload?.parserComplete, false, 'the ingest did not leave the parser inside a sequence');
    assert.notEqual(split.payload?.pendingEscapeTailAnsi, '');
    assert.equal('coversThroughSourceSeq' in split.payload!, false, 'a split sequence was claimed as covered');
    assert.equal('coversStreamEpoch' in split.payload!, false);

    await harness.ingest(';0;0m');
    const complete = harness.snapshot();
    assert.equal(complete.payload?.parserComplete, true);
    assert.equal(complete.payload?.coversThroughSourceSeq, harness.routed.at(-1)?.sourceSeq);
  } finally {
    harness.dispose();
  }
});

test('FR-BGSTAB-022 the snapshot names the retained stream epoch its coverage is counted in', async () => {
  // sourceSeq starts again in a new retained stream; a coverage without its epoch cannot
  // tell a later stream's output from one the snapshot holds.
  const harness = createHarness();
  try {
    await harness.ingest('held\r\n');
    const retained = harness.manager.getRetainedTerminalAuthorityOrdinal(harness.sessionId);
    assert.match(String(retained?.streamEpoch), /^[0-9]+$/u);
    const snapshot = harness.snapshot();
    assert.equal(snapshot.payload?.coversThroughSourceSeq, retained?.sourceSeq);
    assert.equal(snapshot.payload?.coversStreamEpoch, retained?.streamEpoch);
  } finally {
    harness.dispose();
  }
});

test('FR-BGSTAB-022 a snapshot that could not fit any screen claims no coverage', async () => {
  // Past maxSnapshotBytes the serializer returns no data; the router sends that as a
  // fallback replay, so the browser screen holds none of the covered outputs.
  const harness = createHarness({ maxSnapshotBytes: 8 });
  try {
    await harness.ingest('held output longer than the limit\r\n');
    const empty = harness.snapshot();
    assert.equal(empty.ok, true, `snapshot refused: ${empty.reason}`);
    assert.equal(empty.payload?.truncated, true, 'the limit did not truncate the snapshot');
    assert.equal(empty.payload?.serializedData, '');
    assert.equal('coversThroughSourceSeq' in empty.payload!, false, 'an empty snapshot claimed the outputs it dropped');
    assert.equal('coversStreamEpoch' in empty.payload!, false);
  } finally {
    harness.dispose();
  }
});
