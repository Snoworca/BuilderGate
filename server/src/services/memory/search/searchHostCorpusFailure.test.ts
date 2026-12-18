// FR-DEC-024 AC-5, FR-MEM-020 AC-8, FR-MEM-021 AC-2: how the shared search host treats the start-up limit and a
// failure that belongs to one corpus. The worker, the clock and the timers are stand-ins; the stand-in worker answers the
// inits in the order they were posted, as the real worker handles its messages one at a time (FR-MEM-019 AC-10).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DecisionCorpusSearch, MemorySearch, SearchHost, type SearchWorkerPort } from './MemorySearch.js';
import type { FromSearchWorker, SearchCorpus, ToSearchWorker } from './searchProtocol.js';

class FakeWorker implements SearchWorkerPort {
  posted: ToSearchWorker[] = [];
  terminated = false;
  private messageListener: (message: FromSearchWorker) => void = () => undefined;
  private exitListener: (reason: string) => void = () => undefined;
  post(message: ToSearchWorker): void { this.posted.push(message); }
  onMessage(listener: (message: FromSearchWorker) => void): void { this.messageListener = listener; }
  onExit(listener: (reason: string) => void): void { this.exitListener = listener; }
  async terminate(): Promise<void> { this.terminated = true; }
  emit(message: FromSearchWorker): void { this.messageListener(message); }
  inits(): SearchCorpus[] { return this.posted.filter((m) => m.type === 'init').map((m) => m.corpus); }
}

function rig(options: { stale?: number } = {}) {
  let clock = Date.UTC(2026, 11, 18, 0, 0, 0);
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const workers: FakeWorker[] = [];
  const setTimer = (fn: () => void, ms: number) => {
    const timer = { at: clock + ms, fn, live: true };
    timers.push(timer);
    return () => { timer.live = false; };
  };
  const host = new SearchHost({
    startWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
    loadKiwiBytes: async () => ({ ok: true, bytes: { wasm: new ArrayBuffer(8), model: {} } }),
    kiwiAvailable: () => true,
    setTimer,
  });
  const memory = new MemorySearch({
    host, dbPath: '/data/memory.db', countStale: () => options.stale ?? 0, now: () => new Date(clock), setTimer, publish: () => undefined,
  });
  const decision = new DecisionCorpusSearch(host, '/data/decisions.db');
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    memory, decision, workers,
    worker: () => workers[workers.length - 1],
    async advance(ms: number) {
      const until = clock + ms;
      for (;;) {
        await flush();
        const due = timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        clock = due.at;
        due.live = false;
        due.fn();
      }
      clock = until;
      await flush();
    },
  };
}

const ready = (corpus: SearchCorpus): FromSearchWorker => ({ type: 'state', corpus, state: 'ready', analyzer: 'kiwi', reason: null, progress: null });
const indexing = (corpus: SearchCorpus, done: number): FromSearchWorker =>
  ({ type: 'state', corpus, state: 'indexing', analyzer: 'kiwi', reason: null, progress: { done, total: 3000 } });

test('FR-DEC-024 AC-5 FR-MEM-020 AC-8: after memory is turned off and on, the corpus that starts the worker is initialised first, so a joining corpus never makes its start-up limit run out while the worker indexes', async () => {
  const r = rig({ stale: 1 });
  r.memory.setEnabled(false);
  r.memory.setEnabled(true);
  assert.equal((await r.decision.search('q', [''], 10)).mode, 'substring', 'decision joins while memory starts the worker');
  await r.advance(0);
  // The worker handles the first init it was sent; that corpus is the one that reports while it indexes.
  const first = r.worker().inits()[0];
  r.worker().emit(indexing(first, 0));
  for (let second = 5; second <= 40; second += 5) {
    await r.advance(5_000);
    r.worker().emit(indexing(first, second * 50));
  }
  const observed = { inits: r.worker().inits().join(','), terminated: r.worker().terminated, memory: r.memory.status().state, workers: r.workers.length };
  assert.equal(JSON.stringify(observed), JSON.stringify({ inits: 'memory,decision', terminated: false, memory: 'indexing', workers: 1 }));
});

test('FR-MEM-021 AC-2 FR-DEC-024 AC-5: an init error of the decision corpus fails the decision corpus only; memory stays ready on the same worker, and two in a row leave decision failed', async () => {
  const r = rig();
  const answered = new Set<ToSearchWorker>();
  /** Answers each new init: memory loads, the decision store is locked. */
  const serve = () => {
    const worker = r.worker();
    for (const message of worker.posted) {
      if (message.type !== 'init' || answered.has(message)) continue;
      answered.add(message);
      worker.emit(message.corpus === 'memory' ? ready('memory') : { type: 'fatal', corpus: 'decision', message: 'database is locked' });
    }
  };
  const memoryStates: string[] = [];
  const decisionModes: string[] = [];
  for (let round = 0; round < 5; round += 1) {
    r.memory.touch();
    await r.advance(0);
    serve();
    decisionModes.push((await r.decision.search('q', [''], 10)).mode);
    await r.advance(0);
    serve();
    memoryStates.push(r.memory.status().state);
  }
  const decisionInits = r.workers.flatMap((worker) => worker.inits()).filter((corpus) => corpus === 'decision').length;
  const observed = { workers: r.workers.length, terminated: r.worker().terminated, memoryStates: memoryStates.join(','), decisionModes: decisionModes.join(','), decisionInits };
  assert.equal(JSON.stringify(observed), JSON.stringify({
    workers: 1, terminated: false, memoryStates: 'ready,ready,ready,ready,ready', decisionModes: 'substring,substring,substring,substring,substring', decisionInits: 2,
  }));
});

test('FR-MEM-021 AC-2 FR-DEC-024 AC-5: a fatal that names no corpus is still a failure of the whole worker', async () => {
  const r = rig();
  r.memory.touch();
  await r.advance(0);
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  r.worker().emit(ready('memory'));
  r.worker().emit(ready('decision'));
  r.worker().emit({ type: 'fatal', corpus: null, message: 'out of memory' });
  const observed = { terminated: r.worker().terminated, memory: r.memory.status().state, reason: r.memory.status().reason };
  assert.equal(JSON.stringify(observed), JSON.stringify({ terminated: true, memory: 'failed', reason: 'out of memory' }));
});

const loading = (corpus: SearchCorpus): FromSearchWorker => ({ type: 'state', corpus, state: 'loading', analyzer: 'kiwi', reason: null, progress: null });

test('FR-MEM-023 AC-4 FR-DEC-024 AC-5: memory turned off while it loads hands the start-up limit to the decision corpus, whose init waits behind the memory init; the limit starts from the decision corpus\'s own first state, so the worker and the decision corpus stay', async () => {
  const r = rig();
  r.memory.touch();
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  r.worker().emit(loading('memory'));
  r.memory.setEnabled(false);
  // The worker cannot abort the memory init: it goes on indexing before it reaches the decision init.
  for (let second = 5; second <= 40; second += 5) {
    await r.advance(5_000);
    r.worker().emit(indexing('memory', second * 50));
  }
  const whileMemoryIndexes = r.worker().terminated;
  r.worker().emit(loading('decision'));
  await r.advance(29_000);
  const decisionLoading29s = r.worker().terminated;
  await r.advance(2_000);
  const decisionLoading31s = r.worker().terminated;
  const observed = { inits: r.worker().inits().join(','), whileMemoryIndexes, decisionLoading29s, decisionLoading31s, workers: r.workers.length };
  assert.equal(JSON.stringify(observed), JSON.stringify({ inits: 'memory,decision', whileMemoryIndexes: false, decisionLoading29s: false, decisionLoading31s: true, workers: 1 }));
});

test('FR-MEM-023 AC-4 FR-DEC-024 AC-5: the start-up limit handed to the decision corpus before the worker said anything stops once the worker answers for the memory init ahead of it', async () => {
  const r = rig();
  r.memory.touch();
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  r.memory.setEnabled(false);
  await r.advance(1_000);
  r.worker().emit(loading('memory'));
  for (let second = 5; second <= 40; second += 5) {
    await r.advance(5_000);
    r.worker().emit(indexing('memory', second * 50));
  }
  const whileMemoryIndexes = r.worker().terminated;
  r.worker().emit(ready('memory'));
  r.worker().emit(loading('decision'));
  await r.advance(31_000);
  const observed = { whileMemoryIndexes, decisionLoading31s: r.worker().terminated, workers: r.workers.length };
  assert.equal(JSON.stringify(observed), JSON.stringify({ whileMemoryIndexes: false, decisionLoading31s: true, workers: 1 }));
});

test('FR-MEM-020 AC-8 FR-DEC-024 AC-5: a worker that never answers still fails after the start-up limit when the corpus that started it is turned off', async () => {
  const r = rig();
  r.memory.touch();
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  r.memory.setEnabled(false);
  await r.advance(29_000);
  const at29s = r.worker().terminated;
  await r.advance(2_000);
  const observed = { at29s, at31s: r.worker().terminated, workers: r.workers.length };
  assert.equal(JSON.stringify(observed), JSON.stringify({ at29s: false, at31s: true, workers: 1 }));
});

test('FR-MEM-020 AC-8 FR-MEM-023 AC-4: memory turned off after the worker answered once, while its init stalls in loading, still lets the start-up limit end the decision corpus\'s wait; the decision corpus does not stay starting', async () => {
  const r = rig();
  r.memory.touch();
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  r.worker().emit(loading('memory'));
  r.memory.setEnabled(false);
  const decisionState = () => String(Reflect.get(r.decision, 'state'));
  const before = decisionState();
  await r.advance(31_000);
  const at31s = { decision: decisionState(), terminated: r.worker().terminated };
  await r.advance(30 * 60_000);
  const observed = { before, at31s: at31s.decision, terminated31s: at31s.terminated, after30min: decisionState(), workers: r.workers.length };
  assert.equal(JSON.stringify(observed), JSON.stringify({ before: 'starting', at31s: 'failed', terminated31s: true, after30min: 'failed', workers: 1 }));
});

test('FR-MEM-020 AC-8: the corpus\'s own loading message does not restart the start-up limit; starting plus loading over 30 s from the start of that init fails the start', async () => {
  const r = rig();
  r.memory.touch();
  await r.advance(0);
  await r.advance(20_000);
  r.worker().emit(loading('memory'));
  await r.advance(20_000);
  const observed = { memory: r.memory.status().state, terminated: r.worker().terminated, workers: r.workers.length };
  assert.equal(JSON.stringify(observed), JSON.stringify({ memory: 'failed', terminated: true, workers: 1 }));
});

test('FR-MEM-020 AC-8 FR-DEC-024 AC-5: indexing has no time limit, and a corpus that joins while the worker indexes does not make the start time out', async () => {
  const r = rig({ stale: 1 });
  r.memory.touch();
  await r.advance(0);
  r.worker().emit(loading('memory'));
  r.worker().emit(indexing('memory', 0));
  assert.equal((await r.decision.search('q', [''], 10)).mode, 'substring', 'decision joins the busy worker');
  await r.advance(0);
  r.worker().emit(indexing('memory', 50));
  await r.advance(31_000);
  const observed = { inits: r.worker().inits().join(','), memory: r.memory.status().state, terminated: r.worker().terminated, workers: r.workers.length };
  assert.equal(JSON.stringify(observed), JSON.stringify({ inits: 'memory,decision', memory: 'indexing', terminated: false, workers: 1 }));
});
