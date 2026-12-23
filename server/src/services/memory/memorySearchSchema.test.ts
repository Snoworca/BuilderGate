// FR-MEM-019 AC-1: schema version 2 adds the search columns; a version 1 file is upgraded in place.
// Version 3 (DR-MEM-002 AC-7, #304) changed only the role tables.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEMORY_SCHEMA_VERSION, openMemoryDatabase } from './memoryDatabase.js';
import { loadSqlite, type SqliteDatabase } from '../../utils/nodeSqlite.js';

type Row = Record<string, unknown>;

async function openOrFail(file: string): Promise<SqliteDatabase> {
  const opened = await openMemoryDatabase(file);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return (opened as { ok: true; db: SqliteDatabase }).db;
}

const columnsOf = (db: SqliteDatabase) => (db.prepare('PRAGMA table_info(memory_items)').all() as Row[]).map((row) => String(row.name));

test('FR-MEM-019 AC-1: a new file has search_terms and search_analyzer', async () => {
  assert.ok(MEMORY_SCHEMA_VERSION >= 2);
  const db = await openOrFail(':memory:');
  try {
    assert.equal((db.prepare('PRAGMA user_version').get() as Row).user_version, MEMORY_SCHEMA_VERSION);
    const columns = columnsOf(db);
    assert.ok(columns.includes('search_terms'), columns.join());
    assert.ok(columns.includes('search_analyzer'), columns.join());
  } finally {
    db.close();
  }
});

test('FR-MEM-019 AC-1: a version 1 file keeps its items and moves to the current version with NULL search terms', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-memory-v1-'));
  try {
    const file = path.join(dir, 'memory.db');
    const first = await openOrFail(file);
    first.prepare(
      `INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias,
         created_at, updated_at, updated_by_session_key) VALUES ('global', '', 'kept', 4, 'h', 'k', 'A', 'x', 'x', 'k')`,
    ).run();
    // Turn the file back into what a version 1 server wrote.
    first.exec('ALTER TABLE memory_items DROP COLUMN search_terms');
    first.exec('ALTER TABLE memory_items DROP COLUMN search_analyzer');
    first.exec('ALTER TABLE memory_items DROP COLUMN author_kind');
    first.exec('ALTER TABLE memory_items DROP COLUMN updated_by_kind');
    first.exec('PRAGMA user_version = 1');
    first.close();
    const sqlite = await loadSqlite();
    const v1 = new sqlite!.DatabaseSync(file);
    assert.ok(!columnsOf(v1).includes('search_terms'));
    v1.close();

    const db = await openOrFail(file);
    try {
      assert.equal((db.prepare('PRAGMA user_version').get() as Row).user_version, MEMORY_SCHEMA_VERSION);
      const rows = db.prepare('SELECT content, search_terms, search_analyzer FROM memory_items').all() as Row[];
      assert.deepEqual(rows.map((row) => ({ ...row })), [{ content: 'kept', search_terms: null, search_analyzer: null }]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
