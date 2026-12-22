// DR-SBOARD-001: data/sessions.db, a node:sqlite file of its own. workspaces.json stays the one source for restoring
// sessions; this file only points at a session by its sessionKey.
import fs from 'node:fs';
import path from 'node:path';
import { inTransaction, loadSqlite, type SqliteDatabase } from '../../utils/nodeSqlite.js';


export type SessionBoardDatabaseOpenResult = { ok: true; db: SqliteDatabase } | { ok: false; reason: string };

// @req DR-SBOARD-001 AC-3
// session_state_spans: one row per stretch of one state, ended_at NULL while it lasts. session_board_clock: the last
// time the sessions were looked at, which is where a stretch ends when the server died without a word.
const SCHEMA_V1 = `
CREATE TABLE session_state_spans (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key  TEXT NOT NULL,
  tab_name     TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('working', 'idle', 'waiting_input', 'decision_pending', 'limited', 'failed')),
  reason       TEXT,
  resets_at    TEXT,
  repo         TEXT,
  issue        INTEGER,
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  end_reason   TEXT CHECK (end_reason IN ('changed', 'gone', 'server-stop', 'unobserved')),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);
CREATE UNIQUE INDEX session_state_spans_open ON session_state_spans (session_key) WHERE ended_at IS NULL;
CREATE INDEX session_state_spans_work ON session_state_spans (repo, issue, started_at);
CREATE INDEX session_state_spans_ended ON session_state_spans (ended_at);
CREATE TABLE session_board_clock (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  last_seen_at TEXT NOT NULL
);
`;

// @req DR-SBOARD-010 AC-1 AC-2
// session_handoffs: which session gave work to which, and when; never what the message said.
const SCHEMA_V2 = `
ALTER TABLE session_state_spans ADD COLUMN branch TEXT;
ALTER TABLE session_state_spans ADD COLUMN workspace_name TEXT;
CREATE INDEX session_state_spans_branch ON session_state_spans (repo, branch) WHERE issue IS NULL AND branch IS NOT NULL;
CREATE INDEX session_state_spans_session ON session_state_spans (session_key, started_at);
CREATE TABLE session_handoffs (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  from_key  TEXT NOT NULL,
  from_name TEXT NOT NULL,
  to_key    TEXT NOT NULL,
  via       TEXT NOT NULL CHECK (via IN ('tab', 'message')),
  at        TEXT NOT NULL
);
CREATE INDEX session_handoffs_to ON session_handoffs (to_key, at);
CREATE INDEX session_handoffs_at ON session_handoffs (at);
`;

/** One step per schema version, in order; a new one goes at the end. */
const MIGRATIONS = [SCHEMA_V1, SCHEMA_V2];

// @req DR-SBOARD-001 AC-1
export const SESSION_BOARD_SCHEMA_VERSION = MIGRATIONS.length;

// @req DR-SBOARD-001 AC-1
export const sessionBoardDatabasePath = (cwd: string): string => path.join(path.resolve(cwd, 'data'), 'sessions.db');

// @req DR-SBOARD-001 AC-1 AC-2
/** Never throws: a file it cannot use is reported and left as it is, so only the board is off. */
export async function openSessionBoardDatabase(file: string): Promise<SessionBoardDatabaseOpenResult> {
  const sqlite = await loadSqlite();
  if (!sqlite) return { ok: false, reason: 'node:sqlite is not available in this Node.js' };
  let db: SqliteDatabase | undefined;
  try {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    db = new sqlite.DatabaseSync(file);
    const refusal = prepareSchema(db);
    if (refusal === undefined) return { ok: true, db };
    db.close();
    return { ok: false, reason: refusal };
  } catch (error) {
    db?.close();
    return { ok: false, reason: `sessions.db could not be opened: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function prepareSchema(db: SqliteDatabase): string | undefined {
  db.exec('PRAGMA busy_timeout = 2000');
  const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  if (version > SESSION_BOARD_SCHEMA_VERSION) return `sessions.db schema ${version} is newer than this server (${SESSION_BOARD_SCHEMA_VERSION})`;
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  if (version < SESSION_BOARD_SCHEMA_VERSION) {
    inTransaction(db, () => {
      for (const step of MIGRATIONS.slice(version)) db.exec(step);
      db.exec(`PRAGMA user_version = ${SESSION_BOARD_SCHEMA_VERSION}`);
    });
  }
  return undefined;
}
