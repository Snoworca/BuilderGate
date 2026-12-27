// FR-DEC-001: DecisionService owns every decision request rule. In-memory database (which also holds the request
// bodies), a hand-set clock and recording paster, notifier and session directory (C-009: no network, file system or clock).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { readFileSync } from 'node:fs';
import { DECISION_FAILURE_STATUS } from '../../routes/decisionRoutes.js';
import { listDecisionAnswers, openDecisionDatabase } from './decisionDatabase.js';
import { DECISION_TERMINAL_FRAME, formatDecisionResult } from './decisionTerminalText.js';
import type { DecisionTerminalSignals } from './decisionDelivery.js';
import {
  DECISION_STALE_AFTER_MS,
  DECISION_STATUS_TRANSITIONS,
  DecisionService,
  type DecisionPaster,
  type DecisionRequester,
} from './DecisionService.js';

const START = new Date('2026-12-02T00:00:00.000Z');

const body = (title = 'Login persistence') => JSON.stringify({
  title,
  lang: 'en',
  items: [
    { title: 'Token store', type: 'single', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] },
    { title: 'Platforms', type: 'multiple', options: [{ key: 'linux', label: 'Linux' }, { key: 'win', label: 'Windows' }] },
    { title: 'Anything else?', type: 'text' },
  ],
});

const requesterA: DecisionRequester = {
  sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a', agentKind: 'claude', workspaceId: 'ws-1', workspaceName: 'One', cwd: '/work/a',
};
const requesterB: DecisionRequester = { ...requesterA, sessionKey: 'key-b', alias: 'Agent B', tabId: 'tab-b' };

const everPasted: Array<{ sessionKey: string; text: string }> = [];
after(() => {
  assert.deepEqual(everPasted, [], 'no test typed into a terminal, not even from a timer');
});

/** Runs before a statement whose SQL it matches; armed by a test, a pass-through otherwise. */
type StatementHook = { match: RegExp; before: () => void } | undefined;

async function harness() {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  // Installed before the service exists, so every statement the service ever prepares passes through it.
  const realPrepare = db.prepare.bind(db);
  const hook: { current: StatementHook } = { current: undefined };
  (db as { prepare: SqliteDatabase['prepare'] }).prepare = (sql: string) => {
    const statement = realPrepare(sql);
    return {
      get: statement.get.bind(statement),
      all: statement.all.bind(statement),
      run: (...params: unknown[]) => {
        const armed = hook.current;
        if (armed && armed.match.test(sql)) armed.before();
        return statement.run(...params);
      },
    };
  };
  let now = START.getTime();
  const pasted: Array<{ sessionKey: string; text: string }> = [];
  // A decision request never types on its own in these tests: any call is recorded and fails the test,
  // also one made later from a timer (checked once more after the last test).
  const paster: DecisionPaster = {
    paste: (sessionKey, text) => {
      pasted.push({ sessionKey, text });
      everPasted.push({ sessionKey, text });
      throw new Error(`unexpected paste into ${sessionKey}`);
    },
  };
  const changed: string[] = [];
  const open = new Set(['key-a', 'key-b']);
  const service = new DecisionService({
    db,
    clock: { now: () => new Date(now) },
    paster,
    notifier: { changed: (id) => { changed.push(id); } },
    sessions: { isOpen: (key) => open.has(key) },
  });
  return {
    db, realPrepare, hook, service, pasted, changed, open,
    /** Replaces the stored body of a request, null for a lost one; through the real statement, so no hook fires. */
    setBody: (id: string, text: string | null) => {
      realPrepare('UPDATE decision_requests SET request_json = ? WHERE id = ?').run(text, id);
    },
    requestCount: () => Number((realPrepare('SELECT count(*) AS n FROM decision_requests').get() as { n: number }).n),
    advance: (ms: number) => { now += ms; },
    register: (requester = requesterA, text = body()) => {
      const result = service.register({ body: text, requester });
      assert.equal(result.ok, true, JSON.stringify(result));
      return (result as { ok: true; decision: { id: string } }).decision.id;
    },
  };
}

/** The rows of a list call that must succeed. */
function listRows(service: DecisionService, filter?: string) {
  const listed = service.list(filter);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  return (listed as Extract<typeof listed, { ok: true }>).decisions;
}

const statusOf = (db: SqliteDatabase, id: string) =>
  (db.prepare('SELECT status FROM decision_requests WHERE id = ?').get(id) as { status: string }).status;

function addExplanation(db: SqliteDatabase, requestId: string, id: string, state: string, deliveryState: string): void {
  db.prepare(`INSERT INTO decision_explanations (id, request_id, item_no, question, asked_at, state, delivery_state)
    VALUES (?, ?, 1, 'why?', '2026-12-02T00:00:00.000Z', ?, ?)`).run(id, requestId, state, deliveryState);
}

const explanationStates = (db: SqliteDatabase, requestId: string) =>
  Object.fromEntries((db.prepare('SELECT id, state FROM decision_explanations WHERE request_id = ? ORDER BY id').all(requestId) as Array<{ id: string; state: string }>)
    .map((row) => [row.id, row.state]));

test('FR-DEC-001 AC-2 DecisionService runs on an in-memory database, which is also its body store, through the clock, paster, notifier and session directory it is given', async () => {
  const h = await harness();
  const id = h.register();
  const got = h.service.get(id);
  assert.equal(got.ok, true);
  if (!got.ok) return;
  assert.equal(got.decision.createdAt, START.toISOString(), 'the creation time comes from the injected clock');
  assert.equal('docPath' in got.decision, false, 'no file path');
  assert.equal((h.db.prepare('SELECT request_json FROM decision_requests WHERE id = ?').get(id) as { request_json: string }).request_json, body(),
    'the body went to the in-memory database');
  assert.deepEqual(got.decision.request, JSON.parse(body()));
  h.setBody(id, body('Read from the database'));
  assert.equal((h.service.get(id) as { ok: true; decision: { request: { title: string } } }).decision.request.title, 'Read from the database',
    'the service reads the body from the database it was given, not from a store of its own');
  assert.equal(got.decision.requesterAlive, true, 'the session directory answered for the requester');
  assert.deepEqual(h.changed, [id], 'the notifier heard of the new request');
  h.open.delete('key-a');
  assert.equal((h.service.get(id) as { ok: true; decision: { requesterAlive: boolean } }).decision.requesterAlive, false);
});

test('FR-DEC-001 AC-3 of two concurrent submits for one pending request exactly one succeeds and the other gets the current state', async () => {
  const h = await harness();
  const id = h.register();
  h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] });
  const results = await Promise.all([
    Promise.resolve().then(() => h.service.submit(id, { requestVersion: 1 })),
    Promise.resolve().then(() => h.service.submit(id, { requestVersion: 1 })),
  ]);
  const winners = results.filter((result) => result.ok);
  const losers = results.filter((result) => !result.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  const loser = losers[0] as { ok: false; code: string; decision: { status: string; revision: number } };
  assert.equal(loser.code, 'DECISION_STATE_CONFLICT');
  assert.equal(loser.decision.status, 'decided');
  assert.equal(loser.decision.revision, 1);
  assert.equal(listDecisionAnswers(h.db, id, 1).length, 1, 'the decided revision was written once');
  assert.equal(listDecisionAnswers(h.db, id, 2).length, 0);
});

test('FR-DEC-001 AC-3 a submit whose request was decided by another screen after it started still loses: the update itself carries WHERE status=pending', async () => {
  const h = await harness();
  const id = h.register();
  // Another screen's submit commits between this submit's start and its write.
  let raced = false;
  h.hook.current = {
    match: /^\s*UPDATE\s+decision_requests\b/i,
    before: () => {
      h.hook.current = undefined;
      raced = true;
      h.realPrepare("UPDATE decision_requests SET status = 'decided', revision = 1 WHERE id = ?").run(id);
    },
  };
  const result = h.service.submit(id, { requestVersion: 1 });
  assert.equal(raced, true, 'the submit wrote through a conditional UPDATE');
  assert.equal(result.ok, false);
  assert.equal((result as { code: string }).code, 'DECISION_STATE_CONFLICT');
  assert.equal((result as { decision: { revision: number } }).decision.revision, 1, 'the other screen\'s decision stands');
});

test('FR-DEC-001 AC-3 a submit whose answers cannot be written leaves the request pending: status and answers change in one transaction', async () => {
  const h = await harness();
  const id = h.register();
  h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] });
  // The answers fail only after the status update has run, so a status written outside their transaction would stay.
  let statusUpdated = false;
  let answersFailed = false;
  h.hook.current = {
    match: /^\s*UPDATE\s+decision_requests\b/i,
    before: () => {
      statusUpdated = true;
      h.hook.current = { match: /\bdecision_answers\b/i, before: () => { answersFailed = true; throw new Error('disk full'); } };
    },
  };
  assert.throws(() => h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 2, selectedOptionKeys: ['win'] }] }), /disk full/);
  h.hook.current = undefined;
  assert.equal(statusUpdated && answersFailed, true, 'the status update ran and the answer write after it failed');
  const got = h.service.get(id) as { ok: true; decision: { status: string; revision: number; deliveryState: string } };
  assert.equal(got.decision.status, 'pending');
  assert.equal(got.decision.revision, 0);
  assert.equal(got.decision.deliveryState, 'none');
  assert.equal(listDecisionAnswers(h.db, id, 1).length, 0);
  assert.deepEqual(listDecisionAnswers(h.db, id, 0).map((answer) => answer.itemNo), [1]);
  assert.equal(h.service.submit(id, { requestVersion: 1 }).ok, true, 'the request can still be decided');
});

test('FR-DEC-001 AC-4 a selection, own text or note is stored as the draft in decision_answers revision 0, merged per item, last write wins', async () => {
  const h = await harness();
  const id = h.register();
  const first = h.service.saveDraft(id, {
    answers: [
      { itemNo: 1, selectedOptionKeys: ['cookie'], note: 'first note' },
      { itemNo: 2, selectedOptionKeys: ['linux'] },
    ],
    overallNote: 'overall one',
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const second = h.service.saveDraft(id, { answers: [{ itemNo: 2, selectedOptionKeys: ['linux', 'win'], otherText: 'BSD' }, { itemNo: 3, selectedOptionKeys: [], text: 'ship it' }] });
  assert.equal(second.ok, true);
  const draft = listDecisionAnswers(h.db, id, 0);
  assert.deepEqual(draft.map((answer) => [answer.itemNo, answer.selectedOptionKeys, answer.otherText, answer.text, answer.note]), [
    [1, ['cookie'], null, null, 'first note'],
    [2, ['linux', 'win'], 'BSD', null, null],
    [3, [], null, 'ship it', null],
  ]);
  const got = h.service.get(id) as { ok: true; decision: { status: string; revision: number; overallNote: string; draft: unknown[] } };
  assert.equal(got.decision.status, 'pending', 'a draft decides nothing');
  assert.equal(got.decision.revision, 0);
  assert.equal(got.decision.overallNote, 'overall one', 'a draft without a note keeps the earlier note');
  assert.equal(got.decision.draft.length, 3);
});

test('FR-DEC-001 AC-4 a draft naming an item the request does not have is refused and stores nothing', async () => {
  const h = await harness();
  const id = h.register();
  const result = h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }, { itemNo: 4, selectedOptionKeys: [] }] });
  assert.equal(result.ok, false);
  assert.equal((result as { code: string }).code, 'DECISION_INVALID');
  assert.equal(listDecisionAnswers(h.db, id, 0).length, 0);
});

test('FR-DEC-001 AC-5 closing a pending request without deciding dismisses it, supersedes its waiting questions and types nothing', async () => {
  const h = await harness();
  const id = h.register();
  addExplanation(h.db, id, 'Q1', 'asked', 'waiting');
  addExplanation(h.db, id, 'Q2', 'asked', 'delivered');
  addExplanation(h.db, id, 'Q3', 'answered', 'delivered');
  const result = h.service.dismiss(id);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(statusOf(h.db, id), 'dismissed');
  assert.deepEqual(explanationStates(h.db, id), { Q1: 'superseded', Q2: 'superseded', Q3: 'answered' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.pasted, [], 'nothing was typed into any terminal');
  assert.equal((h.service.get(id) as { ok: true; decision: { deliveryState: string } }).decision.deliveryState, 'none');
});

test('FR-DEC-001 AC-6 a requester uploading the body of its own pending request gets that id as duplicateOf and no new request', async () => {
  const h = await harness();
  const id = h.register();
  const again = h.service.register({ body: body(), requester: requesterA });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.duplicateOf, id);
  assert.equal(again.decision.id, id);
  assert.equal(h.requestCount(), 1);
});

test('FR-DEC-001 AC-6 another requester, another body or a request no longer pending makes a new request', async () => {
  const h = await harness();
  const id = h.register();
  const other = h.service.register({ body: body(), requester: requesterB });
  assert.equal(other.ok && other.duplicateOf, null);
  const changedBody = h.service.register({ body: body('Another title'), requester: requesterA });
  assert.equal(changedBody.ok && changedBody.duplicateOf, null);
  h.service.dismiss(id);
  const afterClose = h.service.register({ body: body(), requester: requesterA });
  assert.equal(afterClose.ok && afterClose.duplicateOf, null);
  assert.equal(h.requestCount(), 4);
});

test('FR-DEC-001 AC-6 a body that is not a JSON request is refused with DECISION_INVALID and stores nothing', async () => {
  const h = await harness();
  const result = h.service.register({ body: '{not json', requester: requesterA });
  assert.equal(result.ok, false);
  assert.equal((result as { code: string }).code, 'DECISION_INVALID');
  assert.equal(h.requestCount(), 0);
  assert.deepEqual(h.changed, []);
});

test('FR-DEC-001 AC-7 a pending request older than 24 hours is flagged stale in the list and kept', async () => {
  const h = await harness();
  const old = h.register();
  const decided = h.register(requesterA, body('Decided one'));
  h.service.submit(decided, { requestVersion: 1 });
  h.advance(DECISION_STALE_AFTER_MS);
  const fresh = h.register(requesterB);
  const atLimit = listRows(h.service, 'all');
  assert.equal(atLimit.find((row) => row.id === old)?.stale, false, 'exactly 24 hours is not older than 24 hours');
  h.advance(1);
  const rows = listRows(h.service, 'all');
  assert.deepEqual(rows.map((row) => [row.id, row.stale]), [[old, true], [decided, false], [fresh, false]]);
  h.advance(30 * DECISION_STALE_AFTER_MS);
  assert.deepEqual(listRows(h.service, 'all').map((row) => row.id), [old, decided, fresh], 'no request is deleted or expired');
  assert.equal(statusOf(h.db, old), 'pending');
  assert.equal(h.service.get(old).ok, true);
});

test('FR-DEC-001 AC-7 the list filters by state, pending by default, longest wait first, and carries no request body', async () => {
  const h = await harness();
  const first = h.register();
  h.advance(1_000);
  const second = h.register(requesterB);
  h.advance(1_000);
  const closed = h.register(requesterA, body('Closed'));
  h.service.dismiss(closed);
  assert.deepEqual(listRows(h.service).map((row) => row.id), [first, second]);
  assert.deepEqual(listRows(h.service, 'dismissed').map((row) => row.id), [closed]);
  assert.deepEqual(listRows(h.service, 'decided'), []);
  const row = listRows(h.service)[0] as unknown as Record<string, unknown>;
  assert.equal(row.request, undefined);
  assert.equal(row.draft, undefined);
  assert.equal(Object.values(row).includes(body()), false, 'no request body in a list row');
  assert.equal('docPath' in row, false);
  assert.equal(row.itemCount, 3);
  assert.equal(row.pendingQuestions, 0);
});

test('FR-DEC-008 AC-2 a list row carries its draft progress: the items whose draft holds an answer', async () => {
  const h = await harness();
  const drafted = h.register();
  const untouched = h.register(requesterB);
  const written = h.register(requesterB, body('Written'));
  h.service.saveDraft(written, { answers: [{ itemNo: 3, selectedOptionKeys: [], text: 'ship it' }] });
  h.service.saveDraft(drafted, {
    answers: [
      { itemNo: 1, selectedOptionKeys: ['cookie'] },
      { itemNo: 2, selectedOptionKeys: [], via: 'deferred' },
      { itemNo: 3, selectedOptionKeys: [], text: '   ' },
    ],
  });
  const rows = listRows(h.service, 'all') as unknown as Array<Record<string, unknown>>;
  assert.equal(rows.find((row) => row.id === drafted)?.draftAnswered, 2, 'a chosen option and Decide later count, blank text does not');
  assert.equal(rows.find((row) => row.id === untouched)?.draftAnswered, 0);
  assert.equal(rows.find((row) => row.id === written)?.draftAnswered, 1, 'written text counts');
});

test('FR-DEC-008 AC-2 a text answer of only newlines or tabs is blank, as the window and the submit check read it, so it is not draft progress', async () => {
  const h = await harness();
  const id = h.register();
  h.service.saveDraft(id, { answers: [{ itemNo: 3, selectedOptionKeys: [], text: '\n\t\n' }] });
  const rows = listRows(h.service, 'all') as unknown as Array<Record<string, unknown>>;
  assert.equal(rows.find((row) => row.id === id)?.draftAnswered, 0, 'whitespace-only text is not an answer');
});

test('FR-DEC-008 AC-2 a multiple item counts as draft progress only from its min, as the window and the submit check read it', async () => {
  const h = await harness();
  const minBody = JSON.stringify({
    title: 'Min', lang: 'en',
    items: [{ title: 'Platforms', type: 'multiple', min: 2, options: [{ key: 'linux', label: 'Linux' }, { key: 'win', label: 'Windows' }, { key: 'mac', label: 'macOS' }] }],
  });
  const below = h.register(requesterA, minBody);
  const reached = h.register(requesterB, minBody);
  h.service.saveDraft(below, { answers: [{ itemNo: 1, selectedOptionKeys: ['linux'] }] });
  h.service.saveDraft(reached, { answers: [{ itemNo: 1, selectedOptionKeys: ['linux'], otherText: 'BSD' }] });
  const rows = listRows(h.service, 'all') as unknown as Array<Record<string, unknown>>;
  assert.equal(rows.find((row) => row.id === below)?.draftAnswered, 0, 'one of a min of two is not answered yet');
  assert.equal(rows.find((row) => row.id === reached)?.draftAnswered, 1, 'an option and written own text reach a min of two');
});

test('FR-DEC-009 AC-1 a list row counts the answered explanation questions not yet read, which the header shows as a dot', async () => {
  const h = await harness();
  const read = h.register();
  const unread = h.register(requesterB);
  addExplanation(h.db, unread, 'Q-1', 'answered', 'delivered');
  addExplanation(h.db, unread, 'Q-2', 'answered', 'delivered');
  addExplanation(h.db, unread, 'Q-3', 'asked', 'waiting');
  addExplanation(h.db, read, 'Q-4', 'answered', 'delivered');
  // An answered question has its answer row (IR-DEC-004 AC-2); the unread count reads that row with read_at.
  for (const [requestId, questionId] of [[unread, 'Q-1'], [unread, 'Q-2'], [read, 'Q-4']]) {
    h.db.prepare(`INSERT INTO decision_explanation_answers (request_id, question_id, seq, body, answered_at, answered_by_session_key, answered_by_alias)
      VALUES (?, ?, 1, 'because', '2026-12-02T00:30:00.000Z', 'key-b', 'Agent B')`).run(requestId, questionId);
  }
  h.realPrepare("UPDATE decision_explanations SET read_at = '2026-12-02T01:00:00.000Z' WHERE id IN ('Q-2', 'Q-4')").run();
  const rows = listRows(h.service, 'all');
  assert.equal(rows.find((row) => row.id === unread)?.unreadAnswers, 1, 'an answered question with no read_at is unread; an asked one is not answered yet');
  assert.equal(rows.find((row) => row.id === read)?.unreadAnswers, 0);
});

test('FR-DEC-001 AC-8 when the requester tab closes its requests are kept and reported with requesterAlive false', async () => {
  const h = await harness();
  const id = h.register();
  const otherId = h.register(requesterB);
  h.changed.length = 0;
  h.open.delete('key-a');
  h.service.requestersGone(['key-a']);
  const rows = listRows(h.service);
  assert.deepEqual(rows.map((row) => [row.id, row.requesterAlive]), [[id, false], [otherId, true]]);
  assert.equal(statusOf(h.db, id), 'pending');
  assert.deepEqual(h.changed, [id], 'the screens hear that its requester is gone');
});

test('FR-DEC-001 AC-10 the status transitions are exactly those of design 6.3', () => {
  assert.deepEqual(DECISION_STATUS_TRANSITIONS, {
    pending: ['decided', 'cancelled', 'dismissed', 'superseded'],
    decided: ['pending'],
    cancelled: [],
    dismissed: [],
    superseded: [],
  });
});

test('FR-DEC-001 AC-10 pending goes to decided, cancelled or dismissed; each closed request refuses every further change with its current state', async () => {
  const h = await harness();
  const decided = h.register(requesterA, body('d'));
  const cancelled = h.register(requesterA, body('c'));
  const dismissed = h.register(requesterA, body('x'));
  assert.equal(h.service.submit(decided, { requestVersion: 1 }).ok, true);
  assert.equal(h.service.cancel(cancelled).ok, true);
  assert.equal(h.service.dismiss(dismissed).ok, true);
  assert.deepEqual([statusOf(h.db, decided), statusOf(h.db, cancelled), statusOf(h.db, dismissed)], ['decided', 'cancelled', 'dismissed']);
  const attempts: Array<[string, string, () => unknown]> = [
    ['dismiss a decided request', decided, () => h.service.dismiss(decided)],
    ['cancel a decided request', decided, () => h.service.cancel(decided)],
    ['draft a decided request', decided, () => h.service.saveDraft(decided, { answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] })],
    ['submit a cancelled request', cancelled, () => h.service.submit(cancelled, { requestVersion: 1 })],
    ['dismiss a cancelled request', cancelled, () => h.service.dismiss(cancelled)],
    ['cancel a dismissed request', dismissed, () => h.service.cancel(dismissed)],
    ['submit a dismissed request', dismissed, () => h.service.submit(dismissed, { requestVersion: 1 })],
    ['reopen a cancelled request', cancelled, () => h.service.cancelDelivery(cancelled)],
  ];
  for (const [label, id, attempt] of attempts) {
    const before = statusOf(h.db, id);
    const result = attempt() as { ok: boolean; code?: string; decision?: { id: string; status: string } };
    assert.equal(result.ok, false, label);
    assert.equal(result.code, 'DECISION_STATE_CONFLICT', label);
    assert.equal(result.decision?.id, id, label);
    assert.equal(result.decision?.status, before, `${label}: the answer is the current state`);
    assert.equal(statusOf(h.db, id), before, `${label}: nothing changed`);
  }
});

test('FR-DEC-001 AC-10 a decided request returns to pending only by cancel and edit of a waiting delivery, keeping its answers as the draft', async () => {
  const h = await harness();
  const id = h.register();
  h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] });
  assert.equal(h.service.cancelDelivery(id).ok, false, 'a pending request has no delivery to cancel');
  const submitted = h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 2, selectedOptionKeys: ['win'] }] });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const decided = h.service.get(id) as { ok: true; decision: { status: string; revision: number; deliveryState: string; answers: Array<{ itemNo: number }> } };
  assert.equal(decided.decision.status, 'decided');
  assert.equal(decided.decision.revision, 1);
  assert.equal(decided.decision.deliveryState, 'waiting');
  assert.deepEqual(decided.decision.answers.map((answer) => answer.itemNo), [1, 2]);
  const reopened = h.service.cancelDelivery(id);
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  const got = h.service.get(id) as { ok: true; decision: { status: string; revision: number; deliveryState: string; draft: Array<{ itemNo: number; selectedOptionKeys: string[] }> } };
  assert.equal(got.decision.status, 'pending');
  assert.equal(got.decision.revision, 0);
  assert.equal(got.decision.deliveryState, 'none');
  assert.deepEqual(got.decision.draft.map((answer) => [answer.itemNo, answer.selectedOptionKeys]), [[1, ['cookie']], [2, ['win']]]);
});

test('FR-DEC-001 AC-10 after cancel and edit the request is decided again: the edited answers become revision 1 and the cancelled ones are gone', async () => {
  const h = await harness();
  const id = h.register();
  assert.equal(h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  assert.equal(h.service.cancelDelivery(id).ok, true);
  const again = h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }, { itemNo: 3, selectedOptionKeys: [], text: 'ship it' }] });
  assert.equal(again.ok, true, JSON.stringify(again));
  if (!again.ok) return;
  assert.equal(again.decision.status, 'decided');
  assert.equal(again.decision.revision, 1);
  assert.equal(again.decision.deliveryState, 'waiting');
  assert.deepEqual(again.decision.answers.map((answer) => [answer.itemNo, answer.selectedOptionKeys, answer.text]), [
    [1, ['local'], null],
    [3, [], 'ship it'],
  ]);
  assert.equal(listDecisionAnswers(h.db, id, 2).length, 0, 'no revision beyond the current one was written');
});

test('FR-DEC-001 AC-10 a decided request whose delivery is no longer waiting stays decided', async () => {
  const h = await harness();
  const id = h.register();
  h.service.submit(id, { requestVersion: 1 });
  h.db.prepare("UPDATE decision_requests SET delivery_state = 'delivered' WHERE id = ?").run(id);
  const result = h.service.cancelDelivery(id) as { ok: boolean; code?: string; decision?: { status: string; deliveryState: string } };
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DECISION_STATE_CONFLICT');
  assert.equal(result.decision?.status, 'decided');
  assert.equal(result.decision?.deliveryState, 'delivered');
});

test('FR-DEC-001 AC-10 an unknown id answers DECISION_NOT_FOUND for every operation', async () => {
  const h = await harness();
  for (const result of [
    h.service.get('DR-0999'),
    h.service.saveDraft('DR-0999', { answers: [] }),
    h.service.submit('DR-0999', { requestVersion: 1 }),
    h.service.dismiss('DR-0999'),
    h.service.cancel('DR-0999'),
    h.service.cancelDelivery('DR-0999'),
  ]) {
    assert.equal(result.ok, false);
    assert.equal((result as { code: string }).code, 'DECISION_NOT_FOUND');
  }
});

test('FR-DEC-001 AC-5 AC-10 cancel closes a pending request and supersedes its waiting questions', async () => {
  const h = await harness();
  const id = h.register();
  addExplanation(h.db, id, 'Q1', 'asked', 'waiting');
  assert.equal(h.service.cancel(id).ok, true);
  assert.equal(statusOf(h.db, id), 'cancelled');
  assert.deepEqual(explanationStates(h.db, id), { Q1: 'superseded' });
});

test('FR-DEC-001 AC-1 AC-7 an unknown list filter is refused by the service with DECISION_INVALID, so REST and MCP answer alike', async () => {
  const h = await harness();
  h.register();
  const listed = h.service.list('bogus');
  assert.equal(listed.ok, false);
  assert.equal((listed as { code: string }).code, 'DECISION_INVALID');
  assert.equal(listRows(h.service, 'all').length, 1);
});

test('FR-DEC-001 AC-6 a body that cannot be stored as written (a lone surrogate) is refused with DECISION_INVALID instead of throwing', async () => {
  const h = await harness();
  const text = '{"title":"' + String.fromCharCode(0xd800) + '","items":[{"type":"text"}]}';
  const result = h.service.register({ body: text, requester: requesterA });
  assert.equal(result.ok, false);
  assert.equal((result as { code: string }).code, 'DECISION_INVALID');
  assert.equal(h.requestCount(), 0);
});

test('FR-DEC-001 AC-10 a change to a closed request answers its current state even when the change itself is malformed', async () => {
  const h = await harness();
  const id = h.register();
  h.service.dismiss(id);
  for (const result of [
    h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 9, selectedOptionKeys: [] }] }),
    h.service.saveDraft(id, { answers: [{ itemNo: 9, selectedOptionKeys: [] }] }),
  ]) {
    assert.equal(result.ok, false);
    assert.equal((result as { code: string }).code, 'DECISION_STATE_CONFLICT');
    assert.equal((result as { decision: { status: string } }).decision.status, 'dismissed');
  }
});

test('FR-DEC-001 AC-1 DR-DEC-001 AC-4 AC-7 a request whose request_json is NULL or cut short answers DECISION_DOCUMENT_UNAVAILABLE from get instead of throwing, and stays in the list', async () => {
  const h = await harness();
  const missing = h.register();
  const cut = h.register(requesterB);
  h.setBody(missing, null);
  h.setBody(cut, body().slice(0, 40));
  for (const id of [missing, cut]) {
    const got = h.service.get(id);
    assert.equal(got.ok, false, id);
    assert.equal((got as { code: string }).code, 'DECISION_DOCUMENT_UNAVAILABLE', id);
    assert.equal((got as { id: string }).id, id);
    assert.equal(typeof (got as { reason: unknown }).reason, 'string');
  }
  assert.deepEqual(listRows(h.service).map((row) => row.id), [missing, cut]);
});

test('FR-DEC-001 AC-1 AC-6 AC-10 DR-DEC-001 AC-4 a change to a request whose request_json is NULL is refused with DECISION_DOCUMENT_UNAVAILABLE and changes nothing', async () => {
  const h = await harness();
  const id = h.register();
  h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] });
  h.setBody(id, null);
  h.changed.length = 0;
  const attempts: Array<[string, () => unknown]> = [
    ['draft', () => h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] })],
    ['submit', () => h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 2, selectedOptionKeys: ['win'] }] })],
    ['register the same body again', () => h.service.register({ body: body(), requester: requesterA })],
  ];
  for (const [label, attempt] of attempts) {
    const result = attempt() as { ok: boolean; code?: string };
    assert.equal(result.ok, false, label);
    assert.equal(result.code, 'DECISION_DOCUMENT_UNAVAILABLE', label);
  }
  assert.equal(statusOf(h.db, id), 'pending');
  assert.deepEqual(listDecisionAnswers(h.db, id, 0).map((answer) => [answer.itemNo, answer.selectedOptionKeys]), [[1, ['cookie']]]);
  assert.equal(listDecisionAnswers(h.db, id, 1).length, 0);
  assert.equal((h.db.prepare('SELECT count(*) AS n FROM decision_requests').get() as { n: number }).n, 1);
  assert.deepEqual(h.changed, [], 'no screen heard of a change');
});

test('FR-DEC-001 AC-5 AC-10 DR-DEC-001 AC-4 a pending request whose request_json is NULL or cut short can still be dismissed or cancelled, and the answer reports the body', async () => {
  const h = await harness();
  const cases: Array<[string, 'dismissed' | 'cancelled', (id: string) => void, (id: string) => ReturnType<DecisionService['dismiss']>]> = [
    ['dismiss, body missing', 'dismissed', (id) => { h.setBody(id, null); }, (id) => h.service.dismiss(id)],
    ['cancel, body missing', 'cancelled', (id) => { h.setBody(id, null); }, (id) => h.service.cancel(id)],
    ['dismiss, body cut short', 'dismissed', (id) => { h.setBody(id, body().slice(0, 40)); }, (id) => h.service.dismiss(id)],
  ];
  for (const [label, status, breakDocument, close] of cases) {
    const id = h.register(requesterA, body(label));
    addExplanation(h.db, id, `${id}-Q1`, 'asked', 'waiting');
    breakDocument(id);
    h.changed.length = 0;
    const result = close(id);
    assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`);
    if (!result.ok) continue;
    assert.equal(result.decision.status, status, label);
    assert.equal(result.decision.request, null, label);
    assert.equal(typeof result.decision.documentUnavailable, 'string', label);
    assert.equal(statusOf(h.db, id), status, label);
    assert.deepEqual(explanationStates(h.db, id), { [`${id}-Q1`]: 'superseded' }, label);
    assert.deepEqual(h.changed, [id], label);
    const again = close(id) as { ok: boolean; code?: string; decision?: { status: string; documentUnavailable?: string } };
    assert.equal(again.ok, false, label);
    assert.equal(again.code, 'DECISION_STATE_CONFLICT', label);
    assert.equal(again.decision?.status, status, label);
    assert.equal(typeof again.decision?.documentUnavailable, 'string', label);
  }
  assert.deepEqual(h.pasted, []);
});

test('FR-DEC-001 AC-1 AC-5 DR-DEC-001 AC-4 AC-7 a stored request_json that is a JSON array is unavailable on get, and dismiss still closes it', async () => {
  const h = await harness();
  const id = h.register();
  h.setBody(id, '[1]');
  const got = h.service.get(id) as { ok: boolean; code?: string; reason?: string };
  assert.equal(got.ok, false, JSON.stringify(got));
  assert.equal(got.code, 'DECISION_DOCUMENT_UNAVAILABLE');
  assert.match(got.reason ?? '', /not a JSON object/);
  const dismissed = h.service.dismiss(id);
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed));
  if (!dismissed.ok) return;
  assert.equal(dismissed.decision.status, 'dismissed');
  assert.equal(dismissed.decision.request, null);
  assert.equal(typeof dismissed.decision.documentUnavailable, 'string');
  assert.equal(statusOf(h.db, id), 'dismissed');
});

test('FR-DEC-001 AC-10 DR-DEC-001 AC-4 a draft or submit on a closed request whose request_json is NULL answers its current state, not DECISION_DOCUMENT_UNAVAILABLE', async () => {
  const h = await harness();
  const closers: Array<[string, (id: string) => unknown]> = [
    ['dismissed', (id) => h.service.dismiss(id)],
    ['cancelled', (id) => h.service.cancel(id)],
    ['decided', (id) => h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] })],
  ];
  for (const [status, close] of closers) {
    const id = h.register(requesterA, body(status));
    close(id);
    assert.equal(statusOf(h.db, id), status);
    h.setBody(id, null);
    const answersBefore = JSON.stringify([listDecisionAnswers(h.db, id, 0), listDecisionAnswers(h.db, id, 1)]);
    h.changed.length = 0;
    const attempts: Array<[string, () => unknown]> = [
      ['draft', () => h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] })],
      ['submit', () => h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 2, selectedOptionKeys: ['win'] }] })],
    ];
    for (const [label, attempt] of attempts) {
      const result = attempt() as { ok: boolean; code?: string; decision?: { status: string; request: unknown; documentUnavailable?: string } };
      const where = `${status} ${label}: ${JSON.stringify(result)}`;
      assert.equal(result.ok, false, where);
      assert.equal(result.code, 'DECISION_STATE_CONFLICT', where);
      assert.equal(result.decision?.status, status, where);
      assert.equal(result.decision?.request, null, where);
      assert.equal(typeof result.decision?.documentUnavailable, 'string', where);
    }
    assert.equal(statusOf(h.db, id), status);
    assert.equal(JSON.stringify([listDecisionAnswers(h.db, id, 0), listDecisionAnswers(h.db, id, 1)]), answersBefore, status);
    assert.deepEqual(h.changed, [], `${status}: no screen heard of a change`);
  }
  assert.deepEqual(h.pasted, []);
});

test('FR-DEC-001 AC-10 DR-DEC-001 AC-4 cancelDelivery on a request whose request_json is NULL answers its current state unless the cancel itself would be allowed', async () => {
  const h = await harness();
  type Answer = { ok: boolean; code?: string; decision?: { status: string; deliveryState: string; request: unknown; documentUnavailable?: string } };
  const refused: Array<[string, string, (id: string) => void]> = [
    ['dismissed', 'dismissed', (id) => { h.service.dismiss(id); }],
    ['cancelled', 'cancelled', (id) => { h.service.cancel(id); }],
    ['pending', 'pending', () => {}],
    ['decided, delivery no longer waiting', 'decided', (id) => {
      h.service.submit(id, { requestVersion: 1 });
      h.db.prepare("UPDATE decision_requests SET delivery_state = 'delivered' WHERE id = ?").run(id);
    }],
  ];
  for (const [label, status, prepare] of refused) {
    const id = h.register(requesterA, body(label));
    prepare(id);
    assert.equal(statusOf(h.db, id), status, label);
    h.setBody(id, null);
    const rowBefore = JSON.stringify(h.db.prepare('SELECT * FROM decision_requests WHERE id = ?').get(id));
    h.changed.length = 0;
    const result = h.service.cancelDelivery(id) as Answer;
    const where = `${label}: ${JSON.stringify(result)}`;
    assert.equal(result.ok, false, where);
    assert.equal(result.code, 'DECISION_STATE_CONFLICT', where);
    assert.equal(result.decision?.status, status, where);
    assert.equal(result.decision?.request, null, where);
    assert.equal(typeof result.decision?.documentUnavailable, 'string', where);
    assert.equal(JSON.stringify(h.db.prepare('SELECT * FROM decision_requests WHERE id = ?').get(id)), rowBefore, `${label}: nothing changed`);
    assert.deepEqual(h.changed, [], `${label}: no screen heard of a change`);
  }
  const waiting = h.register(requesterA, body('waiting'));
  assert.equal(h.service.submit(waiting, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  h.setBody(waiting, null);
  h.changed.length = 0;
  const allowed = h.service.cancelDelivery(waiting) as Answer;
  assert.equal(allowed.ok, false, JSON.stringify(allowed));
  assert.equal(allowed.code, 'DECISION_DOCUMENT_UNAVAILABLE', 'a cancel that would be allowed needs the document');
  assert.equal(statusOf(h.db, waiting), 'decided');
  assert.equal(listDecisionAnswers(h.db, waiting, 1).length, 1, 'the decided answers stay');
  assert.deepEqual(h.changed, []);
  assert.deepEqual(h.pasted, []);
});

test('FR-DEC-001 AC-3 AC-10 DR-DEC-001 AC-4 a submit answers the state it committed even when request_json is lost during the commit', async () => {
  const h = await harness();
  const id = h.register();
  let removed = false;
  h.hook.current = {
    match: /^\s*UPDATE\s+decision_requests\b/i,
    before: () => { h.hook.current = undefined; h.setBody(id, null); removed = true; },
  };
  const result = h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] });
  assert.equal(removed, true, 'the body went away inside the submit');
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.equal(result.decision.status, 'decided');
  assert.equal(result.decision.revision, 1);
  assert.equal(statusOf(h.db, id), 'decided');
  assert.deepEqual(result.decision.request, JSON.parse(body()));
});

test('FR-DEC-005 AC-6 the preview of a draft and the text of the submitted decision are the same text from the one formatter', async () => {
  const h = await harness();
  const id = h.register();
  const answers = [
    { itemNo: 1, selectedOptionKeys: ['cookie'], note: 'safer' },
    { itemNo: 2, selectedOptionKeys: ['linux', 'win'], via: 'recommended-fill' as const },
    { itemNo: 3, selectedOptionKeys: [], via: 'deferred' as const },
  ];
  assert.equal(h.service.saveDraft(id, { answers, overallNote: 'thanks', uiLang: 'ko' }).ok, true);
  const preview = h.service.resultText(id);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(h.service.submit(id, { requestVersion: 1, uiLang: 'ko' }).ok, true);
  const delivered = h.service.resultText(id);
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  const text = (delivered as { ok: true; text: string }).text;
  assert.equal(text, (preview as { ok: true; text: string }).text, 'what the window previewed is what delivery types');
  assert.equal(text, formatDecisionResult({
    id, request: JSON.parse(body()), answers: listDecisionAnswers(h.db, id, 1), overallNote: 'thanks', explanationItems: [], uiLang: 'ko',
  }), 'built by decisionTerminalText.ts from the stored answers of the decided revision');
  assert.ok(text.startsWith(`[BuilderGate decision request ${id} answer] Login persistence`), 'the request lang en wins over uiLang ko');
});

test('FR-DEC-005 AC-1 the result text counts the explanation requests stored for the request', async () => {
  const h = await harness();
  const id = h.register();
  addExplanation(h.db, id, 'Q1', 'answered', 'delivered');
  addExplanation(h.db, id, 'Q2', 'asked', 'waiting');
  h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] });
  const result = h.service.resultText(id);
  assert.equal(result.ok, true, JSON.stringify(result));
  const lines = (result as { ok: true; text: string }).text.split('\n');
  assert.ok(lines.includes('Explanation requests before deciding: 2 (item 1) — the record is in decision.get'), lines.join('\n'));
  assert.equal(lines.at(-1), `Original request and every option: MCP buildergate.decision.get {"id":"${id}"}`);
});

test('FR-DEC-005 AC-1 the result text of an unknown id or a lost request body is an answer, not an exception', async () => {
  const h = await harness();
  assert.deepEqual(h.service.resultText('DR-9999'), { ok: false, code: 'DECISION_NOT_FOUND', id: 'DR-9999' });
  const id = h.register();
  h.setBody(id, null);
  const lost = h.service.resultText(id);
  assert.equal(lost.ok, false);
  assert.equal((lost as { code: string }).code, 'DECISION_DOCUMENT_UNAVAILABLE');
});

test('FR-DEC-005 AC-2 a request without lang is framed in the uiLang of the latest draft or submit call, kept for the delivery', async () => {
  const h = await harness();
  const noLang = JSON.stringify({ ...JSON.parse(body()), lang: undefined });
  const id = h.register(requesterA, noLang);
  const header = (text: string) => text.split('\n')[0];
  h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }], uiLang: 'ko' });
  assert.equal(header((h.service.resultText(id) as { ok: true; text: string }).text),
    `[BuilderGate 결정 요청 ${id} 답변] Login persistence — 사용자가 3개 항목 중 1개를 결정했습니다.`);
  h.service.saveDraft(id, { answers: [] });
  assert.ok(header((h.service.resultText(id) as { ok: true; text: string }).text).startsWith('[BuilderGate 결정 요청'),
    'a call without uiLang keeps the language sent before');
  assert.equal(h.service.submit(id, { requestVersion: 1, uiLang: 'en' }).ok, true);
  assert.ok(header((h.service.resultText(id) as { ok: true; text: string }).text).startsWith(`[BuilderGate decision request ${id} answer]`),
    'the uiLang of the submit call frames the text delivery types, with no uiLang passed again');
});

/** The stored traces of a refused draft or submit: the draft, the revision and the overall note stay as they were. */
const untouched = (h: Awaited<ReturnType<typeof harness>>, id: string) => ({
  draft: listDecisionAnswers(h.db, id, 0).length,
  row: h.db.prepare('SELECT status, revision, overall_note FROM decision_requests WHERE id = ?').get(id),
});

const formBody = JSON.stringify({
  title: 'Form check',
  items: [
    { title: 'Token store', type: 'single', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] },
    { title: 'Platforms', type: 'multiple', max: 2, options: [{ key: 'linux', label: 'Linux' }, { key: 'win', label: 'Windows' }, { key: 'mac', label: 'macOS' }] },
    { title: 'Anything else?', type: 'text' },
    { title: 'Closed list', type: 'single', allowOther: false, options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] },
  ],
});

test('IR-DEC-001 AC-4 an answer that does not fit its item form type or names an option key the item lacks is refused with DECISION_ANSWER_INVALID through draft and submit, and nothing is stored', async () => {
  const h = await harness();
  const id = h.register(requesterA, formBody);
  const misfits: Array<[string, Record<string, unknown>]> = [
    ['an unknown option key on a single item', { itemNo: 1, selectedOptionKeys: ['session'] }],
    ['two options on a single item', { itemNo: 1, selectedOptionKeys: ['cookie', 'local'] }],
    ['an option and own text on a single item', { itemNo: 1, selectedOptionKeys: ['cookie'], otherText: 'both' }],
    ['an unknown option key on a multiple item', { itemNo: 2, selectedOptionKeys: ['linux', 'bsd'] }],
    ['the same option twice on a multiple item', { itemNo: 2, selectedOptionKeys: ['linux', 'linux'] }],
    ['more options than max on a multiple item', { itemNo: 2, selectedOptionKeys: ['linux', 'win', 'mac'] }],
    ['an option on a text item', { itemNo: 3, selectedOptionKeys: ['cookie'] }],
    ['own text on a text item', { itemNo: 3, selectedOptionKeys: [], otherText: 'more' }],
    ['a free text answer on a choice item', { itemNo: 1, selectedOptionKeys: ['cookie'], text: 'free' }],
    ['own text on an item with allowOther false', { itemNo: 4, selectedOptionKeys: [], otherText: 'maybe' }],
  ];
  const before = untouched(h, id);
  for (const [label, answer] of misfits) {
    for (const [route, call] of [
      ['draft', () => h.service.saveDraft(id, { answers: [{ itemNo: 3, selectedOptionKeys: [], text: 'fine' }, answer as never], overallNote: 'changed' })],
      ['submit', () => h.service.submit(id, { requestVersion: 1, answers: [answer as never], overallNote: 'changed' })],
    ] as const) {
      const result = call();
      assert.equal(result.ok, false, `${route}: ${label}`);
      assert.equal((result as { code: string }).code, 'DECISION_ANSWER_INVALID', `${route}: ${label}`);
      assert.deepEqual(untouched(h, id), before, `${route}: ${label} stores nothing`);
    }
  }
});

test('IR-DEC-001 AC-4 AC-7 answers that fit their items are kept: an option, own text where allowed, up to max options (own text not counted toward max), free text and a deferred empty answer', async () => {
  const h = await harness();
  const id = h.register(requesterA, formBody);
  const saved = h.service.saveDraft(id, { answers: [
    { itemNo: 1, selectedOptionKeys: [], otherText: 'a vault' },
    { itemNo: 2, selectedOptionKeys: ['linux', 'mac'], otherText: 'BSD' },
    { itemNo: 3, selectedOptionKeys: [], text: 'ship it' },
    { itemNo: 4, selectedOptionKeys: [], via: 'deferred' },
  ] });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }, { itemNo: 4, selectedOptionKeys: ['no'] }] }).ok, true);
});

test('IR-DEC-001 AC-4 an item note or the overall note longer than 2,000 characters is refused with DECISION_NOTE_TOO_LONG through draft and submit, and nothing is stored', async () => {
  const h = await harness();
  const id = h.register();
  const long = 'n'.repeat(2001);
  const before = untouched(h, id);
  for (const input of [
    { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'], note: long }] },
    { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }], overallNote: long },
  ]) {
    for (const [route, result] of [['draft', h.service.saveDraft(id, input)], ['submit', h.service.submit(id, { ...input, requestVersion: 1 })]] as const) {
      assert.equal(result.ok, false, route);
      assert.equal((result as { code: string }).code, 'DECISION_NOTE_TOO_LONG', route);
      assert.deepEqual(untouched(h, id), before, `${route} stores nothing`);
    }
  }
});

test('IR-DEC-001 AC-4 an option key stored as a number is answered by its text, the key the result text names', async () => {
  const h = await harness();
  const id = h.register(requesterA, JSON.stringify({ title: 'Numbered', items: [{ title: 'Pick', type: 'single', options: [{ key: 1, label: 'One' }, { key: 2, label: 'Two' }] }] }));
  const saved = h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['2'] }] });
  assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300));
  const missing = h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['3'] }] });
  assert.equal((missing as { code: string }).code, 'DECISION_ANSWER_INVALID');
  const preview = h.service.resultText(id);
  assert.equal(preview.ok, true);
  assert.match((preview as { ok: true; text: string }).text, /Two/);
});

test('IR-DEC-001 AC-4 notes of exactly 2,000 characters are kept, counted as characters and not UTF-16 code units', async () => {
  const h = await harness();
  const id = h.register();
  const atLimit = '😀'.repeat(2000);
  const saved = h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'], note: atLimit }], overallNote: 'n'.repeat(2000) });
  assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300));
  assert.equal(listDecisionAnswers(h.db, id, 0)[0].note, atLimit);
});

test('FR-DEC-006 AC-9 IR-DEC-001 AC-2 Retry on a delivery that failed because its session closed answers DECISION_TARGET_GONE, not DECISION_STATE_CONFLICT, and changes nothing', async () => {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  const ready: DecisionTerminalSignals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: false };
  const signals = new Map<string, DecisionTerminalSignals>([['key-a', { ...ready }]]);
  const service = new DecisionService({
    db, clock: { now: () => START },
    paster: { paste: async () => ({ ok: true }) },
    notifier: { changed: () => {} },
    sessions: { isOpen: (key) => signals.get(key)?.open === true },
    terminal: { read: (key) => signals.get(key) ?? { ...ready, open: false } },
  });
  const registered = service.register({ body: body(), requester: requesterA });
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const id = (registered as { ok: true; decision: { id: string } }).decision.id;
  signals.set('key-a', { ...ready, open: false });
  assert.equal(service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  await service.deliveriesSettled();
  const view = service.deliveryView(id) as { ok: true; delivery: { state: string; failure: string; actions: string[] } };
  assert.equal(view.delivery.state, 'failed');
  assert.equal(view.delivery.failure, 'SESSION_GONE');
  assert.ok(view.delivery.actions.includes('retry'), 'Retry stays offered for a session-closed failure');
  const retried = await service.deliveryAction(id, { action: 'retry' });
  assert.equal(retried.ok, false);
  assert.equal((retried as { code?: string }).code, 'DECISION_TARGET_GONE',
    'nothing changed the request; "already changed" (DECISION_STATE_CONFLICT) would misreport a Retry the window itself offered');
  const unchanged = service.deliveryView(id) as { ok: true; delivery: { state: string; failure: string } };
  assert.equal(unchanged.delivery.state, 'failed', 'the refused Retry left the delivery as it was');
  assert.equal(unchanged.delivery.failure, 'SESSION_GONE');
});


// ---- FR-DEC-013: Decide again corrects a delivered decision, replaces supersedes a pending request -----------------

type Harness = Awaited<ReturnType<typeof harness>>;

/** A request decided with an answer on every item, its delivery then ended as delivered or recorded. */
function decideAndEnd(h: Harness, ended: 'delivered' | 'recorded' | 'waiting' = 'delivered'): string {
  const id = h.register();
  const decided = h.service.submit(id, { requestVersion: 1, answers: [
    { itemNo: 1, selectedOptionKeys: ['cookie'] }, { itemNo: 2, selectedOptionKeys: ['linux'] }, { itemNo: 3, selectedOptionKeys: [], text: 'No' },
  ] });
  assert.equal(decided.ok, true, JSON.stringify(decided).slice(0, 300));
  h.realPrepare('UPDATE decision_requests SET delivery_state = ? WHERE id = ?').run(ended, id);
  return id;
}

const answerRows = (db: SqliteDatabase, id: string, revision: number) =>
  listDecisionAnswers(db, id, revision).map((answer) => [answer.itemNo, answer.selectedOptionKeys.join(','), answer.text]);

test('FR-DEC-013 AC-2 Decide again through submit with expectedRevision records a correction revision, the earlier answers kept', async () => {
  for (const ended of ['delivered', 'recorded'] as const) {
    const h = await harness();
    const id = decideAndEnd(h, ended);
    h.advance(60_000);
    h.changed.length = 0;
    const corrected = h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] });
    assert.equal(corrected.ok, true, ended + ': ' + JSON.stringify(corrected).slice(0, 300));
    const { decision } = corrected as { ok: true; decision: { status: string; revision: number; deliveryState: string; decidedAt: string; deliveryTargetSessionKey: string; answers: Array<{ revision: number }> } };
    assert.equal(decision.status, 'decided', ended);
    assert.equal(decision.revision, 2, ended + ': the correction is revision + 1');
    assert.equal(decision.deliveryState, 'waiting', ended + ': the correction is delivered again');
    assert.equal(decision.decidedAt, new Date(START.getTime() + 60_000).toISOString(), ended);
    assert.equal(decision.deliveryTargetSessionKey, 'key-a', ended);
    assert.deepEqual(decision.answers.map((answer) => answer.revision), [2, 2, 2], ended);
    assert.deepEqual(answerRows(h.db, id, 1), [[1, 'cookie', null], [2, 'linux', null], [3, '', 'No']], ended + ': the earlier answers are kept');
    assert.deepEqual(answerRows(h.db, id, 2), [[1, 'local', null], [2, 'linux', null], [3, '', 'No']], ended + ': items not named keep their earlier answer');
    assert.deepEqual(h.changed, [id], ended);
  }
});

test('FR-DEC-013 AC-2 of two concurrent corrections with the same expectedRevision exactly one succeeds and the other gets the current state', async () => {
  const h = await harness();
  const id = decideAndEnd(h);
  const results = await Promise.all([
    Promise.resolve().then(() => h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] })),
    Promise.resolve().then(() => h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 2, selectedOptionKeys: ['win'] }] })),
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  const loser = results.find((result) => !result.ok) as { ok: false; code: string; decision: { revision: number } };
  assert.equal(loser.code, 'DECISION_STATE_CONFLICT');
  assert.equal(loser.decision.revision, 2);
  assert.equal(listDecisionAnswers(h.db, id, 2).length, 3, 'the correction revision was written once');
  assert.equal(listDecisionAnswers(h.db, id, 3).length, 0);
});

test('FR-DEC-013 AC-2 a correction loses to one committed after it started: the update itself carries WHERE status=decided AND revision=expectedRevision', async () => {
  const h = await harness();
  const id = decideAndEnd(h);
  let raced = false;
  h.hook.current = {
    match: /^\s*UPDATE\s+decision_requests\b/i,
    before: () => {
      h.hook.current = undefined;
      raced = true;
      h.realPrepare('UPDATE decision_requests SET revision = 2 WHERE id = ?').run(id);
    },
  };
  const result = h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] });
  assert.equal(raced, true, 'the correction wrote through a conditional UPDATE');
  assert.equal((result as { code?: string }).code, 'DECISION_STATE_CONFLICT');
  assert.equal(listDecisionAnswers(h.db, id, 3).length, 0, 'nothing of the lost correction was written');
  assert.deepEqual(answerRows(h.db, id, 0), [[1, 'cookie', null], [2, 'linux', null], [3, '', 'No']], 'the draft was not touched either');
});

test('FR-DEC-013 AC-1 AC-2 Decide again is refused with the current state unless the request is decided, its delivery ended and expectedRevision is its revision', async () => {
  const h = await harness();
  const pending = h.register(requesterB);
  const onPending = h.service.submit(pending, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] });
  assert.equal((onPending as { code?: string }).code, 'DECISION_STATE_CONFLICT', 'a pending request is decided, not corrected');
  assert.equal(statusOf(h.db, pending), 'pending');
  const waiting = decideAndEnd(h, 'waiting');
  const onWaiting = h.service.submit(waiting, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] });
  assert.equal((onWaiting as { code?: string }).code, 'DECISION_STATE_CONFLICT', 'a delivery still waiting is changed by Cancel and edit');
  const id = decideAndEnd(h);
  for (const stale of [2, 3]) {
    const refused = h.service.submit(id, { requestVersion: 1, expectedRevision: stale, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] });
    assert.equal((refused as { code?: string }).code, 'DECISION_STATE_CONFLICT', 'expectedRevision ' + stale);
  }
  for (const wrong of [0, -1, 1.5, '1', null]) {
    const refused = h.service.submit(id, { requestVersion: 1, expectedRevision: wrong, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] });
    assert.equal((refused as { code?: string }).code, 'DECISION_INVALID', 'expectedRevision ' + JSON.stringify(wrong));
  }
  const plain = h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] });
  assert.equal((plain as { code?: string }).code, 'DECISION_STATE_CONFLICT', 'a submit without expectedRevision still decides only a pending request');
  assert.equal((h.service.get(id) as { ok: true; decision: { revision: number } }).decision.revision, 1);
  assert.equal(listDecisionAnswers(h.db, id, 2).length, 0);
});

test('FR-DEC-013 AC-3 a correction is delivered as the full result text with the correction header and a line naming the changed items', async () => {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  const ready: DecisionTerminalSignals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: false };
  const typed: string[] = [];
  const service = new DecisionService({
    db, clock: { now: () => START },
    paster: { paste: async (_key, text) => { typed.push(text); return { ok: true }; } },
    notifier: { changed: () => {} },
    sessions: { isOpen: () => true },
    terminal: { read: () => ({ ...ready }) },
  });
  const registered = service.register({ body: body(), requester: requesterA });
  const id = (registered as { ok: true; decision: { id: string } }).decision.id;
  assert.equal(service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }, { itemNo: 2, selectedOptionKeys: ['linux'] }, { itemNo: 3, selectedOptionKeys: [], text: 'No' }] }).ok, true);
  await service.deliveriesSettled();
  assert.equal(typed.length, 1);
  const corrected = service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }, { itemNo: 3, selectedOptionKeys: [], text: 'Yes' }] });
  assert.equal(corrected.ok, true, JSON.stringify(corrected).slice(0, 300));
  await service.deliveriesSettled();
  assert.equal(typed.length, 2, 'the correction was typed');
  const frame = DECISION_TERMINAL_FRAME.en;
  const lines = typed[1].split('\n');
  assert.equal(lines[0], frame.correctionHeader(id, 'Login persistence', 3, 3));
  assert.equal(lines[1], frame.changedItems([1, 3]));
  assert.ok(typed[1].includes('1. Token store → (local) Local storage'), typed[1]);
  assert.ok(typed[1].includes('2. Platforms → (linux) Linux (1 selected)'), 'the full text, unchanged items too');
  assert.ok(lines[0].startsWith('[BuilderGate'), 'a correction header is a BuilderGate header too');
  const after = service.deliveryView(id) as { ok: true; delivery: { state: string; text: string } };
  assert.equal(after.delivery.state, 'delivered');
  assert.equal(after.delivery.text, typed[1]);
  assert.equal(service.resultText(id).ok, true);
  assert.equal((service.resultText(id) as { text: string }).text, typed[1], 'the one formatter built it');
});

test('FR-DEC-007 AC-1 FR-DEC-013 AC-3 IR-DEC-001 AC-6 the preview of a correction is the server-built text Decide again would type, built without writing anything', async () => {
  const h = await harness();
  const id = decideAndEnd(h);
  const input = { expectedRevision: 1, uiLang: 'en', answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] };
  h.changed.length = 0;
  const previewed = h.service.correctionPreview(id, input);
  assert.equal(previewed.ok, true, JSON.stringify(previewed).slice(0, 300));
  const preview = (previewed as { ok: true; text: string }).text;
  assert.equal(preview.split('\n')[0].startsWith('[BuilderGate decision request ' + id + ' correction]'), true, preview);
  assert.equal(preview.split('\n')[1], DECISION_TERMINAL_FRAME.en.changedItems([1]));
  assert.equal(statusOf(h.db, id), 'decided');
  assert.equal(listDecisionAnswers(h.db, id, 2).length, 0, 'no revision was written');
  assert.deepEqual(answerRows(h.db, id, 0), answerRows(h.db, id, 1), 'the draft stays the earlier decision');
  assert.deepEqual(h.changed, [], 'nothing changed, so nothing is announced');
  assert.equal(h.service.submit(id, { ...input, requestVersion: 1 }).ok, true);
  const typed = h.service.resultText(id) as { ok: true; text: string };
  assert.equal(typed.text, preview, 'the preview is the text the correction types');
  const stale = h.service.correctionPreview(id, input) as { ok: false; code: string };
  assert.equal(stale.code, 'DECISION_STATE_CONFLICT', 'a preview for a revision that is no longer current answers the current state');
  const pendingId = h.register(requesterB);
  assert.equal((h.service.correctionPreview(pendingId, input) as { ok: false; code: string }).code, 'DECISION_STATE_CONFLICT', 'a pending request has no correction');
  assert.equal((h.service.correctionPreview(id, { answers: [] }) as { ok: false; code: string }).code, 'DECISION_INVALID', 'expectedRevision is required');
});

test('FR-DEC-013 AC-4 a request whose replaces names a pending request supersedes it, its waiting questions too, and leaves it out of the pending list with a link to the new one', async () => {
  const h = await harness();
  const old = h.register();
  addExplanation(h.db, old, 'Q1', 'asked', 'waiting');
  addExplanation(h.db, old, 'Q2', 'asked', 'delivered');
  addExplanation(h.db, old, 'Q3', 'answered', 'delivered');
  h.changed.length = 0;
  const replacing = h.service.register({ body: body('Login persistence, asked again'), requester: requesterA, replacesId: old });
  assert.equal(replacing.ok, true, JSON.stringify(replacing).slice(0, 300));
  const next = (replacing as { ok: true; decision: { id: string; replacesId: string | null } }).decision;
  assert.equal(next.replacesId, old);
  assert.equal(statusOf(h.db, old), 'superseded');
  assert.deepEqual(explanationStates(h.db, old), { Q1: 'superseded', Q2: 'superseded', Q3: 'answered' }, 'waiting questions superseded, undelivered prompt dropped');
  const shown = h.service.get(old) as { ok: true; decision: { status: string; replacedBy?: string | null } };
  assert.equal(shown.decision.status, 'superseded');
  assert.equal(shown.decision.replacedBy, next.id, 'the replaced request links to the new one');
  assert.equal((h.service.get(next.id) as { ok: true; decision: { replacedBy?: string | null } }).decision.replacedBy, null);
  assert.deepEqual(listRows(h.service).map((row) => row.id), [next.id], 'the replaced request is out of the pending list');
  assert.deepEqual(listRows(h.service, 'superseded').map((row) => row.id), [old]);
  assert.deepEqual([...h.changed].sort(), [old, next.id].sort(), 'both screens hear of it');
  assert.deepEqual(h.pasted, [], 'nothing was typed');
});

test('FR-DEC-013 AC-5 replaces naming a request that is not pending only records replaces_id', async () => {
  const h = await harness();
  const decided = decideAndEnd(h);
  const dismissed = h.register(requesterA, body('Dismissed one'));
  assert.equal(h.service.dismiss(dismissed).ok, true);
  const cancelled = h.register(requesterA, body('Cancelled one'));
  assert.equal(h.service.cancel(cancelled).ok, true);
  const superseded = h.register(requesterA, body('Superseded one'));
  const first = h.service.register({ body: body('First replacement'), requester: requesterA, replacesId: superseded });
  const firstId = (first as { ok: true; decision: { id: string } }).decision.id;
  const cases: Array<[string, string]> = [[decided, 'decided'], [dismissed, 'dismissed'], [cancelled, 'cancelled'], [superseded, 'superseded']];
  for (const [id, status] of cases) {
    const before = h.service.get(id) as unknown as { ok: true; decision: Record<string, unknown> };
    const replacing = h.service.register({ body: body('Replaces ' + id), requester: requesterA, replacesId: id });
    assert.equal(replacing.ok, true, status + ': ' + JSON.stringify(replacing).slice(0, 300));
    assert.equal((replacing as { ok: true; decision: { replacesId: string } }).decision.replacesId, id, status);
    const after = h.service.get(id) as unknown as { ok: true; decision: Record<string, unknown> };
    assert.equal(after.decision.status, status, status + ' stays ' + status);
    assert.equal(after.decision.revision, before.decision.revision, status);
    assert.equal(after.decision.replacedBy, status === 'superseded' ? firstId : null, status + ': the link is only to the request that superseded it');
    assert.deepEqual(answerRows(h.db, id, Number(before.decision.revision)), answerRows(h.db, id, Number(after.decision.revision)), status);
  }
  // A request decided just before the replacement reached it is only recorded too: the supersede is a conditional update.
  const racing = h.register(requesterB, body('Racing one'));
  h.hook.current = {
    match: /^\s*UPDATE\s+decision_requests\b/i,
    before: () => {
      h.hook.current = undefined;
      h.realPrepare("UPDATE decision_requests SET status = 'decided', revision = 1 WHERE id = ?").run(racing);
    },
  };
  const late = h.service.register({ body: body('Replaces the racing one'), requester: requesterB, replacesId: racing });
  assert.equal(late.ok, true, JSON.stringify(late).slice(0, 300));
  assert.equal(statusOf(h.db, racing), 'decided', 'the decision that got there first stands');
});

test('FR-DEC-013 AC-6 a superseding request opens with an empty draft, the replaced draft left with the replaced request', async () => {
  const h = await harness();
  const old = h.register();
  assert.equal(h.service.saveDraft(old, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }, { itemNo: 3, selectedOptionKeys: [], text: 'Draft' }] }).ok, true);
  const replacing = h.service.register({ body: body('Login persistence, asked again'), requester: requesterA, replacesId: old });
  const next = (replacing as { ok: true; decision: { id: string; draft: unknown[]; answers: unknown[] } }).decision;
  assert.deepEqual(next.draft, []);
  assert.deepEqual(next.answers, []);
  assert.deepEqual((h.service.get(next.id) as { ok: true; decision: { draft: unknown[] } }).decision.draft, []);
  assert.equal(answerRows(h.db, old, 0).length, 2, 'the replaced draft stays where it was');
});

test('FR-DEC-013 AC-2 IR-DEC-001 AC-4 AC-7 a submit or a correction with a multiple item below its min is refused as the window refuses it, while a draft may stay below min', async () => {
  const h = await harness();
  const minBody = JSON.stringify({
    title: 'Min', lang: 'en',
    items: [
      { title: 'Platforms', type: 'multiple', min: 2, options: [{ key: 'linux', label: 'Linux' }, { key: 'win', label: 'Windows' }, { key: 'mac', label: 'macOS' }] },
      { title: 'Why', type: 'text' },
    ],
  });
  const id = h.register(requesterA, minBody);
  assert.equal(h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['linux'] }] }).ok, true, 'a draft may stay below min');
  const merged = h.service.submit(id, { requestVersion: 1 });
  assert.equal((merged as { code?: string }).code, 'DECISION_ANSWER_INVALID', 'the draft answer it would decide has one option of min 2');
  const blank = h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['linux'], otherText: '   ' }] });
  assert.equal((blank as { code?: string }).code, 'DECISION_ANSWER_INVALID', 'own text counts only once something is written in it');
  assert.equal(statusOf(h.db, id), 'pending');
  assert.equal(listDecisionAnswers(h.db, id, 1).length, 0);
  const own = h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['linux'], otherText: 'BSD' }] });
  assert.equal(own.ok, true, 'written own text counts toward min, as in the window: ' + JSON.stringify(own).slice(0, 300));
  h.realPrepare("UPDATE decision_requests SET delivery_state = 'delivered' WHERE id = ?").run(id);
  const below = h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['win'], otherText: null }] });
  assert.equal((below as { code?: string }).code, 'DECISION_ANSWER_INVALID', 'a correction is held to min too');
  assert.equal((h.service.get(id) as { ok: true; decision: { revision: number } }).decision.revision, 1);
  const later = h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: [], otherText: null, via: 'deferred' }] });
  assert.equal(later.ok, true, 'Decide later is an answer whatever min is: ' + JSON.stringify(later).slice(0, 300));
  const unanswered = h.register(requesterB, minBody);
  const none = h.service.submit(unanswered, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: [] }] });
  assert.equal(none.ok, true, 'nothing chosen is an unanswered item, which the server takes for every item type alike: ' + JSON.stringify(none).slice(0, 300));
});

test('FR-DEC-013 AC-2 AC-7 FR-DEC-006 AC-14 a correction clears the text typed for the earlier decision, and its delivery is not cancelled back to pending', async () => {
  const h = await harness();
  const id = decideAndEnd(h);
  h.realPrepare("UPDATE decision_requests SET delivered_at = '2026-12-02T00:00:30.000Z', delivered_text = 'EARLIER TEXT' WHERE id = ?").run(id);
  const corrected = h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] });
  assert.equal(corrected.ok, true, JSON.stringify(corrected).slice(0, 300));
  const decision = (corrected as { ok: true; decision: { deliveredAt: string | null; deliveredText: string | null } }).decision;
  assert.equal(decision.deliveredText, null, 'no delivery record pairs the correction with the earlier typed text');
  assert.equal(decision.deliveredAt, null);
  const view = h.service.deliveryView(id) as { ok: true; delivery: { state: string; actions: string[] } };
  assert.equal(view.delivery.state, 'waiting');
  assert.equal(view.delivery.actions.includes('cancel-and-edit'), false, 'the decision before it reached the agent, so there is no pending to go back to');
  const cancelled = h.service.cancelDelivery(id);
  assert.equal((cancelled as { code?: string }).code, 'DECISION_STATE_CONFLICT');
  const after = h.service.get(id) as { ok: true; decision: { status: string; revision: number } };
  assert.equal(after.decision.status, 'decided');
  assert.equal(after.decision.revision, 2);
  assert.equal(listDecisionAnswers(h.db, id, 2).length, 3, 'the correction stays');
  const first = h.register(requesterB);
  assert.equal(h.service.submit(first, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  assert.equal(h.service.cancelDelivery(first).ok, true, 'a first decision still waiting is cancelled and edited as before');
});

test('FR-DEC-013 AC-7 a correction is typed into the session the earlier decision was delivered to, else into the requester session', async () => {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  const signals: DecisionTerminalSignals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: true, replayPending: false, busy: false };
  const typedTo: string[] = [];
  const service = new DecisionService({
    db, clock: { now: () => START },
    paster: { paste: async (sessionKey) => { typedTo.push(sessionKey); return { ok: true }; } },
    notifier: { changed: () => {} },
    sessions: { isOpen: () => true },
    terminal: { read: () => ({ ...signals }) },
  });
  const id = (service.register({ body: body(), requester: requesterA }) as { ok: true; decision: { id: string } }).decision.id;
  assert.equal(service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  await service.deliveriesSettled();
  assert.deepEqual(typedTo, [], 'held while the requester shows a choice prompt');
  signals.awaitingInput = false;
  const moved = await service.deliveryAction(id, { action: 'choose-session', sessionKey: 'key-b' });
  assert.equal(moved.ok, true, JSON.stringify(moved).slice(0, 300));
  await service.deliveriesSettled();
  assert.deepEqual(typedTo, ['key-b'], 'the decision went to the session picked for it');
  assert.equal(service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] }).ok, true);
  await service.deliveriesSettled();
  assert.deepEqual(typedTo, ['key-b', 'key-b'], 'the correction follows the decision to the picked session, not back to the requester');
  db.prepare('UPDATE decision_requests SET delivery_target_session_key = NULL WHERE id = ?').run(id);
  assert.equal(service.submit(id, { requestVersion: 1, expectedRevision: 2, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  await service.deliveriesSettled();
  assert.deepEqual(typedTo, ['key-b', 'key-b', 'key-a'], 'with no target recorded the correction goes to the requester session');
  await service.stopDeliveries();
});

test('FR-DEC-013 AC-4 a superseded request links to the request that superseded it, not to an earlier replacement made while it was decided', async () => {
  const h = await harness();
  const a = h.register(requesterA, body('A'));
  assert.equal(h.service.submit(a, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  h.advance(1000);
  const c = h.service.register({ body: body('C replaces A while decided'), requester: requesterA, replacesId: a }) as { ok: true; decision: { id: string } };
  assert.equal(c.ok, true);
  assert.equal(statusOf(h.db, a), 'decided', 'a decided request is not superseded (AC-5)');
  h.advance(1000);
  assert.equal(h.service.cancelDelivery(a).ok, true, 'cancel and edit makes A pending again');
  h.advance(1000);
  const b = h.service.register({ body: body('B replaces A while pending'), requester: requesterA, replacesId: a }) as { ok: true; decision: { id: string } };
  assert.equal(b.ok, true);
  assert.equal(statusOf(h.db, a), 'superseded');
  const shown = h.service.get(a) as { ok: true; decision: { replacedBy: string | null } };
  assert.equal(shown.decision.replacedBy, b.decision.id, 'A links to B, the request that superseded it (C was ' + c.decision.id + ')');
});

test('FR-DEC-013 AC-4 replaces naming a pending request supersedes it also when the new body duplicates another pending request, linking to that one', async () => {
  const h = await harness();
  const a = h.register(requesterA, body('A'));
  h.advance(1000);
  const d = h.register(requesterA, body('D'));
  h.advance(1000);
  const before = h.requestCount();
  const r = h.service.register({ body: body('D'), requester: requesterA, replacesId: a }) as { ok: true; decision: { id: string }; duplicateOf: string | null };
  assert.equal(r.ok, true);
  assert.equal(r.duplicateOf, d, 'the duplicate is answered, no new request (FR-DEC-001 AC-6)');
  assert.equal(h.requestCount(), before);
  assert.equal(statusOf(h.db, a), 'superseded', 'the agent asked to replace A and got a success answer');
  const shown = h.service.get(a) as { ok: true; decision: { replacedBy: string | null } };
  assert.equal(shown.decision.replacedBy, d, 'A links to the request that now stands for it');
  assert.equal(h.changed.includes(a), true, 'the screens hear that A changed');
  assert.equal(statusOf(h.db, d), 'pending', 'the duplicate itself stays pending');
  const self = h.service.register({ body: body('D'), requester: requesterA, replacesId: d }) as { ok: true; duplicateOf: string | null };
  assert.equal(self.ok, true);
  assert.equal(statusOf(h.db, d), 'pending', 'a duplicate never supersedes itself');
});

test('FR-DEC-013 AC-3 the changed-items line of a correction is relative to the decision the agent last received', async () => {
  const opened = await openDecisionDatabase(':memory:');
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  const signals: DecisionTerminalSignals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: false };
  const typed: string[] = [];
  const service = new DecisionService({
    db, clock: { now: () => START },
    paster: { paste: async (_key, text) => { typed.push(text); return { ok: true }; } },
    notifier: { changed: () => {} },
    sessions: { isOpen: () => true },
    terminal: { read: () => ({ ...signals }) },
  });
  const id = (service.register({ body: body(), requester: requesterA }) as { ok: true; decision: { id: string } }).decision.id;
  assert.equal(service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }, { itemNo: 2, selectedOptionKeys: ['linux'] }, { itemNo: 3, selectedOptionKeys: [], text: 'No' }] }).ok, true);
  await service.deliveriesSettled();
  assert.equal(typed.length, 1, 'revision 1 reached the agent');
  // Revision 2 changes item 1, waits on a choice prompt and is recorded without typing.
  signals.awaitingInput = true;
  assert.equal(service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] }).ok, true);
  await service.deliveriesSettled();
  const recorded = await service.deliveryAction(id, { action: 'record-only' });
  assert.equal(recorded.ok, true, JSON.stringify(recorded).slice(0, 300));
  assert.equal(typed.length, 1, 'revision 2 was never typed');
  // Revision 3 changes item 2 and is typed.
  signals.awaitingInput = false;
  const preview = service.correctionPreview(id, { expectedRevision: 2, answers: [{ itemNo: 2, selectedOptionKeys: ['win'] }] }) as { ok: true; text: string };
  assert.equal(preview.ok, true, JSON.stringify(preview).slice(0, 300));
  assert.equal(service.submit(id, { requestVersion: 1, expectedRevision: 2, answers: [{ itemNo: 2, selectedOptionKeys: ['win'] }] }).ok, true);
  await service.deliveriesSettled();
  assert.equal(typed.length, 2, 'revision 3 reached the agent');
  const last = typed[typed.length - 1];
  assert.equal(last.split('\n')[1], DECISION_TERMINAL_FRAME.en.changedItems([1, 2]), 'the agent last received revision 1: items 1 and 2 differ from it');
  assert.equal(last.split('\n')[0].includes('correction'), true, 'still framed as a correction');
  assert.equal(preview.text, last, 'the preview compares against the same revision as the delivery');
  // Revision 4 changes item 3 only: the agent last received revision 3.
  assert.equal(service.submit(id, { requestVersion: 1, expectedRevision: 3, answers: [{ itemNo: 3, selectedOptionKeys: [], text: 'Yes' }] }).ok, true);
  await service.deliveriesSettled();
  assert.equal(typed[typed.length - 1].split('\n')[1], DECISION_TERMINAL_FRAME.en.changedItems([3]));
  await service.stopDeliveries();
});

const limitedTextBody = JSON.stringify({
  title: 'Text limit',
  items: [
    { title: 'Notice', type: 'text', maxLength: 5 },
    { title: 'Free', type: 'text' },
  ],
});
/** One character outside the Basic Multilingual Plane: one code point, two UTF-16 units. */
const ASTRAL = '\u{1F600}';
const textAnswer = (text: string, itemNo = 1) => ({ answers: [{ itemNo, selectedOptionKeys: [], text }] });

test('IR-DEC-001 AC-8 a text answer longer than its item maxLength, counted in code points, is refused with DECISION_TEXT_TOO_LONG through draft and submit, and nothing is stored', async () => {
  const h = await harness();
  const id = h.register(requesterA, limitedTextBody);
  const before = untouched(h, id);
  for (const over of ['abcdef', ASTRAL.repeat(6)]) {
    for (const [route, result] of [['draft', h.service.saveDraft(id, textAnswer(over))], ['submit', h.service.submit(id, { ...textAnswer(over), requestVersion: 1 })]] as const) {
      assert.equal(result.ok, false, route);
      assert.equal((result as { code: string }).code, 'DECISION_TEXT_TOO_LONG', route);
      assert.deepEqual(untouched(h, id), before, route + ' stores nothing');
    }
  }
  for (const fits of ['abcde', ASTRAL.repeat(5)]) {
    const saved = h.service.saveDraft(id, textAnswer(fits));
    assert.equal(saved.ok, true, 'five code points fit maxLength 5: ' + JSON.stringify(saved).slice(0, 300));
  }
  assert.equal(listDecisionAnswers(h.db, id, 0).find((answer) => answer.itemNo === 1)?.text, ASTRAL.repeat(5), 'five astral characters are ten UTF-16 units and still fit');
  const unlimited = h.service.saveDraft(id, textAnswer('x'.repeat(5000), 2));
  assert.equal(unlimited.ok, true, 'an item without maxLength takes any length: ' + JSON.stringify(unlimited).slice(0, 300));
});

test('IR-DEC-001 AC-8 a correction and a correction preview with a text answer over the item maxLength are refused with DECISION_TEXT_TOO_LONG, and the decision keeps its revision', async () => {
  const h = await harness();
  const id = h.register(requesterA, limitedTextBody);
  assert.equal(h.service.submit(id, { requestVersion: 1, answers: [...textAnswer('abcde').answers, ...textAnswer('free', 2).answers] }).ok, true);
  h.realPrepare('UPDATE decision_requests SET delivery_state = ? WHERE id = ?').run('delivered', id);
  const before = JSON.stringify([untouched(h, id), answerRows(h.db, id, 1)]);
  for (const over of ['abcdef', ASTRAL.repeat(6)]) {
    const input = { expectedRevision: 1, uiLang: 'en', ...textAnswer(over) };
    for (const [route, result] of [['correction', h.service.submit(id, { ...input, requestVersion: 1 })], ['correction preview', h.service.correctionPreview(id, input)]] as const) {
      assert.equal(result.ok, false, route);
      assert.equal((result as { code: string }).code, 'DECISION_TEXT_TOO_LONG', route);
      assert.equal(JSON.stringify([untouched(h, id), answerRows(h.db, id, 1)]), before, route + ' stores nothing');
      assert.equal(listDecisionAnswers(h.db, id, 2).length, 0, route + ' writes no correction revision');
    }
  }
  const previewed = h.service.correctionPreview(id, { expectedRevision: 1, uiLang: 'en', ...textAnswer(ASTRAL.repeat(5)) });
  assert.equal(previewed.ok, true, 'a correction at the limit is previewed: ' + JSON.stringify(previewed).slice(0, 300));
});

test('IR-DEC-001 AC-8 while the stored request cannot be read the per-item text limit is skipped, and the form type and note checks stay', async () => {
  const h = await harness();
  const id = h.register(requesterA, limitedTextBody);
  h.setBody(id, null);
  const codeOf = (result: { ok: boolean }) => (result as { code?: string }).code;
  assert.equal(codeOf(h.service.saveDraft(id, textAnswer('abcdef'))), 'DECISION_DOCUMENT_UNAVAILABLE', 'the over-long text is not judged without the stored item');
  assert.equal(codeOf(h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: [], text: 'abcdef', note: 'n'.repeat(2001) }] })), 'DECISION_NOTE_TOO_LONG');
  assert.equal(codeOf(h.service.saveDraft(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'], text: 'abcdef' }] })), 'DECISION_ANSWER_INVALID');
});


// ---- FR-DEC-025: the applied mark of a decided request -------------------------------------------------------------

const APPLIED_SQL = 'SELECT status, delivery_state, applied_at, applied_note, applied_by_session_key, applied_revision FROM decision_requests WHERE id = ?';
const appliedRow = (h: Harness, id: string): string => JSON.stringify({ ...(h.realPrepare(APPLIED_SQL).get(id) as Record<string, unknown>) });
type Acked = { ok: boolean; code?: string; reason?: string; decision?: { status: string; deliveryState: string; appliedAt: string | null; appliedNote: string | null } };

/** A request decided by key-a with an answer on every item, its delivery then put in the given state. */
function decidedIn(h: Harness, state: 'waiting' | 'failed' | 'delivered' | 'recorded', requester = requesterA): string {
  const id = h.register(requester);
  const decided = h.service.submit(id, { requestVersion: 1, answers: [
    { itemNo: 1, selectedOptionKeys: ['cookie'] }, { itemNo: 2, selectedOptionKeys: ['linux'] }, { itemNo: 3, selectedOptionKeys: [], text: 'No' },
  ] });
  assert.equal(decided.ok, true, JSON.stringify(decided).slice(0, 300));
  h.realPrepare('UPDATE decision_requests SET delivery_state = ? WHERE id = ?').run(state, id);
  return id;
}

test('FR-DEC-025 AC-1 ack on a decided request in every delivery state stores the applied mark with the answer revision and keeps status and delivery state', async () => {
  for (const state of ['waiting', 'failed', 'delivered', 'recorded'] as const) {
    const h = await harness();
    const id = decidedIn(h, state);
    h.advance(60_000);
    const acked = h.service.ack(id, { note: 'Applied in two steps' }, { sessionKey: 'key-a' }) as Acked;
    assert.equal(acked.ok, true, state + ': ' + JSON.stringify(acked).slice(0, 300));
    const at = new Date(START.getTime() + 60_000).toISOString();
    assert.equal(appliedRow(h, id), JSON.stringify({ status: 'decided', delivery_state: state, applied_at: at, applied_note: 'Applied in two steps', applied_by_session_key: 'key-a', applied_revision: 1 }), state);
    assert.equal(acked.decision?.status, 'decided', state);
    assert.equal(acked.decision?.deliveryState, state, state);
  }
});

test('FR-DEC-025 AC-1 the applied revision is the answer revision at the moment of the ack', async () => {
  const h = await harness();
  const id = decidedIn(h, 'delivered');
  assert.equal(h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] }).ok, true);
  h.realPrepare('UPDATE decision_requests SET delivery_state = ? WHERE id = ?').run('delivered', id);
  assert.equal(h.service.ack(id, {}, { sessionKey: 'key-a' }).ok, true);
  const row = h.realPrepare(APPLIED_SQL).get(id) as { applied_revision: number };
  assert.equal(row.applied_revision, 2);
});

test('FR-DEC-025 AC-2 ack on a pending, cancelled, dismissed or superseded request is refused with DECISION_STATE_CONFLICT carrying the current state, and nothing changes', async () => {
  const h = await harness();
  const pending = h.register(requesterA, body('Pending one'));
  const cancelled = h.register(requesterA, body('Cancelled one'));
  assert.equal(h.service.cancel(cancelled).ok, true);
  const dismissed = h.register(requesterA, body('Dismissed one'));
  assert.equal(h.service.dismiss(dismissed).ok, true);
  const superseded = h.register(requesterA, body('Superseded one'));
  const replacing = h.service.register({ body: body('Replacing one'), requester: requesterA, replacesId: superseded });
  assert.equal(replacing.ok, true);
  for (const [status, id] of [['pending', pending], ['cancelled', cancelled], ['dismissed', dismissed], ['superseded', superseded]] as const) {
    const before = appliedRow(h, id);
    h.changed.length = 0;
    const refused = h.service.ack(id, { note: 'done' }, { sessionKey: 'key-a' }) as Acked;
    assert.equal(refused.ok, false, status);
    assert.equal(refused.code, 'DECISION_STATE_CONFLICT', status);
    assert.equal(refused.decision?.status, status, status + ': the refusal carries the current state');
    assert.equal(appliedRow(h, id), before, status + ': nothing changed');
    assert.equal(h.changed.length, 0, status + ': no change was told');
  }
});

test('FR-DEC-025 AC-3 ack from a session that is neither the requester nor the delivery target is refused with DECISION_NOT_PERMITTED, mapped to HTTP 403 and in both catalogs', async () => {
  const h = await harness();
  const id = decidedIn(h, 'delivered');
  const before = appliedRow(h, id);
  for (const sessionKey of ['key-b', 'key-a ', 'KEY-A', '']) {
    const refused = h.service.ack(id, { note: 'done' }, { sessionKey }) as Acked;
    assert.equal(refused.ok, false, JSON.stringify(sessionKey));
    assert.equal(refused.code, 'DECISION_NOT_PERMITTED', JSON.stringify(sessionKey));
    assert.equal(appliedRow(h, id), before, JSON.stringify(sessionKey) + ': nothing changed');
  }
  assert.equal(DECISION_FAILURE_STATUS.DECISION_NOT_PERMITTED, 403);
  for (const lang of ['en', 'ko']) {
    const messages = JSON.parse(readFileSync(new URL('../../../../frontend/public/locales/messages.' + lang + '.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    assert.equal(typeof messages['apiError.DECISION_NOT_PERMITTED'], 'string', lang);
  }
});

test('FR-DEC-025 AC-3 the delivery target session, which is not the requester, may ack', async () => {
  const h = await harness();
  const id = decidedIn(h, 'delivered');
  h.realPrepare('UPDATE decision_requests SET delivery_target_session_key = ? WHERE id = ?').run('key-b', id);
  const acked = h.service.ack(id, {}, { sessionKey: 'key-b' });
  assert.equal(acked.ok, true, JSON.stringify(acked).slice(0, 300));
  assert.equal((h.realPrepare(APPLIED_SQL).get(id) as { applied_by_session_key: string }).applied_by_session_key, 'key-b');
  assert.equal(h.service.ack(id, {}, { sessionKey: 'key-a' }).ok, true, 'the requester may still ack');
});

test('FR-DEC-025 AC-4 a note longer than 200 code points or with a line break is refused with DECISION_INVALID naming note; an omitted note is stored as null', async () => {
  const h = await harness();
  const id = decidedIn(h, 'delivered');
  const before = appliedRow(h, id);
  const ASTRAL_CHAR = '\u{1F600}';
  for (const note of ['x'.repeat(201), ASTRAL_CHAR.repeat(201), 'first line\nsecond line', 'first line\r\nsecond', 'carriage\rreturn', 7]) {
    const refused = h.service.ack(id, { note }, { sessionKey: 'key-a' }) as Acked;
    assert.equal(refused.ok, false, JSON.stringify(note).slice(0, 40));
    assert.equal(refused.code, 'DECISION_INVALID', JSON.stringify(note).slice(0, 40));
    assert.match(String(refused.reason), /\bnote\b/, 'the reason names the note field');
    assert.equal(appliedRow(h, id), before, 'nothing changed');
  }
  assert.equal(h.service.ack(id, { note: ASTRAL_CHAR.repeat(200) }, { sessionKey: 'key-a' }).ok, true, '200 astral code points fit');
  assert.equal((h.realPrepare(APPLIED_SQL).get(id) as { applied_note: string }).applied_note, ASTRAL_CHAR.repeat(200));
  assert.equal(h.service.ack(id, {}, { sessionKey: 'key-a' }).ok, true);
  assert.equal((h.realPrepare(APPLIED_SQL).get(id) as { applied_note: string | null }).applied_note, null, 'an omitted note is null');
});

test('FR-DEC-025 AC-3 a session with no right to ack is refused with DECISION_NOT_PERMITTED even when its note is invalid, and nothing changes', async () => {
  const h = await harness();
  const id = decidedIn(h, 'delivered');
  const before = appliedRow(h, id);
  for (const note of ['x'.repeat(201), 'first line\nsecond line', 7]) {
    const refused = h.service.ack(id, { note }, { sessionKey: 'key-b' }) as Acked;
    assert.equal(refused.ok, false, JSON.stringify(note).slice(0, 40));
    assert.equal(refused.code, 'DECISION_NOT_PERMITTED', JSON.stringify(note).slice(0, 40));
    assert.equal(appliedRow(h, id), before, JSON.stringify(note).slice(0, 40) + ': nothing changed');
  }
});

test('FR-DEC-025 AC-4 a note holding a next line (U+0085), vertical tab or form feed is refused with DECISION_INVALID naming note', async () => {
  const h = await harness();
  const id = decidedIn(h, 'delivered');
  const before = appliedRow(h, id);
  for (const ch of ['\u0085', '\u000B', '\u000C', '\u2028', '\u2029']) {
    const refused = h.service.ack(id, { note: 'first' + ch + 'second' }, { sessionKey: 'key-a' }) as Acked;
    const label = 'U+' + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
    assert.equal(refused.ok, false, label);
    assert.equal(refused.code, 'DECISION_INVALID', label);
    assert.match(String(refused.reason), /\bnote\b/, label + ': the reason names the note field');
    assert.equal(appliedRow(h, id), before, label + ': nothing changed');
  }
});

test('FR-DEC-025 AC-5 Decide again clears the applied mark, and a correction that loses keeps it', async () => {
  const h = await harness();
  const id = decidedIn(h, 'delivered');
  assert.equal(h.service.ack(id, { note: 'done' }, { sessionKey: 'key-a' }).ok, true);
  const acked = appliedRow(h, id);
  assert.equal(h.service.submit(id, { requestVersion: 1, expectedRevision: 5, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] }).ok, false);
  assert.equal(appliedRow(h, id), acked, 'a refused correction keeps the mark');
  assert.equal(h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] }).ok, true);
  assert.equal(appliedRow(h, id), JSON.stringify({ status: 'decided', delivery_state: 'waiting', applied_at: null, applied_note: null, applied_by_session_key: null, applied_revision: null }));
});

test('FR-DEC-025 AC-5 cancelling a waiting delivery clears the applied mark with the move back to pending', async () => {
  const h = await harness();
  const id = decidedIn(h, 'waiting');
  assert.equal(h.service.ack(id, { note: 'done' }, { sessionKey: 'key-a' }).ok, true);
  assert.equal(h.service.cancelDelivery(id).ok, true);
  assert.equal(appliedRow(h, id), JSON.stringify({ status: 'pending', delivery_state: 'none', applied_at: null, applied_note: null, applied_by_session_key: null, applied_revision: null }));
});

test('FR-DEC-025 AC-5 the applied columns are cleared by the same conditional UPDATE that records the correction or the cancel', async () => {
  for (const kind of ['correct', 'cancel'] as const) {
    const h = await harness();
    const id = decidedIn(h, kind === 'correct' ? 'delivered' : 'waiting');
    assert.equal(h.service.ack(id, {}, { sessionKey: 'key-a' }).ok, true);
    const seen: string[] = [];
    const realPrepare = h.db.prepare.bind(h.db);
    (h.db as { prepare: SqliteDatabase['prepare'] }).prepare = (sql: string) => {
      if (/^\s*UPDATE decision_requests/i.test(sql)) seen.push(sql.replace(/\s+/g, ' '));
      return realPrepare(sql);
    };
    const result = kind === 'correct'
      ? h.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] })
      : h.service.cancelDelivery(id);
    assert.equal(result.ok, true, kind);
    const clearing = seen.filter((sql) => /applied_at = NULL/.test(sql));
    assert.equal(clearing.length, 1, kind + ': one UPDATE clears the mark');
    const transition = kind === 'correct' ? /delivered_revision = \?.*WHERE id = \? AND status = 'decided' AND revision = \?/ : /revision = revision - 1/;
    assert.equal(transition.test(clearing[0]), true, kind + ': the clearing UPDATE is the one that moves the request');
  }
});

test('FR-DEC-025 AC-6 a successful ack tells the notifier; a refused ack does not', async () => {
  const h = await harness();
  const id = decidedIn(h, 'delivered');
  h.changed.length = 0;
  assert.equal(h.service.ack(id, {}, { sessionKey: 'key-b' }).ok, false);
  assert.equal(h.changed.length, 0);
  assert.equal(h.service.ack(id, {}, { sessionKey: 'key-a' }).ok, true);
  assert.equal(h.changed.join(','), id);
});

test('FR-DEC-025 AC-7 list unapplied with a caller session returns that session\'s decided requests without an applied mark; without one, every session\'s', async () => {
  const h = await harness();
  const mineOpen = decidedIn(h, 'delivered');
  const mineApplied = decidedIn(h, 'recorded');
  assert.equal(h.service.ack(mineApplied, {}, { sessionKey: 'key-a' }).ok, true);
  const mineWaiting = decidedIn(h, 'waiting');
  const theirs = decidedIn(h, 'delivered', requesterB);
  const targetedToMe = decidedIn(h, 'failed', requesterB);
  h.realPrepare('UPDATE decision_requests SET delivery_target_session_key = ? WHERE id = ?').run('key-a', targetedToMe);
  h.register(requesterA, body('Still pending'));
  const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort().join(',');
  const listed = h.service.list('unapplied', 'key-a');
  assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 300));
  assert.equal(ids((listed as { decisions: Array<{ id: string }> }).decisions), [mineOpen, mineWaiting, targetedToMe].sort().join(','));
  const forB = h.service.list('unapplied', 'key-b') as { decisions: Array<{ id: string }> };
  assert.equal(ids(forB.decisions), [theirs, targetedToMe].sort().join(','), 'key-b asked for the one delivered to key-a, so it lists it too');
  assert.equal(ids(listRows(h.service, 'unapplied')), [mineOpen, mineWaiting, theirs, targetedToMe].sort().join(','), 'the REST list has no session: every session');
});

test('FR-DEC-025 AC-8 list rows and get carry appliedAt and appliedNote, null while unapplied', async () => {
  const h = await harness();
  const id = decidedIn(h, 'delivered');
  const rowOf = () => listRows(h.service, 'all').find((row) => row.id === id) as unknown as { appliedAt: unknown; appliedNote: unknown };
  const gotOf = () => (h.service.get(id) as unknown as { decision: { appliedAt: unknown; appliedNote: unknown } }).decision;
  assert.equal(JSON.stringify([rowOf().appliedAt, rowOf().appliedNote, gotOf().appliedAt, gotOf().appliedNote]), JSON.stringify([null, null, null, null]));
  assert.equal('appliedAt' in rowOf() && 'appliedNote' in gotOf(), true, 'the fields are present while null');
  h.advance(5_000);
  assert.equal(h.service.ack(id, { note: 'shipped' }, { sessionKey: 'key-a' }).ok, true);
  const at = new Date(START.getTime() + 5_000).toISOString();
  assert.equal(JSON.stringify([rowOf().appliedAt, rowOf().appliedNote, gotOf().appliedAt, gotOf().appliedNote]), JSON.stringify([at, 'shipped', at, 'shipped']));
});


test('FR-SBOARD-001 AC-1 pendingByRequester lists only pending requests, by the session that made them, oldest first', async () => {
  const h = await harness();
  const first = h.register();
  h.advance(1000);
  const second = h.register(requesterA, body('Second'));
  const other = h.register(requesterB);
  const dropped = h.register(requesterB, body('Dropped'));
  h.service.dismiss(dropped);
  assert.deepEqual([...h.service.pendingByRequester()].map(([key, rows]) => [key, rows.map((row) => row.id)]), [['key-a', [first, second]], ['key-b', [other]]]);
  assert.deepEqual(h.service.pendingByRequester().get('key-a')?.[1], { id: second, title: 'Second', createdAt: new Date(START.getTime() + 1000).toISOString() });
});
