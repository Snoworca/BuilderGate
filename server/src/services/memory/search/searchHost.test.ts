// FR-DEC-024 AC-5 AC-6: one process-level search host serves the memory and the decision corpus from one worker.
// The worker, the Kiwi model gate, the clock and the timers are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DecisionCorpusSearch, MemorySearch, SearchHost, type KiwiModelPort, type SearchWorkerPort } from './MemorySearch.js';
import { SEARCH_CORPORA, type FromSearchWorker, type SearchCorpus, type ToSearchWorker } from './searchProtocol.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKiwiModelGate, dataModelDir, type KiwiModelManifest } from './kiwiModelStore.js';

class FakeWorker implements SearchWorkerPort {
  posted: Array<{ message: ToSearchWorker; transfer?: readonly ArrayBuffer[] }> = [];
  terminated = false;
  private messageListener: (message: FromSearchWorker) => void = () => undefined;
  private exitListener: (reason: string) => void = () => undefined;
  post(message: ToSearchWorker, transfer?: readonly ArrayBuffer[]): void { this.posted.push({ message, transfer }); }
  onMessage(listener: (message: FromSearchWorker) => void): void { this.messageListener = listener; }
  onExit(listener: (reason: string) => void): void { this.exitListener = listener; }
  async terminate(): Promise<void> { this.terminated = true; }
  emit(message: FromSearchWorker): void { this.messageListener(message); }
  crash(reason = 'worker exited with code 1'): void { this.exitListener(reason); }
  inits(): string[] {
    return this.posted.filter((entry) => entry.message.type === 'init').map((entry) => entry.message.corpus);
  }
  lastSearch(corpus: SearchCorpus): Extract<ToSearchWorker, { type: 'search' }> {
    return this.posted.map((entry) => entry.message).filter((m): m is Extract<ToSearchWorker, { type: 'search' }> => m.type === 'search' && m.corpus === corpus).at(-1)!;
  }
}

class FakeGate implements KiwiModelPort {
  requests = 0;
  present = false;
  private listeners: Array<() => void> = [];
  available(): boolean { return this.present; }
  request(): void { this.requests += 1; }
  checkOnDisk(): void {}
  status() { return this.present ? { phase: 'present' as const, reason: null } : { phase: 'missing' as const, reason: null }; }
  onAvailable(listener: () => void): void { this.listeners.push(listener); }
}

function rig(options: { gate?: FakeGate; stale?: number } = {}) {
  let clock = Date.UTC(2026, 11, 14, 0, 0, 0);
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const workers: FakeWorker[] = [];
  const setTimer = (fn: () => void, ms: number) => {
    const timer = { at: clock + ms, fn, live: true };
    timers.push(timer);
    return () => { timer.live = false; };
  };
  const host = new SearchHost({
    startWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
    loadKiwiBytes: async () => ({ ok: true, bytes: { wasm: new ArrayBuffer(8), model: { 'cong.mdl': new ArrayBuffer(16) } } }),
    kiwiAvailable: () => true,
    kiwiModel: options.gate,
    setTimer,
  });
  const stale = { count: options.stale ?? 0 };
  const memory = new MemorySearch({
    host, dbPath: '/data/memory.db', countStale: () => stale.count, now: () => new Date(clock), setTimer, publish: () => undefined,
  });
  const decision = new DecisionCorpusSearch(host, '/data/decisions.db');
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    host, memory, decision, workers, stale,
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

/** Both corpora started on one worker and ready. */
async function bothReady(options: Parameters<typeof rig>[0] = {}) {
  const r = rig(options);
  r.memory.touch();
  await r.advance(0);
  assert.equal((await r.decision.search('q', [''], 10)).mode, 'substring', 'the decision index is not ready yet');
  await r.advance(0);
  r.worker().emit(ready('memory'));
  r.worker().emit(ready('decision'));
  return r;
}

async function decisionIndexAnswer(r: ReturnType<typeof rig>, hits: Array<{ id: number; score: number }>) {
  const pending = r.decision.search('배포', ['', 'ws-1'], 50);
  await r.advance(0);
  const request = r.worker().lastSearch('decision');
  r.worker().emit({ type: 'searched', corpus: 'decision', requestId: request.requestId, total: hits.length, hits });
  return pending;
}

test('FR-DEC-024 AC-5: memory and decision search share one worker that gets the Kiwi bytes once, and every message names its corpus', async () => {
  const r = await bothReady();
  assert.equal(r.workers.length, 1, 'one worker thread for both corpora');
  assert.equal(JSON.stringify(r.worker().inits()), JSON.stringify(['memory', 'decision']));
  const inits = r.worker().posted.filter((entry) => entry.message.type === 'init');
  const withBytes = inits.filter((entry) => (entry.message as Extract<ToSearchWorker, { type: 'init' }>).kiwi !== null);
  assert.equal(withBytes.length, 1, 'Kiwi is loaded once');
  assert.equal((inits[1].message as Extract<ToSearchWorker, { type: 'init' }>).dbPath, '/data/decisions.db');
  assert.equal(inits[1].transfer?.length ?? 0, 0, 'the second corpus gets no bytes');
  const answer = await decisionIndexAnswer(r, [{ id: 3, score: 2.5 }]);
  assert.equal(JSON.stringify(answer), JSON.stringify({ mode: 'index', total: 1, hits: [{ id: 3, score: 2.5 }] }));
  r.memory.changed(7);
  r.decision.changed(8);
  r.decision.removed(9);
  for (const { message } of r.worker().posted) {
    assert.equal(SEARCH_CORPORA.includes(message.corpus), true, message.type + ' names a corpus');
  }
  const tail = r.worker().posted.slice(-3).map(({ message }) => message.type + ':' + message.corpus);
  assert.equal(tail.join(','), 'changed:memory,changed:decision,removed:decision');
});

test('FR-DEC-024 AC-5: each corpus keeps its own state; the decision corpus becoming ready leaves memory as it was', async () => {
  const r = rig();
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  r.worker().emit(ready('decision'));
  assert.equal(r.memory.status().state, 'idle', 'memory never asked for the worker');
  assert.equal(JSON.stringify(r.worker().inits()), JSON.stringify(['decision']));
  r.memory.touch();
  await r.advance(0);
  assert.equal(r.workers.length, 1, 'memory joins the running worker');
  assert.equal(r.memory.status().state, 'starting');
  r.worker().emit(ready('memory'));
  assert.equal(r.memory.status().state, 'ready');
});

test('FR-DEC-024 AC-5: the worker stops after 10 minutes without a request of either corpus', async () => {
  const r = await bothReady();
  await r.advance(9 * 60_000);
  assert.equal((await decisionIndexAnswer(r, [])).mode, 'index');
  await r.advance(9 * 60_000);
  assert.equal(r.worker().terminated, false, 'a decision search keeps the shared worker alive');
  await r.advance(60_000);
  assert.equal(r.worker().terminated, true);
  assert.equal(r.memory.status().state, 'idle');
  assert.equal((await r.decision.search('q', [''], 10)).mode, 'substring', 'a stopped index answers by substring until it is ready again');
  await r.advance(0);
  assert.equal(r.workers.length, 2, 'the next search starts it again');
});

test('FR-DEC-024 AC-5: the host holds the only failure count: after a failure the next search of either corpus restarts the worker once, two in a row leave it failed', async () => {
  const r = await bothReady();
  r.worker().crash();
  assert.equal(r.memory.status().state, 'failed');
  assert.equal((await r.decision.search('q', [''], 10)).mode, 'substring');
  await r.advance(0);
  assert.equal(r.workers.length, 2, 'a decision search restarts the worker once');
  r.worker().crash();
  r.memory.touch();
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  assert.equal(r.workers.length, 2, 'a second failure in a row is final for both corpora');
  assert.equal(r.memory.status().state, 'failed');
});

test('FR-DEC-024 AC-5: turning memory off detaches only the memory corpus; the worker goes on serving decision search', async () => {
  const r = await bothReady();
  r.memory.setEnabled(false);
  assert.equal(r.worker().terminated, false);
  assert.equal(r.worker().posted.at(-1)?.message.type + ':' + r.worker().posted.at(-1)?.message.corpus, 'detach:memory');
  assert.equal(r.memory.status().state, 'disabled');
  const answer = await decisionIndexAnswer(r, [{ id: 1, score: 1 }]);
  assert.equal(answer.mode, 'index');
  r.memory.changed(5);
  assert.equal(r.worker().posted.some(({ message }) => message.type === 'changed' && message.corpus === 'memory'), false, 'a detached corpus sends nothing');
});

test('FR-DEC-024 AC-5 FR-MEM-020 AC-7: turning memory on again resets the host failure count and starts the host when it is not running', async () => {
  const r = await bothReady({ stale: 1 });
  r.memory.setEnabled(false);
  r.worker().crash();
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  r.worker().crash();
  await r.decision.search('q', [''], 10);
  await r.advance(0);
  assert.equal(r.workers.length, 2, 'failed for good');
  r.memory.setEnabled(true);
  await r.advance(0);
  assert.equal(r.workers.length, 3, 'memory on again starts the host');
  assert.equal(JSON.stringify(r.worker().inits()), JSON.stringify(['memory']));
});

test('FR-DEC-024 AC-6: decision search answers by substring while the Kiwi model is absent and never asks for it', async () => {
  const gate = new FakeGate();
  const r = rig({ gate });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await r.decision.search('q', [''], 10)).mode, 'substring');
    await r.advance(0);
  }
  assert.equal(gate.requests, 0, 'decision search never starts a model download');
  assert.equal(r.workers.length, 0);
  r.memory.touch();
  assert.equal(gate.requests, 1, 'memory asks for the model as before');
});

test('FR-DEC-024 AC-6: with memory turned off decision search still starts the worker and answers from its index', async () => {
  const r = rig();
  r.memory.setEnabled(false);
  assert.equal((await r.decision.search('q', [''], 10)).mode, 'substring');
  await r.advance(0);
  assert.equal(r.workers.length, 1);
  r.worker().emit(ready('decision'));
  assert.equal((await decisionIndexAnswer(r, [{ id: 2, score: 1 }])).mode, 'index');
  assert.equal(r.memory.status().state, 'disabled');
});

test('FR-DEC-024 AC-6: with no memory client at all, as when memory.db cannot be opened, decision search starts the shared host by itself', async () => {
  const workers: FakeWorker[] = [];
  let clock = 0;
  const host = new SearchHost({
    startWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
    loadKiwiBytes: async () => ({ ok: true, bytes: { wasm: new ArrayBuffer(8), model: {} } }),
    kiwiAvailable: () => true,
    setTimer: (_fn, ms) => { clock += ms; return () => undefined; },
  });
  const decision = new DecisionCorpusSearch(host, '/data/decisions.db');
  assert.equal((await decision.search('q', [''], 10)).mode, 'substring');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(workers.length, 1);
  assert.equal(JSON.stringify(workers[0].inits()), JSON.stringify(['decision']));
  workers[0].emit(ready('decision'));
  const pending = decision.search('q', ['ws-1'], 5);
  const request = workers[0].lastSearch('decision');
  assert.equal(JSON.stringify([request.query, request.scopeKeys, request.limit]), JSON.stringify(['q', ['ws-1'], 5]));
  workers[0].emit({ type: 'searched', corpus: 'decision', requestId: request.requestId, total: 0, hits: [] });
  assert.equal((await pending).mode, 'index');
  decision.close();
  assert.equal(workers[0].terminated, true, 'the last corpus leaving stops the worker');
});

test('FR-DEC-024 AC-5: a corpus that joins a worker busy indexing the other corpus does not time the shared worker out', async () => {
  const r = rig({ stale: 3000 });
  r.memory.touch();
  await r.advance(0);
  r.worker().emit({ type: 'state', corpus: 'memory', state: 'indexing', analyzer: 'kiwi', reason: null, progress: { done: 0, total: 3000 } });
  assert.equal((await r.decision.search('q', [''], 10)).mode, 'substring');
  await r.advance(0);
  assert.equal(JSON.stringify(r.worker().inits()), JSON.stringify(['memory', 'decision']));
  for (let second = 5; second <= 40; second += 5) {
    await r.advance(5_000);
    r.worker().emit({ type: 'state', corpus: 'memory', state: 'indexing', analyzer: 'kiwi', reason: null, progress: { done: second * 50, total: 3000 } });
  }
  const observed = { terminated: r.worker().terminated, memory: r.memory.status().state, workers: r.workers.length };
  assert.equal(JSON.stringify(observed), JSON.stringify({ terminated: false, memory: 'indexing', workers: 1 }));
});

/** A real model gate over a data folder holding one model file, with or without the content its pinned hash expects. */
function diskModel(onDisk: 'good' | 'bad' | 'none') {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'bg-decision-kiwi-'));
  const manifest: KiwiModelManifest = {
    version: 'test', url: 'http://127.0.0.1:9/never', archiveDir: 'm',
    files: [{ name: 'a.bin', bytes: 1, sha256: createHash('sha256').update('x').digest('hex') }],
  };
  if (onDisk !== 'none') {
    mkdirSync(dataModelDir(dataDir, manifest), { recursive: true });
    writeFileSync(path.join(dataModelDir(dataDir, manifest), 'a.bin'), onDisk === 'good' ? 'x' : 'y');
  }
  let fetches = 0;
  const gate = createKiwiModelGate({
    manifest, builtInDirs: [], dataDir, log: () => undefined,
    fetchImpl: (async () => { fetches += 1; throw new Error('no network in this test'); }) as unknown as typeof fetch,
  });
  const workers: FakeWorker[] = [];
  const host = new SearchHost({
    startWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
    loadKiwiBytes: async () => ({ ok: true, bytes: { wasm: new ArrayBuffer(8), model: {} } }),
    kiwiAvailable: () => true,
    setTimer: () => () => undefined,
    kiwiModel: gate,
  });
  const decision = new DecisionCorpusSearch(host, path.join(dataDir, 'decisions.db'));
  return { gate, host, decision, workers, fetches: () => fetches, cleanup: () => { decision.close(); rmSync(dataDir, { recursive: true, force: true }); } };
}

async function settle(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
}

test('FR-DEC-024 AC-6: with memory off, a Kiwi model an earlier run left in the data folder is checked at decision boot and the decision index starts, with no download', async () => {
  const r = diskModel('good');
  try {
    r.decision.boot(() => 3);
    await settle(() => r.workers.length > 0);
    assert.equal(r.gate.available(), true, 'the model on disk passed its hash check');
    assert.equal(r.workers.length, 1, 'the decision boot started the shared worker');
    assert.equal(JSON.stringify(r.workers[0].inits()), JSON.stringify(['decision']));
    assert.equal(r.fetches(), 0, 'decision search never starts a model download');
  } finally {
    r.cleanup();
  }
});

test('FR-DEC-024 AC-6: with memory off, a Kiwi model file on disk that fails its hash check leaves decision search on substring, with no worker and no download', async () => {
  for (const onDisk of ['bad', 'none'] as const) {
    const r = diskModel(onDisk);
    try {
      r.decision.boot(() => 3);
      await settle(() => r.gate.status().phase !== 'checking');
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(r.gate.available(), false, onDisk);
      assert.equal((await r.decision.search('q', [''], 10)).mode, 'substring', onDisk);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(r.workers.length, 0, onDisk + ': no worker without the model');
      assert.equal(r.fetches(), 0, onDisk + ': decision search never starts a model download');
    } finally {
      r.cleanup();
    }
  }
});

test('FR-DEC-024 AC-1: the decision corpus asks the worker where the query terms start in the shown parts; it answers null when its index is not ready or the worker goes away', async () => {
  const idle = rig();
  assert.equal(await idle.decision.locate('배포', ['배포 절차']), null, 'no ready index: no offsets');
  const r = await bothReady();
  const pending = r.decision.locate('배포', ['배포 절차', '없음']);
  await r.advance(0);
  const locates = r.worker().posted.map((entry) => entry.message).filter((m): m is Extract<ToSearchWorker, { type: 'locate' }> => m.type === 'locate');
  assert.equal(locates.length, 1);
  assert.equal(JSON.stringify({ ...locates[0], requestId: 0 }), JSON.stringify({ type: 'locate', corpus: 'decision', requestId: 0, query: '배포', texts: ['배포 절차', '없음'] }));
  r.worker().emit({ type: 'located', corpus: 'decision', requestId: locates[0].requestId, offsets: [0, null] });
  assert.equal(JSON.stringify(await pending), JSON.stringify([0, null]));
  const dropped = r.decision.locate('배포', ['배포']);
  await r.advance(0);
  r.worker().crash();
  assert.equal(await dropped, null, 'a worker that went away gives no offsets');
});
