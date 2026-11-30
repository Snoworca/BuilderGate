// #287 assembly: the memory store, the role registry and their links to the workspaces and the browsers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEMORY_SCHEMA_VERSION } from './memoryDatabase.js';
import { loadSqlite } from '../../utils/nodeSqlite.js';
import { startMemoryFeature } from './memoryFeature.js';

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

async function start(overrides: Rec = {}, workspaces = fakeWorkspaces()) {
  const broadcasts: Array<{ type: string; data: Rec }> = [];
  const ticks: Array<() => void> = [];
  const feature = await startMemoryFeature({
    file: ':memory:',
    workspaces,
    settings: () => ({ approvalTimeoutSeconds: 60, replacedLead: 'regular' }),
    broadcast: (type, data) => broadcasts.push({ type, data: data as Rec }),
    every: (fn) => { ticks.push(fn); return () => undefined; },
    now: () => new Date(Date.parse('2026-11-30T00:00:00.000Z')),
    ...overrides,
  });
  return { feature, workspaces, broadcasts, tick: () => ticks.forEach((fn) => fn()) };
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
