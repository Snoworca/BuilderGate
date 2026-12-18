// FR-MEM-021 AC-2: the memory search state describes the memory corpus, not the search worker shared with decision
// search (FR-DEC-024 AC-5). The worker may start, index and fail for the decision corpus while memory stays idle;
// memory is failed only when the memory corpus itself cannot use the worker. The worker, the clock and the timers are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DecisionCorpusSearch, MemorySearch, SearchHost, type SearchStatus, type SearchWorkerPort } from './MemorySearch.js';
import type { FromSearchWorker, SearchCorpus, ToSearchWorker } from './searchProtocol.js';

class FakeWorker implements SearchWorkerPort {
  posted: ToSearchWorker[] = [];
  private messageListener: (message: FromSearchWorker) => void = () => undefined;
  private exitListener: (reason: string) => void = () => undefined;
  post(message: ToSearchWorker): void { this.posted.push(message); }
  onMessage(listener: (message: FromSearchWorker) => void): void { this.messageListener = listener; }
  onExit(listener: (reason: string) => void): void { this.exitListener = listener; }
  async terminate(): Promise<void> {}
  emit(message: FromSearchWorker): void { this.messageListener(message); }
  crash(reason: string): void { this.exitListener(reason); }
  inits(): string { return this.posted.filter((m) => m.type === 'init').map((m) => m.corpus).join(','); }
}

function rig() {
  const clock = Date.UTC(2026, 11, 18, 0, 0, 0);
  const workers: FakeWorker[] = [];
  const published: SearchStatus[] = [];
  const setTimer = () => () => undefined;
  const host = new SearchHost({
    startWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
    loadKiwiBytes: async () => ({ ok: true, bytes: { wasm: new ArrayBuffer(8), model: {} } }),
    kiwiAvailable: () => true,
    setTimer,
  });
  const memory = new MemorySearch({
    host, dbPath: '/data/memory.db', countStale: () => 0, now: () => new Date(clock), setTimer, publish: (status) => published.push(status),
  });
  const decision = new DecisionCorpusSearch(host, '/data/decisions.db');
  return { memory, decision, workers, published, worker: () => workers[workers.length - 1] };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const state = (corpus: SearchCorpus, value: 'loading' | 'indexing' | 'ready', progress: { done: number; total: number } | null = null): FromSearchWorker =>
  ({ type: 'state', corpus, state: value, analyzer: 'kiwi', reason: null, progress });

/** The memory status as one comparable string: state, analyzer, progress, busySince and reason. */
function memoryLine(memory: MemorySearch): string {
  const s = memory.status();
  return [s.state, s.analyzer ?? '-', s.progress ? `${s.progress.done}/${s.progress.total}` : '-', s.busySince ?? '-', s.reason ?? '-'].join('|');
}

test('FR-MEM-021 AC-2: while the shared worker starts, loads and indexes for decision search only, the memory state stays idle and nothing is published for memory', async () => {
  const r = rig();
  await r.decision.search('배포', [''], 10);
  await flush();
  assert.equal(r.workers.length, 1, 'decision search started the shared worker');
  assert.equal(r.worker().inits(), 'decision');
  r.worker().emit(state('decision', 'loading'));
  assert.equal(memoryLine(r.memory), 'idle|-|-|-|-', 'decision loading');
  r.worker().emit(state('decision', 'indexing', { done: 3, total: 40 }));
  assert.equal(memoryLine(r.memory), 'idle|-|-|-|-', 'decision indexing');
  r.worker().emit(state('decision', 'ready'));
  assert.equal(memoryLine(r.memory), 'idle|-|-|-|-', 'decision ready');
  assert.equal(r.published.length, 0, 'no memory:search-status for decision corpus changes');

  r.memory.touch();
  await flush();
  assert.equal(r.workers.length, 1, 'memory joins the running worker');
  assert.equal(r.worker().inits(), 'decision,memory');
  assert.equal(r.memory.status().state, 'starting', 'starting: the worker prepares the memory corpus');
  r.worker().emit(state('memory', 'loading'));
  assert.equal(r.memory.status().state, 'loading');
  r.worker().emit(state('memory', 'ready'));
  assert.equal(r.memory.status().state, 'ready');
});

test('FR-MEM-021 AC-2: memory that joined a worker started by decision search turns failed when that worker fails', async () => {
  const r = rig();
  await r.decision.search('q', [''], 10);
  await flush();
  r.memory.touch();
  await flush();
  r.worker().emit(state('memory', 'ready'));
  assert.equal(r.memory.status().state, 'ready');
  r.worker().crash('worker exited with code 1');
  assert.equal(memoryLine(r.memory), 'failed|kiwi|-|-|worker exited with code 1', 'ready no longer holds: the memory corpus cannot use the worker');
  assert.equal(r.published.map((s) => s.state).at(-1), 'failed');
});

test('FR-MEM-021 AC-2: a worker failure while only decision search uses it leaves memory idle, and the memory corpus can still start the worker', async () => {
  const r = rig();
  await r.decision.search('q', [''], 10);
  await flush();
  r.worker().crash('worker exited with code 1');
  assert.equal(memoryLine(r.memory), 'idle|-|-|-|-', 'the failure belongs to the decision corpus');
  assert.equal(r.published.length, 0);

  r.memory.touch();
  await flush();
  assert.equal(r.workers.length, 2, 'one restart is still allowed');
  assert.equal(r.worker().inits(), 'memory');
  assert.equal(r.memory.status().state, 'starting');
});

test('FR-MEM-021 AC-2: memory turns failed only when the memory corpus itself cannot use the worker', async () => {
  const r = rig();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await r.decision.search('q', [''], 10);
    await flush();
    r.worker().crash(`worker exited with code ${attempt + 1}`);
  }
  assert.equal(r.workers.length, 2);
  assert.equal(memoryLine(r.memory), 'idle|-|-|-|-', 'two decision failures in a row; memory has not asked for the worker yet');

  r.memory.touch();
  await flush();
  assert.equal(r.workers.length, 2, 'no third start');
  assert.equal(memoryLine(r.memory), 'failed|-|-|-|worker exited with code 2', 'failed: the memory corpus cannot use the worker');
  assert.equal(r.published.map((s) => s.state).join(','), 'failed');
});
