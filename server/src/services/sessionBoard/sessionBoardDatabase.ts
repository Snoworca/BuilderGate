// DR-SBOARD-001: data/sessions.db, a node:sqlite file of its own. workspaces.json stays the one source for restoring
// sessions; this file only points at a session by its sessionKey.
import fs from 'node:fs';
import path from 'node:path';
import { inTransaction, loadSqlite, type SqliteDatabase } from '../../utils/nodeSqlite.js';

// @req DR-SBOARD-001 AC-1
// @req DR-SBOARD-002 AC-1
// @req DR-SBOARD-003 AC-1
// @req DR-SBOARD-010 AC-1
export const SESSION_BOARD_SCHEMA_VERSION = 4;

export type SessionBoardDatabaseOpenResult = { ok: true; db: SqliteDatabase } | { ok: false; reason: string };

// @req DR-SBOARD-001 AC-3
// session_state_spans: one row per stretch of one state, ended_at NULL while it lasts. session_board_clock: the last
// time the sessions were looked at, which is where a stretch ends when the server died without a word.
export const SCHEMA_V1 = `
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

const SOURCES = "('user', 'supervisor', 'self', 'system')";
const PROGRESS_STATES = "('in_progress', 'blocked', 'review', 'done')";

// @req DR-SBOARD-002 AC-3 AC-4 AC-5
// What each session is for, what it reported and what was typed into role holders. Lengths of the session fields are
// checked where they are written (sessionMetaStore), which also names the field that is wrong.
export const SCHEMA_V2 = `
CREATE TABLE projects (
  id                 INTEGER PRIMARY KEY,
  name               TEXT NOT NULL,
  name_key           TEXT NOT NULL UNIQUE,
  root_path          TEXT,
  git_common_dir_key TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE TABLE session_meta (
  session_key            TEXT PRIMARY KEY,
  tab_id                 TEXT NOT NULL,
  workspace_id           TEXT,
  project_id             INTEGER REFERENCES projects (id),
  project_source         TEXT CHECK (project_source IN ${SOURCES}),
  duty_label             TEXT,
  duty_source            TEXT CHECK (duty_source IN ${SOURCES}),
  goal                   TEXT,
  goal_source            TEXT CHECK (goal_source IN ${SOURCES}),
  progress_state         TEXT CHECK (progress_state IN ${PROGRESS_STATES}),
  progress_summary       TEXT,
  progress_reported_at   TEXT,
  progress_source        TEXT CHECK (progress_source IN ${SOURCES}),
  agent_note             TEXT,
  agent_note_source      TEXT CHECK (agent_note_source IN ${SOURCES}),
  user_memo              TEXT,
  user_memo_source       TEXT CHECK (user_memo_source IN ${SOURCES}),
  supervisor_session_key TEXT,
  last_cwd               TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  closed_at              TEXT
);
CREATE INDEX session_meta_tab ON session_meta (tab_id);
CREATE INDEX session_meta_closed ON session_meta (closed_at);
CREATE TABLE board_history (
  id                INTEGER PRIMARY KEY,
  session_key       TEXT NOT NULL,
  field             TEXT NOT NULL CHECK (field IN ('project', 'duty', 'goal', 'progress', 'agent_note', 'user_memo', 'supervisor')),
  old_value         TEXT,
  new_value         TEXT,
  source            TEXT NOT NULL CHECK (source IN ${SOURCES}),
  actor_session_key TEXT,
  at                TEXT NOT NULL
);
CREATE INDEX board_history_session ON board_history (session_key);
CREATE TABLE session_key_lineage (
  old_session_key TEXT NOT NULL,
  new_session_key TEXT NOT NULL,
  old_tab_id      TEXT NOT NULL,
  new_tab_id      TEXT NOT NULL,
  reason          TEXT NOT NULL CHECK (reason IN ('restore', 'rekey')),
  at              TEXT NOT NULL,
  PRIMARY KEY (old_session_key, new_session_key)
);
CREATE TABLE session_reports (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_session_key     TEXT NOT NULL,
  sender_alias           TEXT NOT NULL,
  recipient_session_key  TEXT,
  recipient_role         TEXT CHECK (recipient_role IN ('lead', 'coordinator')),
  recipient_workspace_id TEXT,
  kind                   TEXT NOT NULL CHECK (kind IN ('message', 'progress')),
  state                  TEXT CHECK (state IN ${PROGRESS_STATES}),
  summary                TEXT NOT NULL,
  body                   TEXT NOT NULL,
  body_chars             INTEGER NOT NULL,
  delivery               TEXT NOT NULL CHECK (delivery IN ('raw', 'notice', 'held', 'batched', 'stored')),
  received_at            TEXT NOT NULL,
  read_at                TEXT,
  handled_at             TEXT,
  handled_note           TEXT CHECK (length(handled_note) <= 200)
);
CREATE INDEX session_reports_recipient ON session_reports (recipient_session_key, handled_at);
CREATE INDEX session_reports_received ON session_reports (received_at);
CREATE TABLE lead_input_hourly (
  hour_start            TEXT NOT NULL,
  recipient_session_key TEXT NOT NULL,
  sender_session_key    TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK (kind IN ('raw', 'notice', 'batched')),
  count                 INTEGER NOT NULL,
  typed_chars           INTEGER NOT NULL,
  source_chars          INTEGER NOT NULL,
  PRIMARY KEY (hour_start, recipient_session_key, sender_session_key, kind)
);
`;

// @req DR-SBOARD-003 AC-2 AC-3
// A merged project hands its repository keys to the one that stays, so a project may have several. The column
// projects.git_common_dir_key of schema 2 held one key at most and was never written; it stays unused.
export const SCHEMA_V3 = `
CREATE TABLE project_repositories (
  repository_key TEXT PRIMARY KEY,
  project_id     INTEGER NOT NULL REFERENCES projects (id),
  created_at     TEXT NOT NULL
);
CREATE INDEX project_repositories_project ON project_repositories (project_id);
ALTER TABLE projects ADD COLUMN name_source TEXT NOT NULL DEFAULT 'user' CHECK (name_source IN ('user', 'system'));
ALTER TABLE projects ADD COLUMN remote_url TEXT;
CREATE INDEX session_meta_project ON session_meta (project_id);
`;

// @req DR-SBOARD-010 AC-1 AC-2
// session_handoffs: which session gave work to which, and when; never what the message said.
const SCHEMA_V4 = `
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

const SCHEMA_STEPS = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4];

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
  // @req DR-SBOARD-002 AC-1 AC-2: each step writes its own number, so a failed one leaves the version before it.
  for (let step = version; step < SCHEMA_STEPS.length; step += 1) {
    inTransaction(db, () => {
      db.exec(SCHEMA_STEPS[step]);
      db.exec(`PRAGMA user_version = ${step + 1}`);
    });
  }
  return undefined;
}
