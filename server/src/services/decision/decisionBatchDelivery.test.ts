// IR-DEC-008: batch delivery of the waiting results of many decision requests. The batch runner is driven through a fake
// port, a hand-set clock and a sleep that only moves that clock (C-009: no network, file system or real clock); the
// service level runs on the in-memory database with hand-set terminal signals and a recording paster.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { decisionDeliveryActions, type DecisionHoldReason, type DecisionTerminalSignals } from './decisionDelivery.js';
import {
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
  enter: boolean;
}

type ActScript = (id: string, action: 'retry') => { ok: true } | { ok: false; code: string } | 'failed' | 'held';

/** A port over a map of deliveries; each act types the result unless the script says otherwise. */
function fakeRunner(deliveries: Record<string, Partial<FakeDelivery> & { session: string }>) {
  let now = START;
  let order = 0;
  const rows = new Map<string, FakeDelivery>(Object.entries(deliveries).map(([id, fields]) => [id, {
    decidedAt: new Date(START - 60_000 + (order += 1) * 1000).toISOString(),
    state: 'failed', reasons: [], failure: 'INPUT_BUSY', deliveredAt: null, enter: true, ...fields,
  }]));
  const holds = new Map<string, DecisionHoldReason[]>();
  const log: Array<{ id: string; action: string; at: number; holds: DecisionHoldReason[] }> = [];
  const slept: number[] = [];
  const hooks: { onSleep: () => void; onAct: (id: string) => void; script: ActScript; gate: Promise<void> | null; throwOn: (call: 'delivery' | 'sessionHolds', key: string) => boolean } = {
    onSleep: () => undefined, onAct: () => undefined, script: () => ({ ok: true }), gate: null, throwOn: () => false,
  };
  const port: DecisionBatchPort = {
    delivery: (id) => {
      if (hooks.throwOn('delivery', id)) throw new Error('the store could not be read');
      const row = rows.get(id);
      if (!row) return null;
      return {
        state: row.state, reasons: [...row.reasons], failure: row.failure, actions: decisionDeliveryActions(row.state, row.reasons),
        targetSessionKey: row.session, decidedAt: row.decidedAt, deliveredAt: row.deliveredAt, enter: row.enter,
      };
    },
    act: async (id, action) => {
      const row = rows.get(id);
      assert.ok(row, 'acts only on a known request');
      log.push({ id, action, at: now, holds: [...(holds.get(row.session) ?? [])] });
      if (hooks.gate) await hooks.gate;
      const answer = hooks.script(id, action);
      if (answer === 'failed') rows.set(id, { ...row, state: 'failed', failure: 'PASTE_NOT_ACCEPTED' });
      else if (answer === 'held') rows.set(id, { ...row, state: 'waiting', reasons: ['AWAITING_INPUT'], failure: null });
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
    sessionHolds: (sessionKey) => {
      if (hooks.throwOn('sessionHolds', sessionKey)) throw new Error('the terminal could not be read');
      return holds.get(sessionKey) ?? [];
    },
  };
  let ids = 0;
  const notified: string[] = [];
  const batches = new DecisionBatches({
    port,
    notifier: { changed: (id) => { notified.push(id); } },
    clock: { now: () => new Date(now) },
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
      hooks.onSleep();
      await Promise.resolve();
    },
    newId: () => 'batch-' + (ids += 1),
  });
  return { batches, rows, holds, log, slept, hooks, notified, now: () => now };
}

function started(outcome: ReturnType<DecisionBatches['start']>): DecisionBatchView {
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  return (outcome as { ok: true; batch: DecisionBatchView }).batch;
}

const statusOf = (view: DecisionBatchView | null) => Object.fromEntries((view?.items ?? []).map((item) => [item.id, item.note === null ? item.status : item.status + ':' + item.note]));

test('IR-DEC-008 AC-3 the batch choice: Retry for a failed result, a waiting one goes in by itself, the rest excluded with its reason', () => {
  const choice = (state: 'waiting' | 'failed' | 'delivered', reasons: DecisionHoldReason[], failure: string | null = null) =>
    decisionBatchChoice({ state, reasons, failure, actions: decisionDeliveryActions(state, reasons) });
  assert.deepEqual(choice('waiting', ['AWAITING_INPUT']), { exclusion: 'AWAITING_INPUT' });
  assert.deepEqual(choice('waiting', ['SUBAGENT_VIEW']), { exclusion: 'SUBAGENT_VIEW' });
  assert.deepEqual(choice('waiting', ['REPLAY_PENDING']), { exclusion: 'TYPING_SOON' });
  assert.deepEqual(choice('failed', [], 'PASTE_NOT_ACCEPTED'), { action: 'retry' });
  assert.deepEqual(choice('failed', [], 'INPUT_BUSY'), { action: 'retry' });
  assert.deepEqual(choice('failed', [], 'SESSION_GONE'), { exclusion: 'SESSION_GONE' });
  assert.deepEqual(choice('waiting', []), { exclusion: 'TYPING_SOON' });
  assert.deepEqual(choice('waiting', ['AWAITING_INPUT', 'BRACKETED_PASTE_OFF']), { exclusion: 'BRACKETED_PASTE_OFF' });
  assert.deepEqual(choice('delivered', []), { exclusion: 'NOT_WAITING' });
});

test('IR-DEC-008 AC-3 a batch answers at once, lists every id it does not include as excluded and never acts on one, refuses malformed ids and ignores the modes of an old page', { timeout: 10_000 }, async () => {
  const f = fakeRunner({
    held: { session: 'A' },
    soon: { session: 'A', state: 'waiting' },
    paste: { session: 'B', state: 'waiting', reasons: ['BRACKETED_PASTE_OFF'] },
    gone: { session: 'C', state: 'failed', reasons: [], failure: 'SESSION_GONE' },
  });
  const batch = started(f.batches.start({ ids: ['soon', 'held', 'paste', 'gone', 'unknown'] }));
  assert.equal(batch.id, 'batch-1');
  assert.deepEqual(batch.items.map((item) => [item.id, item.sessionKey, item.order, item.action]), [['held', 'A', 1, 'retry']]);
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
  const old: { ids: string[]; modes: unknown } = { ids: ['held'], modes: 'right-away' };
  assert.equal(f.batches.start(old).ok, true, 'a page opened before the update still works');
});

test('IR-DEC-008 AC-4 sessions run at once, and the results of one session go in one after another in decided order without waiting for its agent', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, b1: { session: 'B' }, a2: { session: 'A' }, a3: { session: 'A' } });
  f.hooks.onAct = () => f.holds.set('A', ['SESSION_BUSY']);
  const batch = started(f.batches.start({ ids: ['a3', 'a2', 'b1', 'a1'] }));
  assert.deepEqual(batch.items.map((item) => [item.id, item.order, item.action]), [['a1', 1, 'retry'], ['a2', 2, 'retry'], ['a3', 3, 'retry'], ['b1', 1, 'retry']]);
  await f.batches.settled();
  assert.deepEqual(f.log.map((entry) => entry.id).filter((id) => id !== 'b1'), ['a1', 'a2', 'a3']);
  assert.ok(f.log.findIndex((entry) => entry.id === 'b1') < 2, 'B does not wait for A');
  assert.deepEqual(f.slept, [], 'no wait between them');
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'delivered', a2: 'delivered', a3: 'delivered', b1: 'delivered' });
  assert.equal(f.batches.get('batch-1')?.done, true);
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
  assert.equal(view?.items.find((item) => item.id === 'b1')?.reason, 'AWAITING_INPUT');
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
  const pasteAnswers: Array<Awaited<ReturnType<DecisionPaster['paste']>>> = [];
  const onPaste: Array<() => void> = [];
  const changed: string[] = [];
  const paster: DecisionPaster = {
    paste: async (sessionKey) => {
      for (const hook of onPaste) hook();
      pasted.push({ sessionKey, at: now, busy: signals.get(sessionKey)?.busy === true });
      return pasteAnswers.shift() ?? { ok: true };
    },
  };
  const service = new DecisionService({
    db,
    clock: { now: () => new Date(now) },
    paster,
    notifier: { changed: (id: string) => { changed.push(id); } },
    sessions: { isOpen: (key) => signals.get(key)?.open === true },
    ...(options.terminal === false ? {} : { terminal: { read: (key: string) => signals.get(key) ?? { ...READY, open: false } } }),
    sleep: async (ms: number) => {
      now += ms;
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
    assert.equal(service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
    await service.deliveriesSettled();
    return id;
  };
  const rows = () => {
    const listed = service.list('all');
    assert.equal(listed.ok, true);
    return (listed as unknown as { ok: true; decisions: Array<Record<string, unknown>> }).decisions;
  };
  return { db, service, signals, set, pasted, pasteAnswers, onPaste, changed, decide, rows, advance: (ms: number) => { now += ms; } };
}

test('IR-DEC-008 AC-1 a list row of a waiting or failed delivery carries its hold reason and batch action or exclusion, with no result text', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.set('key-a', { awaitingInput: true });
  const held = await h.decide('key-a');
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
  assert.deepEqual(pick(held), { deliveryReason: 'AWAITING_INPUT', batchAction: null, batchExclusion: 'AWAITING_INPUT' });
  assert.deepEqual(pick(pasteOff), { deliveryReason: 'BRACKETED_PASTE_OFF', batchAction: null, batchExclusion: 'BRACKETED_PASTE_OFF' });
  assert.deepEqual(pick(failed), { deliveryReason: null, batchAction: 'retry', batchExclusion: null });
  assert.deepEqual(pick((pending as { ok: true; decision: { id: string } }).decision.id), { deliveryReason: null, batchAction: null, batchExclusion: null });
  for (const row of byId.values()) assert.equal('text' in row || 'deliveredText' in row, false, 'no result text in a list row');

  // A delivery left waiting with no attempt yet (a server with no terminal) is typing soon.
  const quiet = await serviceHarness({ terminal: false, db: h.db });
  const soon = quiet.rows().find((row) => row.id === held);
  assert.deepEqual({ reason: soon?.deliveryReason, action: soon?.batchAction, exclusion: soon?.batchExclusion }, { reason: null, action: null, exclusion: 'TYPING_SOON' });
});

test('IR-DEC-008 AC-2 the plan lists every waiting or failed delivery with its target, action or exclusion and the first line of the text it would type', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.pasteAnswers.push({ ok: false, reason: 'INPUT_REJECTED_ENTER_POLICY' });
  const first = await h.decide('key-a', 'Login persistence');
  h.set('key-a', { awaitingInput: true });
  const second = await h.decide('key-a', 'Error shape');
  await h.decide('key-b', 'Typed at once');
  const plan = h.service.deliveryBatchPlan();
  assert.deepEqual(plan.map((item) => [item.id, item.title, item.targetSessionKey, item.action, item.exclusion, item.reason]), [
    [first, 'Login persistence', 'key-a', 'retry', null, null],
    [second, 'Error shape', 'key-a', null, 'AWAITING_INPUT', 'AWAITING_INPUT'],
  ], 'the delivered request is not in the plan; decided order');
  const text = h.service.resultText(first);
  assert.equal(text.ok, true);
  const firstLine = (text as { ok: true; text: string }).text.split('\n').find((line) => line.trim() !== '');
  assert.equal(plan[0].firstLine, firstLine?.trim());
  assert.ok(typeof plan[1].decidedAt === 'string' && typeof plan[1].waitingSince === 'string');
});

test('IR-DEC-008 AC-4 through the service: the failed results of a working session go in one after another in decided order, the other session at once', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.set('key-a', { busy: true });
  h.pasteAnswers.push(...Array.from({ length: 3 }, () => ({ ok: false as const, reason: 'INPUT_REJECTED_ENTER_POLICY' })));
  const a1 = await h.decide('key-a');
  const a2 = await h.decide('key-a');
  const b1 = await h.decide('key-b');
  h.pasted.length = 0;
  const begun = h.service.startDeliveryBatch({ ids: [a2, b1, a1] });
  assert.equal(begun.ok, true, JSON.stringify(begun));
  const batchId = (begun as { ok: true; batch: DecisionBatchView }).batch.id;
  await h.service.deliveriesSettled();
  assert.deepEqual(h.pasted.map((paste) => paste.sessionKey).sort(), ['key-a', 'key-a', 'key-b']);
  assert.ok(h.pasted.every((paste) => paste.sessionKey === 'key-b' || paste.busy), 'the agent of key-a was working all the time');
  const view = h.service.deliveryBatch(batchId);
  assert.equal(view.ok, true);
  assert.deepEqual(statusOf((view as { ok: true; batch: DecisionBatchView }).batch), { [a1]: 'delivered', [a2]: 'delivered', [b1]: 'delivered' });
  assert.deepEqual(h.service.deliveryBatch('nope'), { ok: false, code: 'DECISION_BATCH_NOT_FOUND', id: 'nope' });
  assert.equal(h.service.stopDeliveryBatch('nope').ok, false);
});

test('IR-DEC-008 AC-3 a held result whose agent is not in the foreground is excluded with AGENT_NOT_FOREGROUND', () => {
  const choice = (reasons: DecisionHoldReason[]) => decisionBatchChoice({ state: 'waiting', reasons, failure: null, actions: decisionDeliveryActions('waiting', reasons) });
  assert.deepEqual(choice(['AGENT_NOT_FOREGROUND']), { exclusion: 'AGENT_NOT_FOREGROUND' });
  assert.deepEqual(choice(['AGENT_NOT_FOREGROUND', 'AWAITING_INPUT']), { exclusion: 'AGENT_NOT_FOREGROUND' });
  assert.deepEqual(choice(['AGENT_NOT_FOREGROUND', 'BRACKETED_PASTE_OFF']), { exclusion: 'BRACKETED_PASTE_OFF' }, 'bracketed paste off still wins: the text must be copied');
});

test('IR-DEC-008 AC-3 a result a running batch has not typed yet is excluded from a second batch with ALREADY_SENDING, and the running batches are listed', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' }, b1: { session: 'B' } });
  let release = () => undefined as void;
  f.hooks.gate = new Promise<void>((resolve) => { release = resolve; });
  const first = started(f.batches.start({ ids: ['a1', 'a2'] }));
  await Promise.resolve();
  assert.equal(f.batches.owns('a1'), true, 'the result being typed belongs to the batch');
  assert.equal(f.batches.owns('a2'), true, 'the result waiting its turn belongs to the batch');
  assert.equal(f.batches.owns('b1'), false);
  assert.deepEqual(f.batches.running().map((view) => view.id), [first.id]);
  const second = started(f.batches.start({ ids: ['a1', 'a2', 'b1'] }));
  assert.deepEqual(second.items.map((item) => item.id), ['b1']);
  assert.deepEqual(second.excluded, [{ id: 'a1', exclusion: 'ALREADY_SENDING' }, { id: 'a2', exclusion: 'ALREADY_SENDING' }]);
  release();
  await f.batches.settled();
  assert.deepEqual(f.log.map((entry) => entry.id).sort(), ['a1', 'a2', 'b1'], 'each result is acted on once');
  assert.deepEqual(f.batches.running(), [], 'nothing runs once both ended');
  assert.equal(f.batches.owns('a2'), false, 'an ended batch owns nothing');
});

test('IR-DEC-008 AC-8 a result the batch left waiting or stopped belongs to it no more', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' } });
  let release = () => undefined as void;
  f.hooks.gate = new Promise<void>((resolve) => { release = resolve; });
  started(f.batches.start({ ids: ['a1', 'a2'] }));
  await Promise.resolve();
  f.batches.stop('batch-1');
  release();
  await f.batches.settled();
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'delivered', a2: 'left-waiting:STOPPED' });
  assert.equal(f.batches.owns('a2'), false, 'a stopped result is back in the normal wait');
});

test('IR-DEC-008 AC-4 FR-TGS-002 AC-3 the batch waits while it is being looked what is in front, and only then decides', { timeout: 10_000 }, async () => {
  for (const [then, statuses] of [
    [[], { a1: 'delivered', a2: 'delivered' }],
    [['AGENT_NOT_FOREGROUND'], { a1: 'left-waiting:HELD', a2: 'left-waiting:AFTER_EARLIER' }],
  ] as const) {
    const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' } });
    f.hooks.script = () => (f.holds.get('A')?.length ? 'held' : { ok: true });
    f.holds.set('A', ['AGENT_LOOKED_FOR']);
    f.hooks.onSleep = () => { if (f.slept.length === 8) f.holds.set('A', [...then]); };
    started(f.batches.start({ ids: ['a1', 'a2'] }));
    await f.batches.settled();
    assert.deepEqual(statusOf(f.batches.get('batch-1')), statuses);
    assert.ok(f.log.every((entry) => !entry.holds.includes('AGENT_LOOKED_FOR')), 'nothing is tried while it is not known');
  }
  const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' } });
  f.holds.set('A', ['AGENT_LOOKED_FOR']);
  started(f.batches.start({ ids: ['a1', 'a2'] }));
  await f.batches.settled();
  assert.deepEqual([f.log, f.slept.length], [[], 60], 'not for ever');
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'left-waiting:HELD', a2: 'left-waiting:AFTER_EARLIER' });
  assert.equal(f.batches.get('batch-1')?.items[0].reason, 'AGENT_LOOKED_FOR');
});

test('IR-DEC-008 AC-4 after a result typed without Enter the rest of its session waits with NO_ENTER', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A', enter: false }, a2: { session: 'A' }, a3: { session: 'A' } });
  started(f.batches.start({ ids: ['a1', 'a2', 'a3'] }));
  await f.batches.settled();
  assert.deepEqual(f.log.map((entry) => entry.id), ['a1'], 'nothing is typed onto the same input line');
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'delivered', a2: 'left-waiting:NO_ENTER', a3: 'left-waiting:NO_ENTER' });
});

test('IR-DEC-008 AC-4 FR-DEC-006 AC-15 through the service: a result whose Enter was left stops the rest of its session', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.pasteAnswers.push({ ok: false, reason: 'X' }, { ok: false, reason: 'X' }, { ok: true, enterNotPressed: true });
  const a1 = await h.decide('key-a');
  const a2 = await h.decide('key-a');
  const begun = h.service.startDeliveryBatch({ ids: [a1, a2] }) as { ok: true; batch: DecisionBatchView };
  await h.service.deliveriesSettled();
  const view = h.service.deliveryBatch(begun.batch.id) as { ok: true; batch: DecisionBatchView };
  assert.deepEqual(statusOf(view.batch), { [a1]: 'delivered', [a2]: 'left-waiting:NO_ENTER' });
});

test('IR-DEC-008 AC-9 a port that throws fails the result at hand, leaves the rest of its session waiting and still ends the batch', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' }, a3: { session: 'A' }, b1: { session: 'B' } });
  // The store fails once the batch runs, not while it is started (AC-9 is about a running batch).
  started(f.batches.start({ ids: ['a1', 'a2', 'a3', 'b1'] }));
  f.hooks.throwOn = (call, key) => call === 'delivery' && key === 'a2';
  await f.batches.settled();
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'delivered', a2: 'left-waiting:READ_FAILED', a3: 'left-waiting:AFTER_EARLIER', b1: 'delivered' },
    'a2 was never acted on, so it is left waiting, not failed');
  assert.equal(f.batches.get('batch-1')?.done, true, 'the batch ends');

  const g = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' }, a3: { session: 'A' } });
  started(g.batches.start({ ids: ['a1', 'a2', 'a3'] }));
  g.hooks.throwOn = (call) => call === 'sessionHolds';
  await g.batches.settled();
  assert.deepEqual(statusOf(g.batches.get('batch-1')), { a1: 'delivered', a2: 'left-waiting:READ_FAILED', a3: 'left-waiting:AFTER_EARLIER' }, 'a throw before the action leaves the results waiting');
  assert.equal(g.batches.get('batch-1')?.done, true);

  // The store fails only after a2 was acted on: its outcome is unknown, so it is failed and offers Retry.
  const k = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' }, a3: { session: 'A' } });
  started(k.batches.start({ ids: ['a1', 'a2', 'a3'] }));
  k.hooks.throwOn = (call, key) => call === 'delivery' && key === 'a2' && k.log.some((entry) => entry.id === 'a2');
  await k.batches.settled();
  assert.deepEqual(statusOf(k.batches.get('batch-1')), { a1: 'delivered', a2: 'failed', a3: 'left-waiting:AFTER_EARLIER' });
  assert.equal(k.batches.get('batch-1')?.items.find((item) => item.id === 'a2')?.failure, 'PASTE_NOT_ACCEPTED');
});

test('IR-DEC-008 AC-10 a batch announces its results when it starts and when each stops belonging to it', { timeout: 10_000 }, async () => {
  const f = fakeRunner({ a1: { session: 'A' }, a2: { session: 'A' }, a3: { session: 'A' }, b1: { session: 'B', state: 'waiting' } });
  let release = () => undefined as void;
  f.hooks.gate = new Promise<void>((resolve) => { release = resolve; });
  started(f.batches.start({ ids: ['a1', 'a2', 'a3', 'b1'] }));
  assert.deepEqual([...new Set(f.notified)].sort(), ['a1', 'a2', 'a3'], 'every result the batch takes is announced at once; the excluded b1 is not');
  f.notified.length = 0;
  f.batches.stop('batch-1');
  release();
  await f.batches.settled();
  assert.deepEqual(statusOf(f.batches.get('batch-1')), { a1: 'delivered', a2: 'left-waiting:STOPPED', a3: 'left-waiting:STOPPED' });
  for (const id of ['a1', 'a2', 'a3']) assert.ok(f.notified.includes(id), id + ' is announced when it stops belonging to the batch');
});

test('IR-DEC-008 AC-1 AC-2 AC-3 AC-8 through the service: while a batch types, its results are ALREADY_SENDING in the list and the plan, it lists itself, and the backstop tick leaves them to it', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.pasteAnswers.push(...Array.from({ length: 3 }, () => ({ ok: false as const, reason: 'X' })));
  const ids = [await h.decide('key-a'), await h.decide('key-a'), await h.decide('key-a')];
  h.pasted.length = 0;
  let batchId = '';
  const seen: { rows?: Array<Record<string, unknown>>; plan?: ReturnType<DecisionService['deliveryBatchPlan']>; running?: DecisionBatchView[] } = {};
  const typingAtPaste: string[][] = [];
  h.onPaste.push(() => {
    const view = h.service.deliveryBatch(batchId);
    typingAtPaste.push(view.ok ? view.batch.items.filter((item) => item.status === 'typing').map((item) => item.id) : []);
    seen.rows ??= h.rows();
    seen.plan ??= h.service.deliveryBatchPlan();
    seen.running ??= h.service.runningDeliveryBatches();
    h.service.retryHeldDeliveries();
  });
  const begun = h.service.startDeliveryBatch({ ids });
  assert.equal(begun.ok, true);
  batchId = (begun as { ok: true; batch: DecisionBatchView }).batch.id;
  await h.service.deliveriesSettled();
  const row = seen.rows?.find((entry) => entry.id === ids[1]);
  assert.deepEqual({ action: row?.batchAction, exclusion: row?.batchExclusion }, { action: null, exclusion: 'ALREADY_SENDING' });
  assert.equal(seen.plan?.find((item) => item.id === ids[1])?.exclusion, 'ALREADY_SENDING');
  assert.deepEqual(seen.running?.map((view) => view.items.map((item) => item.id)), [ids]);
  assert.deepEqual(typingAtPaste, ids.map((id) => [id]), 'every paste is the batch typing that result, once');
  assert.deepEqual(h.service.runningDeliveryBatches(), [], 'nothing runs once it ended');
});

test('IR-DEC-008 AC-5 AC-8 through the service: a result that meets a choice prompt in a batch goes back to the normal wait and is typed by the next tick once the prompt is gone', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.pasteAnswers.push({ ok: false, reason: 'X' });
  const id = await h.decide('key-a');
  h.set('key-a', { awaitingInput: true });
  const begun = h.service.startDeliveryBatch({ ids: [id] }) as { ok: true; batch: DecisionBatchView };
  await h.service.deliveriesSettled();
  const view = h.service.deliveryBatch(begun.batch.id) as { ok: true; batch: DecisionBatchView };
  assert.deepEqual([view.batch.items[0].status, view.batch.items[0].reason], ['left-waiting', 'AWAITING_INPUT']);
  assert.equal(h.pasted.length, 1);
  h.set('key-a', { awaitingInput: false });
  h.service.retryHeldDeliveries();
  await h.service.deliveriesSettled();
  assert.equal(h.pasted.length, 2);
});

test('IR-DEC-008 AC-10 through the service: starting a batch and stopping it announce the results, though no delivery column changed', { timeout: 10_000 }, async () => {
  const h = await serviceHarness();
  h.pasteAnswers.push({ ok: false, reason: 'X' }, { ok: false, reason: 'X' });
  const a1 = await h.decide('key-a');
  const a2 = await h.decide('key-a');
  let batchId = '';
  let afterStart: string[] = [];
  h.onPaste.push(() => {
    afterStart = [...h.changed];
    h.changed.length = 0;
    h.service.stopDeliveryBatch(batchId);
  });
  h.changed.length = 0;
  const started = h.service.startDeliveryBatch({ ids: [a1, a2] });
  batchId = (started as { ok: true; batch: DecisionBatchView }).batch.id;
  assert.ok(h.changed.includes(a2), 'a2 is announced when the batch takes it, before anything is typed');
  await h.service.deliveriesSettled();
  assert.ok(afterStart.includes(a2));
  assert.ok(h.changed.includes(a2), 'a2 is announced again when Stop the rest leaves it waiting');
});
