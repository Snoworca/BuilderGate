// OBS-BGSTAB-012 (#327): input latency telemetry — the pure summary and the server aggregator.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LATENCY_BUCKET_BOUNDS_MS,
  LatencyHistogram,
  InputLatencyTelemetry,
  createInputEchoTracker,
  formatInputLatencyLog,
  parseBrowserInputLatencyReport,
  summarizeBrowserInputLatencyReport,
  summarizeBuckets,
  type EventLoopDelaySource,
} from './inputLatencyTelemetry.js';

function fakeClock(start = 1_000) {
  let now = start;
  return { now: () => now, advance(ms: number) { now += ms; } };
}

/** A stand-in for perf_hooks' IntervalHistogram: nanoseconds, reset() empties it, disable() stops it sampling. */
function fakeLoopDelay(): EventLoopDelaySource & { feed(ms: number): void; resets: number; enables: number; disables: number } {
  let values: number[] = [];
  let sampling = true;
  const source = {
    resets: 0,
    enables: 0,
    disables: 0,
    feed(ms: number) { if (sampling) values.push(ms * 1e6); },
    enable() { sampling = true; source.enables += 1; return true; },
    disable() { sampling = false; source.disables += 1; return true; },
    get count() { return values.length; },
    get max() { return values.length ? Math.max(...values) : 0; },
    percentile(p: number) {
      if (values.length === 0) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
    },
    reset() { values = []; source.resets += 1; },
  };
  return source;
}

test('OBS-BGSTAB-012 AC-7: an empty histogram reports count 0 and null values', () => {
  const histogram = new LatencyHistogram();
  assert.deepEqual(histogram.summarize(), { count: 0, p50: null, p95: null, p99: null, max: null });
});

test('OBS-BGSTAB-012 AC-7: a percentile is the upper bound of its bucket, never above the max', () => {
  const histogram = new LatencyHistogram();
  for (let i = 0; i < 98; i += 1) histogram.record(3); // bucket (2, 4]
  histogram.record(40); // bucket (33, 50]
  histogram.record(41.5);
  const summary = histogram.summarize();
  assert.equal(summary.count, 100);
  assert.equal(summary.p50, 4);
  assert.equal(summary.p95, 4);
  assert.equal(summary.p99, 41.5, 'the bucket bound 50 is above the max, so the max is reported');
  assert.equal(summary.max, 41.5);
});

test('OBS-BGSTAB-012 AC-7: a value above the last bound lands in the overflow bucket and reports the max', () => {
  const histogram = new LatencyHistogram();
  histogram.record(45_000);
  const summary = histogram.summarize();
  assert.equal(summary.p50, 45_000);
  assert.equal(summary.max, 45_000);
});

test('OBS-BGSTAB-012 AC-7: recording and resetting keep the one fixed-length array', () => {
  const histogram = new LatencyHistogram();
  const counts = histogram.counts;
  assert.equal(counts.length, LATENCY_BUCKET_BOUNDS_MS.length + 1);
  for (let i = 0; i < 10_000; i += 1) histogram.record(i % 700);
  histogram.reset();
  assert.equal(histogram.counts, counts);
  assert.equal(counts.length, LATENCY_BUCKET_BOUNDS_MS.length + 1);
  assert.equal(counts.reduce((sum, value) => sum + value, 0), 0);
  assert.equal(histogram.summarize().count, 0);
});

test('OBS-BGSTAB-012 AC-7: summarizeBuckets is the same rule over bounds it is given', () => {
  assert.deepEqual(summarizeBuckets([10, 20], [1, 0, 0], 7), { count: 1, p50: 7, p95: 7, p99: 7, max: 7 });
  assert.deepEqual(summarizeBuckets([10, 20], [0, 3, 1], 99), { count: 4, p50: 20, p95: 99, p99: 99, max: 99 });
});

test('OBS-BGSTAB-012 AC-1: the event loop delay is reported for the window only and then reset', () => {
  const clock = fakeClock();
  const loop = fakeLoopDelay();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: loop });
  loop.feed(10);
  loop.feed(900);
  clock.advance(60_000);
  const first = telemetry.drain();
  assert.equal(first.source, 'server');
  assert.equal(first.windowMs, 60_000);
  assert.equal(first.eventLoopDelayMs.count, 2);
  assert.equal(first.eventLoopDelayMs.max, 900);
  assert.equal(loop.resets, 1);

  loop.feed(12);
  clock.advance(60_000);
  const second = telemetry.drain();
  assert.equal(second.eventLoopDelayMs.count, 1);
  assert.equal(second.eventLoopDelayMs.max, 12, 'the 900 ms stall belonged to the previous window');
  assert.equal(second.eventLoopDelayMs.p50, 12);
  assert.equal(second.eventLoopDelayMs.p99, 12);
});

test('OBS-BGSTAB-012 AC-1: the sampling interval is taken off, so an idle loop reads about 0', () => {
  // perf_hooks records the whole gap between its timer ticks: an idle loop sampled every 10 ms
  // reads about 10 ms (measured 2026-12-01: p50 10.11 ms, idle).
  const loop = fakeLoopDelay();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: fakeClock().now, eventLoopDelay: loop, eventLoopDelayResolutionMs: 10 });
  loop.feed(10.1);
  loop.feed(10.1);
  loop.feed(9.9);
  loop.feed(260);
  const line = telemetry.drain();
  assert.equal(line.eventLoopDelayMs.p50, 0.1);
  assert.equal(line.eventLoopDelayMs.max, 250);
  assert.ok(line.eventLoopDelayMs.p50 !== null && line.eventLoopDelayMs.p50 >= 0, 'never below zero');
});

test('OBS-BGSTAB-012 AC-1: starting the monitor starts the first window, so boot time is not in it', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: fakeLoopDelay() });
  clock.advance(45_000); // server boot
  telemetry.startEventLoopDelayMonitor();
  clock.advance(60_000);
  assert.equal(telemetry.drain().windowMs, 60_000);
});

test('OBS-BGSTAB-012 AC-1: without a delay source the field is an empty summary', () => {
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: fakeClock().now, eventLoopDelay: null });
  assert.deepEqual(telemetry.drain().eventLoopDelayMs, { count: 0, p50: null, p99: null, max: null });
});

test('OBS-BGSTAB-012 AC-2: write time and the time to the next output are recorded, then reset', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  const tracker = createInputEchoTracker();

  const start = telemetry.now();
  clock.advance(2);
  telemetry.noteInputWritten(tracker, start, '\r');
  clock.advance(18);
  telemetry.noteOutput(tracker, 'out');

  const line = telemetry.drain();
  assert.equal(line.ptyWriteMs.count, 1);
  assert.equal(line.ptyWriteMs.max, 2);
  assert.equal(line.nextOutputMs.count, 1);
  assert.equal(line.nextOutputMs.max, 20);
  assert.equal(line.nextOutputLateOver30s, 0);

  const next = telemetry.drain();
  assert.equal(next.ptyWriteMs.count, 0);
  assert.equal(next.nextOutputMs.count, 0);
});

test('OBS-BGSTAB-012 AC-2: inputs within a second of each other before the output are timed from the first', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  const tracker = createInputEchoTracker();
  telemetry.noteInputWritten(tracker, telemetry.now(), '\r');
  clock.advance(1_000);
  telemetry.noteInputWritten(tracker, telemetry.now(), '\r');
  clock.advance(50);
  telemetry.noteOutput(tracker, 'out');
  telemetry.noteOutput(tracker, 'out'); // a second chunk answers no input
  const line = telemetry.drain();
  assert.equal(line.ptyWriteMs.count, 2);
  assert.equal(line.nextOutputMs.count, 1);
  assert.equal(line.nextOutputMs.max, 1_050);
  assert.equal(line.inputWithoutOutput, 0);
});

test('OBS-BGSTAB-012 AC-2: an input left without output for over a second is counted and the next input starts the wait', () => {
  // A password typed into sudo, a key vim swallows: no output, and the next output would
  // otherwise be charged to it as up to 30 s of latency.
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  const tracker = createInputEchoTracker();
  telemetry.noteInputWritten(tracker, telemetry.now(), 's');
  clock.advance(1_001);
  telemetry.noteInputWritten(tracker, telemetry.now(), '\r');
  clock.advance(40);
  telemetry.noteOutput(tracker, 'out');
  const line = telemetry.drain();
  assert.equal(line.inputWithoutOutput, 1);
  assert.equal(line.nextOutputMs.count, 1);
  assert.equal(line.nextOutputMs.max, 40);
});

test('OBS-BGSTAB-012 AC-2: output carrying the typed text is a matched echo, other output is only the next output', () => {
  // A TUI that repaints on its own answers every key at once; only the typed text is the echo.
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  const tracker = createInputEchoTracker();
  telemetry.noteInputWritten(tracker, telemetry.now(), '한');
  clock.advance(5);
  telemetry.noteOutput(tracker, '\x1b[2K spinner \x1b[1m⠋\x1b[0m');
  clock.advance(75);
  telemetry.noteOutput(tracker, '\x1b[38;5;15m한\x1b[0m');
  const line = telemetry.drain();
  assert.equal(line.nextOutputMs.max, 5);
  assert.equal(line.matchedEchoMs.count, 1);
  assert.equal(line.matchedEchoMs.max, 80);
});

test('OBS-BGSTAB-012 AC-2: only short printable input is matched, and only near the start of a chunk', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  const tracker = createInputEchoTracker();
  telemetry.noteInputWritten(tracker, telemetry.now(), '\x1b[A'); // a control sequence is not echoed text
  telemetry.noteOutput(tracker, '\x1b[A');
  telemetry.noteInputWritten(tracker, telemetry.now(), 'z');
  telemetry.noteOutput(tracker, `${'.'.repeat(300)}z`); // beyond the scanned head
  const line = telemetry.drain();
  assert.equal(line.matchedEchoMs.count, 0);
  telemetry.noteOutput(tracker, 'z');
  assert.equal(telemetry.drain().matchedEchoMs.count, 1, 'still waiting for its echo');
});

test('OBS-BGSTAB-012 AC-2: injected input (MCP, agents, restore) is counted apart and starts no wait', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  const tracker = createInputEchoTracker();
  telemetry.noteInjectedInput();
  clock.advance(10);
  telemetry.noteOutput(tracker, 'out');
  const line = telemetry.drain();
  assert.equal(line.injectedInputs, 1);
  assert.equal(line.ptyWriteMs.count, 0);
  assert.equal(line.nextOutputMs.count, 0);
});

test('OBS-BGSTAB-012 AC-2: output with no input pending records nothing', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  telemetry.noteOutput(createInputEchoTracker(), 'out');
  assert.equal(telemetry.drain().nextOutputMs.count, 0);
});

test('OBS-BGSTAB-012 AC-2: output more than 30 s after the input is counted apart', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  const tracker = createInputEchoTracker();
  telemetry.noteInputWritten(tracker, telemetry.now(), '\r');
  clock.advance(30_001);
  telemetry.noteOutput(tracker, 'out');
  const line = telemetry.drain();
  assert.equal(line.nextOutputMs.count, 0);
  assert.equal(line.nextOutputLateOver30s, 1);

  telemetry.noteInputWritten(tracker, telemetry.now(), '\r');
  clock.advance(30_000);
  telemetry.noteOutput(tracker, 'out');
  assert.equal(telemetry.drain().nextOutputMs.max, 30_000, 'exactly 30 s is still inside the window');
});

test('OBS-BGSTAB-012 AC-3: flushed queued input waits are summarized once each', () => {
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: fakeClock().now, eventLoopDelay: null });
  const events = [
    { eventId: 1, kind: 'input_queued', details: {} },
    { eventId: 2, kind: 'input_queued', details: {} },
    { eventId: 3, kind: 'input_flushed', details: { phase: 'ack', ageMs: 420 } },
    { eventId: 4, kind: 'input_flushed', details: { phase: 'ack', ageMs: 1_300 } },
    { eventId: 5, kind: 'input_queue_overflow', details: {} },
    { eventId: 6, kind: 'snapshot_sent', details: {} },
  ];
  telemetry.observeReplayEvents(events);
  const first = telemetry.drain();
  assert.equal(first.replayInputQueued, 2);
  assert.equal(first.replayInputOverflow, 1);
  assert.equal(first.replayQueuedInputWaitMs.count, 2);
  assert.equal(first.replayQueuedInputWaitMs.max, 1_300);
  assert.equal(first.replayEventsPossiblyMissed, false);

  telemetry.observeReplayEvents([...events, { eventId: 7, kind: 'input_flushed', details: { ageMs: 5 } }]);
  const second = telemetry.drain();
  assert.equal(second.replayInputQueued, 0, 'events seen in the previous window are not counted again');
  assert.equal(second.replayQueuedInputWaitMs.count, 1);
  assert.equal(second.replayQueuedInputWaitMs.max, 5);
  assert.equal(second.replayEventsPossiblyMissed, false);
});

test('OBS-BGSTAB-012 AC-3: a ring that dropped unseen events says so', () => {
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: fakeClock().now, eventLoopDelay: null });
  telemetry.observeReplayEvents([{ eventId: 1, kind: 'input_queued' }]);
  telemetry.drain();
  telemetry.observeReplayEvents([{ eventId: 5, kind: 'input_queued' }, { eventId: 6, kind: 'input_queued' }]);
  const line = telemetry.drain();
  assert.equal(line.replayEventsPossiblyMissed, true);
  assert.equal(line.replayInputQueued, 2);

  telemetry.observeReplayEvents([{ eventId: 6, kind: 'input_queued' }, { eventId: 7, kind: 'input_queued' }]);
  assert.equal(telemetry.drain().replayEventsPossiblyMissed, false, 'the flag belongs to one window');
});

test('OBS-BGSTAB-012 AC-3: a gap inside the ring (events removed with a session) is possibly missed', () => {
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: fakeClock().now, eventLoopDelay: null });
  telemetry.observeReplayEvents([{ eventId: 1, kind: 'input_queued' }]);
  telemetry.drain();
  telemetry.observeReplayEvents([{ eventId: 1, kind: 'input_queued' }, { eventId: 2, kind: 'input_queued' }, { eventId: 4, kind: 'input_queued' }]);
  const line = telemetry.drain();
  assert.equal(line.replayEventsPossiblyMissed, true);
  assert.equal(line.replayInputQueued, 2);
});

test('OBS-BGSTAB-012 AC-1: the log line is the prefix and one line of JSON', () => {
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: fakeClock().now, eventLoopDelay: null });
  const line = formatInputLatencyLog(telemetry.drain());
  assert.match(line, /^\[InputLatency\] \{/);
  assert.equal(line.includes('\n'), false);
  const parsed = JSON.parse(line.slice('[InputLatency] '.length));
  assert.equal(parsed.source, 'server');
  for (const key of ['windowMs', 'eventLoopDelayMs', 'ptyWriteMs', 'nextOutputMs', 'matchedEchoMs', 'nextOutputLateOver30s', 'inputWithoutOutput', 'injectedInputs', 'replayQueuedInputWaitMs', 'replayInputQueued', 'replayInputOverflow', 'replayEventsPossiblyMissed']) {
    assert.ok(key in parsed, key);
  }
});

function parseLogLine(text: string | null): Record<string, any> {
  assert.ok(text, 'a line was written');
  assert.match(text, /^\[InputLatency\] \{/);
  return JSON.parse(text.slice('[InputLatency] '.length));
}

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: off by default, nothing is recorded, no session state is touched and no line is written', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ now: clock.now, eventLoopDelay: fakeLoopDelay() });
  const tracker = createInputEchoTracker();
  assert.equal(telemetry.isEnabled(), false);
  telemetry.noteInputWritten(tracker, telemetry.now(), 'a');
  telemetry.noteInjectedInput();
  clock.advance(10);
  telemetry.noteOutput(tracker, 'a');
  assert.deepEqual(tracker, createInputEchoTracker(), 'the session tracker is left alone while off');
  clock.advance(60_000);
  assert.equal(telemetry.takeLogLine(), null);
});

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: turning the log off stops the event loop sampling; turning it on resumes it with a fresh window', () => {
  const clock = fakeClock();
  const loop = fakeLoopDelay();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: loop });
  const tracker = createInputEchoTracker();
  telemetry.noteInputWritten(tracker, telemetry.now(), '\r');
  telemetry.setEnabled(false);
  assert.equal(telemetry.isEnabled(), false);
  assert.equal(loop.disables, 1);
  loop.feed(900); // not sampled while off
  clock.advance(120_000);
  assert.equal(telemetry.takeLogLine(), null);

  telemetry.setEnabled(true);
  assert.equal(loop.enables, 1);
  loop.feed(12);
  telemetry.noteInjectedInput();
  // A user's key after the switch, so the window has a line (AC-9: injected input alone has none).
  telemetry.noteInputWritten(createInputEchoTracker(), telemetry.now(), '\r');
  clock.advance(60_000);
  telemetry.noteOutput(tracker, 'out'); // answers the input written before the switch went off
  const line = parseLogLine(telemetry.takeLogLine());
  assert.equal(line.windowMs, 60_000, 'the window starts when the log is turned on');
  assert.equal(line.eventLoopDelayMs.count, 1);
  assert.equal(line.eventLoopDelayMs.max, 12);
  assert.equal(line.ptyWriteMs.count, 1, 'only the key after the switch; what was recorded before it went off is gone');
  assert.equal(line.nextOutputMs.count, 0, 'an input from before is not charged to output after');
  assert.equal(line.nextOutputLateOver30s, 0);
  assert.equal(line.injectedInputs, 1);

  telemetry.setEnabled(true);
  assert.equal(loop.enables, 1, 'setting the same value again does nothing');
});

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: replay events seen while off are not counted once the log is turned on', () => {
  const telemetry = new InputLatencyTelemetry({ now: fakeClock().now, eventLoopDelay: null });
  const earlier = [{ eventId: 1, kind: 'input_queued' }, { eventId: 2, kind: 'input_queue_overflow' }];
  telemetry.observeReplayEvents(earlier);
  telemetry.setEnabled(true);
  telemetry.observeReplayEvents([...earlier, { eventId: 3, kind: 'input_queued' }]);
  telemetry.noteInjectedInput();
  const line = parseLogLine(telemetry.takeLogLine());
  assert.equal(line.replayInputQueued, 1);
  assert.equal(line.replayInputOverflow, 0);
  assert.equal(line.replayEventsPossiblyMissed, false);
});

// @req OBS-BGSTAB-012 AC-9
test('OBS-BGSTAB-012 AC-9: a window with no user input and nothing earlier input produced writes no line, even with output and loop stalls', () => {
  const clock = fakeClock();
  const loop = fakeLoopDelay();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: loop });
  loop.feed(900);
  telemetry.noteOutput(createInputEchoTracker(), 'background output');
  telemetry.observeReplayEvents([{ eventId: 1, kind: 'snapshot_sent' }]);
  clock.advance(60_000);
  assert.equal(telemetry.takeLogLine(), null);

  // The skipped window still started over: its stall is not in the next line.
  const tracker = createInputEchoTracker();
  telemetry.noteInputWritten(tracker, telemetry.now(), 'a');
  clock.advance(60_000);
  const line = parseLogLine(telemetry.takeLogLine());
  assert.equal(line.source, 'server');
  assert.equal(line.windowMs, 60_000);
  assert.equal(line.ptyWriteMs.count, 1);
  assert.equal(line.eventLoopDelayMs.count, 0);
});

// @req OBS-BGSTAB-012 AC-9
test('OBS-BGSTAB-012 AC-9: injected input (MCP, agents, restore) alone writes no line, and is reported with a line that has user input', () => {
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: fakeClock().now, eventLoopDelay: null });
  telemetry.noteInjectedInput();
  assert.equal(telemetry.takeLogLine(), null);
  telemetry.noteInjectedInput();
  telemetry.noteInputWritten(createInputEchoTracker(), telemetry.now(), 'a');
  assert.equal(parseLogLine(telemetry.takeLogLine()).injectedInputs, 1);
});

// @req OBS-BGSTAB-012 AC-9
test('OBS-BGSTAB-012 AC-9: output answering the previous window\'s input is logged in a window without new input', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  const tracker = createInputEchoTracker();
  telemetry.noteInputWritten(tracker, telemetry.now(), 'a');
  assert.ok(telemetry.takeLogLine());
  clock.advance(30_001);
  telemetry.noteOutput(tracker, 'a');
  const late = parseLogLine(telemetry.takeLogLine());
  assert.equal(late.ptyWriteMs.count, 0);
  assert.equal(late.nextOutputLateOver30s, 1);

  telemetry.noteInputWritten(tracker, telemetry.now(), 'b');
  assert.ok(telemetry.takeLogLine());
  clock.advance(40);
  telemetry.noteOutput(tracker, 'b');
  const answered = parseLogLine(telemetry.takeLogLine());
  assert.equal(answered.nextOutputMs.count, 1);
  assert.equal(answered.matchedEchoMs.count, 1);
});

// @req OBS-BGSTAB-012 AC-9
test('OBS-BGSTAB-012 AC-9: replay queueing, overflow or a flushed wait alone is logged', () => {
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: fakeClock().now, eventLoopDelay: null });
  telemetry.observeReplayEvents([{ eventId: 1, kind: 'input_queue_overflow' }]);
  assert.equal(parseLogLine(telemetry.takeLogLine()).replayInputOverflow, 1);
  telemetry.observeReplayEvents([{ eventId: 2, kind: 'input_queued' }]);
  assert.equal(parseLogLine(telemetry.takeLogLine()).replayInputQueued, 1);
  telemetry.observeReplayEvents([{ eventId: 3, kind: 'input_flushed', details: { ageMs: 40 } }]);
  assert.equal(parseLogLine(telemetry.takeLogLine()).replayQueuedInputWaitMs.count, 1);
  assert.equal(telemetry.takeLogLine(), null, 'the next window had nothing');
});

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: an input from before the log was turned off and on again is not counted as an input without output', () => {
  const clock = fakeClock();
  const telemetry = new InputLatencyTelemetry({ enabled: true, now: clock.now, eventLoopDelay: null });
  const tracker = createInputEchoTracker();
  telemetry.noteInputWritten(tracker, telemetry.now(), 'a');
  telemetry.setEnabled(false);
  clock.advance(5_000);
  telemetry.setEnabled(true);
  clock.advance(10);
  telemetry.noteInputWritten(tracker, telemetry.now(), 'b');
  clock.advance(20);
  telemetry.noteOutput(tracker, 'b');
  const line = parseLogLine(telemetry.takeLogLine());
  assert.equal(line.inputWithoutOutput, 0);
  assert.equal(line.nextOutputMs.max, 20, 'timed from the input after the switch');
  assert.equal(line.matchedEchoMs.count, 1, 'the echo waited for is the new one');
});

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: replay events already in the ring when the log is turned on are not counted in its first window', () => {
  const telemetry = new InputLatencyTelemetry({ now: fakeClock().now, eventLoopDelay: null });
  const ring = [{ eventId: 1, kind: 'input_queued' }, { eventId: 2, kind: 'input_queue_overflow' }];
  telemetry.setEnabled(true, ring);
  telemetry.observeReplayEvents([...ring, { eventId: 3, kind: 'input_queued' }]);
  const line = parseLogLine(telemetry.takeLogLine());
  assert.equal(line.replayInputQueued, 1);
  assert.equal(line.replayInputOverflow, 0);
  assert.equal(line.replayEventsPossiblyMissed, false);
});

function validReport(overrides: Record<string, unknown> = {}) {
  const counts = new Array(LATENCY_BUCKET_BOUNDS_MS.length + 1).fill(0);
  counts[5] = 3; // (16, 25]
  const echoCounts = new Array(LATENCY_BUCKET_BOUNDS_MS.length + 1).fill(0);
  echoCounts[7] = 1; // (33, 50]
  return {
    v: 1,
    windowMs: 60_000,
    mobile: false,
    bounds: [...LATENCY_BUCKET_BOUNDS_MS],
    counts,
    max: 24,
    echoCounts,
    echoMax: 41,
    inputs: 4,
    inputWithoutOutput: 2,
    nextOutputLateOver30s: 1,
    queuedLocally: 0,
    submitRejected: 0,
    compositions: 2,
    compositionStuck: 0,
    compositionCommitMissing: 1,
    compositionCommitLate: 0,
    ...overrides,
  };
}

test('OBS-BGSTAB-012 AC-6: a well-formed browser report is summarized with the sender address', () => {
  const parsed = parseBrowserInputLatencyReport(validReport());
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const line = summarizeBrowserInputLatencyReport(parsed.report, '10.0.1.44');
  assert.equal(line.source, 'browser');
  assert.equal(line.remote, '10.0.1.44');
  assert.equal(line.mobile, false);
  assert.deepEqual(line.inputToNextOutputMs, { count: 3, p50: 24, p95: 24, p99: 24, max: 24 });
  assert.deepEqual(line.inputToMatchedEchoMs, { count: 1, p50: 41, p95: 41, p99: 41, max: 41 });
  assert.equal(line.inputWithoutOutput, 2);
  assert.equal(line.inputs, 4);
  assert.equal(line.nextOutputLateOver30s, 1);
  assert.equal(line.compositionCommitMissing, 1);
});

test('OBS-BGSTAB-012 AC-6: malformed browser reports are refused', () => {
  const bad: Array<[string, unknown]> = [
    ['not an object', 'x'],
    ['wrong version', validReport({ v: 2 })],
    ['counts length', validReport({ counts: [0, 0] })],
    ['echoCounts length', validReport({ echoCounts: [0] })],
    ['bad echoMax', validReport({ echoMax: -1 })],
    ['negative count', validReport({ counts: [-1, ...new Array(LATENCY_BUCKET_BOUNDS_MS.length).fill(0)] })],
    ['fractional count', validReport({ counts: [0.5, ...new Array(LATENCY_BUCKET_BOUNDS_MS.length).fill(0)] })],
    ['bounds not increasing', validReport({ bounds: [5, 5, ...LATENCY_BUCKET_BOUNDS_MS.slice(2)] })],
    ['too many bounds', validReport({ bounds: Array.from({ length: 65 }, (_, i) => i + 1), counts: new Array(66).fill(0) })],
    ['negative counter', validReport({ inputs: -1 })],
    ['missing counter', validReport({ compositionStuck: undefined })],
    ['bad max', validReport({ max: -3 })],
    ['bad windowMs', validReport({ windowMs: 'soon' })],
  ];
  for (const [label, raw] of bad) {
    assert.equal(parseBrowserInputLatencyReport(raw).ok, false, label);
  }
});
