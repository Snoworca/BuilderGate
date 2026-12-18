// FR-MEM-019 AC-9: the worker shared by memory and decision search (FR-DEC-024 AC-5) counts both corpora: it ends ten
// minutes after the last request of either corpus, and at boot it starts only when one of them has items to re-analyze.
// The worker, the Kiwi model gate, the clock and the timers are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DecisionCorpusSearch, MemorySearch, SEARCH_WORKER_IDLE_MS, SearchHost, type KiwiModelPort, type SearchWorkerPort } from './MemorySearch.js';
import { BASIC_ANALYZER_ID, KIWI_ANALYZER_ID } from './searchAnalyzer.js';
import type { FromSearchWorker, SearchCorpus, ToSearchWorker } from './searchProtocol.js';

class FakeWorker implements SearchWorkerPort {
  posted: ToSearchWorker[] = [];
  terminated = false;
  private messageListener: (message: FromSearchWorker) => void = () => undefined;
  post(message: ToSearchWorker): void { this.posted.push(message); }
  onMessage(listener: (message: FromSearchWorker) => void): void { this.messageListener = listener; }
  onExit(): void {}
  async terminate(): Promise<void> { this.terminated = true; }
  emit(message: FromSearchWorker): void { this.messageListener(message); }
  inits(): string { return this.posted.filter((m) => m.type === 'init').map((m) => m.corpus).join(','); }
}

class FakeGate implements KiwiModelPort {
  requests = 0;
  available(): boolean { return false; }
  request(): void { this.requests += 1; }
  checkOnDisk(): void {}
  status() { return { phase: 'missing' as const, reason: null }; }
  onAvailable(): void {}
}

function rig(options: { memoryStale?: number; kiwi?: boolean; gate?: FakeGate } = {}) {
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
    kiwiAvailable: () => options.kiwi ?? true,
    kiwiModel: options.gate,
    setTimer,
  });
  const memory = new MemorySearch({
    host, dbPath: '/data/memory.db', countStale: () => options.memoryStale ?? 0, now: () => new Date(clock), setTimer, publish: () => undefined,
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

test('FR-MEM-019 AC-9: at boot with nothing to re-analyze in either corpus no worker starts and memory is idle', async () => {
  const r = rig({ memoryStale: 0 });
  r.memory.boot();
  r.decision.boot(() => 0);
  await r.advance(0);
  assert.equal(r.workers.length, 0);
  assert.equal(r.memory.status().state, 'idle');
});

test('FR-MEM-019 AC-9: at boot with decision parts to re-analyze the worker starts for the decision corpus and memory stays idle', async () => {
  const r = rig({ memoryStale: 0 });
  r.memory.boot();
  r.decision.boot(() => 4);
  await r.advance(0);
  assert.equal(r.workers.length, 1, 'the decision corpus counts at boot');
  assert.equal(r.worker().inits(), 'decision');
  assert.equal(r.memory.status().state, 'idle', 'memory has nothing to analyze and was not asked for');
  r.worker().emit(ready('decision'));
  const pending = r.decision.search('배포', [''], 10);
  await r.advance(0);
  const request = r.worker().posted.filter((m): m is Extract<ToSearchWorker, { type: 'search' }> => m.type === 'search').at(-1)!;
  r.worker().emit({ type: 'searched', corpus: 'decision', requestId: request.requestId, total: 0, hits: [] });
  assert.equal((await pending).mode, 'index', 'the first decision search after boot answers from the index the boot started');
});

test('FR-MEM-019 AC-9: at boot with memory items to re-analyze the worker starts once and a decision corpus with nothing stale does not join it', async () => {
  const r = rig({ memoryStale: 2 });
  r.memory.boot();
  r.decision.boot(() => 0);
  await r.advance(0);
  assert.equal(r.workers.length, 1);
  assert.equal(r.worker().inits(), 'memory');
  assert.equal(r.memory.status().state, 'starting');
});

test('FR-MEM-019 AC-9: the decision boot check counts against the analyzer the worker will use', () => {
  const seen: string[] = [];
  for (const kiwi of [true, false]) rig({ kiwi }).decision.boot((analyzerId) => { seen.push(analyzerId); return 0; });
  assert.equal(seen.join(','), KIWI_ANALYZER_ID + ',' + BASIC_ANALYZER_ID);
});

test('FR-MEM-019 AC-9: while the Kiwi model is absent the decision boot starts no worker and never asks for the model', async () => {
  const gate = new FakeGate();
  const r = rig({ gate });
  r.decision.boot(() => 5);
  await r.advance(0);
  assert.equal(r.workers.length, 0);
  assert.equal(gate.requests, 0, 'FR-DEC-024 AC-6: decision search never starts a model download');
  assert.equal(r.memory.status().state, 'idle');
});

test('FR-MEM-019 AC-9: a decision request keeps the shared worker alive; ten minutes after the last request of either corpus it ends, memory is idle and the next memory tool call restarts it', async () => {
  const r = rig();
  r.memory.touch();
  await r.advance(0);
  r.worker().emit(ready('memory'));
  await r.advance(SEARCH_WORKER_IDLE_MS - 60_000);
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  r.worker().emit(ready('decision'));
  await r.advance(SEARCH_WORKER_IDLE_MS - 60_000);
  const kept = { terminated: r.worker().terminated, memory: r.memory.status().state };
  assert.equal(JSON.stringify(kept), JSON.stringify({ terminated: false, memory: 'ready' }), 'a memory request 18 minutes ago, a decision request 9 minutes ago');
  await r.advance(60_000);
  const ended = { terminated: r.worker().terminated, memory: r.memory.status().state, workers: r.workers.length };
  assert.equal(JSON.stringify(ended), JSON.stringify({ terminated: true, memory: 'idle', workers: 1 }));
  r.memory.touch();
  await r.advance(0);
  const restarted = { workers: r.workers.length, inits: r.worker().inits(), memory: r.memory.status().state };
  assert.equal(JSON.stringify(restarted), JSON.stringify({ workers: 2, inits: 'memory', memory: 'starting' }));
});
