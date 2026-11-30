// #287 assembly: the memory store, the role registry and their links to the workspaces and the browsers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEMORY_SCHEMA_VERSION } from './memoryDatabase.js';
import { loadSqlite } from '../../utils/nodeSqlite.js';
import { startMemoryFeature } from './memoryFeature.js';
import { RECALL_READY_WAIT_MS } from './search/MemorySearch.js';
import type { SearchWorkerPort } from './search/MemorySearch.js';
import type { FromSearchWorker, ToSearchWorker } from './search/searchProtocol.js';

/** A search worker that records what it is sent and answers nothing until told to. */
function inertWorkers() {
  const started: Array<{ posted: ToSearchWorker[]; terminated: boolean; emit: (message: FromSearchWorker) => void }> = [];
  return {
    started,
    deps: {
      startWorker: (): SearchWorkerPort => {
        let listener: (message: FromSearchWorker) => void = () => undefined;
        const record = { posted: [] as ToSearchWorker[], terminated: false, emit: (message: FromSearchWorker) => listener(message) };
        started.push(record);
        return {
          post: (message) => { record.posted.push(message); },
          onMessage: (next) => { listener = next; },
          onExit: () => undefined,
          terminate: async () => { record.terminated = true; },
        };
      },
      loadKiwiBytes: async () => ({ ok: false as const, reason: 'no Kiwi in this test' }),
      kiwiAvailable: () => false,
    },
  };
}

type Rec = Record<string, any>;

function fakeWorkspaces() {
  const state = {
    workspaces: [{ id: 'w1', name: 'One' }],
    tabs: [
      { sessionKey: 'A', workspaceId: 'w1', name: 'Alpha', sessionId: 's-a' },
      { sessionKey: 'B', workspaceId: 'w1', name: 'Beta', sessionId: 's-b' },
    ],
  };
  const listeners: Array<(keys: readonly string[]) => void> = [];
  return {
    state,
    initialized: true,
    isInitialized() { return this.initialized; },
    getState: () => state as never,
    onTabsRemoved: (listener: (keys: readonly string[]) => void) => { listeners.push(listener); },
    close(key: string) {
      state.tabs = state.tabs.filter((tab) => tab.sessionKey !== key);
      for (const listener of listeners) listener([key]);
    },
  };
}

async function start(overrides: Rec = {}, workspaces = fakeWorkspaces(), workers = inertWorkers()) {
  const broadcasts: Array<{ type: string; data: Rec }> = [];
  const ticks: Array<() => void> = [];
  const feature = await startMemoryFeature({
    file: ':memory:',
    workspaces,
    settings: () => ({ approvalTimeoutSeconds: 60, replacedLead: 'regular' }),
    broadcast: (type, data) => broadcasts.push({ type, data: data as Rec }),
    every: (fn) => { ticks.push(fn); return () => undefined; },
    now: () => new Date(Date.parse('2026-11-30T00:00:00.000Z')),
    search: workers.deps,
    ...overrides,
  });
  return { feature, workspaces, broadcasts, workers, tick: () => ticks.forEach((fn) => fn()) };
}

test('FR-MEM-014 AC-1/AC-3, FR-MEM-010 AC-1: a role change is broadcast with the time left and the server time', async () => {
  const { feature, broadcasts } = await start();
  assert.equal(feature.ok, true);
  if (!feature.ok) return;
  try {
    feature.roles.register('A', { sessionKey: 'A', role: 'lead' });
    const last = broadcasts.at(-1)!;
    assert.equal(last.type, 'roles:changed');
    assert.equal(last.data.lead.sessionKey, 'A');
    assert.ok(typeof last.data.serverTime === 'string');
    feature.roles.register('B', { sessionKey: 'B', role: 'lead', force: true });
    const pending = broadcasts.at(-1)!.data.pendingApprovals[0];
    assert.equal(pending.remainingMs, 60_000);
    assert.equal(feature.leadSessionKey(), 'A');
  } finally {
    feature.close();
  }
});

test('FR-MEM-012 AC-1: a closed tab drops its role at once', async () => {
  const { feature, workspaces } = await start();
  if (!feature.ok) throw new Error('not started');
  try {
    feature.roles.register('A', { sessionKey: 'B', role: 'coordinator' });
    workspaces.close('B');
    assert.deepEqual((feature.roles.list({}) as Rec).coordinators, []);
  } finally {
    feature.close();
  }
});

test('FR-MEM-012 AC-2: the periodic check runs on the interval and drops an entry missing twice', async () => {
  const { feature, workspaces, tick } = await start();
  if (!feature.ok) throw new Error('not started');
  try {
    feature.roles.register('A', { sessionKey: 'B', role: 'coordinator' });
    workspaces.state.tabs = workspaces.state.tabs.filter((tab) => tab.sessionKey !== 'B'); // gone without an event
    tick();
    assert.equal(((feature.roles.list({}) as Rec).coordinators as Rec[]).length, 1);
    tick();
    assert.equal(((feature.roles.list({}) as Rec).coordinators as Rec[]).length, 0);
  } finally {
    feature.close();
  }
});

test('DR-MEM-001: the memory sees tabs and workspaces through the same lookup', async () => {
  const { feature } = await start();
  if (!feature.ok) throw new Error('not started');
  try {
    const saved = feature.memoryControl.memory.remember('A', { content: 'ws note', scope: 'workspace' }) as Rec;
    assert.equal(saved.memory.workspaceId, 'w1');
  } finally {
    feature.close();
  }
});

test('CON-MEM-001 AC-6: a database from a newer server leaves the feature off', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-memory-feature-'));
  try {
    const file = path.join(dir, 'memory.db');
    const sqlite = await loadSqlite();
    const db = new sqlite!.DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${MEMORY_SCHEMA_VERSION + 1}`);
    db.close();
    const { feature } = await start({ file });
    assert.equal(feature.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-MEM-012 AC-3 (review L-9): after a restart, checks before the workspaces load remove nothing', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-memory-boot-'));
  try {
    const file = path.join(dir, 'memory.db');
    const first = await start({ file });
    if (!first.feature.ok) throw new Error('not started');
    first.feature.roles.register('A', { sessionKey: 'A', role: 'lead' });
    first.feature.close();

    // The next boot: the workspace file is not read yet, so the tab list is empty.
    const booting = fakeWorkspaces();
    const loaded = booting.state.tabs;
    booting.state.tabs = [];
    booting.initialized = false;
    const second = await start({ file }, booting);
    if (!second.feature.ok) throw new Error('not started');
    try {
      second.tick();
      second.tick();
      second.tick();
      assert.equal(second.feature.leadSessionKey(), 'A', 'an empty list before loading is not "every tab closed"');
      booting.state.tabs = loaded;
      booting.initialized = true;
      second.tick();
      second.tick();
      assert.equal(second.feature.leadSessionKey(), 'A');
      // Once loaded, a real absence still counts after two checks in a row.
      booting.state.tabs = loaded.filter((tab) => tab.sessionKey !== 'A');
      second.tick();
      assert.equal(second.feature.leadSessionKey(), 'A');
      second.tick();
      assert.equal(second.feature.leadSessionKey(), null);
    } finally {
      second.feature.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('FR-MEM-021 AC-4: each search state change is broadcast as memory:search-status in the REST shape', async () => {
  const { feature, broadcasts, workers } = await start();
  if (!feature.ok) throw new Error('not started');
  try {
    assert.equal(feature.searchStatus().state, 'idle');
    feature.memoryControl.memory.remember('A', { content: 'first', scope: 'global' });
    await flush();
    const [worker] = workers.started;
    assert.equal(worker.posted[0].type, 'init');
    worker.emit({ type: 'state', state: 'ready', analyzer: 'basic', reason: 'no Kiwi in this test', progress: null });
    const sent = broadcasts.filter((entry) => entry.type === 'memory:search-status').map((entry) => entry.data);
    assert.deepEqual(sent.map((status) => status.state), ['starting', 'ready']);
    assert.deepEqual(sent.at(-1), feature.searchStatus());
    assert.deepEqual(Object.keys(sent[0]).sort(), ['analyzer', 'busyElapsedMs', 'busySince', 'progress', 'reason', 'since', 'state']);
  } finally {
    feature.close();
  }
});

test('FR-MEM-023 AC-4 / #300 review L-4: the switch is read from one source; a change is applied by syncMemoryEnabled', async () => {
  const enabled = { value: true };
  // #300 review L-9: the 5 s wait for an index that never gets ready runs on an injected timer.
  const timer = (fn: () => void, ms: number) => {
    if (ms === RECALL_READY_WAIT_MS) setImmediate(fn);
    return () => undefined;
  };
  const { feature, broadcasts, workers } = await start({ memoryEnabled: () => enabled.value, setTimer: timer });
  if (!feature.ok) throw new Error('not started');
  try {
    const started = Date.now();
    await feature.memoryControl.memory.recall('A', { query: 'x' });
    assert.ok(Date.now() - started < 1_000, 'no real 5 s wait');
    assert.equal(workers.started.length, 1);
    enabled.value = false;
    feature.syncMemoryEnabled();
    assert.equal(workers.started[0].terminated, true);
    assert.equal(feature.searchStatus().state, 'disabled');
    assert.equal(broadcasts.at(-1)?.type, 'memory:search-status');
    assert.equal(broadcasts.at(-1)?.data.state, 'disabled');
    enabled.value = true;
    feature.syncMemoryEnabled();
    assert.equal(feature.searchStatus().state, 'idle');
  } finally {
    feature.close();
  }
});

test('FR-MEM-023 AC-4 / FR-MEM-019 AC-9: a server started with memory off starts no worker even with items to analyze', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-memory-off-'));
  try {
    const file = path.join(dir, 'memory.db');
    const first = await start({ file });
    if (!first.feature.ok) throw new Error('not started');
    first.feature.memoryControl.memory.remember('A', { content: 'waiting for analysis', scope: 'global' });
    first.feature.close();

    const off = await start({ file, memoryEnabled: () => false });
    if (!off.feature.ok) throw new Error('not started');
    try {
      await flush();
      assert.equal(off.workers.started.length, 0);
      assert.equal(off.feature.searchStatus().state, 'disabled');
    } finally {
      off.feature.close();
    }
    const on = await start({ file });
    if (!on.feature.ok) throw new Error('not started');
    try {
      await flush();
      assert.equal(on.workers.started.length, 1, 'FR-MEM-019 AC-9: an item waiting for analysis starts the worker at boot');
      assert.equal((on.workers.started[0].posted[0] as Extract<ToSearchWorker, { type: 'init' }>).dbPath, file);
    } finally {
      on.feature.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
