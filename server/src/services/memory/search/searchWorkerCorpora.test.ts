// FR-DEC-024 AC-4 AC-5: the search worker core serves the memory and the decision corpus with one Kiwi, each corpus with
// its own BM25 index and store. memory.db and decisions.db are real; only Kiwi is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDatabase } from '../memoryDatabase.js';
import { openDecisionDatabase } from '../../decision/decisionDatabase.js';
import type { SqliteDatabase } from '../../../utils/nodeSqlite.js';
import { createSearchWorkerCore } from './searchWorkerCore.js';
import { SEARCH_TABLES, createSqliteSearchStore } from './searchStore.js';
import { KIWI_ANALYZER_ID, type KoreanTokenizer } from './searchAnalyzer.js';
import type { FromSearchWorker, KiwiBytes, SearchCorpus } from './searchProtocol.js';

type Row = Record<string, unknown>;
const KIWI: KiwiBytes = { wasm: new ArrayBuffer(1), model: {} };
const tokenizer: KoreanTokenizer = (text) => [...text.matchAll(/[가-힣]+/g)].map((m) => ({ str: m[0], tag: 'NNG', position: m.index ?? 0 }));

async function memoryDb(): Promise<SqliteDatabase> {
  const opened = await openMemoryDatabase(':memory:');
  assert.equal(opened.ok, true);
  return (opened as { ok: true; db: SqliteDatabase }).db;
}

async function decisionsDb(): Promise<SqliteDatabase> {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true);
  return (opened as { ok: true; db: SqliteDatabase }).db;
}

function memoryItem(db: SqliteDatabase, content: string): number {
  const at = '2026-12-14T00:00:00.000Z';
  return Number(db.prepare(
    `INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias,
       created_at, updated_at, updated_by_session_key) VALUES ('global', '', ?, ?, ?, 'k', 'A', ?, ?, 'k')`,
  ).run(content, content.length, 'hash:' + content, at, at).lastInsertRowid);
}

function decisionPart(db: SqliteDatabase, requestId: string, locator: string, content: string, workspaceId: string | null): number {
  return Number(db.prepare(
    `INSERT INTO decision_search_parts (request_id, locator, content, content_hash, workspace_id, updated_at)
       VALUES (?, ?, ?, ?, ?, '2026-12-14T00:00:00.000Z')`,
  ).run(requestId, locator, content, 'hash:' + content, workspaceId).lastInsertRowid);
}

function harness(dbs: Record<SearchCorpus, SqliteDatabase>) {
  const messages: FromSearchWorker[] = [];
  const opened: string[] = [];
  let kiwiLoads = 0;
  const core = createSearchWorkerCore({
    openStore: (dbPath, corpus) => {
      opened.push(corpus + ':' + dbPath);
      return createSqliteSearchStore(dbs[corpus], SEARCH_TABLES[corpus]);
    },
    loadKiwi: async () => { kiwiLoads += 1; return tokenizer; },
    post: (message) => messages.push(message),
  });
  let requestId = 0;
  return {
    messages,
    opened,
    kiwiLoads: () => kiwiLoads,
    send: core.receive,
    async search(corpus: SearchCorpus, query: string, scopeKeys: string[]) {
      requestId += 1;
      const id = requestId;
      await core.receive({ type: 'search', corpus, requestId: id, query, scopeKeys, limit: 10 });
      const reply = messages.find((m) => m.type === 'searched' && m.requestId === id) as Extract<FromSearchWorker, { type: 'searched' }> | undefined;
      assert.ok(reply, 'answered');
      assert.equal(reply.corpus, corpus);
      return reply.hits.map((hit) => hit.id);
    },
  };
}

test('FR-DEC-024 AC-5: one core loads Kiwi once and keeps one index per corpus, so equal ids of the two corpora never mix', async () => {
  const memory = await memoryDb();
  const decisions = await decisionsDb();
  const memoryId = memoryItem(memory, '배포 절차 메모');
  const partId = decisionPart(decisions, 'DR-0001', 'title', '배포 방식 결정', null);
  assert.equal(memoryId, partId, 'both corpora start their ids at 1');
  const h = harness({ memory, decision: decisions });
  await h.send({ type: 'init', corpus: 'memory', dbPath: '/data/memory.db', kiwi: KIWI, kiwiUnavailableReason: null });
  await h.send({ type: 'init', corpus: 'decision', dbPath: '/data/decisions.db', kiwi: null, kiwiUnavailableReason: null });
  assert.equal(h.kiwiLoads(), 1, 'Kiwi loads once for both corpora');
  assert.equal(h.opened.join(','), 'memory:/data/memory.db,decision:/data/decisions.db');
  const states = h.messages.filter((m): m is Extract<FromSearchWorker, { type: 'state' }> => m.type === 'state');
  assert.equal(states.map((s) => s.corpus + ':' + s.state + ':' + s.analyzer).join(','),
    'memory:loading:kiwi,memory:indexing:kiwi,memory:indexing:kiwi,memory:ready:kiwi,decision:loading:kiwi,decision:indexing:kiwi,decision:indexing:kiwi,decision:ready:kiwi');
  assert.equal(JSON.stringify(await h.search('memory', '메모', [''])), JSON.stringify([memoryId]));
  assert.equal(JSON.stringify(await h.search('decision', '메모', [''])), '[]', 'the memory text is not in the decision index');
  assert.equal(JSON.stringify(await h.search('decision', '결정', [''])), JSON.stringify([partId]));
  assert.equal(JSON.stringify(await h.search('memory', '결정', [''])), '[]');
  await h.send({ type: 'removed', corpus: 'decision', id: partId });
  assert.equal(JSON.stringify(await h.search('memory', '배포', [''])), JSON.stringify([memoryId]), 'removing a decision part leaves the memory item with the same id');
  await h.send({ type: 'detach', corpus: 'decision' });
  assert.equal(JSON.stringify(await h.search('memory', '배포', [''])), JSON.stringify([memoryId]), 'detaching one corpus keeps the other');
});

test('FR-DEC-024 AC-4: decision parts are analyzed by the memory search analyzer, ranked by BM25, and their terms and analyzer id are stored in decisions.db', async () => {
  const decisions = await decisionsDb();
  const plain = decisionPart(decisions, 'DR-0001', 'title', '배포 일정 확인 필요 회의', null);
  const identifier = decisionPart(decisions, 'DR-0002', 'item 1', 'decisionSearchIndex 를 쓴다 배포 배포', 'ws-1');
  const english = decisionPart(decisions, 'DR-0003', 'background', 'Deploying the servers', 'ws-1');
  const h = harness({ memory: await memoryDb(), decision: decisions });
  await h.send({ type: 'init', corpus: 'decision', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  const stored = (id: number) => decisions.prepare('SELECT search_terms, search_analyzer FROM decision_search_parts WHERE id = ?').get(id) as Row;
  assert.equal(String(stored(plain).search_analyzer), KIWI_ANALYZER_ID);
  assert.equal(String(stored(identifier).search_terms), 'decisionsearchindex decis search index 쓴다 배포 배포', 'identifier split and Kiwi terms, particle dropped');
  assert.equal(String(stored(english).search_terms), 'deploi the server', 'English words are stemmed');
  assert.equal(JSON.stringify(await h.search('decision', 'search', ['', 'ws-1'])), JSON.stringify([identifier]));
  assert.equal(JSON.stringify(await h.search('decision', 'deploy', ['ws-1'])), JSON.stringify([english]));
  assert.equal(JSON.stringify(await h.search('decision', '배포', ['', 'ws-1'])), JSON.stringify([identifier, plain]), 'BM25 ranks the part with more matches first');
  assert.equal(JSON.stringify(await h.search('decision', '배포', ['ws-1'])), JSON.stringify([identifier]), 'a part without a workspace is outside a workspace search');
});
