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
    workspaces: [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }],
    tabs: [
      { sessionKey: 'A', workspaceId: 'w1', name: 'Alpha', sessionId: 's-a' },
      { sessionKey: 'B', workspaceId: 'w1', name: 'Beta', sessionId: 's-b' },
      { sessionKey: 'C', workspaceId: 'w2', name: 'Gamma', sessionId: 's-c' },
    ],
  };
  const listeners: Array<(keys: readonly string[]) => void> = [];
  const moveListeners: Array<(key: string) => void> = [];
  return {
    state,
    initialized: true,
    isInitialized() { return this.initialized; },
    getState: () => state as never,
    onTabsRemoved: (listener: (keys: readonly string[]) => void) => { listeners.push(listener); },
    onTabMoved: (listener: (key: string) => void) => { moveListeners.push(listener); },
    close(key: string) {
      state.tabs = state.tabs.filter((tab) => tab.sessionKey !== key);
      for (const listener of listeners) listener([key]);
    },
    move(key: string, workspaceId: string) {
      state.tabs = state.tabs.map((tab) => (tab.sessionKey === key ? { ...tab, workspaceId } : tab));
      for (const listener of moveListeners) listener(key);
    },
  };
}

async function start(overrides: Rec = {}, workspaces = fakeWorkspaces(), workers = inertWorkers()) {
  const broadcasts: Array<{ type: string; data: Rec }> = [];
  const ticks: Array<() => void> = [];
  const feature = await startMemoryFeature({
    file: ':memory:',
    workspaces,
    broadcast: (type, data) => broadcasts.push({ type, data: data as Rec }),
    every: (fn) => { ticks.push(fn); return () => undefined; },
    now: () => new Date(Date.parse('2026-11-30T00:00:00.000Z')),
    search: workers.deps,
    ...overrides,
  });
  return { feature, workspaces, broadcasts, workers, tick: () => ticks.forEach((fn) => fn()) };
}

test('FR-MEM-014 AC-5, FR-MEM-025 AC-14: a role change is broadcast as roles:changed with the snapshot alone', async () => {
  const { feature, broadcasts } = await start();
  assert.equal(feature.ok, true);
  if (!feature.ok) return;
  try {
    feature.roles.setByUser('A', 'lead');
    const last = broadcasts.at(-1)!;
    assert.equal(last.type, 'roles:changed');
    assert.equal(last.data.lead.sessionKey, 'A');
    assert.deepEqual(Object.keys(last.data).sort(), ['coordinators', 'lead', 'serverTime']);
    assert.equal(last.data.serverTime, '2026-11-30T00:00:00.000Z');
    assert.equal(feature.leadSessionKey(), 'A');
    assert.equal(broadcasts.some((entry) => entry.type.startsWith('roles:') && entry.type !== 'roles:changed'), false);
  } finally {
    feature.close();
  }
});

test('FR-MEM-027 AC-1: a coordinator tab moved into a workspace with a coordinator stays one, and the browsers hear it', async () => {
  const { feature, workspaces, broadcasts } = await start();
  if (!feature.ok) throw new Error('not started');
  try {
    feature.roles.register('A', { sessionKey: 'B' });
    feature.roles.register('A', { sessionKey: 'C' });
    workspaces.move('C', 'w1');
    assert.equal(feature.roles.coordinatorsOf('w1').join(), 'B,C');
    assert.equal(broadcasts.at(-1)!.data.coordinators.map((item: Rec) => `${item.sessionKey} ${item.workspaceId}`).join(), 'B w1,C w1');
  } finally {
    feature.close();
  }
});

test('FR-MEM-027 AC-4 AC-5: a start with three coordinators in one workspace keeps them, the lead and the memories; a closed tab is still swept', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-memory-roles-start-'));
  try {
    const file = path.join(dir, 'memory.db');
    const crowded = () => {
      const workspaces = fakeWorkspaces();
      workspaces.state.tabs = [...workspaces.state.tabs, ...['D', 'E'].map((key) => ({ sessionKey: key, workspaceId: 'w1', name: key, sessionId: `s-${key}` }))];
      return workspaces;
    };
    const first = await start({ file }, crowded());
    if (!first.feature.ok) throw new Error('not started');
    first.feature.roles.setByUser('A', 'lead');
    for (const key of ['E', 'B', 'D']) first.feature.roles.register('A', { sessionKey: key });
    first.feature.memory.remember('A', { content: 'kept over a restart', scope: 'global' });
    first.feature.close();

    const booting = crowded();
    booting.initialized = false;
    const second = await start({ file }, booting);
    const { feature } = second;
    if (!feature.ok) throw new Error('not started');
    try {
      const events = () => feature.roles.history(undefined)!.items.map((item) => item.event).join();
      const before = events();
      second.tick();
      booting.initialized = true;
      second.tick();
      second.tick();
      assert.equal(`${feature.roles.leadSessionKey()} ${feature.roles.coordinatorsOf('w1').join()}`, 'A E,B,D');
      assert.equal(events(), before);
      assert.equal(JSON.stringify(await feature.memory.recall('A', { query: 'restart' })).includes('kept over a restart'), true);
      booting.state.tabs = booting.state.tabs.filter((tab) => tab.sessionKey !== 'D');
      second.tick();
      second.tick();
      assert.equal(`${feature.roles.coordinatorsOf('w1').join()} ${events().split(',')[0]}`, 'E,B swept');
    } finally {
      feature.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-MEM-012 AC-1: a closed tab drops its role at once', async () => {
  const { feature, workspaces } = await start();
  if (!feature.ok) throw new Error('not started');
  try {
    feature.roles.register('A', { sessionKey: 'B', role: 'coordinator' });
    workspaces.close('B');
    assert.deepEqual((feature.roles.list() as Rec).coordinators, []);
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
    assert.equal(((feature.roles.list() as Rec).coordinators as Rec[]).length, 1);
    tick();
    assert.equal(((feature.roles.list() as Rec).coordinators as Rec[]).length, 0);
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
    first.feature.roles.setByUser('A', 'lead');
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
    worker.emit({ type: 'state', corpus: 'memory', state: 'ready', analyzer: 'basic', reason: 'no Kiwi in this test', progress: null });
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

test('FR-MEM-012 AC-2 (review L-5): a role check that throws is logged and runs again at the next check', async () => {
  const workspaces = fakeWorkspaces();
  const { feature, tick } = await start({}, workspaces);
  if (!feature.ok) throw new Error('not started');
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (...args: unknown[]) => { warned.push(args.join(' ')); };
  try {
    feature.roles.register('A', { sessionKey: 'B' });
    workspaces.state.tabs = workspaces.state.tabs.filter((tab) => tab.sessionKey !== 'B');
    const getState = workspaces.getState;
    workspaces.getState = () => { throw new Error('workspace state is being rewritten'); };
    assert.doesNotThrow(() => tick());
    assert.equal(warned.some((line) => line.includes('workspace state is being rewritten')), true, 'the failure is logged');
    workspaces.getState = getState;
    assert.equal(feature.roles.roleOf('B'), 'coordinator', 'nothing removed by the failed check');
    tick();
    tick();
    assert.equal(feature.roles.roleOf('B'), null, 'the next checks run');
  } finally {
    console.warn = warn;
    feature.close();
  }
});

test('FR-MCP-031 AC-10: the coordinator that supervises the sender is found by assignment, else by the leader of its tab', async () => {
  const workspaces = fakeWorkspaces();
  workspaces.state.tabs = workspaces.state.tabs.map((tab) => ({ ...tab, workspaceId: 'w1', ...(tab.sessionKey === 'C' ? { leaderSessionKey: 'B' } : {}) }));
  let assigned: string | null = null;
  const { feature } = await start({ assignedSupervisorOf: () => assigned }, workspaces);
  if (!feature.ok) throw new Error('not started');
  try {
    feature.roles.register('A', { sessionKey: 'A' });
    feature.roles.register('A', { sessionKey: 'B' });
    const recipient = (senderSessionKey: string) => {
      const found = feature.findRoleRecipient({ to: 'coordinator', senderSessionKey });
      return found.ok ? found.sessionKey : found.code;
    };
    assert.equal(recipient('C'), 'B', 'the leader that opened it');
    assigned = 'A';
    assert.equal(recipient('C'), 'A', 'an assigned supervisor goes before the leader');
    assigned = 'gone';
    assert.equal(recipient('C'), 'AMBIGUOUS_TARGET', 'a supervisor that is no coordinator does not decide');
  } finally {
    feature.close();
  }
});
