// The main-thread side of the search worker (#300, FR-DEC-024 AC-5). One process-level SearchHost owns the worker's
// life: started on the first request of either corpus (or at boot when items of either corpus wait for analysis), ended after
// ten minutes without a request of either corpus, restarted once after a failure (FR-MEM-019 AC-9, FR-MEM-020 AC-7).
// One client per corpus: MemorySearch decides whether a recall is answered by BM25 or by the substring ranking
// (FR-MEM-020 AC-5) and reports the index state (FR-MEM-021); DecisionCorpusSearch answers decision search.
// Nothing here blocks: Kiwi, analysis and scoring run on the worker (PERF-MEM-002).
import type { SearchHit } from './bm25Index.js';
import { BASIC_ANALYZER_ID, KIWI_ANALYZER_ID, type SearchAnalyzerKind } from './searchAnalyzer.js';
import type { FromSearchWorker, KiwiBytes, SearchCorpus, SearchIndexState, SearchProgress, ToSearchWorker } from './searchProtocol.js';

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
  /** FR-DEC-024 AC-6: checks a model already in the data folder against its pinned hashes; never fetches. */
  checkOnDisk(): void;
  status(): { phase: 'present' | 'missing' | 'checking' | 'downloading' | 'failed'; reason: string | null };
  onAvailable(listener: () => void): void;
}

export type KiwiModelPhase = ReturnType<KiwiModelPort['status']>['phase'];

export interface SearchHostDeps {
  startWorker: () => SearchWorkerPort;
  loadKiwiBytes: () => Promise<KiwiBytesResult>;
  /** Whether the Kiwi files are present, so the boot check counts against the analyzer the worker will use. */
  kiwiAvailable: () => boolean;
  setTimer: (fn: () => void, ms: number) => () => void;
  /** OPS-MEM-001: while it is not available no worker starts and recall answers by substring. */
  kiwiModel?: KiwiModelPort;
}

interface MemorySearchClientDeps {
  dbPath: string;
  /** Items the given analyzer has not analyzed (NULL included). */
  countStale: (analyzerId: string) => number;
  now: () => Date;
  setTimer: (fn: () => void, ms: number) => () => void;
  publish: (status: SearchStatus) => void;
}

/** The shared host of the server (FR-DEC-024 AC-5), or the worker parts to build a host of its own. */
export type MemorySearchDeps = MemorySearchClientDeps & ({ host: SearchHost } | SearchHostDeps);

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
// @req FR-DEC-024 AC-5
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

type StateMessage = Extract<FromSearchWorker, { type: 'state' }>;

/** What the host tells the client of one corpus. */
export interface SearchCorpusListener {
  state(message: StateMessage): void;
  /** The worker failed while this corpus was using it. */
  failed(reason: string): void;
  /** The worker was stopped after ten idle minutes. */
  stopped(): void;
  /** Starting, loading or indexing: the idle stop waits for it. */
  busy(): boolean;
}

/** 'joined': the corpus was added to a worker that runs or starts already. */
export type SearchHostRequest = 'active' | 'started' | 'joined' | 'failed' | 'model-missing';

/** 'dropped': the worker went away before it answered; 'unavailable': the corpus is not loaded on a worker. */
export type SearchHostAnswer = { total: number; hits: SearchHit[] } | SearchHostRefusal;
type SearchHostRefusal = 'failed' | 'dropped' | 'unavailable';
// @req FR-DEC-024 AC-1
/** offsets[i]: where the analyzer found the first term of the query in texts[i] (SearchAnalyzer.firstTermAt), or null. */
export type SearchHostLocated = { offsets: Array<number | null> } | SearchHostRefusal;
/** What the worker answers a search or a locate with. */
type WorkerReply = Exclude<SearchHostAnswer, SearchHostRefusal> | Exclude<SearchHostLocated, SearchHostRefusal>;

interface AttachedCorpus {
  dbPath: string;
  listener: SearchCorpusListener;
  /** Asked for the worker since it last stopped or failed. */
  wanted: boolean;
  /** Its init has been posted to the current worker. */
  inited: boolean;
  /** Init errors of this corpus in a row (a fatal that names it); its own ready resets it. */
  failures: number;
}

// @req FR-DEC-024 AC-5
/**
 * The one search worker of the process: it starts the worker, stops it after ten minutes without a request of either
 * corpus, gates the Kiwi model (it never asks for a download; the memory client does) and holds the worker's
 * consecutive-failure count; each corpus also counts the init errors of its own store. Each corpus is initialised on the worker when it first asks for it; Kiwi's bytes go
 * with the first init of a worker only, so the worker loads Kiwi once.
 */
export class SearchHost {
  private worker: SearchWorkerPort | null = null;
  private starting = false;
  /**
   * The start-up limit (FR-MEM-020 AC-8) of the init at the head of initQueue: a fixed deadline armed when the worker
   * starts or an init becomes the head, stopped when the head reports indexing or ready (indexing has no limit).
   */
  private cancelStartupLimit: (() => void) | null = null;
  /**
   * The inits posted to the current worker that have not finished, in posting order. The worker handles them one at a
   * time in that order (FR-MEM-019 AC-10), so the head is the one it works on; a released corpus's init stays here until
   * the worker reports its end, since the worker cannot abort it.
   */
  private readonly initQueue: SearchCorpus[] = [];
  /** Bumped whenever the current worker is let go, so its late events are ignored. */
  private generation = 0;
  private failures = 0;
  private lastFailure: string | null = null;
  private kiwi: KiwiBytesResult | null = null;
  private kiwiSent = false;
  private nextRequestId = 0;
  private readonly corpora = new Map<SearchCorpus, AttachedCorpus>();
  private readonly pending = new Map<number, { corpus: SearchCorpus; resolve: (answer: WorkerReply | SearchHostRefusal) => void }>();
  private cancelIdle: (() => void) | null = null;

  constructor(private readonly deps: SearchHostDeps) {}

  get kiwiModel(): KiwiModelPort | undefined {
    return this.deps.kiwiModel;
  }

  kiwiAvailable(): boolean {
    return this.deps.kiwiAvailable();
  }

  running(): boolean {
    return this.worker !== null || this.starting;
  }

  lastFailureReason(): string | null {
    return this.lastFailure;
  }

  attach(corpus: SearchCorpus, dbPath: string, listener: SearchCorpusListener): void {
    this.detach(corpus);
    this.corpora.set(corpus, { dbPath, listener, wanted: false, inited: false, failures: 0 });
  }

  // @req FR-MEM-023 AC-4
  /**
   * The corpus leaves the worker; the worker stops when no other corpus uses it. Its init, if the worker has not finished
   * it, stays under the start-up limit, so the shared worker cannot stay starting forever.
   */
  detach(corpus: SearchCorpus): void {
    const attached = this.corpora.get(corpus);
    if (!attached) return;
    this.corpora.delete(corpus);
    this.release(corpus, attached);
  }

  /** The corpus no longer uses the worker: it has left the corpora or is no longer wanted. */
  private release(corpus: SearchCorpus, attached: AttachedCorpus): void {
    if (attached.inited) this.worker?.post({ type: 'detach', corpus });
    this.settleCorpus(corpus, 'dropped');
    if (![...this.corpora.values()].some((entry) => entry.wanted)) {
      this.cancelIdle?.();
      this.cancelIdle = null;
      this.letWorkerGo();
    }
  }

  /** FR-MEM-020 AC-7: memory turned on again starts over. */
  resetFailures(): void {
    this.failures = 0;
  }

  /** A request of one corpus: keeps the worker alive and starts it (once after a failure) when it is not running. */
  request(corpus: SearchCorpus): SearchHostRequest {
    const attached = this.corpora.get(corpus);
    if (!attached) return 'failed';
    // @req FR-DEC-024 AC-5: a corpus whose own store failed twice in a row stays failed; the worker goes on for the other.
    if (attached.failures >= FAILURES_BEFORE_GIVING_UP) return 'failed';
    this.armIdle();
    if (this.running()) {
      if (attached.wanted) return 'active';
      this.want(corpus, attached);
      return 'joined';
    }
    if (this.failures >= FAILURES_BEFORE_GIVING_UP) return 'failed';
    // @req FR-DEC-024 AC-6: no worker without the model; asking for the download is left to the caller.
    const model = this.deps.kiwiModel;
    if (model && !model.available()) return 'model-missing';
    this.start(corpus);
    this.want(corpus, attached);
    return 'started';
  }

  post(corpus: SearchCorpus, message: ToSearchWorker): void {
    if (this.corpora.get(corpus)?.inited) this.worker?.post(message);
  }

  search(corpus: SearchCorpus, query: string, scopeKeys: string[], limit: number): Promise<SearchHostAnswer> {
    return this.ask(corpus, (requestId) => ({ type: 'search', corpus, requestId, query, scopeKeys, limit }));
  }

  // @req FR-DEC-024 AC-1
  locate(corpus: SearchCorpus, query: string, texts: string[]): Promise<SearchHostLocated> {
    return this.ask(corpus, (requestId) => ({ type: 'locate', corpus, requestId, query, texts }));
  }

  /** Posts one request of a corpus; its reply (matched by requestId) is of the kind the message asks for. */
  private ask<T extends WorkerReply>(corpus: SearchCorpus, message: (requestId: number) => ToSearchWorker): Promise<T | SearchHostRefusal> {
    const worker = this.worker;
    if (!worker || !this.corpora.get(corpus)?.inited) return Promise.resolve('unavailable');
    this.nextRequestId += 1;
    const requestId = this.nextRequestId;
    return new Promise<T | SearchHostRefusal>((resolve) => {
      this.pending.set(requestId, { corpus, resolve: resolve as (answer: WorkerReply | SearchHostRefusal) => void });
      worker.post(message(requestId));
    });
  }

  /** A corpus that joins a running worker queues its init behind the inits the worker has not finished. */
  private want(corpus: SearchCorpus, attached: AttachedCorpus): void {
    attached.wanted = true;
    if (this.worker) this.init(corpus, attached);
  }

  // @req FR-MEM-020 AC-8
  private armStartupLimit(): void {
    this.stopStartupLimit();
    const generation = this.generation;
    this.cancelStartupLimit = this.deps.setTimer(() => {
      this.cancelStartupLimit = null;
      if (generation === this.generation) this.fail(`the search worker start-up timed out after ${SEARCH_WORKER_STARTUP_LIMIT_MS / 1000} s`);
    }, SEARCH_WORKER_STARTUP_LIMIT_MS);
  }

  private stopStartupLimit(): void {
    this.cancelStartupLimit?.();
    this.cancelStartupLimit = null;
  }

  // @req FR-MEM-020 AC-8
  // @req FR-DEC-024 AC-5
  /**
   * A state or a corpus-scoped fatal of one init. A message for a later init means the inits before it finished. The
   * head's own loading leaves its deadline alone; indexing stops it; its end makes the next init the head with a fresh one.
   */
  private initProgress(corpus: SearchCorpus, progress: 'loading' | 'indexing' | 'finished'): void {
    const position = this.initQueue.indexOf(corpus);
    if (position === -1) return;
    if (position > 0) {
      this.initQueue.splice(0, position);
      this.armStartupLimit();
    }
    if (progress === 'loading') return;
    this.stopStartupLimit();
    if (progress !== 'finished') return;
    this.initQueue.shift();
    if (this.initQueue.length > 0) this.armStartupLimit();
  }

  private start(starter: SearchCorpus): void {
    this.generation += 1;
    const generation = this.generation;
    this.starting = true;
    this.kiwiSent = false;
    this.armStartupLimit();
    const failStart = (error: unknown) => {
      if (generation === this.generation) this.fail(`the search worker could not start: ${error instanceof Error ? error.message : String(error)}`);
    };
    // #300 review M-1: whatever goes wrong while starting ends in failed, never in a starting that lasts.
    this.deps.loadKiwiBytes().then((kiwi) => {
      if (generation !== this.generation) return;
      this.kiwi = kiwi;
      const worker = this.deps.startWorker();
      this.worker = worker;
      this.starting = false;
      worker.onMessage((message) => {
        if (generation !== this.generation) return;
        this.receive(message);
      });
      worker.onExit((reason) => { if (generation === this.generation) this.fail(reason); });
      // @req FR-MEM-020 AC-8: the worker handles inits one at a time in order, so the corpus that started it goes first
      // and is the head under the deadline armed at the start; an init queued behind it gets its own when it becomes the head.
      const wanted = [...this.corpora].filter(([, attached]) => attached.wanted);
      wanted.sort(([a], [b]) => Number(b === starter) - Number(a === starter));
      for (const [corpus, attached] of wanted) this.init(corpus, attached);
    }).catch(failStart);
  }

  private init(corpus: SearchCorpus, attached: AttachedCorpus): void {
    const worker = this.worker;
    const kiwi = this.kiwi;
    if (!worker || !kiwi || attached.inited) return;
    attached.inited = true;
    if (this.initQueue.length === 0 && !this.cancelStartupLimit) this.armStartupLimit();
    this.initQueue.push(corpus);
    if (!kiwi.ok) {
      worker.post({ type: 'init', corpus, dbPath: attached.dbPath, kiwi: null, kiwiUnavailableReason: oneLineReason(kiwi.reason) });
      return;
    }
    const first = !this.kiwiSent;
    this.kiwiSent = true;
    // PERF-MEM-002: the bytes are moved to the worker, never copied on this thread.
    worker.post({ type: 'init', corpus, dbPath: attached.dbPath, kiwi: first ? kiwi.bytes : null, kiwiUnavailableReason: null },
      first ? [kiwi.bytes.wasm, ...Object.values(kiwi.bytes.model)] : []);
  }

  private receive(message: FromSearchWorker): void {
    switch (message.type) {
      case 'state': {
        this.initProgress(message.corpus, message.state === 'ready' ? 'finished' : message.state);
        const attached = this.corpora.get(message.corpus);
        if (!attached) return;
        if (message.state === 'ready') {
          this.failures = 0;
          attached.failures = 0;
        }
        attached.listener.state(message);
        return;
      }
      case 'searched':
        this.settle(message.requestId, { total: message.total, hits: message.hits });
        return;
      case 'located':
        this.settle(message.requestId, { offsets: message.offsets });
        return;
      case 'searchFailed':
        this.settle(message.requestId, 'failed');
        return;
      case 'fatal': {
        if (message.corpus === null) {
          this.fail(message.message);
          return;
        }
        this.initProgress(message.corpus, 'finished');
        const attached = this.corpora.get(message.corpus);
        if (attached?.inited) this.failCorpus(message.corpus, attached, message.message);
      }
    }
  }

  // @req FR-MEM-021 AC-2
  // @req FR-DEC-024 AC-5: the init of one corpus failed; the worker stays for the other corpus.
  private failCorpus(corpus: SearchCorpus, attached: AttachedCorpus, reason: string): void {
    attached.wanted = false;
    this.release(corpus, attached);
    attached.inited = false;
    attached.failures += 1;
    attached.listener.failed(reason);
  }

  private settle(requestId: number, answer: WorkerReply | SearchHostRefusal): void {
    const entry = this.pending.get(requestId);
    this.pending.delete(requestId);
    entry?.resolve(answer);
  }

  private settleCorpus(corpus: SearchCorpus | null, answer: SearchHostRefusal): void {
    for (const [requestId, entry] of [...this.pending]) if (corpus === null || entry.corpus === corpus) this.settle(requestId, answer);
  }

  // @req FR-MEM-020 AC-7
  private fail(reason: string): void {
    const using = [...this.corpora.values()].filter((entry) => entry.wanted);
    this.letWorkerGo();
    this.failures += 1;
    this.lastFailure = reason;
    for (const entry of using) entry.listener.failed(reason);
  }

  /** Ends the current worker on purpose; its late exit is not a failure. Waiting searches are dropped. */
  private letWorkerGo(): void {
    this.generation += 1;
    const worker = this.worker;
    this.worker = null;
    this.starting = false;
    this.stopStartupLimit();
    this.initQueue.length = 0;
    for (const entry of this.corpora.values()) {
      entry.wanted = false;
      entry.inited = false;
    }
    void worker?.terminate().catch(() => undefined);
    this.settleCorpus(null, 'dropped');
  }

  // @req FR-MEM-019 AC-9
  private armIdle(): void {
    this.cancelIdle?.();
    this.cancelIdle = this.deps.setTimer(() => {
      this.cancelIdle = null;
      if (!this.running()) return;
      const using = [...this.corpora.values()].filter((entry) => entry.wanted);
      if (using.some((entry) => entry.listener.busy())) {
        this.armIdle();
        return;
      }
      this.letWorkerGo();
      for (const entry of using) entry.listener.stopped();
    }, SEARCH_WORKER_IDLE_MS);
  }
}

export class MemorySearch {
  private state: SearchIndexState = 'idle';
  private analyzer: SearchAnalyzerKind | null = null;
  private progress: SearchProgress | null = null;
  private reason: string | null = null;
  private since: number;
  private busySince: number | null = null;
  private enabled = true;
  /**
   * Set while the synchronous turn of a touch that restarted the worker from failed lasts. MemoryService.recall touches
   * and then searches in that same turn, so its search still counts as failed; a restart made by another memory tool
   * is cleared before any later recall and leaves an ordinary starting index.
   */
  private restartedFromFailed = false;
  private readonly host: SearchHost;
  private readonly readyWaiters = new Set<(ready: boolean) => void>();
  private cancelTrailingPublish: (() => void) | null = null;
  private lastPublishAt = Number.NEGATIVE_INFINITY;
  private readonly listener: SearchCorpusListener = {
    state: (message) => this.receive(message),
    failed: (reason) => {
      this.setState('failed', { reason: oneLineReason(reason), progress: null });
      this.wakeWaiters(false);
    },
    stopped: () => {
      this.setState('idle', { progress: null });
      this.wakeWaiters(false);
    },
    busy: () => BUSY.has(this.state),
  };

  constructor(private readonly deps: MemorySearchDeps) {
    this.since = deps.now().getTime();
    this.host = 'host' in deps ? deps.host : new SearchHost(deps);
    this.host.attach('memory', deps.dbPath, this.listener);
    // @req OPS-MEM-001 AC-2: once the model is there the search starts as it would have at boot.
    this.host.kiwiModel?.onAvailable(() => {
      if (!this.enabled) return;
      this.setState(this.state, { reason: null });
      this.boot();
    });
  }

  private modelWaitReason(): string | null {
    const model = this.host.kiwiModel;
    if (!model || model.available()) return null;
    const { phase, reason } = model.status();
    if (phase === 'failed') return reason ?? 'the Kiwi model could not be downloaded';
    return 'the Kiwi model is being downloaded on first use; recall answers by substring until it is ready';
  }

  // @req FR-MEM-021 AC-1 AC-2 AC-5
  status(): SearchStatus {
    const now = this.deps.now().getTime();
    const waiting = this.enabled && this.state === 'idle' && !this.host.running() ? this.modelWaitReason() : null;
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
    const model = this.host.kiwiModel;
    if (model && !model.available()) {
      if (this.deps.countStale(KIWI_ANALYZER_ID) > 0) model.request();
      return;
    }
    const analyzerId = this.host.kiwiAvailable() ? KIWI_ANALYZER_ID : BASIC_ANALYZER_ID;
    if (this.deps.countStale(analyzerId) > 0) this.touch();
  }

  /** A memory tool call: keeps the worker alive and starts it when it is not running (FR-MEM-019 AC-9, FR-MEM-020 AC-7). */
  touch(): void {
    if (!this.enabled) return;
    const wasFailed = this.state === 'failed';
    const outcome = this.host.request('memory');
    if (outcome === 'started' || outcome === 'joined') {
      this.setState('starting', { progress: null });
      if (wasFailed) {
        this.restartedFromFailed = true;
        queueMicrotask(() => { this.restartedFromFailed = false; });
      }
    }
    // @req OPS-MEM-001 AC-3: the model is still being fetched (or could not be); asks for it.
    else if (outcome === 'model-missing') this.host.kiwiModel?.request();
    else if (outcome === 'failed' && this.state !== 'failed') this.setState('failed', { reason: oneLineReason(this.host.lastFailureReason() ?? 'the search worker failed'), progress: null });
  }

  // @req FR-MEM-019 AC-2 AC-10
  changed(id: number): void {
    this.host.post('memory', { type: 'changed', corpus: 'memory', id });
  }

  removed(id: number): void {
    this.host.post('memory', { type: 'removed', corpus: 'memory', id });
  }

  // @req FR-MEM-020 AC-5 AC-6
  async search(query: string, scopeKeys: string[], limit: number): Promise<SearchOutcome> {
    if (!this.enabled) return this.substring();
    // @req FR-MEM-020 AC-5 AC-7
    // MemoryService touches before it searches, so the restart from failed may already be under way.
    const failedBefore = this.state === 'failed' || this.restartedFromFailed;
    this.touch();
    this.restartedFromFailed = false;
    // @req OPS-MEM-001 AC-3: no wait for a model that is still being fetched; the answer says so.
    const model = this.host.kiwiModel;
    if (model && !model.available() && !this.host.running()) {
      return { mode: 'substring', analyzer: this.analyzer, indexState: this.state, kiwiModel: model.status().phase };
    }
    if (failedBefore) return { mode: 'substring', analyzer: this.analyzer, indexState: 'failed' };
    if (this.state !== 'ready') {
      if (!this.worthWaiting() || !(await this.waitReady())) return this.substring();
    }
    const answer = await this.host.search('memory', query, scopeKeys, limit);
    if (answer === 'dropped') return { mode: 'substring', analyzer: this.analyzer, indexState: 'failed' };
    if (answer === 'failed' || answer === 'unavailable') return this.substring();
    return { mode: 'bm25', total: answer.total, hits: answer.hits, analyzer: this.analyzer, indexState: this.state };
  }

  // @req FR-MEM-023 AC-4
  // @req FR-DEC-024 AC-5: off detaches the memory corpus only; on again resets the host failure count and boots.
  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.host.detach('memory');
      this.wakeWaiters(false);
      this.setState('disabled', { analyzer: null, reason: null, progress: null });
      return;
    }
    this.host.resetFailures();
    this.host.attach('memory', this.deps.dbPath, this.listener);
    this.setState('idle', { analyzer: null, reason: null, progress: null });
    this.boot();
  }

  async close(): Promise<void> {
    this.cancelTrailingPublish?.();
    this.host.detach('memory');
    this.wakeWaiters(false);
  }

  private receive(message: StateMessage): void {
    this.setState(message.state, { analyzer: message.analyzer, reason: message.reason === null ? null : oneLineReason(message.reason), progress: message.progress });
    if (message.state === 'ready') this.wakeWaiters(true);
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

/** How a decision search was answered: by the BM25 index, or not (the caller then matches by substring). */
export type DecisionCorpusAnswer = { mode: 'index'; total: number; hits: SearchHit[] } | { mode: 'substring' };

// @req FR-DEC-024 AC-5 AC-6
/**
 * The decision corpus client. It never waits for the index and never asks for the Kiwi model: until its index is
 * ready (or while the model is absent) it answers substring and asks the host to start, so the next search can use it.
 * Its methods match the decision module's DecisionSearchIndex port, which this module does not import.
 */
export class DecisionCorpusSearch {
  private state: SearchIndexState = 'idle';
  private readonly listener: SearchCorpusListener = {
    state: (message) => { this.state = message.state; },
    failed: () => { this.state = 'failed'; },
    stopped: () => { this.state = 'idle'; },
    busy: () => BUSY.has(this.state),
  };

  constructor(private readonly host: SearchHost, dbPath: string) {
    host.attach('decision', dbPath, this.listener);
  }

  changed(id: number): void {
    this.host.post('decision', { type: 'changed', corpus: 'decision', id });
  }

  removed(id: number): void {
    this.host.post('decision', { type: 'removed', corpus: 'decision', id });
  }

  // @req FR-MEM-019 AC-9
  // @req FR-DEC-024 AC-6: while the Kiwi model is absent nothing starts and no download is asked for; a model an earlier
  // run left in the data folder is checked without fetching, and the boot goes on once it (or a download by memory) is there.
  /** At boot: starts the shared worker only when decision parts wait for analysis by the analyzer it will use. */
  boot(countStale: (analyzerId: string) => number): void {
    const model = this.host.kiwiModel;
    if (model && !model.available()) {
      model.onAvailable(() => this.boot(countStale));
      model.checkOnDisk();
      return;
    }
    const analyzerId = this.host.kiwiAvailable() ? KIWI_ANALYZER_ID : BASIC_ANALYZER_ID;
    if (countStale(analyzerId) > 0) this.request();
  }

  async search(query: string, scopeKeys: readonly string[], limit: number): Promise<DecisionCorpusAnswer> {
    this.request();
    if (this.state !== 'ready') return { mode: 'substring' };
    const answer = await this.host.search('decision', query, [...scopeKeys], limit);
    if (typeof answer === 'string') return { mode: 'substring' };
    return { mode: 'index', total: answer.total, hits: answer.hits };
  }

  // @req FR-DEC-024 AC-1
  /** Where the analyzer finds the first term of the query in each text; null while the index cannot answer. */
  async locate(query: string, texts: readonly string[]): Promise<Array<number | null> | null> {
    if (this.state !== 'ready') return null;
    const answer = await this.host.locate('decision', query, [...texts]);
    return typeof answer === 'string' ? null : answer.offsets;
  }

  close(): void {
    this.host.detach('decision');
  }

  private request(): void {
    const outcome = this.host.request('decision');
    if (outcome === 'started' || outcome === 'joined') this.state = 'starting';
  }
}
