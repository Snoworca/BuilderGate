// The main-thread side of the memory search (#300). It owns the worker's life: started on the first
// memory tool call (or at boot when items wait for analysis), ended after ten idle minutes, restarted
// once after a failure (FR-MEM-019 AC-9, FR-MEM-020 AC-7). It decides whether a recall is answered by
// BM25 or by the substring ranking (FR-MEM-020 AC-5) and reports the index state (FR-MEM-021).
// Nothing here blocks: Kiwi, analysis and scoring run on the worker (PERF-MEM-002).
import type { SearchHit } from './bm25Index.js';
import { BASIC_ANALYZER_ID, KIWI_ANALYZER_ID, type SearchAnalyzerKind } from './searchAnalyzer.js';
import type { FromSearchWorker, KiwiBytes, SearchIndexState, SearchProgress, ToSearchWorker } from './searchProtocol.js';

export interface SearchWorkerPort {
  post(message: ToSearchWorker, transfer?: readonly ArrayBuffer[]): void;
  onMessage(listener: (message: FromSearchWorker) => void): void;
  /** An exit or error the main thread did not ask for. */
  onExit(listener: (reason: string) => void): void;
  terminate(): Promise<void>;
}

export type KiwiBytesResult = { ok: true; bytes: KiwiBytes } | { ok: false; reason: string };

/** OPS-MEM-001: the Kiwi model fetched on first need (kiwiModelStore.ts). Absent when the model ships beside the server. */
export interface KiwiModelPort {
  available(): boolean;
  request(): void;
  status(): { phase: 'present' | 'missing' | 'checking' | 'downloading' | 'failed'; reason: string | null };
  onAvailable(listener: () => void): void;
}

export type KiwiModelPhase = ReturnType<KiwiModelPort['status']>['phase'];

export interface MemorySearchDeps {
  dbPath: string;
  startWorker: () => SearchWorkerPort;
  loadKiwiBytes: () => Promise<KiwiBytesResult>;
  /** Whether the Kiwi files are present, so the boot check counts against the analyzer the worker will use. */
  kiwiAvailable: () => boolean;
  /** Items the given analyzer has not analyzed (NULL included). */
  countStale: (analyzerId: string) => number;
  now: () => Date;
  setTimer: (fn: () => void, ms: number) => () => void;
  publish: (status: SearchStatus) => void;
  /** OPS-MEM-001: while it is not available no worker starts and recall answers by substring. */
  kiwiModel?: KiwiModelPort;
}

// @req FR-MEM-021 AC-1
export interface SearchStatus {
  state: SearchIndexState;
  analyzer: SearchAnalyzerKind | null;
  progress: SearchProgress | null;
  since: string;
  busySince: string | null;
  busyElapsedMs: number | null;
  reason: string | null;
}

export interface SearchInfo {
  analyzer: SearchAnalyzerKind | null;
  indexState: SearchIndexState;
  /** OPS-MEM-001 AC-3: present only while the Kiwi model is not there yet (fetching, or the fetch failed). */
  kiwiModel?: KiwiModelPhase;
}

export type SearchOutcome = ({ mode: 'bm25'; total: number; hits: SearchHit[] } | { mode: 'substring' }) & SearchInfo;

// @req FR-MEM-019 AC-9
export const SEARCH_WORKER_IDLE_MS = 10 * 60_000;
// @req FR-MEM-020 AC-5
export const RECALL_READY_WAIT_MS = 5_000;
export const RECALL_WAIT_REMAINING_MAX = 200;
// @req FR-MEM-020 AC-7
const FAILURES_BEFORE_GIVING_UP = 2;
/** #300 review M-1: starting and loading (Kiwi start-up plus the stored terms) end within this, or fail. */
export const SEARCH_WORKER_STARTUP_LIMIT_MS = 30_000;
// @req FR-MEM-021 AC-4
const PROGRESS_PUBLISH_MS = 1_000;
// @req FR-MEM-023 AC-7
const REASON_MAX = 300;

const BUSY: ReadonlySet<SearchIndexState> = new Set(['starting', 'loading', 'indexing']);

/** FR-MEM-023 AC-7: one line, at most 300 characters. */
export function oneLineReason(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX);
}

/** FR-MEM-021 AC-3: the status when memory.db cannot be opened (there is no MemorySearch then). */
export function unavailableSearchStatus(reason: string, now: Date): SearchStatus {
  return { state: 'unavailable', analyzer: null, progress: null, since: now.toISOString(), busySince: null, busyElapsedMs: null, reason: oneLineReason(reason) };
}

export class MemorySearch {
  private state: SearchIndexState = 'idle';
  private analyzer: SearchAnalyzerKind | null = null;
  private progress: SearchProgress | null = null;
  private reason: string | null = null;
  private since: number;
  private busySince: number | null = null;
  private enabled = true;
  private worker: SearchWorkerPort | null = null;
  /** Bumped whenever the current worker is let go, so its late events are ignored. */
  private generation = 0;
  private failures = 0;
  private nextRequestId = 0;
  private readonly pending = new Map<number, (outcome: SearchOutcome) => void>();
  private readonly readyWaiters = new Set<(ready: boolean) => void>();
  private cancelIdle: (() => void) | null = null;
  private cancelStartupLimit: (() => void) | null = null;
  private cancelTrailingPublish: (() => void) | null = null;
  private lastPublishAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: MemorySearchDeps) {
    this.since = deps.now().getTime();
    // @req OPS-MEM-001 AC-2: once the model is there the search starts as it would have at boot.
    deps.kiwiModel?.onAvailable(() => {
      if (!this.enabled) return;
      this.setState(this.state, { reason: null });
      this.boot();
    });
  }

  /** OPS-MEM-001 AC-3: the model is still being fetched (or could not be); asks for it and says why. */
  private modelMissing(): boolean {
    const model = this.deps.kiwiModel;
    if (!model || model.available()) return false;
    model.request();
    return true;
  }

  private modelWaitReason(): string | null {
    const model = this.deps.kiwiModel;
    if (!model || model.available()) return null;
    const { phase, reason } = model.status();
    if (phase === 'failed') return reason ?? 'the Kiwi model could not be downloaded';
    return 'the Kiwi model is being downloaded on first use; recall answers by substring until it is ready';
  }

  // @req FR-MEM-021 AC-1 AC-2 AC-5
  status(): SearchStatus {
    const now = this.deps.now().getTime();
    const waiting = this.enabled && this.state === 'idle' && !this.worker ? this.modelWaitReason() : null;
    return {
      state: this.state,
      analyzer: this.analyzer,
      progress: this.progress,
      since: new Date(this.since).toISOString(),
      busySince: this.busySince === null ? null : new Date(this.busySince).toISOString(),
      busyElapsedMs: this.busySince === null ? null : now - this.busySince,
      reason: waiting ?? this.reason,
    };
  }

  // @req FR-MEM-019 AC-9
  // @req PERF-MEM-002 AC-2: nothing here waits for the index.
  boot(): void {
    if (!this.enabled) return;
    // @req OPS-MEM-001 AC-2: items waiting for Kiwi are a need for the model, not a reason to index with basic.
    if (this.deps.kiwiModel && !this.deps.kiwiModel.available()) {
      if (this.deps.countStale(KIWI_ANALYZER_ID) > 0) this.deps.kiwiModel.request();
      return;
    }
    const analyzerId = this.deps.kiwiAvailable() ? KIWI_ANALYZER_ID : BASIC_ANALYZER_ID;
    if (this.deps.countStale(analyzerId) > 0) this.start();
  }

  /** A memory tool call: keeps the worker alive and starts it when it is not running (FR-MEM-019 AC-9, FR-MEM-020 AC-7). */
  touch(): void {
    if (!this.enabled) return;
    this.armIdle();
    if (this.worker || this.state === 'starting') return;
    if (this.state === 'failed' && this.failures >= FAILURES_BEFORE_GIVING_UP) return;
    // @req OPS-MEM-001 AC-3
    if (this.modelMissing()) return;
    this.start();
  }

  // @req FR-MEM-019 AC-2 AC-10
  changed(id: number): void {
    this.worker?.post({ type: 'changed', id });
  }

  removed(id: number): void {
    this.worker?.post({ type: 'removed', id });
  }

  // @req FR-MEM-020 AC-5 AC-6
  async search(query: string, scopeKeys: string[], limit: number): Promise<SearchOutcome> {
    if (!this.enabled) return this.substring();
    const failedBefore = this.state === 'failed';
    this.touch();
    // @req OPS-MEM-001 AC-3: no wait for a model that is still being fetched; the answer says so.
    const model = this.deps.kiwiModel;
    if (model && !model.available() && !this.worker) {
      return { mode: 'substring', analyzer: this.analyzer, indexState: this.state, kiwiModel: model.status().phase };
    }
    if (failedBefore) return { mode: 'substring', analyzer: this.analyzer, indexState: 'failed' };
    if (this.state !== 'ready') {
      if (!this.worthWaiting() || !(await this.waitReady())) return this.substring();
    }
    const worker = this.worker;
    if (!worker) return this.substring();
    this.nextRequestId += 1;
    const requestId = this.nextRequestId;
    return new Promise<SearchOutcome>((resolve) => {
      this.pending.set(requestId, resolve);
      worker.post({ type: 'search', requestId, query, scopeKeys, limit });
    });
  }

  // @req FR-MEM-023 AC-4
  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.letWorkerGo();
      this.cancelIdle?.();
      this.cancelIdle = null;
      this.failures = 0;
      this.setState('disabled', { analyzer: null, reason: null, progress: null });
      return;
    }
    this.setState('idle', { analyzer: null, reason: null, progress: null });
    this.boot();
  }

  async close(): Promise<void> {
    this.cancelIdle?.();
    this.cancelTrailingPublish?.();
    this.letWorkerGo();
  }

  private start(): void {
    this.generation += 1;
    const generation = this.generation;
    this.setState('starting', { progress: null });
    this.armIdle();
    this.cancelStartupLimit?.();
    this.cancelStartupLimit = this.deps.setTimer(() => {
      this.cancelStartupLimit = null;
      if (generation === this.generation) this.fail(`the search worker start-up timed out after ${SEARCH_WORKER_STARTUP_LIMIT_MS / 1000} s`);
    }, SEARCH_WORKER_STARTUP_LIMIT_MS);
    const failStart = (error: unknown) => {
      if (generation === this.generation) this.fail(`the search worker could not start: ${error instanceof Error ? error.message : String(error)}`);
    };
    // #300 review M-1: whatever goes wrong while starting ends in failed, never in a starting that lasts.
    this.deps.loadKiwiBytes().then((kiwi) => {
      if (generation !== this.generation || !this.enabled) return;
      const worker = this.deps.startWorker();
      this.worker = worker;
      worker.onMessage((message) => { if (generation === this.generation) this.receive(message); });
      worker.onExit((reason) => { if (generation === this.generation) this.fail(reason); });
      const init: ToSearchWorker = kiwi.ok
        ? { type: 'init', dbPath: this.deps.dbPath, kiwi: kiwi.bytes, kiwiUnavailableReason: null }
        : { type: 'init', dbPath: this.deps.dbPath, kiwi: null, kiwiUnavailableReason: oneLineReason(kiwi.reason) };
      // PERF-MEM-002: the bytes are moved to the worker, never copied on this thread.
      worker.post(init, kiwi.ok ? [kiwi.bytes.wasm, ...Object.values(kiwi.bytes.model)] : []);
    }).catch(failStart);
  }

  private receive(message: FromSearchWorker): void {
    switch (message.type) {
      case 'state':
        if (message.state === 'ready') this.failures = 0;
        if (message.state !== 'loading') this.endStartupLimit();
        this.setState(message.state, { analyzer: message.analyzer, reason: message.reason === null ? null : oneLineReason(message.reason), progress: message.progress });
        if (message.state === 'ready') this.wakeWaiters(true);
        return;
      case 'searched':
        this.settle(message.requestId, { mode: 'bm25', total: message.total, hits: message.hits, analyzer: this.analyzer, indexState: this.state });
        return;
      case 'searchFailed':
        this.settle(message.requestId, this.substring());
        return;
      case 'fatal':
        this.fail(message.message);
    }
  }

  private settle(requestId: number, outcome: SearchOutcome): void {
    const resolve = this.pending.get(requestId);
    this.pending.delete(requestId);
    resolve?.(outcome);
  }

  // @req FR-MEM-020 AC-7
  private fail(reason: string): void {
    this.letWorkerGo();
    this.failures += 1;
    this.setState('failed', { reason: oneLineReason(reason), progress: null });
  }

  /** Ends the current worker on purpose; its late exit is not a failure. Waiting recalls fall back to substring. */
  private endStartupLimit(): void {
    this.cancelStartupLimit?.();
    this.cancelStartupLimit = null;
  }

  private letWorkerGo(): void {
    this.endStartupLimit();
    this.generation += 1;
    const worker = this.worker;
    this.worker = null;
    void worker?.terminate().catch(() => undefined);
    const waiting = [...this.pending.keys()];
    for (const requestId of waiting) this.settle(requestId, { mode: 'substring', analyzer: this.analyzer, indexState: 'failed' });
    this.wakeWaiters(false);
  }

  private worthWaiting(): boolean {
    if (this.state === 'idle' || this.state === 'starting' || this.state === 'loading') return true;
    return this.state === 'indexing' && this.progress !== null && this.progress.total - this.progress.done <= RECALL_WAIT_REMAINING_MAX;
  }

  private waitReady(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let cancel = () => undefined as void;
      const waiter = (ready: boolean) => {
        cancel();
        this.readyWaiters.delete(waiter);
        resolve(ready);
      };
      this.readyWaiters.add(waiter);
      cancel = this.deps.setTimer(() => waiter(false), RECALL_READY_WAIT_MS);
    });
  }

  private wakeWaiters(ready: boolean): void {
    for (const waiter of [...this.readyWaiters]) waiter(ready);
  }

  private substring(): SearchOutcome {
    return { mode: 'substring', analyzer: this.analyzer, indexState: this.state };
  }

  // @req FR-MEM-019 AC-9
  private armIdle(): void {
    this.cancelIdle?.();
    this.cancelIdle = this.deps.setTimer(() => {
      this.cancelIdle = null;
      if (!this.worker && this.state !== 'starting') return;
      if (BUSY.has(this.state)) {
        this.armIdle();
        return;
      }
      this.letWorkerGo();
      this.setState('idle', { progress: null });
    }, SEARCH_WORKER_IDLE_MS);
  }

  // @req FR-MEM-021 AC-4
  private setState(state: SearchIndexState, fields: { analyzer?: SearchAnalyzerKind | null; reason?: string | null; progress?: SearchProgress | null }): void {
    const now = this.deps.now().getTime();
    const before = { state: this.state, analyzer: this.analyzer, reason: this.reason };
    if (state !== this.state) {
      this.since = now;
      if (!BUSY.has(state)) this.busySince = null;
      else if (this.busySince === null) this.busySince = now;
    }
    this.state = state;
    if (fields.analyzer !== undefined) this.analyzer = fields.analyzer;
    if (fields.reason !== undefined) this.reason = fields.reason;
    this.progress = state === 'indexing' ? fields.progress ?? this.progress : null;
    const changed = before.state !== this.state || before.analyzer !== this.analyzer || before.reason !== this.reason;
    if (changed || now - this.lastPublishAt >= PROGRESS_PUBLISH_MS) {
      this.publishNow();
      return;
    }
    this.cancelTrailingPublish ??= this.deps.setTimer(() => {
      this.cancelTrailingPublish = null;
      this.publishNow();
    }, this.lastPublishAt + PROGRESS_PUBLISH_MS - now);
  }

  private publishNow(): void {
    this.cancelTrailingPublish?.();
    this.cancelTrailingPublish = null;
    this.lastPublishAt = this.deps.now().getTime();
    this.deps.publish(this.status());
  }
}
