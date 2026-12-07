/**
 * OBS-BGSTAB-012 (#327) — input latency telemetry.
 *
 * Everything here is either a pure summary or a fixed-size accumulator. The hot paths
 * (a key press reaching the PTY, a PTY chunk arriving) only read the clock and add one to
 * an integer bucket; strings and objects are built once per reporting window by drain().
 *
 * Histograms are global, never per session. A session keeps one number: when the first
 * input still waiting for output was received (InputEchoTracker).
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

/** Upper bounds (ms) of the latency buckets; one more bucket holds everything above. */
export const LATENCY_BUCKET_BOUNDS_MS: readonly number[] = Object.freeze([
  1, 2, 4, 8, 16, 25, 33, 50, 75, 100, 150, 200, 300, 500, 750,
  1_000, 1_500, 2_000, 3_000, 5_000, 10_000, 20_000, 30_000,
]);

/** Output arriving later than this after an input is not called its echo. */
export const ECHO_WINDOW_MS = 30_000;

export interface LatencySummary {
  count: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export interface EventLoopDelaySummary {
  count: number;
  p50: number | null;
  p99: number | null;
  max: number | null;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * @req OBS-BGSTAB-012 AC-7
 * A percentile is the upper bound of the bucket its rank falls in, capped at the max;
 * the overflow bucket reports the max.
 */
export function summarizeBuckets(
  bounds: readonly number[],
  counts: ArrayLike<number>,
  max: number,
): LatencySummary {
  let count = 0;
  for (let i = 0; i < counts.length; i += 1) count += counts[i];
  if (count === 0) return { count: 0, p50: null, p95: null, p99: null, max: null };
  const roundedMax = roundTenth(max);
  const at = (percent: number): number => {
    const rank = Math.max(1, Math.ceil((percent / 100) * count));
    let seen = 0;
    for (let i = 0; i < counts.length; i += 1) {
      seen += counts[i];
      if (seen >= rank) {
        return i < bounds.length ? Math.min(bounds[i], roundedMax) : roundedMax;
      }
    }
    return roundedMax;
  };
  return { count, p50: at(50), p95: at(95), p99: at(99), max: roundedMax };
}

/** @req OBS-BGSTAB-012 AC-7 */
export class LatencyHistogram {
  /** Allocated once; record() and reset() never replace it. */
  readonly counts: Uint32Array;
  private max = 0;

  constructor(private readonly bounds: readonly number[] = LATENCY_BUCKET_BOUNDS_MS) {
    this.counts = new Uint32Array(bounds.length + 1);
  }

  record(ms: number): void {
    const bounds = this.bounds;
    let index = 0;
    while (index < bounds.length && ms > bounds[index]) index += 1;
    this.counts[index] += 1;
    if (ms > this.max) this.max = ms;
  }

  summarize(): LatencySummary {
    return summarizeBuckets(this.bounds, this.counts, this.max);
  }

  reset(): void {
    this.counts.fill(0);
    this.max = 0;
  }
}

/** An input left this long without output is counted as such, and the next input starts the wait. */
export const STALE_INPUT_MS = 1_000;
/** Typed text compared with output: at most this many UTF-16 code units, printable only. */
const ECHO_TEXT_MAX_UNITS = 8;
/** How much of the start of an output chunk is searched for the typed text. */
const ECHO_SCAN_UNITS = 256;

/**
 * One per session.
 * pendingSince: when the input waiting for the next output was received, or -1.
 * echoText/echoSince: short printable text the user typed, waiting to be seen in the output.
 */
export interface InputEchoTracker {
  pendingSince: number;
  echoText: string;
  echoSince: number;
}

export function createInputEchoTracker(): InputEchoTracker {
  return { pendingSince: -1, echoText: '', echoSince: -1 };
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

/** The part of perf_hooks' IntervalHistogram this module reads (values in nanoseconds). */
export interface EventLoopDelaySource {
  readonly count: number;
  readonly max: number;
  percentile(percent: number): number;
  reset(): void;
  /** perf_hooks' histogram samples only between enable() and disable(). */
  enable?(): unknown;
  disable?(): unknown;
}

export interface ReplayEventLike {
  eventId: number;
  kind: string;
  details?: Readonly<Record<string, unknown>>;
}

export interface ServerInputLatencyLine {
  source: 'server';
  windowMs: number;
  eventLoopDelayMs: EventLoopDelaySummary;
  ptyWriteMs: LatencySummary;
  /** Input to the session's next PTY output: a lower bound, since that output need not be the echo. */
  nextOutputMs: LatencySummary;
  /** Input to the first output whose head carries the typed text. */
  matchedEchoMs: LatencySummary;
  nextOutputLateOver30s: number;
  inputWithoutOutput: number;
  injectedInputs: number;
  replayQueuedInputWaitMs: LatencySummary;
  replayInputQueued: number;
  replayInputOverflow: number;
  replayEventsPossiblyMissed: boolean;
}

export interface InputLatencyTelemetryOptions {
  /** OBS-BGSTAB-012 AC-8: diagnostics.inputLatencyLog; off records nothing and writes no line. */
  enabled?: boolean;
  now?: () => number;
  /** Omitted: perf_hooks' own monitor, created when the log is on. null: no event loop delay. */
  eventLoopDelay?: EventLoopDelaySource | null;
  /** The source's sampling interval; perf_hooks records it as part of every value. */
  eventLoopDelayResolutionMs?: number;
}

/** The event loop is sampled this often; the interval itself is taken off each reported value. */
const EVENT_LOOP_DELAY_RESOLUTION_MS = 10;

export class InputLatencyTelemetry {
  readonly now: () => number;
  private enabled: boolean;
  /** When the log was last turned on; Infinity while it is off. Older waits are not timed. */
  private enabledSince: number;
  private readonly ownsEventLoopDelay: boolean;
  private eventLoopDelay: EventLoopDelaySource | null;
  private eventLoopDelayResolutionMs: number;
  private windowStartedAt: number;
  private readonly ptyWrite = new LatencyHistogram();
  private readonly nextOutput = new LatencyHistogram();
  private readonly matchedEcho = new LatencyHistogram();
  private readonly replayWait = new LatencyHistogram();
  private nextOutputLate = 0;
  private inputWithoutOutput = 0;
  private injectedInputs = 0;
  private replayQueued = 0;
  private replayOverflow = 0;
  private replayMissed = false;
  private lastReplayEventId = 0;

  constructor(options: InputLatencyTelemetryOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.enabled = options.enabled ?? false;
    this.ownsEventLoopDelay = options.eventLoopDelay === undefined;
    this.eventLoopDelay = options.eventLoopDelay ?? null;
    this.eventLoopDelayResolutionMs = options.eventLoopDelayResolutionMs ?? 0;
    this.windowStartedAt = this.now();
    this.enabledSince = this.enabled ? this.windowStartedAt : Number.POSITIVE_INFINITY;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * @req OBS-BGSTAB-012 AC-8 — diagnostics.inputLatencyLog, applied without a restart. Off stops the
   * event loop sampling and drops what the window held; on starts a fresh window.
   */
  setEnabled(enabled: boolean, replayEventsSoFar: readonly ReplayEventLike[] = []): void {
    if (enabled === this.enabled) return;
    // Events already in the router's ring happened while the log was off: marked seen, not counted.
    if (enabled) this.observeReplayEvents(replayEventsSoFar);
    this.enabled = enabled;
    this.resetWindow();
    if (enabled) {
      this.enabledSince = this.windowStartedAt;
      this.startEventLoopDelayMonitor();
    } else {
      this.enabledSince = Number.POSITIVE_INFINITY;
      this.eventLoopDelay?.disable?.();
      this.eventLoopDelay?.reset();
    }
  }

  /** @req OBS-BGSTAB-012 AC-1 — a delay histogram of its own, so OBS-BGSTAB-003's cumulative one stays as it is. */
  startEventLoopDelayMonitor(): void {
    if (!this.enabled) return;
    // The first window starts now, not when this module was loaded during boot.
    this.windowStartedAt = this.now();
    if (this.eventLoopDelay) {
      this.eventLoopDelay.enable?.();
      this.eventLoopDelay.reset();
      return;
    }
    if (!this.ownsEventLoopDelay) return;
    const histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS });
    histogram.enable();
    this.eventLoopDelay = histogram;
    this.eventLoopDelayResolutionMs = EVENT_LOOP_DELAY_RESOLUTION_MS;
  }

  /**
   * @req OBS-BGSTAB-012 AC-2 — a user's input after pty.write returned; startMs is when it was taken in.
   * Inputs within a second share the wait of the first; an older wait is counted as an input
   * without output and the wait starts again here.
   */
  noteInputWritten(tracker: InputEchoTracker, startMs: number, input: string): void {
    if (!this.enabled) return;
    this.dropWaitsFromBeforeEnabled(tracker);
    this.ptyWrite.record(this.now() - startMs);
    if (tracker.pendingSince < 0) {
      tracker.pendingSince = startMs;
    } else if (startMs - tracker.pendingSince > STALE_INPUT_MS) {
      this.inputWithoutOutput += 1;
      tracker.pendingSince = startMs;
    }
    if (isEchoCandidate(input) && (tracker.echoSince < 0 || startMs - tracker.echoSince > STALE_INPUT_MS)) {
      tracker.echoText = input;
      tracker.echoSince = startMs;
    }
  }

  /** @req OBS-BGSTAB-012 AC-8 — an input from before the log was last turned on is neither timed nor counted. */
  private dropWaitsFromBeforeEnabled(tracker: InputEchoTracker): void {
    if (tracker.pendingSince < this.enabledSince) tracker.pendingSince = -1;
    if (tracker.echoSince < this.enabledSince) {
      tracker.echoSince = -1;
      tracker.echoText = '';
    }
  }

  /** @req OBS-BGSTAB-012 AC-2 — input written by MCP, agents or restore: counted, never timed. */
  noteInjectedInput(): void {
    if (!this.enabled) return;
    this.injectedInputs += 1;
  }

  /**
   * @req OBS-BGSTAB-012 AC-2 — every PTY output chunk; two comparisons when nothing waits.
   * The echo is looked for with a plain substring search over the head of the raw chunk. A
   * shell echoes a typed key as the key itself, wrapped in (not split by) colour and cursor
   * sequences, so this finds it; text split by escapes inside it is missed, and a single ASCII
   * letter can also be found in unrelated output (a spinner's words).
   */
  noteOutput(tracker: InputEchoTracker, chunk: string): void {
    if (tracker.pendingSince < 0 && tracker.echoSince < 0) return;
    this.dropWaitsFromBeforeEnabled(tracker);
    if (tracker.pendingSince < 0 && tracker.echoSince < 0) return;
    const now = this.now();
    if (tracker.pendingSince >= 0) {
      const elapsed = now - tracker.pendingSince;
      tracker.pendingSince = -1;
      if (elapsed > ECHO_WINDOW_MS) this.nextOutputLate += 1;
      else this.nextOutput.record(elapsed);
    }
    if (tracker.echoSince >= 0) {
      const elapsed = now - tracker.echoSince;
      if (elapsed > ECHO_WINDOW_MS) {
        tracker.echoSince = -1;
        tracker.echoText = '';
      } else if (chunk.lastIndexOf(tracker.echoText, ECHO_SCAN_UNITS - tracker.echoText.length) >= 0) {
        this.matchedEcho.record(elapsed);
        tracker.echoSince = -1;
        tracker.echoText = '';
      }
    }
  }

  /**
   * @req OBS-BGSTAB-012 AC-3 — reads the router's bounded replay event ring; each event is counted once.
   * Event ids are consecutive, so fewer new events than the id advance means some were dropped
   * (ring overflow) or removed (a deleted session's events).
   */
  observeReplayEvents(events: readonly ReplayEventLike[]): void {
    const lastSeen = this.lastReplayEventId;
    let newest = lastSeen;
    let seen = 0;
    for (const event of events) {
      if (event.eventId <= lastSeen) continue;
      seen += 1;
      if (event.eventId > newest) newest = event.eventId;
      // @req OBS-BGSTAB-012 AC-8 — while off, events are only marked seen.
      if (!this.enabled) continue;
      if (event.kind === 'input_queued') {
        this.replayQueued += 1;
      } else if (event.kind === 'input_queue_overflow') {
        this.replayOverflow += 1;
      } else if (event.kind === 'input_flushed') {
        const ageMs = event.details?.ageMs;
        if (typeof ageMs === 'number' && Number.isFinite(ageMs) && ageMs >= 0) this.replayWait.record(ageMs);
      }
    }
    if (this.enabled && newest - lastSeen > seen) this.replayMissed = true;
    this.lastReplayEventId = newest;
  }

  /** @req OBS-BGSTAB-012 AC-1 AC-2 AC-3 — the window's summary; every accumulator starts over. */
  drain(): ServerInputLatencyLine {
    const now = this.now();
    const line: ServerInputLatencyLine = {
      source: 'server',
      windowMs: Math.round(now - this.windowStartedAt),
      eventLoopDelayMs: this.drainEventLoopDelay(),
      ptyWriteMs: this.ptyWrite.summarize(),
      nextOutputMs: this.nextOutput.summarize(),
      matchedEchoMs: this.matchedEcho.summarize(),
      nextOutputLateOver30s: this.nextOutputLate,
      inputWithoutOutput: this.inputWithoutOutput,
      injectedInputs: this.injectedInputs,
      replayQueuedInputWaitMs: this.replayWait.summarize(),
      replayInputQueued: this.replayQueued,
      replayInputOverflow: this.replayOverflow,
      replayEventsPossiblyMissed: this.replayMissed,
    };
    this.resetWindow(now);
    return line;
  }

  /**
   * @req OBS-BGSTAB-012 AC-8 AC-9 — the window's [InputLatency] line. null while the log is off, and
   * for a window with no user input and nothing an earlier input produced in it (a sample, late or
   * missing output, replay queueing). Event loop delay or injected input alone writes nothing, so
   * an idle server stays silent. The window starts over either way.
   */
  takeLogLine(): string | null {
    if (!this.enabled) return null;
    const line = this.drain();
    const carriesUserInput = line.ptyWriteMs.count > 0
      || line.nextOutputMs.count > 0
      || line.matchedEchoMs.count > 0
      || line.replayQueuedInputWaitMs.count > 0
      || line.nextOutputLateOver30s > 0
      || line.inputWithoutOutput > 0
      || line.replayInputQueued > 0
      || line.replayInputOverflow > 0;
    return carriesUserInput ? formatInputLatencyLog(line) : null;
  }

  private resetWindow(now: number = this.now()): void {
    this.windowStartedAt = now;
    this.ptyWrite.reset();
    this.nextOutput.reset();
    this.matchedEcho.reset();
    this.replayWait.reset();
    this.nextOutputLate = 0;
    this.inputWithoutOutput = 0;
    this.injectedInputs = 0;
    this.replayQueued = 0;
    this.replayOverflow = 0;
    this.replayMissed = false;
  }

  private drainEventLoopDelay(): EventLoopDelaySummary {
    const source = this.eventLoopDelay;
    if (!source || source.count === 0) {
      source?.reset();
      return { count: 0, p50: null, p99: null, max: null };
    }
    // perf_hooks reports the whole gap between ticks; the delay is what exceeds the interval.
    const delayMs = (nanoseconds: number): number => roundTenth(Math.max(0, nanoseconds / 1e6 - this.eventLoopDelayResolutionMs));
    const summary = {
      count: source.count,
      p50: delayMs(source.percentile(50)),
      p99: delayMs(source.percentile(99)),
      max: delayMs(source.max),
    };
    source.reset();
    return summary;
  }
}

/** @req OBS-BGSTAB-012 AC-1 AC-6 — one greppable line. */
export function formatInputLatencyLog(payload: object): string {
  return `[InputLatency] ${JSON.stringify(payload)}`;
}

export const BROWSER_INPUT_LATENCY_COUNTERS = [
  'inputs',
  'inputWithoutOutput',
  'nextOutputLateOver30s',
  'queuedLocally',
  'submitRejected',
  'compositions',
  'compositionStuck',
  'compositionCommitMissing',
  'compositionCommitLate',
] as const;

type BrowserCounter = typeof BROWSER_INPUT_LATENCY_COUNTERS[number];

export type BrowserInputLatencyReport = {
  windowMs: number;
  mobile: boolean;
  bounds: number[];
  /** Input to the view's next live output written to xterm. */
  counts: number[];
  max: number;
  /** Input to the first written output whose head carries the typed text. */
  echoCounts: number[];
  echoMax: number;
} & Record<BrowserCounter, number>;

const MAX_REPORT_BOUNDS = 64;
const MAX_REPORT_COUNT = 1_000_000_000;
const MAX_REPORT_WINDOW_MS = 24 * 60 * 60 * 1_000;

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_REPORT_COUNT;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Bucket counts for the given bounds and their max; null when malformed. */
function parseBuckets(
  bounds: readonly number[],
  rawCounts: unknown,
  rawMax: unknown,
): { counts: number[]; max: number } | null {
  if (!Array.isArray(rawCounts) || rawCounts.length !== bounds.length + 1 || !rawCounts.every(isCount)) return null;
  const total = (rawCounts as number[]).reduce((sum, value) => sum + value, 0);
  const max = rawMax ?? 0;
  if (!isNonNegativeFinite(max) || (total > 0 && !isNonNegativeFinite(rawMax))) return null;
  return { counts: rawCounts as number[], max };
}

/** @req OBS-BGSTAB-012 AC-6 */
export function parseBrowserInputLatencyReport(
  raw: unknown,
): { ok: true; report: BrowserInputLatencyReport } | { ok: false; reason: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'not-an-object' };
  const body = raw as Record<string, unknown>;
  if (body.v !== 1) return { ok: false, reason: 'version' };
  if (!isNonNegativeFinite(body.windowMs) || body.windowMs > MAX_REPORT_WINDOW_MS) return { ok: false, reason: 'windowMs' };
  if (typeof body.mobile !== 'boolean') return { ok: false, reason: 'mobile' };
  const { bounds } = body;
  if (!Array.isArray(bounds) || bounds.length === 0 || bounds.length > MAX_REPORT_BOUNDS) return { ok: false, reason: 'bounds' };
  for (let i = 0; i < bounds.length; i += 1) {
    const bound = bounds[i];
    if (typeof bound !== 'number' || !Number.isFinite(bound) || bound <= 0) return { ok: false, reason: 'bounds' };
    if (i > 0 && bound <= (bounds[i - 1] as number)) return { ok: false, reason: 'bounds' };
  }
  const nextOutput = parseBuckets(bounds as number[], body.counts, body.max);
  if (!nextOutput) return { ok: false, reason: 'counts' };
  const echo = parseBuckets(bounds as number[], body.echoCounts, body.echoMax);
  if (!echo) return { ok: false, reason: 'echoCounts' };
  const counters = {} as Record<BrowserCounter, number>;
  for (const key of BROWSER_INPUT_LATENCY_COUNTERS) {
    const value = body[key];
    if (!isCount(value)) return { ok: false, reason: key };
    counters[key] = value;
  }
  return {
    ok: true,
    report: {
      windowMs: body.windowMs,
      mobile: body.mobile,
      bounds: bounds as number[],
      counts: nextOutput.counts,
      max: nextOutput.max,
      echoCounts: echo.counts,
      echoMax: echo.max,
      ...counters,
    },
  };
}

/**
 * @req OBS-BGSTAB-012 AC-9 — whether a browser window held input or anything an earlier input
 * produced: a sample or a non-zero counter. Every counter is one, so no new counter can be missed.
 */
export function browserReportCarriesInput(report: BrowserInputLatencyReport): boolean {
  if (report.counts.some((count) => count > 0) || report.echoCounts.some((count) => count > 0)) return true;
  return BROWSER_INPUT_LATENCY_COUNTERS.some((key) => report[key] > 0);
}

/** @req OBS-BGSTAB-012 AC-6 */
export function summarizeBrowserInputLatencyReport(report: BrowserInputLatencyReport, remote: string) {
  const counters = {} as Record<BrowserCounter, number>;
  for (const key of BROWSER_INPUT_LATENCY_COUNTERS) counters[key] = report[key];
  return {
    source: 'browser' as const,
    remote,
    mobile: report.mobile,
    windowMs: Math.round(report.windowMs),
    inputToNextOutputMs: summarizeBuckets(report.bounds, report.counts, report.max),
    inputToMatchedEchoMs: summarizeBuckets(report.bounds, report.echoCounts, report.echoMax),
    ...counters,
  };
}

/** The process-wide instance SessionManager records into and index.ts drains; off until the setting turns it on. */
export const serverInputLatencyTelemetry = new InputLatencyTelemetry();
