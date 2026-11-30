// #300 end to end with the real Kiwi on the real search worker: FR-MEM-017 (the terms Kiwi gives),
// FR-MEM-018 AC-3..AC-9 (what recall finds), FR-MEM-019 AC-1 AC-3..AC-5 (the stored terms and the
// index after writes) and CON-MEM-004 AC-6 (the bundled eval worker starts under tsx).
// Needs the model: run "npm --prefix server run memory-search:prepare" once. Without it the test
// fails and says so; it never skips.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openMemoryDatabase } from '../memoryDatabase.js';
import { MemoryService } from '../MemoryService.js';
import type { SqliteDatabase } from '../../../utils/nodeSqlite.js';
import { MemorySearch, type SearchStatus } from './MemorySearch.js';
import { readKiwiBytes, type MemorySearchAssets } from './searchAssets.js';
import { prepareRealAssets, waitForState } from './memorySearchTestSupport.js';
import { KIWI_ANALYZER_ID } from './searchAnalyzer.js';
import { startSearchWorker } from './searchWorkerHost.js';

type Rec = Record<string, any>;

let dir = '';
let realAssets: MemorySearchAssets;
let db: SqliteDatabase;
let search: MemorySearch;
let memory: MemoryService;
const published: SearchStatus[] = [];

before(async () => {
  const assets = prepareRealAssets();
  realAssets = assets;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-memory-kiwi-'));
  const file = path.join(dir, 'memory.db');
  const opened = await openMemoryDatabase(file);
  assert.equal(opened.ok, true);
  db = (opened as { db: SqliteDatabase }).db;
  search = new MemorySearch({
    dbPath: file,
    startWorker: () => startSearchWorker(assets.workerFile),
    loadKiwiBytes: () => readKiwiBytes(assets),
    kiwiAvailable: () => true,
    countStale: () => 0,
    now: () => new Date(),
    setTimer: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); return () => clearTimeout(timer); },
    publish: (status) => published.push(status),
  });
  let clock = Date.parse('2026-11-30T00:00:00.000Z');
  memory = new MemoryService({
    db,
    now: () => new Date(clock += 1000),
    tabOf: () => ({ workspaceId: 'ws-main', alias: 'A' }),
    workspaceExists: () => true,
    search,
  });
});

after(async () => {
  await search.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const save = (content: string, workspaceId = 'ws-main'): number => {
  const answer = memory.remember('key-a', { content, scope: 'workspace', workspaceId }) as Rec;
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.memory.id;
};
const find = async (query: string, workspaceId = 'ws-main'): Promise<Rec> => memory.recall('key-a', { query, scope: 'workspace', workspaceId }) as Promise<Rec>;
const ids = async (query: string, workspaceId = 'ws-main') => ((await find(query, workspaceId)).memories as Rec[]).map((item) => item.id);
const storedTerms = (id: number) => (db.prepare('SELECT search_terms FROM memory_items WHERE id = ?').get(id) as Rec).search_terms;

test('CON-MEM-004 AC-6 / FR-MEM-020 AC-6: the bundled worker starts with Kiwi and recall reports bm25 from kiwi', async () => {
  search.touch();
  const ready = await waitForState(() => search.status(), 'ready');
  assert.equal(ready.analyzer, 'kiwi');
  assert.equal(ready.reason, null);
  const answer = await find('아무거나');
  assert.deepEqual(answer.search, { mode: 'bm25', analyzer: 'kiwi', indexState: 'ready' });
});

test('FR-MEM-017 AC-2..AC-5 / FR-MEM-019 AC-1 AC-3: Kiwi terms are stored in order; a remembered item is found at once', async () => {
  const examples: Array<[string, string]> = [
    ['포트는 2222 로 바꿨다', '2222 포트 바꾸'],
    ['배포 절차를 정리했다', '배포 절차 정리'],
    ['포트를', '포트'],
    ['만들었다', '만들'],
    ['만든다', '만들'],
    ['buildergate.memory.recall 을 호출', 'buildergate.memory.recall builderg memori recal 호출'],
    ['pnpm을 실행', 'pnpm 실행'],
    ['FR-MEM-003', 'fr-mem-003 fr mem 003'],
  ];
  const saved = examples.map(([content]) => save(content, 'ws-terms'));
  // FR-MEM-019 AC-3: right after remember answered.
  assert.deepEqual(await ids('바꿨다', 'ws-terms'), [saved[0]]);
  for (const [index, [content, terms]] of examples.entries()) assert.equal(storedTerms(saved[index]), terms, content);
});

test('FR-MEM-018 AC-3 AC-4 AC-5 AC-7: particles, English stems, identifier parts and Korean verb stems are found', async () => {
  const port = save('포트는 2222 로 바꿨다', 'ws-find');
  const deploys = save('deploys the server', 'ws-find');
  const recall = save('buildergate.memory.recall 을 호출', 'ws-find');
  const lead = save('leadSessionKey 를 registry 에 남긴다', 'ws-find');
  const made = save('설정 파일을 만들었다', 'ws-find');
  const steps = save('배포 절차를 정리했다', 'ws-find');
  for (const query of ['포트를', '포트']) assert.ok((await ids(query, 'ws-find')).includes(port), query);
  for (const query of ['deploy', 'deploying']) assert.ok((await ids(query, 'ws-find')).includes(deploys), query);
  assert.ok((await ids('recall', 'ws-find')).includes(recall));
  for (const query of ['session key', 'lead']) assert.ok((await ids(query, 'ws-find')).includes(lead), query);
  assert.ok((await ids('만든다', 'ws-find')).includes(made));
  assert.ok((await ids('배포를 정리', 'ws-find')).includes(steps));
});

test('FR-MEM-018 AC-6: the whole identifier ranks above its scattered parts', async () => {
  const a = save('FR-MEM-003 AC-3 을 고쳤다', 'ws-ident');
  const b = save('FR 문서의 MEM 표에서 003 번을 봤다', 'ws-ident');
  assert.deepEqual(await ids('FR-MEM-003', 'ws-ident'), [a, b]);
});

test('FR-MEM-018 AC-8: the FR-MEM-003 AC-5 table holds on the BM25 path; "100%" does not find "1000"', async () => {
  const table = ['장기 기억 도구를 만든다', '사용자는 TCP 2002 운영 데몬을 절대 종료하지 말라고 했다',
    '이 저장소의 검증 포트는 2222 이다', 'Prefer pnpm over npm for this repository', '기억은 세션이 끝나도 남는다'].map((content) => save(content, 'ws-table'));
  const [one, two, three, four, five] = table;
  assert.deepEqual(await ids('도구', 'ws-table'), [one]);
  assert.deepEqual((await ids('기억', 'ws-table')).sort(), [one, five].sort());
  assert.deepEqual((await ids('장기 기억', 'ws-table')).slice(0, 2), [one, five]);
  assert.deepEqual(await ids('운영 데몬', 'ws-table'), [two]);
  assert.deepEqual(await ids('검증 포트', 'ws-table'), [three]);
  assert.deepEqual(await ids('종료', 'ws-table'), [two]);
  assert.deepEqual(await ids('pnpm', 'ws-table'), [four]);
  save('할인 1000', 'ws-percent');
  assert.deepEqual(await ids('100%', 'ws-percent'), []);
});

test('FR-MEM-018 AC-9: a query with no terms finds nothing on the BM25 path', async () => {
  save('를 !!! 를', 'ws-empty');
  for (const query of ['를', '!!!']) {
    const answer = await find(query, 'ws-empty');
    assert.equal(answer.search.mode, 'bm25');
    assert.deepEqual([answer.memories.length, answer.total], [0, 0], query);
  }
});

test('FR-MEM-019 AC-4 AC-5: a patched item is found by its new words only; a forgotten one is gone', async () => {
  const id = save('사과 상자를 옮겼다', 'ws-change');
  assert.deepEqual(await ids('사과', 'ws-change'), [id]);
  assert.equal((memory.patch('key-a', { oldText: '사과', newText: '수박', id }) as Rec).ok, true);
  assert.deepEqual(await ids('사과', 'ws-change'), []);
  assert.deepEqual(await ids('수박', 'ws-change'), [id]);
  assert.equal((memory.forget('key-a', { id, confirm: true }) as Rec).ok, true);
  assert.deepEqual(await ids('상자', 'ws-change'), []);
});

test('FR-MEM-018 AC-10 / FR-MEM-017 AC-8: memories in other scripts and with adverbs are found by their own words', async () => {
  const items = ['Привет мир: сервер упал', 'サーバーのログを見る', 'café au lait 메뉴', 'Ελληνικά δοκιμή', '회의 일정 잡기', '빨리 끝내야 한다'];
  const ids2 = items.map((content) => save(content, 'ws-scripts'));
  const expect: Array<[string, number]> = [['Привет', 0], ['сервер', 0], ['サーバー', 1], ['ログ', 1], ['café', 2], ['Ελληνικά', 3], ['회의', 4], ['빨리', 5], ['일정을', 4]];
  for (const [query, index] of expect) {
    const answer = await find(query, 'ws-scripts');
    assert.equal(answer.search.mode, 'bm25', query);
    assert.ok(answer.memories.some((item: Rec) => item.id === ids2[index]), `${query} finds "${items[index]}"`);
  }
});

test('FR-MEM-019 AC-7: a restarted worker loads the stored terms without analyzing again', async () => {
  const before = db.prepare('SELECT count(*) AS n FROM memory_items WHERE search_analyzer IS NOT ?').get(KIWI_ANALYZER_ID) as Rec;
  assert.equal(Number(before.n), 0);
  search.setEnabled(false);
  published.length = 0;
  search.setEnabled(true);
  search.touch();
  await waitForState(() => search.status(), 'ready');
  assert.ok(!published.some((status) => status.state === 'indexing'), published.map((s) => s.state).join(' '));
  assert.ok((await ids('수박', 'ws-change')).length === 0);
  assert.ok((await ids('도구', 'ws-table')).length === 1);
});

test('FR-MEM-020 AC-1: with the model folder pointing nowhere the worker uses the basic analyzer and names the missing files', async () => {
  const assets = realAssets;
  const file = path.join(dir, 'basic.db');
  const opened = await openMemoryDatabase(file);
  const basicDb = (opened as { db: SqliteDatabase }).db;
  const basic = new MemorySearch({
    dbPath: file,
    startWorker: () => startSearchWorker(assets.workerFile),
    loadKiwiBytes: () => readKiwiBytes({ ...assets, modelDir: path.join(dir, 'no-such-model') }),
    kiwiAvailable: () => false,
    countStale: () => 0,
    now: () => new Date(),
    setTimer: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); return () => clearTimeout(timer); },
    publish: () => undefined,
  });
  try {
    const service = new MemoryService({ db: basicDb, now: () => new Date(), tabOf: () => ({ workspaceId: 'w', alias: 'A' }), workspaceExists: () => true, search: basic });
    service.remember('key-a', { content: '포트를 바꿨다', scope: 'global' });
    const answer = await service.recall('key-a', { query: '포트' }) as Rec;
    assert.deepEqual(answer.search, { mode: 'bm25', analyzer: 'basic', indexState: 'ready' });
    assert.equal(answer.memories.length, 1);
    assert.match(String(basic.status().reason), /cong\.mdl/);
  } finally {
    await basic.close();
    basicDb.close();
  }
});
