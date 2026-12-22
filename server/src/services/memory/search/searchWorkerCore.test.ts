// FR-MEM-019 (the index kept by the worker), FR-MEM-020 AC-1 AC-3 (the basic analyzer when Kiwi
// cannot be loaded) and PERF-MEM-002 AC-6 (re-analysis writes in transactions of at most 50 items).
// The worker core runs in this thread against a real memory.db; only Kiwi is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDatabase } from '../memoryDatabase.js';
import type { SqliteDatabase } from '../../../utils/nodeSqlite.js';
import { createSearchWorkerCore } from './searchWorkerCore.js';
import { SEARCH_TABLES, createSqliteSearchStore, type SearchStore } from './searchStore.js';
import { BASIC_ANALYZER_ID, KIWI_ANALYZER_ID, type KoreanTokenizer } from './searchAnalyzer.js';
import type { FromSearchWorker, KiwiBytes } from './searchProtocol.js';

type Row = Record<string, unknown>;

async function memoryDb(): Promise<SqliteDatabase> {
  const opened = await openMemoryDatabase(':memory:');
  assert.equal(opened.ok, true);
  return (opened as { ok: true; db: SqliteDatabase }).db;
}

let seq = 0;
function insert(db: SqliteDatabase, content: string, options: { workspaceId?: string; terms?: string; analyzer?: string } = {}): number {
  seq += 1;
  const scope = options.workspaceId ? 'workspace' : 'global';
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();
  return Number(db.prepare(
    `INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias,
       created_at, updated_at, updated_by_session_key, search_terms, search_analyzer) VALUES (?, ?, ?, ?, ?, 'k', 'A', ?, ?, 'k', ?, ?)`,
  ).run(scope, options.workspaceId ?? '', content, content.length, `hash:${content}`, at, at, options.terms ?? null, options.analyzer ?? null).lastInsertRowid);
}

function setContent(db: SqliteDatabase, id: number, content: string): void {
  db.prepare('UPDATE memory_items SET content = ?, content_hash = ?, search_terms = NULL, search_analyzer = NULL WHERE id = ?')
    .run(content, `hash:${content}`, id);
}

const KIWI: KiwiBytes = { wasm: new ArrayBuffer(1), model: {} };

/** A Kiwi stand-in: every Hangul run is one noun. Counts the texts it was given. */
function fakeTokenizer(onCall?: (text: string) => void): KoreanTokenizer & { calls: string[] } {
  const calls: string[] = [];
  const tokenize = ((text: string) => {
    calls.push(text);
    onCall?.(text);
    return [...text.matchAll(/[가-힣]+/g)].map((m) => ({ str: m[0], tag: 'NNG', position: m.index ?? 0 }));
  }) as unknown as KoreanTokenizer & { calls: string[] };
  tokenize.calls = calls;
  return tokenize;
}

interface Harness {
  messages: FromSearchWorker[];
  send: (message: Parameters<ReturnType<typeof createSearchWorkerCore>['receive']>[0]) => Promise<void>;
  search: (query: string, scopeKeys?: string[], limit?: number) => Promise<Extract<FromSearchWorker, { type: 'searched' }>>;
  states: () => Array<Extract<FromSearchWorker, { type: 'state' }>>;
}

function harness(db: SqliteDatabase, options: { tokenizer?: KoreanTokenizer; kiwiFails?: string; store?: (store: SearchStore) => SearchStore } = {}): Harness {
  const messages: FromSearchWorker[] = [];
  const core = createSearchWorkerCore({
    openStore: () => (options.store ?? ((store) => store))(createSqliteSearchStore(db, SEARCH_TABLES.memory)),
    loadKiwi: async () => {
      if (options.kiwiFails) throw new Error(options.kiwiFails);
      return options.tokenizer ?? fakeTokenizer();
    },
    post: (message) => messages.push(message),
  });
  let requestId = 0;
  return {
    messages,
    send: (message) => core.receive(message),
    search: async (query, scopeKeys = [''], limit = 10) => {
      requestId += 1;
      const id = requestId;
      await core.receive({ type: 'search', corpus: 'memory', requestId: id, query, scopeKeys, limit });
      const reply = messages.find((m) => m.type === 'searched' && m.requestId === id);
      assert.ok(reply, JSON.stringify(messages.slice(-3)));
      return reply as Extract<FromSearchWorker, { type: 'searched' }>;
    },
    states: () => messages.filter((m): m is Extract<FromSearchWorker, { type: 'state' }> => m.type === 'state'),
  };
}

const terms = (db: SqliteDatabase, id: number) => ({ ...(db.prepare('SELECT search_terms, search_analyzer FROM memory_items WHERE id = ?').get(id) as Row) });

test('FR-MEM-019 AC-7: on start the worker indexes stored terms, re-analyzes the rest in the background and reports progress', async () => {
  const db = await memoryDb();
  const stored = insert(db, '저장된 항목', { terms: '저장 항목', analyzer: KIWI_ANALYZER_ID });
  const stale = insert(db, '배포 절차', { terms: '배포', analyzer: BASIC_ANALYZER_ID });
  const fresh = insert(db, '새 항목');
  const tokenizer = fakeTokenizer();
  const h = harness(db, { tokenizer });
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  const states = h.states();
  assert.deepEqual(states.map((s) => s.state), ['loading', 'indexing', 'indexing', 'ready']);
  assert.deepEqual(states[1].progress, { done: 0, total: 2 });
  assert.deepEqual(states[2].progress, { done: 2, total: 2 });
  assert.ok(states.every((s) => s.analyzer === 'kiwi' && s.reason === null));
  assert.ok(!tokenizer.calls.some((text) => text.includes('저장된')), 'an item already analyzed by the active analyzer is not analyzed again');
  assert.deepEqual(terms(db, stored), { search_terms: '저장 항목', search_analyzer: KIWI_ANALYZER_ID });
  // FR-MEM-020 AC-3: an item the basic analyzer made is analyzed again by Kiwi.
  assert.deepEqual(terms(db, stale), { search_terms: '배포 절차', search_analyzer: KIWI_ANALYZER_ID });
  assert.deepEqual(terms(db, fresh), { search_terms: '새 항목', search_analyzer: KIWI_ANALYZER_ID });
  assert.deepEqual((await h.search('저장')).hits.map((hit) => hit.id), [stored], 'stored terms are searchable');
  assert.deepEqual((await h.search('절차')).hits.map((hit) => hit.id), [stale]);
});

test('FR-MEM-019 AC-7: with nothing to re-analyze the worker goes from loading straight to ready', async () => {
  const db = await memoryDb();
  insert(db, '하나', { terms: '하나', analyzer: KIWI_ANALYZER_ID });
  const h = harness(db);
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  assert.deepEqual(h.states().map((s) => s.state), ['loading', 'ready']);
});

test('FR-MEM-020 AC-1: when Kiwi fails to load the worker indexes with the basic analyzer and reports why', async () => {
  const db = await memoryDb();
  const id = insert(db, '포트를 바꿨다');
  const h = harness(db, { kiwiFails: 'Aborted(missing nounchr.mdl)' });
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  const ready = h.states().at(-1)!;
  assert.equal(ready.state, 'ready');
  assert.equal(ready.analyzer, 'basic');
  assert.match(String(ready.reason), /nounchr\.mdl/);
  assert.deepEqual(terms(db, id), { search_terms: '포트를 포트 바꿨다', search_analyzer: BASIC_ANALYZER_ID });
  assert.deepEqual((await h.search('포트')).hits.map((hit) => hit.id), [id]);
});

test('FR-MEM-020 AC-1: without Kiwi bytes the main thread\'s reason is reported with the basic analyzer', async () => {
  const db = await memoryDb();
  const h = harness(db);
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: null, kiwiUnavailableReason: 'missing model file cong.mdl' });
  assert.deepEqual(h.states().map((s) => [s.state, s.analyzer, s.reason]), [['loading', 'basic', 'missing model file cong.mdl'], ['ready', 'basic', 'missing model file cong.mdl']]);
});

test('FR-MEM-019 AC-8: the index writes only search_terms and search_analyzer', async () => {
  const db = await memoryDb();
  insert(db, '첫째 항목');
  insert(db, '둘째', { workspaceId: 'ws-1' });
  const others = 'id, scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias, created_at, updated_at, updated_by_session_key';
  const before = db.prepare(`SELECT ${others} FROM memory_items ORDER BY id`).all();
  const roles = db.prepare('SELECT count(*) AS n FROM role_registry').get();
  const h = harness(db);
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  await h.send({ type: 'changed', corpus: 'memory', id: 1 });
  assert.deepEqual(db.prepare(`SELECT ${others} FROM memory_items ORDER BY id`).all(), before);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM role_registry').get(), roles);
});

test('FR-MEM-019 AC-3 AC-4 AC-5 AC-10: changes are applied in the order they arrive, before a later search', async () => {
  const db = await memoryDb();
  const h = harness(db);
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  const id = insert(db, '사과 이야기');
  await h.send({ type: 'changed', corpus: 'memory', id });
  assert.deepEqual((await h.search('사과')).hits.map((hit) => hit.id), [id]);
  setContent(db, id, '배 이야기');
  await h.send({ type: 'changed', corpus: 'memory', id });
  assert.equal((await h.search('사과')).total, 0, 'the old words no longer find a patched item');
  assert.deepEqual((await h.search('배')).hits.map((hit) => hit.id), [id]);
  db.prepare('DELETE FROM memory_items WHERE id = ?').run(id);
  await h.send({ type: 'removed', corpus: 'memory', id });
  assert.equal((await h.search('이야기')).total, 0);
  // A write of one item never changes the state.
  assert.deepEqual(h.states().map((s) => s.state), ['loading', 'ready']);
});

test('FR-MEM-019 AC-6: when an item changes while it is being analyzed, the stale result is not written and the new content is analyzed', async () => {
  const db = await memoryDb();
  const id = insert(db, '옛날 내용');
  let raced = false;
  const tokenizer = fakeTokenizer((text) => {
    if (!raced && text.includes('옛날')) {
      raced = true;
      setContent(db, id, '새로운 내용');
    }
  });
  const h = harness(db, { tokenizer });
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  assert.equal(raced, true);
  assert.deepEqual(terms(db, id), { search_terms: '새로운 내용', search_analyzer: KIWI_ANALYZER_ID });
  assert.equal((await h.search('옛날')).total, 0);
  assert.deepEqual((await h.search('새로운')).hits.map((hit) => hit.id), [id]);
});

test('FR-MEM-018 AC-9: a query that yields no terms finds nothing', async () => {
  const db = await memoryDb();
  insert(db, '!!! 를');
  const h = harness(db);
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  assert.deepEqual(await h.search('!!!'), { type: 'searched', corpus: 'memory', requestId: 1, total: 0, hits: [] });
});

test('PERF-MEM-002 AC-6: re-analysis writes at most 50 items per transaction', async () => {
  const db = await memoryDb();
  for (let i = 0; i < 120; i += 1) insert(db, `항목 ${i}`);
  const batches: number[] = [];
  const h = harness(db, {
    store: (store) => ({ ...store, writeTerms: (rows) => { batches.push(rows.length); return store.writeTerms(rows); } }),
  });
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  assert.deepEqual(batches, [50, 50, 20]);
  const progress = h.states().filter((s) => s.state === 'indexing').map((s) => s.progress);
  assert.deepEqual(progress, [{ done: 0, total: 120 }, { done: 50, total: 120 }, { done: 100, total: 120 }, { done: 120, total: 120 }]);
});

test('FR-MEM-020 AC-7: a store that cannot be opened is reported as fatal', async () => {
  const messages: FromSearchWorker[] = [];
  const core = createSearchWorkerCore({
    openStore: () => { throw new Error('SQLITE_CANTOPEN'); },
    loadKiwi: async () => fakeTokenizer(),
    post: (message) => messages.push(message),
  });
  await core.receive({ type: 'init', corpus: 'memory', dbPath: '/nowhere/memory.db', kiwi: null, kiwiUnavailableReason: 'x' });
  assert.deepEqual(messages, [{ type: 'fatal', corpus: 'memory', message: 'SQLITE_CANTOPEN' }]);
});

test('FR-MEM-019 AC-1: stored terms keep their order and repeats', async () => {
  const db = await memoryDb();
  const id = insert(db, 'deploy 배포 deploys');
  const h = harness(db);
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: null, kiwiUnavailableReason: 'none' });
  assert.equal(terms(db, id).search_terms, 'deploi deploi 배포');
});

test('FR-MEM-020 AC-9: a change the worker cannot apply leaves the queue working, the item out of the index and its terms NULL', async () => {
  const db = await memoryDb();
  const id = insert(db, '사과 이야기');
  let broken = false;
  const h = harness(db, {
    store: (store) => ({ ...store, item: (itemId) => { if (broken) throw new Error('SQLITE_BUSY: database is locked'); return store.item(itemId); } }),
  });
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  assert.deepEqual((await h.search('사과')).hits.map((hit) => hit.id), [id]);
  // The main thread writes the new content with NULL terms (FR-MEM-019 AC-2), then the worker fails to refresh it.
  setContent(db, id, '배 이야기');
  broken = true;
  await h.send({ type: 'changed', corpus: 'memory', id });
  broken = false;
  assert.equal((await h.search('사과')).total, 0, 'the old terms of an item that could not be refreshed are not served');
  assert.deepEqual(terms(db, id), { search_terms: null, search_analyzer: null }, 'its terms stay NULL');
  assert.equal((await h.search('없는말')).type, 'searched', 'later requests are still answered');
  // The next worker start analyzes it again (FR-MEM-019 AC-7).
  const next = harness(db);
  await next.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  assert.deepEqual((await next.search('배')).hits.map((hit) => hit.id), [id]);
});

test('FR-MEM-017 AC-7: items analyzed by the previous rules version are analyzed again', async () => {
  const db = await memoryDb();
  const id = insert(db, 'Привет 서버', { terms: '서버', analyzer: 'kiwi-0.25.0/1' });
  const h = harness(db);
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  assert.deepEqual(terms(db, id), { search_terms: 'привет 서버', search_analyzer: KIWI_ANALYZER_ID });
  assert.deepEqual((await h.search('Привет')).hits.map((hit) => hit.id), [id]);
});

test('FR-DEC-027 AC-1: a locate message answers, for each text, the offset of its first term that is a term of the analyzed query', async () => {
  const db = await memoryDb();
  const h = harness(db);
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  await h.send({ type: 'locate', corpus: 'memory', requestId: 7, query: '결정', texts: ['회의 결정', 'nothing here', '결정'] });
  const reply = h.messages.find((m) => m.type === 'located');
  assert.equal(JSON.stringify(reply), JSON.stringify({ type: 'located', corpus: 'memory', requestId: 7, offsets: [3, null, 0] }));
  await h.send({ type: 'locate', corpus: 'decision', requestId: 8, query: '결정', texts: ['결정'] });
  assert.equal(h.messages.some((m) => m.type === 'searchFailed' && m.requestId === 8), true, 'a corpus that is not loaded fails the request');
});
