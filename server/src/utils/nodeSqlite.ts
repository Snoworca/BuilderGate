// node:sqlite ships with Node 22.5+ (no flag from 22.13) but the installed @types/node predates it, so the
// module is loaded by name and typed here with just the surface this server uses. The one place that does so.

export interface SqliteRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export interface SqliteModule {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

export async function loadSqlite(): Promise<SqliteModule | null> {
  try {
    const name = 'node:sqlite';
    return (await import(name)) as SqliteModule;
  } catch {
    return null;
  }
}

/** One write transaction; rolled back when the body throws. */
export function inTransaction<T>(db: SqliteDatabase, body: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = body();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    // The error that stopped the body is the one to report, not a failed ROLLBACK.
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction is already gone (SQLite rolls back on some errors by itself).
    }
    throw error;
  }
}
