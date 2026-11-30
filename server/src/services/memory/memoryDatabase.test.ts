// CON-MEM-001, DR-MEM-001, DR-MEM-002: the memory database file, its schema and its constraints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { existsSync as fileExists, writeFileSync } from 'node:fs';
import { MEMORY_SCHEMA_VERSION, openMemoryDatabase } from './memoryDatabase.js';
import { inTransaction, loadSqlite, type SqliteDatabase } from '../../utils/nodeSqlite.js';

type Row = Record<string, unknown>;

async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-memory-db-'));
  try {
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function openOrFail(file: string): Promise<SqliteDatabase> {
  const opened = await openMemoryDatabase(file);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return (opened as { ok: true; db: SqliteDatabase }).db;
}

const NOW = '2026-11-30T00:00:00.000Z';
const insertItem = (db: SqliteDatabase, scope: string, workspaceId: string | null, content: string, hash = content) => db.prepare(
  `INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias,
     created_at, updated_at, updated_by_session_key) VALUES (?, ?, ?, ?, ?, 'key-a', 'A', ?, ?, 'key-a')`,
).run(scope, workspaceId, content, content.length, hash, NOW, NOW);

test('CON-MEM-001 AC-1: data/memory.db is created with its schema on first open', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'data', 'memory.db');
    const db = await openOrFail(file);
    try {
      assert.equal(existsSync(file), true);
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map((row) => row.name);
      for (const name of ['memory_items', 'role_registry', 'role_registry_history']) assert.ok(tables.includes(name), name);
      assert.equal((db.prepare('PRAGMA user_version').get() as Row).user_version, MEMORY_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });
});

test('CON-MEM-001 AC-3: the file opens in WAL mode with busy_timeout 2000', async () => {
  await withDir(async (dir) => {
    const db = await openOrFail(path.join(dir, 'memory.db'));
    try {
      assert.equal((db.prepare('PRAGMA journal_mode').get() as Row).journal_mode, 'wal');
      assert.equal(Number((db.prepare('PRAGMA busy_timeout').get() as Row).timeout), 2000);
    } finally {
      db.close();
    }
  });
});

test('CON-MEM-001 AC-4: the schema has no fts5 virtual table', async () => {
  const db = await openOrFail(':memory:');
  try {
    const sql = (db.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL').all() as Row[]).map((row) => String(row.sql)).join('\n');
    assert.doesNotMatch(sql, /fts5|virtual table/i);
  } finally {
    db.close();
  }
});

test('CON-MEM-001 AC-2: no SQLite package is added to the dependencies', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../..');
  for (const manifest of ['package.json', 'server/package.json']) {
    const pkg = JSON.parse(readFileSync(path.join(root, manifest), 'utf8')) as { dependencies?: Row; devDependencies?: Row };
    const names = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})];
    assert.deepEqual(names.filter((name) => /sqlite/i.test(name)), [], manifest);
  }
});

test('CON-MEM-001 AC-6: a file written by a newer schema is left alone and reported unavailable', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'memory.db');
    const sqlite = await loadSqlite();
    assert.ok(sqlite);
    const future = new sqlite.DatabaseSync(file);
    future.exec(`PRAGMA user_version = ${MEMORY_SCHEMA_VERSION + 1}`);
    future.close();

    const opened = await openMemoryDatabase(file);
    assert.equal(opened.ok, false);
    assert.equal((opened as { code: string }).code, 'MEMORY_STORE_UNAVAILABLE');

    const check = new sqlite.DatabaseSync(file);
    try {
      assert.equal((check.prepare('PRAGMA user_version').get() as Row).user_version, MEMORY_SCHEMA_VERSION + 1);
      assert.equal((check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as Row).n, 0);
    } finally {
      check.close();
    }
  });
});

test('CON-MEM-001 AC-5: rows written before a restart are there after it', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'memory.db');
    const first = await openOrFail(file);
    insertItem(first, 'global', '', 'kept');
    first.prepare("INSERT INTO role_registry (session_key, role, registered_by_session_key, registered_at) VALUES ('k1', 'lead', 'k2', ?)").run(NOW);
    first.close();
    const second = await openOrFail(file);
    try {
      assert.equal((second.prepare('SELECT content FROM memory_items').get() as Row).content, 'kept');
      assert.equal((second.prepare('SELECT role FROM role_registry').get() as Row).role, 'lead');
    } finally {
      second.close();
    }
  });
});

test('DR-MEM-001 AC-2: the scope CHECK refuses a global row with a workspace and a workspace row without one', async () => {
  const db = await openOrFail(':memory:');
  try {
    // M-2: a global row stores workspace_id '' (never NULL) so the unique index sees it.
    assert.throws(() => insertItem(db, 'global', 'ws-1', 'a'), /CHECK/);
    assert.throws(() => insertItem(db, 'global', null, 'a'), /NOT NULL/);
    assert.throws(() => insertItem(db, 'workspace', '', 'b'), /CHECK/);
    assert.throws(() => insertItem(db, 'workspace', null, 'b'), /NOT NULL/);
    assert.throws(() => insertItem(db, 'team', '', 'c'), /CHECK/);
    insertItem(db, 'global', '', 'ok');
    insertItem(db, 'workspace', 'ws-1', 'ok');
  } finally {
    db.close();
  }
});

test('DR-MEM-001 AC-1: an id is never reused after its item is deleted', async () => {
  const db = await openOrFail(':memory:');
  try {
    const first = Number(insertItem(db, 'global', '', 'one').lastInsertRowid);
    db.prepare('DELETE FROM memory_items WHERE id = ?').run(first);
    const second = Number(insertItem(db, 'global', '', 'two').lastInsertRowid);
    assert.ok(second > first);
  } finally {
    db.close();
  }
});

test('FR-MEM-001 AC-4: the unique index refuses the same content hash twice in one scope only', async () => {
  const db = await openOrFail(':memory:');
  try {
    // M-2: two global rows with the same content are refused by the index itself.
    insertItem(db, 'global', '', 'same');
    assert.throws(() => insertItem(db, 'global', '', 'same'), /UNIQUE/);
    insertItem(db, 'workspace', 'ws-1', 'same');
    insertItem(db, 'workspace', 'ws-2', 'same');
    assert.throws(() => insertItem(db, 'workspace', 'ws-1', 'same'), /UNIQUE/);
  } finally {
    db.close();
  }
});

test('DR-MEM-002 AC-2/AC-3: one role per sessionKey and one lead for the whole server', async () => {
  const db = await openOrFail(':memory:');
  const add = (key: string, role: string) => db.prepare(
    'INSERT INTO role_registry (session_key, role, registered_by_session_key, registered_at) VALUES (?, ?, ?, ?)',
  ).run(key, role, 'by', NOW);
  try {
    add('a', 'lead');
    assert.throws(() => add('a', 'coordinator'), /UNIQUE|PRIMARY/);
    assert.throws(() => add('b', 'lead'), /UNIQUE/);
    add('b', 'coordinator');
    add('c', 'coordinator');
    assert.throws(() => add('d', 'director'), /CHECK/);
    assert.throws(() => db.prepare("INSERT INTO role_registry (session_key, role, registered_at) VALUES ('e', 'coordinator', ?)").run(NOW), /NOT NULL/);
  } finally {
    db.close();
  }
});

test('DR-MEM-002 AC-5: history events are limited to the listed kinds', async () => {
  const db = await openOrFail(':memory:');
  const add = (event: string, actorKind = 'session') => db.prepare(
    'INSERT INTO role_registry_history (session_key, role, event, actor_kind, actor_session_key, approval_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('a', 'lead', event, actorKind, actorKind === 'session' ? 'b' : null, null, NOW);
  try {
    for (const event of ['registered', 'converted', 'replaced', 'unregistered', 'swept', 'replace-requested',
      'replace-approved', 'replace-rejected', 'replace-expired', 'replace-stale']) add(event);
    assert.throws(() => add('deleted'), /CHECK/);
    // A browser decision has no session: actor_kind 'user' and no actor sessionKey.
    add('replace-approved', 'user');
    add('swept', 'system');
    assert.throws(() => add('swept', 'robot'), /CHECK/);
  } finally {
    db.close();
  }
});

test('CON-MEM-001 AC-6 (review H-1): a corrupt file turns the feature off instead of throwing', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'memory.db');
    writeFileSync(file, 'this is not a database, just some text that is long enough to hold a header '.repeat(20));
    const opened = await openMemoryDatabase(file);
    assert.equal(opened.ok, false);
    assert.equal((opened as { code: string }).code, 'MEMORY_STORE_UNAVAILABLE');
    assert.match((opened as { reason: string }).reason, /not a database|file/i);
  });
});

test('CON-MEM-001 AC-6 (review H-1): a data folder that cannot be created turns the feature off instead of throwing', async () => {
  await withDir(async (dir) => {
    const blocker = path.join(dir, 'data');
    writeFileSync(blocker, 'a file where the data folder should be');
    const opened = await openMemoryDatabase(path.join(blocker, 'memory.db'));
    assert.equal(opened.ok, false);
    assert.equal((opened as { code: string }).code, 'MEMORY_STORE_UNAVAILABLE');
  });
});

test('CON-MEM-001 AC-6 (review H-1): version 0 with our tables already there is left alone and reported unavailable', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'memory.db');
    const sqlite = await loadSqlite();
    const half = new sqlite!.DatabaseSync(file);
    half.exec("CREATE TABLE memory_items (id INTEGER PRIMARY KEY, content TEXT); INSERT INTO memory_items (content) VALUES ('kept');");
    half.close();
    const opened = await openMemoryDatabase(file);
    assert.equal(opened.ok, false);
    assert.equal((opened as { code: string }).code, 'MEMORY_STORE_UNAVAILABLE');
    const check = new sqlite!.DatabaseSync(file);
    try {
      assert.equal((check.prepare('SELECT content FROM memory_items').get() as Row).content, 'kept');
      assert.equal((check.prepare('PRAGMA user_version').get() as Row).user_version, 0);
    } finally {
      check.close();
    }
    // The handle was closed: the file can be removed and opened again from scratch.
    rmSync(file);
    assert.equal(fileExists(file), false);
  });
});

test('review L-5: a failing ROLLBACK does not hide the error that caused it', () => {
  const executed: string[] = [];
  const db = {
    exec(sql: string) {
      executed.push(sql);
      if (sql === 'ROLLBACK') throw new Error('cannot rollback - no transaction is active');
    },
    prepare() { throw new Error('unused'); },
    close() {},
  } as unknown as SqliteDatabase;
  assert.throws(() => inTransaction(db, () => { throw new Error('the real failure'); }), /the real failure/);
  assert.deepEqual(executed, ['BEGIN IMMEDIATE', 'ROLLBACK']);
});
