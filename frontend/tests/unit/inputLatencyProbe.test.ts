// OBS-BGSTAB-012 AC-4 AC-5 AC-6 (#327): the browser half of input latency telemetry.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INPUT_LATENCY_BUCKET_BOUNDS_MS,
  createInputLatencyProbe,
  createInputLatencyReporter,
  createInputLatencySessionTracker,
  sendInputLatencyReport,
  type InputLatencyReport,
} from '../../src/utils/inputLatencyProbe.ts';

function setup() {
  let now = 10_000;
  const probe = createInputLatencyProbe({ now: () => now, isMobile: () => false });
  return { probe, tracker: createInputLatencySessionTracker(), advance(ms: number) { now += ms; } };
}

function bucketOf(ms: number): number {
  let index = 0;
  while (index < INPUT_LATENCY_BUCKET_BOUNDS_MS.length && ms > INPUT_LATENCY_BUCKET_BOUNDS_MS[index]) index += 1;
  return index;
}

test('OBS-BGSTAB-012 AC-4: inputs within a second before the next written output are one sample, timed from the first', () => {
  const { probe, tracker, advance } = setup();
  probe.noteInput(tracker, 'x');
  advance(1_000);
  probe.noteInput(tracker, 'x');
  advance(40);
  probe.noteOutputWritten(tracker, 'out');
  probe.noteOutputWritten(tracker, 'out'); // more output answers no input
  advance(5);
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.inputs, 2);
  assert.equal(report.counts.reduce((sum, value) => sum + value, 0), 1);
  assert.equal(report.counts[bucketOf(1_040)], 1);
  assert.equal(report.max, 1_040);
  assert.equal(report.windowMs, 1_045);
  assert.equal(report.inputWithoutOutput, 0);
  assert.equal(report.v, 1);
  assert.deepEqual(report.bounds, [...INPUT_LATENCY_BUCKET_BOUNDS_MS]);
  assert.equal(report.counts.length, INPUT_LATENCY_BUCKET_BOUNDS_MS.length + 1);
});

test('OBS-BGSTAB-012 AC-4: output after more than 30 s is counted apart, not as a sample', () => {
  const { probe, tracker, advance } = setup();
  probe.noteInput(tracker, 'x');
  advance(30_001);
  probe.noteOutputWritten(tracker, 'out');
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.nextOutputLateOver30s, 1);
  assert.equal(report.counts.reduce((sum, value) => sum + value, 0), 0);
});

test('OBS-BGSTAB-012 AC-4: an input left without output for over a second is counted and the next input starts the wait', () => {
  const { probe, tracker, advance } = setup();
  probe.noteInput(tracker, 'p'); // a password: nothing comes back
  advance(1_001);
  probe.noteInput(tracker, '\r');
  advance(30);
  probe.noteOutputWritten(tracker, '\r\n');
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.inputWithoutOutput, 1);
  assert.equal(report.max, 30);
});

test('OBS-BGSTAB-012 AC-4: written output carrying the typed text is a matched echo; other output is only the next output', () => {
  const { probe, tracker, advance } = setup();
  probe.noteInput(tracker, '한');
  advance(5);
  probe.noteOutputWritten(tracker, '\x1b[2K spinner ⠋');
  advance(70);
  probe.noteOutputWritten(tracker, '\x1b[1m한\x1b[0m');
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.max, 5);
  assert.equal(report.echoCounts.reduce((sum, value) => sum + value, 0), 1);
  assert.equal(report.echoCounts[bucketOf(75)], 1);
  assert.equal(report.echoMax, 75);
});

test('OBS-BGSTAB-012 AC-4: binary output is matched against the UTF-8 bytes of the typed text', () => {
  const { probe, tracker, advance } = setup();
  probe.noteInput(tracker, '글');
  advance(12);
  probe.noteOutputWritten(tracker, new TextEncoder().encode('\x1b[32m글\x1b[0m'));
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.echoMax, 12);
});

test('OBS-BGSTAB-012 AC-4: control input is not matched, and only the head of a chunk is searched', () => {
  const { probe, tracker } = setup();
  probe.noteInput(tracker, '\x1b[A');
  probe.noteOutputWritten(tracker, '\x1b[A');
  probe.noteInput(tracker, 'z');
  probe.noteOutputWritten(tracker, `${'.'.repeat(300)}z`);
  probe.noteOutputWritten(tracker, new TextEncoder().encode(`${'.'.repeat(300)}z`));
  let report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.echoCounts.reduce((sum, value) => sum + value, 0), 0);
  probe.noteOutputWritten(tracker, 'z');
  report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.echoCounts.reduce((sum, value) => sum + value, 0), 1, 'still waiting for its echo');
});

test('OBS-BGSTAB-012 AC-5: written output and the periodic report also expire a commit that never came', () => {
  const { probe, tracker, advance } = setup();
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '가');
  advance(5_001);
  probe.noteOutputWritten(tracker, 'prompt');
  let report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionCommitMissing, 1);

  const unregister = probe.registerTracker(tracker);
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '나');
  advance(5_001);
  report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionCommitMissing, 1, 'found by the report without another event');
  unregister();
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '다');
  advance(5_001);
  report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionCommitMissing, 0, 'an unregistered view is not scanned');
});

test('OBS-BGSTAB-012 AC-6: a window longer than 24 hours is reported as 24 hours', () => {
  const { probe, tracker, advance } = setup();
  probe.noteInput(tracker, 'x');
  advance(30 * 60 * 60 * 1_000);
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.windowMs, 24 * 60 * 60 * 1_000);
});

test('OBS-BGSTAB-012 AC-4: queued and rejected submits are counted', () => {
  const { probe, tracker } = setup();
  for (const outcome of ['sent', 'queued', 'queued', 'rejected'] as const) {
    probe.noteInput(tracker, 'x');
    probe.noteSubmitOutcome(tracker, outcome);
  }
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.queuedLocally, 2);
  assert.equal(report.submitRejected, 1);
});

test('OBS-BGSTAB-012 AC-4: a rejected input does not start a round trip, an earlier pending one keeps it', () => {
  const { probe, tracker, advance } = setup();
  probe.noteInput(tracker, 'x');
  probe.noteSubmitOutcome(tracker, 'rejected');
  advance(20);
  probe.noteOutputWritten(tracker, 'out');
  let report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.counts.reduce((sum, value) => sum + value, 0), 0, 'the rejected key never reached the server');

  probe.noteInput(tracker, 'x');
  probe.noteSubmitOutcome(tracker, 'sent');
  advance(10);
  probe.noteInput(tracker, 'x');
  probe.noteSubmitOutcome(tracker, 'rejected');
  advance(10);
  probe.noteOutputWritten(tracker, 'out');
  report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.max, 20, 'timed from the first, accepted key');
});

test('OBS-BGSTAB-012 AC-5: the normal Korean order counts no sign', () => {
  // compositionend(가) -> compositionstart(next) -> xterm sends 가 from a timer.
  const { probe, tracker, advance } = setup();
  probe.noteCompositionStart(tracker);
  probe.noteCompositionUpdate(tracker);
  advance(120);
  probe.noteCompositionEnd(tracker, '가');
  probe.noteCompositionStart(tracker);
  advance(4);
  probe.noteInput(tracker, '가');
  advance(200);
  probe.noteCompositionEnd(tracker, '나');
  advance(3);
  probe.noteInput(tracker, '나');
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositions, 2);
  assert.equal(report.compositionStuck, 0);
  assert.equal(report.compositionCommitMissing, 0);
  assert.equal(report.compositionCommitLate, 0);
});

test('OBS-BGSTAB-012 AC-5: a composition updated for more than 5 s without ending, or never ended, is stuck', () => {
  const { probe, tracker, advance } = setup();
  probe.noteCompositionStart(tracker);
  advance(5_001);
  probe.noteCompositionUpdate(tracker);
  probe.noteCompositionEnd(tracker, '');
  probe.noteCompositionStart(tracker);
  advance(10);
  probe.noteCompositionStart(tracker); // the previous one never ended
  probe.noteCompositionEnd(tracker, '');
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositions, 3);
  assert.equal(report.compositionStuck, 2);
});

test('OBS-BGSTAB-012 AC-5: pausing on the last syllable is not stuck', () => {
  // A Korean IME keeps the last syllable composing until the next key.
  const { probe, tracker, advance } = setup();
  probe.noteCompositionStart(tracker);
  advance(100);
  probe.noteCompositionUpdate(tracker);
  advance(9_000);
  probe.noteCompositionEnd(tracker, '');
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionStuck, 0);
});

test('OBS-BGSTAB-012 AC-5: a commit skipped by the onData of a later one is missing', () => {
  const { probe, tracker, advance } = setup();
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '가');
  advance(100);
  probe.noteCompositionStart(tracker);
  advance(200);
  probe.noteCompositionEnd(tracker, '나');
  advance(5);
  probe.noteInput(tracker, '나'); // 가 never came; xterm sends commits in order
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionCommitMissing, 1);
  assert.equal(report.compositionCommitLate, 0);
});

test('OBS-BGSTAB-012 AC-5: a commit with no onData for more than 5 s is missing', () => {
  const { probe, tracker, advance } = setup();
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '가');
  advance(5_001);
  probe.noteCompositionStart(tracker);
  advance(10);
  probe.noteInput(tracker, '가'); // too late to count again
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionCommitMissing, 1);
  assert.equal(report.compositionCommitLate, 0);
});

test('OBS-BGSTAB-012 AC-5: onData more than 1 s after its commit is late, not missing', () => {
  // Under CPU load xterm's setTimeout(0) can run seconds late while typing goes on.
  const { probe, tracker, advance } = setup();
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '한글');
  advance(800);
  probe.noteCompositionStart(tracker);
  advance(700);
  probe.noteInput(tracker, '한글');
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionCommitLate, 1);
  assert.equal(report.compositionCommitMissing, 0);
});

test('OBS-BGSTAB-012 AC-5: other input in between does not settle a pending commit', () => {
  const { probe, tracker, advance } = setup();
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '가');
  probe.noteInput(tracker, 'a');
  advance(10);
  probe.noteInput(tracker, '가');
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionCommitMissing, 0);
  assert.equal(report.compositionCommitLate, 0);
});

test('OBS-BGSTAB-012 AC-5: more outstanding commits than the tracker holds count the oldest missing', () => {
  const { probe, tracker } = setup();
  for (const syllable of ['가', '나', '다', '라', '마']) {
    probe.noteCompositionStart(tracker);
    probe.noteCompositionEnd(tracker, syllable);
  }
  for (const syllable of ['나', '다', '라', '마']) probe.noteInput(tracker, syllable);
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionCommitMissing, 1);
});

test('OBS-BGSTAB-012 AC-5: a cancelled composition expects no commit', () => {
  const { probe, tracker, advance } = setup();
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '');
  advance(6_000);
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '');
  const report = probe.takeReport();
  assert.ok(report);
  assert.equal(report.compositionCommitMissing, 0);
  assert.equal(report.compositionCommitLate, 0);
});

test('OBS-BGSTAB-012 AC-6: an idle window yields no report, and taking one starts the next window', () => {
  const { probe, tracker, advance } = setup();
  assert.equal(probe.takeReport(), null);
  probe.noteInput(tracker, 'x');
  advance(10);
  probe.noteOutputWritten(tracker, 'out');
  assert.ok(probe.takeReport());
  assert.equal(probe.takeReport(), null, 'counters were reset by the previous take');
});

test('OBS-BGSTAB-012 AC-6: the reporter sends once per interval only when something was measured', () => {
  const { probe, tracker } = setup();
  const sent: InputLatencyReport[] = [];
  let tick: () => void = () => {};
  let intervalMs = 0;
  let cleared = false;
  const reporter = createInputLatencyReporter({
    probe,
    send: report => { sent.push(report); },
    setIntervalFn: (callback, ms) => { tick = callback; intervalMs = ms; return 7; },
    clearIntervalFn: handle => { cleared = handle === 7; },
  });
  reporter.start();
  reporter.start(); // idempotent
  assert.equal(intervalMs, 60_000);
  tick();
  assert.equal(sent.length, 0);
  probe.noteInput(tracker, 'x');
  tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].inputs, 1);
  tick();
  assert.equal(sent.length, 1);
  reporter.stop();
  assert.equal(cleared, true);
});

test('OBS-BGSTAB-012 AC-6: the default timer does not keep a Node process (a unit test) alive', () => {
  const { probe } = setup();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  let unrefCalled = false;
  let clearedHandle: unknown = null;
  const handle = { unref: () => { unrefCalled = true; } };
  globalThis.setInterval = (() => handle) as unknown as typeof setInterval;
  globalThis.clearInterval = ((value: unknown) => { clearedHandle = value; }) as typeof clearInterval;
  try {
    const reporter = createInputLatencyReporter({ probe, send: () => {} });
    reporter.start();
    reporter.stop();
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
  assert.equal(unrefCalled, true);
  assert.equal(clearedHandle, handle);
});

test('OBS-BGSTAB-012 AC-6: a report is POSTed with the bearer token, and not at all without one', async () => {
  const { probe, tracker } = setup();
  probe.noteInput(tracker, 'x');
  const report = probe.takeReport();
  assert.ok(report);
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(null, { status: 204 }); };
  await sendInputLatencyReport(report, { fetchFn, getToken: () => 'tok' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/telemetry/input-latency');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.keepalive, true);
  assert.deepEqual(calls[0].init.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer tok' });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), report);

  await sendInputLatencyReport(report, { fetchFn, getToken: () => null });
  assert.equal(calls.length, 1);

  await sendInputLatencyReport(report, { fetchFn: async () => { throw new Error('offline'); }, getToken: () => 'tok' });
  await sendInputLatencyReport(report, { fetchFn, getToken: () => { throw new Error('storage blocked'); } });
  assert.equal(calls.length, 1, 'a token store that throws sends nothing and throws nothing');
});

// @req OBS-BGSTAB-012 AC-9
test('OBS-BGSTAB-012 AC-9: a window with no input, no composition and nothing an earlier input produced sends no report', () => {
  const { probe, tracker, advance } = setup();
  assert.equal(probe.takeReport(), null);
  probe.noteOutputWritten(tracker, 'background output'); // output nobody waited for
  advance(60_000);
  assert.equal(probe.takeReport(), null);
});

// @req OBS-BGSTAB-012 AC-9
test('OBS-BGSTAB-012 AC-9: what an earlier window\'s input produces in a window without input is still reported', () => {
  const { probe, tracker, advance } = setup();
  probe.noteInput(tracker, 'z');
  assert.ok(probe.takeReport(), 'the window with the key is reported');
  advance(20);
  probe.noteOutputWritten(tracker, 'z'); // the echo of the previous window's key lands in this one
  const echoed = probe.takeReport();
  assert.ok(echoed, 'a round trip finished in this window');
  assert.equal(echoed.inputs, 0);
  assert.equal(echoed.counts.reduce((sum, value) => sum + value, 0), 1);
  assert.equal(echoed.echoCounts.reduce((sum, value) => sum + value, 0), 1);

  probe.noteSubmitOutcome(tracker, 'queued');
  assert.equal(probe.takeReport()?.queuedLocally, 1, 'local queueing alone is reported');

  probe.noteInput(tracker, 'x');
  assert.ok(probe.takeReport());
  advance(30_001);
  probe.noteOutputWritten(tracker, 'late');
  assert.equal(probe.takeReport()?.nextOutputLateOver30s, 1, 'late output alone is reported');

  const unregister = probe.registerTracker(tracker);
  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '가');
  assert.ok(probe.takeReport());
  advance(5_001);
  const missing = probe.takeReport();
  assert.ok(missing, 'a commit found missing by the report is reported');
  assert.equal(missing.compositionCommitMissing, 1);
  assert.equal(missing.compositions, 0);
  unregister();

  probe.noteCompositionStart(tracker);
  probe.noteCompositionEnd(tracker, '');
  const composed = probe.takeReport();
  assert.ok(composed, 'a composition alone is terminal input');
  assert.equal(composed.compositions, 1);
});
