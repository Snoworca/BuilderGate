/**
 * OBS-BGSTAB-012 (#327) — browser input latency telemetry.
 *
 * Each terminal view keeps one small tracker; the counts are page-wide. A key press and a
 * written output chunk cost a clock read, a few comparisons and an integer increment; nothing
 * is allocated on those paths. Once a minute, and only when something was measured, the
 * counts go to the server, which computes the percentiles
 * (server/src/services/inputLatencyTelemetry.ts summarizeBuckets) and writes one
 * [InputLatency] log line. The bucket bounds travel with the report, so the two packages need
 * not share the constant.
 */
import { tokenStorage } from '../services/tokenStorage.ts';
import { MOBILE_LAYOUT_QUERY } from './layoutMode.ts';

export const INPUT_LATENCY_BUCKET_BOUNDS_MS: readonly number[] = Object.freeze([
  1, 2, 4, 8, 16, 25, 33, 50, 75, 100, 150, 200, 300, 500, 750,
  1_000, 1_500, 2_000, 3_000, 5_000, 10_000, 20_000, 30_000,
]);

export const INPUT_LATENCY_REPORT_INTERVAL_MS = 60_000;
const OUTPUT_WINDOW_MS = 30_000;
/** An input left this long without output is counted as such, and the next input starts the wait. */
const STALE_INPUT_MS = 1_000;
const COMPOSITION_STUCK_MS = 5_000;
const COMMIT_LATE_MS = 1_000;
const COMMIT_MISSING_MS = 5_000;
const MAX_REPORT_WINDOW_MS = 24 * 60 * 60 * 1_000;
/** Typed text compared with output: at most this many UTF-16 code units, printable only. */
const ECHO_TEXT_MAX_UNITS = 8;
/** UTF-8 of ECHO_TEXT_MAX_UNITS code units: at most three bytes each. */
const ECHO_BYTES_CAPACITY = ECHO_TEXT_MAX_UNITS * 3;
/** How much of the start of a written chunk is searched for the typed text (units or bytes). */
const ECHO_SCAN_LENGTH = 256;

/** Commits awaiting their onData that one view keeps; more is itself a sign of loss. */
const PENDING_COMMIT_CAPACITY = 4;

/** Per terminal view. -1 means "nothing pending". Allocated once; recording never reallocates. */
export interface InputLatencySessionTracker {
  inputPendingSince: number;
  /** True while inputPendingSince was set by the latest input, which a rejection then withdraws. */
  pendingStartedByLatestInput: boolean;
  /** Short printable text the user typed, waiting to be seen in written output, and its UTF-8. */
  echoText: string;
  echoSince: number;
  readonly echoBytes: Uint8Array;
  echoByteLength: number;
  compositionStartedAt: number;
  compositionLastUpdateAt: number;
  /** A ring of committed texts (and when) whose onData has not been seen yet, oldest at commitHead. */
  readonly commitTexts: string[];
  readonly commitAts: Float64Array;
  commitHead: number;
  commitCount: number;
}

export function createInputLatencySessionTracker(): InputLatencySessionTracker {
  return {
    inputPendingSince: -1,
    pendingStartedByLatestInput: false,
    echoText: '',
    echoSince: -1,
    echoBytes: new Uint8Array(ECHO_BYTES_CAPACITY),
    echoByteLength: 0,
    compositionStartedAt: -1,
    compositionLastUpdateAt: -1,
    commitTexts: new Array<string>(PENDING_COMMIT_CAPACITY).fill(''),
    commitAts: new Float64Array(PENDING_COMMIT_CAPACITY),
    commitHead: 0,
    commitCount: 0,
  };
}

/** Text the terminal would print back as it is: short and free of control characters. */
function isEchoCandidate(text: string): boolean {
  if (text.length === 0 || text.length > ECHO_TEXT_MAX_UNITS) return false;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit < 0x20 || (unit >= 0x7f && unit <= 0x9f)) return false;
  }
  return true;
}

/** UTF-8 of `text` into `out` without allocating; the byte length. A lone surrogate becomes U+FFFD. */
function encodeUtf8Into(text: string, out: Uint8Array): number {
  let length = 0;
  for (let i = 0; i < text.length; i += 1) {
    let point = text.charCodeAt(i);
    if (point >= 0xd800 && point <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        point = 0x10000 + ((point - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (point >= 0xd800 && point <= 0xdfff) point = 0xfffd;
    if (point < 0x80) {
      out[length++] = point;
    } else if (point < 0x800) {
      out[length++] = 0xc0 | (point >> 6);
      out[length++] = 0x80 | (point & 0x3f);
    } else if (point < 0x10000) {
      out[length++] = 0xe0 | (point >> 12);
      out[length++] = 0x80 | ((point >> 6) & 0x3f);
      out[length++] = 0x80 | (point & 0x3f);
    } else {
      out[length++] = 0xf0 | (point >> 18);
      out[length++] = 0x80 | ((point >> 12) & 0x3f);
      out[length++] = 0x80 | ((point >> 6) & 0x3f);
      out[length++] = 0x80 | (point & 0x3f);
    }
  }
  return length;
}

/** Whether the first ECHO_SCAN_LENGTH bytes of `data` contain needle[0..needleLength). */
function bytesHeadContain(data: Uint8Array, needle: Uint8Array, needleLength: number): boolean {
  const last = Math.min(data.length, ECHO_SCAN_LENGTH) - needleLength;
  for (let start = 0; start <= last; start += 1) {
    let offset = 0;
    while (offset < needleLength && data[start + offset] === needle[offset]) offset += 1;
    if (offset === needleLength) return true;
  }
  return false;
}

export type InputSubmitOutcome = 'sent' | 'queued' | 'rejected';

export interface InputLatencyReport {
  v: 1;
  windowMs: number;
  mobile: boolean;
  bounds: number[];
  /** Input to the view's next live output written to xterm: a lower bound on the echo. */
  counts: number[];
  max: number;
  /** Input to the first written output whose head carries the typed text. */
  echoCounts: number[];
  echoMax: number;
  inputs: number;
  inputWithoutOutput: number;
  nextOutputLateOver30s: number;
  queuedLocally: number;
  submitRejected: number;
  compositions: number;
  compositionStuck: number;
  compositionCommitMissing: number;
  compositionCommitLate: number;
}

export interface InputLatencyProbe {
  /** A user input leaving through onData; `data` is what was sent (compared, never copied). */
  noteInput(tracker: InputLatencySessionTracker, data: string): void;
  /** After noteInput: a rejected input never reached the server, so it starts no round trip. */
  noteSubmitOutcome(tracker: InputLatencySessionTracker, outcome: InputSubmitOutcome): void;
  /** A live output chunk xterm has written for this view. */
  noteOutputWritten(tracker: InputLatencySessionTracker, data: string | Uint8Array): void;
  noteCompositionStart(tracker: InputLatencySessionTracker): void;
  noteCompositionUpdate(tracker: InputLatencySessionTracker): void;
  /** `committed` is the compositionend data; empty when the composition was cancelled. */
  noteCompositionEnd(tracker: InputLatencySessionTracker, committed: string): void;
  /** Lets the periodic report look at this view's waiting commits; returns the unregister. */
  registerTracker(tracker: InputLatencySessionTracker): () => void;
  /** The window's report, or null when nothing was measured; either way the next window starts. */
  takeReport(): InputLatencyReport | null;
}

export interface InputLatencyProbeOptions {
  now: () => number;
  isMobile: () => boolean;
}

function createBuckets() {
  const bounds = INPUT_LATENCY_BUCKET_BOUNDS_MS;
  const counts = new Uint32Array(bounds.length + 1);
  let samples = 0;
  let max = 0;
  return {
    record(ms: number): void {
      let index = 0;
      while (index < bounds.length && ms > bounds[index]) index += 1;
      counts[index] += 1;
      samples += 1;
      if (ms > max) max = ms;
    },
    samples: () => samples,
    counts: () => Array.from(counts),
    max: () => Math.round(max * 10) / 10,
    reset(): void {
      counts.fill(0);
      samples = 0;
      max = 0;
    },
  };
}

export function createInputLatencyProbe(options: InputLatencyProbeOptions): InputLatencyProbe {
  const { now } = options;
  const nextOutput = createBuckets();
  const matchedEcho = createBuckets();
  const trackers = new Set<InputLatencySessionTracker>();
  let windowStartedAt = now();
  let inputs = 0;
  let inputWithoutOutput = 0;
  let nextOutputLateOver30s = 0;
  let queuedLocally = 0;
  let submitRejected = 0;
  let compositions = 0;
  let compositionStuck = 0;
  let compositionCommitMissing = 0;
  let compositionCommitLate = 0;

  const dropOldestCommit = (tracker: InputLatencySessionTracker): void => {
    tracker.commitTexts[tracker.commitHead] = '';
    tracker.commitHead = (tracker.commitHead + 1) % PENDING_COMMIT_CAPACITY;
    tracker.commitCount -= 1;
  };

  // @req OBS-BGSTAB-012 AC-5 — a commit whose onData has not come for 5 s is taken as lost.
  const expireCommits = (tracker: InputLatencySessionTracker, at: number): void => {
    while (tracker.commitCount > 0 && at - tracker.commitAts[tracker.commitHead] > COMMIT_MISSING_MS) {
      compositionCommitMissing += 1;
      dropOldestCommit(tracker);
    }
  };

  // @req OBS-BGSTAB-012 AC-5 — xterm sends commits in order, so onData carrying a later commit
  // means every earlier one still waiting was lost.
  const settleCommit = (tracker: InputLatencySessionTracker, data: string, at: number): void => {
    for (let offset = 0; offset < tracker.commitCount; offset += 1) {
      const slot = (tracker.commitHead + offset) % PENDING_COMMIT_CAPACITY;
      if (!data.includes(tracker.commitTexts[slot])) continue;
      compositionCommitMissing += offset;
      if (at - tracker.commitAts[slot] > COMMIT_LATE_MS) compositionCommitLate += 1;
      for (let dropped = 0; dropped <= offset; dropped += 1) dropOldestCommit(tracker);
      return;
    }
  };

  const clearEcho = (tracker: InputLatencySessionTracker): void => {
    tracker.echoSince = -1;
    tracker.echoText = '';
    tracker.echoByteLength = 0;
  };

  return {
    // @req OBS-BGSTAB-012 AC-4 AC-5
    noteInput(tracker, data) {
      const at = now();
      inputs += 1;
      if (tracker.commitCount > 0) {
        expireCommits(tracker, at);
        settleCommit(tracker, data, at);
      }
      if (tracker.inputPendingSince < 0) {
        tracker.pendingStartedByLatestInput = true;
      } else if (at - tracker.inputPendingSince > STALE_INPUT_MS) {
        // A key nothing answered (a password, a key a full-screen program swallows): counted,
        // and not charged to whatever output comes next.
        inputWithoutOutput += 1;
        tracker.pendingStartedByLatestInput = true;
      } else {
        tracker.pendingStartedByLatestInput = false;
      }
      if (tracker.pendingStartedByLatestInput) tracker.inputPendingSince = at;
      if (isEchoCandidate(data) && (tracker.echoSince < 0 || at - tracker.echoSince > STALE_INPUT_MS)) {
        tracker.echoText = data;
        tracker.echoSince = at;
        tracker.echoByteLength = encodeUtf8Into(data, tracker.echoBytes);
      }
    },
    // @req OBS-BGSTAB-012 AC-4
    noteSubmitOutcome(tracker, outcome) {
      if (outcome === 'queued') {
        queuedLocally += 1;
      } else if (outcome === 'rejected') {
        submitRejected += 1;
        if (tracker.pendingStartedByLatestInput) tracker.inputPendingSince = -1;
      }
      tracker.pendingStartedByLatestInput = false;
    },
    // @req OBS-BGSTAB-012 AC-4 AC-5
    noteOutputWritten(tracker, data) {
      if (tracker.inputPendingSince < 0 && tracker.echoSince < 0 && tracker.commitCount === 0) return;
      const at = now();
      if (tracker.commitCount > 0) expireCommits(tracker, at);
      if (tracker.inputPendingSince >= 0) {
        const elapsed = at - tracker.inputPendingSince;
        tracker.inputPendingSince = -1;
        if (elapsed > OUTPUT_WINDOW_MS) nextOutputLateOver30s += 1;
        else nextOutput.record(elapsed);
      }
      if (tracker.echoSince >= 0) {
        const elapsed = at - tracker.echoSince;
        if (elapsed > OUTPUT_WINDOW_MS) {
          clearEcho(tracker);
          return;
        }
        const matched = typeof data === 'string'
          ? data.lastIndexOf(tracker.echoText, ECHO_SCAN_LENGTH - tracker.echoText.length) >= 0
          : bytesHeadContain(data, tracker.echoBytes, tracker.echoByteLength);
        if (matched) {
          matchedEcho.record(elapsed);
          clearEcho(tracker);
        }
      }
    },
    // @req OBS-BGSTAB-012 AC-5
    noteCompositionStart(tracker) {
      const at = now();
      compositions += 1;
      expireCommits(tracker, at);
      if (tracker.compositionStartedAt >= 0) compositionStuck += 1;
      tracker.compositionStartedAt = at;
      tracker.compositionLastUpdateAt = at;
    },
    // @req OBS-BGSTAB-012 AC-5
    noteCompositionUpdate(tracker) {
      tracker.compositionLastUpdateAt = now();
    },
    // @req OBS-BGSTAB-012 AC-5 — stuck means still being updated after 5 s; a pause on the last
    // syllable (a Korean IME keeps it composing until the next key) is not.
    noteCompositionEnd(tracker, committed) {
      const at = now();
      expireCommits(tracker, at);
      if (
        tracker.compositionStartedAt >= 0
        && tracker.compositionLastUpdateAt - tracker.compositionStartedAt > COMPOSITION_STUCK_MS
      ) {
        compositionStuck += 1;
      }
      tracker.compositionStartedAt = -1;
      if (committed.length === 0) return;
      if (tracker.commitCount === PENDING_COMMIT_CAPACITY) {
        compositionCommitMissing += 1;
        dropOldestCommit(tracker);
      }
      const slot = (tracker.commitHead + tracker.commitCount) % PENDING_COMMIT_CAPACITY;
      tracker.commitTexts[slot] = committed;
      tracker.commitAts[slot] = at;
      tracker.commitCount += 1;
    },
    registerTracker(tracker) {
      trackers.add(tracker);
      return () => { trackers.delete(tracker); };
    },
    // @req OBS-BGSTAB-012 AC-5 AC-6 AC-9 — a window with no input and nothing an earlier input
    // produced (an answered key, a late or missing output, a lost commit) sends nothing.
    takeReport() {
      const at = now();
      for (const tracker of trackers) expireCommits(tracker, at);
      const measured = nextOutput.samples() + matchedEcho.samples() + inputs + inputWithoutOutput
        + nextOutputLateOver30s + queuedLocally + submitRejected + compositions + compositionStuck
        + compositionCommitMissing + compositionCommitLate;
      const report: InputLatencyReport | null = measured === 0 ? null : {
        v: 1,
        windowMs: Math.min(MAX_REPORT_WINDOW_MS, Math.round(at - windowStartedAt)),
        mobile: options.isMobile(),
        bounds: [...INPUT_LATENCY_BUCKET_BOUNDS_MS],
        counts: nextOutput.counts(),
        max: nextOutput.max(),
        echoCounts: matchedEcho.counts(),
        echoMax: matchedEcho.max(),
        inputs,
        inputWithoutOutput,
        nextOutputLateOver30s,
        queuedLocally,
        submitRejected,
        compositions,
        compositionStuck,
        compositionCommitMissing,
        compositionCommitLate,
      };
      windowStartedAt = at;
      nextOutput.reset();
      matchedEcho.reset();
      inputs = 0;
      inputWithoutOutput = 0;
      nextOutputLateOver30s = 0;
      queuedLocally = 0;
      submitRejected = 0;
      compositions = 0;
      compositionStuck = 0;
      compositionCommitMissing = 0;
      compositionCommitLate = 0;
      return report;
    },
  };
}

export interface InputLatencyReporter {
  start(): void;
  stop(): void;
}

export interface InputLatencyReporterOptions {
  probe: InputLatencyProbe;
  send: (report: InputLatencyReport) => void;
  intervalMs?: number;
  setIntervalFn?: (callback: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

/** @req OBS-BGSTAB-012 AC-6 */
export function createInputLatencyReporter(options: InputLatencyReporterOptions): InputLatencyReporter {
  const setIntervalFn = options.setIntervalFn ?? ((callback, ms) => {
    const timer: unknown = setInterval(callback, ms);
    // A browser returns a number. Under Node (the unit tests that render TerminalView) the
    // timer must not keep the process alive after the test is done.
    (timer as { unref?: () => void }).unref?.();
    return timer;
  });
  const clearIntervalFn = options.clearIntervalFn ?? (handle => clearInterval(handle as ReturnType<typeof setInterval>));
  let handle: unknown = null;
  return {
    start() {
      if (handle !== null) return;
      handle = setIntervalFn(() => {
        const report = options.probe.takeReport();
        if (report) options.send(report);
      }, options.intervalMs ?? INPUT_LATENCY_REPORT_INTERVAL_MS);
    },
    stop() {
      if (handle === null) return;
      clearIntervalFn(handle);
      handle = null;
    },
  };
}

export interface SendInputLatencyReportDeps {
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  getToken?: () => string | null;
}

/**
 * @req OBS-BGSTAB-012 AC-6
 * A lost report is not retried: these are measurements, and the next window carries on.
 */
export async function sendInputLatencyReport(
  report: InputLatencyReport,
  deps: SendInputLatencyReportDeps = {},
): Promise<void> {
  const fetchFn = deps.fetchFn ?? ((url, init) => fetch(url, init));
  try {
    const token = (deps.getToken ?? (() => tokenStorage.getToken()))();
    if (!token) return;
    await fetchFn('/api/telemetry/input-latency', {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(report),
    });
  } catch {
    // The window is lost; the next one is measured anyway.
  }
}

/** The page-wide probe every terminal view records into. */
export const inputLatencyProbe: InputLatencyProbe = createInputLatencyProbe({
  now: () => performance.now(),
  isMobile: () => typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(MOBILE_LAYOUT_QUERY).matches,
});

let pageReporter: InputLatencyReporter | null = null;

/** Starts the page's once-a-minute report; later calls do nothing. */
export function ensureInputLatencyReporting(): void {
  pageReporter ??= createInputLatencyReporter({
    probe: inputLatencyProbe,
    send: report => { void sendInputLatencyReport(report); },
  });
  pageReporter.start();
}
