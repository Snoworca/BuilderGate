// PERF-MEM-001: recall over 20,000 items with a four-word query, p95 of 100 runs within 50 ms.
// Rows are inserted directly: the per-scope limit (FR-MEM-002) would stop remember long before 20,000.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { openMemoryDatabase } from './memoryDatabase.js';
import { inTransaction, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import { MemoryService } from './MemoryService.js';

const KO = ['기억', '데몬', '포트', '검증', '세션', '저장소', '도구', '운영', '배포', '설정', '조사', '결정'];
const EN = ['deploy', 'server', 'build', 'release', 'agent', 'memory', 'session', 'config', 'test', 'review'];

function seed(db: SqliteDatabase, count: number): void {
  const insert = db.prepare(`INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key,
    author_alias, created_at, updated_at, updated_by_session_key) VALUES (?, ?, ?, ?, ?, 'key-a', 'A', ?, ?, 'key-a')`);
  inTransaction(db, () => {
    for (let index = 0; index < count; index += 1) {
      const pick = (list: string[], salt: number) => list[(index * 7 + salt * 13) % list.length];
      const content = `${index} ${pick(KO, 1)}을 ${pick(EN, 2)} ${pick(KO, 3)}는 ${pick(EN, 4)} note ${'x'.repeat(index % 200)}`;
      const at = new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();
      const global = index % 2 === 0;
      insert.run(global ? 'global' : 'workspace', global ? '' : 'ws-1', content, content.length,
        crypto.createHash('sha256').update(content).digest('hex'), at, at);
    }
  });
}

test('PERF-MEM-001 AC-1: p95 of 100 four-word recalls over 20,000 items is at most 50 ms', async () => {
  const opened = await openMemoryDatabase(':memory:');
  assert.equal(opened.ok, true);
  const db = (opened as { db: SqliteDatabase }).db;
  try {
    seed(db, 20_000);
    const memory = new MemoryService({
      db,
      now: () => new Date(),
      tabOf: () => ({ workspaceId: 'ws-1', alias: 'A' }),
      workspaceExists: () => true,
    });
    const times: number[] = [];
    for (let run = 0; run < 100; run += 1) {
      const started = performance.now();
      const answer = await memory.recall('key-a', { query: '기억 데몬 deploy 없는말' });
      times.push(performance.now() - started);
      assert.equal(answer.ok, true);
    }
    times.sort((a, b) => a - b);
    const p95 = times[94];
    console.log(`PERF-MEM-001 node ${process.version}: p50 ${times[49].toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);
    assert.ok(p95 <= 50, `p95 ${p95.toFixed(2)} ms`);
  } finally {
    db.close();
  }
});
