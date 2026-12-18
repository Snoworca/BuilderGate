// The main-thread side of the memory search: the worker's life (FR-MEM-019 AC-9, FR-MEM-020 AC-7),
// the recall path it picks (FR-MEM-020 AC-5 AC-6), the state it reports (FR-MEM-021) and the switch
// (FR-MEM-023 AC-4). The worker, the clock and the timers are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MemorySearch, type SearchStatus, type SearchWorkerPort } from './MemorySearch.js';
import type { FromSearchWorker, KiwiBytes, ToSearchWorker } from './searchProtocol.js';
import { BASIC_ANALYZER_ID, KIWI_ANALYZER_ID } from './searchAnalyzer.js';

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
  types(): string[] { return this.posted.map((entry) => entry.message.type); }
}

interface Rig {
  search: MemorySearch;
  workers: FakeWorker[];
  published: SearchStatus[];
  advance(ms: number): Promise<void>;
  worker(): FakeWorker;
  stale: { count: number };
}

function rig(options: { stale?: number; kiwi?: 'ok' | string; startFails?: boolean; postThrows?: boolean; loadRejects?: boolean } = {}): Rig {
  let clock = Date.UTC(2026, 10, 30, 0, 0, 0);
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const workers: FakeWorker[] = [];
  const published: SearchStatus[] = [];
  const stale = { count: options.stale ?? 0 };
  const kiwiBytes: KiwiBytes = { wasm: new ArrayBuffer(8), model: { 'cong.mdl': new ArrayBuffer(16) } };
  const search = new MemorySearch({
    dbPath: '/data/memory.db',
    startWorker: () => {
      if (options.startFails) throw new Error('Worker could not start');
      const worker = new FakeWorker();
      if (options.postThrows) worker.post = () => { throw new Error('DataCloneError: could not be cloned'); };
      workers.push(worker);
      return worker;
    },
    loadKiwiBytes: async () => {
      if (options.loadRejects) throw new Error('EIO: i/o error, read');
      return ((options.kiwi ?? 'ok') === 'ok' ? { ok: true, bytes: kiwiBytes } : { ok: false, reason: options.kiwi! });
    },
    kiwiAvailable: () => (options.kiwi ?? 'ok') === 'ok',
    countStale: () => stale.count,
    now: () => new Date(clock),
    setTimer: (fn, ms) => {
      const timer = { at: clock + ms, fn, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    },
    publish: (status) => published.push(status),
  });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    search,
    workers,
    published,
    stale,
    worker: () => workers[workers.length - 1],
    async advance(ms) {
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

const ready = (analyzer: 'kiwi' | 'basic' = 'kiwi', reason: string | null = null): FromSearchWorker => ({ type: 'state', corpus: 'memory', state: 'ready', analyzer, reason, progress: null });
const indexing = (done: number, total: number): FromSearchWorker => ({ type: 'state', corpus: 'memory', state: 'indexing', analyzer: 'kiwi', reason: null, progress: { done, total } });
const loading: FromSearchWorker = { type: 'state', corpus: 'memory', state: 'loading', analyzer: 'kiwi', reason: null, progress: null };

async function readyRig(options: Parameters<typeof rig>[0] = {}): Promise<Rig> {
  const r = rig(options);
  r.search.touch();
  await r.advance(0);
  r.worker().emit(loading);
  r.worker().emit(ready());
  return r;
}

function answerSearch(worker: FakeWorker, hits: Array<{ id: number; score: number }>): void {
  const request = worker.posted.map((entry) => entry.message).filter((m) => m.type === 'search').at(-1) as Extract<ToSearchWorker, { type: 'search' }>;
  worker.emit({ type: 'searched', corpus: 'memory', requestId: request.requestId, total: hits.length, hits });
}

test('FR-MEM-019 AC-9: at boot with nothing to re-analyze no worker starts and the state is idle', () => {
  const r = rig({ stale: 0 });
  r.search.boot();
  assert.equal(r.workers.length, 0);
  assert.equal(r.search.status().state, 'idle');
});

test('FR-MEM-019 AC-9: at boot with items to re-analyze the worker starts without the server waiting', async () => {
  const r = rig({ stale: 3 });
  r.search.boot();
  assert.equal(r.search.status().state, 'starting');
  await r.advance(0);
  assert.equal(r.workers.length, 1);
  assert.deepEqual(r.worker().types(), ['init']);
});

test('FR-MEM-019 AC-9: the boot check counts against the analyzer the worker will use', () => {
  const seen: string[] = [];
  for (const kiwi of ['ok', 'missing model file cong.mdl'] as const) {
    const search = new MemorySearch({
      dbPath: 'x', startWorker: () => new FakeWorker(), loadKiwiBytes: async () => ({ ok: false, reason: 'x' }),
      kiwiAvailable: () => kiwi === 'ok', countStale: (id) => { seen.push(id); return 0; }, now: () => new Date(), setTimer: () => () => undefined, publish: () => undefined,
    });
    search.boot();
  }
  assert.deepEqual(seen, [KIWI_ANALYZER_ID, BASIC_ANALYZER_ID]);
});

test('PERF-MEM-002 (implementation note): the Kiwi bytes are transferred to the worker, not copied', async () => {
  const r = rig();
  r.search.touch();
  await r.advance(0);
  const [{ message, transfer }] = r.worker().posted;
  assert.equal(message.type, 'init');
  const init = message as Extract<ToSearchWorker, { type: 'init' }>;
  assert.equal(init.dbPath, '/data/memory.db');
  assert.ok(init.kiwi);
  assert.deepEqual(new Set(transfer), new Set([init.kiwi.wasm, ...Object.values(init.kiwi.model)]));
});

test('FR-MEM-020 AC-1: when the Kiwi files cannot be read the worker starts with the basic analyzer and the reason', async () => {
  const r = rig({ kiwi: 'missing model file cong.mdl' });
  r.search.touch();
  await r.advance(0);
  const init = r.worker().posted[0].message as Extract<ToSearchWorker, { type: 'init' }>;
  assert.equal(init.kiwi, null);
  assert.equal(init.kiwiUnavailableReason, 'missing model file cong.mdl');
  r.worker().emit(ready('basic', 'missing model file cong.mdl'));
  assert.deepEqual([r.search.status().analyzer, r.search.status().reason], ['basic', 'missing model file cong.mdl']);
});

test('FR-MEM-021 AC-1 AC-2: the status carries state, analyzer, progress, since, busySince and busyElapsedMs', async () => {
  const r = rig({ stale: 1 });
  assert.deepEqual(r.search.status(), {
    state: 'idle', analyzer: null, progress: null, since: '2026-11-30T00:00:00.000Z', busySince: null, busyElapsedMs: null, reason: null,
  });
  r.search.touch();
  await r.advance(500);
  r.worker().emit(loading);
  await r.advance(500);
  r.worker().emit(indexing(0, 10));
  await r.advance(2000);
  const busy = r.search.status();
  assert.equal(busy.state, 'indexing');
  assert.equal(busy.analyzer, 'kiwi');
  assert.deepEqual(busy.progress, { done: 0, total: 10 });
  assert.equal(busy.since, '2026-11-30T00:00:01.000Z');
  assert.equal(busy.busySince, '2026-11-30T00:00:00.000Z', 'starting -> loading -> indexing is one busy period');
  assert.equal(busy.busyElapsedMs, 3000);
  r.worker().emit(ready());
  const done = r.search.status();
  assert.deepEqual([done.state, done.progress, done.busySince, done.busyElapsedMs], ['ready', null, null, null]);
});

test('FR-MEM-021 AC-4: a state change is published at once; progress alone at most once a second', async () => {
  const r = rig({ stale: 1 });
  r.search.touch();
  await r.advance(0);
  r.worker().emit(loading);
  r.worker().emit(indexing(0, 100));
  for (let done = 1; done <= 9; done += 1) {
    r.worker().emit(indexing(done * 10, 100));
    await r.advance(100);
  }
  await r.advance(2000);
  r.worker().emit(ready());
  const states = r.published.map((s) => `${s.state}:${s.progress ? s.progress.done : '-'}`);
  assert.deepEqual(states.slice(0, 3), ['starting:-', 'loading:-', 'indexing:0']);
  assert.equal(states.at(-1), 'ready:-');
  const progressOnly = states.filter((s) => s.startsWith('indexing:')).slice(1);
  assert.ok(progressOnly.length >= 1 && progressOnly.length <= 2, states.join(' '));
  assert.ok(progressOnly.includes('indexing:90'), 'the last progress is published before ready');
});

test('FR-MEM-021 AC-5 / FR-MEM-023 AC-7: a reason is one line of at most 300 characters', async () => {
  const r = await readyRig();
  r.worker().emit({ type: 'fatal', corpus: 'memory', message: `line one\nline two ${'x'.repeat(400)}` });
  const { reason } = r.search.status();
  assert.ok(reason && !/[\r\n]/.test(reason) && reason.length <= 300, String(reason));
  assert.match(reason, /^line one line two/);
});

test('FR-MEM-019 AC-2 AC-10: changes go to a running worker in order, before a later search', async () => {
  const r = await readyRig();
  r.search.changed(7);
  r.search.removed(8);
  const pending = r.search.search('query', ['', 'ws-1'], 10);
  answerSearch(r.worker(), [{ id: 7, score: 1.5 }]);
  assert.deepEqual(await pending, { mode: 'bm25', total: 1, hits: [{ id: 7, score: 1.5 }], analyzer: 'kiwi', indexState: 'ready' });
  assert.deepEqual(r.worker().types(), ['init', 'changed', 'removed', 'search']);
});

test('FR-MEM-020 AC-5 AC-6: an idle index makes recall wait for ready, up to 5 seconds', async () => {
  const r = rig();
  const pending = r.search.search('q', [''], 10);
  await r.advance(1000);
  assert.equal(r.workers.length, 1, 'recall starts the worker');
  r.worker().emit(ready());
  await r.advance(0);
  answerSearch(r.worker(), []);
  assert.equal((await pending).mode, 'bm25');

  const slow = rig();
  const late = slow.search.search('q', [''], 10);
  await slow.advance(5000);
  assert.deepEqual(await late, { mode: 'substring', analyzer: null, indexState: 'starting' });
});

test('FR-MEM-020 AC-5: indexing with more than 200 items left answers by substring at once; 200 or fewer waits', async () => {
  const r = rig({ stale: 1 });
  r.search.touch();
  await r.advance(0);
  r.worker().emit(indexing(0, 1000));
  assert.deepEqual(await r.search.search('q', [''], 10), { mode: 'substring', analyzer: 'kiwi', indexState: 'indexing' });
  r.worker().emit(indexing(800, 1000));
  const waiting = r.search.search('q', [''], 10);
  await r.advance(300);
  r.worker().emit(ready());
  await r.advance(0);
  answerSearch(r.worker(), []);
  assert.equal((await waiting).mode, 'bm25');
});

test('FR-MEM-020 AC-7: a worker that dies leaves the state failed; one restart, then failed until the server restarts', async () => {
  const r = await readyRig();
  const pending = r.search.search('q', [''], 10);
  r.worker().crash();
  assert.deepEqual(await pending, { mode: 'substring', analyzer: 'kiwi', indexState: 'failed' });
  assert.equal(r.search.status().state, 'failed');
  assert.match(String(r.search.status().reason), /exited/);
  assert.deepEqual(await r.search.search('q', [''], 10), { mode: 'substring', analyzer: 'kiwi', indexState: 'failed' }, 'failed never waits');
  r.search.touch();
  await r.advance(0);
  assert.equal(r.workers.length, 2, 'the next memory tool call restarts the worker once');
  r.worker().crash();
  r.search.touch();
  await r.advance(0);
  assert.equal(r.workers.length, 2, 'a second failure in a row is final');
  assert.equal(r.search.status().state, 'failed');
});

test('FR-MEM-020 AC-7: a ready worker resets the failure count', async () => {
  const r = await readyRig();
  r.worker().crash();
  r.search.touch();
  await r.advance(0);
  r.worker().emit(ready());
  r.worker().crash();
  r.search.touch();
  await r.advance(0);
  assert.equal(r.workers.length, 3);
});

test('FR-MEM-020 AC-7: a worker that cannot start is a failure, not an exception', async () => {
  const r = rig({ startFails: true });
  r.search.touch();
  await r.advance(0);
  assert.equal(r.search.status().state, 'failed');
  assert.match(String(r.search.status().reason), /could not start/);
});

test('FR-MEM-019 AC-9: ten minutes after the last request the worker ends and the state is idle; the next call restarts it', async () => {
  const r = await readyRig();
  await r.advance(9 * 60_000);
  r.search.touch();
  await r.advance(9 * 60_000);
  assert.equal(r.worker().terminated, false);
  await r.advance(60_000);
  assert.equal(r.worker().terminated, true);
  assert.equal(r.search.status().state, 'idle');
  r.search.touch();
  await r.advance(0);
  assert.equal(r.workers.length, 2);
});

test('FR-MEM-023 AC-4: switched off, the worker ends, nothing starts it and the state is disabled', async () => {
  const r = await readyRig();
  r.search.setEnabled(false);
  assert.equal(r.workers[0].terminated, true);
  assert.deepEqual(r.search.status(), {
    state: 'disabled', analyzer: null, progress: null, since: r.search.status().since, busySince: null, busyElapsedMs: null, reason: null,
  });
  assert.equal(r.published.at(-1)?.state, 'disabled');
  r.search.touch();
  r.search.changed(1);
  await r.advance(0);
  assert.equal(r.workers.length, 1);
  r.search.setEnabled(true);
  assert.equal(r.search.status().state, 'idle');
  r.search.touch();
  await r.advance(0);
  assert.equal(r.workers.length, 2);
});

test('FR-MEM-023 AC-4: switching off while the worker is starting stops it from starting', async () => {
  const r = rig();
  r.search.touch();
  r.search.setEnabled(false);
  await r.advance(0);
  assert.ok(r.workers.every((worker) => worker.terminated));
  assert.equal(r.search.status().state, 'disabled');
});

test('FR-MEM-020 AC-8: a worker that cannot take the init message fails instead of starting forever', async () => {
  const r = rig({ postThrows: true });
  r.search.touch();
  await r.advance(0);
  assert.equal(r.search.status().state, 'failed');
  assert.match(String(r.search.status().reason), /DataCloneError/);
  assert.equal(r.workers[0].terminated, true);
});

test('FR-MEM-020 AC-8: Kiwi files that fail to read are a failure, not an unhandled rejection', async () => {
  const r = rig({ loadRejects: true });
  r.search.touch();
  await r.advance(0);
  assert.equal(r.search.status().state, 'failed');
  assert.match(String(r.search.status().reason), /EIO/);
});

test('FR-MEM-020 AC-8: starting or loading for more than 30 seconds fails with a timeout; indexing has no limit', async () => {
  const starting = rig();
  starting.search.touch();
  await starting.advance(29_999);
  assert.equal(starting.search.status().state, 'starting');
  await starting.advance(1);
  assert.equal(starting.search.status().state, 'failed');
  assert.match(String(starting.search.status().reason), /timed out/);
  assert.equal(starting.worker().terminated, true);

  const loadingRig = rig();
  loadingRig.search.touch();
  await loadingRig.advance(10_000);
  loadingRig.worker().emit(loading);
  await loadingRig.advance(30_000);
  assert.equal(loadingRig.search.status().state, 'failed');

  const indexingRig = rig();
  indexingRig.search.touch();
  await indexingRig.advance(0);
  indexingRig.worker().emit(indexing(0, 20_000));
  await indexingRig.advance(120_000);
  assert.equal(indexingRig.search.status().state, 'indexing');
});
