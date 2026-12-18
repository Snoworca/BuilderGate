// FR-DEC-024 AC-4 AC-5: the search worker core serves the memory and the decision corpus with one Kiwi, each corpus with
// its own BM25 index and store. memory.db and decisions.db are real; only Kiwi is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDatabase } from '../memoryDatabase.js';
import { openDecisionDatabase } from '../../decision/decisionDatabase.js';
import type { SqliteDatabase } from '../../../utils/nodeSqlite.js';
import { createSearchWorkerCore, REANALYSIS_BATCH } from './searchWorkerCore.js';
import { DecisionCorpusSearch, MemorySearch, RECALL_READY_WAIT_MS, SearchHost, type SearchWorkerPort } from './MemorySearch.js';
import { SEARCH_TABLES, createSqliteSearchStore } from './searchStore.js';
import { BASIC_ANALYZER_ID, KIWI_ANALYZER_ID, type KoreanTokenizer } from './searchAnalyzer.js';
import type { FromSearchWorker, KiwiBytes, SearchCorpus, ToSearchWorker } from './searchProtocol.js';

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

function harness(dbs: Record<SearchCorpus, SqliteDatabase>, yieldNow?: () => Promise<void>) {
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
    yieldNow,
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

/** A yield between re-analysis batches that can be held, so a test sees the worker in the middle of an init. */
function holdableYield() {
  const held: Array<() => void> = [];
  let hold = false;
  return {
    yieldNow: () => new Promise<void>((resolve) => { if (hold) held.push(resolve); else setImmediate(resolve); }),
    hold() { hold = true; },
    held: () => held.length,
    release() { hold = false; for (const resume of held.splice(0)) resume(); },
  };
}

const ticks = async (n = 20) => { for (let i = 0; i < n; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };

test('FR-MEM-019 AC-10 FR-DEC-024 AC-5: while one corpus is being indexed, a search and a locate of the other, ready corpus are answered; the indexing corpus\'s own search waits for its init', async () => {
  const memory = await memoryDb();
  const decisions = await decisionsDb();
  const memoryId = memoryItem(memory, '배포 절차 메모');
  for (let i = 0; i < 120; i += 1) decisionPart(decisions, 'DR-' + i, 'title', '결정 ' + i, null);
  const gate = holdableYield();
  const h = harness({ memory, decision: decisions }, gate.yieldNow);
  await h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  gate.hold();
  void h.send({ type: 'init', corpus: 'decision', dbPath: ':memory:', kiwi: null, kiwiUnavailableReason: null });
  await ticks();
  assert.equal(gate.held(), 1, 'the decision init is between two re-analysis batches');
  void h.send({ type: 'search', corpus: 'memory', requestId: 1, query: '배포', scopeKeys: [''], limit: 10 });
  void h.send({ type: 'locate', corpus: 'memory', requestId: 2, query: '절차', texts: ['배포 절차'] });
  void h.send({ type: 'search', corpus: 'decision', requestId: 3, query: '결정', scopeKeys: [''], limit: 10 });
  await ticks();
  const answered = () => h.messages.filter((m) => m.type === 'searched' || m.type === 'located').map((m) => m.corpus + ':' + m.type + ':' + ('requestId' in m ? m.requestId : '')).join(',');
  assert.equal(answered(), 'memory:searched:1,memory:located:2', 'the ready memory corpus answers while the decision corpus indexes; the decision search waits');
  const searched = h.messages.find((m) => m.type === 'searched' && m.requestId === 1) as Extract<FromSearchWorker, { type: 'searched' }>;
  assert.equal(JSON.stringify(searched.hits.map((hit) => hit.id)), JSON.stringify([memoryId]));
  gate.release();
  await ticks(40);
  assert.equal(answered(), 'memory:searched:1,memory:located:2,decision:searched:3', 'the decision search is answered after its own init');
  const decisionReply = h.messages.find((m) => m.type === 'searched' && m.requestId === 3) as Extract<FromSearchWorker, { type: 'searched' }>;
  assert.equal(decisionReply.total, 120, 'the decision search ran on the finished index');
});

test('FR-MEM-020 AC-8 FR-DEC-024 AC-5: the inits of the two corpora still run one after the other, and Kiwi loads once', async () => {
  const memory = await memoryDb();
  const decisions = await decisionsDb();
  for (let i = 0; i < REANALYSIS_BATCH + 10; i += 1) memoryItem(memory, '메모 ' + i);
  decisionPart(decisions, 'DR-1', 'title', '결정', null);
  const gate = holdableYield();
  gate.hold();
  const h = harness({ memory, decision: decisions }, gate.yieldNow);
  void h.send({ type: 'init', corpus: 'memory', dbPath: ':memory:', kiwi: KIWI, kiwiUnavailableReason: null });
  void h.send({ type: 'init', corpus: 'decision', dbPath: ':memory:', kiwi: null, kiwiUnavailableReason: null });
  await ticks();
  const states = () => h.messages.filter((m): m is Extract<FromSearchWorker, { type: 'state' }> => m.type === 'state').map((s) => s.corpus + ':' + s.state).join(',');
  assert.equal(states(), 'memory:loading,memory:indexing,memory:indexing', 'the decision init waits for the memory init');
  gate.release();
  await ticks(40);
  gate.release();
  await ticks(40);
  assert.equal(states(), 'memory:loading,memory:indexing,memory:indexing,memory:indexing,memory:ready,decision:loading,decision:indexing,decision:indexing,decision:ready');
  assert.equal(h.kiwiLoads(), 1);
});

/** The host and the client corpora over the real worker core, on a fake clock, with Kiwi absent (the basic analyzer). */
function hostOverCore(dbs: Record<SearchCorpus, SqliteDatabase>, yieldNow: () => Promise<void>) {
  let clock = 0;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const setTimer = (fn: () => void, ms: number) => {
    const timer = { at: clock + ms, fn, live: true };
    timers.push(timer);
    return () => { timer.live = false; };
  };
  const startWorker = (): SearchWorkerPort => {
    let listener: (message: FromSearchWorker) => void = () => undefined;
    const core = createSearchWorkerCore({
      openStore: (_dbPath, corpus) => createSqliteSearchStore(dbs[corpus], SEARCH_TABLES[corpus]),
      loadKiwi: async () => tokenizer,
      post: (message) => listener(message),
      yieldNow,
    });
    return {
      post: (message: ToSearchWorker) => { void core.receive(message); },
      onMessage: (next) => { listener = next; },
      onExit: () => undefined,
      terminate: async () => undefined,
    };
  };
  const host = new SearchHost({ startWorker, loadKiwiBytes: async () => ({ ok: false, reason: 'no model in this test' }), kiwiAvailable: () => false, setTimer });
  const countStale = (analyzerId: string) => Number((dbs.memory.prepare('SELECT count(*) AS n FROM memory_items WHERE search_analyzer IS NOT ? OR search_terms IS NULL').get(analyzerId) as Row).n);
  const memory = new MemorySearch({ host, dbPath: ':memory:', countStale, now: () => new Date(clock), setTimer, publish: () => undefined });
  const decision = new DecisionCorpusSearch(host, ':memory:');
  return {
    memory,
    decision,
    async advance(ms: number) {
      const until = clock + ms;
      for (;;) {
        await ticks();
        const due = timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        clock = due.at;
        due.live = false;
        due.fn();
      }
      clock = until;
      await ticks();
    },
  };
}

test('FR-MEM-020 AC-5 FR-DEC-024 AC-5: a recall with the memory index ready is answered from the index within 5 s while the decision corpus is being indexed', async () => {
  const memory = await memoryDb();
  const decisions = await decisionsDb();
  memoryItem(memory, '배포 메모');
  for (let i = 0; i < 120; i += 1) decisionPart(decisions, 'DR-' + i, 'title', '결정 ' + i, null);
  const gate = holdableYield();
  const r = hostOverCore({ memory, decision: decisions }, gate.yieldNow);
  r.memory.touch();
  await r.advance(0);
  assert.equal(r.memory.status().state, 'ready');
  assert.equal((await r.memory.search('배포', [''], 10)).mode, 'bm25');
  gate.hold();
  r.decision.boot((analyzerId) => (analyzerId === BASIC_ANALYZER_ID ? 120 : 0));
  await r.advance(0);
  assert.equal(gate.held(), 1, 'the decision corpus is between two re-analysis batches');
  let mode = 'unanswered';
  const recall = r.memory.search('배포', [''], 10).then((outcome) => { mode = outcome.mode; });
  await r.advance(RECALL_READY_WAIT_MS);
  const whileIndexing = mode;
  gate.release();
  await r.advance(0);
  await recall;
  assert.equal(whileIndexing, 'bm25', 'the ready memory index answers while the decision corpus indexes');
});

test('FR-DEC-024 AC-5 AC-6: a decision search with its index ready is answered while the memory corpus is being indexed', async () => {
  const memory = await memoryDb();
  const decisions = await decisionsDb();
  for (let i = 0; i < 120; i += 1) memoryItem(memory, '배포 메모 ' + i);
  decisionPart(decisions, 'DR-1', 'title', '결정 배포', null);
  const gate = holdableYield();
  const r = hostOverCore({ memory, decision: decisions }, gate.yieldNow);
  r.decision.boot(() => 1);
  await r.advance(0);
  assert.equal((await r.decision.search('배포', [''], 10)).mode, 'index');
  gate.hold();
  r.memory.boot();
  await r.advance(0);
  assert.equal(gate.held(), 1, 'the memory corpus is between two re-analysis batches');
  let mode = 'unanswered';
  const pending = r.decision.search('배포', [''], 10).then((outcome) => { mode = outcome.mode; });
  await r.advance(RECALL_READY_WAIT_MS);
  const whileIndexing = mode;
  gate.release();
  await r.advance(0);
  await pending;
  assert.equal(whileIndexing, 'index', 'the ready decision index answers while the memory corpus indexes');
});
