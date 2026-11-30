// #300 in MemoryService: recall answers by BM25 through the search port when the index is ready,
// by substring otherwise, always saying which (FR-MEM-020 AC-4 AC-6); writes hand the change to the
// index without waiting for analysis (FR-MEM-019 AC-2). The search port is a stand-in here;
// memorySearchWorker.test.ts runs the real worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDatabase } from './memoryDatabase.js';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { MemoryService, type MemorySearchPort } from './MemoryService.js';
import type { SearchOutcome } from './search/MemorySearch.js';

type Rec = Record<string, any>;

interface Calls {
  touch: number;
  changed: number[];
  removed: number[];
  searches: Array<{ query: string; scopeKeys: string[]; limit: number }>;
}

async function withSearch(answer: (query: string) => SearchOutcome, body: (memory: MemoryService, db: SqliteDatabase, calls: Calls) => Promise<void>): Promise<void> {
  const opened = await openMemoryDatabase(':memory:');
  const db = (opened as { db: SqliteDatabase }).db;
  const calls: Calls = { touch: 0, changed: [], removed: [], searches: [] };
  const search: MemorySearchPort = {
    touch: () => { calls.touch += 1; },
    changed: (id) => { calls.changed.push(id); },
    removed: (id) => { calls.removed.push(id); },
    search: async (query, scopeKeys, limit) => { calls.searches.push({ query, scopeKeys, limit }); return answer(query); },
    status: () => ({ state: 'ready', analyzer: 'kiwi', progress: null, since: '', busySince: null, busyElapsedMs: null, reason: null }),
  };
  let clock = Date.parse('2026-11-30T00:00:00.000Z');
  const memory = new MemoryService({
    db,
    now: () => new Date(clock++),
    tabOf: (key) => (key === 'key-a' ? { workspaceId: 'ws-1', alias: 'Alpha' } : undefined),
    workspaceExists: (id) => id === 'ws-1' || id === 'ws-2',
    search,
  });
  try {
    await body(memory, db, calls);
  } finally {
    db.close();
  }
}

const bm25 = (hits: Array<[number, number]>, total = hits.length): SearchOutcome =>
  ({ mode: 'bm25', total, hits: hits.map(([id, score]) => ({ id, score })), analyzer: 'kiwi', indexState: 'ready' });
const substring: SearchOutcome = { mode: 'substring', analyzer: 'kiwi', indexState: 'indexing' };

test('FR-MEM-018 / FR-MEM-020 AC-6: a ready index answers in BM25 order with its total and says so', async () => {
  await withSearch(() => bm25([[3, 2.5], [1, 1.1]], 7), async (memory, _db, calls) => {
    for (const content of ['하나', '둘', '셋']) memory.remember('key-a', { content, scope: 'global' });
    const answer = await memory.recall('key-a', { query: '찾기', limit: 2 }) as Rec;
    assert.deepEqual(answer.memories.map((item: Rec) => item.content), ['셋', '하나']);
    assert.equal(answer.total, 7);
    assert.equal(answer.truncated, true);
    assert.deepEqual(answer.search, { mode: 'bm25', analyzer: 'kiwi', indexState: 'ready' });
    assert.deepEqual(calls.searches, [{ query: '찾기', scopeKeys: ['', 'ws-1'], limit: 2 }]);
  });
});

test('FR-MEM-018 AC-1: the search port is asked for exactly the requested scopes', async () => {
  await withSearch(() => bm25([]), async (memory, _db, calls) => {
    await memory.recall('key-a', { query: 'q', scope: 'global' });
    await memory.recall('key-a', { query: 'q', scope: 'workspace' });
    await memory.recall('key-a', { query: 'q', scope: 'workspace', workspaceId: 'ws-2' });
    await memory.recall('nobody', { query: 'q' });
    assert.deepEqual(calls.searches.map((s) => s.scopeKeys), [[''], ['ws-1'], ['ws-2'], ['']]);
  });
});

test('FR-MEM-020 AC-4 AC-6: an index that is not ready answers by substring, and says so', async () => {
  await withSearch(() => substring, async (memory) => {
    memory.remember('key-a', { content: 'Prefer pnpm over npm', scope: 'global' });
    memory.remember('key-a', { content: '할인 1000', scope: 'global' });
    const answer = await memory.recall('key-a', { query: 'PNPM' }) as Rec;
    assert.deepEqual(answer.memories.map((item: Rec) => item.content), ['Prefer pnpm over npm']);
    assert.deepEqual(answer.search, { mode: 'substring', analyzer: 'kiwi', indexState: 'indexing' });
  });
});

test('FR-MEM-020 AC-6 / FR-MEM-003 AC-6: a recall with no query lists by recency without searching and still reports search', async () => {
  await withSearch(() => bm25([]), async (memory, _db, calls) => {
    memory.remember('key-a', { content: 'old', scope: 'global' });
    memory.remember('key-a', { content: 'new', scope: 'global' });
    for (const query of [undefined, '   ']) {
      const answer = await memory.recall('key-a', { query }) as Rec;
      assert.deepEqual(answer.memories.map((item: Rec) => item.content), ['new', 'old']);
      // #300 review L-6: no query means the most recent first, and the answer says so.
      assert.deepEqual(answer.search, { mode: 'recent', analyzer: 'kiwi', indexState: 'ready' });
    }
    assert.equal(calls.searches.length, 0);
  });
});

test('FR-MEM-019 AC-2: remember, patch and forget leave search_terms NULL, tell the index and do not wait for it', async () => {
  await withSearch(() => bm25([]), async (memory, db, calls) => {
    const saved = memory.remember('key-a', { content: '첫 내용', scope: 'global' }) as Rec;
    assert.equal(saved.ok, true, 'remember answers synchronously');
    const id = saved.memory.id;
    db.prepare("UPDATE memory_items SET search_terms = 'x', search_analyzer = 'kiwi-0.25.0/1' WHERE id = ?").run(id);
    assert.equal((memory.patch('key-a', { oldText: '첫', newText: '둘째' }) as Rec).ok, true);
    assert.deepEqual({ ...(db.prepare('SELECT search_terms, search_analyzer FROM memory_items WHERE id = ?').get(id) as Rec) }, { search_terms: null, search_analyzer: null });
    assert.equal((memory.forget('key-a', { id, confirm: true }) as Rec).ok, true);
    assert.deepEqual(calls.changed, [id, id]);
    assert.deepEqual(calls.removed, [id]);
  });
});

test('FR-MEM-019 AC-9: every memory tool call keeps the search worker alive', async () => {
  await withSearch(() => bm25([]), async (memory, _db, calls) => {
    memory.remember('key-a', { content: 'a', scope: 'global' });
    await memory.recall('key-a', {});
    memory.patch('key-a', { oldText: 'a', newText: 'b' });
    memory.forget('key-a', { id: 1, confirm: true });
    assert.equal(calls.touch, 4);
  });
});

test('FR-MEM-019 AC-5: a BM25 hit whose item is gone meanwhile is left out', async () => {
  await withSearch(() => bm25([[99, 3], [1, 1]]), async (memory) => {
    memory.remember('key-a', { content: 'kept', scope: 'global' });
    const answer = await memory.recall('key-a', { query: 'x' }) as Rec;
    assert.deepEqual(answer.memories.map((item: Rec) => item.id), [1]);
  });
});
