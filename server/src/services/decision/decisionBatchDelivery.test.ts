// IR-DEC-008: batch delivery of the waiting results of many decision requests. The batch runner is driven through a fake
// port, a hand-set clock and a sleep that only moves that clock (C-009: no network, file system or real clock); the
// service level runs on the in-memory database with hand-set terminal signals and a recording paster.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { decisionDeliveryActions, type DecisionHoldReason, type DecisionTerminalSignals } from './decisionDelivery.js';
import {
  DECISION_BATCH_GAP_MS,
  DECISION_BATCH_WAIT_LIMIT_MS,
  DecisionBatches,
  decisionBatchChoice,
  type DecisionBatchPort,
  type DecisionBatchView,
} from './decisionBatchDelivery.js';
import { DecisionService, type DecisionPaster, type DecisionRequester } from './DecisionService.js';

const START = Date.parse('2026-12-06T00:00:00.000Z');

interface FakeDelivery {
  session: string;
  decidedAt: string;
  state: 'waiting' | 'failed' | 'delivered' | 'recorded';
  reasons: DecisionHoldReason[];
  failure: string | null;
  deliveredAt: string | null;
}

type ActScript = (id: string, action: 'insert-now' | 'retry') => { ok: true } | { ok: false; code: string } | 'failed' | 'held';

/** A port over a map of deliveries; each act types the result unless the script says otherwise. */
function fakeRunner(deliveries: Record<string, Partial<FakeDelivery> & { session: string }>) {
  let now = START;
  let order = 0;
  const rows = new Map<string, FakeDelivery>(Object.entries(deliveries).map(([id, fields]) => [id, {
    decidedAt: new Date(START - 60_000 + (order += 1) * 1000).toISOString(),
    state: 'waiting', reasons: ['SESSION_BUSY'], failure: null, deliveredAt: null, ...fields,
  }]));
  const holds = new Map<string, DecisionHoldReason[]>();
  const log: Array<{ id: string; action: string; at: number; holds: DecisionHoldReason[] }> = [];
  const slept: number[] = [];
  const hooks: { onSleep: () => void; onAct: (id: string) => void; script: ActScript; gate: Promise<void> | null } = {
    onSleep: () => undefined, onAct: () => undefined, script: () => ({ ok: true }), gate: null,
  };
  const port: DecisionBatchPort = {
    delivery: (id) => {
      const row = rows.get(id);
      if (!row) return null;
      return {
        state: row.state, reasons: [...row.reasons], failure: row.failure, actions: decisionDeliveryActions(row.state, row.reasons),
        targetSessionKey: row.session, decidedAt: row.decidedAt, deliveredAt: row.deliveredAt,
      };
    },
    act: async (id, action) => {
      const row = rows.get(id);
      assert.ok(row, 'acts only on a known request');
      log.push({ id, action, at: now, holds: [...(holds.get(row.session) ?? [])] });
      if (hooks.gate) await hooks.gate;
      const answer = hooks.script(id, action);
      if (answer === 'failed') rows.set(id, { ...row, state: 'failed', failure: 'PASTE_NOT_ACCEPTED' });
      else if (answer === 'held') rows.set(id, { ...row, state: 'waiting', reasons: ['BRACKETED_PASTE_OFF'] });
      else if (answer.ok) rows.set(id, { ...row, state: 'delivered', reasons: [], deliveredAt: new Date(now).toISOString() });
      hooks.onAct(id);
      return answer === 'failed' || answer === 'held' ? { ok: true } : answer;
    },
    attempt: async (id) => {
      const row = rows.get(id);
      assert.ok(row);
      log.push({ id, action: 'attempt', at: now, holds: [...(holds.get(row.session) ?? [])] });
      rows.set(id, { ...row, state: 'delivered', reasons: [], deliveredAt: new Date(now).toISOString() });
    },
    sessionHolds: (sessionKey) => holds.get(sessionKey) ?? [],
  };
  let ids = 0;
  const batches = new DecisionBatches({
    port,
    clock: { now: () => new Date(now) },
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
      hooks.onSleep();
      await Promise.resolve();
    },
    newId: () => 'batch-' + (ids += 1),
  });
  return { batches, rows, holds, log, slept, hooks, now: () => now };
}

function started(outcome: ReturnType<DecisionBatches['start']>): DecisionBatchView {
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  return (outcome as { ok: true; batch: DecisionBatchView }).batch;
}

const statusOf = (view: DecisionBatchView | null) => Object.fromEntries((view?.items ?? []).map((item) => [item.id, item.note === null ? item.status : item.status + ':' + item.note]));

test('IR-DEC-008 AC-3 the batch choice: Insert now for a held result, Retry for a failed one, the rest excluded with its reason', () => {
  const choice = (state: 'waiting' | 'failed' | 'delivered', reasons: DecisionHoldReason[], failure: string | null = null) =>
    decisionBatchChoice({ state, reasons, failure, actions: decisionDeliveryActions(state, reasons) });
  assert.deepEqual(choice('waiting', ['SESSION_BUSY']), { action: 'insert-now' });
  assert.deepEqual(choice('waiting', ['AWAITING_INPUT', 'EXPLANATION_UNANSWERED']), { action: 'insert-now' });
  assert.deepEqual(choice('failed', [], 'PASTE_NOT_ACCEPTED'), { action: 'retry' });
  assert.deepEqual(choice('failed', [], 'INPUT_BUSY'), { action: 'retry' });
  assert.deepEqual(choice('failed', [], 'SESSION_GONE'), { exclusion: 'SESSION_GONE' });
  assert.deepEqual(choice('waiting', []), { exclusion: 'TYPING_SOON' });
  assert.deepEqual(choice('waiting', ['SESSION_BUSY', 'BRACKETED_PASTE_OFF']), { exclusion: 'BRACKETED_PASTE_OFF' });
  assert.deepEqual(choice('delivered', []), { exclusion: 'NOT_WAITING' });
});

test('IR-DEC-008 AC-3 a batch answers at once, lists every id it does not include as excluded and never acts on one, and refuses malformed ids or modes', { timeout: 10_000 }, async () => {
  const f = fakeRunner({
    held: { session: 'A' },
    soon: { session: 'A', reasons: [] },
    paste: { session: 'B', reasons: ['BRACKETED_PASTE_OFF'] },
    gone: { session: 'C', state: 'failed', reasons: [], failure: 'SESSION_GONE' },
  });
  const batch = started(f.batches.start({ ids: ['soon', 'held', 'paste', 'gone', 'unknown'] }));
  assert.equal(batch.id, 'batch-1');
  assert.deepEqual(batch.items.map((item) => [item.id, item.sessionKey, item.order, item.action]), [['held', 'A', 1, 'insert-now']]);
  assert.deepEqual(batch.excluded, [
    { id: 'soon', exclusion: 'TYPING_SOON' },
    { id: 'paste', exclusion: 'BRACKETED_PASTE_OFF' },
    { id: 'gone', exclusion: 'SESSION_GONE' },
    { id: 'unknown', exclusion: 'NOT_WAITING' },
  ]);
  await f.batches.settled();
  assert.deepEqual(f.log.map((entry) => entry.id), ['held'], 'an excluded result is never acted on');
  for (const ids of [undefined, 'held', [], [1], ['held', '']]) {
    const refused = f.batches.start({ ids });
    assert.equal(refused.ok, false, 'ids ' + JSON.stringify(ids) + ' is refused');
  }
  assert.equal(f.batches.start({ ids: ['held'], modes: { A: 'sideways' } }).ok, false, 'an unknown mode is refused');
  assert.equal(f.batches.start({ ids: ['held'], modes: 'right-away' }).ok, false, 'modes is a map of session keys');
});

test('IR-DEC-008 AC-4 sessions run at once, one session in decided order, each later result only after the gap and once the agent finished the one before', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, b1: { session: 'B' }, a2: { session: 'A' }, a3: { session: 'A', state: 'failed', reasons: [], failure: 'INPUT_BUSY' } });
  // The agent of A works on each result it is given for three polls.
  let busyPolls = 0;
  f.hooks.onAct = (id) => {
    if (id.startsWith('a')) {
      f.holds.set('A', ['SESSION_BUSY']);
      busyPolls = 3;
    }
  };
  f.hooks.onSleep = () => {
    if (busyPolls > 0 && (busyPolls -= 1) === 0) f.holds.set('A', []);
  };
  const batch = started(f.batches.start({ ids: ['a3', 'a2', 'b1', 'a1'] }));
  assert.deepEqual(batch.items.map((item) => [item.id, item.order, item.action]), [['a1', 1, 'insert-now'], ['a2', 2, 'insert-now'], ['a3', 3, 'retry'], ['b1', 1, 'insert-now']]);
  await f.batches.settled();
  assert.deepEqual(f.log.map((entry) => entry.id), ['a1', 'b1', 'a2', 'a3'], 'B does not wait for A; A goes in decided order');
  assert.equal(f.log[1].at, f.log[0].at, 'the first results of both sessions are acted on at once');
  for (const later of f.log.slice(2)) {
    assert.deepEqual(later.holds, [], later.id + ' is typed only once the agent of A is no longer busy');
    assert.ok(later.at - f.log[0].at >= DECISION_BATCH_GAP_MS, later.id + ' waits at least the gap');
  }
  assert.equal(f.log[3].action, 'retry', 'a failed result is retried');
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'delivered', a2: 'delivered', a3: 'delivered', b1: 'delivered' });
  assert.equal(f.batches.get('batch-1')?.done, true);
});

test('IR-DEC-008 AC-4 right-away types the next result of a session as soon as the one before it was typed', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' } });
  f.hooks.onAct = () => f.holds.set('A', ['SESSION_BUSY']);
  started(f.batches.start({ ids: ['a1', 'a2'], modes: { A: 'right-away' } }));
  await f.batches.settled();
  assert.deepEqual(f.log.map((entry) => entry.id), ['a1', 'a2']);
  assert.deepEqual(f.slept, [], 'no wait between them');
});

test('IR-DEC-008 AC-4 a session still busy at the wait limit leaves that result and the rest of its session waiting with WAIT_LIMIT', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' }, a3: { session: 'A' }, b1: { session: 'B' } });
  f.hooks.onAct = (id) => { if (id === 'a1') f.holds.set('A', ['AWAITING_INPUT']); };
  started(f.batches.start({ ids: ['a1', 'a2', 'a3', 'b1'] }));
  await f.batches.settled();
  assert.deepEqual(f.log.map((entry) => entry.id), ['a1', 'b1'], 'a2 and a3 are never typed');
  assert.ok(f.now() - START >= DECISION_BATCH_WAIT_LIMIT_MS, 'it waited up to the limit');
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'delivered', a2: 'left-waiting:WAIT_LIMIT', a3: 'left-waiting:WAIT_LIMIT', b1: 'delivered' });
  assert.equal(f.rows.get('a2')?.state, 'waiting', 'the result itself stays waiting');
});

test('IR-DEC-008 AC-5 a failure or a hold stops the rest of its session only, and a state conflict counts as handled on another screen', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' }, b1: { session: 'B' }, b2: { session: 'B' }, c1: { session: 'C' }, c2: { session: 'C' } });
  f.hooks.script = (id) => (id === 'a1' ? 'failed' : id === 'b1' ? 'held' : id === 'c1' ? { ok: false, code: 'DECISION_STATE_CONFLICT' } : { ok: true });
  started(f.batches.start({ ids: ['a1', 'a2', 'b1', 'b2', 'c1', 'c2'] }));
  await f.batches.settled();
  assert.deepEqual(f.log.map((entry) => entry.id).sort(), ['a1', 'b1', 'c1', 'c2']);
  const view = f.batches.get('batch-1');
  assert.deepEqual(statusOf(view), {
    a1: 'failed', a2: 'left-waiting:AFTER_EARLIER', b1: 'left-waiting:HELD', b2: 'left-waiting:AFTER_EARLIER', c1: 'other-screen', c2: 'delivered',
  });
  assert.equal(view?.items.find((item) => item.id === 'a1')?.failure, 'PASTE_NOT_ACCEPTED');
  assert.equal(view?.items.find((item) => item.id === 'b1')?.reason, 'BRACKETED_PASTE_OFF');
});

test('IR-DEC-008 AC-6 AC-7 the progress shows the result being typed, and stop types nothing more, leaving the rest waiting with STOPPED', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' }, a3: { session: 'A' } });
  let release = () => undefined as void;
  f.hooks.gate = new Promise<void>((resolve) => { release = resolve; });
  started(f.batches.start({ ids: ['a1', 'a2', 'a3'] }));
  await Promise.resolve();
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'typing', a2: 'queued', a3: 'queued' });
  assert.equal(f.batches.get('batch-1')?.done, false);
  const stopped = f.batches.stop('batch-1');
  assert.equal(stopped?.stopped, true);
  release();
  await f.batches.settled();
  assert.deepEqual(f.log.map((entry) => entry.id), ['a1'], 'the result already being typed finishes; nothing after it is typed');
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'delivered', a2: 'left-waiting:STOPPED', a3: 'left-waiting:STOPPED' });
  assert.equal(f.batches.get('batch-1')?.done, true);
  assert.equal(f.batches.get('nope'), null);
  assert.equal(f.batches.stop('nope'), null);
});

// The service level: the real delivery, the in-memory database and hand-set terminal signals.

const READY: DecisionTerminalSignals = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: false };
const body = (title: string) => JSON.stringify({ title, lang: 'en', items: [{ title: 'Token store', type: 'single', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local' }] }] });
const requester = (sessionKey: string): DecisionRequester => ({ sessionKey, alias: 'Agent ' + sessionKey, tabId: 'tab-' + sessionKey, agentKind: 'claude', workspaceId: 'ws', workspaceName: 'One', cwd: '/work' });

async function serviceHarness(options: { terminal?: boolean; db?: SqliteDatabase } = {}) {
  const db = options.db ?? await (async () => {
    const opened = await openDecisionDatabase(':memory:');
    assert.equal(opened.ok, true, JSON.stringify(opened));
    return (opened as { ok: true; db: SqliteDatabase }).db;
  })();
  let now = START;
  const signals = new Map<string, DecisionTerminalSignals>([['key-a', { ...READY }], ['key-b', { ...READY }]]);
  const pasted: Array<{ sessionKey: string; at: number; busy: boolean }> = [];
  const pasteAnswers: Array<{ ok: true } | { ok: false; reason: string }> = [];
  const onSleep: Array<() => void> = [];
  const paster: DecisionPaster = {
    paste: async (sessionKey) => {
      pasted.push({ sessionKey, at: now, busy: signals.get(sessionKey)?.busy === true });
      return pasteAnswers.shift() ?? { ok: true };
    },
  };
  const service = new DecisionService({
    db,
    clock: { now: () => new Date(now) },
    paster,
    notifier: { changed: () => undefined },
    sessions: { isOpen: (key) => signals.get(key)?.open === true },
    ...(options.terminal === false ? {} : { terminal: { read: (key: string) => signals.get(key) ?? { ...READY, open: false } } }),
    sleep: async (ms: number) => {
      now += ms;
      for (const hook of onSleep) hook();
      await Promise.resolve();
    },
  });
  const set = (key: string, change: Partial<DecisionTerminalSignals>) => { signals.set(key, { ...(signals.get(key) ?? READY), ...change }); };
  let n = 0;
  const decide = async (from: string, title = 'Request ' + (n += 1)) => {
    const registered = service.register({ body: body(title), requester: requester(from) });
    assert.equal(registered.ok, true, JSON.stringify(registered));
    const id = (registered as { ok: true; decision: { id: string } }).decision.id;
    now += 1000;
    assert.equal(service.submit(id, { answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
    await service.deliveriesSettled();
    return id;
  };
  const rows = () => {
    const listed = service.list('all');
    assert.equal(listed.ok, true);
    return (listed as unknown as { ok: true; decisions: Array<Record<string, unknown>> }).decisions;
  };
  return { db, service, signals, set, pasted, pasteAnswers, onSleep, decide, rows, advance: (ms: number) => { now += ms; } };
}

test('IR-DEC-008 AC-1 a list row of a waiting or failed delivery carries its hold reason and batch action or exclusion, with no result text', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.set('key-a', { busy: true });
  const busy = await h.decide('key-a');
  h.set('key-b', { bracketedPaste: false });
  const pasteOff = await h.decide('key-b');
  h.set('key-b', { bracketedPaste: true });
  h.pasteAnswers.push({ ok: false, reason: 'INPUT_REJECTED_ENTER_POLICY' });
  const failed = await h.decide('key-b');
  const pending = h.service.register({ body: body('Still open'), requester: requester('key-a') });
  assert.equal(pending.ok, true);
  const byId = new Map(h.rows().map((row) => [row.id, row]));
  const pick = (id: string) => {
    const row = byId.get(id) ?? {};
    return { deliveryReason: row.deliveryReason, batchAction: row.batchAction, batchExclusion: row.batchExclusion };
  };
  assert.deepEqual(pick(busy), { deliveryReason: 'SESSION_BUSY', batchAction: 'insert-now', batchExclusion: null });
  assert.deepEqual(pick(pasteOff), { deliveryReason: 'BRACKETED_PASTE_OFF', batchAction: null, batchExclusion: 'BRACKETED_PASTE_OFF' });
  assert.deepEqual(pick(failed), { deliveryReason: null, batchAction: 'retry', batchExclusion: null });
  assert.deepEqual(pick((pending as { ok: true; decision: { id: string } }).decision.id), { deliveryReason: null, batchAction: null, batchExclusion: null });
  for (const row of byId.values()) assert.equal('text' in row || 'deliveredText' in row, false, 'no result text in a list row');

  // A delivery left waiting with no attempt yet (a server with no terminal) is typing soon.
  const quiet = await serviceHarness({ terminal: false, db: h.db });
  const soon = quiet.rows().find((row) => row.id === busy);
  assert.deepEqual({ reason: soon?.deliveryReason, action: soon?.batchAction, exclusion: soon?.batchExclusion }, { reason: null, action: null, exclusion: 'TYPING_SOON' });
});

test('IR-DEC-008 AC-2 the plan lists every waiting or failed delivery with its target, action or exclusion and the first line of the text it would type', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.set('key-a', { busy: true });
  const first = await h.decide('key-a', 'Login persistence');
  const second = await h.decide('key-a', 'Error shape');
  h.set('key-b', { busy: false });
  await h.decide('key-b', 'Typed at once');
  const plan = h.service.deliveryBatchPlan();
  assert.deepEqual(plan.map((item) => [item.id, item.title, item.targetSessionKey, item.action, item.exclusion, item.reason]), [
    [first, 'Login persistence', 'key-a', 'insert-now', null, 'SESSION_BUSY'],
    [second, 'Error shape', 'key-a', 'insert-now', null, 'SESSION_BUSY'],
  ], 'the delivered request is not in the plan; decided order');
  const text = h.service.resultText(first);
  assert.equal(text.ok, true);
  const firstLine = (text as { ok: true; text: string }).text.split('\n').find((line) => line.trim() !== '');
  assert.equal(plan[0].firstLine, firstLine?.trim());
  assert.ok(typeof plan[0].decidedAt === 'string' && typeof plan[0].waitingSince === 'string');
});

test('IR-DEC-008 AC-4 through the service: the second result of a busy session is typed only after the agent finished the first, the other session at once', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.set('key-a', { busy: true });
  h.set('key-b', { busy: true });
  const a1 = await h.decide('key-a');
  const a2 = await h.decide('key-a');
  const b1 = await h.decide('key-b');
  assert.equal(h.pasted.length, 0, 'all three are held');
  // The agent of key-a finishes its work after a few polls.
  let polls = 0;
  h.onSleep.push(() => { if ((polls += 1) === 5) h.set('key-a', { busy: false }); });
  const started = h.service.startDeliveryBatch({ ids: [a2, b1, a1] });
  assert.equal(started.ok, true, JSON.stringify(started));
  const batchId = (started as { ok: true; batch: DecisionBatchView }).batch.id;
  await h.service.deliveriesSettled();
  assert.deepEqual(h.pasted.map((paste) => paste.sessionKey), ['key-a', 'key-b', 'key-a']);
  assert.equal(h.pasted[0].busy, true, 'the first result is typed at once, past the busy hold, as Insert now does');
  assert.equal(h.pasted[2].busy, false, 'the second result of key-a waits until the agent is no longer busy');
  const view = h.service.deliveryBatch(batchId);
  assert.equal(view.ok, true);
  assert.deepEqual(statusOf((view as { ok: true; batch: DecisionBatchView }).batch), { [a1]: 'delivered', [a2]: 'delivered', [b1]: 'delivered' });
  assert.deepEqual(h.service.deliveryBatch('nope'), { ok: false, code: 'DECISION_BATCH_NOT_FOUND', id: 'nope' });
  assert.equal(h.service.stopDeliveryBatch('nope').ok, false);
});
