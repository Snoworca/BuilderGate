// FR-MEM-023 AC-4 through the memory feature as the server composes it (one shared search host, D-051): turning memory
// off detaches only the memory corpus from the worker it shares with decision search, nothing attaches it again while
// memory stays off, and the REST and WebSocket search status say disabled with analyzer, progress, busySince and
// busyElapsedMs null. The worker and the timers are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createSharedSearchHost, decisionSearchIndexOn, MEMORY_SEARCH_STATUS_EVENT, startMemoryFeature } from './memoryFeature.js';
import { RECALL_READY_WAIT_MS, SEARCH_WORKER_IDLE_MS, SEARCH_WORKER_STARTUP_LIMIT_MS, type SearchWorkerPort } from './search/MemorySearch.js';
import type { FromSearchWorker, SearchCorpus, ToSearchWorker } from './search/searchProtocol.js';
import { createMemoryRoutes } from '../../routes/memoryRoutes.js';
import { withLocalHttpServer } from '../../testing/localHttpTestServer.js';

type Rec = Record<string, any>;

interface RecordedWorker {
  posted: ToSearchWorker[];
  terminated: boolean;
  emit: (message: FromSearchWorker) => void;
  crash: (reason: string) => void;
}

const workspaces = {
  isInitialized: () => true,
  getState: () => ({ workspaces: [{ id: 'w1', name: 'One' }], tabs: [{ sessionKey: 'A', workspaceId: 'w1', name: 'Alpha', sessionId: 's-a' }] }) as never,
  onTabsRemoved: () => undefined,
  onTabMoved: () => undefined,
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
/** The 5 s wait for a ready index ends at once, so a recall that waits answers without a real wait. */
const featureTimer = (fn: () => void, ms: number) => {
  if (ms === RECALL_READY_WAIT_MS) setImmediate(fn);
  return () => undefined;
};

/** The shared host and the decision client as index.ts builds them; the host timers are kept so a test can fire them. */
function server() {
  const workers: RecordedWorker[] = [];
  const hostTimers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const host = createSharedSearchHost(':memory:', {
    search: {
      startWorker: (): SearchWorkerPort => {
        let onMessage: (message: FromSearchWorker) => void = () => undefined;
        let onExit: (reason: string) => void = () => undefined;
        const record: RecordedWorker = {
          posted: [], terminated: false, emit: (message) => onMessage(message), crash: (reason) => onExit(reason),
        };
        workers.push(record);
        return {
          post: (message) => { record.posted.push(message); },
          onMessage: (listener) => { onMessage = listener; },
          onExit: (listener) => { onExit = listener; },
          terminate: async () => { record.terminated = true; },
        };
      },
      loadKiwiBytes: async () => ({ ok: false as const, reason: 'no Kiwi in this test' }),
      kiwiAvailable: () => false,
    },
    setTimer: (fn, ms) => {
      const timer = { fn, ms, live: true };
      hostTimers.push(timer);
      return () => { timer.live = false; };
    },
  });
  const decision = decisionSearchIndexOn(host)('/data/decisions.db');
  const enabled = { value: true };
  const broadcasts: Array<{ type: string; data: Rec }> = [];
  return {
    host, decision, workers, enabled, broadcasts,
    worker: () => workers[workers.length - 1],
    async startFeature() {
      const feature = await startMemoryFeature({
        file: ':memory:',
        workspaces,
        broadcast: (type, data) => broadcasts.push({ type, data: data as Rec }),
        every: () => () => undefined,
        setTimer: featureTimer,
        memoryEnabled: () => enabled.value,
        searchHost: host,
      });
      if (!feature.ok) throw new Error('not started');
      return feature;
    },
    /** The ten idle minutes pass for the shared worker. */
    idleStop() {
      this.fire(SEARCH_WORKER_IDLE_MS);
    },
    /** Fires the live host timers of the given length; returns how many fired. */
    fire(ms: number): number {
      const due = hostTimers.filter((entry) => entry.live && entry.ms === ms);
      for (const timer of due) {
        timer.live = false;
        timer.fn();
      }
      return due.length;
    },
  };
}

const ready = (corpus: SearchCorpus): FromSearchWorker => ({ type: 'state', corpus, state: 'ready', analyzer: 'basic', reason: null, progress: null });

/** Messages of every worker that name the memory corpus, from the given position of each worker on. */
function memoryMessages(workers: RecordedWorker[], from: number[]): string[] {
  return workers.flatMap((worker, index) => worker.posted.slice(from[index] ?? 0))
    .filter((message) => message.corpus === 'memory')
    .map((message) => message.type + ':' + message.corpus);
}

function inits(worker: RecordedWorker): string {
  return worker.posted.filter((message) => message.type === 'init').map((message) => message.corpus).join(',');
}

/** Memory and decision search on one worker, both ready. */
async function bothReady() {
  const s = server();
  const feature = await s.startFeature();
  feature.memoryControl.memory.remember('A', { content: 'deploy notes', scope: 'global' });
  await flush();
  assert.equal((await s.decision.search('q', [''], 10)).mode, 'substring');
  await flush();
  assert.equal(inits(s.worker()), 'memory,decision', 'precondition: both corpora on one worker');
  s.worker().emit(ready('memory'));
  s.worker().emit(ready('decision'));
  assert.equal(feature.searchStatus().state, 'ready');
  return { s, feature };
}

async function decisionIndexAnswer(s: ReturnType<typeof server>) {
  const pending = s.decision.search('deploy', [''], 5);
  await flush();
  const request = s.worker().posted.filter((m): m is Extract<ToSearchWorker, { type: 'search' }> => m.type === 'search' && m.corpus === 'decision').at(-1)!;
  s.worker().emit({ type: 'searched', corpus: 'decision', requestId: request.requestId, total: 1, hits: [{ id: 4, score: 1.5 }] });
  return (await pending).mode;
}

test('FR-MEM-023 AC-4: turning memory off detaches only the memory corpus from the worker shared with decision search; the worker and the decision corpus stay', async () => {
  const { s, feature } = await bothReady();
  try {
    s.enabled.value = false;
    feature.syncMemoryEnabled();
    const detached = s.worker().posted.filter((message) => message.type === 'detach').map((message) => message.corpus).join(',');
    const observed = { workers: s.workers.length, terminated: s.worker().terminated, detached, state: feature.searchStatus().state };
    assert.equal(JSON.stringify(observed), JSON.stringify({ workers: 1, terminated: false, detached: 'memory', state: 'disabled' }));
    assert.equal(await decisionIndexAnswer(s), 'index', 'decision search goes on answering from its index on the same worker');
    assert.equal(s.workers.length, 1);
  } finally {
    feature.close();
  }
});

test('FR-MEM-023 AC-4: while memory is off, memory tools, recall and restarts of the shared worker for decision search do not attach the memory corpus again', async () => {
  const { s, feature } = await bothReady();
  try {
    s.enabled.value = false;
    feature.syncMemoryEnabled();
    const from = s.workers.map((worker) => worker.posted.length);
    const memory = feature.memoryControl.memory;
    const remembered = memory.remember('A', { content: 'written while memory is off', scope: 'global' }) as Rec;
    await memory.recall('A', { query: 'deploy' });
    const forgotten = memory.forget('A', { id: Number(remembered.memory?.id), confirm: true });
    assert.equal(forgotten.ok, true, 'precondition: forget removed the item, so its removal would be sent if memory were attached');
    feature.syncMemoryEnabled();
    await flush();
    assert.equal(memoryMessages(s.workers, from).join(','), '', 'nothing is sent for the memory corpus');
    assert.equal(feature.searchStatus().state, 'disabled');

    s.idleStop();
    assert.equal(s.workers[0].terminated, true, 'precondition: the shared worker stopped after ten idle minutes');
    await s.decision.search('q', [''], 10);
    await flush();
    assert.equal(s.workers.length, 2, 'decision search starts the shared worker again');
    assert.equal(inits(s.worker()), 'decision', 'the restarted worker gets the decision corpus only');

    s.worker().crash('worker exited with code 1');
    await s.decision.search('q', [''], 10);
    await flush();
    assert.equal(s.workers.length, 3, 'decision search restarts the worker once after a failure');
    assert.equal(inits(s.worker()), 'decision');

    await memory.recall('A', { query: 'deploy' });
    memory.remember('A', { content: 'another one while off', scope: 'global' });
    await flush();
    assert.equal(memoryMessages(s.workers, from).join(','), '', 'nothing is sent for the memory corpus');
    assert.equal(feature.searchStatus().state, 'disabled');
  } finally {
    feature.close();
  }
});

test('FR-MEM-023 AC-4: a memory feature started with memory off on a host already serving decision search attaches nothing for memory', async () => {
  const s = server();
  await s.decision.search('q', [''], 10);
  await flush();
  s.worker().emit(ready('decision'));
  s.enabled.value = false;
  const feature = await s.startFeature();
  try {
    feature.memoryControl.memory.remember('A', { content: 'waiting while memory is off', scope: 'global' });
    await feature.memoryControl.memory.recall('A', { query: 'waiting' });
    await flush();
    const observed = {
      workers: s.workers.length, terminated: s.worker().terminated, memory: memoryMessages(s.workers, []).join(','), state: feature.searchStatus().state,
    };
    assert.equal(JSON.stringify(observed), JSON.stringify({ workers: 1, terminated: false, memory: '', state: 'disabled' }));
    assert.equal(await decisionIndexAnswer(s), 'index');
  } finally {
    feature.close();
  }
});

test('FR-MEM-023 AC-4: switched off while the memory corpus is indexing, GET /api/memory/search-status and memory:search-status say disabled with analyzer, progress, busySince and busyElapsedMs null', async () => {
  const s = server();
  const feature = await s.startFeature();
  try {
    feature.memoryControl.memory.remember('A', { content: 'deploy notes', scope: 'global' });
    await flush();
    await s.decision.search('q', [''], 10);
    await flush();
    s.worker().emit({ type: 'state', corpus: 'memory', state: 'indexing', analyzer: 'basic', reason: null, progress: { done: 1, total: 500 } });
    const busy = feature.searchStatus();
    assert.equal(JSON.stringify([busy.state, busy.analyzer, busy.progress?.total ?? null, busy.busySince === null]), JSON.stringify(['indexing', 'basic', 500, false]),
      'precondition: memory is busy indexing with an analyzer, progress and busySince');

    s.enabled.value = false;
    feature.syncMemoryEnabled();
    s.worker().emit({ type: 'state', corpus: 'decision', state: 'indexing', analyzer: 'basic', reason: null, progress: { done: 7, total: 900 } });
    s.worker().emit({ type: 'state', corpus: 'memory', state: 'indexing', analyzer: 'basic', reason: null, progress: { done: 2, total: 500 } });

    const fields = (status: Rec) => JSON.stringify({
      state: status.state, analyzer: status.analyzer, progress: status.progress, busySince: status.busySince, busyElapsedMs: status.busyElapsedMs,
    });
    const expected = JSON.stringify({ state: 'disabled', analyzer: null, progress: null, busySince: null, busyElapsedMs: null });

    const app = express();
    app.use('/api/memory', createMemoryRoutes(() => feature.searchStatus()));
    let rest: Rec = {};
    let restStatus = 0;
    await withLocalHttpServer(app, async (fixture) => {
      const response = await fixture.request({ method: 'GET', path: '/api/memory/search-status', headers: {} });
      restStatus = response.statusCode;
      rest = JSON.parse(response.body) as Rec;
    });
    assert.equal(restStatus, 200);
    assert.equal(fields(rest), expected, 'GET /api/memory/search-status');

    const pushed = s.broadcasts.filter((entry) => entry.type === MEMORY_SEARCH_STATUS_EVENT).at(-1);
    assert.equal(fields(pushed?.data ?? {}), expected, 'memory:search-status');
    assert.equal(fields(feature.searchStatus()), expected, 'the decision corpus indexing, and a late memory message of the worker, leave the memory status disabled');
  } finally {
    feature.close();
  }
});

test('FR-MEM-023 AC-4: turning memory off while the worker it started is still starting leaves the start-up limit to decision search, so the shared worker cannot stay starting forever', async () => {
  const s = server();
  const feature = await s.startFeature();
  try {
    feature.memoryControl.memory.remember('A', { content: 'deploy notes', scope: 'global' });
    await flush();
    assert.equal((await s.decision.search('q', [''], 10)).mode, 'substring');
    await flush();
    assert.equal(inits(s.worker()), 'memory,decision', 'precondition: decision search joined the worker memory started');

    s.enabled.value = false;
    feature.syncMemoryEnabled();
    assert.equal(s.worker().terminated, false, 'the worker decision search uses stays');

    const fired = s.fire(SEARCH_WORKER_STARTUP_LIMIT_MS);
    const observed = { fired, terminated: s.worker().terminated, memory: feature.searchStatus().state };
    assert.equal(JSON.stringify(observed), JSON.stringify({ fired: 1, terminated: true, memory: 'disabled' }),
      'a worker that never answers fails after the start-up limit instead of starting forever');
    await s.decision.search('q', [''], 10);
    await flush();
    assert.equal(s.workers.length, 2, 'the next decision search starts the worker again once');
    assert.equal(inits(s.worker()), 'decision');
  } finally {
    feature.close();
  }
});

test('FR-MEM-023 AC-4: a decision corpus that already answered keeps its worker when memory is turned off before the memory corpus answered', async () => {
  const s = server();
  const feature = await s.startFeature();
  try {
    feature.memoryControl.memory.remember('A', { content: 'deploy notes', scope: 'global' });
    await flush();
    await s.decision.search('q', [''], 10);
    await flush();
    s.worker().emit(ready('decision'));

    s.enabled.value = false;
    feature.syncMemoryEnabled();
    s.fire(SEARCH_WORKER_STARTUP_LIMIT_MS);
    const observed = { terminated: s.worker().terminated, workers: s.workers.length };
    assert.equal(JSON.stringify(observed), JSON.stringify({ terminated: false, workers: 1 }), 'no start-up limit is left for a corpus that is past starting');
    assert.equal(await decisionIndexAnswer(s), 'index');
  } finally {
    feature.close();
  }
});

test('FR-MEM-023 AC-4: the start-up limit also passes to a decision corpus that answered an earlier worker and joined the new one before it started', async () => {
  const { s, feature } = await bothReady();
  try {
    s.idleStop();
    assert.equal(s.workers[0].terminated, true, 'precondition: the first worker stopped after ten idle minutes');
    feature.memoryControl.memory.remember('A', { content: 'starts the worker again', scope: 'global' });
    const joined = s.decision.search('q', [''], 10);
    s.enabled.value = false;
    feature.syncMemoryEnabled();
    await joined;
    await flush();
    assert.equal(`${s.workers.length}:${inits(s.worker())}`, '2:decision', 'precondition: the new worker serves decision search only');

    const fired = s.fire(SEARCH_WORKER_STARTUP_LIMIT_MS);
    assert.equal(JSON.stringify({ fired, terminated: s.worker().terminated }), JSON.stringify({ fired: 1, terminated: true }),
      'a new worker that never answers fails after the start-up limit');
  } finally {
    feature.close();
  }
});
