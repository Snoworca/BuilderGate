// DR-DEC-001: decisions.db, its schema, the request bodies it holds and the .gitignore entries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSqlite, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import {
  DECISION_DELIVERY_STATES,
  DECISION_SCHEMA_VERSION,
  DECISION_STATUSES,
  DECISION_STORE_UNAVAILABLE,
  decisionDataPaths,
  formatDecisionId,
  getDecisionRequest,
  getDecisionRequestJson,
  insertDecisionRequest,
  listDecisionAnswers,
  openDecisionDatabase,
  reviseDecisionBody, rewriteDecisionSearchParts,
  saveDecisionAnswers,
  SCHEMA_V1,
  type NewDecisionRequest,
} from './decisionDatabase.js';

type Row = Record<string, unknown>;

const NOW = '2026-12-02T00:00:00.000Z';
const QUESTION = 'Which storage engine should the cache use?';
const OPTION_LABEL = 'Keep the write-ahead log';
const OPTION_DESCRIPTION = 'Readers never wait for the writer';

/** Not the canonical JSON.stringify form: key order, spacing, CRLF, a \\u escape and Korean text must all survive as uploaded. */
const requestBody = (title = '캐시 저장소') => '{"items":[{"question":"' + QUESTION + '","type":"single",'
  + '"options":[{"label":"' + OPTION_LABEL + '","key":"wal","description":"' + OPTION_DESCRIPTION + '"},{"key":"rollback","label":"Rollback journal"}]},'
  + '  {"type":"multiple","question":"Which platforms?","options":[{"key":"linux","label":"Linux"},{"key":"win","label":"Windows"}]},'
  + '{"type":"text","question":"Anything else?"}],\r\n  "title":' + JSON.stringify(title) + ', "note":"caf\\u00e9",   "lang":"ko"}\r\n';

const newRequest = (body = requestBody()): NewDecisionRequest => ({
  body,
  requesterSessionKey: 'key-a',
  requesterAlias: 'Agent A',
  requesterTabId: 'tab-1',
  agentKind: 'claude',
  workspaceId: 'ws-1',
  workspaceName: 'Workspace one',
  cwd: '/work/project',
  createdAt: NOW,
});

async function openOrFail(file: string): Promise<SqliteDatabase> {
  const opened = await openDecisionDatabase(file);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return (opened as { ok: true; db: SqliteDatabase }).db;
}

async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-decision-db-'));
  try {
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const columns = (db: SqliteDatabase, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((row) => String(row.name));

const sha256File = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The files a decisions.db may leave beside itself; anything else under data/ is a per-request file. */
const DATABASE_FILES = /^decisions\.db(-wal|-shm|-journal)?$/;

/** Every stored cell as text, blobs included, except the request body column decision_requests.request_json. */
const storedTextBesideBody = (db: SqliteDatabase): string => {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map((r) => String(r.name));
  return tables.flatMap((table) => (db.prepare(`SELECT * FROM ${table}`).all() as Row[])
    .map((r) => Object.entries(r).filter(([column]) => !(table === 'decision_requests' && column === 'request_json')).map(([, value]) => value)))
    .flat()
    .map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value)))
    .join('\n');
};

test('DR-DEC-001 AC-1 AC-4: the database lives under data/ of the server working directory and no documents folder is named', () => {
  const cwd = path.resolve('/srv/buildergate/server');
  assert.deepEqual(decisionDataPaths(cwd), { database: path.join(cwd, 'data', 'decisions.db') });
  assert.deepEqual(decisionDataPaths('.'), { database: path.resolve('data', 'decisions.db') });
});

test('DR-DEC-001 AC-1: a new decisions.db is created in WAL mode with busy_timeout 2000 and the schema', async () => {
  await withDir(async (dir) => {
    const file = decisionDataPaths(dir).database;
    const db = await openOrFail(file);
    try {
      assert.equal(existsSync(file), true);
      assert.equal((db.prepare('PRAGMA journal_mode').get() as Row).journal_mode, 'wal');
      assert.equal(Number((db.prepare('PRAGMA busy_timeout').get() as Row).timeout), 2000);
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), DECISION_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });
});

test('DR-DEC-001 AC-2 AC-10: a decisions.db written by a newer schema is left unchanged and reported, not thrown', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const newer = new sqlite.DatabaseSync(file);
    newer.exec(`CREATE TABLE future (x TEXT); PRAGMA user_version = ${DECISION_SCHEMA_VERSION + 1}`);
    newer.close();
    const before = sha256File(file);

    const opened = await openDecisionDatabase(file);

    assert.equal(opened.ok, false);
    assert.equal((opened as { code: string }).code, DECISION_STORE_UNAVAILABLE);
    assert.match((opened as { reason: string }).reason, /newer/);
    assert.equal(sha256File(file), before);
  });
});

test('DR-DEC-001 AC-2: a file that is not a database is reported unavailable instead of throwing', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    writeFileSync(file, 'this is not a sqlite file, '.repeat(200));
    const opened = await openDecisionDatabase(file);
    assert.equal(opened.ok, false);
    assert.equal((opened as { code: string }).code, DECISION_STORE_UNAVAILABLE);
    assert.equal(typeof (opened as { reason: string }).reason, 'string');
  });
});

test('DR-DEC-001 AC-3: schema version 1 creates the four decision tables', async () => {
  const db = await openOrFail(':memory:');
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map((row) => row.name);
    for (const name of ['decision_requests', 'decision_answers', 'decision_explanations', 'decision_explanation_answers']) {
      assert.ok(tables.includes(name), name);
    }
    assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8, 'a new file runs version 1, then the steps of versions 2 to 8');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-2 AC-3 AC-10 AC-12: a new decisions.db is at the current schema version 8, its requests carrying nullable superseded_by and delivered_revision', async () => {
  await withDir(async (dir) => {
    const db = await openOrFail(path.join(dir, 'decisions.db'));
    try {
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
      const info = db.prepare('PRAGMA table_info(decision_requests)').all() as Row[];
      const supersededBy = info.find((row) => row.name === 'superseded_by');
      const deliveredRevision = info.find((row) => row.name === 'delivered_revision');
      assert.equal(supersededBy?.type, 'TEXT');
      assert.equal(Number(supersededBy?.notnull), 0);
      assert.equal(deliveredRevision?.type, 'INTEGER');
      assert.equal(Number(deliveredRevision?.notnull), 0);
      const { id } = insertDecisionRequest(db, newRequest());
      const stored = db.prepare('SELECT superseded_by, delivered_revision FROM decision_requests WHERE id = ?').get(id) as Row;
      assert.equal(stored.superseded_by, null);
      assert.equal(stored.delivered_revision, null);
    } finally {
      db.close();
    }
  });
});

test('DR-DEC-001 AC-2 AC-3 AC-10 AC-12: a version 1 decisions.db is upgraded in place through the versions between to version 8, keeping its requests and answers', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const v1 = new sqlite.DatabaseSync(file);
    v1.exec(SCHEMA_V1);
    v1.exec('PRAGMA user_version = 1');
    const { id } = insertDecisionRequest(v1, newRequest());
    saveDecisionAnswers(v1, id, 1, [{ itemNo: 1, selectedOptionKeys: ['wal'] }], NOW);
    v1.prepare("UPDATE decision_requests SET status = 'decided', revision = 1 WHERE id = ?").run(id);
    const before = getDecisionRequest(v1, id);
    v1.close();

    const db = await openOrFail(file);
    try {
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
      assert.equal(columns(db, 'decision_requests').includes('superseded_by'), true);
      assert.equal(columns(db, 'decision_requests').includes('delivered_revision'), true);
      assert.deepEqual(getDecisionRequest(db, id), before, 'the request row is kept as it was');
      assert.equal(getDecisionRequestJson(db, id), requestBody(), 'the body is kept verbatim');
      assert.deepEqual(listDecisionAnswers(db, id, 1).map((answer) => answer.selectedOptionKeys), [['wal']]);
      const added = db.prepare('SELECT superseded_by, delivered_revision FROM decision_requests WHERE id = ?').get(id) as Row;
      assert.equal(added.superseded_by, null);
      assert.equal(added.delivered_revision, null);
    } finally {
      db.close();
    }
  });
});

test('DR-DEC-001 AC-10: the version 2 step is one transaction: an upgrade that fails part way leaves the version 1 file and its rows as they were', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const v1 = new sqlite.DatabaseSync(file);
    v1.exec(SCHEMA_V1);
    // The second column of the step is already there, so the step fails after its first ALTER has run.
    v1.exec('ALTER TABLE decision_requests ADD COLUMN delivered_revision INTEGER');
    v1.exec('PRAGMA user_version = 1');
    const { id } = insertDecisionRequest(v1, newRequest());
    v1.close();

    const opened = await openDecisionDatabase(file);
    assert.equal(opened.ok, false, 'the failed upgrade is reported, not thrown');
    assert.equal((opened as { code: string }).code, DECISION_STORE_UNAVAILABLE);

    const after = new sqlite.DatabaseSync(file);
    try {
      assert.equal(Number((after.prepare('PRAGMA user_version').get() as Row).user_version), 1, 'still version 1');
      assert.equal(columns(after, 'decision_requests').includes('superseded_by'), false, 'the first ALTER of the step was rolled back with the rest');
      assert.equal(Number((after.prepare('SELECT count(*) AS n FROM decision_requests WHERE id = ?').get(id) as Row).n), 1, 'its rows are kept');
    } finally {
      after.close();
    }
  });
});

test('DR-DEC-001 AC-3: decision_explanation_answers has exactly request_id, question_id, seq, body TEXT, answered_at, answered_by_session_key and answered_by_alias', async () => {
  const db = await openOrFail(':memory:');
  try {
    assert.deepEqual(columns(db, 'decision_explanation_answers').sort(), [
      'answered_at', 'answered_by_alias', 'answered_by_session_key', 'body', 'question_id', 'request_id', 'seq',
    ]);
    const body = (db.prepare('PRAGMA table_info(decision_explanation_answers)').all() as Row[]).find((row) => row.name === 'body') as Row;
    assert.equal(body.type, 'TEXT');
    assert.equal(Number(body.notnull), 1, 'an explanation answer always has a body');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-3: the request, answer and explanation tables carry the columns of design section 6.2, request_json instead of doc_path and no answer_path', async () => {
  const db = await openOrFail(':memory:');
  try {
    const expected: Record<string, string[]> = {
      decision_requests: ['id', 'title', 'status', 'revision', 'form_types', 'requester_session_key', 'requester_alias',
        'requester_tab_id', 'agent_kind', 'workspace_id', 'workspace_name', 'cwd', 'request_json', 'doc_hash', 'url_path',
        'replaces_id', 'overall_note', 'created_at', 'decided_at', 'delivery_state', 'delivery_failure_code',
        'delivery_target_session_key', 'delivery_enter', 'delivered_at', 'delivered_text'],
      decision_answers: ['request_id', 'revision', 'item_no', 'item_key', 'form_type', 'selected_option_keys', 'other_text',
        'text', 'note', 'via', 'updated_at'],
      decision_explanations: ['id', 'request_id', 'item_no', 'question', 'asked_at', 'state', 'delivery_state', 'delivered_at',
        'delivered_session_key', 'delivered_text', 'answered_at', 'answered_by_session_key', 'answered_by_alias',
        'read_at'],
    };
    for (const [table, names] of Object.entries(expected)) {
      const present = columns(db, table);
      assert.deepEqual(names.filter((name) => !present.includes(name)), [], table);
    }
    assert.equal(columns(db, 'decision_requests').includes('doc_path'), false, 'no doc_path: the body is in the row');
    assert.equal(columns(db, 'decision_explanations').includes('answer_path'), false, 'no answer_path: answers are rows');
    const requestJson = (db.prepare('PRAGMA table_info(decision_requests)').all() as Row[]).find((row) => row.name === 'request_json') as Row;
    assert.equal(requestJson.type, 'TEXT');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: a registration whose row cannot be written stores no row and no body', async () => {
  const db = await openOrFail(':memory:');
  try {
    assert.throws(() => insertDecisionRequest(db, { ...newRequest(), requesterAlias: null as unknown as string }), /constraint/);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM decision_requests').get() as Row).n, 0);
    assert.equal(insertDecisionRequest(db, newRequest()).id, 'DR-0001', 'the refused registration took no number');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: registering stores the body verbatim in request_json with its sha256 in doc_hash, and item text in no other column', async () => {
  const db = await openOrFail(':memory:');
  try {
    const body = requestBody();
    const row = insertDecisionRequest(db, newRequest(body));

    const raw = db.prepare('SELECT request_json, doc_hash FROM decision_requests WHERE id = ?').get(row.id) as Row;
    assert.equal(raw.request_json, body, 'byte for byte as uploaded: key order, spacing, CRLF and escapes kept');
    assert.equal(raw.doc_hash, sha256(body));
    assert.equal(row.docHash, sha256(body));
    assert.equal(getDecisionRequestJson(db, row.id), body);
    assert.equal('docPath' in row, false, 'no file path');
    assert.equal(Object.values(row).includes(body), false, 'the record of a row carries no request body');

    saveDecisionAnswers(db, row.id, 0, [{ itemNo: 1, selectedOptionKeys: ['wal'] }], NOW);
    const stored = storedTextBesideBody(db);
    for (const text of [QUESTION, OPTION_LABEL, OPTION_DESCRIPTION, 'Which platforms?', 'Rollback journal']) {
      assert.equal(stored.includes(text), false, text);
    }
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: the row and its body are written by one INSERT, so no moment holds a row without its body', async () => {
  const db = await openOrFail(':memory:');
  try {
    const realPrepare = db.prepare.bind(db);
    const writes: Array<{ sql: string; params: unknown[] }> = [];
    (db as { prepare: SqliteDatabase['prepare'] }).prepare = (sql: string) => {
      const statement = realPrepare(sql);
      return {
        get: statement.get.bind(statement),
        all: statement.all.bind(statement),
        run: (...params: unknown[]) => {
          if (/\bdecision_requests\b/i.test(sql)) writes.push({ sql, params });
          return statement.run(...params);
        },
      };
    };
    const body = requestBody();
    insertDecisionRequest(db, newRequest(body));
    assert.equal(writes.length, 1, writes.map((write) => write.sql).join('\n'));
    assert.match(writes[0].sql, /^\s*INSERT\s+INTO\s+decision_requests\b/i);
    assert.match(writes[0].sql, /\brequest_json\b/);
    assert.equal(writes[0].params.includes(body), true, 'the INSERT carries the body');
    assert.equal(writes[0].params.includes(sha256(body)), true, 'the INSERT carries its hash');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: a failure after the row is inserted rolls the row and its body back together', async () => {
  const db = await openOrFail(':memory:');
  try {
    const realPrepare = db.prepare.bind(db);
    (db as { prepare: SqliteDatabase['prepare'] }).prepare = (sql: string) => {
      const statement = realPrepare(sql);
      return {
        get: statement.get.bind(statement),
        all: statement.all.bind(statement),
        run: (...params: unknown[]) => {
          const result = statement.run(...params);
          if (/^\s*INSERT\s+INTO\s+decision_requests\b/i.test(sql)) throw new Error('disk full after the insert');
          return result;
        },
      };
    };
    assert.throws(() => insertDecisionRequest(db, newRequest()), /disk full/);
    assert.equal((realPrepare('SELECT COUNT(*) AS n FROM decision_requests').get() as Row).n, 0);
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: a body that is not well-formed Unicode is refused and nothing is stored', async () => {
  const db = await openOrFail(':memory:');
  try {
    const body = '{"title":"x' + String.fromCharCode(0xd800) + 'y","items":[{"type":"text"}]}';
    assert.equal(body.includes(String.fromCharCode(0xd800)), true, 'the body holds a lone surrogate');
    assert.throws(() => insertDecisionRequest(db, newRequest(body)), Error);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM decision_requests').get() as Row).n, 0);
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: the body reader answers the column, null for a lost body and undefined for an unknown id', async () => {
  const db = await openOrFail(':memory:');
  try {
    const { id } = insertDecisionRequest(db, newRequest());
    assert.equal(getDecisionRequestJson(db, id), requestBody());
    db.prepare('UPDATE decision_requests SET request_json = NULL WHERE id = ?').run(id);
    assert.equal(getDecisionRequestJson(db, id), null);
    assert.equal(getDecisionRequestJson(db, 'DR-0999'), undefined);
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: registering in a real data folder writes decisions.db only, no data/decisions/<id>/ file', async () => {
  await withDir(async (dir) => {
    const file = decisionDataPaths(dir).database;
    const db = await openOrFail(file);
    try {
      const body = requestBody();
      const { id } = insertDecisionRequest(db, newRequest(body));
      const raw = db.prepare('SELECT request_json, doc_hash FROM decision_requests WHERE id = ?').get(id) as Row;
      assert.deepEqual({ ...raw }, { request_json: body, doc_hash: sha256(body) });
      const data = readdirSync(path.dirname(file));
      assert.deepEqual(data.filter((name) => !DATABASE_FILES.test(name)), [], data.join(', '));
      assert.equal(existsSync(path.join(dir, 'data', 'decisions')), false);
    } finally {
      db.close();
    }
  });
});

test('DR-DEC-001 AC-5: ids are server-sequential DR-<n> padded to at least four digits, so the 42nd is DR-0042', async () => {
  const db = await openOrFail(':memory:');
  try {
    const ids = Array.from({ length: 42 }, (_, index) => insertDecisionRequest(db, newRequest(requestBody(`Request ${index + 1}`))).id);
    assert.equal(ids[0], 'DR-0001');
    assert.equal(ids[9], 'DR-0010');
    assert.equal(ids[41], 'DR-0042');
    assert.equal(new Set(ids).size, 42);
    assert.equal(formatDecisionId(7), 'DR-0007');
    assert.equal(formatDecisionId(12345), 'DR-12345');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-5: numbering goes on by number past DR-9999, not by the text order of the ids', async () => {
  const db = await openOrFail(':memory:');
  try {
    const { id } = insertDecisionRequest(db, newRequest());
    db.prepare("UPDATE decision_requests SET id = 'DR-9999' WHERE id = ?").run(id);
    assert.equal(insertDecisionRequest(db, newRequest(requestBody('A'))).id, 'DR-10000');
    assert.equal(insertDecisionRequest(db, newRequest(requestBody('B'))).id, 'DR-10001');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-6: a new row is pending with delivery state none, held in separate columns', async () => {
  const db = await openOrFail(':memory:');
  try {
    const row = insertDecisionRequest(db, newRequest());
    assert.equal(row.status, 'pending');
    assert.equal(row.deliveryState, 'none');
    const raw = db.prepare('SELECT status, delivery_state FROM decision_requests WHERE id = ?').get(row.id) as Row;
    assert.deepEqual({ ...raw }, { status: 'pending', delivery_state: 'none' });
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-6: status takes only pending, decided, cancelled, dismissed or superseded', async () => {
  const db = await openOrFail(':memory:');
  try {
    assert.deepEqual([...DECISION_STATUSES], ['pending', 'decided', 'cancelled', 'dismissed', 'superseded']);
    const { id } = insertDecisionRequest(db, newRequest());
    const setStatus = db.prepare('UPDATE decision_requests SET status = ? WHERE id = ?');
    for (const status of DECISION_STATUSES) {
      setStatus.run(status, id);
      assert.equal(getDecisionRequest(db, id)?.status, status);
    }
    for (const status of ['expired', 'deleted', '', 'PENDING', 'answered', 'draft', 'pending ', null]) {
      assert.throws(() => setStatus.run(status, id), /constraint/, String(status));
    }
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-6: delivery state takes only none, waiting, delivered, failed or recorded, independent of status', async () => {
  const db = await openOrFail(':memory:');
  try {
    assert.deepEqual([...DECISION_DELIVERY_STATES], ['none', 'waiting', 'delivered', 'failed', 'recorded']);
    const { id } = insertDecisionRequest(db, newRequest());
    const setDelivery = db.prepare('UPDATE decision_requests SET delivery_state = ? WHERE id = ?');
    for (const state of DECISION_DELIVERY_STATES) {
      setDelivery.run(state, id);
      const row = getDecisionRequest(db, id);
      assert.equal(row?.deliveryState, state);
      assert.equal(row?.status, 'pending');
    }
    for (const state of ['pending', 'sent', '', 'recorded ', 'answered', null]) {
      assert.throws(() => setDelivery.run(state, id), /constraint/, String(state));
    }
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-7: a registered request, its body read back from request_json, its status and its answers are the same after a restart', async () => {
  await withDir(async (dir) => {
    const paths = decisionDataPaths(dir);
    const body = requestBody();
    let before: { request: unknown; draft: unknown; submitted: unknown };
    let id: string;
    {
      const db = await openOrFail(paths.database);
      id = insertDecisionRequest(db, newRequest(body)).id;
      saveDecisionAnswers(db, id, 0, [{ itemNo: 1, selectedOptionKeys: ['rollback'], note: 'draft note' }], NOW);
      saveDecisionAnswers(db, id, 1, [
        { itemNo: 1, itemKey: 'engine', selectedOptionKeys: ['wal'], otherText: 'or both', note: 'keeps readers going' },
        { itemNo: 2, selectedOptionKeys: ['linux', 'win'], via: 'recommended-fill' },
        { itemNo: 3, selectedOptionKeys: [], text: 'Ship it this week.', via: 'deferred' },
      ], NOW);
      db.prepare("UPDATE decision_requests SET status = 'decided', revision = 1, decided_at = ? WHERE id = ?").run(NOW, id);
      before = { request: getDecisionRequest(db, id), draft: listDecisionAnswers(db, id, 0), submitted: listDecisionAnswers(db, id, 1) };
      db.close();
    }

    const db = await openOrFail(paths.database);
    try {
      const after = { request: getDecisionRequest(db, id), draft: listDecisionAnswers(db, id, 0), submitted: listDecisionAnswers(db, id, 1) };
      assert.deepEqual(after, before);
      const request = after.request as unknown as Record<string, unknown>;
      assert.deepEqual(
        [request.id, request.status, request.revision, request.requesterSessionKey, request.requesterAlias, request.requesterTabId,
          request.agentKind, request.workspaceId, request.workspaceName, request.cwd, request.createdAt, request.decidedAt,
          request.docHash, request.urlPath, request.formTypes, request.deliveryState],
        [id, 'decided', 1, 'key-a', 'Agent A', 'tab-1', 'claude', 'ws-1', 'Workspace one', '/work/project', NOW, NOW,
          sha256(body),
          `/?decision=${id}`, ['single', 'multiple', 'text'], 'none'],
      );
      assert.deepEqual(after.draft, [{
        requestId: id, revision: 0, itemNo: 1, itemKey: null, formType: 'single', selectedOptionKeys: ['rollback'],
        otherText: null, text: null, note: 'draft note', via: 'user', updatedAt: NOW,
      }]);
      assert.deepEqual(after.submitted, [
        { requestId: id, revision: 1, itemNo: 1, itemKey: 'engine', formType: 'single', selectedOptionKeys: ['wal'],
          otherText: 'or both', text: null, note: 'keeps readers going', via: 'user', updatedAt: NOW },
        { requestId: id, revision: 1, itemNo: 2, itemKey: null, formType: 'multiple', selectedOptionKeys: ['linux', 'win'],
          otherText: null, text: null, note: null, via: 'recommended-fill', updatedAt: NOW },
        { requestId: id, revision: 1, itemNo: 3, itemKey: null, formType: 'text', selectedOptionKeys: [],
          otherText: null, text: 'Ship it this week.', note: null, via: 'deferred', updatedAt: NOW },
      ]);
      const draftRows = db.prepare('SELECT item_no, note FROM decision_answers WHERE request_id = ? AND revision = 0').all(id) as Row[];
      assert.deepEqual(draftRows.map((row) => [Number(row.item_no), row.note]), [[1, 'draft note']]);
      assert.equal(getDecisionRequestJson(db, id), body, 'the body read back from the column, verbatim');
      assert.deepEqual(readdirSync(path.join(dir, 'data')).filter((name) => !DATABASE_FILES.test(name)), []);
      assert.equal(insertDecisionRequest(db, newRequest(requestBody('Next'))).id, 'DR-0002');
    } finally {
      db.close();
    }
  });
});

test('DR-DEC-001 AC-7: saving an item again in the same revision replaces that item only', async () => {
  const db = await openOrFail(':memory:');
  try {
    const { id } = insertDecisionRequest(db, newRequest());
    saveDecisionAnswers(db, id, 0, [{ itemNo: 1, selectedOptionKeys: ['wal'] }, { itemNo: 3, selectedOptionKeys: [], text: 'first' }], NOW);
    saveDecisionAnswers(db, id, 0, [{ itemNo: 3, selectedOptionKeys: [], text: 'second' }], '2026-12-02T00:01:00.000Z');
    const answers = listDecisionAnswers(db, id, 0);
    assert.deepEqual(answers.map((answer) => [answer.itemNo, answer.selectedOptionKeys, answer.text]), [
      [1, ['wal'], null],
      [3, [], 'second'],
    ]);
    assert.equal(answers[1].updatedAt, '2026-12-02T00:01:00.000Z');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-8: .gitignore lists decisions.db* beside the memory.db entries and no server/data/decisions/ folder', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const lines = readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  const lastMemory = lines.lastIndexOf('server/data/memory.db-shm');
  assert.ok(lastMemory >= 0, 'memory.db entries');
  assert.equal(lines[lastMemory + 1], 'server/data/decisions.db*');
  assert.deepEqual(lines.filter((line) => /^\/?server\/data\/decisions\/?(\*\*?)?$/.test(line)), [], 'no entry for a decisions folder, since none is created');
});

test('DR-DEC-001 AC-9: the form type of every item is stored as the form_types summary of the request', async () => {
  const db = await openOrFail(':memory:');
  try {
    const row = insertDecisionRequest(db, newRequest());
    assert.deepEqual(row.formTypes, ['single', 'multiple', 'text']);
    const raw = db.prepare('SELECT form_types FROM decision_requests WHERE id = ?').get(row.id) as Row;
    assert.deepEqual(JSON.parse(String(raw.form_types)), ['single', 'multiple', 'text']);
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-9: each answered item is stored with its form_type', async () => {
  const db = await openOrFail(':memory:');
  try {
    const { id } = insertDecisionRequest(db, newRequest());
    saveDecisionAnswers(db, id, 1, [
      { itemNo: 3, selectedOptionKeys: [], text: 'free text' },
      { itemNo: 2, selectedOptionKeys: ['linux'] },
    ], NOW);
    const raw = db.prepare('SELECT item_no, form_type FROM decision_answers WHERE request_id = ? ORDER BY item_no').all(id) as Row[];
    assert.deepEqual(raw.map((row) => [Number(row.item_no), row.form_type]), [[2, 'multiple'], [3, 'text']]);
    assert.deepEqual(listDecisionAnswers(db, id, 1).map((answer) => answer.formType), ['multiple', 'text']);
    for (const formType of ['choice', 'Single', '', null]) {
      assert.throws(() => db.prepare('UPDATE decision_answers SET form_type = ? WHERE request_id = ?').run(formType, id), /constraint/, String(formType));
    }
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-9: an answer for an item the request does not have is refused and nothing is stored', async () => {
  const db = await openOrFail(':memory:');
  try {
    const { id } = insertDecisionRequest(db, newRequest());
    for (const itemNo of [4, 0, -1, 1.5]) {
      assert.throws(() => saveDecisionAnswers(db, id, 0, [
        { itemNo: 1, selectedOptionKeys: ['wal'] },
        { itemNo, selectedOptionKeys: [] },
      ], NOW), Error, String(itemNo));
    }
    assert.deepEqual(listDecisionAnswers(db, id, 0), []);
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-11: .gitignore lists server/data/ after the existing server/data entries, and every one of them stays', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const lines = readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  const kept = [
    'server/data/workspaces.json', 'server/data/workspaces.json.bak',
    'server/data/agent-command-profiles.json', 'server/data/agent-command-profiles.json.bak',
    'server/data/mcp-control-config.json', 'server/data/mcp-control-config.json.bak',
    'server/data/mcp-peer-links.json', 'server/data/mcp-peer-links.json.bak',
    'server/data/command-presets.json', 'server/data/command-presets.json.bak',
    'server/data/recovery-options.json', 'server/data/recovery-options.json.bak',
    'server/data/terminal-shortcuts.json', 'server/data/terminal-shortcuts.json.bak',
    'server/data/memory.db', 'server/data/memory.db-wal', 'server/data/memory.db-shm',
    'server/data/decisions.db*', 'server/data/snapshots/', 'server/data/buffer-dump/', 'server/data/*.log',
    'server/data/totp.secret',
  ];
  assert.deepEqual(kept.filter((line) => !lines.includes(line)), [], 'every existing server/data entry stays');
  const directory = lines.indexOf('server/data/');
  assert.ok(directory >= 0, '.gitignore lists server/data/');
  assert.equal(lines.filter((line) => line === 'server/data/').length, 1, 'listed once');
  const lastEntry = Math.max(...lines.map((line, index) => (line.startsWith('server/data/') && line !== 'server/data/' ? index : -1)));
  assert.ok(directory > lastEntry, 'server/data/ comes after the end of the existing server/data entries');
  assert.equal(lines[directory - 1], 'server/data/totp.secret', 'right after server/data/totp.secret');
});

// DR-DEC-001 AC-12: the staged result table and the decider columns of schema version 3, and decided_by_agent of version 4 (FR-DEC-005 AC-7).
const SCHEMA_V2_IMAGE_STEP = 'ALTER TABLE decision_requests ADD COLUMN superseded_by TEXT; ALTER TABLE decision_requests ADD COLUMN delivered_revision INTEGER;';
const tableSql = (db: SqliteDatabase, table: string): string =>
  String((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as Row | undefined)?.sql);

test('DR-DEC-001 AC-12: a new decisions.db is at schema version 8 with decision_imports and the nullable decider columns', async () => {
  const db = await openOrFail(':memory:');
  try {
    assert.equal(DECISION_SCHEMA_VERSION, 8);
    assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
    assert.deepEqual(columns(db, 'decision_imports'), ['request_id', 'result_json', 'decided_by', 'decided_at', 'staged_by', 'staged_by_alias', 'staged_at', 'filled_at']);
    const info = db.prepare('PRAGMA table_info(decision_imports)').all() as Row[];
    assert.equal(Number(info.find((row) => row.name === 'request_id')?.pk), 1, 'request_id is the primary key');
    const { id } = insertDecisionRequest(db, newRequest());
    const stored = db.prepare('SELECT decided_by_name, decided_by_changed, decided_by_agent FROM decision_requests WHERE id = ?').get(id) as Row;
    assert.deepEqual({ ...stored }, { decided_by_name: null, decided_by_changed: null, decided_by_agent: null });
    db.prepare("INSERT INTO decision_imports (request_id, result_json, decided_by, decided_at, staged_by, staged_at) VALUES (?, '{}', 'Kim', ?, 'user', ?)").run(id, NOW, NOW);
    assert.throws(() => db.prepare("INSERT INTO decision_imports (request_id, result_json, decided_by, decided_at, staged_by, staged_at) VALUES (?, '{}', 'Lee', ?, 'user', ?)").run(id, NOW, NOW),
      'one staged result per request');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-12: a version 2 decisions.db is upgraded to version 8 in place, keeping its rows and leaving decision_answers as it was', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const v2 = new sqlite.DatabaseSync(file);
    v2.exec(SCHEMA_V1);
    v2.exec(SCHEMA_V2_IMAGE_STEP);
    v2.exec('PRAGMA user_version = 2');
    const { id } = insertDecisionRequest(v2, newRequest());
    saveDecisionAnswers(v2, id, 1, [{ itemNo: 1, selectedOptionKeys: ['wal'] }], NOW);
    v2.prepare("UPDATE decision_requests SET status = 'decided', revision = 1, superseded_by = 'DR-0009', delivered_revision = 1 WHERE id = ?").run(id);
    const before = getDecisionRequest(v2, id);
    const answersSql = tableSql(v2, 'decision_answers');
    v2.close();

    const db = await openOrFail(file);
    try {
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
      assert.deepEqual(getDecisionRequest(db, id), before, 'the request row is kept as it was');
      assert.equal(getDecisionRequestJson(db, id), requestBody(), 'the body is kept verbatim');
      assert.deepEqual(listDecisionAnswers(db, id, 1).map((answer) => answer.selectedOptionKeys), [['wal']]);
      const kept = db.prepare('SELECT superseded_by, delivered_revision, decided_by_name, decided_by_changed FROM decision_requests WHERE id = ?').get(id) as Row;
      assert.deepEqual({ ...kept }, { superseded_by: 'DR-0009', delivered_revision: 1, decided_by_name: null, decided_by_changed: null });
      assert.equal(tableSql(db, 'decision_answers'), answersSql, 'decision_answers and its via CHECK are untouched');
      assert.match(answersSql, /via[^,]*CHECK/i);
      assert.equal(Number((db.prepare('SELECT count(*) AS n FROM decision_imports').get() as Row).n), 0);
    } finally {
      db.close();
    }
    const again = await openOrFail(file);
    again.close();
  });
});

test('DR-DEC-001 AC-12 FR-DEC-005 AC-7: a version 3 decisions.db is upgraded to version 8 in place, keeping the decider of a decided request', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const v3 = new sqlite.DatabaseSync(file);
    v3.exec(SCHEMA_V1);
    v3.exec(SCHEMA_V2_IMAGE_STEP);
    v3.exec('CREATE TABLE decision_imports (request_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, decided_by TEXT NOT NULL, decided_at TEXT NOT NULL, staged_by TEXT NOT NULL, staged_by_alias TEXT, staged_at TEXT NOT NULL, filled_at TEXT);'
      + ' ALTER TABLE decision_requests ADD COLUMN decided_by_name TEXT; ALTER TABLE decision_requests ADD COLUMN decided_by_changed INTEGER;');
    v3.exec('PRAGMA user_version = 3');
    const { id } = insertDecisionRequest(v3, newRequest());
    v3.prepare("UPDATE decision_requests SET decided_by_name = 'Kim', decided_by_changed = 1 WHERE id = ?").run(id);
    v3.close();
    const db = await openOrFail(file);
    try {
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
      const kept = db.prepare('SELECT decided_by_name, decided_by_changed, decided_by_agent FROM decision_requests WHERE id = ?').get(id) as Row;
      assert.deepEqual({ ...kept }, { decided_by_name: 'Kim', decided_by_changed: 1, decided_by_agent: null });
    } finally {
      db.close();
    }
  });
});

test('DR-DEC-001 AC-12: a decisions.db of schema version 9 is still refused and left unchanged', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const newer = new sqlite.DatabaseSync(file);
    newer.exec('PRAGMA user_version = 9');
    newer.close();
    const hash = sha256File(file);
    const opened = await openDecisionDatabase(file);
    assert.equal(opened.ok, false);
    assert.equal((opened as { code: string }).code, DECISION_STORE_UNAVAILABLE);
    assert.equal(sha256File(file), hash);
  });
});


// FR-DEC-025: schema version 5 adds the applied mark of a decided request (DR-DEC-001 AC-14).
const APPLIED_COLUMNS = ['applied_at', 'applied_note', 'applied_by_session_key', 'applied_revision'];

test('FR-DEC-025 AC-1: a new decisions.db holds nullable applied_at, applied_note, applied_by_session_key and applied_revision on decision_requests, null for a new request', async () => {
  const db = await openOrFail(':memory:');
  try {
    const info = db.prepare('PRAGMA table_info(decision_requests)').all() as Row[];
    for (const column of APPLIED_COLUMNS) {
      const found = info.find((row) => row.name === column);
      assert.ok(found, column + ' exists');
      assert.equal(Number(found.notnull), 0, column + ' is nullable');
    }
    const { id } = insertDecisionRequest(db, newRequest());
    const stored = db.prepare(`SELECT ${APPLIED_COLUMNS.join(', ')} FROM decision_requests WHERE id = ?`).get(id) as Row;
    assert.equal(JSON.stringify({ ...stored }), JSON.stringify({ applied_at: null, applied_note: null, applied_by_session_key: null, applied_revision: null }));
    assert.equal(DECISION_STATUSES.join(','), 'pending,decided,cancelled,dismissed,superseded', 'no new status value');
  } finally {
    db.close();
  }
});

test('FR-DEC-025 AC-1: a version 3 decisions.db is upgraded in place to the applied columns, keeping its rows', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const v3 = new sqlite.DatabaseSync(file);
    v3.exec(SCHEMA_V1);
    v3.exec(SCHEMA_V2_IMAGE_STEP);
    v3.exec('CREATE TABLE decision_imports (request_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, decided_by TEXT NOT NULL, decided_at TEXT NOT NULL, staged_by TEXT NOT NULL, staged_by_alias TEXT, staged_at TEXT NOT NULL, filled_at TEXT);'
      + ' ALTER TABLE decision_requests ADD COLUMN decided_by_name TEXT; ALTER TABLE decision_requests ADD COLUMN decided_by_changed INTEGER;');
    v3.exec('PRAGMA user_version = 3');
    const { id } = insertDecisionRequest(v3, newRequest());
    v3.close();
    const db = await openOrFail(file);
    try {
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), DECISION_SCHEMA_VERSION);
      assert.equal(getDecisionRequestJson(db, id), requestBody(), 'the body is kept verbatim');
      const kept = db.prepare(`SELECT ${APPLIED_COLUMNS.join(', ')} FROM decision_requests WHERE id = ?`).get(id) as Row;
      assert.equal(JSON.stringify({ ...kept }), JSON.stringify({ applied_at: null, applied_note: null, applied_by_session_key: null, applied_revision: null }));
    } finally {
      db.close();
    }
  });
});

// DR-DEC-001 AC-14: files written by the old schema steps of versions 2, 3 and 4 open at version 8 with their rows kept.
const SCHEMA_V3_IMAGE_STEP = 'CREATE TABLE decision_imports (request_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, decided_by TEXT NOT NULL, decided_at TEXT NOT NULL, staged_by TEXT NOT NULL, staged_by_alias TEXT, staged_at TEXT NOT NULL, filled_at TEXT);'
  + ' ALTER TABLE decision_requests ADD COLUMN decided_by_name TEXT; ALTER TABLE decision_requests ADD COLUMN decided_by_changed INTEGER;';
const SCHEMA_V4_IMAGE_STEP = 'ALTER TABLE decision_requests ADD COLUMN decided_by_agent TEXT;';
const SCHEMA_V5_IMAGE_STEP = 'ALTER TABLE decision_requests ADD COLUMN applied_at TEXT; ALTER TABLE decision_requests ADD COLUMN applied_note TEXT;'
  + ' ALTER TABLE decision_requests ADD COLUMN applied_by_session_key TEXT; ALTER TABLE decision_requests ADD COLUMN applied_revision INTEGER;';
const SCHEMA_V6_IMAGE_STEP = 'CREATE TABLE decision_request_versions (request_id TEXT NOT NULL, version INTEGER NOT NULL CHECK (version >= 2),'
  + ' body_before TEXT NOT NULL, body_after TEXT NOT NULL, reason TEXT NOT NULL, question_id TEXT, answer_seq INTEGER, created_at TEXT NOT NULL,'
  + ' PRIMARY KEY (request_id, version)); ALTER TABLE decision_requests ADD COLUMN request_version INTEGER NOT NULL DEFAULT 1;'
  + ' ALTER TABLE decision_requests ADD COLUMN seen_request_version INTEGER NOT NULL DEFAULT 1;';

/** A decisions.db at the given old version, built by the schema steps that version ran, holding one decided request. */
async function writeOldVersionFile(file: string, version: 2 | 3 | 4 | 5 | 6): Promise<string> {
  const sqlite = await loadSqlite();
  assert.ok(sqlite, 'node:sqlite');
  const old = new sqlite.DatabaseSync(file);
  old.exec(SCHEMA_V1);
  old.exec(SCHEMA_V2_IMAGE_STEP);
  if (version >= 3) old.exec(SCHEMA_V3_IMAGE_STEP);
  if (version >= 4) old.exec(SCHEMA_V4_IMAGE_STEP);
  if (version >= 5) old.exec(SCHEMA_V5_IMAGE_STEP);
  if (version >= 6) old.exec(SCHEMA_V6_IMAGE_STEP);
  old.exec(`PRAGMA user_version = ${version}`);
  const { id } = insertDecisionRequest(old, newRequest());
  saveDecisionAnswers(old, id, 1, [{ itemNo: 1, selectedOptionKeys: ['wal'] }], NOW);
  old.prepare("UPDATE decision_requests SET status = 'decided', revision = 1, decided_at = ? WHERE id = ?").run(NOW, id);
  if (version >= 3) old.prepare("UPDATE decision_requests SET decided_by_name = 'Kim', decided_by_changed = 1 WHERE id = ?").run(id);
  if (version >= 4) old.prepare("UPDATE decision_requests SET decided_by_agent = 'Agent B' WHERE id = ?").run(id);
  if (version >= 5) old.prepare("UPDATE decision_requests SET applied_at = ?, applied_note = 'Done' WHERE id = ?").run(NOW, id);
  old.close();
  return id;
}

for (const version of [4, 3, 2] as const) {
  test(`DR-DEC-001 AC-14: a version ${version} decisions.db opens at version 8 with its rows kept, nullable applied columns and no new status value`, async () => {
    await withDir(async (dir) => {
      const file = path.join(dir, 'decisions.db');
      const id = await writeOldVersionFile(file, version);
      const opened = await openDecisionDatabase(file);
      assert.equal(opened.ok, true, opened.ok ? 'opened' : opened.reason);
      if (!opened.ok) return;
      const db = opened.db;
      try {
        assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
        assert.equal(getDecisionRequestJson(db, id), requestBody(), 'the body is kept verbatim');
        const kept = db.prepare('SELECT status, revision, decided_at, decided_by_name, decided_by_changed, decided_by_agent FROM decision_requests WHERE id = ?').get(id) as Row;
        assert.equal(JSON.stringify({ ...kept }), JSON.stringify({
          status: 'decided',
          revision: 1,
          decided_at: NOW,
          decided_by_name: version >= 3 ? 'Kim' : null,
          decided_by_changed: version >= 3 ? 1 : null,
          decided_by_agent: version >= 4 ? 'Agent B' : null,
        }));
        assert.equal(JSON.stringify(listDecisionAnswers(db, id, 1).map((answer) => answer.selectedOptionKeys)), JSON.stringify([['wal']]));
        const info = db.prepare('PRAGMA table_info(decision_requests)').all() as Row[];
        for (const column of APPLIED_COLUMNS) {
          const found = info.find((row) => row.name === column);
          assert.equal(found === undefined, false, column + ' exists');
          assert.equal(Number(found?.notnull), 0, column + ' is nullable');
        }
        const applied = db.prepare(`SELECT ${APPLIED_COLUMNS.join(', ')} FROM decision_requests WHERE id = ?`).get(id) as Row;
        assert.equal(JSON.stringify({ ...applied }), JSON.stringify({ applied_at: null, applied_note: null, applied_by_session_key: null, applied_revision: null }));
        assert.equal(DECISION_STATUSES.join(','), 'pending,decided,cancelled,dismissed,superseded', 'no new status value');
        assert.equal(info.filter((row) => row.name === 'decided_by_agent').length, 1, 'decided_by_agent is added once');
      } finally {
        db.close();
      }
      const again = await openDecisionDatabase(file);
      assert.equal(again.ok, true, again.ok ? 'reopened' : again.reason);
      if (again.ok) again.db.close();
    });
  });
}

test('DR-DEC-001 AC-14: a decisions.db of schema version 9 is still refused and left unchanged', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const newer = new sqlite.DatabaseSync(file);
    newer.exec(SCHEMA_V1);
    newer.exec('PRAGMA user_version = 9');
    newer.close();
    const hash = sha256File(file);
    const opened = await openDecisionDatabase(file);
    assert.equal(opened.ok, false);
    assert.equal(opened.ok ? '' : opened.code, DECISION_STORE_UNAVAILABLE);
    assert.equal(sha256File(file), hash, 'the newer file is left unchanged');
  });
});

// FR-DEC-026 AC-1 AC-2, DR-DEC-001 AC-15: schema version 6 adds the versions of a request body and the version the user has seen.
const VERSION_COLUMNS = ['request_id', 'version', 'body_before', 'body_after', 'reason', 'question_id', 'answer_seq', 'created_at'];

test('FR-DEC-026 AC-1 AC-2: a new decisions.db holds decision_request_versions and request_version and seen_request_version on decision_requests, both 1 for a new request', async () => {
  const db = await openOrFail(':memory:');
  try {
    assert.equal(DECISION_SCHEMA_VERSION, 8);
    assert.equal(JSON.stringify(columns(db, 'decision_request_versions')), JSON.stringify(VERSION_COLUMNS));
    const info = db.prepare('PRAGMA table_info(decision_requests)').all() as Row[];
    for (const column of ['request_version', 'seen_request_version']) {
      const found = info.find((row) => row.name === column);
      assert.equal(found?.type, 'INTEGER', column);
      assert.equal(Number(found?.notnull), 1, column + ' is never null');
    }
    const { id } = insertDecisionRequest(db, newRequest());
    const stored = db.prepare('SELECT request_version, seen_request_version, revision FROM decision_requests WHERE id = ?').get(id) as Row;
    assert.equal(JSON.stringify({ ...stored }), JSON.stringify({ request_version: 1, seen_request_version: 1, revision: 0 }));
  } finally {
    db.close();
  }
});

test('FR-DEC-026 AC-2 DR-DEC-001 AC-15: a version 5 decisions.db opens at version 8 in place, its rows kept at request version 1 with no stored versions', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const id = await writeOldVersionFile(file, 5);
    const db = await openOrFail(file);
    try {
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
      assert.equal(getDecisionRequestJson(db, id), requestBody(), 'the body is kept verbatim');
      const kept = db.prepare('SELECT status, revision, decided_by_agent, applied_at, applied_note, request_version, seen_request_version FROM decision_requests WHERE id = ?').get(id) as Row;
      assert.equal(JSON.stringify({ ...kept }), JSON.stringify({
        status: 'decided', revision: 1, decided_by_agent: 'Agent B', applied_at: NOW, applied_note: 'Done', request_version: 1, seen_request_version: 1,
      }));
      assert.equal(JSON.stringify(listDecisionAnswers(db, id, 1).map((answer) => answer.selectedOptionKeys)), JSON.stringify([['wal']]));
      assert.equal(Number((db.prepare('SELECT count(*) AS n FROM decision_request_versions').get() as Row).n), 0);
    } finally {
      db.close();
    }
    const again = await openDecisionDatabase(file);
    assert.equal(again.ok, true, again.ok ? 'reopened' : again.reason);
    if (again.ok) again.db.close();
  });
});

// DR-DEC-001 AC-4: a revise keeps the current body verbatim in request_json and every earlier body in decision_request_versions.
const revisionTo = (body: string, fromVersion: number) => ({ body, fromVersion, reason: 'Clarified the question', questionId: null, answerSeq: null, createdAt: NOW });

test('DR-DEC-001 AC-4: each revise stores the new body verbatim with its sha256 in doc_hash and keeps every earlier body verbatim in decision_request_versions, writing no data/decisions/<id>/ file', async () => {
  await withDir(async (dir) => {
    const file = decisionDataPaths(dir).database;
    const db = await openOrFail(file);
    try {
      const first = requestBody();
      const second = requestBody('두 번째 본문');
      const third = requestBody('세 번째 본문');
      const { id } = insertDecisionRequest(db, newRequest(first));
      assert.equal(reviseDecisionBody(db, id, revisionTo(second, 1)), true);
      assert.equal(reviseDecisionBody(db, id, revisionTo(third, 2)), true);
      const raw = db.prepare('SELECT request_json, doc_hash, request_version FROM decision_requests WHERE id = ?').get(id) as Row;
      assert.equal(raw.request_json, third, 'the current body byte for byte as revised');
      assert.equal(raw.doc_hash, sha256(third));
      assert.equal(Number(raw.request_version), 3);
      const kept = (db.prepare('SELECT version, body_before, body_after FROM decision_request_versions WHERE request_id = ? ORDER BY version').all(id) as Row[])
        .map((row) => [Number(row.version), row.body_before === first ? 'first' : row.body_before === second ? 'second' : 'other',
          row.body_after === second ? 'second' : row.body_after === third ? 'third' : 'other'].join(':'));
      assert.equal(kept.join(','), '2:first:second,3:second:third');
      const data = readdirSync(path.dirname(file));
      assert.equal(data.filter((name) => !DATABASE_FILES.test(name)).join(', '), '');
      assert.equal(existsSync(path.join(dir, 'data', 'decisions')), false);
    } finally {
      db.close();
    }
  });
});

test('DR-DEC-001 AC-4: a revise whose version row cannot be written rolls the new body, its hash and the version back together', async () => {
  const db = await openOrFail(':memory:');
  try {
    const first = requestBody();
    const { id } = insertDecisionRequest(db, newRequest(first));
    const realPrepare = db.prepare.bind(db);
    (db as { prepare: SqliteDatabase['prepare'] }).prepare = (sql: string) => {
      const statement = realPrepare(sql);
      return {
        get: statement.get.bind(statement),
        all: statement.all.bind(statement),
        run: (...params: unknown[]) => {
          if (/^\s*INSERT\s+INTO\s+decision_request_versions\b/i.test(sql)) throw new Error('disk full at the version row');
          return statement.run(...params);
        },
      };
    };
    assert.throws(() => reviseDecisionBody(db, id, revisionTo(requestBody('두 번째 본문'), 1)), /disk full/);
    const raw = realPrepare('SELECT request_json, doc_hash, request_version FROM decision_requests WHERE id = ?').get(id) as Row;
    assert.equal(raw.request_json === first, true, 'the registered body is kept');
    assert.equal(raw.doc_hash, sha256(first));
    assert.equal(Number(raw.request_version), 1);
    assert.equal(Number((realPrepare('SELECT count(*) AS n FROM decision_request_versions').get() as Row).n), 0);
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: a revise of a request whose body is lost changes nothing, so no version is raised without its earlier body', async () => {
  const db = await openOrFail(':memory:');
  try {
    const { id } = insertDecisionRequest(db, newRequest());
    const hash = String((db.prepare('SELECT doc_hash FROM decision_requests WHERE id = ?').get(id) as Row).doc_hash);
    db.prepare('UPDATE decision_requests SET request_json = NULL WHERE id = ?').run(id);
    assert.equal(reviseDecisionBody(db, id, revisionTo(requestBody('두 번째 본문'), 1)), false);
    const raw = db.prepare('SELECT request_json, doc_hash, request_version FROM decision_requests WHERE id = ?').get(id) as Row;
    assert.equal(raw.request_json, null);
    assert.equal(raw.doc_hash, hash);
    assert.equal(Number(raw.request_version), 1);
    assert.equal(Number((db.prepare('SELECT count(*) AS n FROM decision_request_versions').get() as Row).n), 0);
  } finally {
    db.close();
  }
});

// DR-DEC-001 AC-15: schema version 6 is version 5 plus decision_request_versions and decision_requests.seen_request_version.
for (const version of [2, 3, 4, 5] as const) {
  test(`DR-DEC-001 AC-15: a version ${version} decisions.db opens at version 8 in place, its rows kept, with decision_request_versions and seen_request_version`, async () => {
    await withDir(async (dir) => {
      const file = path.join(dir, 'decisions.db');
      const id = await writeOldVersionFile(file, version);
      const db = await openOrFail(file);
      try {
        assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
        assert.equal(JSON.stringify(columns(db, 'decision_request_versions')), JSON.stringify(VERSION_COLUMNS));
        const seen = (db.prepare('PRAGMA table_info(decision_requests)').all() as Row[]).filter((row) => row.name === 'seen_request_version');
        assert.equal(seen.length, 1, 'seen_request_version is added once');
        assert.equal(String(seen[0].type), 'INTEGER');
        assert.equal(getDecisionRequestJson(db, id) === requestBody(), true, 'the body is kept verbatim');
        const kept = db.prepare('SELECT status, revision, decided_at, decided_by_agent, applied_note, seen_request_version FROM decision_requests WHERE id = ?').get(id) as Row;
        assert.equal(JSON.stringify({ ...kept }), JSON.stringify({
          status: 'decided', revision: 1, decided_at: NOW, decided_by_agent: version >= 4 ? 'Agent B' : null, applied_note: version >= 5 ? 'Done' : null, seen_request_version: 1,
        }));
        assert.equal(JSON.stringify(listDecisionAnswers(db, id, 1).map((answer) => answer.selectedOptionKeys)), JSON.stringify([['wal']]));
        assert.equal(Number((db.prepare('SELECT count(*) AS n FROM decision_request_versions').get() as Row).n), 0);
      } finally {
        db.close();
      }
      const again = await openDecisionDatabase(file);
      assert.equal(again.ok, true, again.ok ? 'reopened' : again.reason);
      if (again.ok) again.db.close();
    });
  });
}

test('DR-DEC-001 AC-15: an upgrade from version 5 that fails at the version 6 step leaves the file at version 5 with its rows', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const id = await writeOldVersionFile(file, 5);
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const blocker = new sqlite.DatabaseSync(file);
    blocker.exec('ALTER TABLE decision_requests ADD COLUMN seen_request_version INTEGER');
    blocker.close();
    const opened = await openDecisionDatabase(file);
    assert.equal(opened.ok ? '' : opened.code, DECISION_STORE_UNAVAILABLE);
    const check = new sqlite.DatabaseSync(file);
    try {
      assert.equal(Number((check.prepare('PRAGMA user_version').get() as Row).user_version), 5);
      const names = (check.prepare('PRAGMA table_info(decision_requests)').all() as Row[]).map((row) => String(row.name));
      assert.equal(names.includes('request_version'), false, 'the earlier statements of the step are rolled back');
      assert.equal(names.filter((name) => name === 'seen_request_version').length, 1, 'the blocking column only');
      assert.equal(names.includes('applied_note'), true);
      const table = check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'decision_request_versions'").get() as Row;
      assert.equal(Number(table.n), 0, 'decision_request_versions is rolled back');
      const kept = check.prepare('SELECT status, applied_note FROM decision_requests WHERE id = ?').get(id) as Row;
      assert.equal(JSON.stringify({ ...kept }), JSON.stringify({ status: 'decided', applied_note: 'Done' }));
    } finally {
      check.close();
    }
  });
});

for (const newer of [9, 10] as const) {
  test(`DR-DEC-001 AC-15 AC-16: a decisions.db of schema version ${newer} is still refused and left unchanged`, async () => {
    await withDir(async (dir) => {
      const file = path.join(dir, 'decisions.db');
      const sqlite = await loadSqlite();
      assert.ok(sqlite, 'node:sqlite');
      const later = new sqlite.DatabaseSync(file);
      later.exec(SCHEMA_V1);
      later.exec(`PRAGMA user_version = ${newer}`);
      later.close();
      const hash = sha256File(file);
      const opened = await openDecisionDatabase(file);
      assert.equal(opened.ok, false);
      assert.equal(opened.ok ? '' : opened.code, DECISION_STORE_UNAVAILABLE);
      assert.equal(sha256File(file), hash, 'the newer file is left unchanged');
    });
  });
}

// FR-DEC-027 AC-3 AC-4, DR-DEC-001 AC-16: schema version 7 adds decision_search_parts (constraint C-101: a version 6 file opens).
const SEARCH_PART_COLUMNS = ['id', 'request_id', 'locator', 'content', 'content_hash', 'workspace_id', 'updated_at', 'search_terms', 'search_analyzer'];

test('FR-DEC-027 AC-3 AC-4 DR-DEC-001 AC-16: a version 6 decisions.db opens at version 8 in place, its rows kept, with decision_search_parts', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const id = await writeOldVersionFile(file, 6);
    const opened = await openDecisionDatabase(file);
    assert.equal(opened.ok, true, opened.ok ? 'opened' : opened.reason);
    if (!opened.ok) return;
    const db = opened.db;
    try {
      assert.equal(DECISION_SCHEMA_VERSION, 8);
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
      assert.equal(getDecisionRequestJson(db, id), requestBody(), 'the body is kept verbatim');
      const kept = db.prepare('SELECT status, revision, applied_note, request_version FROM decision_requests WHERE id = ?').get(id) as Row;
      assert.equal(JSON.stringify({ ...kept }), JSON.stringify({ status: 'decided', revision: 1, applied_note: 'Done', request_version: 1 }));
      const info = db.prepare('PRAGMA table_info(decision_search_parts)').all() as Row[];
      assert.equal(info.map((row) => String(row.name)).join(','), SEARCH_PART_COLUMNS.join(','));
      const column = (name: string): Row => info.find((row) => row.name === name) as Row;
      assert.equal(String(column('id').type) + ':' + Number(column('id').pk), 'INTEGER:1', 'a numeric rowid');
      for (const name of ['workspace_id', 'search_terms', 'search_analyzer']) assert.equal(Number(column(name).notnull), 0, name + ' is nullable');
      for (const name of ['request_id', 'locator', 'content', 'content_hash', 'updated_at']) assert.equal(Number(column(name).notnull), 1, name + ' is required');
      const parts = db.prepare('SELECT count(*) AS n FROM decision_search_parts').get() as Row;
      assert.equal(Number(parts.n), 0, 'an upgraded file starts with no parts');
    } finally {
      db.close();
    }
    const again = await openDecisionDatabase(file);
    assert.equal(again.ok, true, again.ok ? 'reopened' : again.reason);
    if (again.ok) again.db.close();
  });
});

test('DR-DEC-001 AC-16: an upgrade from version 6 that fails at the version 7 step leaves the file at version 6 with its rows', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const id = await writeOldVersionFile(file, 6);
    const sqlite = await loadSqlite();
    assert.ok(sqlite, 'node:sqlite');
    const blocker = new sqlite.DatabaseSync(file);
    blocker.exec('CREATE INDEX decision_search_parts_by_request ON decision_requests (id)');
    blocker.close();
    const opened = await openDecisionDatabase(file);
    assert.equal(opened.ok ? '' : opened.code, DECISION_STORE_UNAVAILABLE);
    const check = new sqlite.DatabaseSync(file);
    try {
      assert.equal(Number((check.prepare('PRAGMA user_version').get() as Row).user_version), 6);
      const table = check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'decision_search_parts'").get() as Row;
      assert.equal(Number(table.n), 0, 'decision_search_parts is rolled back');
      assert.equal(String((check.prepare('SELECT status FROM decision_requests WHERE id = ?').get(id) as Row).status), 'decided');
    } finally {
      check.close();
    }
  });
});

// DR-DEC-001 AC-16: every older version from 2 to 5 also reaches version 8 through the version 7 step (version 6 is above).
for (const version of [2, 3, 4, 5] as const) {
  test(`DR-DEC-001 AC-16: a version ${version} decisions.db opens at version 8 in place, its rows kept, with exactly the decision_search_parts columns`, async () => {
    await withDir(async (dir) => {
      const file = path.join(dir, 'decisions.db');
      const id = await writeOldVersionFile(file, version);
      const db = await openOrFail(file);
      try {
        assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
        assert.equal(columns(db, 'decision_search_parts').join(','), SEARCH_PART_COLUMNS.join(','));
        const fresh = await openOrFail(path.join(dir, 'fresh.db'));
        const freshTables = ['decision_requests', 'decision_answers', 'decision_imports', 'decision_request_versions'].map((table) => table + ':' + columns(fresh, table).join(','));
        fresh.close();
        assert.equal(['decision_requests', 'decision_answers', 'decision_imports', 'decision_request_versions'].map((table) => table + ':' + columns(db, table).join(',')).join('\n'), freshTables.join('\n'), 'every earlier step ran, so the tables match a new file');
        assert.equal(getDecisionRequestJson(db, id) === requestBody(), true, 'the body is kept verbatim');
        const kept = db.prepare('SELECT status, revision, decided_at FROM decision_requests WHERE id = ?').get(id) as Row;
        assert.equal(JSON.stringify({ ...kept }), JSON.stringify({ status: 'decided', revision: 1, decided_at: NOW }));
        assert.equal(JSON.stringify(listDecisionAnswers(db, id, 1).map((answer) => answer.selectedOptionKeys)), JSON.stringify([['wal']]));
        assert.equal(Number((db.prepare('SELECT count(*) AS n FROM decision_search_parts').get() as Row).n), 0, 'an upgraded file starts with no parts');
      } finally {
        db.close();
      }
      const again = await openDecisionDatabase(file);
      assert.equal(again.ok, true, again.ok ? 'reopened' : again.reason);
      if (again.ok) again.db.close();
    });
  });
}

test('DR-DEC-001 AC-16: a new decisions.db holds exactly the decision_search_parts columns, workspace_id null for the parts of a request with no workspace', async () => {
  await withDir(async (dir) => {
    const db = await openOrFail(path.join(dir, 'decisions.db'));
    try {
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 8);
      assert.equal(columns(db, 'decision_search_parts').join(','), SEARCH_PART_COLUMNS.join(','));
      const placed = insertDecisionRequest(db, newRequest()).id;
      const loose = insertDecisionRequest(db, { ...newRequest(), workspaceId: null, workspaceName: null }).id;
      const parts = [{ locator: 'title', content: 'Cache store' }, { locator: 'item 1', content: QUESTION }];
      rewriteDecisionSearchParts(db, placed, 'ws-1', parts, NOW);
      rewriteDecisionSearchParts(db, loose, null, parts, NOW);
      const stored = (id: string): string => (db.prepare('SELECT typeof(id) AS rowid_type, workspace_id FROM decision_search_parts WHERE request_id = ? ORDER BY id').all(id) as Row[])
        .map((row) => String(row.rowid_type) + ':' + (row.workspace_id === null ? 'null' : String(row.workspace_id))).join(',');
      assert.equal(stored(placed), 'integer:ws-1,integer:ws-1');
      assert.equal(stored(loose), 'integer:null,integer:null', 'a request with no workspace keeps workspace_id null');
    } finally {
      db.close();
    }
  });
});

// @req FR-DEC-005 AC-2, FR-DEC-006 AC-15: schema version 8 keeps where a decision or a question came from and an Enter that was left.
test('FR-DEC-005 AC-2 FR-DEC-006 AC-15: a version 6 decisions.db opens at version 8 with its rows kept, their origin unknown and the lookups of waiting deliveries indexed', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'decisions.db');
    const id = await writeOldVersionFile(file, 6);
    const db = await openOrFail(file);
    try {
      assert.equal(JSON.stringify({ ...(db.prepare('SELECT status, decided_from FROM decision_requests WHERE id = ?').get(id) as Row) }), JSON.stringify({ status: 'decided', decided_from: null }));
      for (const column of ['asked_from', 'delivery_failure_code']) assert.ok(columns(db, 'decision_explanations').includes(column), column);
      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Row[]).map((row) => row.name);
      for (const index of ['decision_requests_to_type', 'decision_explanations_to_type']) assert.ok(indexes.includes(index), index);
    } finally {
      db.close();
    }
  });
});
