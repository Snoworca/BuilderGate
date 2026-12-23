// FR-MEM-020 AC-7 through the memory feature as the server composes it (one shared search host, D-051):
// a search worker that cannot start or ends midway leaves the memory search failed while recall answers by
// substring and the other memory tools go on; two failures in a row stay failed until memory is turned off and on.
// The worker and the timers are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSharedSearchHost, startMemoryFeature } from './memoryFeature.js';
import { RECALL_READY_WAIT_MS, type SearchWorkerPort } from './search/MemorySearch.js';
import type { FromSearchWorker } from './search/searchProtocol.js';

type Rec = Record<string, any>;
type Cause = 'ends midway' | 'cannot start';

/** Workers that record their starts; each can be told to end on its own, or every start can throw. */
function failingWorkers(cause: Cause) {
  const started: Array<{ emit: (message: FromSearchWorker) => void; end: (reason: string) => void }> = [];
  let attempts = 0;
  return {
    attempts: () => attempts,
    latest: () => started[started.length - 1],
    deps: {
      startWorker: (): SearchWorkerPort => {
        attempts += 1;
        if (cause === 'cannot start') throw new Error('Worker could not start: ENOENT searchWorker.js');
        let onMessage: (message: FromSearchWorker) => void = () => undefined;
        let onExit: (reason: string) => void = () => undefined;
        started.push({ emit: (message) => onMessage(message), end: (reason) => onExit(reason) });
        return {
          post: () => undefined,
          onMessage: (listener) => { onMessage = listener; },
          onExit: (listener) => { onExit = listener; },
          terminate: async () => undefined,
        };
      },
      loadKiwiBytes: async () => ({ ok: false as const, reason: 'no Kiwi in this test' }),
      kiwiAvailable: () => false,
    },
  };
}

const workspaces = {
  isInitialized: () => true,
  getState: () => ({ workspaces: [{ id: 'w1', name: 'One' }], tabs: [{ sessionKey: 'A', workspaceId: 'w1', name: 'Alpha', sessionId: 's-a' }] }) as never,
  onTabsRemoved: () => undefined,
  onTabMoved: () => undefined,
};

const noTimer = () => () => undefined;
/** Counts the 5 s waits for a ready index; each ends at once, so a recall that waits answers without a real wait. */
const readyWaits = { count: 0 };
const featureTimer = (fn: () => void, ms: number) => {
  if (ms === RECALL_READY_WAIT_MS) {
    readyWaits.count += 1;
    setImmediate(fn);
  }
  return () => undefined;
};
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function startFeature(cause: Cause, memoryEnabled: () => boolean = () => true) {
  const workers = failingWorkers(cause);
  const searchHost = createSharedSearchHost(':memory:', { search: workers.deps, setTimer: noTimer });
  const feature = await startMemoryFeature({
    file: ':memory:',
    workspaces,
    broadcast: () => undefined,
    every: () => () => undefined,
    setTimer: featureTimer,
    now: () => new Date(Date.parse('2026-12-18T00:00:00.000Z')),
    memoryEnabled,
    searchHost,
  });
  if (!feature.ok) throw new Error('memory feature did not start: ' + feature.reason);
  return { feature, workers };
}

/** Lets the worker started by the last memory call fail the way the cause says. */
async function failWorker(r: Awaited<ReturnType<typeof startFeature>>, cause: Cause): Promise<void> {
  await flush();
  if (cause === 'ends midway') {
    r.workers.latest().emit({ type: 'state', corpus: 'memory', state: 'loading', analyzer: 'basic', reason: null, progress: null });
    r.workers.latest().end('worker exited with code 1');
  }
  await flush();
}

for (const cause of ['ends midway', 'cannot start'] as const) {
  test(`FR-MEM-020 AC-7: a search worker that ${cause} leaves memory failed; recall answers by substring and remember, patch, forget and recall go on`, async () => {
    const r = await startFeature(cause);
    const memory = r.feature.memoryControl.memory;
    try {
      assert.equal((memory.remember('A', { content: 'Prefer pnpm over npm', scope: 'global' }) as Rec).ok, true);
      await failWorker(r, cause);
      assert.equal(r.feature.searchStatus().state, 'failed');
      assert.equal(r.workers.attempts(), 1);

      const waitsBefore = readyWaits.count;
      const first = await memory.recall('A', { query: 'PNPM' }) as Rec;
      assert.equal(readyWaits.count - waitsBefore, 0, 'FR-MEM-020 AC-5: a recall that comes while failed does not wait');
      assert.equal(JSON.stringify(first.memories.map((item: Rec) => item.content)), JSON.stringify(['Prefer pnpm over npm']));
      assert.equal(first.search.mode + '/' + first.search.indexState, 'substring/failed', 'a recall that comes while failed does not wait for the restarted worker');
      assert.equal(r.workers.attempts(), 2, 'the next search request restarts the worker once');

      await failWorker(r, cause);
      assert.equal(r.feature.searchStatus().state, 'failed');

      const remembered = memory.remember('A', { content: '배포 포트는 2222', scope: 'global' }) as Rec;
      assert.equal(remembered.ok, true);
      assert.equal((memory.patch('A', { id: remembered.memory.id, oldText: '2222', newText: '2223' }) as Rec).ok, true);
      const waitsBeforeAgain = readyWaits.count;
      const again = await memory.recall('A', { query: '2223' }) as Rec;
      assert.equal(readyWaits.count - waitsBeforeAgain, 0);
      assert.equal(JSON.stringify(again.memories.map((item: Rec) => item.content)), JSON.stringify(['배포 포트는 2223']));
      assert.equal(again.search.mode + '/' + again.search.indexState, 'substring/failed');
      assert.equal((memory.forget('A', { id: remembered.memory.id, confirm: true }) as Rec).ok, true);
      assert.equal(((await memory.recall('A', {})) as Rec).memories.length, 1);
      await flush();
      assert.equal(r.workers.attempts(), 2, 'two failures in a row: no further start until restart or memory off and on');
      assert.equal(r.feature.searchStatus().state, 'failed');
    } finally {
      r.feature.close();
    }
  });
}

test('FR-MEM-020 AC-7: a memory corpus failed twice in a row starts again after memory.enabled is turned off and on', async () => {
  const enabled = { value: true };
  const r = await startFeature('ends midway', () => enabled.value);
  const memory = r.feature.memoryControl.memory;
  try {
    memory.remember('A', { content: 'first', scope: 'global' });
    await failWorker(r, 'ends midway');
    memory.remember('A', { content: 'second', scope: 'global' });
    await failWorker(r, 'ends midway');
    memory.remember('A', { content: 'third', scope: 'global' });
    await flush();
    assert.equal(JSON.stringify([r.workers.attempts(), r.feature.searchStatus().state]), JSON.stringify([2, 'failed']));

    enabled.value = false;
    r.feature.syncMemoryEnabled();
    assert.equal(r.feature.searchStatus().state, 'disabled');
    enabled.value = true;
    r.feature.syncMemoryEnabled();
    await flush();
    assert.equal(r.feature.searchStatus().state === 'failed', false, 'memory on again leaves failed');

    memory.remember('A', { content: 'fourth', scope: 'global' });
    await flush();
    assert.equal(r.workers.attempts(), 3, 'the host starts the worker again: its failure count is back to 0');
    assert.equal(r.feature.searchStatus().state, 'starting');
  } finally {
    r.feature.close();
  }
});

test('FR-MEM-020 AC-5 AC-7: after a failure, a restart made by another memory tool is a starting index that the next recall waits for', async () => {
  const r = await startFeature('ends midway');
  const memory = r.feature.memoryControl.memory;
  try {
    memory.remember('A', { content: 'Prefer pnpm over npm', scope: 'global' });
    await failWorker(r, 'ends midway');
    assert.equal(r.feature.searchStatus().state, 'failed');
    memory.remember('A', { content: 'second', scope: 'global' });
    await flush();
    assert.equal(JSON.stringify([r.workers.attempts(), r.feature.searchStatus().state]), JSON.stringify([2, 'starting']));
    const waitsBefore = readyWaits.count;
    const answer = await memory.recall('A', { query: 'pnpm' }) as Rec;
    assert.equal(readyWaits.count - waitsBefore, 1, 'a recall in starting waits for ready');
    assert.equal(answer.search.mode + '/' + answer.search.indexState, 'substring/starting');
  } finally {
    r.feature.close();
  }
});
