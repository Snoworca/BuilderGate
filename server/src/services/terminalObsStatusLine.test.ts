import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatTerminalObsStatus } from './terminalObsStatusLine.js';

function bigSnapshot() {
  const sessions = {
    totalSessions: 42,
    healthySessions: 40,
    degradedSessions: 2,
    eventLoopDelay: { mean: 12.345678, p99: 87.654321 },
    processCpuPercentOfOneCore: 3.2,
    memory: {
      process: { rssMB: 512.3456, heapUsedMB: 210.987, heapTotalMB: 300, externalMB: 10, arrayBuffersMB: 4 },
      sessions: { terminalBufferMB: 100, keptOutputMB: 1, snapshotCacheMB: 2, degradedReplayMB: 0, retainedRecords: 9, retainedFacts: 9, oscLinkEntries: 0 },
      largestSessions: Array.from({ length: 200 }, (_, i) => ({ sessionId: `session-${i}-${'x'.repeat(30)}`, cols: 120, bufferLines: 10000, estimatedMB: 3.5 })),
    },
  };
  const ws = {
    connectedClients: 7,
    subscribedSessionCount: 40,
    recentReplayEvents: Array.from({ length: 300 }, (_, i) => ({ type: 'replay', sessionId: `session-${i}`, detail: 'y'.repeat(40) })),
  };
  return { sessions, ws };
}

test('OBS-BGSTAB-013 AC-1: with diagnostics off the status line is a summary under 1 KB', () => {
  const snapshot = bigSnapshot();
  assert.ok(JSON.stringify(snapshot).length > 20_000, 'the full snapshot is large');
  const line = formatTerminalObsStatus(snapshot, false);
  assert.ok(Buffer.byteLength(`[TerminalObs] ${line}`) < 1024, `summary is ${Buffer.byteLength(line)} bytes`);
  const parsed = JSON.parse(line);
  assert.equal(parsed.sessions, 42);
  assert.equal(parsed.degradedSessions, 2);
  assert.equal(parsed.wsClients, 7);
  assert.equal(parsed.rssMB, 512.3);
  assert.equal(parsed.heapUsedMB, 211);
  assert.deepEqual(parsed.eventLoopDelayMs, { mean: 12.3, p99: 87.7 });
  assert.equal(line.includes('largestSessions'), false);
  assert.equal(line.includes('recentReplayEvents'), false);
});

test('OBS-BGSTAB-013 AC-2: with diagnostics on the status line keeps the full detail', () => {
  const snapshot = bigSnapshot();
  const line = formatTerminalObsStatus(snapshot, true);
  assert.equal(line, JSON.stringify({ sessions: snapshot.sessions, ws: snapshot.ws }));
  assert.ok(line.includes('largestSessions'));
});
