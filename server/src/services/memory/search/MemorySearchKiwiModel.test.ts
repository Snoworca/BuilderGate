// OPS-MEM-001 AC-2 AC-3: MemorySearch while the Kiwi model has not been fetched yet. Recall answers by
// substring at once and says why; the worker starts once the model is there. Worker, gate and clock
// are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MemorySearch, type KiwiModelPort, type SearchWorkerPort } from './MemorySearch.js';
import type { FromSearchWorker, ToSearchWorker } from './searchProtocol.js';
import { KIWI_ANALYZER_ID } from './searchAnalyzer.js';
import { openMemoryDatabase } from '../memoryDatabase.js';
import type { SqliteDatabase } from '../../../utils/nodeSqlite.js';
import { MemoryService } from '../MemoryService.js';

class FakeWorker implements SearchWorkerPort {
  posted: ToSearchWorker[] = [];
  private listener: (message: FromSearchWorker) => void = () => undefined;
  post(message: ToSearchWorker): void { this.posted.push(message); }
  onMessage(listener: (message: FromSearchWorker) => void): void { this.listener = listener; }
  onExit(): void {}
  async terminate(): Promise<void> {}
  emit(message: FromSearchWorker): void { this.listener(message); }
}

class FakeGate implements KiwiModelPort {
  requests = 0;
  present = false;
  phase: 'missing' | 'downloading' | 'failed' = 'missing';
  reason: string | null = null;
  private listeners: Array<() => void> = [];
  available(): boolean { return this.present; }
  request(): void {
    this.requests += 1;
    if (!this.present && this.phase === 'missing') this.phase = 'downloading';
  }
  checkOnDisk(): void {}
  status() { return this.present ? { phase: 'present' as const, reason: null } : { phase: this.phase, reason: this.reason }; }
  onAvailable(listener: () => void): void { this.listeners.push(listener); }
  arrive(): void {
    this.present = true;
    for (const listener of this.listeners) listener();
  }
}

function rig(stale = 0) {
  const workers: FakeWorker[] = [];
  const gate = new FakeGate();
  const counted: string[] = [];
  const search = new MemorySearch({
    dbPath: '/data/memory.db',
    startWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
    loadKiwiBytes: async () => ({ ok: true, bytes: { wasm: new ArrayBuffer(8), model: {} } }),
    kiwiAvailable: () => gate.available(),
    kiwiModel: gate,
    countStale: (id) => { counted.push(id); return stale; },
    now: () => new Date(Date.UTC(2026, 11, 9)),
    // The recall wait (5 s) runs short here so a regression fails instead of hanging; longer timers never fire.
    setTimer: (fn, ms) => {
      if (ms > 5_000) return () => undefined;
      const timer = setTimeout(fn, 20);
      return () => clearTimeout(timer);
    },
    publish: () => undefined,
  });
  return { search, workers, gate, counted };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('OPS-MEM-001 AC-3: before the model is there recall answers by substring at once, says so, and starts no worker', async () => {
  const { search, workers, gate } = rig(5);
  const outcome = await search.search('기억', [''], 10);
  assert.equal(outcome.mode, 'substring');
  assert.equal(outcome.kiwiModel, 'downloading');
  assert.equal(gate.requests, 1, 'the first need asks for the model');
  await flush();
  assert.equal(workers.length, 0);
  assert.equal(search.status().state, 'idle');
  assert.match(search.status().reason ?? '', /Kiwi model/);
});

test('OPS-MEM-001 AC-3: a failed download keeps substring answers and names the failure', async () => {
  const { search, gate } = rig();
  gate.phase = 'failed';
  gate.reason = 'getaddrinfo ENOTFOUND github.com';
  const outcome = await search.search('q', [''], 10);
  assert.equal(outcome.mode, 'substring');
  assert.equal(outcome.kiwiModel, 'failed');
  assert.match(search.status().reason ?? '', /ENOTFOUND/);
});

test('OPS-MEM-001 AC-2: at boot with items waiting the model is asked for and no basic-analyzer worker starts', async () => {
  const { search, workers, gate, counted } = rig(3);
  search.boot();
  await flush();
  assert.equal(gate.requests, 1);
  assert.equal(workers.length, 0);
  assert.deepEqual(counted, [KIWI_ANALYZER_ID]);
});

test('OPS-MEM-001 AC-2: when the model arrives the worker starts with Kiwi and recall moves to BM25', async () => {
  const { search, workers, gate } = rig(3);
  search.touch();
  assert.equal(workers.length, 0);
  gate.arrive();
  await flush();
  assert.equal(workers.length, 1);
  const init = workers[0].posted[0] as Extract<ToSearchWorker, { type: 'init' }>;
  assert.ok(init.kiwi, 'the worker gets the Kiwi bytes');
  workers[0].emit({ type: 'state', corpus: 'memory', state: 'ready', analyzer: 'kiwi', reason: null, progress: null });
  const pending = search.search('q', [''], 10);
  const request = workers[0].posted.at(-1) as Extract<ToSearchWorker, { type: 'search' }>;
  workers[0].emit({ type: 'searched', corpus: 'memory', requestId: request.requestId, total: 0, hits: [] });
  const outcome = await pending;
  assert.equal(outcome.mode, 'bm25');
  assert.equal(outcome.kiwiModel, undefined);
});

test('OPS-MEM-001 AC-3: a disabled memory search never asks for the model', async () => {
  const { search, gate } = rig(3);
  search.setEnabled(false);
  await search.search('q', [''], 10);
  search.touch();
  assert.equal(gate.requests, 0);
});

test('OPS-MEM-001 AC-3: recall carries the model state in its search field', async () => {
  const opened = await openMemoryDatabase(':memory:');
  const db = (opened as { db: SqliteDatabase }).db;
  const { search } = rig();
  const memory = new MemoryService({
    db, now: () => new Date(), tabOf: () => ({ workspaceId: 'ws-1', alias: 'A' }), workspaceExists: () => true, search,
  });
  try {
    memory.remember('key-a', { content: 'Prefer pnpm over npm', scope: 'global' });
    const answer = await memory.recall('key-a', { query: 'PNPM' }) as Record<string, any>;
    assert.deepEqual(answer.memories.map((item: Record<string, any>) => item.content), ['Prefer pnpm over npm']);
    assert.deepEqual(answer.search, { mode: 'substring', analyzer: null, indexState: 'idle', kiwiModel: 'downloading' });
  } finally {
    db.close();
  }
});
