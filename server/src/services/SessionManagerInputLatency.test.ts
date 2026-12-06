// OBS-BGSTAB-012 AC-2 (#327): SessionManager feeds the input latency telemetry from the
// real write and output paths.
import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionManager } from './SessionManager.js';
import { InputLatencyTelemetry } from './inputLatencyTelemetry.js';

function createHarness() {
  let now = 5_000;
  let failNextWrite = false;
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: () => now, eventLoopDelay: null });
  let emitOutput: (data: string) => void = () => {};
  const manager = new SessionManager({
    pty: {
      termName: 'xterm-256color',
      defaultCols: 80,
      defaultRows: 24,
      useConpty: true,
      scrollbackLines: 1000,
      maxSnapshotBytes: 16,
      shell: 'bash',
    },
    session: { idleDelayMs: 40, runningDelayMs: 30 },
  } as never, {
    platform: 'linux',
    inputLatencyTelemetry: telemetry,
    spawnPty: ((spawnShell: string, _args: string[], ptyOptions: { cols?: number; rows?: number }) => ({
      pid: 1,
      cols: ptyOptions.cols ?? 80,
      rows: ptyOptions.rows ?? 24,
      process: spawnShell,
      handleFlowControl: false,
      onData(listener: (data: string) => void) { emitOutput = listener; return { dispose() {} }; },
      onExit() { return { dispose() {} }; },
      write() {
        now += 3;
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error('pty gone');
        }
      },
      resize() {},
      kill() {},
    })) as never,
  } as never);
  (manager as unknown as { isCommandAvailable: (cmd: string) => boolean }).isCommandAvailable = cmd => cmd === 'bash' || cmd === 'sh';
  const session = manager.createSession('input latency', 'bash', process.cwd());
  // FR-BGSTAB-045: the keys timed here are typed after the cwd hook, so nothing is held.
  const internals = manager as unknown as { sessions: Map<string, unknown>; typePendingCwdHook(data: unknown): void };
  internals.typePendingCwdHook(internals.sessions.get(session.id));
  return {
    manager,
    id: session.id,
    telemetry,
    advance(ms: number) { now += ms; },
    failNextWrite() { failNextWrite = true; },
    output(data: string) { emitOutput(data); },
  };
}

test('OBS-BGSTAB-012 AC-2: a written key and the next PTY output are timed', () => {
  const harness = createHarness();
  try {
    harness.telemetry.drain();
    assert.equal(harness.manager.writeInputDetailed(harness.id, 'a').ok, true);
    harness.advance(40);
    harness.output('a');
    const line = harness.telemetry.drain();
    assert.equal(line.ptyWriteMs.count, 1);
    assert.equal(line.ptyWriteMs.max, 3);
    assert.equal(line.nextOutputMs.count, 1);
    assert.equal(line.nextOutputMs.max, 43);
  } finally {
    harness.manager.deleteSession(harness.id);
  }
});

test('OBS-BGSTAB-012 AC-2: a write that fails is not counted', () => {
  const harness = createHarness();
  try {
    harness.telemetry.drain();
    harness.failNextWrite();
    assert.equal(harness.manager.writeInputDetailed(harness.id, 'a').ok, false);
    harness.output('prompt');
    const line = harness.telemetry.drain();
    assert.equal(line.ptyWriteMs.count, 0);
    assert.equal(line.nextOutputMs.count, 0);
  } finally {
    harness.manager.deleteSession(harness.id);
  }
});

test('OBS-BGSTAB-012 AC-2: a key with no output for over a second is counted, not charged to the next output', () => {
  const harness = createHarness();
  try {
    harness.telemetry.drain();
    assert.equal(harness.manager.writeInput(harness.id, 'secret'), true);
    harness.advance(2_000);
    assert.equal(harness.manager.writeInputDetailed(harness.id, 'p').ok, true);
    harness.advance(10);
    harness.output('p');
    const line = harness.telemetry.drain();
    assert.equal(line.injectedInputs, 1, 'writeInput is the injected path (MCP, agents, restore)');
    assert.equal(line.inputWithoutOutput, 0, 'injected input starts no wait');
    assert.equal(line.nextOutputMs.max, 13);
    assert.equal(line.matchedEchoMs.max, 13);

    assert.equal(harness.manager.writeInputDetailed(harness.id, 'a').ok, true);
    harness.advance(1_500);
    assert.equal(harness.manager.writeInputDetailed(harness.id, '\r').ok, true);
    harness.advance(20);
    harness.output('\r\n');
    const next = harness.telemetry.drain();
    assert.equal(next.inputWithoutOutput, 1);
    assert.equal(next.nextOutputMs.max, 23);
  } finally {
    harness.manager.deleteSession(harness.id);
  }
});

test('OBS-BGSTAB-012 AC-2: output from a deleted session records nothing', () => {
  const harness = createHarness();
  harness.telemetry.drain();
  assert.equal(harness.manager.writeInputDetailed(harness.id, 'a').ok, true);
  harness.manager.deleteSession(harness.id);
  harness.advance(30);
  harness.output('a'); // a late chunk from the closed PTY
  const line = harness.telemetry.drain();
  assert.equal(line.ptyWriteMs.count, 1);
  assert.equal(line.nextOutputMs.count, 0);
  assert.equal(line.matchedEchoMs.count, 0);
});
