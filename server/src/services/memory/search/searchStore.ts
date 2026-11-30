// The worker's own view of memory.db (PERF-MEM-002: the worker opens its own connection and writes the
// re-analysis itself). It reads items and writes only search_terms and search_analyzer (FR-MEM-019 AC-8).
import { inTransaction, type SqliteDatabase } from '../../../utils/nodeSqlite.js';

export interface StoredTerms {
  id: number;
  scopeKey: string;
  updatedAt: string;
  terms: string[];
}

export interface ItemToAnalyze {
  id: number;
  content: string;
  contentHash: string;
  scopeKey: string;
  updatedAt: string;
}

export interface TermsWrite {
  id: number;
  /** The hash the terms were made from; a row whose content changed since is not written (FR-MEM-019 AC-6). */
  contentHash: string;
  terms: readonly string[];
  analyzerId: string;
}

export interface SearchStore {
  /** Items whose terms the given analyzer made. */
  storedTerms(analyzerId: string): StoredTerms[];
  /** Items the given analyzer has not analyzed (NULL included). */
  countStale(analyzerId: string): number;
  staleAfter(analyzerId: string, afterId: number, limit: number): ItemToAnalyze[];
  item(id: number): ItemToAnalyze | undefined;
  /** One transaction; answers the ids that were written. */
  writeTerms(rows: readonly TermsWrite[]): number[];
  close(): void;
}

interface ItemRow {
  id: number;
  content: string;
  content_hash: string;
  workspace_id: string;
  updated_at: string;
}

const STALE = '(search_analyzer IS NOT ? OR search_terms IS NULL)';
const toItem = (row: ItemRow): ItemToAnalyze => ({
  id: Number(row.id), content: row.content, contentHash: row.content_hash, scopeKey: row.workspace_id, updatedAt: row.updated_at,
});

export function createSqliteSearchStore(db: SqliteDatabase): SearchStore {
  const update = db.prepare('UPDATE memory_items SET search_terms = ?, search_analyzer = ? WHERE id = ? AND content_hash = ?');
  return {
    storedTerms(analyzerId) {
      const rows = db.prepare(
        'SELECT id, workspace_id, updated_at, search_terms FROM memory_items WHERE search_analyzer = ? AND search_terms IS NOT NULL',
      ).all(analyzerId) as Array<{ id: number; workspace_id: string; updated_at: string; search_terms: string }>;
      return rows.map((row) => ({
        id: Number(row.id), scopeKey: row.workspace_id, updatedAt: row.updated_at, terms: row.search_terms ? row.search_terms.split(' ') : [],
      }));
    },
    countStale(analyzerId) {
      return Number((db.prepare(`SELECT count(*) AS n FROM memory_items WHERE ${STALE}`).get(analyzerId) as { n: number }).n);
    },
    staleAfter(analyzerId, afterId, limit) {
      return (db.prepare(
        `SELECT id, content, content_hash, workspace_id, updated_at FROM memory_items WHERE ${STALE} AND id > ? ORDER BY id LIMIT ?`,
      ).all(analyzerId, afterId, limit) as ItemRow[]).map(toItem);
    },
    item(id) {
      const row = db.prepare('SELECT id, content, content_hash, workspace_id, updated_at FROM memory_items WHERE id = ?').get(id) as ItemRow | undefined;
      return row ? toItem(row) : undefined;
    },
    // @req PERF-MEM-002 AC-6
    writeTerms(rows) {
      return inTransaction(db, () => rows
        .filter((row) => Number(update.run(row.terms.join(' '), row.analyzerId, row.id, row.contentHash).changes) > 0)
        .map((row) => row.id));
    },
    close() {
      db.close();
    },
  };
}
