// FR-DEC-023: DecisionService.revise changes a pending request in place: one transaction rewrites the body and its hash,
// raises requestVersion and stores the version with its reason; the draft stays. In-memory database, a hand-set clock and
// a recording notifier (C-009). The route tests serve the routes without a TCP port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { withLocalHttpServer } from '../../testing/localHttpTestServer.js';
import { createDecisionRoutes } from '../../routes/decisionRoutes.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { DecisionFrameTokens } from './decisionFrameTokens.js';
import { checkDecisionRequest } from './decisionRequestValidation.js';
import { DecisionService, type DecisionRequester } from './DecisionService.js';

type Rec = Record<string, unknown>;

const START = Date.parse('2026-12-14T09:00:00.000Z');

const REQUEST = {
  title: 'Cache store',
  lang: 'en',
  background: 'Sessions are lost on restart.',
  items: [
    {
      key: 'store', type: 'single', title: 'Store', question: 'Where should the cache live?',
      options: [{ key: 'mem', label: 'Memory' }, { key: 'file', label: 'File', description: 'Expires in 10 minutes' }, { key: 'redis', label: 'Redis' }],
    },
    { key: 'platforms', type: 'multiple', title: 'Platforms', min: 1, max: 2, options: [{ key: 'linux', label: 'Linux' }, { key: 'win', label: 'Windows' }] },
    { key: 'note', type: 'text', title: 'Anything else?', maxLength: 40 },
  ],
};
const BODY = JSON.stringify(REQUEST);

const requesterA: DecisionRequester = { sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a' };
const answererB = { sessionKey: 'key-b', alias: 'Agent B' };

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

async function harness() {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  let now = START;
  const changed: string[] = [];
  const service = new DecisionService({
    db,
    clock: { now: () => new Date(now) },
    paster: { paste: async () => ({ ok: false, reason: 'no terminal in this test' }) },
    notifier: { changed: (id) => { changed.push(id); } },
    sessions: { isOpen: () => true },
  });
  const registered = service.register({ body: BODY, requester: requesterA });
  assert.equal(registered.ok, true, JSON.stringify(registered).slice(0, 300));
  const id = (registered as { ok: true; decision: { id: string } }).decision.id;
  changed.length = 0;
  const revise = (operations: unknown, reason: unknown = 'Redis is not in production', sessionKey = 'key-a', extra: Rec = {}) =>
    service.revise(id, { reason, operations, ...extra }, { sessionKey }) as unknown as Rec;
  const row = (): Rec => ({ ...(db.prepare('SELECT request_json, form_types, doc_hash, request_version, seen_request_version, status, revision FROM decision_requests WHERE id = ?').get(id) as Rec) });
  const versions = (): Rec[] => (db.prepare('SELECT * FROM decision_request_versions WHERE request_id = ? ORDER BY version').all(id) as Rec[]).map((entry) => ({ ...entry }));
  const snapshot = (): string => JSON.stringify({
    request: db.prepare('SELECT * FROM decision_requests WHERE id = ?').get(id),
    answers: db.prepare('SELECT * FROM decision_answers WHERE request_id = ? ORDER BY revision, item_no').all(id),
    versions: db.prepare('SELECT * FROM decision_request_versions WHERE request_id = ?').all(id),
  });
  const current = (): Rec => {
    const outcome = service.get(id) as unknown as { ok: boolean; decision: Rec };
    assert.equal(outcome.ok, true, JSON.stringify(outcome).slice(0, 300));
    return outcome.decision;
  };
  return { db, service, changed, id, revise, row, versions, snapshot, current, advance: (ms: number) => { now += ms; }, nowIso: () => new Date(now).toISOString() };
}

const codeOf = (outcome: Rec): string => (outcome.ok === true ? 'ok' : String(outcome.code));
const okOf = (outcome: Rec): Rec => {
  assert.equal(outcome.ok, true, JSON.stringify(outcome).slice(0, 400));
  return (outcome as { decision: Rec }).decision;
};
const storedRequest = (h: Awaited<ReturnType<typeof harness>>): any => JSON.parse(String(h.row().request_json));

const ADD_REDIS_ALTERNATIVE = { op: 'addOptions', item: 1, options: [{ key: 'sqlite', label: 'SQLite', description: 'Shares the database file' }] };

// ---- AC-2 ---------------------------------------------------------------------------------------

test('FR-DEC-023 AC-2: a registered request has requestVersion 1, kept apart from the answer revision, in the record and in the request_version column', async () => {
  const h = await harness();
  const decision = h.current();
  assert.equal(decision.requestVersion, 1);
  assert.equal(decision.revision, 0, 'the answer revision is its own field');
  assert.equal(JSON.stringify(decision.changes), '[]');
  assert.equal(Number(h.row().request_version), 1);
  assert.equal(Number(h.row().seen_request_version), 1);
  assert.equal(Number(h.row().revision), 0);
});

// ---- AC-1 ---------------------------------------------------------------------------------------

test('FR-DEC-023 AC-1: a revise by the requester rewrites request_json, form_types and doc_hash, raises requestVersion and stores one version row in one go', async () => {
  const h = await harness();
  const before = String(h.row().request_json);
  h.advance(60_000);
  const decision = okOf(h.revise([
    { op: 'editItem', item: 1, set: { question: 'Where should the session cache live?' } },
    ADD_REDIS_ALTERNATIVE,
    { op: 'addItems', items: [{ key: 'ttl', type: 'single', title: 'Lifetime', options: [{ key: 'short', label: '10 minutes' }, { key: 'long', label: '1 hour' }] }] },
  ]));
  assert.equal(decision.requestVersion, 2);
  const after = String(h.row().request_json);
  assert.equal(after === before, false);
  assert.equal(JSON.stringify(JSON.parse(after).items.map((item: Rec) => item.key)), '["store","platforms","note","ttl"]');
  assert.equal(String(h.row().form_types), '["single","multiple","text","single"]');
  assert.equal(String(h.row().doc_hash), sha256(after));
  assert.equal(Number(h.row().request_version), 2);
  const rows = h.versions();
  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify({ ...rows[0] }), JSON.stringify({
    request_id: h.id, version: 2, body_before: before, body_after: after, reason: 'Redis is not in production',
    question_id: null, answer_seq: null, created_at: h.nowIso(),
  }));
});

test('FR-DEC-023 AC-1: a revise may name the explanation answer it came from, stored with its version; an answer that does not exist is refused', async () => {
  const h = await harness();
  h.db.prepare("INSERT INTO decision_explanations (id, request_id, item_no, question, asked_at, state, delivery_state) VALUES ('Q1', ?, 1, 'why?', ?, 'asked', 'delivered')")
    .run(h.id, h.nowIso());
  const explained = h.service.explain(h.id, { item: 1, question: 'Q1', markdown: 'Redis is not running in production.', answerer: answererB }) as unknown as Rec;
  assert.equal(explained.ok, true, JSON.stringify(explained).slice(0, 300));
  const unknown = h.revise([ADD_REDIS_ALTERNATIVE], 'From the answer', 'key-a', { explanation: { question: 'Q9', seq: 1 } });
  assert.equal(codeOf(unknown), 'DECISION_INVALID');
  assert.equal(String(unknown.path), 'explanation');
  okOf(h.revise([ADD_REDIS_ALTERNATIVE], 'From the answer', 'key-a', { explanation: { question: 'Q1', seq: 1 } }));
  const [stored] = h.versions();
  assert.equal(stored.question_id, 'Q1');
  assert.equal(Number(stored.answer_seq), 1);
});

// ---- AC-3 ---------------------------------------------------------------------------------------

test('FR-DEC-023 AC-3: only the exact requester session may revise; another session is refused with DECISION_NOT_PERMITTED and nothing changes', async () => {
  const h = await harness();
  const before = h.snapshot();
  for (const sessionKey of ['key-b', 'key-a ', 'KEY-A', '']) {
    const refused = h.revise([ADD_REDIS_ALTERNATIVE], 'Why', sessionKey);
    assert.equal(codeOf(refused), 'DECISION_NOT_PERMITTED', sessionKey);
  }
  assert.equal(h.snapshot(), before);
  assert.equal(h.changed.length, 0);
});

test('FR-DEC-023 AC-3: a request that is not pending is refused with DECISION_STATE_CONFLICT carrying its current state, and nothing changes', async () => {
  const h = await harness();
  const submitted = h.service.submit(h.id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['mem'] }, { itemNo: 2, selectedOptionKeys: ['linux'] }] }) as unknown as Rec;
  assert.equal(submitted.ok, true, JSON.stringify(submitted).slice(0, 300));
  const before = h.snapshot();
  const refused = h.revise([ADD_REDIS_ALTERNATIVE]);
  assert.equal(codeOf(refused), 'DECISION_STATE_CONFLICT');
  assert.equal(String((refused.decision as Rec).status), 'decided');
  assert.equal(h.snapshot(), before);
  assert.equal(codeOf(h.service.revise('DR-9999', { reason: 'x', operations: [] }, { sessionKey: 'key-a' }) as unknown as Rec), 'DECISION_NOT_FOUND');
});

// ---- AC-4 ---------------------------------------------------------------------------------------

/** The text an exported file gives back, with the hash of the body it was exported for. */
const resultText = (id: string, hash: string): string => 'My decision.\n-----\nBGDR1:'
  + Buffer.from(JSON.stringify({ v: 1, id, hash, by: 'Kim Lee', at: '2026-12-14T09:30:00.000Z', lang: 'en',
    answers: [{ itemNo: 1, itemKey: 'store', selectedOptionKeys: ['mem'], otherText: null, text: null, note: null, via: 'user' }], overallNote: null }), 'utf8').toString('base64url') + ';';

test('FR-DEC-023 AC-4: while a staged result waits the revise is refused with DECISION_STATE_CONFLICT and nothing changes', async () => {
  const h = await harness();
  const staged = h.service.stageImportedResult(h.id, resultText(h.id, String(h.row().doc_hash)), 'user') as unknown as Rec;
  assert.equal(staged.ok, true, JSON.stringify(staged).slice(0, 300));
  const before = h.snapshot();
  const refused = h.revise([ADD_REDIS_ALTERNATIVE]);
  assert.equal(codeOf(refused), 'DECISION_STATE_CONFLICT');
  assert.equal(String((refused.decision as Rec).status), 'pending');
  assert.equal(h.snapshot(), before);
});

test('FR-DEC-023 AC-4: a result file exported before a revise is refused with DECISION_RESULT_STALE after it, because the revise changed doc_hash', async () => {
  const h = await harness();
  const exported = h.service.exportHtml(h.id, { theme: 'light', lang: 'en', diagrams: [] }) as unknown as Rec;
  assert.equal(exported.ok, true, JSON.stringify(exported).slice(0, 200));
  const exportedHash = String((exported.decision as Rec).docHash);
  assert.equal(codeOf(h.service.checkImportedResult(h.id, resultText(h.id, exportedHash)) as unknown as Rec), 'ok', 'the file fits before the revise');
  okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
  assert.equal(codeOf(h.service.checkImportedResult(h.id, resultText(h.id, exportedHash)) as unknown as Rec), 'DECISION_RESULT_STALE');
  assert.equal(codeOf(h.service.stageImportedResult(h.id, resultText(h.id, exportedHash), 'user') as unknown as Rec), 'DECISION_RESULT_STALE');
});

// ---- AC-5 AC-6 ----------------------------------------------------------------------------------

test('FR-DEC-023 AC-5: each of the six operations applies: add options, edit an option, remove an option, add items, edit an item and edit the background', async () => {
  const h = await harness();
  okOf(h.revise([
    ADD_REDIS_ALTERNATIVE,
    { op: 'editOption', item: 1, option: 'file', set: { label: 'File, 30 minutes', description: 'Expires in 30 minutes', pros: ['No server'], cons: ['Disk writes'], recommended: true, recommendReason: 'Simple' } },
    { op: 'removeOption', item: 1, option: 'redis' },
    { op: 'addItems', items: [{ key: 'log', type: 'single', title: 'Log misses?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }] },
    { op: 'editItem', item: 2, set: { question: 'Which platforms keep the cache?', detail: 'Only the **server** side.' } },
    { op: 'editBackground', background: 'Sessions are lost on every restart.' },
  ]));
  const stored = storedRequest(h);
  assert.equal(JSON.stringify(stored.items[0].options), JSON.stringify([
    { key: 'mem', label: 'Memory' },
    { key: 'file', label: 'File, 30 minutes', description: 'Expires in 30 minutes', pros: ['No server'], cons: ['Disk writes'], recommended: true, recommendReason: 'Simple' },
    { key: 'sqlite', label: 'SQLite', description: 'Shares the database file' },
  ]));
  assert.equal(stored.items[1].question, 'Which platforms keep the cache?');
  assert.equal(stored.items[1].detail, 'Only the **server** side.');
  assert.equal(stored.items[3].key, 'log');
  assert.equal(stored.background, 'Sessions are lost on every restart.');
});

test('FR-DEC-023 AC-5: editing a field to null removes it, and a field the operation does not offer is refused with DECISION_INVALID and its JSON path', async () => {
  const h = await harness();
  okOf(h.revise([{ op: 'editOption', item: 1, option: 'file', set: { description: null } }]));
  assert.equal(JSON.stringify(storedRequest(h).items[0].options[1]), JSON.stringify({ key: 'file', label: 'File' }));
  const before = h.snapshot();
  const cases: Array<[unknown, string]> = [
    [[{ op: 'replaceRequest', body: {} }], 'operations[0].op'],
    [[ADD_REDIS_ALTERNATIVE, { op: 'editItem', item: 1, set: { type: 'multiple' } }], 'operations[1].set.type'],
    [[{ op: 'editItem', item: 1, set: { key: 'other' } }], 'operations[0].set.key'],
    [[{ op: 'editOption', item: 1, option: 'mem', set: { key: 'memory' } }], 'operations[0].set.key'],
    [[{ op: 'editOption', item: 1, option: 'mem', set: { kind: 'decline' } }], 'operations[0].set.kind'],
    [[{ op: 'addOptions', item: 1, options: [{ key: 'x', label: 'X' }], position: 0 }], 'operations[0].position'],
    [[{ op: 'editTitle', title: 'New' }], 'operations[0].op'],
    [[{ op: 'editOption', item: 1, option: 'nope', set: { label: 'X' } }], 'operations[0].option'],
    [[{ op: 'editItem', item: 9, set: { question: 'Q?' } }], 'operations[0].item'],
    [[{ op: 'addOptions', item: 3, options: [{ key: 'x', label: 'X' }] }], 'operations[0].item'],
    [[], 'operations'],
    ['not a list', 'operations'],
  ];
  for (const [operations, path] of cases) {
    const refused = h.revise(operations);
    assert.equal(codeOf(refused), 'DECISION_INVALID', path);
    assert.equal(String(refused.path), path);
  }
  assert.equal(h.snapshot(), before);
});

test('FR-DEC-023 AC-6: added items and options go at the end; every existing key, the order, the item types and min and max stay as they were', async () => {
  const h = await harness();
  okOf(h.revise([
    { op: 'addOptions', item: 2, options: [{ key: 'mac', label: 'macOS' }] },
    { op: 'addItems', items: [{ type: 'text', title: 'Where are the logs?' }] },
  ]));
  const stored = storedRequest(h);
  assert.equal(JSON.stringify(stored.items.map((item: Rec) => [item.key ?? null, item.type, item.min ?? null, item.max ?? null])),
    JSON.stringify([['store', 'single', null, null], ['platforms', 'multiple', 1, 2], ['note', 'text', null, null], [null, 'text', null, null]]));
  assert.equal(JSON.stringify(stored.items[1].options.map((option: Rec) => option.key)), '["linux","win","mac"]');
  const before = h.snapshot();
  const sameOptionKey = h.revise([{ op: 'addOptions', item: 1, options: [{ key: 'mem', label: 'Memory again' }] }]);
  assert.equal(codeOf(sameOptionKey), 'DECISION_INVALID');
  assert.equal(String(sameOptionKey.path), 'items[0].options[3].key');
  const sameItemKey = h.revise([{ op: 'addItems', items: [{ key: 'store', type: 'text', title: 'Again' }] }]);
  assert.equal(codeOf(sameItemKey), 'DECISION_INVALID');
  assert.equal(String(sameItemKey.path), 'items[4].key');
  assert.equal(h.snapshot(), before);
});

// ---- AC-7 ---------------------------------------------------------------------------------------

test('FR-DEC-023 AC-7: removing an option the stored draft selected is refused as a whole with DECISION_INVALID naming that option, and nothing changes', async () => {
  const h = await harness();
  const saved = h.service.saveDraft(h.id, { answers: [{ itemNo: 1, selectedOptionKeys: ['redis'] }] }) as unknown as Rec;
  assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300));
  const before = h.snapshot();
  const refused = h.revise([ADD_REDIS_ALTERNATIVE, { op: 'removeOption', item: 1, option: 'redis' }]);
  assert.equal(codeOf(refused), 'DECISION_INVALID');
  assert.equal(String(refused.path), 'operations[1].option');
  assert.match(String(refused.reason), /redis/);
  assert.equal(h.snapshot(), before);
});

test('FR-DEC-023 AC-7: a removal that leaves a single or multiple item with fewer than 2 options is refused naming that option, and nothing changes', async () => {
  const h = await harness();
  const before = h.snapshot();
  const multiple = h.revise([{ op: 'removeOption', item: 2, option: 'win' }]);
  assert.equal(codeOf(multiple), 'DECISION_INVALID');
  assert.equal(String(multiple.path), 'operations[0].option');
  assert.match(String(multiple.reason), /win/);
  const single = h.revise([{ op: 'removeOption', item: 1, option: 'redis' }, { op: 'removeOption', item: 1, option: 'file' }]);
  assert.equal(codeOf(single), 'DECISION_INVALID');
  assert.equal(String(single.path), 'operations[1].option');
  assert.match(String(single.reason), /file/);
  assert.equal(h.snapshot(), before);
  okOf(h.revise([{ op: 'removeOption', item: 1, option: 'redis' }]));
  assert.equal(JSON.stringify(storedRequest(h).items[0].options.map((option: Rec) => option.key)), '["mem","file"]');
});

test('FR-DEC-023 AC-7: the 2-option minimum is checked on what the whole revise leaves, so removing first and adding after is applied', async () => {
  const h = await harness();
  okOf(h.revise([
    { op: 'removeOption', item: 2, option: 'win' },
    { op: 'addOptions', item: 2, options: [{ key: 'mac', label: 'macOS' }] },
    { op: 'removeOption', item: 1, option: 'redis' },
    { op: 'removeOption', item: 1, option: 'file' },
    { op: 'addOptions', item: 1, options: [{ key: 'disk', label: 'Disk' }] },
  ]));
  assert.equal(JSON.stringify(storedRequest(h).items[0].options.map((option: Rec) => option.key)), '["mem","disk"]');
  assert.equal(JSON.stringify(storedRequest(h).items[1].options.map((option: Rec) => option.key)), '["linux","mac"]');
  assert.equal(Number(h.current().requestVersion), 2);
});

test('FR-DEC-023 AC-7: the same revise with the additions first gives the same result, so the order of operations does not change it', async () => {
  const h = await harness();
  okOf(h.revise([
    { op: 'addOptions', item: 2, options: [{ key: 'mac', label: 'macOS' }] },
    { op: 'removeOption', item: 2, option: 'win' },
    { op: 'addOptions', item: 1, options: [{ key: 'disk', label: 'Disk' }] },
    { op: 'removeOption', item: 1, option: 'redis' },
    { op: 'removeOption', item: 1, option: 'file' },
  ]));
  assert.equal(JSON.stringify(storedRequest(h).items[0].options.map((option: Rec) => option.key)), '["mem","disk"]');
  assert.equal(JSON.stringify(storedRequest(h).items[1].options.map((option: Rec) => option.key)), '["linux","mac"]');
});

test('FR-DEC-023 AC-7: a revise that ends with 1 option on an item is still refused naming the removed option, whatever comes after it, and nothing changes', async () => {
  const h = await harness();
  const before = h.snapshot();
  const multiple = h.revise([{ op: 'removeOption', item: 2, option: 'win' }, { op: 'editItem', item: 2, set: { question: 'Which platforms?' } }]);
  assert.equal(codeOf(multiple), 'DECISION_INVALID');
  assert.equal(String(multiple.path), 'operations[0].option');
  assert.match(String(multiple.reason), /win/);
  const single = h.revise([
    { op: 'removeOption', item: 1, option: 'redis' },
    { op: 'addOptions', item: 1, options: [{ key: 'disk', label: 'Disk' }] },
    { op: 'removeOption', item: 1, option: 'file' },
    { op: 'removeOption', item: 1, option: 'disk' },
  ]);
  assert.equal(codeOf(single), 'DECISION_INVALID');
  assert.equal(String(single.path), 'operations[3].option');
  assert.match(String(single.reason), /disk/);
  assert.equal(h.snapshot(), before);
  assert.equal(h.changed.length, 0);
});

// ---- AC-8 ---------------------------------------------------------------------------------------

test('FR-DEC-023 AC-8: the merged request is checked by checkDecisionRequest, the validator of registration, and a refusal stores nothing', async () => {
  const h = await harness();
  const before = h.snapshot();
  const many = Array.from({ length: 8 }, (_unused, index) => ({ key: 'o' + index, label: 'Option ' + index }));
  const tooMany = h.revise([{ op: 'addOptions', item: 1, options: many }]);
  const merged = structuredClone(REQUEST) as any;
  merged.items[0].options.push(...many);
  assert.equal(JSON.stringify(tooMany), JSON.stringify(checkDecisionRequest(merged)), 'the same answer registration gives the merged request');
  assert.equal(codeOf(tooMany), 'DECISION_TOO_LARGE');
  const unlabelled = h.revise([{ op: 'addOptions', item: 1, options: [{ key: 'x' }] }]);
  assert.equal(codeOf(unlabelled), 'DECISION_INVALID');
  assert.equal(String(unlabelled.path), 'items[0].options[3].label');
  const huge = h.revise([{ op: 'editBackground', background: 'x'.repeat(20_001) }]);
  assert.equal(codeOf(huge), 'DECISION_TOO_LARGE');
  assert.equal(h.snapshot(), before);
  assert.equal(h.changed.length, 0);
});

// ---- AC-9 ---------------------------------------------------------------------------------------

test('FR-DEC-023 AC-9: a missing reason, one over 200 code points or one with a line break is refused with DECISION_INVALID; 200 code points are taken', async () => {
  const h = await harness();
  const before = h.snapshot();
  for (const reason of [undefined, null, '', '   ', 7, 'a'.repeat(201), '\u{1F600}'.repeat(201), 'two\nlines', 'two\rlines', 'two\u2028lines']) {
    const refused = h.service.revise(h.id, { reason, operations: [ADD_REDIS_ALTERNATIVE] }, { sessionKey: 'key-a' }) as unknown as Rec;
    assert.equal(codeOf(refused), 'DECISION_INVALID', JSON.stringify(reason));
    assert.equal(String(refused.path), 'reason');
  }
  assert.equal(h.snapshot(), before);
  okOf(h.revise([ADD_REDIS_ALTERNATIVE], '\u{1F600}'.repeat(200)));
});

// ---- AC-10 --------------------------------------------------------------------------------------

test('FR-DEC-023 AC-10: a revise tells the screens through the notifier and keeps the stored draft answers and notes as they were', async () => {
  const h = await harness();
  const saved = h.service.saveDraft(h.id, {
    answers: [{ itemNo: 1, selectedOptionKeys: ['mem'], note: 'keep it simple' }, { itemNo: 3, selectedOptionKeys: [], text: 'nothing' }],
    overallNote: 'Thanks',
  }) as unknown as Rec;
  assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300));
  const draft = () => JSON.stringify(h.db.prepare('SELECT * FROM decision_answers WHERE request_id = ? AND revision = 0 ORDER BY item_no').all(h.id));
  const kept = draft();
  h.changed.length = 0;
  okOf(h.revise([{ op: 'removeOption', item: 1, option: 'redis' }, ADD_REDIS_ALTERNATIVE]));
  assert.equal(JSON.stringify(h.changed), JSON.stringify([h.id]));
  assert.equal(draft(), kept);
  const decision = h.current();
  assert.equal(decision.overallNote, 'Thanks');
  assert.equal(JSON.stringify((decision.draft as Rec[]).map((answer) => [answer.itemNo, answer.selectedOptionKeys, answer.note, answer.text])),
    JSON.stringify([[1, ['mem'], 'keep it simple', null], [3, [], null, 'nothing']]));
});

// ---- AC-11 AC-13 --------------------------------------------------------------------------------

test('FR-DEC-023 AC-11: the read carries requestVersion and every change after the seen version, by kind, with the values before and after', async () => {
  const h = await harness();
  okOf(h.revise([
    { op: 'editItem', item: 1, set: { question: 'Where should the session cache live?' } },
    { op: 'editOption', item: 1, option: 'file', set: { label: 'File, 30 minutes', description: null } },
    { op: 'removeOption', item: 1, option: 'redis' },
    ADD_REDIS_ALTERNATIVE,
  ]));
  okOf(h.revise([
    { op: 'addItems', items: [{ key: 'ttl', type: 'text', title: 'Lifetime?' }] },
    { op: 'editBackground', background: null },
  ], 'Second thought'));
  const decision = h.current();
  assert.equal(decision.requestVersion, 3);
  assert.equal(JSON.stringify(decision.changes), JSON.stringify([
    { target: 'background', kind: 'edited', before: { background: 'Sessions are lost on restart.' }, after: { background: null } },
    { target: 'item', kind: 'edited', itemNo: 1, before: { question: 'Where should the cache live?' }, after: { question: 'Where should the session cache live?' } },
    { target: 'option', kind: 'edited', itemNo: 1, optionKey: 'file', before: { label: 'File', description: 'Expires in 10 minutes' }, after: { label: 'File, 30 minutes', description: null } },
    { target: 'option', kind: 'removed', itemNo: 1, optionKey: 'redis', before: { key: 'redis', label: 'Redis' }, after: null },
    { target: 'option', kind: 'added', itemNo: 1, optionKey: 'sqlite', before: null, after: { key: 'sqlite', label: 'SQLite', description: 'Shares the database file' } },
    { target: 'item', kind: 'added', itemNo: 4, before: null, after: { key: 'ttl', type: 'text', title: 'Lifetime?' } },
  ]));
});

test('FR-DEC-023 AC-13: the read-mark call with a requestVersion stores it as seen_request_version and clears the changes; read again before that, the changes are still there', async () => {
  const h = await harness();
  okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
  assert.equal((h.current().changes as Rec[]).length, 1);
  assert.equal((h.current().changes as Rec[]).length, 1, 'reading again (closing and reopening the window) keeps the marks');
  h.changed.length = 0;
  const read = h.service.markExplanationsRead(h.id, undefined, 2) as unknown as Rec;
  assert.equal(read.ok, true, JSON.stringify(read).slice(0, 300));
  assert.equal(Number(h.row().seen_request_version), 2);
  assert.equal(JSON.stringify(h.current().changes), '[]');
  assert.equal(JSON.stringify(h.changed), JSON.stringify([h.id]));
  h.service.markExplanationsRead(h.id, undefined, 1);
  assert.equal(Number(h.row().seen_request_version), 2, 'an older version never lowers what was seen');
  for (const wrong of [0, 3, 1.5, '2', -1]) {
    assert.equal(codeOf(h.service.markExplanationsRead(h.id, undefined, wrong) as unknown as Rec), 'DECISION_INVALID', JSON.stringify(wrong));
  }
});

test('FR-DEC-023 AC-13: marking only the seen version leaves the unread explanation answers unread', async () => {
  const h = await harness();
  h.db.prepare("INSERT INTO decision_explanations (id, request_id, item_no, question, asked_at, state, delivery_state) VALUES ('Q1', ?, 1, 'why?', ?, 'asked', 'delivered')")
    .run(h.id, h.nowIso());
  assert.equal((h.service.explain(h.id, { item: 1, question: 'Q1', markdown: 'Because.', answerer: answererB }) as unknown as Rec).ok, true);
  okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
  h.service.markExplanationsRead(h.id, undefined, 2);
  const readAt = (h.db.prepare("SELECT read_at FROM decision_explanations WHERE request_id = ? AND id = 'Q1'").get(h.id) as Rec).read_at;
  assert.equal(readAt, null);
});

// ---- AC-14 --------------------------------------------------------------------------------------

const FULL_ANSWERS = [{ itemNo: 1, selectedOptionKeys: ['mem'] }, { itemNo: 2, selectedOptionKeys: ['linux'] }];

test('FR-DEC-023 AC-14: Decide with a requestVersion other than the current one is refused with DECISION_STATE_CONFLICT and the current record, deciding nothing', async () => {
  const h = await harness();
  okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
  const before = h.snapshot();
  const refused = h.service.submit(h.id, { answers: FULL_ANSWERS, requestVersion: 1 }) as unknown as Rec;
  assert.equal(codeOf(refused), 'DECISION_STATE_CONFLICT');
  const shown = refused.decision as Rec;
  assert.equal(String(shown.status), 'pending');
  assert.equal(shown.requestVersion, 2);
  assert.equal((shown.changes as Rec[]).length, 1, 'the refusal carries the changes to show first');
  assert.equal(h.snapshot(), before);
  const decided = h.service.submit(h.id, { answers: FULL_ANSWERS, requestVersion: 2 }) as unknown as Rec;
  assert.equal(codeOf(decided), 'ok');
  assert.equal(String((decided.decision as Rec).status), 'decided');
});

test('FR-DEC-023 AC-14: a requestVersion that is not a whole number from 1 is refused with DECISION_ANSWER_INVALID, and draft saves are not checked against requestVersion', async () => {
  const h = await harness();
  for (const wrong of ['1', 0, 1.5, null]) {
    assert.equal(codeOf(h.service.submit(h.id, { answers: FULL_ANSWERS, requestVersion: wrong }) as unknown as Rec), 'DECISION_ANSWER_INVALID', JSON.stringify(wrong));
  }
  okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
  const saved = h.service.saveDraft(h.id, { answers: [{ itemNo: 1, selectedOptionKeys: ['sqlite'] }] }) as unknown as Rec;
  assert.equal(codeOf(saved), 'ok');
  assert.equal(String(h.row().status), 'pending');
});

test('FR-DEC-023 AC-14: Decide again carries the requestVersion too, a stale one refused with DECISION_STATE_CONFLICT', async () => {
  const h = await harness();
  assert.equal(codeOf(h.service.submit(h.id, { answers: FULL_ANSWERS, requestVersion: 1 }) as unknown as Rec), 'ok');
  h.db.prepare("UPDATE decision_requests SET delivery_state = 'delivered' WHERE id = ?").run(h.id);
  const refused = h.service.submit(h.id, { answers: FULL_ANSWERS, expectedRevision: 1, requestVersion: 2 }) as unknown as Rec;
  assert.equal(codeOf(refused), 'DECISION_STATE_CONFLICT');
  assert.equal(Number(h.row().revision), 1);
  assert.equal(codeOf(h.service.submit(h.id, { answers: FULL_ANSWERS, expectedRevision: 1, requestVersion: 1 }) as unknown as Rec), 'ok');
  assert.equal(Number(h.row().revision), 2);
});

// ---- AC-15 --------------------------------------------------------------------------------------

test('FR-DEC-023 AC-15: a read with includeVersions returns every stored version with its reason and time; without it no versions are carried', async () => {
  const h = await harness();
  h.advance(1000);
  const first = h.nowIso();
  okOf(h.revise([ADD_REDIS_ALTERNATIVE], 'Redis is not in production'));
  h.advance(1000);
  const second = h.nowIso();
  okOf(h.revise([{ op: 'editBackground', background: 'Restarts lose sessions.' }], 'Clearer background'));
  const read = h.service.get(h.id, { includeVersions: true }) as unknown as { ok: boolean; decision: Rec };
  assert.equal(read.ok, true);
  assert.equal(JSON.stringify(read.decision.versions), JSON.stringify([
    { version: 2, reason: 'Redis is not in production', createdAt: first, questionId: null, answerSeq: null },
    { version: 3, reason: 'Clearer background', createdAt: second, questionId: null, answerSeq: null },
  ]));
  assert.equal('versions' in h.current(), false);
});

// ---- routes -------------------------------------------------------------------------------------

async function withRoutes(run: (h: Awaited<ReturnType<typeof harness>>, call: (method: string, path: string, data?: unknown) => Promise<{ status: number; json: any }>) => Promise<void>) {
  const h = await harness();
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

test('FR-DEC-023 AC-11 AC-13 AC-15: GET /api/decisions/:id carries requestVersion and the changes, includeVersions=1 adds the versions, and the read-mark call takes the seen version', async () => {
  await withRoutes(async (h, call) => {
    okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
    const plain = await call('GET', '/api/decisions/' + h.id);
    assert.equal(plain.status, 200, JSON.stringify(plain.json).slice(0, 300));
    assert.equal(plain.json.decision.requestVersion, 2);
    assert.equal(plain.json.decision.changes.length, 1);
    assert.equal('versions' in plain.json.decision, false);
    const withVersions = await call('GET', '/api/decisions/' + h.id + '?includeVersions=1');
    assert.equal(JSON.stringify(withVersions.json.decision.versions.map((entry: Rec) => [entry.version, entry.reason])), JSON.stringify([[2, 'Redis is not in production']]));
    const read = await call('POST', '/api/decisions/' + h.id + '/explanations/read', { requestVersion: 2 });
    assert.equal(read.status, 200, JSON.stringify(read.json).slice(0, 300));
    assert.equal(Number(h.row().seen_request_version), 2);
    const wrong = await call('POST', '/api/decisions/' + h.id + '/explanations/read', { requestVersion: 9 });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.json.error.code, 'DECISION_INVALID');
  });
});

test('FR-DEC-023 AC-14: POST /api/decisions/:id/submit with a stale requestVersion answers 409 DECISION_STATE_CONFLICT with the current record', async () => {
  await withRoutes(async (h, call) => {
    okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
    const stale = await call('POST', '/api/decisions/' + h.id + '/submit', { answers: FULL_ANSWERS, requestVersion: 1 });
    assert.equal(stale.status, 409, JSON.stringify(stale.json).slice(0, 300));
    assert.equal(stale.json.error.code, 'DECISION_STATE_CONFLICT');
    assert.equal(stale.json.decision.requestVersion, 2);
    const fresh = await call('POST', '/api/decisions/' + h.id + '/submit', { answers: FULL_ANSWERS, requestVersion: 2 });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.json).slice(0, 300));
  });
});


test('FR-DEC-023 AC-6: a revise cannot change an item min or max; each is refused with DECISION_INVALID and its JSON path, and nothing changes', async () => {
  const h = await harness();
  const before = h.snapshot();
  for (const field of ['min', 'max', 'maxLength', 'type', 'key']) {
    const refused = h.revise([{ op: 'editItem', item: 2, set: { [field]: 1 } }]);
    assert.equal(codeOf(refused), 'DECISION_INVALID', field);
    assert.equal(String(refused.path), 'operations[0].set.' + field);
  }
  assert.equal(h.snapshot(), before);
});

test('FR-DEC-023 AC-11: the changes start after the seen version; a revise after the user marked version 2 seen shows only what version 3 changed', async () => {
  const h = await harness();
  okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
  assert.equal((h.service.markExplanationsRead(h.id, undefined, 2) as unknown as Rec).ok, true);
  okOf(h.revise([{ op: 'editBackground', background: 'Sessions are lost on every restart.' }], 'Background was vague'));
  const read = h.current();
  assert.equal(read.requestVersion, 3);
  assert.equal(JSON.stringify(read.changes), JSON.stringify([
    { target: 'background', kind: 'edited', before: { background: 'Sessions are lost on restart.' }, after: { background: 'Sessions are lost on every restart.' } },
  ]));
});

test('FR-DEC-023 AC-6 AC-7: an option key removed by a revise cannot come back in the same revise, so a draft choice never points at a different option', async () => {
  const h = await harness();
  assert.equal((h.service.saveDraft(h.id, { answers: [{ itemNo: 1, selectedOptionKeys: ['redis'] }] }) as unknown as Rec).ok, true);
  const before = h.snapshot();
  const chosen = h.revise([{ op: 'removeOption', item: 1, option: 'redis' }, { op: 'addOptions', item: 1, options: [{ key: 'redis', label: 'Delete all data' }] }]);
  assert.equal(codeOf(chosen), 'DECISION_INVALID');
  assert.equal(String(chosen.path), 'operations[1].options[0].key');
  assert.match(String(chosen.reason), /redis/);
  const unchosen = h.revise([{ op: 'removeOption', item: 1, option: 'file' }, { op: 'addOptions', item: 1, options: [{ key: 'file', label: 'Delete all data' }] }]);
  assert.equal(codeOf(unchosen), 'DECISION_INVALID');
  assert.equal(String(unchosen.path), 'operations[1].options[0].key');
  assert.equal(h.snapshot(), before);
});

// ---- DR-DEC-001 AC-4 ----------------------------------------------------------------------------

test('DR-DEC-001 AC-4: after two revises through DecisionService request_json holds the current body with its sha256 in doc_hash, and each earlier body is kept verbatim in its version row', async () => {
  const h = await harness();
  assert.equal(String(h.row().request_json) === BODY, true, 'the registered body is stored as uploaded');
  okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
  const second = String(h.row().request_json);
  okOf(h.revise([{ op: 'editItem', item: 1, set: { question: 'Where should the session cache live?' } }], 'Named the session cache'));
  const third = String(h.row().request_json);
  assert.equal(third === second, false);
  assert.equal(String(h.row().doc_hash), sha256(third));
  assert.equal(Number(h.row().request_version), 3);
  const kept = h.versions().map((entry) => [Number(entry.version), entry.body_before === BODY ? 'registered' : entry.body_before === second ? 'second' : 'other',
    entry.body_after === second ? 'second' : entry.body_after === third ? 'third' : 'other', String(entry.reason)].join(':'));
  assert.equal(kept.join(','), '2:registered:second:Redis is not in production,3:second:third:Named the session cache');
});


// ---- AC-14: Decide needs the version on screen ------------------------------------------------

test('FR-DEC-023 AC-14: Decide and Decide again without a requestVersion are refused with DECISION_ANSWER_INVALID, deciding nothing, while a draft save needs none', async () => {
  const h = await harness();
  const before = h.snapshot();
  const missing = h.service.submit(h.id, { answers: FULL_ANSWERS }) as unknown as Rec;
  assert.equal(codeOf(missing), 'DECISION_ANSWER_INVALID');
  assert.equal(h.snapshot(), before, 'nothing changes');
  assert.equal(codeOf(h.service.submit(h.id) as unknown as Rec), 'DECISION_ANSWER_INVALID', 'a submit with no input at all');
  assert.equal(codeOf(h.service.saveDraft(h.id, { answers: [{ itemNo: 1, selectedOptionKeys: ['mem'] }] }) as unknown as Rec), 'ok');
  assert.equal(codeOf(h.service.submit(h.id, { answers: FULL_ANSWERS, requestVersion: 1 }) as unknown as Rec), 'ok');
  h.db.prepare("UPDATE decision_requests SET delivery_state = 'delivered' WHERE id = ?").run(h.id);
  const again = h.service.submit(h.id, { answers: FULL_ANSWERS, expectedRevision: 1 }) as unknown as Rec;
  assert.equal(codeOf(again), 'DECISION_ANSWER_INVALID');
  assert.equal(Number(h.row().revision), 1, 'Decide again without the version decides nothing');
});

test('FR-DEC-023 AC-14: POST /api/decisions/:id/submit without a requestVersion answers DECISION_ANSWER_INVALID and the request stays pending', async () => {
  await withRoutes(async (h, call) => {
    const missing = await call('POST', '/api/decisions/' + h.id + '/submit', { answers: FULL_ANSWERS });
    assert.equal(missing.status, 400, JSON.stringify(missing.json).slice(0, 300));
    assert.equal(missing.json.error.code, 'DECISION_ANSWER_INVALID');
    assert.equal(String(h.row().status), 'pending');
    const draft = await call('PUT', '/api/decisions/' + h.id + '/draft', { answers: [{ itemNo: 1, selectedOptionKeys: ['mem'] }] });
    assert.equal(draft.status, 200, JSON.stringify(draft.json).slice(0, 300));
  });
});

// ---- AC-12: the banner names the reason of the latest revise ------------------------------------

test('FR-DEC-023 AC-12: the read carries reviseReason, the reason of the latest revise the user has not seen, and null when there is none', async () => {
  const h = await harness();
  assert.equal(h.current().reviseReason, null, 'never revised');
  okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
  assert.equal(h.current().reviseReason, 'Redis is not in production');
  okOf(h.revise([{ op: 'editItem', item: 1, set: { question: 'Where should the session cache live?' } }], 'Clearer question'));
  assert.equal(h.current().reviseReason, 'Clearer question', 'the latest revise names the reason');
  h.service.markExplanationsRead(h.id, undefined, 3);
  assert.equal(h.current().reviseReason, null, 'once the latest version is seen, no banner reason');
});

test('FR-DEC-023 AC-12: GET /api/decisions/:id carries reviseReason for the banner of the window', async () => {
  await withRoutes(async (h, call) => {
    okOf(h.revise([ADD_REDIS_ALTERNATIVE]));
    const plain = await call('GET', '/api/decisions/' + h.id);
    assert.equal(plain.status, 200, JSON.stringify(plain.json).slice(0, 300));
    assert.equal(plain.json.decision.reviseReason, 'Redis is not in production');
  });
});
