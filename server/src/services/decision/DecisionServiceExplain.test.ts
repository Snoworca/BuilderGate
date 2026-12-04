// IR-DEC-004: DecisionService.explain stores an agent's markdown explanation for one item of a request as a row of
// decision_explanation_answers, without changing the request. In-memory database, a hand-set clock and recording notifier
// (C-009); the one test that looks for written files opens its database in a temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { DecisionService, type DecisionRequester } from './DecisionService.js';

const START = new Date('2026-12-02T00:00:00.000Z');

const body = JSON.stringify({
  title: 'Login persistence',
  lang: 'en',
  items: [
    { key: 'token-store', title: 'Token store', type: 'single', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] },
    { key: 'platforms', title: 'Platforms', type: 'multiple', options: [{ key: 'linux', label: 'Linux' }, { key: 'win', label: 'Windows' }] },
    { title: 'Anything else?', type: 'text' },
  ],
});

const requesterA: DecisionRequester = { sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a' };
const answererB = { sessionKey: 'key-b', alias: 'Agent B' };

type Row = Record<string, unknown>;

async function harness(file = ':memory:') {
  const opened = await openDecisionDatabase(file);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  let now = START.getTime();
  const changed: string[] = [];
  const service = new DecisionService({
    db,
    clock: { now: () => new Date(now) },
    paster: { paste: async () => ({ ok: false, reason: 'no terminal in this test' }) },
    notifier: { changed: (id) => { changed.push(id); } },
    sessions: { isOpen: () => true },
  });
  const registered = service.register({ body, requester: requesterA });
  assert.equal(registered.ok, true, JSON.stringify(registered).slice(0, 300));
  const id = (registered as { ok: true; decision: { id: string } }).decision.id;
  return {
    db, service, changed, id,
    advance: (ms: number) => { now += ms; },
    nowIso: () => new Date(now).toISOString(),
  };
}

function ask(db: SqliteDatabase, requestId: string, questionId: string, itemNo: number, askedAt: string, state = 'asked'): void {
  db.prepare(`INSERT INTO decision_explanations (id, request_id, item_no, question, asked_at, state, delivery_state)
    VALUES (?, ?, ?, 'why?', ?, ?, 'delivered')`).run(questionId, requestId, itemNo, askedAt, state);
}

const at = (minutes: number): string => new Date(START.getTime() + minutes * 60_000).toISOString();

const answerRows = (db: SqliteDatabase, requestId: string): Row[] =>
  (db.prepare('SELECT question_id, seq, body, answered_at, answered_by_session_key, answered_by_alias FROM decision_explanation_answers WHERE request_id = ? ORDER BY question_id, seq')
    .all(requestId) as Row[]).map((row) => ({ ...row }));

const questionRow = (db: SqliteDatabase, requestId: string, questionId: string): Row =>
  ({ ...(db.prepare('SELECT * FROM decision_explanations WHERE request_id = ? AND id = ?').get(requestId, questionId) as Row) });

const requestSnapshot = (db: SqliteDatabase, requestId: string): string => JSON.stringify({
  request: db.prepare('SELECT * FROM decision_requests WHERE id = ?').get(requestId),
  answers: db.prepare('SELECT * FROM decision_answers WHERE request_id = ? ORDER BY revision, item_no').all(requestId),
});

type Explained = { ok: true; decision: { status: string }; question: string; seq: number; state: string };

function explained(outcome: unknown): Explained {
  assert.equal((outcome as { ok: boolean }).ok, true, JSON.stringify(outcome).slice(0, 300));
  return outcome as Explained;
}

test('IR-DEC-004 AC-2: an answer is stored as a new decision_explanation_answers row, seq 1, with the markdown as body and the answering session, and the request is left unchanged', async () => {
  const h = await harness();
  ask(h.db, h.id, 'Q1', 2, at(0));
  const before = requestSnapshot(h.db, h.id);
  h.advance(60_000);
  h.changed.length = 0;
  const markdown = 'Two tests leave the scope:\n\n| test | effect |\n|---|---|\n| a | b |';
  const outcome = explained(h.service.explain(h.id, { item: 2, question: 'Q1', markdown, answerer: answererB }));
  assert.equal(outcome.question, 'Q1');
  assert.equal(outcome.seq, 1);
  assert.deepEqual(answerRows(h.db, h.id), [
    { question_id: 'Q1', seq: 1, body: markdown, answered_at: h.nowIso(), answered_by_session_key: 'key-b', answered_by_alias: 'Agent B' },
  ]);
  const question = questionRow(h.db, h.id, 'Q1');
  assert.equal(question.state, 'answered');
  assert.equal(question.answered_by_session_key, 'key-b');
  assert.equal(question.answered_by_alias, 'Agent B');
  assert.equal(question.answered_at, h.nowIso());
  assert.equal(requestSnapshot(h.db, h.id), before, 'the request row and its answers are untouched');
  assert.deepEqual(h.changed, [h.id], 'the screens are told the request changed');
});

test('IR-DEC-004 AC-2: storing an answer writes no file beside decisions.db', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-explain-'));
  const cwd = process.cwd();
  // The working directory too, so a file written under a cwd-relative data/ path shows up in the listing.
  process.chdir(dir);
  try {
    const h = await harness(join(dir, 'decisions.db'));
    ask(h.db, h.id, 'Q1', 1, at(0));
    const before = readdirSync(dir, { recursive: true }).map(String).sort();
    explained(h.service.explain(h.id, { item: 1, markdown: 'An answer.', answerer: answererB }));
    explained(h.service.explain(h.id, { item: 3, markdown: 'A note.', answerer: answererB }));
    assert.deepEqual(readdirSync(dir, { recursive: true }).map(String).sort(), before);
    assert.equal(answerRows(h.db, h.id).length, 2, 'both answers are rows');
    h.db.close();
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('IR-DEC-004 AC-2: item is the item number or the item key; an item the request lacks or an unknown id stores nothing', async () => {
  const h = await harness();
  ask(h.db, h.id, 'Q1', 2, at(0));
  const byKey = explained(h.service.explain(h.id, { item: 'platforms', markdown: 'By key.', answerer: answererB }));
  assert.equal(byKey.question, 'Q1', 'the key platforms is item 2');
  for (const item of [0, 4, 1.5, 'no-such-key', '']) {
    const refused = h.service.explain(h.id, { item, markdown: 'x', answerer: answererB }) as Row;
    assert.equal(refused.ok, false, 'item ' + JSON.stringify(item));
    assert.equal(refused.code, 'DECISION_INVALID', 'item ' + JSON.stringify(item) + ': ' + JSON.stringify(refused));
  }
  const missing = h.service.explain('DR-0999', { item: 1, markdown: 'x', answerer: answererB }) as Row;
  assert.equal(missing.code, 'DECISION_NOT_FOUND');
  assert.equal(answerRows(h.db, h.id).length, 1, 'only the answer by key was stored');
});

test('IR-DEC-004 AC-3: without question the answer goes to the oldest waiting question of that item', async () => {
  const h = await harness();
  ask(h.db, h.id, 'Q1', 1, at(0), 'answered');
  ask(h.db, h.id, 'Q2', 2, at(1));
  ask(h.db, h.id, 'Q4', 1, at(3));
  ask(h.db, h.id, 'Q3', 1, at(2));
  ask(h.db, h.id, 'Q5', 1, at(1), 'withdrawn');
  const outcome = explained(h.service.explain(h.id, { item: 1, markdown: 'For the oldest.', answerer: answererB }));
  assert.equal(outcome.question, 'Q3', 'Q3 waits longest on item 1; Q1 is answered, Q5 withdrawn and Q2 on item 2');
  assert.deepEqual(answerRows(h.db, h.id).map((row) => row.question_id), ['Q3']);
  assert.equal(questionRow(h.db, h.id, 'Q4').state, 'asked', 'the younger question still waits');

  const tenth = await harness();
  ask(tenth.db, tenth.id, 'Q10', 1, at(5));
  ask(tenth.db, tenth.id, 'Q9', 1, at(4));
  assert.equal(explained(tenth.service.explain(tenth.id, { item: 1, markdown: 'x', answerer: answererB })).question, 'Q9',
    'oldest by asked time, not by the text order of the id');
});

test('IR-DEC-004 AC-3: a named question is answered even when an older one waits; a question of another item stores nothing', async () => {
  const h = await harness();
  ask(h.db, h.id, 'Q1', 1, at(0));
  ask(h.db, h.id, 'Q2', 1, at(1));
  ask(h.db, h.id, 'Q3', 2, at(2));
  assert.equal(explained(h.service.explain(h.id, { item: 1, question: 'Q2', markdown: 'For Q2.', answerer: answererB })).question, 'Q2');
  for (const question of ['Q3', 'Q9']) {
    const refused = h.service.explain(h.id, { item: 1, question, markdown: 'x', answerer: answererB }) as Row;
    assert.equal(refused.code, 'DECISION_INVALID', question + ': ' + JSON.stringify(refused));
  }
  assert.deepEqual(answerRows(h.db, h.id).map((row) => row.question_id), ['Q2']);
  assert.equal(questionRow(h.db, h.id, 'Q1').state, 'asked');
});

test('IR-DEC-004 AC-3: with no waiting question the answer is stored as an unprompted note: a new question id with an empty question that was never asked', async () => {
  const h = await harness();
  ask(h.db, h.id, 'Q1', 1, at(0), 'answered');
  ask(h.db, h.id, 'Q2', 2, at(1));
  h.advance(5 * 60_000);
  const outcome = explained(h.service.explain(h.id, { item: 1, markdown: 'Something you did not ask.', answerer: answererB }));
  assert.equal(outcome.question, 'Q3', 'the next question number of the request');
  assert.equal(outcome.seq, 1);
  const note = questionRow(h.db, h.id, 'Q3');
  assert.equal(note.item_no, 1);
  assert.equal(note.question, '');
  assert.equal(note.asked_at, null, 'nobody asked it');
  assert.equal(note.state, 'answered');
  assert.equal(note.answered_by_session_key, 'key-b');
  assert.equal(note.read_at, null);
  assert.deepEqual(answerRows(h.db, h.id).map((row) => [row.question_id, row.body]), [['Q3', 'Something you did not ask.']]);
  assert.equal(questionRow(h.db, h.id, 'Q2').state, 'asked', 'the question of item 2 still waits');
});

test('IR-DEC-004 AC-3: an unprompted note is not an explanation request: the result text does not count it, and explanations list it in arrival order', async () => {
  const h = await harness();
  ask(h.db, h.id, 'Q1', 2, at(0), 'answered');
  h.advance(10 * 60_000);
  explained(h.service.explain(h.id, { item: 1, markdown: 'A note on item 1.', answerer: answererB }));
  const text = h.service.resultText(h.id);
  assert.equal(text.ok, true, JSON.stringify(text));
  const lines = (text as { text: string }).text.split('\n');
  assert.ok(lines.includes('Explanation requests before deciding: 1 (item 2) — the record is in decision.get'), lines.join('\n'));
  assert.deepEqual(h.service.explanations(h.id).map((question) => question.id), ['Q1', 'Q2'], 'the note arrived after Q1 was asked');

  const onlyNote = await harness();
  explained(onlyNote.service.explain(onlyNote.id, { item: 3, markdown: 'Only a note.', answerer: answererB }));
  const noteText = onlyNote.service.resultText(onlyNote.id);
  assert.equal(noteText.ok, true, JSON.stringify(noteText));
  assert.doesNotMatch((noteText as { text: string }).text, /Explanation requests/, 'no question was asked');

  const noteFirst = await harness();
  noteFirst.advance(60_000);
  assert.equal(explained(noteFirst.service.explain(noteFirst.id, { item: 1, markdown: 'Early note.', answerer: answererB })).question, 'Q1');
  ask(noteFirst.db, noteFirst.id, 'Q2', 1, at(5));
  assert.deepEqual(noteFirst.service.explanations(noteFirst.id).map((question) => question.id), ['Q1', 'Q2'], 'the note arrived before Q2 was asked');
});

test('IR-DEC-004 AC-4: every stored answer resets read_at to NULL; a further answer is the next seq of that question and the earlier row is kept', async () => {
  const h = await harness();
  ask(h.db, h.id, 'Q1', 1, at(0));
  h.db.prepare("UPDATE decision_explanations SET read_at = ? WHERE request_id = ? AND id = 'Q1'").run(at(0), h.id);
  h.advance(60_000);
  const first = explained(h.service.explain(h.id, { item: 1, markdown: 'First.', answerer: answererB }));
  assert.equal(first.seq, 1);
  assert.equal(questionRow(h.db, h.id, 'Q1').read_at, null, 'the first answer shows the unread dot');

  h.db.prepare("UPDATE decision_explanations SET read_at = ? WHERE request_id = ? AND id = 'Q1'").run(at(2), h.id);
  h.advance(60_000);
  const further = explained(h.service.explain(h.id, { item: 1, question: 'Q1', markdown: 'Further.', answerer: { sessionKey: 'key-c', alias: 'Agent C' } }));
  assert.equal(further.question, 'Q1');
  assert.equal(further.seq, 2);
  const question = questionRow(h.db, h.id, 'Q1');
  assert.equal(question.read_at, null, 'the further answer shows the unread dot again');
  assert.equal(question.state, 'answered');
  assert.equal(question.answered_by_session_key, 'key-c', 'the latest-answer summary names the latest answerer');
  assert.deepEqual(answerRows(h.db, h.id).map((row) => [row.question_id, row.seq, row.body, row.answered_by_session_key]), [
    ['Q1', 1, 'First.', 'key-b'],
    ['Q1', 2, 'Further.', 'key-c'],
  ]);
});

test('IR-DEC-004 AC-4: an unprompted note answered again by naming its question gets seq 2', async () => {
  const h = await harness();
  const note = explained(h.service.explain(h.id, { item: 2, markdown: 'Note.', answerer: answererB }));
  h.db.prepare('UPDATE decision_explanations SET read_at = ? WHERE request_id = ? AND id = ?').run(at(1), h.id, note.question);
  const again = explained(h.service.explain(h.id, { item: 2, question: note.question, markdown: 'More.', answerer: answererB }));
  assert.equal(again.question, note.question);
  assert.equal(again.seq, 2);
  assert.equal(questionRow(h.db, h.id, note.question).read_at, null);
});

test('IR-DEC-004 AC-5: an answer to a decided, cancelled, dismissed or superseded request is recorded and answered ok with its status', async () => {
  const close: Record<string, (h: Awaited<ReturnType<typeof harness>>) => void> = {
    decided: (h) => assert.equal(h.service.submit(h.id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true),
    cancelled: (h) => assert.equal(h.service.cancel(h.id).ok, true),
    dismissed: (h) => assert.equal(h.service.dismiss(h.id).ok, true),
    superseded: (h) => assert.equal(h.service.register({ body: JSON.stringify({ ...JSON.parse(body), title: 'Newer' }), requester: requesterA, replacesId: h.id }).ok, true),
  };
  for (const [status, closeIt] of Object.entries(close)) {
    const h = await harness();
    ask(h.db, h.id, 'Q1', 1, at(0));
    closeIt(h);
    const before = requestSnapshot(h.db, h.id);
    const outcome = explained(h.service.explain(h.id, { item: 1, question: 'Q1', markdown: 'Late answer.', answerer: answererB }));
    assert.equal(outcome.decision.status, status, status);
    assert.deepEqual(answerRows(h.db, h.id).map((row) => row.body), ['Late answer.'], status + ': the late answer is recorded');
    assert.equal(requestSnapshot(h.db, h.id), before, status + ': the request is left as it was');
  }
});
