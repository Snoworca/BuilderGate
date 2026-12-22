// FR-MEM-019 AC-8: with one worker serving both corpora, the search index writes only search_terms and search_analyzer of
// memory_items in memory.db, and the terms of decision search go to decision_search_parts in decisions.db. Both
// databases are real files that the worker core opens by path, as the worker does; only Kiwi is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSqlite, type SqliteDatabase } from '../../../utils/nodeSqlite.js';
import { openMemoryDatabase } from '../memoryDatabase.js';
import { openDecisionDatabase } from '../../decision/decisionDatabase.js';
import { createSearchWorkerCore } from './searchWorkerCore.js';
import { SEARCH_TABLES, createSqliteSearchStore } from './searchStore.js';
import { KIWI_ANALYZER_ID, type KoreanTokenizer } from './searchAnalyzer.js';
import type { FromSearchWorker, KiwiBytes } from './searchProtocol.js';

const KIWI: KiwiBytes = { wasm: new ArrayBuffer(1), model: {} };
const tokenizer: KoreanTokenizer = (text) => [...text.matchAll(/[가-힣]+/g)].map((m) => ({ str: m[0], tag: 'NNG', position: m.index ?? 0 }));
const AT = '2026-12-18T00:00:00.000Z';

function tableNames(db: SqliteDatabase): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
}

/** Every row of every table as text, the search columns of memory_items left out. */
function memorySnapshot(db: SqliteDatabase): string {
  return tableNames(db).map((table) => {
    const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
      .filter((name) => !(table === 'memory_items' && (name === 'search_terms' || name === 'search_analyzer')));
    const rows = db.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY rowid`).all();
    return table + ':' + JSON.stringify(rows);
  }).join('\n');
}

test('FR-MEM-019 AC-8: the shared worker writes only the search columns of memory_items in memory.db and keeps the decision terms in decision_search_parts of decisions.db', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-search-placement-'));
  const memoryFile = path.join(dir, 'memory.db');
  const decisionsFile = path.join(dir, 'decisions.db');
  const sqlite = await loadSqlite();
  assert.ok(sqlite, 'node:sqlite');
  const memoryOpened = await openMemoryDatabase(memoryFile);
  const decisionsOpened = await openDecisionDatabase(decisionsFile);
  assert.equal(memoryOpened.ok && decisionsOpened.ok, true);
  const memory = (memoryOpened as { ok: true; db: SqliteDatabase }).db;
  const decisions = (decisionsOpened as { ok: true; db: SqliteDatabase }).db;
  const workerDbs: SqliteDatabase[] = [];
  try {
    const memoryId = Number(memory.prepare(
      `INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias,
         created_at, updated_at, updated_by_session_key) VALUES ('global', '', '사과 메모', 5, 'hash:m', 'k', 'A', ?, ?, 'k')`,
    ).run(AT, AT).lastInsertRowid);
    const partId = Number(decisions.prepare(
      `INSERT INTO decision_search_parts (request_id, locator, content, content_hash, workspace_id, updated_at)
         VALUES ('DR-0001', 'title', '배포 결정', 'hash:d', NULL, ?)`,
    ).run(AT).lastInsertRowid);
    const memoryTables = tableNames(memory).join(',');
    const before = memorySnapshot(memory);

    const messages: FromSearchWorker[] = [];
    const core = createSearchWorkerCore({
      openStore: (dbPath, corpus) => {
        const db = new sqlite!.DatabaseSync(dbPath) as unknown as SqliteDatabase;
        workerDbs.push(db);
        return createSqliteSearchStore(db, SEARCH_TABLES[corpus]);
      },
      loadKiwi: async () => tokenizer,
      post: (message) => messages.push(message),
    });
    await core.receive({ type: 'init', corpus: 'memory', dbPath: memoryFile, kiwi: KIWI, kiwiUnavailableReason: null });
    await core.receive({ type: 'init', corpus: 'decision', dbPath: decisionsFile, kiwi: null, kiwiUnavailableReason: null });
    decisions.prepare("UPDATE decision_search_parts SET content = '배포 일정 결정', content_hash = 'hash:d2', search_terms = NULL, search_analyzer = NULL WHERE id = ?").run(partId);
    await core.receive({ type: 'changed', corpus: 'decision', id: partId });
    await core.receive({ type: 'changed', corpus: 'memory', id: memoryId });
    assert.equal(messages.some((m) => m.type === 'fatal'), false);

    const decisionRow = decisions.prepare('SELECT search_terms, search_analyzer FROM decision_search_parts WHERE id = ?').get(partId) as { search_terms: string; search_analyzer: string };
    assert.equal(String(decisionRow.search_terms) + '|' + String(decisionRow.search_analyzer), '배포 일정 결정|' + KIWI_ANALYZER_ID, 'the decision terms are in decisions.db');
    const memoryRows = memory.prepare('SELECT id, search_terms, search_analyzer FROM memory_items ORDER BY id').all() as Array<{ id: number; search_terms: string; search_analyzer: string }>;
    assert.equal(memoryRows.map((row) => Number(row.id) + ':' + String(row.search_terms) + ':' + String(row.search_analyzer)).join(','),
      memoryId + ':사과 메모:' + KIWI_ANALYZER_ID, 'memory_items holds only the memory terms');
    assert.equal(tableNames(memory).join(','), memoryTables, 'no table is added to memory.db');
    assert.equal(memorySnapshot(memory) === before, true, 'no other column of memory_items and no other table of memory.db changed');
  } finally {
    for (const db of workerDbs) db.close();
    memory.close();
    decisions.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
