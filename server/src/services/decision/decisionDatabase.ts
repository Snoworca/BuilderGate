// DR-DEC-001: decisions.db, a node:sqlite file of its own (not memory.db), and the row-level reads and
// writes of decision requests, their bodies and their answers. The rules about when to write belong to FR-DEC-001.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inTransaction, loadSqlite, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import { DECISION_ITEM_TYPES, textOrNull } from './decisionRequestText.js';

// @req DR-DEC-001 AC-2 AC-3
// @req FR-DEC-025 AC-1
export const DECISION_SCHEMA_VERSION = 8;

export const DECISION_STORE_UNAVAILABLE = 'DECISION_STORE_UNAVAILABLE';

// @req DR-DEC-001 AC-6
export const DECISION_STATUSES = ['pending', 'decided', 'cancelled', 'dismissed', 'superseded'] as const;
// @req DR-DEC-001 AC-6
export const DECISION_DELIVERY_STATES = ['none', 'waiting', 'delivered', 'failed', 'recorded'] as const;
// @req DR-DEC-001 AC-9
export const DECISION_FORM_TYPES = DECISION_ITEM_TYPES;
export const DECISION_ANSWER_VIAS = ['user', 'recommended-fill', 'deferred'] as const;

export type DecisionStatus = (typeof DECISION_STATUSES)[number];
export type DecisionDeliveryState = (typeof DECISION_DELIVERY_STATES)[number];
export type DecisionFormType = (typeof DECISION_FORM_TYPES)[number];
export type DecisionAnswerVia = (typeof DECISION_ANSWER_VIAS)[number];

export type DecisionDatabaseOpenResult =
  | { ok: true; db: SqliteDatabase }
  | { ok: false; code: typeof DECISION_STORE_UNAVAILABLE; reason: string };

const sqlList = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(', ');

// @req DR-DEC-001 AC-3 AC-6 AC-9
// decision_requests keeps the uploaded body verbatim in request_json and the latest answer summary (revision,
// overall_note, decided_at); the answers of every revision are rows of decision_answers, revision 0 being the
// draft. ui_lang is the UI language the client sent with the latest draft or submit call, framing the result text
// of a request without lang (FR-DEC-005). Item and option text are read from request_json, never split into columns. request_json may be NULL
// so that a lost body can be represented and answered. decision_explanation_answers is created now so the
// explanation phase needs no migration.
export const SCHEMA_V1 = `
CREATE TABLE decision_requests (
  id                          TEXT PRIMARY KEY CHECK (id GLOB 'DR-[0-9][0-9][0-9][0-9]*'),
  title                       TEXT NOT NULL,
  status                      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (${sqlList(DECISION_STATUSES)})),
  revision                    INTEGER NOT NULL DEFAULT 0,
  form_types                  TEXT NOT NULL,
  requester_session_key       TEXT,
  requester_alias             TEXT NOT NULL DEFAULT '',
  requester_tab_id            TEXT,
  agent_kind                  TEXT,
  workspace_id                TEXT,
  workspace_name              TEXT,
  cwd                         TEXT,
  request_json                TEXT,
  doc_hash                    TEXT NOT NULL,
  url_path                    TEXT NOT NULL,
  replaces_id                 TEXT,
  overall_note                TEXT,
  ui_lang                     TEXT,
  created_at                  TEXT NOT NULL,
  decided_at                  TEXT,
  delivery_state              TEXT NOT NULL DEFAULT 'none' CHECK (delivery_state IN (${sqlList(DECISION_DELIVERY_STATES)})),
  delivery_failure_code       TEXT,
  delivery_target_session_key TEXT,
  delivery_enter              INTEGER CHECK (delivery_enter IN (0, 1)),
  delivered_at                TEXT,
  delivered_text              TEXT
);
CREATE INDEX decision_requests_status ON decision_requests (status, created_at);
CREATE INDEX decision_requests_requester ON decision_requests (requester_session_key, doc_hash);
CREATE TABLE decision_answers (
  request_id           TEXT NOT NULL,
  revision             INTEGER NOT NULL CHECK (revision >= 0),
  item_no              INTEGER NOT NULL CHECK (item_no >= 1),
  item_key             TEXT,
  form_type            TEXT NOT NULL CHECK (form_type IN (${sqlList(DECISION_FORM_TYPES)})),
  selected_option_keys TEXT NOT NULL DEFAULT '[]',
  other_text           TEXT,
  text                 TEXT,
  note                 TEXT,
  via                  TEXT NOT NULL DEFAULT 'user' CHECK (via IN (${sqlList(DECISION_ANSWER_VIAS)})),
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (request_id, revision, item_no)
);
CREATE TABLE decision_explanations (
  id                      TEXT NOT NULL,
  request_id              TEXT NOT NULL,
  item_no                 INTEGER NOT NULL CHECK (item_no >= 1),
  question                TEXT NOT NULL DEFAULT '',
  asked_at                TEXT,
  state                   TEXT NOT NULL CHECK (state IN ('asked', 'answered', 'withdrawn', 'superseded')),
  delivery_state          TEXT NOT NULL DEFAULT 'waiting' CHECK (delivery_state IN ('waiting', 'delivered', 'failed')),
  delivered_at            TEXT,
  delivered_session_key   TEXT,
  delivered_text          TEXT,
  answered_at             TEXT,
  answered_by_session_key TEXT,
  answered_by_alias       TEXT,
  read_at                 TEXT,
  PRIMARY KEY (request_id, id)
);
CREATE TABLE decision_explanation_answers (
  request_id              TEXT NOT NULL,
  question_id             TEXT NOT NULL,
  seq                     INTEGER NOT NULL CHECK (seq >= 1),
  body                    TEXT NOT NULL,
  answered_at             TEXT NOT NULL,
  answered_by_session_key TEXT,
  answered_by_alias       TEXT,
  PRIMARY KEY (request_id, question_id, seq)
);
`;

// @req DR-DEC-001 AC-2 AC-3
// @req FR-DEC-013 AC-3 AC-4
// Version 2 adds to each request the request that superseded it (superseded_by) and, for a correction, the last revision
// whose result had been typed into the agent terminal before it (delivered_revision); both stay NULL until that happens.
const SCHEMA_V2_STEP = `
ALTER TABLE decision_requests ADD COLUMN superseded_by TEXT;
ALTER TABLE decision_requests ADD COLUMN delivered_revision INTEGER;
`;

// @req DR-DEC-001 AC-12
// Version 3 adds the staged result of a request (decision_imports: one row per request, a result that came back as a
// file and was checked but not decided) and, on each request, the name the deciding result carried (decided_by_name)
// with whether the user changed it before or after deciding (decided_by_changed); both stay NULL for a manual decision.
const SCHEMA_V3_STEP = `
CREATE TABLE decision_imports (
  request_id TEXT PRIMARY KEY,
  result_json TEXT NOT NULL,
  decided_by TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  staged_by TEXT NOT NULL,
  staged_by_alias TEXT,
  staged_at TEXT NOT NULL,
  filled_at TEXT
);
ALTER TABLE decision_requests ADD COLUMN decided_by_name TEXT;
ALTER TABLE decision_requests ADD COLUMN decided_by_changed INTEGER;
`;

// Version 4 adds, next to decided_by_name, the alias of the agent session that handed the deciding result in through MCP
// (decided_by_agent); it stays NULL for a manual decision and for a result the user of this BuilderGate imported.
const SCHEMA_V4_STEP = `
ALTER TABLE decision_requests ADD COLUMN decided_by_agent TEXT;
`;

// @req FR-DEC-025 AC-1
// Version 5 adds the applied mark of a decided request: when and by which session the agent said it applied the decision,
// its optional one-line note and the answer revision it applied. All four stay NULL until then; there is no new status.
const SCHEMA_V5_STEP = `
ALTER TABLE decision_requests ADD COLUMN applied_at TEXT;
ALTER TABLE decision_requests ADD COLUMN applied_note TEXT;
ALTER TABLE decision_requests ADD COLUMN applied_by_session_key TEXT;
ALTER TABLE decision_requests ADD COLUMN applied_revision INTEGER;
`;

// @req FR-DEC-026 AC-1 AC-2 AC-13 AC-15
/** The bodies a revise replaced, with its reason; the version an agent revised to and the one the user has seen. */
const SCHEMA_V6_STEP = `
CREATE TABLE decision_request_versions (
  request_id  TEXT NOT NULL,
  version     INTEGER NOT NULL CHECK (version >= 2),
  body_before TEXT NOT NULL,
  body_after  TEXT NOT NULL,
  reason      TEXT NOT NULL,
  question_id TEXT,
  answer_seq  INTEGER,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (request_id, version)
);
ALTER TABLE decision_requests ADD COLUMN request_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE decision_requests ADD COLUMN seen_request_version INTEGER NOT NULL DEFAULT 1;
`;

// @req FR-DEC-027 AC-3 AC-4
// @req DR-DEC-001 AC-16
/**
 * The searchable parts of every request, one row per locator: the search worker reads content and writes search_terms
 * and search_analyzer, the rest is rewritten by the service. workspace_id is null for a request with no workspace.
 */
const SCHEMA_V7_STEP = `
CREATE TABLE decision_search_parts (
  id              INTEGER PRIMARY KEY,
  request_id      TEXT NOT NULL,
  locator         TEXT NOT NULL,
  content         TEXT NOT NULL,
  content_hash    TEXT NOT NULL,
  workspace_id    TEXT,
  updated_at      TEXT NOT NULL,
  search_terms    TEXT,
  search_analyzer TEXT
);
CREATE INDEX decision_search_parts_by_request ON decision_search_parts (request_id, locator);
`;

// @req FR-DEC-005 AC-2
// @req FR-DEC-006 AC-8 AC-15
// @req FR-DEC-012 AC-3
/**
 * Where a decision or a question came from when not from the window ('telegram'), which its text says when it is typed;
 * why a typed question is not over (ENTER_NOT_PRESSED); and what still waits to be typed, which is asked for every two seconds.
 */
const SCHEMA_V8_STEP = `
ALTER TABLE decision_requests ADD COLUMN decided_from TEXT;
ALTER TABLE decision_explanations ADD COLUMN asked_from TEXT;
ALTER TABLE decision_explanations ADD COLUMN delivery_failure_code TEXT;
CREATE INDEX decision_requests_to_type ON decision_requests (delivery_target_session_key) WHERE delivery_state = 'waiting';
CREATE INDEX decision_explanations_to_type ON decision_explanations (delivered_session_key) WHERE state = 'asked' AND delivery_state = 'waiting';
`;

/** The one origin kept; everything else is the window. */
export const DECISION_FROM_TELEGRAM = 'telegram';
export type DecisionOrigin = typeof DECISION_FROM_TELEGRAM;

// @req FR-DEC-005 AC-2
export function wasDecidedFromTelegram(db: SqliteDatabase, id: string): boolean {
  const row = db.prepare('SELECT decided_from FROM decision_requests WHERE id = ?').get(id) as Row | undefined;
  return row?.decided_from === DECISION_FROM_TELEGRAM;
}

// @req FR-DEC-025 AC-7
/** WHERE condition of a decided request the agent has not marked applied. */
const UNAPPLIED = "status = 'decided' AND applied_at IS NULL";

// @req FR-DEC-025 AC-5
/** Set by the update that changes the answers or takes the decision back, so the request is unapplied again. */
export const DECISION_APPLIED_CLEARED = 'applied_at = NULL, applied_note = NULL, applied_by_session_key = NULL, applied_revision = NULL';

const SCHEMA_TABLES = ['decision_requests', 'decision_answers', 'decision_explanations', 'decision_explanation_answers', 'decision_imports', 'decision_request_versions', 'decision_search_parts'];

const unavailable = (reason: string): DecisionDatabaseOpenResult => ({ ok: false, code: DECISION_STORE_UNAVAILABLE, reason });

// @req DR-DEC-001 AC-1 AC-4
/** data/decisions.db under the server working directory, as an absolute path; it is the only file the feature writes. */
export function decisionDataPaths(cwd: string): { database: string } {
  return { database: path.join(path.resolve(cwd, 'data'), 'decisions.db') };
}

// @req DR-DEC-001 AC-4
/** sha256 (hex) of the body's UTF-8 bytes: the one rule for doc_hash and for duplicate detection (FR-DEC-001 AC-6). */
export function decisionBodyHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

// @req DR-DEC-001 AC-4
/** False when the body holds a lone surrogate, which could not be read back as uploaded. */
export function isWellFormedUnicode(body: string): boolean {
  return Buffer.from(body, 'utf8').toString('utf8') === body;
}

// @req DR-DEC-001 AC-1 AC-2
/**
 * ':memory:' opens a private in-memory database (tests). Never throws: a file it cannot use (corrupt,
 * unwritable, written by a newer server, half-made) is reported so that only the decision feature is off.
 */
export async function openDecisionDatabase(file: string): Promise<DecisionDatabaseOpenResult> {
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
    db?.close();
    return unavailable(`decisions.db could not be opened: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// @req DR-DEC-001 AC-1 AC-2 AC-3
/** Brings the file to DECISION_SCHEMA_VERSION; answers why it must not be touched, or undefined. */
function prepareSchema(db: SqliteDatabase): string | undefined {
  db.exec('PRAGMA busy_timeout = 2000');
  const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  if (version > DECISION_SCHEMA_VERSION) return `decisions.db schema ${version} is newer than this server (${DECISION_SCHEMA_VERSION})`;
  if (version === 0) {
    const present = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${SCHEMA_TABLES.map(() => '?').join(', ')})`)
      .all(...SCHEMA_TABLES) as Array<{ name: string }>;
    if (present.length > 0) return `decisions.db has tables (${present.map((row) => row.name).join(', ')}) but no schema version; left untouched`;
  }
  db.exec('PRAGMA journal_mode = WAL');
  if (version < DECISION_SCHEMA_VERSION) {
    inTransaction(db, () => {
      if (version < 1) db.exec(SCHEMA_V1);
      if (version < 2) db.exec(SCHEMA_V2_STEP);
      // @req DR-DEC-001 AC-12
      if (version < 3) db.exec(SCHEMA_V3_STEP);
      // @req FR-DEC-005 AC-7 AC-8
      // @req DR-DEC-001 AC-14
      if (version < 4) db.exec(SCHEMA_V4_STEP);
      // @req FR-DEC-025 AC-1
      if (version < 5) db.exec(SCHEMA_V5_STEP);
      // @req FR-DEC-026 AC-1 AC-2
      if (version < 6) db.exec(SCHEMA_V6_STEP);
      // @req DR-DEC-001 AC-16
      if (version < 7) db.exec(SCHEMA_V7_STEP);
      if (version < 8) db.exec(SCHEMA_V8_STEP);
      db.exec(`PRAGMA user_version = ${DECISION_SCHEMA_VERSION}`);
    });
  }
  return undefined;
}

// @req DR-DEC-001 AC-5
export function formatDecisionId(n: number): string {
  return `DR-${String(n).padStart(4, '0')}`;
}

/** A validated request: body is the uploaded JSON text, stored verbatim in request_json. */
export interface NewDecisionRequest {
  body: string;
  requesterSessionKey: string | null;
  requesterAlias: string;
  requesterTabId?: string | null;
  agentKind?: string | null;
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
  replacesId?: string | null;
  createdAt: string;
}

export interface DecisionRequestRecord {
  id: string;
  title: string;
  status: DecisionStatus;
  revision: number;
  formTypes: DecisionFormType[];
  requesterSessionKey: string | null;
  requesterAlias: string;
  requesterTabId: string | null;
  agentKind: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  cwd: string | null;
  docHash: string;
  urlPath: string;
  replacesId: string | null;
  overallNote: string | null;
  createdAt: string;
  decidedAt: string | null;
  deliveryState: DecisionDeliveryState;
  deliveryFailureCode: string | null;
  deliveryTargetSessionKey: string | null;
  deliveryEnter: boolean | null;
  deliveredAt: string | null;
  deliveredText: string | null;
}

export interface DecisionAnswerInput {
  /** 1-based position of the item in the request. */
  itemNo: number;
  itemKey?: string | null;
  selectedOptionKeys: string[];
  otherText?: string | null;
  text?: string | null;
  note?: string | null;
  via?: DecisionAnswerVia;
}

export interface DecisionAnswerRecord {
  requestId: string;
  revision: number;
  itemNo: number;
  itemKey: string | null;
  formType: DecisionFormType;
  selectedOptionKeys: string[];
  otherText: string | null;
  text: string | null;
  note: string | null;
  via: DecisionAnswerVia;
  updatedAt: string;
}

type Row = Record<string, unknown>;

// @req DR-DEC-001 AC-9
/** The title and the form type of every item, read from the body; the body itself is never parsed into columns. */
function summarizeBody(body: string): { title: string; formTypes: DecisionFormType[] } {
  const parsed = JSON.parse(body) as { title?: unknown; items?: Array<{ type?: unknown }> };
  const formTypes = (parsed.items ?? []).map((item, index) => {
    if (!DECISION_FORM_TYPES.includes(item.type as DecisionFormType)) throw new Error(`item ${index + 1} has no known form type`);
    return item.type as DecisionFormType;
  });
  return { title: String(parsed.title ?? ''), formTypes };
}

// @req DR-DEC-001 AC-4 AC-5 AC-6 AC-9
/**
 * Gives the request the next DR-<n> and inserts its row with the body and its hash in one statement, inside a
 * write transaction, so the number is taken under the write lock and no row ever exists without its body.
 * A body that is not well-formed Unicode is refused, since it could not be read back as uploaded.
 */
export function insertDecisionRequest(db: SqliteDatabase, request: NewDecisionRequest): DecisionRequestRecord {
  if (!isWellFormedUnicode(request.body)) throw new Error('the request body is not well-formed Unicode');
  const { title, formTypes } = summarizeBody(request.body);
  const id = inTransaction(db, () => {
    const last = db.prepare("SELECT COALESCE(MAX(CAST(substr(id, 4) AS INTEGER)), 0) AS n FROM decision_requests").get() as { n: number };
    const next = formatDecisionId(Number(last.n) + 1);
    db.prepare(`INSERT INTO decision_requests (id, title, form_types, requester_session_key, requester_alias, requester_tab_id,
        agent_kind, workspace_id, workspace_name, cwd, request_json, doc_hash, url_path, replaces_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      next, title, JSON.stringify(formTypes), request.requesterSessionKey, request.requesterAlias, request.requesterTabId ?? null,
      request.agentKind ?? null, request.workspaceId ?? null, request.workspaceName ?? null, request.cwd ?? null,
      request.body, decisionBodyHash(request.body), `/?decision=${next}`, request.replacesId ?? null, request.createdAt,
    );
    return next;
  });
  return getDecisionRequest(db, id) as DecisionRequestRecord;
}

// @req FR-DEC-026 AC-2 AC-13
/** The version of a request's body and the version the user has seen; undefined when there is no such request. */
export function getDecisionVersionState(db: SqliteDatabase, id: string): { requestVersion: number; seenRequestVersion: number } | undefined {
  const row = db.prepare('SELECT request_version, seen_request_version FROM decision_requests WHERE id = ?').get(id) as Row | undefined;
  return row ? { requestVersion: Number(row.request_version), seenRequestVersion: Number(row.seen_request_version) } : undefined;
}

// @req FR-DEC-026 AC-11 AC-15
/** One stored revise of a request body. */
export interface DecisionVersionRow {
  version: number;
  bodyBefore: string;
  reason: string;
  questionId: string | null;
  answerSeq: number | null;
  createdAt: string;
}

// @req FR-DEC-026 AC-11 AC-15
/** The stored revises of a request, oldest first. */
export function listDecisionVersions(db: SqliteDatabase, id: string): DecisionVersionRow[] {
  return (db.prepare(`SELECT version, body_before, reason, question_id, answer_seq, created_at FROM decision_request_versions
    WHERE request_id = ? ORDER BY version`).all(id) as Row[]).map((row) => ({
    version: Number(row.version),
    bodyBefore: String(row.body_before),
    reason: String(row.reason),
    questionId: textOrNull(row.question_id),
    answerSeq: row.answer_seq === null || row.answer_seq === undefined ? null : Number(row.answer_seq),
    createdAt: String(row.created_at),
  }));
}

// @req FR-DEC-026 AC-1
/** What a revise writes: the new body, the version it was made from and why. */
export interface DecisionBodyRevision {
  body: string;
  fromVersion: number;
  reason: string;
  questionId: string | null;
  answerSeq: number | null;
  createdAt: string;
}

// @req FR-DEC-026 AC-1 AC-3
// @req DR-DEC-001 AC-4
/**
 * Rewrites the body, its title, form types and hash and raises request_version in one transaction with the version row,
 * only while the request is pending at fromVersion with its body stored and nothing staged waits; false when that no longer holds.
 */
export function reviseDecisionBody(db: SqliteDatabase, id: string, revision: DecisionBodyRevision): boolean {
  if (!isWellFormedUnicode(revision.body)) throw new Error('the request body is not well-formed Unicode');
  const { title, formTypes } = summarizeBody(revision.body);
  return inTransaction(db, () => {
    const before = getDecisionRequestJson(db, id);
    if (typeof before !== 'string') return false;
    const changed = db.prepare(`UPDATE decision_requests SET request_json = ?, title = ?, form_types = ?, doc_hash = ?, request_version = request_version + 1
      WHERE id = ? AND status = 'pending' AND request_version = ?
        AND NOT EXISTS (SELECT 1 FROM decision_imports WHERE decision_imports.request_id = decision_requests.id)`)
      .run(revision.body, title, JSON.stringify(formTypes), decisionBodyHash(revision.body), id, revision.fromVersion).changes;
    if (Number(changed) !== 1) return false;
    db.prepare(`INSERT INTO decision_request_versions (request_id, version, body_before, body_after, reason, question_id, answer_seq, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, revision.fromVersion + 1, before, revision.body, revision.reason, revision.questionId, revision.answerSeq, revision.createdAt);
    return true;
  });
}

// @req FR-DEC-026 AC-13
/** Raises the version the user has seen to at most the current one; never lowers it. True when it changed. */
export function markDecisionVersionSeen(db: SqliteDatabase, id: string, version: number): boolean {
  return Number(db.prepare(`UPDATE decision_requests SET seen_request_version = ?
    WHERE id = ? AND seen_request_version < ? AND request_version >= ?`).run(version, id, version, version).changes) > 0;
}

// @req DR-DEC-001 AC-4 AC-7
/** The stored body of a request as uploaded; null when it is lost, undefined when there is no such request. */
export function getDecisionRequestJson(db: SqliteDatabase, id: string): string | null | undefined {
  const row = db.prepare('SELECT request_json FROM decision_requests WHERE id = ?').get(id) as Row | undefined;
  return row ? textOrNull(row.request_json) : undefined;
}

/** Every column of a request row but its body; a record carries no request body, so a list row cannot either. */
const RECORD_COLUMNS = `id, title, status, revision, form_types, requester_session_key, requester_alias, requester_tab_id,
  agent_kind, workspace_id, workspace_name, cwd, doc_hash, url_path, replaces_id, overall_note, created_at, decided_at,
  delivery_state, delivery_failure_code, delivery_target_session_key, delivery_enter, delivered_at, delivered_text`;

// @req DR-DEC-001 AC-7
export function getDecisionRequest(db: SqliteDatabase, id: string): DecisionRequestRecord | undefined {
  const row = db.prepare(`SELECT ${RECORD_COLUMNS} FROM decision_requests WHERE id = ?`).get(id) as Row | undefined;
  return row ? toDecisionRequestRecord(row) : undefined;
}

// @req FR-DEC-001 AC-7
/** The requests in one status, or all of them, oldest first, without their bodies. */
export function listDecisionRequests(db: SqliteDatabase, status?: DecisionStatus): DecisionRequestRecord[] {
  const rows = status === undefined
    ? db.prepare(`SELECT ${RECORD_COLUMNS} FROM decision_requests ORDER BY created_at, id`).all()
    : db.prepare(`SELECT ${RECORD_COLUMNS} FROM decision_requests WHERE status = ? ORDER BY created_at, id`).all(status);
  return (rows as Row[]).map(toDecisionRequestRecord);
}

// @req FR-DEC-025 AC-7
/**
 * The decided requests without an applied mark, oldest first, without their bodies; with a session key, only those it
 * asked for or received.
 */
export function listUnappliedDecisionRequests(db: SqliteDatabase, sessionKey?: string): DecisionRequestRecord[] {
  const rows = sessionKey === undefined
    ? db.prepare(`SELECT ${RECORD_COLUMNS} FROM decision_requests WHERE ${UNAPPLIED} ORDER BY created_at, id`).all()
    : db.prepare(`SELECT ${RECORD_COLUMNS} FROM decision_requests
        WHERE ${UNAPPLIED} AND (requester_session_key = ? OR delivery_target_session_key = ?) ORDER BY created_at, id`).all(sessionKey, sessionKey);
  return (rows as Row[]).map(toDecisionRequestRecord);
}

/** When the agent said it applied a decided request and its note; both null while it has not. */
export interface DecisionAppliedMark {
  appliedAt: string | null;
  appliedNote: string | null;
}

export const NOT_APPLIED: DecisionAppliedMark = Object.freeze({ appliedAt: null, appliedNote: null });

const appliedMarkOf = (row: Row): DecisionAppliedMark => ({ appliedAt: textOrNull(row.applied_at), appliedNote: textOrNull(row.applied_note) });

// @req FR-DEC-025 AC-8
export function getDecisionAppliedMark(db: SqliteDatabase, id: string): DecisionAppliedMark {
  const row = db.prepare('SELECT applied_at, applied_note FROM decision_requests WHERE id = ?').get(id) as Row | undefined;
  return row ? appliedMarkOf(row) : NOT_APPLIED;
}

// @req FR-DEC-025 AC-8
/** The applied mark of every request that has one, by id; a request missing from the map is not applied. */
export function listDecisionAppliedMarks(db: SqliteDatabase): Map<string, DecisionAppliedMark> {
  const rows = db.prepare('SELECT id, applied_at, applied_note FROM decision_requests WHERE applied_at IS NOT NULL').all() as Row[];
  return new Map(rows.map((row) => [String(row.id), appliedMarkOf(row)]));
}

function toDecisionRequestRecord(row: Row): DecisionRequestRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    status: row.status as DecisionStatus,
    revision: Number(row.revision),
    formTypes: JSON.parse(String(row.form_types)) as DecisionFormType[],
    requesterSessionKey: textOrNull(row.requester_session_key),
    requesterAlias: String(row.requester_alias),
    requesterTabId: textOrNull(row.requester_tab_id),
    agentKind: textOrNull(row.agent_kind),
    workspaceId: textOrNull(row.workspace_id),
    workspaceName: textOrNull(row.workspace_name),
    cwd: textOrNull(row.cwd),
    docHash: String(row.doc_hash),
    urlPath: String(row.url_path),
    replacesId: textOrNull(row.replaces_id),
    overallNote: textOrNull(row.overall_note),
    createdAt: String(row.created_at),
    decidedAt: textOrNull(row.decided_at),
    deliveryState: row.delivery_state as DecisionDeliveryState,
    deliveryFailureCode: textOrNull(row.delivery_failure_code),
    deliveryTargetSessionKey: textOrNull(row.delivery_target_session_key),
    deliveryEnter: row.delivery_enter === null || row.delivery_enter === undefined ? null : Number(row.delivery_enter) === 1,
    deliveredAt: textOrNull(row.delivered_at),
    deliveredText: textOrNull(row.delivered_text),
  };
}

// @req DR-DEC-001 AC-7 AC-9
/**
 * Stores the given items of one revision (0 is the draft), each replacing that item's earlier row in the
 * same revision. The form type comes from the request, so an answer cannot disagree with its item; an item
 * the request does not have refuses the whole call.
 */
export function saveDecisionAnswers(
  db: SqliteDatabase,
  requestId: string,
  revision: number,
  answers: readonly DecisionAnswerInput[],
  updatedAt: string,
): void {
  inTransaction(db, () => writeDecisionAnswers(db, requestId, revision, answers, updatedAt));
}

// @req FR-DEC-001 AC-3 AC-4
/** saveDecisionAnswers inside a transaction the caller already holds. */
export function writeDecisionAnswers(
  db: SqliteDatabase,
  requestId: string,
  revision: number,
  answers: readonly DecisionAnswerInput[],
  updatedAt: string,
): void {
  const formTypes = getDecisionRequest(db, requestId)?.formTypes;
  if (!formTypes) throw new Error(`no decision request ${requestId}`);
  const upsert = db.prepare(`INSERT INTO decision_answers (request_id, revision, item_no, item_key, form_type, selected_option_keys,
      other_text, text, note, via, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (request_id, revision, item_no) DO UPDATE SET item_key = excluded.item_key, form_type = excluded.form_type,
      selected_option_keys = excluded.selected_option_keys, other_text = excluded.other_text, text = excluded.text,
      note = excluded.note, via = excluded.via, updated_at = excluded.updated_at`);
  for (const answer of answers) {
    const formType = Number.isInteger(answer.itemNo) && answer.itemNo >= 1 ? formTypes[answer.itemNo - 1] : undefined;
    if (!formType) throw new Error(`decision request ${requestId} has no item ${answer.itemNo}`);
    upsert.run(
      requestId, revision, answer.itemNo, answer.itemKey ?? null, formType, JSON.stringify(answer.selectedOptionKeys),
      answer.otherText ?? null, answer.text ?? null, answer.note ?? null, answer.via ?? 'user', updatedAt,
    );
  }
}

// @req FR-DEC-005 AC-2
/** The UI language the client sent with the latest draft or submit call, or null. */
export function getDecisionUiLang(db: SqliteDatabase, id: string): string | null {
  const row = db.prepare('SELECT ui_lang FROM decision_requests WHERE id = ?').get(id) as Row | undefined;
  return row ? textOrNull(row.ui_lang) : null;
}

// @req FR-DEC-013 AC-4
/** The request that superseded this one, or null. */
export function getDecisionSupersededBy(db: SqliteDatabase, id: string): string | null {
  const row = db.prepare('SELECT superseded_by FROM decision_requests WHERE id = ?').get(id) as Row | undefined;
  return row ? textOrNull(row.superseded_by) : null;
}

// @req FR-DEC-013 AC-3
/** The last revision typed into the agent terminal before the current revision was decided, or null when none was. */
export function getDecisionDeliveredRevision(db: SqliteDatabase, id: string): number | null {
  const row = db.prepare('SELECT delivered_revision FROM decision_requests WHERE id = ?').get(id) as Row | undefined;
  return row?.delivered_revision === null || row?.delivered_revision === undefined ? null : Number(row.delivered_revision);
}

// @req DR-DEC-001 AC-7 AC-9
export function listDecisionAnswers(db: SqliteDatabase, requestId: string, revision: number): DecisionAnswerRecord[] {
  const rows = db.prepare('SELECT * FROM decision_answers WHERE request_id = ? AND revision = ? ORDER BY item_no')
    .all(requestId, revision) as Row[];
  return rows.map((row) => ({
    requestId: String(row.request_id),
    revision: Number(row.revision),
    itemNo: Number(row.item_no),
    itemKey: textOrNull(row.item_key),
    formType: row.form_type as DecisionFormType,
    selectedOptionKeys: JSON.parse(String(row.selected_option_keys)) as string[],
    otherText: textOrNull(row.other_text),
    text: textOrNull(row.text),
    note: textOrNull(row.note),
    via: row.via as DecisionAnswerVia,
    updatedAt: String(row.updated_at),
  }));
}

/** One searchable part of a request: where it is (title, item 2, explanation answer Q1.1, ...) and its text. */
export interface DecisionSearchPartInput {
  locator: string;
  content: string;
}

export interface DecisionSearchPartRow {
  id: number;
  requestId: string;
  locator: string;
  content: string;
  workspaceId: string | null;
}

const toSearchPart = (row: Row): DecisionSearchPartRow => ({
  id: Number(row.id), requestId: String(row.request_id), locator: String(row.locator), content: String(row.content), workspaceId: textOrNull(row.workspace_id),
});

// @req FR-DEC-027 AC-3
/**
 * Brings the parts of one request to the given list in one transaction: a part whose text or workspace changed is
 * rewritten with its terms cleared, so the worker analyzes it again; a part no longer in the list is deleted.
 * Answers the ids to hand to the index.
 */
export function rewriteDecisionSearchParts(
  db: SqliteDatabase, requestId: string, workspaceId: string | null, parts: readonly DecisionSearchPartInput[], at: string,
): { changed: number[]; removed: number[] } {
  return inTransaction(db, () => {
    const existing = new Map((db.prepare('SELECT id, locator, content_hash, workspace_id FROM decision_search_parts WHERE request_id = ?')
      .all(requestId) as Row[]).map((row) => [String(row.locator), row]));
    const changed: number[] = [];
    for (const part of parts) {
      const hash = decisionBodyHash(part.content);
      const row = existing.get(part.locator);
      existing.delete(part.locator);
      if (row && row.content_hash === hash && textOrNull(row.workspace_id) === workspaceId) continue;
      if (row) {
        db.prepare(`UPDATE decision_search_parts SET content = ?, content_hash = ?, workspace_id = ?, updated_at = ?, search_terms = NULL,
          search_analyzer = NULL WHERE id = ?`).run(part.content, hash, workspaceId, at, Number(row.id));
        changed.push(Number(row.id));
        continue;
      }
      changed.push(Number(db.prepare(`INSERT INTO decision_search_parts (request_id, locator, content, content_hash, workspace_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(requestId, part.locator, part.content, hash, workspaceId, at).lastInsertRowid));
    }
    const removed = [...existing.values()].map((row) => Number(row.id));
    for (const id of removed) db.prepare('DELETE FROM decision_search_parts WHERE id = ?').run(id);
    return { changed, removed };
  });
}

// @req FR-DEC-027 AC-2
/** The scope keys of the stored parts: each workspace id, and '' for the requests with no workspace. */
export function listDecisionSearchScopeKeys(db: SqliteDatabase): string[] {
  return (db.prepare("SELECT DISTINCT COALESCE(workspace_id, '') AS scope_key FROM decision_search_parts ORDER BY scope_key").all() as Row[])
    .map((row) => String(row.scope_key));
}

// @req FR-DEC-027 AC-3
// @req DR-DEC-001 AC-16
/** The requests that have no search part yet, as those stored before the version 7 upgrade. */
export function listDecisionRequestIdsWithoutSearchParts(db: SqliteDatabase): string[] {
  return (db.prepare('SELECT id FROM decision_requests WHERE id NOT IN (SELECT request_id FROM decision_search_parts) ORDER BY id').all() as Row[])
    .map((row) => String(row.id));
}

// @req FR-MEM-019 AC-9
/** The parts the given analyzer has not analyzed (NULL terms included), counted at boot. */
export function countStaleDecisionSearchParts(db: SqliteDatabase, analyzerId: string): number {
  return Number((db.prepare('SELECT count(*) AS n FROM decision_search_parts WHERE search_analyzer IS NOT ? OR search_terms IS NULL').get(analyzerId) as Row).n);
}

export function countDecisionSearchParts(db: SqliteDatabase): number {
  return Number((db.prepare('SELECT count(*) AS n FROM decision_search_parts').get() as Row).n);
}

/** The parts with the given ids, in no particular order; ids of deleted parts are left out. */
export function getDecisionSearchParts(db: SqliteDatabase, ids: readonly number[]): DecisionSearchPartRow[] {
  const rows: DecisionSearchPartRow[] = [];
  for (let start = 0; start < ids.length; start += 500) {
    const chunk = ids.slice(start, start + 500);
    rows.push(...(db.prepare(`SELECT id, request_id, locator, content, workspace_id FROM decision_search_parts WHERE id IN (${chunk.map(() => '?').join(', ')})`)
      .all(...chunk) as Row[]).map(toSearchPart));
  }
  return rows;
}

/** Every part, or the parts of one workspace: the substring search reads them. */
export function listDecisionSearchParts(db: SqliteDatabase, workspaceId?: string): DecisionSearchPartRow[] {
  const rows = workspaceId === undefined
    ? db.prepare('SELECT id, request_id, locator, content, workspace_id FROM decision_search_parts ORDER BY id').all()
    : db.prepare('SELECT id, request_id, locator, content, workspace_id FROM decision_search_parts WHERE workspace_id = ? ORDER BY id').all(workspaceId);
  return (rows as Row[]).map(toSearchPart);
}

/** The explanation questions and the agent answers of a request, for its search parts. */
export function listDecisionExplanationTexts(db: SqliteDatabase, requestId: string): { questions: Array<{ id: string; question: string }>; answers: Array<{ questionId: string; seq: number; body: string }> } {
  const questions = (db.prepare('SELECT id, question FROM decision_explanations WHERE request_id = ? ORDER BY id').all(requestId) as Row[])
    .map((row) => ({ id: String(row.id), question: String(row.question) }));
  const answers = (db.prepare('SELECT question_id, seq, body FROM decision_explanation_answers WHERE request_id = ? ORDER BY question_id, seq').all(requestId) as Row[])
    .map((row) => ({ questionId: String(row.question_id), seq: Number(row.seq), body: String(row.body) }));
  return { questions, answers };
}

