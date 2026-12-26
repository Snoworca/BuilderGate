// FR-DEC-001 AC-8 AC-9, DR-DEC-001 AC-1: the decision feature opens data/decisions.db under the server working
// directory, links the service to the workspaces and the browsers, and turns only itself off when the store fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { DECISIONS_CHANGED_EVENT, MCP_DECISION_STORE_UNAVAILABLE, startDecisionFeature, type DecisionFeature } from './decisionFeature.js';
import { DECISION_DELIVERY_BACKSTOP_MS } from './decisionDelivery.js';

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
      await ready.close();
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
        { type: DECISIONS_CHANGED_EVENT, data: { id, pending: 1, created: true } },
        { type: DECISIONS_CHANGED_EVENT, data: { id, pending: 0 } },
      ]);
    } finally {
      await ready.close();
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
      await ready.close();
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

test('FR-DEC-006 AC-7 AC-8 the feature resumes the deliveries left waiting when it starts and retries held ones on a slow backstop tick', async () => {
  await withCwd(async (cwd) => {
    const signals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: true, replayPending: false, busy: false };
    const pasted: string[] = [];
    const ticks: Array<{ ms: number; run: () => void; stopped: boolean }> = [];
    const startWithTerminal = () => startDecisionFeature({
      cwd,
      workspaces: fakeWorkspaces(),
      broadcast: () => undefined,
      now: () => new Date('2026-12-02T00:00:00.000Z'),
      paster: { paste: async (sessionKey) => { pasted.push(sessionKey); return { ok: true }; } },
      terminal: { read: () => signals },
      scheduler: {
        every: (ms, run) => {
          const tick = { ms, run, stopped: false };
          ticks.push(tick);
          return { stop: () => { tick.stopped = true; } };
        },
      },
    });
    const ready = opened(await startWithTerminal());
    const first = ready.service.register({ body, requester });
    const firstId = first.ok ? first.decision.id : '';
    assert.equal(ready.service.submit(firstId, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['a'] }] }).ok, true);
    await ready.service.deliveriesSettled();
    assert.deepEqual(pasted, [], 'held while a choice prompt is open');
    assert.equal(ticks.length, 1, 'one backstop tick');
    assert.equal(ticks[0].ms, DECISION_DELIVERY_BACKSTOP_MS);
    signals.awaitingInput = false;
    ticks[0].run();
    await ready.service.deliveriesSettled();
    assert.deepEqual(pasted, ['A'], 'the tick typed it once the prompt was gone');

    signals.awaitingInput = true;
    const second = ready.service.register({ body: body.replace('Pick', 'Choose'), requester });
    const secondId = second.ok ? second.decision.id : '';
    assert.equal(ready.service.submit(secondId, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['b'] }] }).ok, true);
    await ready.service.deliveriesSettled();
    await ready.close();
    assert.equal(ticks[0].stopped, true, 'closing the feature stops its tick');
    signals.awaitingInput = false;
    const restarted = opened(await startWithTerminal());
    try {
      await restarted.service.deliveriesSettled();
      assert.deepEqual(pasted, ['A', 'A'], 'the delivery left waiting is typed after the restart');
      const got = restarted.service.get(secondId);
      assert.equal(got.ok && got.decision.deliveryState, 'delivered');
    } finally {
      await restarted.close();
    }
  });
});

test('FR-DEC-006 AC-7 closing the feature while a result is being typed waits for it, so the restart does not type it a second time', async () => {
  await withCwd(async (cwd) => {
    const ready = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: false };
    const pasted: string[] = [];
    let release: (() => void) | undefined;
    const startWithTerminal = (gated: boolean) => startDecisionFeature({
      cwd,
      workspaces: fakeWorkspaces(),
      broadcast: () => undefined,
      now: () => new Date('2026-12-02T00:00:00.000Z'),
      paster: {
        paste: async (sessionKey) => {
          pasted.push(sessionKey);
          if (gated) await new Promise<void>((resolve) => { release = resolve; });
          return { ok: true };
        },
      },
      terminal: { read: () => ready },
      scheduler: { every: () => ({ stop: () => undefined }) },
    });
    const first = opened(await startWithTerminal(true));
    const registered = first.service.register({ body, requester });
    const id = registered.ok ? registered.decision.id : '';
    assert.equal(first.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['a'] }] }).ok, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(pasted, ['A'], 'typing has started');
    const closing = first.close();
    release?.();
    await closing;
    const restarted = opened(await startWithTerminal(false));
    try {
      await restarted.service.deliveriesSettled();
      assert.deepEqual(pasted, ['A'], 'typed once');
      const got = restarted.service.get(id);
      assert.equal(got.ok && got.decision.deliveryState, 'delivered');
    } finally {
      await restarted.close();
    }
  });
});

test('IR-DEC-001 AC-5 registering, drafting, submitting, cancelling, dismissing and each delivery state change broadcast decisions:changed with the id and the pending count', async () => {
  await withCwd(async (cwd) => {
    const signals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: true, replayPending: false, busy: false };
    const broadcasts: Array<{ type: string; data: Record<string, unknown> }> = [];
    const ready = opened(await startDecisionFeature({
      cwd,
      workspaces: fakeWorkspaces(),
      broadcast: (type, data) => { broadcasts.push({ type, data: data as Record<string, unknown> }); },
      now: () => new Date('2026-12-02T00:00:00.000Z'),
      paster: { paste: async () => ({ ok: true }) },
      terminal: { read: () => signals },
      scheduler: { every: () => ({ stop: () => undefined }) },
    }));
    try {
      const seen = (from: number) => broadcasts.slice(from);
      const idOf = (result: ReturnType<typeof ready.service.register>) => (result.ok ? result.decision.id : '');
      let mark = broadcasts.length;
      const first = idOf(ready.service.register({ body, requester }));
      assert.deepEqual(seen(mark), [{ type: DECISIONS_CHANGED_EVENT, data: { id: first, pending: 1, created: true } }], 'registered: FR-DEC-009 AC-7 only a creation says created');
      mark = broadcasts.length;
      assert.equal(ready.service.saveDraft(first, { answers: [{ itemNo: 1, selectedOptionKeys: ['a'] }] }).ok, true);
      assert.deepEqual(seen(mark), [{ type: DECISIONS_CHANGED_EVENT, data: { id: first, pending: 1 } }], 'drafted');
      mark = broadcasts.length;
      assert.equal(ready.service.submit(first, { requestVersion: 1 }).ok, true);
      await ready.service.deliveriesSettled();
      assert.deepEqual(seen(mark), [
        { type: DECISIONS_CHANGED_EVENT, data: { id: first, pending: 0 } },
        { type: DECISIONS_CHANGED_EVENT, data: { id: first, pending: 0 } },
      ], 'submitted, then the delivery held on the choice prompt');
      mark = broadcasts.length;
      assert.equal(ready.service.cancelDelivery(first).ok, true);
      assert.deepEqual(seen(mark), [{ type: DECISIONS_CHANGED_EVENT, data: { id: first, pending: 1 } }], 'cancel and edit');
      assert.equal(ready.service.submit(first, { requestVersion: 1 }).ok, true);
      await ready.service.deliveriesSettled();
      mark = broadcasts.length;
      assert.equal((await ready.service.deliveryAction(first, { action: 'record-only' })).ok, true);
      assert.deepEqual(seen(mark), [{ type: DECISIONS_CHANGED_EVENT, data: { id: first, pending: 0 } }], 'delivery state recorded');
      const second = idOf(ready.service.register({ body: body.replace('Pick', 'Choose'), requester }));
      mark = broadcasts.length;
      assert.equal(ready.service.cancel(second).ok, true);
      assert.deepEqual(seen(mark), [{ type: DECISIONS_CHANGED_EVENT, data: { id: second, pending: 0 } }], 'cancelled');
      const third = idOf(ready.service.register({ body: body.replace('Pick', 'Drop'), requester }));
      mark = broadcasts.length;
      assert.equal(ready.service.dismiss(third).ok, true);
      assert.deepEqual(seen(mark), [{ type: DECISIONS_CHANGED_EVENT, data: { id: third, pending: 0 } }], 'dismissed');
      const fourth = idOf(ready.service.register({ body: body.replace('Pick', 'Type'), requester }));
      assert.equal(ready.service.submit(fourth, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['b'] }] }).ok, true);
      await ready.service.deliveriesSettled();
      signals.awaitingInput = false;
      mark = broadcasts.length;
      ready.service.retryHeldDeliveries();
      await ready.service.deliveriesSettled();
      assert.ok(seen(mark).length > 0, 'delivered');
      assert.deepEqual(seen(mark).filter((event) => event.data.id !== fourth || event.data.pending !== 0), [], 'the delivery announces its own id and the pending count');
      assert.equal(ready.service.get(fourth).ok && (ready.service.get(fourth) as { ok: true; decision: { deliveryState: string } }).decision.deliveryState, 'delivered');
      assert.deepEqual(broadcasts.filter((event) => 'created' in event.data).map((event) => [event.data.id, event.data.created]),
        [[first, true], [second, true], [third, true], [fourth, true]], 'FR-DEC-009 AC-7: each registration, and nothing else, says created');
      assert.ok(broadcasts.every((event) => event.type === DECISIONS_CHANGED_EVENT && Object.keys(event.data).filter((key) => key !== 'created').sort().join() === 'id,pending'),
        'every broadcast is decisions:changed with the id and the pending count only, plus created on a registration');
    } finally {
      await ready.close();
    }
  });
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  const wiring = index.slice(index.indexOf('decisionFeature = await startDecisionFeature('), index.indexOf("console.log('[Decision] decisions.db opened')"));
  assert.match(wiring, /broadcast: \(type, data\) => \(app\.get\('wsRouter'\) as WsRouter \| undefined\)\?\.broadcastAll\(type, data\)/,
    'index.ts sends the decision broadcasts through broadcastAll on app.get(\'wsRouter\')');
});

test('FR-SBOARD-001 AC-3 a changed request calls onChanged, which index.ts wires to the session board together with the tabs', async () => {
  await withCwd(async (cwd) => {
    let changes = 0;
    const ready = opened(await startDecisionFeature({ cwd, workspaces: fakeWorkspaces(), broadcast: () => {}, onChanged: () => { changes += 1; } }));
    try {
      ready.service.register({ body, requester });
      assert.equal(changes, 1);
    } finally {
      await ready.close();
    }
  });
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  assert.match(index, /onChanged: \(id\) => \{\s+if \(sessionBoardFeature\?\.ok\) sessionBoardFeature\.poke\(\);\s+telegramDecisionBridge\?\.changed\(id\);\s+\}/);
  assert.match(index, /workspaceService\.onTabsRemoved\(\(\) => \{ if \(sessionBoardFeature\.ok\) sessionBoardFeature\.poke\(\); \}\)/);
  assert.match(index, /if \(sessionBoardFeature\?\.ok\) sessionBoardFeature\.tabChanged\(event\.tab\.sessionKey, event\.changes\)/);
});

test('FR-DEC-024 AC-5: every change of a request is told to the listener of the feature with its id, and a listener that throws harms nothing', async () => {
  await withCwd(async (cwd) => {
    const heard: string[] = [];
    const feature = opened(await startDecisionFeature({ cwd, workspaces: fakeWorkspaces(), broadcast: () => {}, onChanged: (id) => { heard.push(id); throw new Error('listener'); } }));
    try {
      const registered = feature.service.register({ body, requester });
      assert.equal(registered.ok, true);
      const { id } = (registered as { decision: { id: string } }).decision;
      assert.equal(feature.service.dismiss(id).ok, true);
      assert.deepEqual(heard, [id, id]);
    } finally {
      await feature.close();
    }
  });
});
