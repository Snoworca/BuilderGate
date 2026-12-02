// FR-DEC-001 AC-8 AC-9, DR-DEC-001 AC-1: the decision feature opens data/decisions.db under the server working
// directory, links the service to the workspaces and the browsers, and turns only itself off when the store fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { DECISIONS_CHANGED_EVENT, MCP_DECISION_STORE_UNAVAILABLE, startDecisionFeature, type DecisionFeature } from './decisionFeature.js';

const body = JSON.stringify({ title: 'Pick one', items: [{ title: 'Which?', type: 'single', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }] });
const requester = { sessionKey: 'A', alias: 'Alpha', tabId: 't-a', agentKind: 'claude', workspaceId: 'w1', workspaceName: 'One', cwd: '/w' };

function fakeWorkspaces() {
  const state = { tabs: [{ sessionKey: 'A' }, { sessionKey: 'B' }] };
  const listeners: Array<(keys: readonly string[]) => void> = [];
  return {
    listeners,
    getState: () => state as never,
    onTabsRemoved: (listener: (keys: readonly string[]) => void) => { listeners.push(listener); },
    close(key: string) {
      state.tabs = state.tabs.filter((tab) => tab.sessionKey !== key);
      for (const listener of listeners) listener([key]);
    },
  };
}

async function withCwd(run: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-decision-feature-'));
  try {
    await run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function start(cwd: string, workspaces = fakeWorkspaces()) {
  const broadcasts: Array<{ type: string; data: Record<string, unknown> }> = [];
  const feature = await startDecisionFeature({
    cwd,
    workspaces,
    broadcast: (type, data) => { broadcasts.push({ type, data: data as Record<string, unknown> }); },
    now: () => new Date('2026-12-02T00:00:00.000Z'),
  });
  return { feature, broadcasts, workspaces };
}

const opened = (feature: DecisionFeature) => {
  assert.equal(feature.ok, true, JSON.stringify(feature));
  return feature as Extract<DecisionFeature, { ok: true }>;
};

test('DR-DEC-001 AC-1 AC-4 FR-DEC-001 AC-1 the feature opens data/decisions.db under the server working directory and keeps the body in it, writing no data/decisions/ file', async () => {
  await withCwd(async (cwd) => {
    const { feature } = await start(cwd);
    const ready = opened(feature);
    try {
      const registered = ready.service.register({ body, requester });
      assert.equal(registered.ok, true, JSON.stringify(registered));
      if (!registered.ok) return;
      assert.equal('docPath' in registered.decision, false, 'no file path in the answer');
      assert.deepEqual(registered.decision.request, JSON.parse(body));
      const database = path.join(cwd, 'data', 'decisions.db');
      assert.equal(existsSync(database), true);
      assert.equal(existsSync(path.join(cwd, 'data', 'decisions')), false, 'no per-request folder');
      const data = readdirSync(path.join(cwd, 'data'));
      assert.deepEqual(data.filter((name) => !/^decisions\.db(-wal|-shm|-journal)?$/.test(name)), [], data.join(', '));
      const second = await openDecisionDatabase(database);
      assert.equal(second.ok, true, JSON.stringify(second));
      const db = (second as { ok: true; db: SqliteDatabase }).db;
      try {
        const row = db.prepare('SELECT request_json FROM decision_requests WHERE id = ?').get(registered.decision.id) as { request_json: string };
        assert.equal(row.request_json, body, 'the body is in the request row, verbatim');
      } finally {
        db.close();
      }
    } finally {
      ready.close();
    }
  });
});

test('FR-DEC-001 AC-1 every change is announced to the browsers as decisions:changed with the id and the pending count', async () => {
  await withCwd(async (cwd) => {
    const { feature, broadcasts } = await start(cwd);
    const ready = opened(feature);
    try {
      const registered = ready.service.register({ body, requester });
      const id = registered.ok ? registered.decision.id : '';
      ready.service.dismiss(id);
      assert.deepEqual(broadcasts, [
        { type: DECISIONS_CHANGED_EVENT, data: { id, pending: 1 } },
        { type: DECISIONS_CHANGED_EVENT, data: { id, pending: 0 } },
      ]);
    } finally {
      ready.close();
    }
  });
});

test('FR-DEC-001 AC-8 closing the requester tab keeps its request and reports requesterAlive false through onTabsRemoved', async () => {
  await withCwd(async (cwd) => {
    const { feature, broadcasts, workspaces } = await start(cwd);
    const ready = opened(feature);
    try {
      assert.equal(workspaces.listeners.length, 1, 'the feature listens on the existing onTabsRemoved hook');
      const registered = ready.service.register({ body, requester });
      const id = registered.ok ? registered.decision.id : '';
      assert.equal((ready.service.list() as { ok: true; decisions: Array<{ requesterAlive: boolean }> }).decisions[0].requesterAlive, true);
      broadcasts.length = 0;
      workspaces.close('A');
      const rows = (ready.service.list() as Extract<ReturnType<typeof ready.service.list>, { ok: true }>).decisions;
      assert.deepEqual(rows.map((row) => [row.id, row.status, row.requesterAlive]), [[id, 'pending', false]]);
      assert.deepEqual(broadcasts, [{ type: DECISIONS_CHANGED_EVENT, data: { id, pending: 1 } }]);
    } finally {
      ready.close();
    }
  });
});

test('FR-DEC-001 AC-9 a data folder that cannot hold decisions.db turns only the decision feature off with MCP_DECISION_STORE_UNAVAILABLE', async () => {
  await withCwd(async (cwd) => {
    writeFileSync(path.join(cwd, 'data'), 'a file where the data folder should be');
    const { feature, broadcasts, workspaces } = await start(cwd);
    assert.equal(feature.ok, false);
    if (feature.ok) return;
    assert.equal(feature.code, MCP_DECISION_STORE_UNAVAILABLE);
    assert.equal(feature.code, 'MCP_DECISION_STORE_UNAVAILABLE', 'the code MCP callers receive');
    assert.match(feature.reason, /decisions\.db/);
    assert.equal(workspaces.listeners.length, 0, 'nothing is linked to the workspaces');
    assert.deepEqual(broadcasts, []);
  });
});

test('FR-DEC-001 AC-9 a decisions.db that is not a database turns the feature off instead of throwing', async () => {
  await withCwd(async (cwd) => {
    mkdirSync(path.join(cwd, 'data'));
    writeFileSync(path.join(cwd, 'data', 'decisions.db'), 'this is not an SQLite file, not even close to one'.repeat(40));
    const { feature } = await start(cwd);
    assert.equal(feature.ok, false);
    assert.equal(!feature.ok && feature.code, MCP_DECISION_STORE_UNAVAILABLE);
  });
});
