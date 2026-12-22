// DR-SBOARD-002: the second schema step of data/sessions.db.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSqlite, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openSessionBoardDatabase } from './sessionBoardDatabase.js';

const NEW_TABLES = ['board_history', 'lead_input_hourly', 'projects', 'session_key_lineage', 'session_meta', 'session_reports'];
const AT = '2026-12-01T00:00:00.000Z';

async function withFile(run: (file: string) => Promise<void> | void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-board-db-'));
  try { await run(path.join(dir, 'sessions.db')); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const versionOf = (db: SqliteDatabase) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const tablesOf = (db: SqliteDatabase) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);

/** A file as PR #464 left it: schema 1 with one stretch and the clock. */
async function writeVersion1(file: string, extraSql = '') {
  const sqlite = await loadSqlite();
  const db = new sqlite!.DatabaseSync(file);
  db.exec(`
    CREATE TABLE session_state_spans (id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL, tab_name TEXT NOT NULL, workspace_id TEXT NOT NULL,
      state TEXT NOT NULL, reason TEXT, repo TEXT, issue INTEGER, started_at TEXT NOT NULL, ended_at TEXT, end_reason TEXT);
    CREATE TABLE session_board_clock (id INTEGER PRIMARY KEY CHECK (id = 1), last_seen_at TEXT NOT NULL);
    INSERT INTO session_state_spans (session_key, tab_name, workspace_id, state, started_at) VALUES ('A', 'one', 'w1', 'working', '${AT}');
    INSERT INTO session_board_clock VALUES (1, '${AT}');
    ${extraSql}
    PRAGMA user_version = 1;`);
  db.close();
}

async function opened(file: string): Promise<SqliteDatabase> {
  const result = await openSessionBoardDatabase(file);
  assert.equal(result.ok, true, result.ok ? '' : result.reason);
  return (result as { db: SqliteDatabase }).db;
}

test('DR-SBOARD-002 AC-1 a new file and a version 1 file both end at version 2, the old rows kept', async () => {
  await withFile(async (file) => {
    const db = await opened(file);
    assert.equal(versionOf(db), 2);
    const tables = tablesOf(db);
    assert.equal(NEW_TABLES.filter((name) => tables.includes(name)).join(), NEW_TABLES.join());
    assert.equal(tables.includes('session_state_spans'), true);
    db.close();
  });
  await withFile(async (file) => {
    await writeVersion1(file);
    const db = await opened(file);
    assert.equal(versionOf(db), 2);
    assert.equal(NEW_TABLES.every((name) => tablesOf(db).includes(name)), true);
    assert.equal((db.prepare('SELECT tab_name FROM session_state_spans').get() as { tab_name: string }).tab_name, 'one');
    assert.equal((db.prepare('SELECT last_seen_at FROM session_board_clock').get() as { last_seen_at: string }).last_seen_at, AT);
    db.close();
    const again = await opened(file);
    assert.equal(versionOf(again), 2);
    again.close();
  });
});

test('DR-SBOARD-002 AC-2 a second step that fails leaves the version 1 file as it was', async () => {
  await withFile(async (file) => {
    // The last table of the step is in the way, so the others have been created when it fails.
    await writeVersion1(file, 'CREATE TABLE lead_input_hourly (x TEXT);');
    const result = await openSessionBoardDatabase(file);
    assert.equal(result.ok, false);
    const sqlite = await loadSqlite();
    const db = new sqlite!.DatabaseSync(file);
    assert.equal(versionOf(db), 1);
    assert.equal(tablesOf(db).includes('projects'), false);
    assert.equal((db.prepare('SELECT count(*) AS n FROM session_state_spans').get() as { n: number }).n, 1);
    db.close();
  });
});

test('DR-SBOARD-002 AC-2 a file newer than version 2 is refused and keeps its version', async () => {
  await withFile(async (file) => {
    const sqlite = await loadSqlite();
    const newer = new sqlite!.DatabaseSync(file);
    newer.exec('PRAGMA user_version = 3');
    newer.close();
    const result = await openSessionBoardDatabase(file);
    assert.equal(result.ok, false);
    const db = new sqlite!.DatabaseSync(file);
    assert.equal(versionOf(db), 3);
    db.close();
  });
});

test('DR-SBOARD-002 AC-5 a report keeps sender, recipient or role, body, delivery and times, and refuses values outside its lists', async () => {
  await withFile(async (file) => {
    const db = await opened(file);
    const insert = (over: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = {
        sender_session_key: 'A', sender_alias: 'worker', recipient_session_key: null, recipient_role: 'coordinator', recipient_workspace_id: 'w1',
        kind: 'progress', state: 'blocked', summary: 's', body: 'full body', body_chars: 9, delivery: 'stored', received_at: AT, ...over,
      };
      const columns = Object.keys(row);
      db.prepare(`INSERT INTO session_reports (${columns.join()}) VALUES (${columns.map(() => '?').join()})`).run(...Object.values(row));
    };
    insert();
    const row = db.prepare('SELECT * FROM session_reports').get() as Record<string, unknown>;
    assert.equal(row.id, 1);
    assert.equal(row.body, 'full body');
    assert.equal(row.read_at, null);
    assert.equal(row.handled_at, null);
    insert({ handled_note: '가'.repeat(200), handled_at: AT, read_at: AT });
    assert.throws(() => insert({ handled_note: '가'.repeat(201) }));
    assert.throws(() => insert({ kind: 'other' }));
    assert.throws(() => insert({ state: 'other' }));
    assert.throws(() => insert({ delivery: 'other' }));
    assert.throws(() => insert({ recipient_role: 'other' }));
    db.close();
  });
});

test('DR-SBOARD-002 AC-6 no session board file names workspaces.json outside a comment', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const sources = readdirSync(dir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));
  assert.equal(sources.length > 5, true);
  const naming = sources.filter((name) => readFileSync(path.join(dir, name), 'utf8').split('\n')
    .some((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && line.includes('workspaces.json')));
  assert.equal(naming.join(), '');
});
