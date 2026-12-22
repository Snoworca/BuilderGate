// CON-MEM-001: the memory items, the role registry and its history live in one node:sqlite file.
import fs from 'node:fs';
import path from 'node:path';
import { inTransaction, loadSqlite, type SqliteDatabase } from '../../utils/nodeSqlite.js';

// @req CON-MEM-001 AC-6
// @req FR-MEM-019 AC-1
// @req DR-MEM-002 AC-7 AC-8
// @req DR-MEM-003 AC-1
export const MEMORY_SCHEMA_VERSION = 4;

export const MEMORY_STORE_UNAVAILABLE = 'MEMORY_STORE_UNAVAILABLE';

export type MemoryDatabaseOpenResult =
  | { ok: true; db: SqliteDatabase }
  | { ok: false; code: typeof MEMORY_STORE_UNAVAILABLE; reason: string };

// @req DR-MEM-001 AC-1 AC-2: a global row stores workspace_id '' so the unique index covers it.
// @req FR-MEM-001 AC-4
// @req DR-MEM-002 AC-2 AC-3
const SCHEMA_V1 = `
CREATE TABLE memory_items (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  scope                  TEXT NOT NULL CHECK (scope IN ('global', 'workspace')),
  workspace_id           TEXT NOT NULL,
  content                TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  content_units          INTEGER NOT NULL,
  content_hash           TEXT NOT NULL,
  author_session_key     TEXT NOT NULL,
  author_alias           TEXT NOT NULL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  updated_by_session_key TEXT NOT NULL,
  CHECK ((scope = 'global' AND workspace_id = '') OR (scope = 'workspace' AND workspace_id <> ''))
);
CREATE UNIQUE INDEX memory_items_dedup ON memory_items (scope, workspace_id, content_hash);
CREATE INDEX memory_items_scope ON memory_items (scope, workspace_id, updated_at);
CREATE TABLE role_registry (
  session_key               TEXT PRIMARY KEY,
  role                      TEXT NOT NULL CHECK (role IN ('lead', 'coordinator')),
  registered_by_session_key TEXT NOT NULL,
  registered_at             TEXT NOT NULL,
  -- FR-MEM-007 AC-1: the tab names at registration, shown while a closed tab waits for the sweep.
  alias                     TEXT NOT NULL DEFAULT '',
  registered_by_alias       TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX role_registry_one_lead ON role_registry (role) WHERE role = 'lead';
CREATE TABLE role_registry_history (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key       TEXT NOT NULL,
  role              TEXT NOT NULL,
  event             TEXT NOT NULL CHECK (event IN ('registered', 'converted', 'replaced', 'unregistered', 'swept',
                      'replace-requested', 'replace-approved', 'replace-rejected', 'replace-expired', 'replace-stale')),
  actor_kind        TEXT NOT NULL CHECK (actor_kind IN ('session', 'user', 'system')),
  actor_session_key TEXT,
  approval_id       TEXT,
  at                TEXT NOT NULL
);
CREATE INDEX role_registry_history_approval ON role_registry_history (approval_id);
`;

// @req FR-MEM-019 AC-1: the search terms of FR-MEM-017 (space separated, in order) and the analyzer that made them.
const SCHEMA_V2 = `
ALTER TABLE memory_items ADD COLUMN search_terms TEXT;
ALTER TABLE memory_items ADD COLUMN search_analyzer TEXT;
`;

// @req DR-MEM-002 AC-7: who registered a role: a session (MCP) or the browser user, who has no sessionKey.
// @req DR-MEM-002 AC-8 AC-10: the move and start-up events; the replace-* rows of older servers stay readable.
// SQLite cannot change a column or a CHECK in place, so both role tables are rebuilt with their rows.
const SCHEMA_V3 = `
CREATE TABLE role_registry_v3 (
  session_key               TEXT PRIMARY KEY,
  role                      TEXT NOT NULL CHECK (role IN ('lead', 'coordinator')),
  registered_by_kind        TEXT NOT NULL CHECK (registered_by_kind IN ('session', 'user')),
  registered_by_session_key TEXT,
  registered_at             TEXT NOT NULL,
  alias                     TEXT NOT NULL DEFAULT '',
  registered_by_alias       TEXT NOT NULL DEFAULT ''
);
INSERT INTO role_registry_v3 (session_key, role, registered_by_kind, registered_by_session_key, registered_at, alias, registered_by_alias)
  SELECT session_key, role, 'session', registered_by_session_key, registered_at, alias, registered_by_alias FROM role_registry;
DROP TABLE role_registry;
ALTER TABLE role_registry_v3 RENAME TO role_registry;
CREATE UNIQUE INDEX role_registry_one_lead ON role_registry (role) WHERE role = 'lead';
CREATE TABLE role_registry_history_v3 (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key       TEXT NOT NULL,
  role              TEXT NOT NULL,
  event             TEXT NOT NULL CHECK (event IN ('registered', 'converted', 'replaced', 'unregistered', 'swept', 'demoted', 'deduplicated',
                      'replace-requested', 'replace-approved', 'replace-rejected', 'replace-expired', 'replace-stale')),
  actor_kind        TEXT NOT NULL CHECK (actor_kind IN ('session', 'user', 'system')),
  actor_session_key TEXT,
  approval_id       TEXT,
  at                TEXT NOT NULL
);
INSERT INTO role_registry_history_v3 (id, session_key, role, event, actor_kind, actor_session_key, approval_id, at)
  SELECT id, session_key, role, event, actor_kind, actor_session_key, approval_id, at FROM role_registry_history;
DROP TABLE role_registry_history;
ALTER TABLE role_registry_history_v3 RENAME TO role_registry_history;
`;

// @req DR-MEM-003 AC-1 AC-2
// Whether a session or the browser user wrote and last changed an item. The session key columns are NOT NULL
// and SQLite cannot change that in place, so a user leaves '' in them.
const SCHEMA_V4 = `
ALTER TABLE memory_items ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'session' CHECK (author_kind IN ('session', 'user'));
ALTER TABLE memory_items ADD COLUMN updated_by_kind TEXT NOT NULL DEFAULT 'session' CHECK (updated_by_kind IN ('session', 'user'));
`;

const SCHEMA_TABLES = ['memory_items', 'role_registry', 'role_registry_history'];

const unavailable = (reason: string): MemoryDatabaseOpenResult => ({ ok: false, code: MEMORY_STORE_UNAVAILABLE, reason });

/**
 * ':memory:' opens a private in-memory database (tests). Never throws: a file it cannot use (corrupt,
 * unwritable, written by a newer server, half-made) leaves only the memory and role tools off
 * (CON-MEM-001 AC-6), and the rest of the server starts.
 */
export async function openMemoryDatabase(file: string): Promise<MemoryDatabaseOpenResult> {
  const sqlite = await loadSqlite();
  if (!sqlite) return unavailable('node:sqlite is not available in this Node.js');
  let db: SqliteDatabase | undefined;
  try {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    db = new sqlite.DatabaseSync(file);
    const refusal = prepareSchema(db);
    if (refusal) {
      db.close();
      return unavailable(refusal);
    }
    return { ok: true, db };
  } catch (error) {
    // The file system or SQLite refused the file (EACCES, "file is not a database", ...).
    db?.close();
    return unavailable(`memory.db could not be opened: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Brings the file to MEMORY_SCHEMA_VERSION; answers why it must not be touched, or undefined. */
function prepareSchema(db: SqliteDatabase): string | undefined {
  // @req CON-MEM-001 AC-3
  db.exec('PRAGMA busy_timeout = 2000');
  const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  if (version > MEMORY_SCHEMA_VERSION) return `memory.db schema ${version} is newer than this server (${MEMORY_SCHEMA_VERSION})`;
  if (version === 0) {
    const present = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${SCHEMA_TABLES.map(() => '?').join(', ')})`)
      .all(...SCHEMA_TABLES) as Array<{ name: string }>;
    if (present.length > 0) return `memory.db has tables (${present.map((row) => row.name).join(', ')}) but no schema version; left untouched`;
  }
  db.exec('PRAGMA journal_mode = WAL');
  if (version < MEMORY_SCHEMA_VERSION) {
    inTransaction(db, () => {
      if (version < 1) db.exec(SCHEMA_V1);
      if (version < 2) db.exec(SCHEMA_V2);
      if (version < 3) db.exec(SCHEMA_V3);
      db.exec(SCHEMA_V4);
      db.exec(`PRAGMA user_version = ${MEMORY_SCHEMA_VERSION}`);
    });
  }
  return undefined;
}
