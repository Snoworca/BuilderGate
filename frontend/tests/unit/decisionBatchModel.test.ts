// FR-DEC-019: the Send all model of the decision list, without React: what the button counts, the delivery mark of a
// row, the confirm screen's groups by actual target session, what Send asks the server for and the result summary.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_JUST_HELD_MS,
  decisionBatchCount,
  decisionBatchGroups,
  decisionBatchOthers,
  decisionBatchResultGroups,
  decisionBatchStartInput,
  decisionBatchSummary,
  decisionRowDeliveryMark,
  type DecisionBatchPlanItem,
  type DecisionBatchView,
} from '../../src/components/decision/decisionBatchModel.ts';
import type { DecisionListSource } from '../../src/components/decision/decisionListModel.ts';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const row = (fields: Partial<DecisionListSource> & { id: string }): DecisionListSource => ({ title: fields.id, status: 'decided', ...fields });
const rows: DecisionListSource[] = [
  row({ id: 'p1', status: 'pending' }),
  row({ id: 'h1', deliveryState: 'waiting', deliveryReason: 'SESSION_BUSY', batchAction: 'insert-now', batchExclusion: null }),
  row({ id: 'h2', deliveryState: 'waiting', deliveryReason: 'AWAITING_INPUT', batchAction: 'insert-now', batchExclusion: null }),
  row({ id: 'f1', deliveryState: 'failed', deliveryFailureCode: 'PASTE_NOT_ACCEPTED', deliveryReason: null, batchAction: 'retry', batchExclusion: null }),
  row({ id: 's1', deliveryState: 'waiting', deliveryReason: null, batchAction: null, batchExclusion: 'TYPING_SOON' }),
  row({ id: 'g1', deliveryState: 'failed', deliveryFailureCode: 'SESSION_GONE', deliveryReason: null, batchAction: null, batchExclusion: 'SESSION_GONE' }),
  row({ id: 'd1', deliveryState: 'delivered' }),
];

test('FR-DEC-019 AC-1 Send all counts the results batch delivery includes, and none of the rest', () => {
  assert.equal(decisionBatchCount(rows), 3);
  assert.equal(decisionBatchCount(rows.filter((entry) => entry.batchAction == null)), 0);
});

test('FR-DEC-019 AC-2 a waiting delivery row says held with its reason, failed with its failure, or typing soon', () => {
  const marks = Object.fromEntries(rows.map((entry) => [entry.id, decisionRowDeliveryMark(entry)]));
  assert.deepEqual(marks, {
    p1: null,
    h1: { kind: 'held', reason: 'SESSION_BUSY' },
    h2: { kind: 'held', reason: 'AWAITING_INPUT' },
    f1: { kind: 'failed', failure: 'PASTE_NOT_ACCEPTED' },
    s1: { kind: 'soon' },
    g1: { kind: 'failed', failure: 'SESSION_GONE' },
    d1: null,
  });
});

const item = (fields: Partial<DecisionBatchPlanItem> & { id: string }): DecisionBatchPlanItem => ({
  title: fields.id, targetSessionKey: 'key-a', decidedAt: ago(600_000), waitingSince: ago(300_000), state: 'waiting', reason: 'SESSION_BUSY', failure: null,
  action: 'insert-now', exclusion: null, firstLine: 'Decision: ' + fields.id, ...fields,
});
const plan: DecisionBatchPlanItem[] = [
  item({ id: 'h1', decidedAt: ago(500_000) }),
  item({ id: 'w1', targetSessionKey: 'key-w', decidedAt: ago(400_000) }),
  item({ id: 'f1', targetSessionKey: 'key-b', state: 'failed', reason: null, failure: 'PASTE_NOT_ACCEPTED', action: 'retry', decidedAt: ago(450_000) }),
  item({ id: 'h2', decidedAt: ago(300_000), waitingSince: ago(DECISION_JUST_HELD_MS - 20_000) }),
  item({ id: 's1', targetSessionKey: 'key-s', reason: null, action: null, exclusion: 'TYPING_SOON' }),
  item({ id: 'g1', targetSessionKey: 'key-g', state: 'failed', reason: null, failure: 'SESSION_GONE', action: null, exclusion: 'SESSION_GONE' }),
];

test('FR-DEC-019 AC-3 AC-4 the confirm screen groups included results by target session in decided order, marks a result held under a minute, and folds the excluded', () => {
  const view = decisionBatchGroups(plan, { nowMs: NOW, firstId: null });
  assert.deepEqual(view.groups.map((group) => [group.sessionKey, group.items.map((entry) => [entry.id, entry.order, entry.justHeld])]), [
    ['key-a', [['h1', 1, false], ['h2', 2, true]]],
    ['key-b', [['f1', 1, false]]],
    ['key-w', [['w1', 1, false]]],
  ]);
  assert.deepEqual(view.excluded.map((entry) => entry.id), ['s1', 'g1']);
  const fromBar = decisionBatchGroups(plan, { nowMs: NOW, firstId: 'w1' });
  assert.equal(fromBar.groups[0].sessionKey, 'key-w', 'the request the bar link came from goes first');
});

test('FR-DEC-019 AC-4 AC-5 Send asks for the checked results in decided order, with a mode only for a session that sends two or more', () => {
  const { groups } = decisionBatchGroups(plan, { nowMs: NOW, firstId: null });
  assert.deepEqual(decisionBatchStartInput(groups, new Set(), {}), { ids: ['h1', 'h2', 'f1', 'w1'], modes: { 'key-a': 'after-previous' } });
  assert.deepEqual(decisionBatchStartInput(groups, new Set(['h2']), { 'key-a': 'right-away' }), { ids: ['h1', 'f1', 'w1'], modes: {} });
  assert.deepEqual(decisionBatchStartInput(groups, new Set(), { 'key-a': 'right-away' }).modes, { 'key-a': 'right-away' });
});

const batch = (items: Array<[string, string, string, string | null]>, done = true): DecisionBatchView => ({
  id: 'batch-1', startedAt: ago(10_000), done, stopped: false, excluded: [],
  items: items.map(([id, sessionKey, status, note], index) => ({
    id, sessionKey, order: index + 1, action: 'insert-now', status: status as DecisionBatchView['items'][number]['status'], note: note as DecisionBatchView['items'][number]['note'],
    failure: status === 'failed' ? 'PASTE_NOT_ACCEPTED' : null, reason: null, deliveredAt: status === 'delivered' ? ago(1000) : null,
  })),
});

test('FR-DEC-019 AC-5 AC-6 the summary counts typed, failed, left waiting and handled elsewhere, and the sessions with a failure come first', () => {
  const view = batch([['h1', 'key-a', 'delivered', null], ['h2', 'key-a', 'left-waiting', 'STOPPED'], ['f1', 'key-b', 'failed', null], ['f2', 'key-b', 'left-waiting', 'AFTER_EARLIER'], ['w1', 'key-w', 'other-screen', null]]);
  assert.deepEqual(decisionBatchSummary(view), { delivered: 1, failed: 1, waiting: 2, otherScreen: 1, queued: 0, typing: 0 });
  assert.deepEqual(decisionBatchResultGroups(view).map((group) => [group.sessionKey, group.items.map((entry) => entry.id)]), [
    ['key-b', ['f1', 'f2']],
    ['key-a', ['h1', 'h2']],
    ['key-w', ['w1']],
  ]);
  const running = batch([['h1', 'key-a', 'typing', null], ['h2', 'key-a', 'queued', null]], false);
  assert.deepEqual(decisionBatchSummary(running), { delivered: 0, failed: 0, waiting: 0, otherScreen: 0, queued: 1, typing: 1 });
});

test('FR-DEC-019 AC-7 the delivery bar link counts the other included results only', () => {
  assert.equal(decisionBatchOthers(rows, 'h1'), 2);
  assert.equal(decisionBatchOthers(rows, 's1'), 3);
  assert.equal(decisionBatchOthers(rows.filter((entry) => entry.id !== 'h2' && entry.id !== 'f1'), 'h1'), 0);
});

test('FR-DEC-019 AC-9 a result a running batch has not typed yet is marked as being sent, and the plan answer carries the running batches', async () => {
  const { readDecisionBatchPlanAnswer } = await import('../../src/components/decision/decisionBatchModel.ts');
  assert.deepEqual(decisionRowDeliveryMark(row({ id: 'r1', deliveryState: 'waiting', deliveryReason: 'SESSION_BUSY', batchAction: null, batchExclusion: 'ALREADY_SENDING' })), { kind: 'sending' });
  const running: DecisionBatchView = { id: 'b1', startedAt: ago(1000), done: false, stopped: false, items: [], excluded: [] };
  assert.deepEqual(readDecisionBatchPlanAnswer(200, { plan: [], running: [running] }, ''), { ok: true, plan: [], running: [running] });
  assert.deepEqual(readDecisionBatchPlanAnswer(200, { plan: [] }, ''), { ok: true, plan: [], running: [] }, 'an older server answers no running batches');
});
