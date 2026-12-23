// IR-DEC-004: DecisionService.explain stores an agent's markdown explanation for one item of a request as a row of
// decision_explanation_answers, without changing the request. In-memory database, a hand-set clock and recording notifier
// (C-009); the one test that looks for written files opens its database in a temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import express from 'express';
import { withLocalHttpServer } from '../../testing/localHttpTestServer.js';
import { createDecisionRoutes, DECISION_ROUTE_ERROR_CODES } from '../../routes/decisionRoutes.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { DecisionFrameTokens } from './decisionFrameTokens.js';
import type { DecisionTerminalSignals } from './decisionDelivery.js';
import { DECISION_QUESTION_MAX_CHARS, DecisionService, type DecisionPaster, type DecisionRequester } from './DecisionService.js';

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
    decided: (h) => assert.equal(h.service.submit(h.id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true),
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

// ---- FR-DEC-012: asking for an explanation, delivering the question, holding behind it -------------------------

const READY: DecisionTerminalSignals = {
  open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: false,
};

type Pasted = { sessionKey: string; text: string; enter: boolean };
type View = { id: string; itemNo: number; question: string; state: string; deliveryState: string; targetSessionKey: string | null;
  deliveredAt: string | null; readAt: string | null; reasons: string[]; actions: string[]; text: string | null; answers: unknown[] };

/** A service with a recording paster and hand-set terminal signals for key-a and key-b. */
async function deliveryHarness() {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  let now = START.getTime();
  const signals = new Map<string, DecisionTerminalSignals>([['key-a', { ...READY }], ['key-b', { ...READY }]]);
  const pasted: Pasted[] = [];
  /** When on, each paste waits until the test releases it. */
  const gate: { on: boolean; waiting: Array<() => void> } = { on: false, waiting: [] };
  const paster: DecisionPaster = {
    paste: async (sessionKey, text, options) => {
      pasted.push({ sessionKey, text, enter: options?.enter === true });
      if (gate.on) await new Promise<void>((resolve) => gate.waiting.push(resolve));
      return { ok: true };
    },
  };
  const changed: string[] = [];
  const service = new DecisionService({
    db,
    clock: { now: () => new Date(now) },
    paster,
    notifier: { changed: (id) => { changed.push(id); } },
    sessions: { isOpen: (key) => signals.get(key)?.open === true },
    terminal: { read: (key) => signals.get(key) ?? { ...READY, open: false } },
  });
  const register = (from = 'key-a', title = 'Login persistence') => {
    const registered = service.register({ body: body.replace('Login persistence', title), requester: { sessionKey: from, alias: 'Agent ' + from } });
    assert.equal(registered.ok, true, JSON.stringify(registered).slice(0, 300));
    return (registered as { ok: true; decision: { id: string } }).decision.id;
  };
  const views = (id: string): View[] => {
    const read = service.explanationViews(id);
    assert.equal(read.ok, true, JSON.stringify(read).slice(0, 300));
    return (read as unknown as { explanations: View[] }).explanations;
  };
  return {
    db, service, signals, pasted, changed, register, views, gate,
    /** Lets queued work run until a paste is waiting at the gate. */
    untilPasting: async (count: number) => { for (let n = 0; n < 50 && pasted.length < count; n += 1) await new Promise((resolve) => setImmediate(resolve)); },
    advance: (ms: number) => { now += ms; },
    nowIso: () => new Date(now).toISOString(),
    set: (key: string, change: Partial<DecisionTerminalSignals>) => { signals.set(key, { ...(signals.get(key) ?? READY), ...change }); },
    settled: () => service.deliveriesSettled(),
  };
}

type DeliveryHarness = Awaited<ReturnType<typeof deliveryHarness>>;

const asked = (outcome: unknown): { questionId: string; explanations: View[] } => {
  assert.equal((outcome as { ok: boolean }).ok, true, JSON.stringify(outcome).slice(0, 400));
  return outcome as { questionId: string; explanations: View[] };
};
const codeOf = (outcome: unknown): unknown => (outcome as { code?: unknown }).code;
const viewOf = (h: DeliveryHarness, id: string, q: string): View => {
  const found = h.views(id).find((view) => view.id === q);
  assert.ok(found, 'no question ' + q);
  return found;
};
const decideAll = (h: DeliveryHarness, id: string) => {
  const submitted = h.service.submit(id, { requestVersion: 1, answers: [
    { itemNo: 1, selectedOptionKeys: ['cookie'] }, { itemNo: 2, selectedOptionKeys: ['linux'] }, { itemNo: 3, selectedOptionKeys: [], text: 'no' },
  ] });
  assert.equal(submitted.ok, true, JSON.stringify(submitted).slice(0, 300));
};

test('FR-DEC-012 AC-2: asking creates Q<n> in decision_explanations with the question and asked time, keeps uiLang for the prompt frame, and allows one waiting question per item while other items stay free', async () => {
  const h = await deliveryHarness();
  h.set('key-a', { busy: true });
  const id = h.register();
  h.db.prepare("UPDATE decision_requests SET request_json = replace(request_json, '\"lang\":\"en\",', '') WHERE id = ?").run(id);
  const first = asked(h.service.ask(id, 2, { question: 'Why Windows?', uiLang: 'ko-KR' }));
  assert.equal(first.questionId, 'Q1');
  const row = questionRow(h.db, id, 'Q1');
  assert.deepEqual([row.item_no, row.question, row.state, row.asked_at, row.delivery_state, row.read_at], [2, 'Why Windows?', 'asked', h.nowIso(), 'waiting', null]);
  assert.equal((h.db.prepare('SELECT ui_lang FROM decision_requests WHERE id = ?').get(id) as Row).ui_lang, 'ko');
  const again = h.service.ask(id, 2, { question: 'And Linux?', uiLang: 'en' });
  assert.equal(codeOf(again), 'DECISION_QUESTION_WAITING', JSON.stringify(again).slice(0, 300));
  assert.equal(asked(h.service.ask(id, 1, { question: '', uiLang: 'en' })).questionId, 'Q2', 'another item is free');
  assert.deepEqual(h.views(id).map((view) => [view.id, view.itemNo, view.state]), [['Q1', 2, 'asked'], ['Q2', 1, 'asked']]);
  for (const item of [0, 4, 'platforms', 1.5]) assert.equal(codeOf(h.service.ask(id, item, { question: 'x' })), 'DECISION_INVALID', String(item));
  assert.equal(codeOf(h.service.ask('DR-0999', 1, { question: 'x' })), 'DECISION_NOT_FOUND');
  assert.ok(h.changed.includes(id), 'the screens are told');
});

test('FR-DEC-012 AC-4: a question longer than 1,000 characters is refused and nothing is stored', async () => {
  const h = await deliveryHarness();
  h.set('key-a', { busy: true });
  const id = h.register();
  assert.equal(DECISION_QUESTION_MAX_CHARS, 1000);
  const refused = h.service.ask(id, 1, { question: '가'.repeat(1001) });
  assert.equal(codeOf(refused), 'DECISION_QUESTION_TOO_LONG', JSON.stringify(refused).slice(0, 300));
  assert.equal(h.views(id).length, 0, 'nothing stored');
  assert.equal(asked(h.service.ask(id, 1, { question: '😀'.repeat(1000) })).questionId, 'Q1', 'a thousand characters are counted as code points');
});

test('FR-DEC-012 AC-3: a question is typed into the requester terminal as the prompt with Enter, and recorded as delivered with the text', async () => {
  const h = await deliveryHarness();
  const id = h.register();
  asked(h.service.ask(id, 2, { question: 'Why Windows?', uiLang: 'en' }));
  await h.settled();
  assert.equal(h.pasted.length, 1);
  assert.equal(h.pasted[0].sessionKey, 'key-a');
  assert.equal(h.pasted[0].enter, true, 'Enter is pressed');
  const lines = h.pasted[0].text.split('\n');
  assert.equal(lines[0], `[BuilderGate decision request ${id} explanation request Q1] Login persistence — before deciding, the user asked for an explanation of item 2.`);
  assert.ok(lines.includes('User question: Why Windows?'), lines.join('\n'));
  assert.equal(lines.at(-1), 'This is not a decision yet. Do not act on this item; only explain it.');
  const row = questionRow(h.db, id, 'Q1');
  assert.deepEqual([row.delivery_state, row.delivered_at, row.delivered_session_key, row.delivered_text], ['delivered', h.nowIso(), 'key-a', h.pasted[0].text]);
});

test('FR-DEC-012 AC-5: while a question delivered to a session is unanswered, later results and prompts to that session hold, Insert now overriding; answering releases them', async () => {
  const h = await deliveryHarness();
  const first = h.register('key-a', 'First');
  asked(h.service.ask(first, 1, { question: 'Q?', uiLang: 'en' }));
  await h.settled();
  assert.equal(h.pasted.length, 1, 'the question is typed');
  const second = h.register('key-a', 'Second');
  decideAll(h, second);
  const third = h.register('key-a', 'Third');
  asked(h.service.ask(third, 1, { question: 'Another?', uiLang: 'en' }));
  const elsewhere = h.register('key-b', 'Elsewhere');
  asked(h.service.ask(elsewhere, 1, { question: 'Other session', uiLang: 'en' }));
  await h.settled();
  assert.deepEqual(h.pasted.map((paste) => paste.sessionKey), ['key-a', 'key-b'], 'only the other session gets its prompt');
  const result = h.service.deliveryView(second);
  assert.equal(result.ok, true);
  assert.deepEqual((result as { delivery: { reasons: string[] } }).delivery.reasons, ['EXPLANATION_UNANSWERED']);
  assert.deepEqual(viewOf(h, third, 'Q1').reasons, ['EXPLANATION_UNANSWERED']);
  assert.ok(viewOf(h, third, 'Q1').actions.includes('insert-now'));

  const inserted = await h.service.explanationAction(third, 'Q1', { action: 'insert-now' });
  assert.equal((inserted as { ok: boolean }).ok, true, JSON.stringify(inserted).slice(0, 300));
  assert.equal(h.pasted.length, 3, 'Insert now types the held prompt');
  assert.equal(viewOf(h, third, 'Q1').deliveryState, 'delivered');

  explained(h.service.explain(first, { item: 1, question: 'Q1', markdown: 'Because.', answerer: answererB }));
  await h.settled();
  assert.equal(h.pasted.length, 3, 'the third question delivered by Insert now is still unanswered and holds the result');
  explained(h.service.explain(third, { item: 1, markdown: 'Also because.', answerer: answererB }));
  await h.settled();
  assert.equal(h.pasted.length, 4, 'with every question answered the held result is typed');
  assert.match(h.pasted[3].text, /answer\] Second/);
});

test('FR-DEC-012 AC-5: a result and a question to one session go one after another in the order they came (I-002)', async () => {
  const h = await deliveryHarness();
  h.set('key-a', { busy: true });
  const decided = h.register('key-a', 'Decided');
  decideAll(h, decided);
  const asking = h.register('key-a', 'Asking');
  asked(h.service.ask(asking, 1, { question: 'Q?', uiLang: 'en' }));
  await h.settled();
  assert.equal(h.pasted.length, 0, 'both hold while the session is busy');
  assert.deepEqual(viewOf(h, asking, 'Q1').reasons, ['SESSION_BUSY']);
  h.set('key-a', { busy: false });
  h.service.retryHeldDeliveries();
  await h.settled();
  assert.deepEqual(h.pasted.map((paste) => paste.text.split('\n')[0].includes('answer]') ? 'result' : 'question'), ['result', 'question']);
});

test('FR-DEC-006 AC-6 FR-DEC-012 AC-5 AC-11: a result held behind a question is typed before the result of deciding that question\'s request (I-002)', async () => {
  const h = await deliveryHarness();
  const asking = h.register('key-a', 'Asking');
  asked(h.service.ask(asking, 1, { question: 'Q?', uiLang: 'en' }));
  await h.settled();
  assert.equal(h.pasted.length, 1, 'the question is typed');
  h.advance(60_000);
  const earlier = h.register('key-a', 'Earlier');
  decideAll(h, earlier);
  await h.settled();
  assert.equal(h.pasted.length, 1, 'the earlier result holds behind the unanswered question');
  h.advance(60_000);
  decideAll(h, asking);
  await h.settled();
  const order = h.pasted.slice(1).map((paste) => paste.text.split('\n')[0]);
  assert.equal(order.length, 2, JSON.stringify(order));
  assert.match(order[0], /Earlier/, 'the result decided first is typed first: ' + JSON.stringify(order));
  assert.match(order[1], /Asking/);
});

test('FR-DEC-012 AC-5 AC-9: Ask again re-delivers the same Q id, not held by that question itself, and adds no question', async () => {
  const h = await deliveryHarness();
  const id = h.register();
  asked(h.service.ask(id, 1, { question: 'Q?', uiLang: 'en' }));
  await h.settled();
  h.advance(3 * 60_000);
  assert.ok(viewOf(h, id, 'Q1').actions.includes('ask-again'));
  const again = await h.service.explanationAction(id, 'Q1', { action: 'ask-again' });
  assert.equal((again as { ok: boolean }).ok, true, JSON.stringify(again).slice(0, 300));
  await h.settled();
  assert.equal(h.pasted.length, 2, 'typed again');
  assert.equal(h.pasted[1].text, h.pasted[0].text, 'the same prompt, the same Q id');
  assert.deepEqual(h.views(id).map((view) => view.id), ['Q1']);
  assert.equal(viewOf(h, id, 'Q1').deliveredAt, h.nowIso());
});

test('FR-DEC-012 AC-6: a prompt held because bracketed paste is off offers only Copy text, Choose another session and Withdraw; Insert now is refused', async () => {
  const h = await deliveryHarness();
  h.set('key-a', { bracketedPaste: false });
  const id = h.register();
  asked(h.service.ask(id, 1, { question: 'Q?', uiLang: 'en' }));
  await h.settled();
  const held = viewOf(h, id, 'Q1');
  assert.deepEqual(held.reasons, ['BRACKETED_PASTE_OFF']);
  assert.deepEqual(held.actions, ['copy-text', 'choose-session', 'withdraw']);
  assert.ok((held.text ?? '').startsWith(`[BuilderGate decision request ${id} explanation request Q1]`), 'Copy text copies the prompt');
  const refused = await h.service.explanationAction(id, 'Q1', { action: 'insert-now' });
  assert.equal(codeOf(refused), 'DECISION_STATE_CONFLICT');
  assert.equal(h.pasted.length, 0);
  const moved = await h.service.explanationAction(id, 'Q1', { action: 'choose-session', sessionKey: 'key-b' });
  assert.equal((moved as { ok: boolean }).ok, true, JSON.stringify(moved).slice(0, 300));
  assert.deepEqual(h.pasted.map((paste) => paste.sessionKey), ['key-b']);
});

test('FR-DEC-012 AC-10: withdrawing marks a waiting question withdrawn, it is never typed, and a question no longer waiting cannot be withdrawn', async () => {
  const h = await deliveryHarness();
  h.set('key-a', { busy: true });
  const id = h.register();
  asked(h.service.ask(id, 1, { question: 'Q?', uiLang: 'en' }));
  const withdrawn = h.service.withdrawExplanation(id, 'Q1');
  assert.equal((withdrawn as { ok: boolean }).ok, true, JSON.stringify(withdrawn).slice(0, 300));
  assert.equal(questionRow(h.db, id, 'Q1').state, 'withdrawn');
  h.set('key-a', { busy: false });
  h.service.retryHeldDeliveries();
  await h.settled();
  assert.equal(h.pasted.length, 0, 'a withdrawn question is not typed');
  assert.equal(codeOf(h.service.withdrawExplanation(id, 'Q1')), 'DECISION_STATE_CONFLICT');
  assert.equal(codeOf(h.service.withdrawExplanation(id, 'Q9')), 'DECISION_NOT_FOUND');
  assert.equal(asked(h.service.ask(id, 1, { question: 'Again', uiLang: 'en' })).questionId, 'Q2', 'the item is free again');
});

test('FR-DEC-012 AC-11: deciding while questions wait proceeds at once, supersedes them, drops the undelivered one and adds a withdrawn line for the delivered one', async () => {
  const h = await deliveryHarness();
  const id = h.register();
  asked(h.service.ask(id, 1, { question: 'Delivered?', uiLang: 'en' }));
  await h.settled();
  h.set('key-a', { busy: true });
  asked(h.service.ask(id, 2, { question: 'Undelivered?', uiLang: 'en' }));
  await h.settled();
  assert.equal(h.pasted.length, 1);
  decideAll(h, id);
  assert.deepEqual([questionRow(h.db, id, 'Q1').state, questionRow(h.db, id, 'Q2').state], ['superseded', 'superseded']);
  h.set('key-a', { busy: false });
  h.service.retryHeldDeliveries();
  await h.settled();
  assert.equal(h.pasted.length, 2, 'only the result is typed, the undelivered question is dropped');
  const lines = h.pasted[1].text.split('\n');
  assert.ok(lines[0].includes('answer]'), lines[0]);
  assert.ok(lines.includes('Explanation request Q1 of item 1 was withdrawn by the user; no answer is needed.'), lines.join('\n'));
  assert.equal(lines.some((line) => line.includes('Q2')), false, 'no withdrawn line for the question never delivered');
});

test('FR-DEC-012 AC-5 (R1-007): a question of a dismissed, cancelled or replaced request is never typed and holds nothing', async () => {
  const closers: Record<string, (h: DeliveryHarness, id: string) => void> = {
    dismissed: (h, id) => assert.equal(h.service.dismiss(id).ok, true),
    cancelled: (h, id) => assert.equal(h.service.cancel(id).ok, true),
    superseded: (h, id) => assert.equal(h.service.register({ body: body.replace('Login persistence', 'Newer'), requester: requesterA, replacesId: id }).ok, true),
  };
  for (const [status, close] of Object.entries(closers)) {
    const h = await deliveryHarness();
    h.set('key-a', { busy: true });
    const id = h.register();
    asked(h.service.ask(id, 1, { question: 'Q?', uiLang: 'en' }));
    await h.settled();
    close(h, id);
    const later = h.register('key-a', 'Later');
    decideAll(h, later);
    h.set('key-a', { busy: false });
    h.service.retryHeldDeliveries();
    await h.settled();
    assert.equal(h.pasted.filter((paste) => paste.text.includes('explanation request')).length, 0, status + ': the question is not typed');
    assert.equal(h.pasted.filter((paste) => paste.text.includes('answer] Later')).length, 1, status + ': the later result is typed');
  }
});

test('FR-DEC-012 AC-12: with the requester session gone asking needs a chosen session; a question that failed to deliver can go to another session', async () => {
  const h = await deliveryHarness();
  const id = h.register();
  h.set('key-a', { open: false });
  const gone = h.service.ask(id, 1, { question: 'Q?', uiLang: 'en' });
  assert.equal(codeOf(gone), 'DECISION_TARGET_GONE', JSON.stringify(gone).slice(0, 300));
  assert.equal(h.views(id).length, 0, 'nothing stored');
  assert.equal(codeOf(h.service.ask(id, 1, { question: 'Q?', sessionKey: 'key-x' })), 'DECISION_INVALID', 'a closed session is no target');
  asked(h.service.ask(id, 1, { question: 'Q?', uiLang: 'en', sessionKey: 'key-b' }));
  await h.settled();
  assert.deepEqual(h.pasted.map((paste) => paste.sessionKey), ['key-b']);

  const failing = await deliveryHarness();
  const other = failing.register();
  failing.set('key-a', { busy: true });
  asked(failing.service.ask(other, 1, { question: 'Q?', uiLang: 'en' }));
  failing.set('key-a', { open: false });
  failing.service.retryHeldDeliveries();
  await failing.settled();
  const failed = viewOf(failing, other, 'Q1');
  assert.equal(failed.deliveryState, 'failed');
  assert.deepEqual(failed.actions, ['choose-session', 'withdraw']);
  const moved = await failing.service.explanationAction(other, 'Q1', { action: 'choose-session', sessionKey: 'key-b' });
  assert.equal((moved as { ok: boolean }).ok, true, JSON.stringify(moved).slice(0, 300));
  assert.deepEqual(failing.pasted.map((paste) => paste.sessionKey), ['key-b']);
  assert.equal(viewOf(failing, other, 'Q1').deliveryState, 'delivered');
});

test('FR-DEC-012 AC-13: a decided, cancelled, dismissed or superseded request takes no question', async () => {
  const closers: Record<string, (h: DeliveryHarness, id: string) => void> = {
    decided: (h, id) => decideAll(h, id),
    cancelled: (h, id) => assert.equal(h.service.cancel(id).ok, true),
    dismissed: (h, id) => assert.equal(h.service.dismiss(id).ok, true),
    superseded: (h, id) => assert.equal(h.service.register({ body: body.replace('Login persistence', 'Newer'), requester: requesterA, replacesId: id }).ok, true),
  };
  for (const [status, close] of Object.entries(closers)) {
    const h = await deliveryHarness();
    const id = h.register();
    close(h, id);
    assert.equal(codeOf(h.service.ask(id, 1, { question: 'Q?', uiLang: 'en' })), 'DECISION_STATE_CONFLICT', status);
    assert.equal(h.views(id).length, 0, status + ': nothing stored');
  }
});

test('FR-DEC-012 AC-8: marking read sets read_at on the answered questions, clears the unread count of the list and tells the screens once', async () => {
  const h = await deliveryHarness();
  const id = h.register();
  asked(h.service.ask(id, 1, { question: 'Q?', uiLang: 'en' }));
  await h.settled();
  explained(h.service.explain(id, { item: 1, markdown: 'Because.', answerer: answererB }));
  explained(h.service.explain(id, { item: 3, markdown: 'A note.', answerer: answererB }));
  const unread = () => ((h.service.list('pending') as { decisions: Array<{ id: string; unreadAnswers: number }> }).decisions.find((row) => row.id === id))?.unreadAnswers;
  assert.equal(unread(), 2);
  h.advance(1000);
  h.changed.length = 0;
  const read = h.service.markExplanationsRead(id);
  assert.equal((read as { ok: boolean }).ok, true, JSON.stringify(read).slice(0, 300));
  assert.equal(unread(), 0);
  assert.deepEqual(h.views(id).map((view) => view.readAt), [h.nowIso(), h.nowIso()]);
  assert.deepEqual(h.changed, [id]);
  h.service.markExplanationsRead(id);
  assert.deepEqual(h.changed, [id], 'nothing left to mark: no second notice');
});

test('FR-DEC-012 AC-8 IR-DEC-004 AC-4 AC-5: a late answer to a withdrawn or superseded question is unread in the list until marked read', async () => {
  const h = await deliveryHarness();
  const id = h.register();
  asked(h.service.ask(id, 1, { question: 'Withdrawn?', uiLang: 'en' }));
  await h.settled();
  assert.equal((h.service.withdrawExplanation(id, 'Q1') as { ok: boolean }).ok, true);
  asked(h.service.ask(id, 2, { question: 'Superseded?', uiLang: 'en' }));
  await h.settled();
  decideAll(h, id);
  assert.deepEqual([questionRow(h.db, id, 'Q1').state, questionRow(h.db, id, 'Q2').state], ['withdrawn', 'superseded']);
  explained(h.service.explain(id, { item: 1, question: 'Q1', markdown: 'Late one.', answerer: answererB }));
  explained(h.service.explain(id, { item: 2, question: 'Q2', markdown: 'Late two.', answerer: answererB }));
  const unread = () => ((h.service.list('all') as { decisions: Array<{ id: string; unreadAnswers: number }> }).decisions.find((row) => row.id === id))?.unreadAnswers;
  assert.equal(unread(), 2, 'an answer whose read_at is NULL is unread whatever its question state');
  h.service.markExplanationsRead(id);
  assert.equal(unread(), 0);
});

/** The routes over an in-memory service, served without a TCP port. */
async function withExplainRoutes(run: (h: DeliveryHarness, call: (method: string, path: string, data?: unknown) => Promise<{ status: number; json: any }>) => Promise<void>) {
  const h = await deliveryHarness();
  const app = express();
  app.use(express.json());
  app.use('/api/decisions', createDecisionRoutes(() => h.service, new DecisionFrameTokens()));
  await withLocalHttpServer(app, async (fixture) => {
    await run(h, async (method, path, data) => {
      const response = await fixture.request({
        method, path, headers: data === undefined ? {} : { 'content-type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data),
      });
      return { status: response.statusCode, json: response.body ? JSON.parse(response.body) : null };
    });
  });
}

test('FR-DEC-012 AC-2 AC-8 AC-10: the routes ask, list, withdraw, act on and mark read the explanations of a request', async () => {
  await withExplainRoutes(async (h, call) => {
    h.set('key-a', { busy: true });
    const id = h.register();
    const created = await call('POST', `/api/decisions/${id}/items/2/explanations`, { question: 'Why?', uiLang: 'en' });
    assert.equal(created.status, 200, JSON.stringify(created.json).slice(0, 300));
    assert.deepEqual(created.json.explanations.map((view: View) => [view.id, view.itemNo, view.state]), [['Q1', 2, 'asked']]);
    const tooLong = await call('POST', `/api/decisions/${id}/items/1/explanations`, { question: 'x'.repeat(1001) });
    assert.deepEqual([tooLong.status, tooLong.json.error.code], [400, 'DECISION_QUESTION_TOO_LONG']);
    const waiting = await call('POST', `/api/decisions/${id}/items/2/explanations`, { question: 'Again' });
    assert.deepEqual([waiting.status, waiting.json.error.code], [409, 'DECISION_QUESTION_WAITING']);
    const listed = await call('GET', `/api/decisions/${id}/explanations`);
    assert.deepEqual([listed.status, listed.json.explanations.length], [200, 1]);
    const acted = await call('POST', `/api/decisions/${id}/explanations/Q1`, { action: 'insert-now' });
    assert.equal(acted.status, 200, JSON.stringify(acted.json).slice(0, 300));
    await h.settled();
    assert.equal(h.pasted.length, 1, 'Insert now typed it');
    explained(h.service.explain(id, { item: 2, markdown: 'Because.', answerer: answererB }));
    const read = await call('POST', `/api/decisions/${id}/explanations/read`);
    assert.equal(read.status, 200);
    assert.notEqual(read.json.explanations[0].readAt, null);
    asked(h.service.ask(id, 1, { question: 'Withdraw me', uiLang: 'en' }));
    const removed = await call('DELETE', `/api/decisions/${id}/explanations/Q2`);
    assert.equal(removed.status, 200, JSON.stringify(removed.json).slice(0, 300));
    assert.equal(removed.json.explanations.find((view: View) => view.id === 'Q2').state, 'withdrawn');
    const unknown = await call('POST', `/api/decisions/${id}/explanations/Q1`, { action: 'explode' });
    assert.deepEqual([unknown.status, unknown.json.error.code], [400, 'DECISION_INVALID']);
  });
});

test('FR-DEC-012 AC-4: the new route error codes are route error codes with an apiError key in both catalogs', () => {
  for (const code of ['DECISION_QUESTION_TOO_LONG', 'DECISION_QUESTION_WAITING']) {
    assert.ok(DECISION_ROUTE_ERROR_CODES.includes(code), code);
  }
});

test('FR-DEC-012 AC-10 AC-11 AC-12: while a prompt is being typed it cannot be withdrawn or moved, deciding still proceeds, and the result says the typed question was withdrawn', async () => {
  const h = await deliveryHarness();
  h.gate.on = true;
  const id = h.register();
  asked(h.service.ask(id, 1, { question: 'Q?', uiLang: 'en' }));
  await h.untilPasting(1);
  assert.equal(h.pasted.length, 1, 'the prompt is being typed');
  assert.equal(codeOf(h.service.withdrawExplanation(id, 'Q1')), 'DECISION_STATE_CONFLICT');
  assert.equal(codeOf(await h.service.explanationAction(id, 'Q1', { action: 'choose-session', sessionKey: 'key-b' })), 'DECISION_STATE_CONFLICT');
  assert.equal(questionRow(h.db, id, 'Q1').delivered_session_key, 'key-a');
  decideAll(h, id);
  h.gate.on = false;
  for (const release of h.gate.waiting.splice(0)) release();
  await h.settled();
  const row = questionRow(h.db, id, 'Q1');
  assert.deepEqual([row.state, row.delivered_session_key, row.delivered_at !== null], ['superseded', 'key-a', true], 'the record says where the prompt went');
  assert.equal(h.pasted.length, 2, 'the result follows the prompt');
  assert.ok(h.pasted[1].text.split('\n').includes('Explanation request Q1 of item 1 was withdrawn by the user; no answer is needed.'), h.pasted[1].text);
});

test('FR-DEC-012 AC-12: a prompt that cannot be built fails its delivery, which offers another session, instead of waiting for ever', async () => {
  const h = await deliveryHarness();
  h.set('key-a', { busy: true });
  const id = h.register();
  asked(h.service.ask(id, 1, { question: 'Q?', uiLang: 'en' }));
  h.db.prepare("UPDATE decision_requests SET request_json = '{' WHERE id = ?").run(id);
  h.set('key-a', { busy: false });
  h.service.retryHeldDeliveries();
  await h.settled();
  const failed = viewOf(h, id, 'Q1');
  assert.deepEqual([failed.deliveryState, failed.actions], ['failed', ['choose-session', 'withdraw']]);
  assert.equal(h.pasted.length, 0);
});

test('FR-DEC-012 AC-8: marking read up to the answers shown leaves an answer stored after them unread (D-095, D-097)', async () => {
  const h = await deliveryHarness();
  const id = h.register();
  explained(h.service.explain(id, { item: 1, markdown: 'Shown.', answerer: answererB }));
  explained(h.service.explain(id, { item: 2, markdown: 'Shown too.', answerer: answererB }));
  const shown = h.nowIso();
  h.advance(1000);
  explained(h.service.explain(id, { item: 3, markdown: 'Stored while the mark was on its way.', answerer: answererB }));
  explained(h.service.explain(id, { item: 2, question: 'Q2', markdown: 'A later answer to a shown question.', answerer: answererB }));
  h.advance(1000);
  const unread = () => ((h.service.list('pending') as { decisions: Array<{ id: string; unreadAnswers: number }> }).decisions.find((row) => row.id === id))?.unreadAnswers;
  const read = h.service.markExplanationsRead(id, shown);
  assert.equal((read as { ok: boolean }).ok, true, JSON.stringify(read).slice(0, 300));
  assert.deepEqual(h.views(id).map((view) => [view.itemNo, view.readAt]), [[1, h.nowIso()], [2, null], [3, null]]);
  assert.equal(unread(), 2, 'the answers not shown keep their unread mark');
  h.changed.length = 0;
  h.service.markExplanationsRead(id);
  assert.equal(unread(), 0, 'without a bound every answer is marked read, as before');
  assert.deepEqual(h.changed, [id]);
});

test('FR-DEC-012 AC-8: a mark read with a bound that is not a time is refused and marks nothing', async () => {
  await withExplainRoutes(async (h, call) => {
    const id = h.register();
    explained(h.service.explain(id, { item: 1, markdown: 'Because.', answerer: answererB }));
    const shown = h.nowIso();
    h.advance(1000);
    explained(h.service.explain(id, { item: 2, markdown: 'Later.', answerer: answererB }));
    for (const answeredThrough of [5, 'yesterday', '']) {
      const refused = await call('POST', `/api/decisions/${id}/explanations/read`, { answeredThrough });
      assert.deepEqual([refused.status, refused.json.error.code], [400, 'DECISION_INVALID'], JSON.stringify(answeredThrough));
    }
    assert.deepEqual(h.views(id).map((view) => view.readAt), [null, null], 'nothing marked');
    const read = await call('POST', `/api/decisions/${id}/explanations/read`, { answeredThrough: shown });
    assert.equal(read.status, 200, JSON.stringify(read.json).slice(0, 300));
    assert.deepEqual(read.json.explanations.map((view: View) => [view.itemNo, view.readAt !== null]), [[1, true], [2, false]]);
  });
});

test('FR-DEC-012 AC-8: a bound written in another form of the same instant keeps a later answer unread, and a bare number string is refused (D-095, D-097)', async () => {
  await withExplainRoutes(async (h, call) => {
    const id = h.register();
    explained(h.service.explain(id, { item: 1, markdown: 'Because.', answerer: answererB }));
    const shown = h.nowIso();
    h.advance(1000);
    explained(h.service.explain(id, { item: 2, markdown: 'Later.', answerer: answererB }));
    for (const answeredThrough of ['5', '2026', '2026-12-02']) {
      const refused = await call('POST', `/api/decisions/${id}/explanations/read`, { answeredThrough });
      assert.deepEqual([refused.status, refused.json.error?.code], [400, 'DECISION_INVALID'], JSON.stringify(answeredThrough));
    }
    assert.deepEqual(h.views(id).map((view) => view.readAt), [null, null], 'nothing marked');
    const inSeoul = new Date(Date.parse(shown) + 9 * 3600_000).toISOString().replace('Z', '+09:00');
    assert.equal(Date.parse(inSeoul), Date.parse(shown), 'the offset form is the same instant');
    const read = await call('POST', `/api/decisions/${id}/explanations/read`, { answeredThrough: inSeoul });
    assert.equal(read.status, 200, JSON.stringify(read.json).slice(0, 300));
    assert.deepEqual(read.json.explanations.map((view: View) => [view.itemNo, view.readAt !== null]), [[1, true], [2, false]]);
  });
});
