// DR-SBOARD-001, FR-SBOARD-001, FR-SBOARD-002 AC-5, FR-SBOARD-003 AC-1: the span log and what it says is waiting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSqlite, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openSessionBoardDatabase, SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SESSION_BOARD_SCHEMA_VERSION } from './sessionBoardDatabase.js';
import { classifySession, SessionStateLog, type SessionObservation } from './sessionStateLog.js';

const T0 = Date.parse('2026-12-22T00:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

const session = (over: Partial<SessionObservation> = {}): SessionObservation => ({
  sessionKey: 'A', tabId: 't-a', name: 'Alpha', workspaceId: 'w1', workspaceName: 'One',
  agent: true, running: true, awaitingInput: false, failure: null, limit: null, decisions: [], repo: '/r', issue: 418, branch: null, ...over,
});

async function memoryLog() {
  const opened = await openSessionBoardDatabase(':memory:');
  assert.ok(opened.ok);
  let seconds = 0;
  const log = new SessionStateLog(opened.db, () => new Date(T0 + seconds * 1000));
  return { db: opened.db, log, tick: (to: number) => { seconds = to; } };
}
const spans = (db: SqliteDatabase) => db.prepare('SELECT session_key, state, reason, issue, started_at, ended_at, end_reason FROM session_state_spans ORDER BY id').all()
  .map((row) => ({ ...(row as Record<string, unknown>) }));

test('FR-SBOARD-001 AC-1 the order of the signals decides the state', () => {
  const decisions = [{ id: 'DR-0002', title: 'Two', createdAt: at(5) }, { id: 'DR-0001', title: 'One', createdAt: at(1) }];
  assert.equal(classifySession(session({ awaitingInput: true, decisions })).state, 'waiting_input');
  assert.equal(classifySession(session({ decisions, failure: 'x' })).state, 'working');
  assert.deepEqual(classifySession(session({ running: false, decisions, failure: 'x' })), { state: 'decision_pending', reason: 'DR-0001 One' });
  assert.equal(classifySession(session({ limit: { text: 'L', continues: false } })).state, 'working', 'a session at work is not stopped by an old notice');
  assert.deepEqual(classifySession(session({ running: false, limit: { text: 'L', continues: false }, failure: 'x' })), { state: 'limited', reason: 'L' });
  assert.deepEqual(classifySession(session({ running: false, failure: 'build broke' })), { state: 'failed', reason: 'build broke' });
  assert.equal(classifySession(session({ running: false })).state, 'idle');
});

test('FR-SBOARD-001 AC-2 AC-4 an unchanged state keeps its span, a shell is not logged, a closed tab ends its span and stays', async () => {
  const { db, log, tick } = await memoryLog();
  log.observe([session(), session({ sessionKey: 'S', agent: false })]);
  tick(15);
  log.observe([session()]);
  tick(30);
  log.observe([session({ running: false })]);
  tick(45);
  log.observe([session({ agent: false })]);
  assert.deepEqual(spans(db), [
    { session_key: 'A', state: 'working', reason: null, issue: 418, started_at: at(0), ended_at: at(30), end_reason: 'changed' },
    { session_key: 'A', state: 'idle', reason: null, issue: 418, started_at: at(30), ended_at: at(45), end_reason: 'gone' },
  ]);
});

test('FR-SBOARD-001 AC-5 a gap longer than two minutes and a stopped server end the span at the last look', async () => {
  const { db, log, tick } = await memoryLog();
  log.observe([session()]);
  tick(15);
  log.observe([session()]);
  tick(600);
  log.observe([session()]);
  assert.deepEqual(spans(db).map((row) => [row.started_at, row.ended_at, row.end_reason]), [
    [at(0), at(15), 'unobserved'],
    [at(600), null, null],
  ]);
  tick(615);
  log.observe([session()]);
  tick(630);
  // A new process over the same file, after a crash that ended nothing.
  new SessionStateLog(db, () => new Date(T0 + 630_000));
  assert.deepEqual([spans(db)[1].ended_at, spans(db)[1].end_reason], [at(615), 'unobserved']);
});

test('FR-SBOARD-001 AC-5 a clean stop ends every open span now', async () => {
  const { db, log, tick } = await memoryLog();
  log.observe([session()]);
  tick(10);
  log.stop();
  assert.deepEqual([spans(db)[0].ended_at, spans(db)[0].end_reason], [at(10), 'server-stop']);
});

test('FR-SBOARD-002 AC-5 a number found later fills the open span, another number starts a new one', async () => {
  const { db, log, tick } = await memoryLog();
  log.observe([session({ issue: null, repo: null })]);
  tick(15);
  log.observe([session()]);
  tick(30);
  log.observe([session({ issue: null })]);
  assert.deepEqual(spans(db).map((row) => [row.issue, row.ended_at]), [[418, null]]);
  tick(45);
  log.observe([session({ issue: 425 })]);
  assert.deepEqual(spans(db).map((row) => [row.issue, row.ended_at]), [[418, at(45)], [425, null]]);
});

test('FR-SBOARD-003 AC-1 only sessions that need a hand are listed, longest wait first', async () => {
  const { log, tick } = await memoryLog();
  const failed = session({ sessionKey: 'F', name: 'Fail', running: false, failure: 'broke' });
  log.observe([failed, session()]);
  tick(60);
  const decision = session({ sessionKey: 'D', running: false, decisions: [{ id: 'DR-0009', title: 'Pick', createdAt: at(-30) }] });
  log.observe([session({ awaitingInput: true }), decision, failed, session({ sessionKey: 'I', running: false })]);
  assert.deepEqual(log.waiting().map((row) => [row.sessionKey, row.state, row.since, row.decisionIds]), [
    ['D', 'decision_pending', at(-30), ['DR-0009']],
    ['F', 'failed', at(0), []],
    ['A', 'waiting_input', at(60), []],
  ]);
  assert.equal(log.waiting()[1].reason, 'broke');
});

test('FR-SBOARD-003 AC-6 the wait goes on when only the recorded stretch is cut: a long gap, another issue number', async () => {
  const { db, log, tick } = await memoryLog();
  log.observe([session({ awaitingInput: true })]);
  tick(28_800);
  log.observe([session({ awaitingInput: true })]);
  assert.equal(log.waiting()[0].since, at(0));
  tick(28_815);
  log.observe([session({ awaitingInput: true, issue: 425 })]);
  assert.equal(log.waiting()[0].since, at(0));
  assert.equal(log.waiting()[0].issue, 425);
  assert.equal(spans(db).length, 3);
  tick(28_830);
  log.observe([session()]);
  tick(28_845);
  log.observe([session({ awaitingInput: true })]);
  assert.equal(log.waiting()[0].since, at(28_845), 'after working in between it is a new wait');
});

test('FR-SBOARD-003 AC-3 observe answers whether the waiting list changed', async () => {
  const { log, tick } = await memoryLog();
  assert.equal(log.observe([session()]), false);
  tick(15);
  assert.equal(log.observe([session({ awaitingInput: true })]), true);
  tick(30);
  assert.equal(log.observe([session({ awaitingInput: true })]), false);
  assert.equal(log.observe([session({ awaitingInput: true, name: 'Renamed' })]), true);
  assert.equal(log.observe([]), true);
});

test('DR-SBOARD-001 AC-4 spans that ended more than 90 days ago are removed, open ones stay', async () => {
  const { db, log, tick } = await memoryLog();
  log.observe([session()]);
  tick(15);
  log.observe([session({ running: false })]);
  tick(91 * 86_400);
  log.observe([session()]);
  assert.deepEqual(spans(db).map((row) => row.started_at), [at(91 * 86_400)]);
});

test('DR-SBOARD-001 AC-1 AC-2 the file is WAL with a schema version; a broken or newer file is refused and left as it was', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-session-board-'));
  try {
    const file = path.join(dir, 'data', 'sessions.db');
    const opened = await openSessionBoardDatabase(file);
    assert.ok(opened.ok);
    assert.equal((opened.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    assert.equal((opened.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SESSION_BOARD_SCHEMA_VERSION);
    opened.db.close();
    const sqlite = await loadSqlite();
    const newer = new sqlite!.DatabaseSync(file);
    newer.exec('PRAGMA user_version = 99');
    newer.close();
    assert.equal((await openSessionBoardDatabase(file)).ok, false);
    const broken = path.join(dir, 'broken.db');
    writeFileSync(broken, 'not a database, not a database, not a database');
    assert.equal((await openSessionBoardDatabase(broken)).ok, false);
    assert.equal(readFileSync(broken, 'utf8'), 'not a database, not a database, not a database');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-SBOARD-004 AC-3 AC-4 a limited session is listed with its reset, which a restart of the server does not move', async () => {
  const { db, log, tick } = await memoryLog();
  const limited = session({ running: false, limit: { text: "You've hit your 5-hour limit · resets 10am (Asia/Seoul)", continues: false } });
  log.observe([limited]);
  assert.deepEqual([log.waiting()[0].state, log.waiting()[0].limit], ['limited', { resetsAt: at(3600), continues: false }]);
  tick(15);
  log.observe([limited]);
  log.stop();
  // The next server looks after the limit was lifted, with the same notice on the screen.
  const later = new SessionStateLog(db, () => new Date(T0 + 7200_000));
  later.observe([session()]);
  later.observe([limited]);
  assert.equal(later.waiting()[0].limit?.resetsAt, at(3600));
});

test('FR-SBOARD-004 AC-3 a look at the lifted limit again does not move its reset to the next day', async () => {
  const { log, tick } = await memoryLog();
  const limited = session({ running: false, limit: { text: "You've hit your 5-hour limit · resets 10am (Asia/Seoul)", continues: false } });
  log.observe([limited]);
  const reset = () => log.waiting()[0].limit?.resetsAt;
  for (const [seconds, between] of [[4200, session({ running: false, awaitingInput: true })], [4300, session()], [4400, { ...limited, issue: 7 }]] as const) {
    tick(seconds);
    log.observe([between]);
    tick(seconds + 15);
    log.observe([{ ...limited, issue: between.issue }]);
    assert.equal(reset(), at(3600));
  }
  // Left alone over the next night, with only a redraw in between.
  tick(100_000);
  log.observe([session()]);
  tick(100_015);
  log.observe([limited]);
  assert.equal(reset(), at(3600));
});

test('FR-SBOARD-004 AC-3 the limit of the next day is a new one after the session worked, across a restart too', async () => {
  const { db, log } = await memoryLog();
  const limited = session({ running: false, limit: { text: "You've hit your 5-hour limit · resets 10am (Asia/Seoul)", continues: false } });
  log.observe([limited]);
  log.stop();
  let now = T0 + 80_000_000;
  const later = new SessionStateLog(db, () => new Date(now));
  for (; now < T0 + 80_600_000; now += 15_000) later.observe([session()]);
  later.observe([limited]);
  assert.equal(later.waiting()[0].limit?.resetsAt, at(3600 + 86_400));
});

test('DR-SBOARD-010 AC-1 AC-3 a file of BuilderGate 0.12.0 keeps its stretches and session fields, and old hand-overs are removed', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-board-v3-'));
  try {
    const file = path.join(dir, 'sessions.db');
    const sqlite = await loadSqlite();
    const first = new sqlite!.DatabaseSync(file);
    first.exec(`${SCHEMA_V1}${SCHEMA_V2}${SCHEMA_V3} PRAGMA user_version = 3`);
    first.exec(`INSERT INTO session_meta (session_key, tab_id, goal, created_at, updated_at) VALUES ('A', 't1', 'ship it', '${at(0)}', '${at(0)}')`);
    first.exec(`INSERT INTO session_state_spans (session_key, tab_name, workspace_id, state, started_at, ended_at, end_reason) VALUES ('A', 'Alpha', 'w1', 'working', '${at(0)}', '${at(5)}', 'changed')`);
    first.close();
    const next = await openSessionBoardDatabase(file);
    assert.ok(next.ok);
    const [old] = next.db.prepare('SELECT session_key, branch, workspace_name FROM session_state_spans').all();
    assert.deepEqual({ ...(old as object) }, { session_key: 'A', branch: null, workspace_name: null });
    assert.equal((next.db.prepare('SELECT goal FROM session_meta').get() as { goal: string }).goal, 'ship it');
    next.db.exec(`INSERT INTO session_handoffs (from_key, from_name, to_key, via, at) VALUES ('L', 'Lead', 'A', 'tab', '${at(-91 * 86_400)}'), ('L', 'Lead', 'A', 'message', '${at(-89 * 86_400)}')`);
    new SessionStateLog(next.db, () => new Date(T0)).observe([]);
    assert.deepEqual(next.db.prepare('SELECT via FROM session_handoffs').all().map((row) => (row as { via: string }).via), ['message']);
    next.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DR-SBOARD-010 AC-4 another branch opens another stretch, an unread one keeps it', async () => {
  const { db, log, tick } = await memoryLog();
  const branches = () => db.prepare('SELECT branch, workspace_name FROM session_state_spans ORDER BY id').all().map((row) => ({ ...(row as object) }));
  log.observe([session()]);
  tick(15);
  log.observe([session({ branch: 'fix/1' })]);
  tick(30);
  log.observe([session()]);
  assert.deepEqual(branches(), [{ branch: 'fix/1', workspace_name: 'One' }]);
  tick(45);
  log.observe([session({ branch: 'fix/2' })]);
  assert.deepEqual(branches(), [{ branch: 'fix/1', workspace_name: 'One' }, { branch: 'fix/2', workspace_name: 'One' }]);
});

test('DR-SBOARD-010 AC-4 a new stretch takes over what could not be read this time, not what is really gone', async () => {
  const { db, log, tick } = await memoryLog();
  const works = () => db.prepare('SELECT repo, issue, branch FROM session_state_spans ORDER BY id').all().map((row) => Object.values(row as object));
  const on = { repo: '/r', issue: 7, branch: 'fix/7' };
  log.observe([session(on)]);
  tick(15);
  // The repository could not be read, then the head was detached by a rebase.
  log.observe([session({ repo: null, issue: null, branch: null, running: false })]);
  tick(30);
  log.observe([session({ repo: '/r', issue: null, branch: null })]);
  assert.deepEqual(works(), [['/r', 7, 'fix/7'], ['/r', 7, 'fix/7'], ['/r', 7, 'fix/7']]);
  tick(45);
  log.observe([session({ repo: '/other', issue: null, branch: null, running: false })]);
  tick(60);
  log.observe([session({ repo: '/other', issue: 9, branch: 'main' })]);
  tick(75);
  // The tab lost its number and all else was read.
  log.observe([session({ repo: '/other', issue: null, branch: 'main', running: false })]);
  assert.deepEqual(works().slice(3), [['/other', null, null], ['/other', 9, 'main'], ['/other', null, 'main']]);
});
