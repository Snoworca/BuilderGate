// FR-MEM-018 AC-1 AC-2 and FR-MEM-019 AC-5: the in-memory BM25 index of the search worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Bm25Index } from './bm25Index.js';

const AT = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

function threeItems(): Bm25Index {
  const index = new Bm25Index();
  index.put({ id: 1, scopeKey: '', updatedAt: AT(1), terms: ['deploy', 'deploy', 'server'] });
  index.put({ id: 2, scopeKey: '', updatedAt: AT(2), terms: ['deploy', 'port'] });
  index.put({ id: 3, scopeKey: '', updatedAt: AT(3), terms: ['port', 'port', 'port', 'key'] });
  return index;
}

test('FR-MEM-018 AC-1: scores match a hand calculation to six decimals (tf 2, dl counts repeats)', () => {
  const index = threeItems();
  // N = 3, avgdl = (3 + 2 + 4) / 3 = 3, k1 = 1.2, b = 0.75.
  // deploy: df 2, IDF = ln(1 + 1.5 / 2.5) = ln 1.6 = 0.4700036.
  //   item 1: tf 2, dl 3 -> 2 * 2.2 / (2 + 1.2 * (0.25 + 0.75 * 3 / 3)) = 1.375     -> 0.646255
  //   item 2: tf 1, dl 2 -> 2.2 / (1 + 1.2 * (0.25 + 0.75 * 2 / 3)) = 1.1578947    -> 0.544215
  // key: df 1, IDF = ln(1 + 2.5 / 1.5) = 0.9808293; item 3: tf 1, dl 4 -> 2.2 / 2.5 = 0.88 -> 0.863130
  const result = index.search(['deploy', 'key'], [''], 10);
  assert.deepEqual(result.hits.map((hit) => [hit.id, hit.score.toFixed(6)]), [[3, '0.863130'], [1, '0.646255'], [2, '0.544215']]);
  assert.equal(result.total, 3);
});

test('FR-MEM-018 AC-2: only items scoring above zero count; ties go to the most recent update, then the larger id', () => {
  const index = new Bm25Index();
  index.put({ id: 1, scopeKey: '', updatedAt: AT(5), terms: ['alpha'] });
  index.put({ id: 2, scopeKey: '', updatedAt: AT(9), terms: ['alpha'] });
  index.put({ id: 3, scopeKey: '', updatedAt: AT(9), terms: ['alpha'] });
  index.put({ id: 4, scopeKey: '', updatedAt: AT(9), terms: ['beta'] });
  const result = index.search(['alpha'], [''], 2);
  assert.deepEqual(result.hits.map((hit) => hit.id), [3, 2]);
  assert.equal(result.total, 3, 'total counts every matching item, not only the returned ones');
  assert.deepEqual(index.search(['gamma'], [''], 10), { total: 0, hits: [] });
  assert.deepEqual(index.search([], [''], 10), { total: 0, hits: [] });
});

test('FR-MEM-018 AC-1: N, df and avgdl count only the requested scopes', () => {
  const index = new Bm25Index();
  index.put({ id: 1, scopeKey: '', updatedAt: AT(1), terms: ['deploy', 'x'] });
  index.put({ id: 2, scopeKey: 'ws-1', updatedAt: AT(2), terms: ['deploy'] });
  for (let id = 10; id < 20; id += 1) index.put({ id, scopeKey: 'ws-2', updatedAt: AT(id), terms: ['deploy', 'a', 'b', 'c'] });
  const alone = new Bm25Index();
  alone.put({ id: 1, scopeKey: '', updatedAt: AT(1), terms: ['deploy', 'x'] });
  alone.put({ id: 2, scopeKey: 'ws-1', updatedAt: AT(2), terms: ['deploy'] });
  assert.deepEqual(index.search(['deploy'], ['', 'ws-1'], 10), alone.search(['deploy'], ['', 'ws-1'], 10));
  assert.deepEqual(index.search(['deploy'], ['ws-1'], 10).hits.map((hit) => hit.id), [2]);
});

test('FR-MEM-019 AC-5: a removed item is gone from the results and from N, df and avgdl; put replaces an item', () => {
  const index = threeItems();
  index.put({ id: 9, scopeKey: '', updatedAt: AT(9), terms: ['deploy', 'zzz', 'zzz', 'zzz', 'zzz'] });
  index.remove(9);
  assert.deepEqual(index.search(['deploy', 'key'], [''], 10), threeItems().search(['deploy', 'key'], [''], 10));
  assert.equal(index.search(['zzz'], [''], 10).total, 0);
  index.put({ id: 2, scopeKey: '', updatedAt: AT(20), terms: ['other'] });
  assert.deepEqual(index.search(['deploy'], [''], 10).hits.map((hit) => hit.id), [1]);
  assert.deepEqual(index.search(['other'], [''], 10).hits.map((hit) => hit.id), [2]);
  index.remove(12345);
  assert.equal(index.size, 3);
});
