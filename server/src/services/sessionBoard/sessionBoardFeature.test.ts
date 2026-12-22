// FR-SBOARD-001 AC-3, FR-SBOARD-003 AC-3 AC-5, DR-SBOARD-001 AC-2: when the board looks, whom it tells, and how it is off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { loadSqlite } from '../../utils/nodeSqlite.js';
import { createSessionBoardRoutes } from '../../routes/sessionBoardRoutes.js';
import { SESSION_BOARD_SCHEMA_VERSION } from './sessionBoardDatabase.js';
import { SESSION_BOARD_CHANGED_EVENT, SESSION_BOARD_OFF, SESSION_TIMELINE_CHANGED_EVENT, startSessionBoardFeature, type SessionBoardSource } from './sessionBoardFeature.js';
import { QUIET_PORTS } from './testDesk.js';

const source = (over: Partial<SessionBoardSource> = {}): SessionBoardSource => ({
  sessionKey: 'A', tabId: 't-a', name: '#418 board', workspaceId: 'w1', workspaceName: 'One', cwd: '/w',
  agent: true, running: true, awaitingInput: false, ...over,
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function withCwd(run: (cwd: string) => Promise<void>) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-board-feature-'));
  try { await run(cwd); } finally { rmSync(cwd, { recursive: true, force: true }); }
}

async function get(feature: Parameters<typeof createSessionBoardRoutes>[0], route = 'waiting') {
  const server = express().use('/api/session-board', createSessionBoardRoutes(feature)).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/session-board/${route}`);
    return { status: response.status, body: await response.json() as Record<string, any> };
  } finally {
    server.close();
  }
}

test('FR-SBOARD-001 AC-3 FR-SBOARD-003 AC-1 AC-3 a poke looks at once, a waiting session is broadcast and listed over REST', async () => {
  await withCwd(async (cwd) => {
    let sessions = [source()];
    const sent: string[] = [];
    let period = 0;
    const feature = await startSessionBoardFeature({
      cwd, sessions: () => sessions, tabs: () => [], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: (type) => { sent.push(type); }, screen: async () => null,
      lookup: async () => ({ repo: '/r', branch: 'main' }), pokeDelayMs: 0,
      scheduler: { every: (ms) => { period = ms; return { stop() {} }; } },
    });
    assert.ok(feature.ok);
    assert.equal(period, 15_000);
    await settle();
    assert.deepEqual(sent, []);
    sessions = [source({ awaitingInput: true })];
    feature.poke();
    feature.poke();
    await settle();
    assert.deepEqual(sent, [SESSION_BOARD_CHANGED_EVENT]);
    const { status, body } = await get(() => feature);
    assert.equal(status, 200);
    assert.equal(body.sessions[0].issue, 418);
    assert.equal(body.sessions[0].state, 'waiting_input');
    assert.ok(Date.parse(body.now) >= Date.parse(body.sessions[0].since));
    await feature.close();
    feature.poke();
    await settle();
  });
});

test('DR-SBOARD-001 AC-2 FR-SBOARD-003 AC-5 a store that cannot open turns off only the board, which answers 503', async () => {
  await withCwd(async (cwd) => {
    mkdirSync(path.join(cwd, 'data'));
    writeFileSync(path.join(cwd, 'data', 'sessions.db'), 'not a database, not a database, not a database');
    const feature = await startSessionBoardFeature({ cwd, sessions: () => [], tabs: () => [], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: () => {}, screen: async () => null });
    assert.equal(feature.ok, false);
    const { status, body } = await get(() => feature);
    assert.equal(status, 503);
    assert.equal(body.error.code, 'SESSION_BOARD_UNAVAILABLE');
  });
});

test('FR-SBOARD-024 AC-3 while the board is switched off the waiting sessions and the timeline answer 503 SESSION_BOARD_DISABLED', async () => {
  for (const route of ['waiting', 'timeline?from=2026-12-22T00:00:00Z', 'timeline']) {
    const { status, body } = await get(() => SESSION_BOARD_OFF, route);
    assert.equal(`${status} ${body.error.code}`, '503 SESSION_BOARD_DISABLED', route);
  }
});

test('DR-SBOARD-001 AC-2 a file that opens but cannot be written turns off only the board', async () => {
  await withCwd(async (cwd) => {
    const options = { cwd, sessions: () => [], tabs: () => [], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: () => {}, screen: async () => null };
    const first = await startSessionBoardFeature(options);
    assert.ok(first.ok);
    await first.close();
    const sqlite = await loadSqlite();
    const db = new sqlite!.DatabaseSync(path.join(cwd, 'data', 'sessions.db'));
    db.exec('DROP TABLE session_state_spans');
    db.close();
    const second = await startSessionBoardFeature(options);
    assert.equal(second.ok, false);
  });
});

test('FR-SBOARD-001 AC-6 a reported failure waits until the session works again, and says only what that report said', async () => {
  await withCwd(async (cwd) => {
    let sessions = [source()];
    const feature = await startSessionBoardFeature({ cwd, sessions: () => sessions, tabs: () => [], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: () => {}, screen: async () => null, lookup: async () => null, pokeDelayMs: 0 });
    assert.ok(feature.ok);
    const look = async (over: Partial<SessionBoardSource>) => { sessions = [source(over)]; feature.poke(); await settle(); return feature.waiting().map((row) => [row.state, row.reason]); };
    feature.tabChanged('A', { agentStatus: 'failed', agentStatusDetail: 'build broke' });
    assert.deepEqual(await look({ running: true }), [], 'still in the turn that reported it');
    assert.deepEqual(await look({ running: false }), [['failed', 'build broke']]);
    assert.deepEqual(await look({ running: true }), []);
    assert.deepEqual(await look({ running: false }), [], 'the user gave it new work');
    feature.tabChanged('A', { agentStatus: 'failed' });
    assert.deepEqual(await look({ running: false }), [['failed', null]]);
    feature.tabChanged('A', { agentStatus: 'completed' });
    assert.deepEqual(await look({ running: false }), []);
    await feature.close();
  });
});

test('FR-SBOARD-001 AC-5 a write that fails while stopping is only logged', async () => {
  await withCwd(async (cwd) => {
    const feature = await startSessionBoardFeature({ cwd, sessions: () => [source()], tabs: () => [], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: () => {}, screen: async () => null, lookup: async () => null });
    assert.ok(feature.ok);
    await settle();
    const sqlite = await loadSqlite();
    const db = new sqlite!.DatabaseSync(path.join(cwd, 'data', 'sessions.db'));
    db.exec('DROP TABLE session_state_spans');
    db.close();
    await feature.close();
  });
});

test('FR-SBOARD-001 AC-3 a look that throws is logged and the next one still runs', async () => {
  await withCwd(async (cwd) => {
    let broken = true;
    const feature = await startSessionBoardFeature({
      cwd, sessions: () => { if (broken) throw new Error('boom'); return [source({ awaitingInput: true })]; },
      tabs: () => [], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: () => {}, screen: async () => null, lookup: async () => null, pokeDelayMs: 0,
    });
    assert.ok(feature.ok);
    await settle();
    broken = false;
    feature.poke();
    await settle();
    assert.equal(feature.waiting().length, 1);
    await feature.close();
  });
});

test('DR-SBOARD-002 AC-2 without a usable store there is no desk, and what the file held stays', async () => {
  await withCwd(async (cwd) => {
    const options = { cwd, sessions: () => [], tabs: () => [], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: () => {}, screen: async () => null };
    const first = await startSessionBoardFeature(options);
    assert.ok(first.ok);
    await first.close();
    const sqlite = await loadSqlite();
    const file = path.join(cwd, 'data', 'sessions.db');
    const db = new sqlite!.DatabaseSync(file);
    db.exec('DROP TABLE session_meta');
    db.close();
    const second = await startSessionBoardFeature(options);
    assert.equal(second.ok, false);
    assert.equal('desk' in second, false);
    const after = new sqlite!.DatabaseSync(file);
    assert.equal((after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SESSION_BOARD_SCHEMA_VERSION);
    after.close();
  });
});

test('DR-SBOARD-002 AC-6 AC-7 the desk of the feature works on sessions.db alone, purges at the start and stops with it', async () => {
  await withCwd(async (cwd) => {
    mkdirSync(path.join(cwd, 'data'));
    const workspaces = path.join(cwd, 'data', 'workspaces.json');
    writeFileSync(workspaces, '{"state":"tab name only the workspaces know"}');
    const options = {
      cwd, sessions: () => [], tabs: () => [{ id: 't-a', sessionKey: 'A', workspaceId: 'w1' }], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: () => {}, screen: async () => null,
      scheduler: { every: (ms: number) => { periods.push(ms); return { stop: () => { periods.splice(periods.indexOf(ms), 1); } }; } },
    };
    const periods: number[] = [];
    const first = await startSessionBoardFeature(options);
    assert.ok(first.ok);
    assert.equal([...periods].sort((a, b) => a - b).join(), '2000,15000,60000,3600000');
    assert.equal(first.desk.write('A', { source: 'user', sessionKey: null }, { goal: 'kept' }).ok, true);
    await first.close();
    assert.equal(periods.length, 0);
    const sqlite = await loadSqlite();
    const file = path.join(cwd, 'data', 'sessions.db');
    const db = new sqlite!.DatabaseSync(file);
    db.exec("INSERT INTO session_key_lineage VALUES ('x', 'y', 't', 't', 'restore', '2020-01-01T00:00:00.000Z')");
    db.close();
    const second = await startSessionBoardFeature(options);
    assert.ok(second.ok);
    assert.equal(second.desk.get('A')?.goal, 'kept');
    await second.close();
    const after = new sqlite!.DatabaseSync(file);
    assert.equal((after.prepare('SELECT count(*) AS n FROM session_key_lineage').get() as { n: number }).n, 0);
    after.close();
    assert.equal(readFileSync(workspaces, 'utf8'), '{"state":"tab name only the workspaces know"}');
    assert.equal(readFileSync(file).includes('only the workspaces know'), false);
  });
});

test('FR-SBOARD-005 AC-1 AC-2 IR-SBOARD-001 AC-1 AC-4 index.ts gives the desk to the closed tabs, the restore and the routes', () => {
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  for (const line of [
    'tabs: () => workspaceService.getState().tabs,',
    'workspaceService.onTabsRemoved((sessionKeys) => sessionDesk?.tabsRemoved(sessionKeys));',
    'onTabReplaced: (oldTabId, newTabId) => sessionDesk?.inheritTab(oldTabId, newTabId),',
    "app.use('/api/session-meta', authMiddleware, createSessionMetaRoutes(openSessionDesk));",
    "app.use('/api/projects', authMiddleware, createProjectRoutes(openSessionDesk));",
  ]) assert.equal(index.includes(line), true, line);
});

test('FR-SBOARD-004 AC-1 AC-2 only the screens of stopped agents are read, and one that cannot be read harms nothing', async () => {
  await withCwd(async (cwd) => {
    const read: string[] = [];
    const sessions = [source(), source({ sessionKey: 'B', running: false }), source({ sessionKey: 'C', running: false }), source({ sessionKey: 'S', agent: false, running: false })];
    const feature = await startSessionBoardFeature({
      cwd, sessions: () => sessions, tabs: () => [], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: () => {}, lookup: async () => null, pokeDelayMs: 0,
      scheduler: { every: () => ({ stop() {} }) },
      screen: async (sessionKey) => {
        read.push(sessionKey);
        if (sessionKey === 'C') throw new Error('no screen');
        return "  \u23bf  You've hit your 5-hour limit · resets 4:40am (Asia/Seoul)";
      },
    });
    assert.ok(feature.ok);
    await settle();
    assert.deepEqual(read.sort(), ['B', 'C']);
    assert.deepEqual(feature.waiting().map((seen) => [seen.sessionKey, seen.state]), [['B', 'limited']]);
    await feature.close();
  });
});

test('FR-SBOARD-022 AC-3 FR-SBOARD-023 AC-1 AC-6 FR-SBOARD-024 AC-2 the timeline is served over REST, asks for merges only then, tells of news, and stops with the board', async () => {
  await withCwd(async (cwd) => {
    const sent: string[] = [];
    const asked: string[][] = [];
    let news = () => {};
    let stops = 0;
    let ms = Date.parse('2026-12-22T12:00:00.000Z');
    const feature = await startSessionBoardFeature({
      cwd, sessions: () => [source()], tabs: () => [], onTabCwdChanged: () => {}, agents: QUIET_PORTS, decisions: () => new Map(), broadcast: (type) => { sent.push(type); }, screen: async () => null,
      lookup: async () => ({ repo: '/r', branch: 'fix/418' }), pokeDelayMs: 0, scheduler: { every: () => ({ stop() {} }) }, now: () => new Date(ms),
      merges: (onNews) => { news = onNews; return { known: () => [], ask: (repos) => { asked.push([...repos]); }, settled: async () => {}, stop: () => { stops += 1; } }; },
    });
    assert.ok(feature.ok);
    await settle();
    feature.handedOver({ from: { key: 'L', name: 'Lead' }, to: 'A', via: 'tab' });
    ms += 60_000;
    assert.deepEqual(asked, []);
    const { status, body } = await get(() => feature, `timeline?from=${encodeURIComponent('2026-01-01T00:00:00Z')}`);
    assert.equal(status, 200);
    assert.equal(body.from, '2026-12-14T12:01:00.000Z', 'no further back than eight days');
    assert.deepEqual([body.groups[0].name, body.groups[0].works[0].issue, body.groups[0].works[0].branch, body.groups[0].works[0].workedMs], ['Lead', 418, 'fix/418', 60_000]);
    assert.deepEqual(asked, [['/r']]);
    news();
    assert.deepEqual(sent, [SESSION_TIMELINE_CHANGED_EVENT]);
    assert.equal((await get(() => feature, 'timeline?from=yesterday')).status, 400);
    assert.equal((await get(() => feature, 'timeline')).status, 400);
    assert.equal(stops, 0);
    await feature.close();
    assert.equal(stops, 1, 'a closed board asks git for no more merges');
    feature.handedOver({ from: { key: 'L', name: 'Lead' }, to: 'A', via: 'tab' });
    news();
    assert.equal(sent.length, 1);
  });
});

test('FR-SBOARD-024 AC-1 AC-2 AC-6 index.ts follows the setting at the start and at each save, and asks for the board at each use', () => {
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  for (const line of [
    'onSessionBoardSettings: () => { void sessionBoardSwitch?.follow(); },',
    'enabled: () => sessionBoardSettingsOf(runtimeConfigStore.getEditableValues()).enabled,',
    'await sessionBoardSwitch.follow();',
    'workspaceService.onTabsRemoved((sessionKeys) => sessionKeys.forEach((key) => sessionGatewayLines.drop(key)));',
    'sessionDesk = feature.ok ? feature.desk : undefined;',
    'sessionBoardSwitch.stop(),',
  ]) assert.equal(index.includes(line), true, line);
  assert.equal(index.split('startSessionBoardFeature').length, 1, 'only the switch opens the board');
});
