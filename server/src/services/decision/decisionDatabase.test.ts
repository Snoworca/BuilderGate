// DR-DEC-001: decisions.db, its schema, the request documents and the .gitignore entries.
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
  insertDecisionRequest,
  listDecisionAnswers,
  openDecisionDatabase,
  saveDecisionAnswers,
  type NewDecisionRequest,
} from './decisionDatabase.js';
import { createDecisionDocumentStore, type DecisionDocumentStore } from './decisionDocuments.js';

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

/** Request documents kept in a Map, so the database tests touch no file system. */
function memoryDocuments(): DecisionDocumentStore & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    hasRequest(id) {
      return files.has(id);
    },
    writeRequest(id, body) {
      const file = `/data/decisions/${id}/request.json`;
      if (files.has(id)) throw new Error(`${id} already has a document`);
      files.set(id, body);
      return { path: file, hash: createHash('sha256').update(body, 'utf8').digest('hex') };
    },
    readRequest(id) {
      const body = files.get(id);
      if (body === undefined) throw new Error(`no document for ${id}`);
      return body;
    },
  };
}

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

/** Every stored cell as text, blobs included. */
const storedText = (db: SqliteDatabase): string => {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map((r) => String(r.name));
  return tables.flatMap((table) => db.prepare(`SELECT * FROM ${table}`).all() as Row[])
    .flatMap((r) => Object.values(r))
    .map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value)))
    .join('\n');
};

test('DR-DEC-001 AC-1: the database and the documents live under data/ of the server working directory', () => {
  const cwd = path.resolve('/srv/buildergate/server');
  assert.deepEqual(decisionDataPaths(cwd), {
    database: path.join(cwd, 'data', 'decisions.db'),
    documents: path.join(cwd, 'data', 'decisions'),
  });
  const relative = decisionDataPaths('.');
  assert.equal(relative.database, path.resolve('data', 'decisions.db'));
  assert.equal(relative.documents, path.resolve('data', 'decisions'));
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

test('DR-DEC-001 AC-2: a decisions.db written by a newer schema is left unchanged and reported, not thrown', async () => {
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
    assert.equal(Number((db.prepare('PRAGMA user_version').get() as Row).user_version), 1);
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-3: decision_explanation_answers has the columns of the explanation answer history', async () => {
  const db = await openOrFail(':memory:');
  try {
    assert.deepEqual(columns(db, 'decision_explanation_answers').sort(), [
      'answer_path', 'answered_at', 'answered_by_alias', 'answered_by_session_key', 'question_id', 'request_id', 'seq',
    ]);
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-3: the request, answer and explanation tables carry the columns of design section 6.2', async () => {
  const db = await openOrFail(':memory:');
  try {
    const expected: Record<string, string[]> = {
      decision_requests: ['id', 'title', 'status', 'revision', 'form_types', 'requester_session_key', 'requester_alias',
        'requester_tab_id', 'agent_kind', 'workspace_id', 'workspace_name', 'cwd', 'doc_path', 'doc_hash', 'url_path',
        'replaces_id', 'overall_note', 'created_at', 'decided_at', 'delivery_state', 'delivery_failure_code',
        'delivery_target_session_key', 'delivery_enter', 'delivered_at', 'delivered_text'],
      decision_answers: ['request_id', 'revision', 'item_no', 'item_key', 'form_type', 'selected_option_keys', 'other_text',
        'text', 'note', 'via', 'updated_at'],
      decision_explanations: ['id', 'request_id', 'item_no', 'question', 'asked_at', 'state', 'delivery_state', 'delivered_at',
        'delivered_session_key', 'delivered_text', 'answer_path', 'answered_at', 'answered_by_session_key', 'answered_by_alias',
        'read_at'],
    };
    for (const [table, names] of Object.entries(expected)) {
      const present = columns(db, table);
      assert.deepEqual(names.filter((name) => !present.includes(name)), [], table);
    }
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: the document store writes the body verbatim to <id>/request.json and answers its absolute path and sha256', async () => {
  await withDir(async (dir) => {
    const documentsDir = decisionDataPaths(dir).documents;
    const store = createDecisionDocumentStore(documentsDir);
    const body = requestBody();

    const stored = store.writeRequest('DR-0007', body);

    const expectedPath = path.join(documentsDir, 'DR-0007', 'request.json');
    assert.equal(stored.path, expectedPath);
    assert.equal(path.isAbsolute(stored.path), true);
    assert.deepEqual(readFileSync(expectedPath), Buffer.from(body, 'utf8'));
    assert.equal(stored.hash, createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex'));
    assert.equal(stored.hash, sha256File(expectedPath));
    assert.equal(store.readRequest('DR-0007'), body);
  });
});

test('DR-DEC-001 AC-4: the document store refuses an id that is not DR-<n>, so no path leaves the documents folder', async () => {
  await withDir(async (dir) => {
    const store = createDecisionDocumentStore(path.join(dir, 'decisions'));
    for (const id of ['../escape', 'DR-12', 'DR-0001/../../x', '']) {
      assert.throws(() => store.writeRequest(id, '{}'), Error, id);
    }
    assert.deepEqual(readdirSync(dir).filter((name) => name !== 'decisions'), []);
    assert.deepEqual(existsSync(path.join(dir, 'decisions')) ? readdirSync(path.join(dir, 'decisions')) : [], []);
  });
});

test('DR-DEC-001 AC-4: the document store never overwrites a request document and refuses a body it cannot keep verbatim', async () => {
  await withDir(async (dir) => {
    const store = createDecisionDocumentStore(path.join(dir, 'decisions'));
    assert.equal(store.hasRequest('DR-0001'), false);
    store.writeRequest('DR-0001', '{"title":"first"}');
    assert.equal(store.hasRequest('DR-0001'), true);
    assert.throws(() => store.writeRequest('DR-0001', '{"title":"second"}'), Error);
    assert.equal(store.readRequest('DR-0001'), '{"title":"first"}');

    assert.throws(() => store.writeRequest('DR-0002', '{"title":"x\uD800y"}'), Error);
    assert.equal(store.hasRequest('DR-0002'), false);
  });
});

test('DR-DEC-001 AC-4: a registration whose row cannot be written leaves no request document', async () => {
  const db = await openOrFail(':memory:');
  try {
    const documents = memoryDocuments();
    assert.throws(() => insertDecisionRequest(db, documents, { ...newRequest(), requesterAlias: null as unknown as string }), /constraint/);
    assert.deepEqual([...documents.files.keys()], []);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM decision_requests').get() as Row).n, 0);
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-5: a number whose document is already on disk is skipped, so an older document is never overwritten', async () => {
  const db = await openOrFail(':memory:');
  try {
    const documents = memoryDocuments();
    documents.files.set('DR-0001', 'left from an earlier decisions.db');
    const row = insertDecisionRequest(db, documents, newRequest());
    assert.equal(row.id, 'DR-0002');
    assert.equal(documents.files.get('DR-0001'), 'left from an earlier decisions.db');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-4: registering stores doc_path and doc_hash and keeps question and option text out of the database', async () => {
  const db = await openOrFail(':memory:');
  const documents = memoryDocuments();
  try {
    const body = requestBody();
    const row = insertDecisionRequest(db, documents, newRequest(body));

    assert.equal(documents.files.get(row.id), body);
    assert.equal(row.docPath, `/data/decisions/${row.id}/request.json`);
    assert.equal(row.docHash, createHash('sha256').update(body, 'utf8').digest('hex'));
    const raw = db.prepare('SELECT doc_path, doc_hash FROM decision_requests WHERE id = ?').get(row.id) as Row;
    assert.deepEqual({ ...raw }, { doc_path: row.docPath, doc_hash: row.docHash });

    saveDecisionAnswers(db, row.id, 0, [{ itemNo: 1, selectedOptionKeys: ['wal'] }], NOW);
    const stored = storedText(db);
    for (const text of [QUESTION, OPTION_LABEL, OPTION_DESCRIPTION, 'Which platforms?', 'Rollback journal']) {
      assert.equal(stored.includes(text), false, text);
    }
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-5: ids are server-sequential DR-<n> padded to at least four digits, so the 42nd is DR-0042', async () => {
  const db = await openOrFail(':memory:');
  try {
    const documents = memoryDocuments();
    const ids = Array.from({ length: 42 }, (_, index) => insertDecisionRequest(db, documents, newRequest(requestBody(`Request ${index + 1}`))).id);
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
    const documents = memoryDocuments();
    const { id } = insertDecisionRequest(db, documents, newRequest());
    db.prepare("UPDATE decision_requests SET id = 'DR-9999' WHERE id = ?").run(id);
    assert.equal(insertDecisionRequest(db, documents, newRequest(requestBody('A'))).id, 'DR-10000');
    assert.equal(insertDecisionRequest(db, documents, newRequest(requestBody('B'))).id, 'DR-10001');
  } finally {
    db.close();
  }
});

test('DR-DEC-001 AC-6: a new row is pending with delivery state none, held in separate columns', async () => {
  const db = await openOrFail(':memory:');
  try {
    const row = insertDecisionRequest(db, memoryDocuments(), newRequest());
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
    const { id } = insertDecisionRequest(db, memoryDocuments(), newRequest());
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
    const { id } = insertDecisionRequest(db, memoryDocuments(), newRequest());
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

test('DR-DEC-001 AC-7: a registered request, its status and its answers read back the same after a restart', async () => {
  await withDir(async (dir) => {
    const paths = decisionDataPaths(dir);
    const body = requestBody();
    let before: { request: unknown; draft: unknown; submitted: unknown };
    let id: string;
    {
      const db = await openOrFail(paths.database);
      const documents = createDecisionDocumentStore(paths.documents);
      id = insertDecisionRequest(db, documents, newRequest(body)).id;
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
      const documents = createDecisionDocumentStore(paths.documents);
      const after = { request: getDecisionRequest(db, id), draft: listDecisionAnswers(db, id, 0), submitted: listDecisionAnswers(db, id, 1) };
      assert.deepEqual(after, before);
      const request = after.request as unknown as Record<string, unknown>;
      assert.deepEqual(
        [request.id, request.status, request.revision, request.requesterSessionKey, request.requesterAlias, request.requesterTabId,
          request.agentKind, request.workspaceId, request.workspaceName, request.cwd, request.createdAt, request.decidedAt,
          request.docPath, request.docHash, request.urlPath, request.formTypes, request.deliveryState],
        [id, 'decided', 1, 'key-a', 'Agent A', 'tab-1', 'claude', 'ws-1', 'Workspace one', '/work/project', NOW, NOW,
          path.join(paths.documents, id, 'request.json'), createHash('sha256').update(body, 'utf8').digest('hex'),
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
      assert.equal(documents.readRequest(id), body);
      assert.equal(insertDecisionRequest(db, documents, newRequest(requestBody('Next'))).id, 'DR-0002');
    } finally {
      db.close();
    }
  });
});

test('DR-DEC-001 AC-7: saving an item again in the same revision replaces that item only', async () => {
  const db = await openOrFail(':memory:');
  try {
    const { id } = insertDecisionRequest(db, memoryDocuments(), newRequest());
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

test('DR-DEC-001 AC-8: .gitignore lists decisions.db* and decisions/ beside the memory.db entries', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const lines = readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  const lastMemory = lines.lastIndexOf('server/data/memory.db-shm');
  assert.ok(lastMemory >= 0, 'memory.db entries');
  assert.deepEqual(lines.slice(lastMemory + 1, lastMemory + 3), ['server/data/decisions.db*', 'server/data/decisions/']);
});

test('DR-DEC-001 AC-9: the form type of every item is stored as the form_types summary of the request', async () => {
  const db = await openOrFail(':memory:');
  try {
    const row = insertDecisionRequest(db, memoryDocuments(), newRequest());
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
    const { id } = insertDecisionRequest(db, memoryDocuments(), newRequest());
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
    const { id } = insertDecisionRequest(db, memoryDocuments(), newRequest());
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
