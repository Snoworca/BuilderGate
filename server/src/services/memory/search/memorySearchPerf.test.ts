// PERF-MEM-002 and PERF-MEM-001 AC-2 with the real Kiwi worker over 20,000 items of about 100
// characters. Heavy (about 1 GB of memory and a minute): run it on its own, one at a time:
//   cd server && npx tsx --test --test-concurrency=1 src/services/memory/search/memorySearchPerf.test.ts
// The numbers are printed (MEASURED ...) so a run can be compared with the requirement's measurements.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import vm from 'node:vm';
import express from 'express';
import { withLocalHttpServer } from '../../../testing/localHttpTestServer.js';
import { openMemoryDatabase } from '../memoryDatabase.js';
import { MemoryService } from '../MemoryService.js';
import { inTransaction, type SqliteDatabase } from '../../../utils/nodeSqlite.js';
import { MemorySearch, type SearchStatus } from './MemorySearch.js';
import { readKiwiBytes } from './searchAssets.js';
import { startSearchWorker } from './searchWorkerHost.js';
import { prepareRealAssets, waitForState } from './memorySearchTestSupport.js';

type Rec = Record<string, any>;

const ITEMS = 20_000;
const KO = ['기억', '데몬', '포트', '검증', '세션', '저장소', '도구', '운영', '배포', '설정', '조사', '결정', '서버', '빌드', '테스트', '작업공간', '편집기', '터미널'];
const JO = ['을', '를', '은', '는', '이', '가', '에서', '으로', '로', '와', '의'];
const VB = ['바꿨다', '정리했다', '확인했다', '만들었다', '실행한다', '고쳤다', '남겼다', '지웠다'];
const EN = ['deploy', 'server', 'build', 'release', 'agent', 'memory', 'session', 'config', 'test', 'review', 'deploys', 'running', 'leadSessionKey', 'buildergate.memory.recall', 'FR-MEM-003'];

function seed(db: SqliteDatabase): number {
  let state = 12345;
  const rnd = (n: number) => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state % n; };
  const sentence = () => `${KO[rnd(KO.length)]}${JO[rnd(JO.length)]} ${EN[rnd(EN.length)]} ${KO[rnd(KO.length)]}${JO[rnd(JO.length)]} ${VB[rnd(VB.length)]}.`;
  const insert = db.prepare(`INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key,
    author_alias, created_at, updated_at, updated_by_session_key) VALUES (?, ?, ?, ?, ?, 'key-a', 'A', ?, ?, 'key-a')`);
  let chars = 0;
  inTransaction(db, () => {
    for (let index = 0; index < ITEMS; index += 1) {
      let content = String(index);
      for (let k = 3 + rnd(3); k > 0; k -= 1) content += ` ${sentence()}`;
      chars += content.length;
      const at = new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();
      const global = index % 2 === 0;
      insert.run(global ? 'global' : 'workspace', global ? '' : 'ws-1', content, content.length, crypto.createHash('sha256').update(content).digest('hex'), at, at);
    }
  });
  return chars / ITEMS;
}

interface LoopDelay { p99: number; max: number }
const ms = (ns: number) => Math.round(ns / 1e4) / 100;
const pct = (values: number[], p: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]; };
/** RSS after a full collection, so garbage the test itself made does not count as memory the worker kept. */
const rssMb = () => {
  v8.setFlagsFromString('--expose_gc');
  (vm.runInNewContext('gc') as () => void)();
  return Math.round(process.memoryUsage().rss / 1048576);
};
const report = (label: string, value: unknown) => console.log(`MEASURED node ${process.version} ${label}: ${JSON.stringify(value)}`);

async function measureLoop<T>(body: () => Promise<T>): Promise<{ result: T; delay: LoopDelay }> {
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  try {
    const result = await body();
    return { result, delay: { p99: ms(histogram.percentile(99)), max: ms(histogram.max) } };
  } finally {
    histogram.disable();
  }
}

function assertLoop(label: string, delay: LoopDelay): void {
  report(`loop delay ${label}`, delay);
  assert.ok(delay.p99 <= 10, `${label}: p99 ${delay.p99} ms`);
  assert.ok(delay.max <= 50, `${label}: max ${delay.max} ms`);
}

let dir = '';
let file = '';
let db: SqliteDatabase;
let search: MemorySearch;
let memory: MemoryService;
const published: Array<{ at: number; status: SearchStatus }> = [];

before(async () => {
  const assets = prepareRealAssets();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-memory-perf-'));
  file = path.join(dir, 'memory.db');
  const opened = await openMemoryDatabase(file);
  db = (opened as { db: SqliteDatabase }).db;
  report('average item characters', Math.round(seed(db)));
  search = new MemorySearch({
    dbPath: file,
    startWorker: () => startSearchWorker(assets.workerFile),
    loadKiwiBytes: () => readKiwiBytes(assets),
    kiwiAvailable: () => true,
    countStale: () => 0,
    now: () => new Date(),
    setTimer: (fn, delay) => { const timer = setTimeout(fn, delay); timer.unref(); return () => clearTimeout(timer); },
    publish: (status) => published.push({ at: performance.now(), status }),
  });
  memory = new MemoryService({ db, now: () => new Date(), tabOf: () => ({ workspaceId: 'ws-1', alias: 'A' }), workspaceExists: () => true, search });
});

after(async () => {
  await search.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function healthTimes(get: () => Promise<void>, count: number, gapMs: number): Promise<number[]> {
  const times: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const started = performance.now();
    await get();
    times.push(performance.now() - started);
    await new Promise((resolve) => setTimeout(resolve, gapMs));
  }
  return times;
}

const rss: Record<string, number> = {};

test('PERF-MEM-002 AC-1 AC-2 AC-4 AC-5: Kiwi start-up and the full re-analysis of 20,000 items leave the event loop and /health alone', async () => {
  const app = express();
  app.get('/health', (_req, res) => { res.json({ status: 'ok' }); });
  await withLocalHttpServer(app, async (fixture) => {
    const get = async () => { const response = await fixture.request({ method: 'GET', path: '/health', headers: {} }); assert.equal(response.statusCode, 200); };
    const idle = await healthTimes(get, 100, 5);
    rss.beforeWorker = rssMb();
    const started = performance.now();
    const init = await measureLoop(async () => {
      search.touch();
      for (;;) {
        const { state } = search.status();
        if (state === 'indexing' || state === 'ready' || state === 'failed') return state;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });
    assert.equal(init.result, 'indexing');
    report('worker start to indexing ms', Math.round(performance.now() - started));
    assertLoop('(a) Kiwi initialization', init.delay);
    const reanalysisStarted = performance.now();
    const reanalysis = await measureLoop(async () => {
      const busy = await healthTimes(get, 100, 50);
      await waitForState(() => search.status(), 'ready', 120_000);
      return busy;
    });
    const seconds = (performance.now() - reanalysisStarted) / 1000;
    rss.workerReady = rssMb();
    report('full re-analysis seconds', Math.round(seconds * 10) / 10);
    assertLoop('(b) re-analysis', reanalysis.delay);
    const idleP95 = pct(idle, 0.95);
    const busyP95 = pct(reanalysis.result, 0.95);
    report('/health p95 ms idle vs during re-analysis', { idle: Math.round(idleP95 * 100) / 100, busy: Math.round(busyP95 * 100) / 100 });
    assert.ok(busyP95 - idleP95 <= 10, `/health p95 grew by ${(busyP95 - idleP95).toFixed(2)} ms`);
    assert.ok(seconds <= 60, `re-analysis took ${seconds.toFixed(1)} s`);
    report('rss MB', { beforeWorker: rss.beforeWorker, workerReady: rss.workerReady });
    assert.ok(rss.workerReady - rss.beforeWorker <= 800, `the worker added ${rss.workerReady - rss.beforeWorker} MB`);
  });
});

test('PERF-MEM-001 AC-2 / PERF-MEM-002 AC-1(d): 100 BM25 recalls per query stay within 50 ms at p95 without blocking', async () => {
  for (const query of ['기억 데몬 deploy 없는말', '서버 빌드 테스트 운영 설정 조사']) {
    const { result: times, delay } = await measureLoop(async () => {
      const spent: number[] = [];
      for (let run = 0; run < 100; run += 1) {
        const started = performance.now();
        const answer = await memory.recall('key-a', { query }) as Rec;
        spent.push(performance.now() - started);
        assert.equal(answer.search.mode, 'bm25');
      }
      return spent;
    });
    const p95 = pct(times, 0.95);
    report(`recall p50/p95 ms "${query}"`, [Math.round(pct(times, 0.5) * 100) / 100, Math.round(p95 * 100) / 100]);
    assert.ok(p95 <= 50, `p95 ${p95.toFixed(2)} ms`);
    assertLoop(`(d) recall "${query}"`, delay);
  }
});

test('PERF-MEM-002 AC-5: ending the worker gives its memory back', async () => {
  search.setEnabled(false);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    rss.afterWorker = rssMb();
    report('rss MB after the worker ended', { beforeWorker: rss.beforeWorker, afterWorker: rss.afterWorker });
    // PERF-MEM-002 AC-5: at most 300 MB above the RSS before the worker, every reading taken after a full gc.
    assert.ok(rss.afterWorker - rss.beforeWorker <= 300, `${rss.afterWorker - rss.beforeWorker} MB more than before the worker`);
  } finally {
    search.setEnabled(true);
  }
});

test('PERF-MEM-002 AC-1(c) AC-3: with 20,000 analyzed items the worker is ready within 5 s and loading does not block', async () => {
  const started = performance.now();
  const { delay } = await measureLoop(async () => {
    search.touch();
    await waitForState(() => search.status(), 'ready', 30_000);
  });
  const seconds = (performance.now() - started) / 1000;
  report('start to ready with stored terms seconds', Math.round(seconds * 100) / 100);
  assert.ok(!published.slice(-3).some((entry) => entry.status.state === 'indexing'), 'nothing was analyzed again');
  assertLoop('(a+c) initialization and loading', delay);
  assert.ok(seconds <= 5, `${seconds.toFixed(2)} s`);
});

test('PERF-MEM-002 AC-6: while 20,000 items are re-analyzed, 100 remember calls finish within 50 ms at p99', async () => {
  search.setEnabled(false);
  db.exec('UPDATE memory_items SET search_terms = NULL, search_analyzer = NULL');
  search.setEnabled(true);
  search.touch();
  await waitForState(() => search.status(), 'indexing', 30_000);
  const times: number[] = [];
  for (let i = 0; i < 100; i += 1) {
    const started = performance.now();
    const answer = memory.remember('key-a', { content: `perf remember ${i} ${crypto.randomUUID()}`, scope: 'workspace', workspaceId: 'ws-2' }) as Rec;
    times.push(performance.now() - started);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const p99 = pct(times, 0.99);
  report('remember p50/p99 ms during re-analysis', [Math.round(pct(times, 0.5) * 100) / 100, Math.round(p99 * 100) / 100]);
  assert.equal(search.status().state, 'indexing', 'the calls ran while the re-analysis was going on');
  assert.ok(p99 <= 50, `p99 ${p99.toFixed(2)} ms`);
  await waitForState(() => search.status(), 'ready', 120_000);
});
