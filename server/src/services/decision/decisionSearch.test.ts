// FR-DEC-027: searching decision requests and their explanation conversations by content. A real DecisionService on an
// in-memory decisions.db, a hand-set clock and, where the index is under test, a stand-in DecisionSearchIndex (C-009).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { DecisionService, type DecisionRequester } from './DecisionService.js';
import { decisionSearchExcerpt, type DecisionIndexAnswer, type DecisionSearchIndex } from './decisionSearch.js';

type Rec = Record<string, any>;

const START = Date.parse('2026-12-14T09:00:00.000Z');
const requesterA: DecisionRequester = { sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a', workspaceId: 'ws-1', workspaceName: 'One' };
const requesterB: DecisionRequester = { sessionKey: 'key-b', alias: 'Agent B', tabId: 'tab-b' };
const answerer = { sessionKey: 'key-b', alias: 'Agent B' };

const REQUEST = {
  title: 'Cache store',
  lang: 'en',
  background: 'Sessions are lost on restart.',
  items: [
    {
      key: 'store', type: 'single', title: 'Store', question: 'Where should the cache live?',
      options: [{ key: 'mem', label: 'Memory' }, { key: 'file', label: 'File', description: 'Expires in 10 minutes' }, { key: 'redis', label: 'Redis', description: 'Needs a running server' }],
    },
    { key: 'platforms', type: 'multiple', title: 'Platforms', min: 1, max: 2, options: [{ key: 'linux', label: 'Linux' }, { key: 'win', label: 'Windows' }] },
    { key: 'note', type: 'text', title: 'Anything else?', maxLength: 40 },
  ],
};

class RecordingIndex implements DecisionSearchIndex {
  changedIds: number[] = [];
  removedIds: number[] = [];
  searches: Array<{ query: string; scopeKeys: string[]; limit: number }> = [];
  answer: (query: string) => DecisionIndexAnswer = () => ({ mode: 'substring' });
  closed = false;
  changed(id: number): void { this.changedIds.push(id); }
  removed(id: number): void { this.removedIds.push(id); }
  async search(query: string, scopeKeys: readonly string[], limit: number): Promise<DecisionIndexAnswer> {
    this.searches.push({ query, scopeKeys: [...scopeKeys], limit });
    return this.answer(query);
  }
  locates: Array<{ query: string; texts: string[] }> = [];
  located: (query: string, texts: readonly string[]) => ReadonlyArray<number | null> | null = () => null;
  async locate(query: string, texts: readonly string[]): Promise<ReadonlyArray<number | null> | null> {
    this.locates.push({ query, texts: [...texts] });
    return this.located(query, texts);
  }
  boot(): void {}
  close(): void { this.closed = true; }
}

async function harness(options: { index?: RecordingIndex } = {}) {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  let now = START;
  const service = new DecisionService({
    db,
    clock: { now: () => new Date(now) },
    paster: { paste: async () => ({ ok: false, reason: 'no terminal in this test' }) },
    notifier: { changed: () => undefined },
    sessions: { isOpen: () => true },
    ...(options.index ? { searchIndex: options.index } : {}),
  });
  const register = (body: Rec = REQUEST, requester: DecisionRequester = requesterA): string => {
    const made = service.register({ body: JSON.stringify(body), requester });
    assert.equal(made.ok, true, JSON.stringify(made).slice(0, 300));
    return (made as { ok: true; decision: { id: string } }).decision.id;
  };
  const parts = (id: string): Rec[] => (db.prepare('SELECT id, locator, content, workspace_id FROM decision_search_parts WHERE request_id = ? ORDER BY id').all(id) as Rec[]).map((row) => ({ ...row }));
  const search = async (input: Rec): Promise<Rec> => (await service.search(input)) as unknown as Rec;
  const found = async (input: Rec): Promise<string[]> => {
    const answer = await search(input);
    assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
    return (answer.requests as Rec[]).flatMap((request) => (request.matches as Rec[]).map((match) => request.id + ' ' + match.locator));
  };
  return { db, service, register, parts, search, found, advance: (ms: number) => { now += ms; } };
}

const codePoints = (text: string): number => Array.from(text).length;

// ---- AC-3 ---------------------------------------------------------------------------------------

test('FR-DEC-027 AC-3 DR-DEC-001 AC-16: registering a request writes one search part for its title, background, every item and every option', async () => {
  const h = await harness();
  const id = h.register();
  assert.equal(h.parts(id).map((part) => part.locator).join(','),
    'title,background,item 1,item 1 option mem,item 1 option file,item 1 option redis,item 2,item 2 option linux,item 2 option win,item 3');
  const option = h.parts(id).find((part) => part.locator === 'item 1 option file');
  assert.equal(String(option?.content).includes('Expires in 10 minutes'), true, 'an option part holds its description');
  assert.equal(h.parts(id).every((part) => part.workspace_id === 'ws-1'), true);
  const loose = h.register({ ...REQUEST, title: 'No workspace' }, requesterB);
  assert.equal(h.parts(loose).every((part) => part.workspace_id === null), true, 'a request with no workspace keeps workspace_id null');
});

test('FR-DEC-027 AC-3: a draft, a question, an agent answer and a decision rewrite the parts, so a search finds the new text', async () => {
  const h = await harness();
  const id = h.register();
  assert.equal((await h.found({ query: 'tmpfs' })).length, 0);
  assert.equal(h.service.saveDraft(id, { answers: [{ itemNo: 3, selectedOptionKeys: [], text: 'Use tmpfs' }], overallNote: 'Ship it friday' }).ok, true);
  assert.equal(JSON.stringify(await h.found({ query: 'tmpfs' })), JSON.stringify([id + ' item 3 answer']));
  assert.equal(JSON.stringify(await h.found({ query: 'friday' })), JSON.stringify([id + ' overall note']));
  const asked = h.service.ask(id, 1, { question: 'Why would redis help?' }) as Rec;
  assert.equal(asked.ok, true, JSON.stringify(asked).slice(0, 300));
  assert.equal(JSON.stringify(await h.found({ query: 'would redis' })), JSON.stringify([id + ' explanation question Q1']));
  assert.equal(h.service.explain(id, { item: 1, question: 'Q1', markdown: 'It survives a restart of the server process.', answerer }).ok, true);
  assert.equal(JSON.stringify(await h.found({ query: 'survives a restart' })), JSON.stringify([id + ' explanation answer Q1.1']));
  assert.equal(h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['file'], note: 'cheapest choice' }, { itemNo: 2, selectedOptionKeys: ['linux'] }] }).ok, true);
  const decided = await h.found({ query: 'cheapest' });
  assert.equal(JSON.stringify(decided), JSON.stringify([id + ' item 1 answer']), 'the decided answers and their notes are searched');
  assert.equal(JSON.stringify(await h.found({ query: 'tmpfs' })), JSON.stringify([id + ' item 3 answer']), 'the decision keeps the draft answer it did not replace');
});

test('FR-DEC-027 AC-3: Decide again and a revise rewrite the parts, so removed text is no longer found', async () => {
  const index = new RecordingIndex();
  const h = await harness({ index });
  const id = h.register();
  const redis = h.parts(id).find((part) => part.locator === 'item 1 option redis');
  assert.ok(redis, 'the redis option has a part');
  assert.equal(index.changedIds.includes(Number(redis.id)), true, 'a new part is handed to the index');
  const revised = h.service.revise(id, { reason: 'Redis is not in production', operations: [{ op: 'removeOption', item: 1, option: 'redis' }, { op: 'editBackground', background: 'Logins vanish after a deploy.' }] }, { sessionKey: 'key-a' });
  assert.equal(revised.ok, true, JSON.stringify(revised).slice(0, 300));
  assert.equal((await h.found({ query: 'running server' })).length, 0, 'a removed option is no longer found');
  assert.equal((await h.found({ query: 'lost on restart' })).length, 0, 'the replaced background is no longer found');
  assert.equal(JSON.stringify(await h.found({ query: 'vanish after a deploy' })), JSON.stringify([id + ' background']));
  assert.equal(index.removedIds.includes(Number(redis.id)), true, 'the removed part is taken out of the index');
  assert.equal(h.service.submit(id, { requestVersion: 2, answers: [{ itemNo: 1, selectedOptionKeys: ['mem'], note: 'first answer' }, { itemNo: 2, selectedOptionKeys: ['linux'] }] }).ok, true);
  h.db.prepare("UPDATE decision_requests SET delivery_state = 'delivered' WHERE id = ?").run(id);
  const again = h.service.submit(id, { requestVersion: 2, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['file'], note: 'second thoughts' }] });
  assert.equal(again.ok, true, JSON.stringify(again).slice(0, 300));
  assert.equal(JSON.stringify(await h.found({ query: 'second thoughts' })), JSON.stringify([id + ' item 1 answer']));
  assert.equal((await h.found({ query: 'first answer' })).length, 0);
});

test('FR-DEC-027 AC-3: filling the draft from an imported result rewrites the answer parts', async () => {
  const h = await harness();
  const id = h.register();
  const docHash = String((h.db.prepare('SELECT doc_hash FROM decision_requests WHERE id = ?').get(id) as Rec).doc_hash);
  const result = 'Decided.\n-----\nBGDR1:' + Buffer.from(JSON.stringify({ v: 1, id, hash: docHash, by: 'Kim Lee', at: '2026-12-14T09:30:00.000Z', lang: 'en',
    answers: [{ itemNo: 1, itemKey: 'store', selectedOptionKeys: ['mem'], otherText: null, text: null, note: 'imported reasoning', via: 'user' }], overallNote: null }), 'utf8').toString('base64url') + ';';
  assert.equal(h.service.stageImportedResult(id, result, 'user').ok, true);
  assert.equal((await h.found({ query: 'imported reasoning' })).length, 0, 'a staged result is not part of the request yet');
  assert.equal(h.service.fillFromImport(id).ok, true);
  assert.equal(JSON.stringify(await h.found({ query: 'imported reasoning' })), JSON.stringify([id + ' item 1 answer']));
});

// ---- AC-1 ---------------------------------------------------------------------------------------

test('FR-DEC-027 AC-1: a search returns at most limit requests, 10 by default and at most 20, each with id, title, status, summary and matches', async () => {
  const h = await harness();
  const ids: string[] = [];
  for (let i = 1; i <= 22; i += 1) {
    ids.push(h.register({ ...REQUEST, title: 'Deploy plan ' + i }));
    h.advance(1000);
  }
  const byDefault = await h.search({ query: 'deploy plan' });
  assert.equal(byDefault.ok, true);
  assert.equal(byDefault.mode, 'substring', 'without an index the answer says substring');
  assert.equal(byDefault.requests.length, 10);
  assert.equal((await h.search({ query: 'deploy plan', limit: 20 })).requests.length, 20);
  for (const limit of [0, 21, 2.5, '5']) {
    const refused = await h.search({ query: 'deploy plan', limit });
    assert.equal(JSON.stringify([refused.ok, refused.code, refused.path]), JSON.stringify([false, 'DECISION_INVALID', 'limit']), String(limit));
  }
  for (const query of ['', '   ', 42, undefined]) {
    const refused = await h.search({ query });
    assert.equal(JSON.stringify([refused.ok, refused.code, refused.path]), JSON.stringify([false, 'DECISION_INVALID', 'query']), String(query));
  }
  const first = byDefault.requests[0] as Rec;
  assert.equal(JSON.stringify(Object.keys(first).sort()), JSON.stringify(['id', 'matches', 'status', 'summary', 'title']));
  assert.equal(first.id, ids[21], 'equal matches: the newest request first');
  assert.equal(first.title, 'Deploy plan 22');
  assert.equal(first.status, 'pending');
  assert.equal(first.summary, '', 'a request not decided has an empty summary');
  assert.equal(JSON.stringify(first.matches), JSON.stringify([{ locator: 'title', excerpt: 'Deploy plan 22' }]));
});

test('FR-DEC-027 AC-1: the summary is at most 200 code points of the answer result text, and an excerpt at most 160 code points around the match', async () => {
  const h = await harness();
  const long = '가'.repeat(400) + ' needle in the middle ' + '나'.repeat(400);
  const id = h.register({ ...REQUEST, background: long });
  assert.equal(h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['file'], note: '\u{1F600}'.repeat(300) }, { itemNo: 2, selectedOptionKeys: ['linux'] }] }).ok, true);
  const answer = await h.search({ query: 'NEEDLE' });
  const request = answer.requests[0] as Rec;
  const resultText = h.service.resultText(id);
  assert.equal(resultText.ok, true);
  const text = (resultText as { ok: true; text: string }).text;
  assert.equal(codePoints(text) > 200, true, 'the result text is longer than the summary');
  assert.equal(request.summary, Array.from(text).slice(0, 200).join(''));
  const match = (request.matches as Rec[]).find((entry) => entry.locator === 'background') as Rec;
  assert.equal(codePoints(match.excerpt) <= 160, true, String(codePoints(match.excerpt)));
  assert.equal(String(match.excerpt).includes('needle in the middle'), true, 'the excerpt is taken around the match');
});

test('FR-DEC-027 AC-1: with the index the answer says index, ranks the matched parts by score and groups them by request', async () => {
  const index = new RecordingIndex();
  const h = await harness({ index });
  const a = h.register({ ...REQUEST, title: 'Alpha cache' });
  const b = h.register({ ...REQUEST, title: 'Beta cache' });
  const partOf = (id: string, locator: string): number => Number(h.parts(id).find((part) => part.locator === locator)?.id);
  index.answer = () => ({ mode: 'index', total: 3, hits: [
    { id: partOf(b, 'item 1'), score: 9 }, { id: partOf(a, 'title'), score: 5 }, { id: partOf(b, 'title'), score: 1 },
  ] });
  const answer = await h.search({ query: 'cache' });
  assert.equal(answer.mode, 'index');
  assert.equal(JSON.stringify((answer.requests as Rec[]).map((request) => [request.id, (request.matches as Rec[]).map((match) => match.locator)])),
    JSON.stringify([[b, ['item 1', 'title']], [a, ['title']]]));
  assert.equal(index.searches[0].query, 'cache');
  assert.equal(index.searches[0].limit >= h.parts(a).length + h.parts(b).length, true, 'the index is asked for every matching part, so filters never shrink the answer');
});

test('FR-DEC-027 AC-1 AC-2: filters are applied before the limit cut, so they never shrink the answer while more matching requests exist', async () => {
  const index = new RecordingIndex();
  const h = await harness({ index });
  const cancelled: string[] = [];
  for (let i = 0; i < 25; i += 1) {
    const id = h.register({ ...REQUEST, title: 'Release ' + i });
    assert.equal(h.service.cancel(id).ok, true);
    cancelled.push(id);
  }
  const pending = [h.register({ ...REQUEST, title: 'Release pending one' }), h.register({ ...REQUEST, title: 'Release pending two' })];
  index.answer = () => ({ mode: 'index', total: 27, hits: [...cancelled, ...pending].map((id, rank) => ({ id: Number(h.parts(id)[0].id), score: 100 - rank })) });
  const answer = await h.search({ query: 'release', status: 'pending', limit: 2 });
  assert.equal(JSON.stringify((answer.requests as Rec[]).map((request) => request.id)), JSON.stringify(pending));
  index.answer = () => ({ mode: 'substring' });
  const bySubstring = await h.search({ query: 'release', status: 'pending', limit: 2 });
  assert.equal(JSON.stringify((bySubstring.requests as Rec[]).map((request) => request.id).sort()), JSON.stringify([...pending].sort()));
});

// ---- AC-2 ---------------------------------------------------------------------------------------

test('FR-DEC-027 AC-2: status, requester session, workspace and a half-open period keep only the requests that match', async () => {
  const index = new RecordingIndex();
  const h = await harness({ index });
  const early = h.register({ ...REQUEST, title: 'Topic early' });
  h.advance(60_000);
  const loose = h.register({ ...REQUEST, title: 'Topic loose' }, requesterB);
  h.advance(60_000);
  const late = h.register({ ...REQUEST, title: 'Topic late' });
  assert.equal(h.service.cancel(late).ok, true);
  const ids = async (filters: Rec): Promise<string> => {
    const answer = await h.search({ query: 'topic', ...filters });
    assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
    return (answer.requests as Rec[]).map((request) => request.id).sort().join(',');
  };
  assert.equal(await ids({}), [early, loose, late].sort().join(','), 'no workspace filter covers every workspace and the requests with none');
  assert.equal(JSON.stringify(index.searches.at(-1)?.scopeKeys), JSON.stringify(['', 'ws-1']));
  assert.equal(await ids({ workspace: 'ws-1' }), [early, late].sort().join(','), 'a request with no workspace is matched only without a workspace filter');
  assert.equal(JSON.stringify(index.searches.at(-1)?.scopeKeys), JSON.stringify(['ws-1']));
  assert.equal(await ids({ workspace: 'ws-other' }), '');
  assert.equal(await ids({ status: 'cancelled' }), late);
  assert.equal(await ids({ requesterSessionKey: 'key-b' }), loose);
  const at = (minutes: number): string => new Date(START + minutes * 60_000).toISOString();
  assert.equal(await ids({ since: at(1) }), [loose, late].sort().join(','), 'since is inclusive');
  assert.equal(await ids({ until: at(1) }), early, 'until is exclusive');
  assert.equal(await ids({ since: at(1), until: at(2) }), loose);
  for (const [field, value] of [['status', 'open'], ['since', 'yesterday'], ['until', 42], ['workspace', 7], ['requesterSessionKey', '']] as const) {
    const refused = await h.search({ query: 'topic', [field]: value });
    assert.equal(JSON.stringify([refused.ok, refused.code, refused.path]), JSON.stringify([false, 'DECISION_INVALID', field]), field);
  }
});

// ---- AC-6 ---------------------------------------------------------------------------------------

test('FR-DEC-027 AC-6: while the index cannot answer, search answers by substring', async () => {
  const index = new RecordingIndex();
  const h = await harness({ index });
  const id = h.register({ ...REQUEST, title: 'Logs rotation' });
  const answer = await h.search({ query: 'ROTATION' });
  assert.equal(answer.mode, 'substring');
  assert.equal(JSON.stringify((answer.requests as Rec[]).map((request) => request.id)), JSON.stringify([id]));
  assert.equal(index.searches.length, 1, 'the index was asked first');
});

// ---- AC-7 ---------------------------------------------------------------------------------------

test('FR-DEC-027 AC-7: no file of the decision module imports memory search code; DecisionService reaches search through DecisionSearchIndex', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const files = readdirSync(here).filter((name) => name.endsWith('.ts'));
  assert.equal(files.includes('decisionSearch.ts'), true, 'the port lives in the decision module');
  const imports = files.flatMap((name) => [...readFileSync(path.join(here, name), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)]
    .map((match) => name + ' -> ' + match[1]));
  assert.equal(imports.length > files.length, true, 'the scan reads the import lines');
  assert.equal(imports.filter((line) => /\/memory\/|search\/(?:MemorySearch|searchWorker|searchStore|searchProtocol|searchAnalyzer|bm25Index)/.test(line)).join('\n'), '');
  const service = readFileSync(path.join(here, 'DecisionService.ts'), 'utf8');
  assert.equal(/import (?:type )?\{[^}]*\bDecisionSearchIndex\b[^}]*\} from '\.\/decisionSearch\.js'/.test(service), true, 'DecisionService takes the port type from decisionSearch.ts');
  const port = readFileSync(path.join(here, 'decisionSearch.ts'), 'utf8');
  assert.equal(/export interface DecisionSearchIndex\b/.test(port), true);
});

test('FR-DEC-027 AC-1 AC-3 DR-DEC-001 AC-16: a request stored before the version 7 upgrade is found once the service starts on the upgraded file', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'decision-search-backfill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'decisions.db');
  const newService = (db: SqliteDatabase) => new DecisionService({
    db,
    clock: { now: () => new Date(START) },
    paster: { paste: async () => ({ ok: false, reason: 'no terminal in this test' }) },
    notifier: { changed: () => undefined },
    sessions: { isOpen: () => true },
  });
  const first = await openDecisionDatabase(file);
  assert.equal(first.ok, true, JSON.stringify(first));
  const oldDb = (first as { ok: true; db: SqliteDatabase }).db;
  const made = newService(oldDb).register({ body: JSON.stringify(REQUEST), requester: requesterA });
  assert.equal(made.ok, true);
  const id = (made as { ok: true; decision: { id: string } }).decision.id;
  oldDb.exec(`DROP TABLE decision_search_parts; DROP INDEX decision_requests_to_type; DROP INDEX decision_explanations_to_type;
    ALTER TABLE decision_requests DROP COLUMN decided_from; ALTER TABLE decision_explanations DROP COLUMN asked_from;
    ALTER TABLE decision_explanations DROP COLUMN delivery_failure_code; PRAGMA user_version = 6`);
  oldDb.close();

  const second = await openDecisionDatabase(file);
  assert.equal(second.ok, true, JSON.stringify(second));
  const db = (second as { ok: true; db: SqliteDatabase }).db;
  t.after(() => db.close());
  const answer = (await newService(db).search({ query: 'cache' })) as unknown as Rec;
  assert.equal(JSON.stringify([answer.ok, answer.requests.map((request: Rec) => request.id)]), JSON.stringify([true, [id]]));
});


// ---- AC-1 excerpt position ----------------------------------------------------------------------

test('FR-DEC-027 AC-1: an excerpt of a part stored in NFD holds the match, not the first 160 code points of the part', async () => {
  const h = await harness();
  const background = 'x'.repeat(300) + ' 결정'.normalize('NFD');
  const id = h.register({ ...REQUEST, background });
  const answer = await h.search({ query: '결정' });
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
  const match = ((answer.requests as Rec[]).find((request) => request.id === id)?.matches as Rec[] | undefined)?.find((entry) => entry.locator === 'background');
  assert.equal(match === undefined, false, 'the NFD background part is matched');
  const excerpt = String(match?.excerpt);
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.normalize('NFC').includes('결정'), true, 'the excerpt holds the match');
  assert.equal(decisionSearchExcerpt(background, '결정').normalize('NFC').includes('결정'), true, 'decisionSearchExcerpt finds the NFD match');
});

test('FR-DEC-027 AC-1 AC-4: with the index, an excerpt is centered on a word the analyzer matched in another form (Korean particle, English inflection)', async () => {
  const index = new RecordingIndex();
  const h = await harness({ index });
  const korean = h.register({ ...REQUEST, title: 'Korean', background: '배경 설명 '.repeat(60) + '캐시 저장소 결정은 다음 주에 한다.' });
  const english = h.register({ ...REQUEST, title: 'English', background: 'filler words '.repeat(30) + 'the cache store keeps the sessions.' });
  const backgroundOf = (id: string): number => Number(h.parts(id).find((part) => part.locator === 'background')?.id);
  const excerptOf = async (id: string, query: string): Promise<string> => {
    index.answer = () => ({ mode: 'index', total: 1, hits: [{ id: backgroundOf(id), score: 1 }] });
    const answer = await h.search({ query });
    assert.equal(answer.mode, 'index', JSON.stringify(answer).slice(0, 300));
    return String(((answer.requests as Rec[])[0]?.matches as Rec[])[0]?.excerpt);
  };
  const koreanExcerpt = await excerptOf(korean, '결정을');
  assert.equal(codePoints(koreanExcerpt) <= 160, true, String(codePoints(koreanExcerpt)));
  assert.equal(koreanExcerpt.includes('결정은'), true, 'the excerpt shows 결정은 for the query 결정을: ' + koreanExcerpt.slice(0, 40));
  const englishExcerpt = await excerptOf(english, 'stores');
  assert.equal(codePoints(englishExcerpt) <= 160, true, String(codePoints(englishExcerpt)));
  assert.equal(englishExcerpt.includes('store keeps'), true, 'the excerpt shows store for the query stores: ' + englishExcerpt.slice(0, 40));
  assert.equal(decisionSearchExcerpt('a'.repeat(300) + ' zzz', 'qqqq').startsWith('aaa'), true, 'no word of the query matches: the excerpt starts at the part start');
});

test('FR-DEC-027 AC-1: with more than one query word, the excerpt is centered on the word the index matched, not on a shared prefix of an unmatched word earlier in the part', () => {
  const content = 'The relevant team met on Monday. ' + 'filler words '.repeat(30) + 'the note says we ship on Friday.';
  const excerpt = decisionSearchExcerpt(content, 'release notes');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('note says'), true, 'the excerpt shows note for the query word notes: ' + excerpt.slice(0, 40));
  const inside = decisionSearchExcerpt('An irrelevant aside. ' + 'filler words '.repeat(30) + 'the note says we ship on Friday.', 'release notes');
  assert.equal(inside.includes('note says'), true, 'a prefix inside another word is not a match: ' + inside.slice(0, 40));
});

test('FR-DEC-027 AC-1: building an excerpt stays fast for a 20,000-code-point query against a 16,000-code-point part', () => {
  const content = ('a'.repeat(40) + 'b ').repeat(400) + ' the cache store keeps the sessions.';
  const query = 'stores ' + 'a'.repeat(20000);
  const started = performance.now();
  const excerpt = decisionSearchExcerpt(content, query);
  const elapsed = performance.now() - started;
  assert.equal(elapsed < 200, true, 'decisionSearchExcerpt took ' + Math.round(elapsed) + ' ms');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
});

test('FR-DEC-027 AC-1: a query word is matched only at the start of a word, so store finds cache store, not the store inside restore', () => {
  const excerpt = decisionSearchExcerpt('We restore backups nightly. ' + 'filler words '.repeat(30) + 'the cache store keeps the sessions.', 'store');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('cache store'), true, 'the excerpt shows cache store for the query store: ' + excerpt.slice(0, 40));
});

test('FR-DEC-027 AC-1: punctuation around a query word is not part of the word, so "store" in quotes finds cache store', () => {
  const excerpt = decisionSearchExcerpt('We back up nightly. ' + 'filler words '.repeat(30) + 'the cache store keeps the sessions.', '"store"');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('cache store'), true, 'the excerpt shows cache store for the query "store": ' + excerpt.slice(0, 40));
});

test('FR-DEC-027 AC-1 AC-4: a word the analyzer splits where the script changes is located, so 호출 finds API호출', () => {
  const excerpt = decisionSearchExcerpt('filler words '.repeat(30) + 'the API호출 failed twice.', '호출');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('API호출 failed'), true, 'the excerpt shows API호출 for the query 호출: ' + excerpt.slice(0, 40));
});

test('FR-DEC-027 AC-1 AC-4: a word the analyzer splits at an underscore is located, so store finds backup_store', () => {
  const excerpt = decisionSearchExcerpt('filler words '.repeat(30) + 'the backup_store keeps the sessions.', 'store');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('backup_store keeps'), true, 'the excerpt shows backup_store for the query store: ' + excerpt.slice(0, 40));
});

test('FR-DEC-027 AC-1: a query found only inside a word (캐시 in 로컬캐시를) gives an excerpt that shows the place it matched', () => {
  const content = '이 문단은 배경 설명을 길게 늘어놓기 위한 문장입니다. '.repeat(8) + '결국 로컬캐시를 쓰기로 했습니다.';
  const excerpt = decisionSearchExcerpt(content, '캐시');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('로컬캐시를'), true, 'the excerpt shows 로컬캐시를 for the query 캐시: ' + excerpt.slice(0, 40));
  const later = decisionSearchExcerpt('We restore backups nightly. ' + 'filler words '.repeat(30) + 'the cache store keeps the sessions.', 'store');
  assert.equal(later.includes('cache store'), true, 'a match at a word start still comes first: ' + later.slice(0, 40));
});

test('FR-DEC-027 AC-1: a query word with another particle found only inside a word (캐시를 in 로컬캐시가) gives an excerpt that shows the place it matched', () => {
  const content = '이 문단은 배경 설명을 길게 늘어놓기 위한 문장입니다. '.repeat(8) + '결국 로컬캐시가 필요했습니다.';
  const excerpt = decisionSearchExcerpt(content, '캐시를');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('로컬캐시가'), true, 'the excerpt shows 로컬캐시가 for the query 캐시를: ' + excerpt.slice(0, 40));
});

test('FR-DEC-027 AC-1 AC-6: a substring search for a part of a Korean compound word returns an excerpt holding the match', async () => {
  const h = await harness();
  const id = h.register({ ...REQUEST, background: '이 문단은 배경 설명을 길게 늘어놓기 위한 문장입니다. '.repeat(8) + '결국 로컬캐시를 쓰기로 했습니다.' });
  const answer = await h.search({ query: '캐시' });
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
  assert.equal(answer.mode, 'substring');
  const match = ((answer.requests as Rec[]).find((request) => request.id === id)?.matches as Rec[] | undefined)?.find((entry) => entry.locator === 'background');
  assert.equal(match === undefined, false, 'the background part is matched by substring');
  const excerpt = String(match?.excerpt);
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('캐시'), true, 'the excerpt shows the place the query matched: ' + excerpt.slice(0, 40));
});

test('FR-DEC-027 AC-1 AC-4: a word the analyzer splits where lower case turns upper is located, so store finds backupStore', () => {
  const excerpt = decisionSearchExcerpt('filler words '.repeat(30) + 'the backupStore keeps the sessions.', 'store');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('backupStore keeps'), true, 'the excerpt shows backupStore for the query store: ' + excerpt.slice(0, 40));
});

test('FR-DEC-027 AC-1: a query word found inside a compound (프로젝트를 in 신규프로젝트가) wins over a shorter cut of it at the start of an unrelated word (프로 of 프로그램은)', () => {
  const content = '프로그램은 아직 정하지 않았습니다. ' + '이 문단은 배경 설명을 길게 늘어놓기 위한 문장입니다. '.repeat(8) + '결국 신규프로젝트가 필요했습니다.';
  const excerpt = decisionSearchExcerpt(content, '프로젝트를');
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('신규프로젝트가'), true, 'the excerpt shows 신규프로젝트가 for the query 프로젝트를: ' + excerpt.slice(0, 40));
});

test('FR-DEC-027 AC-1: given the offset the analyzer matched at, the excerpt is centered there, counted in UTF-16 units of the part in NFC', () => {
  const filler = 'This paragraph only pads the background with plain words about nothing in particular. '.repeat(3);
  const english = 'Many students joined the team. ' + filler + 'Later we  study\n the cache.';
  const excerpt = decisionSearchExcerpt(english, 'studies', english.normalize('NFC').indexOf('study'));
  assert.equal(codePoints(excerpt) <= 160, true, String(codePoints(excerpt)));
  assert.equal(excerpt.includes('we study the cache'), true, 'the excerpt shows study for the query studies: ' + excerpt.slice(0, 40));
  const korean = ('이 문단은 배경 설명을 길게 늘어놓기 위한 문장입니다. '.repeat(8) + '결국 회의에 가기로 했습니다.').normalize('NFD');
  const koreanExcerpt = decisionSearchExcerpt(korean, '갔습니다', korean.normalize('NFC').indexOf('가기로'));
  assert.equal(codePoints(koreanExcerpt) <= 160, true, String(codePoints(koreanExcerpt)));
  assert.equal(koreanExcerpt.normalize('NFC').includes('가기로'), true, 'the excerpt of an NFD part shows 가기로 for the query 갔습니다: ' + koreanExcerpt.slice(0, 40));
  const astral = '\u{1F600}'.repeat(200) + ' target ' + 'x '.repeat(200);
  const astralExcerpt = decisionSearchExcerpt(astral, 'zzz', astral.indexOf('target'));
  assert.equal(codePoints(astralExcerpt) <= 160, true, String(codePoints(astralExcerpt)));
  assert.equal(astralExcerpt.includes('target'), true, 'an offset after astral code points is counted in UTF-16 units: ' + astralExcerpt.slice(0, 40));
});

test('FR-DEC-027 AC-1: with the index, each shown part is centered on the offset the index reports for it; a part it reports none for falls back to the text needle', async () => {
  const index = new RecordingIndex();
  const h = await harness({ index });
  const background = 'Many students joined the team. ' + 'filler words '.repeat(30) + 'Later we study the cache.';
  const id = h.register({ ...REQUEST, title: 'Study plan', background });
  const partOf = (locator: string): Rec | undefined => h.parts(id).find((part) => part.locator === locator);
  index.answer = () => ({ mode: 'index', total: 2, hits: [{ id: Number(partOf('background')?.id), score: 2 }, { id: Number(partOf('title')?.id), score: 1 }] });
  index.located = (_query, texts) => texts.map((text) => (text === background ? background.indexOf('study') : null));
  const answer = await h.search({ query: 'studies' });
  assert.equal(answer.mode, 'index', JSON.stringify(answer).slice(0, 300));
  const matches = (answer.requests as Rec[])[0]?.matches as Rec[];
  assert.equal(matches.map((match) => match.locator).join(','), 'background,title');
  assert.equal(String(matches[0].excerpt).includes('we study the cache'), true, 'centered on the reported offset: ' + String(matches[0].excerpt).slice(0, 40));
  assert.equal(String(matches[1].excerpt), 'Study plan', 'a part with no reported offset keeps the text-needle excerpt');
  assert.equal(JSON.stringify(index.locates), JSON.stringify([{ query: 'studies', texts: [background, 'Study plan'] }]), 'the index is asked once, about the text of the shown parts');
  index.located = () => null;
  const fallback = String((((await h.search({ query: 'studies' })).requests as Rec[])[0]?.matches as Rec[])[0]?.excerpt);
  assert.equal(fallback.startsWith('Many students'), true, 'with no offsets from the index the text-needle rule applies: ' + fallback.slice(0, 40));
  index.answer = () => ({ mode: 'substring' });
  index.locates = [];
  await h.search({ query: 'study' });
  assert.equal(index.locates.length, 0, 'a substring answer never asks the index for offsets');
});
