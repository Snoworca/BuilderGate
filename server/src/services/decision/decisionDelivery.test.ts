// FR-DEC-006: delivery types a submitted decision into the agent terminal as one bracketed paste and holds while the
// agent is not ready. In-memory database, a hand-set clock, a recording paster and hand-set terminal signals
// (C-009: no network, file system or real clock; the source wiring test reads server/src/index.ts as text).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { buildRoomPaste, ROOM_PASTE_SOURCE } from '../messenger/pasteFrame.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import {
  DECISION_DELIVERY_BACKSTOP_MS,
  DECISION_PASTE_SOURCE,
  DecisionDeliveryQueue,
  createDecisionPaster,
  createDecisionPrepare,
  decisionHoldReasons,
  typingHoldReasons,
  decisionTerminalSignals,
  sessionKeyReadyAfter,
  type DecisionTerminalSignals,
} from './decisionDelivery.js';
import { presentAgent } from '../sessionBoard/agentPresence.js';
import { DecisionService, type DecisionPaster, type DecisionRequester } from './DecisionService.js';

const START = new Date('2026-12-02T00:00:00.000Z');
const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';

const body = JSON.stringify({
  title: 'Login persistence',
  lang: 'en',
  items: [
    { title: 'Token store', type: 'single', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] },
    { title: 'Anything else?', type: 'text' },
  ],
});
const answers = [
  { itemNo: 1, selectedOptionKeys: ['cookie'], note: 'safer\nacross reloads' },
  { itemNo: 2, selectedOptionKeys: [], text: 'line one\nline two' },
];

const requester = (sessionKey: string): DecisionRequester => ({
  sessionKey, alias: 'Agent ' + sessionKey, tabId: 'tab-' + sessionKey, agentKind: 'claude', workspaceId: 'ws-1', workspaceName: 'One', cwd: '/work',
});

const READY: DecisionTerminalSignals = {
  open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: false,
};

type PasteAnswer = { ok: true; enterNotPressed?: boolean } | { ok: false; reason: string };
type Pasted = { sessionKey: string; text: string; enter: boolean };

async function harness(db?: SqliteDatabase, extra: Partial<ConstructorParameters<typeof DecisionService>[0]> = {}) {
  const database = db ?? await (async () => {
    const opened = await openDecisionDatabase(':memory:');
    assert.equal(opened.ok, true, JSON.stringify(opened));
    return (opened as { ok: true; db: SqliteDatabase }).db;
  })();
  let now = START.getTime();
  const signals = new Map<string, DecisionTerminalSignals>([['key-a', { ...READY }], ['key-b', { ...READY }]]);
  const pasted: Pasted[] = [];
  const answersQueue: PasteAnswer[] = [];
  /** When set, each paste waits until the test releases it. */
  const gate: { on: boolean; waiting: Array<() => void> } = { on: false, waiting: [] };
  const paster: DecisionPaster = {
    paste: async (sessionKey, text, options) => {
      pasted.push({ sessionKey, text, enter: options?.enter === true });
      if (gate.on) await new Promise<void>((resolve) => gate.waiting.push(resolve));
      return answersQueue.shift() ?? { ok: true };
    },
  };
  const changed: string[] = [];
  const service = new DecisionService({
    db: database,
    clock: { now: () => new Date(now) },
    paster,
    notifier: { changed: (id) => { changed.push(id); } },
    sessions: { isOpen: (key) => signals.get(key)?.open === true },
    terminal: { read: (key) => signals.get(key) ?? { ...READY, open: false } },
    ...extra,
  });
  return {
    db: database, service, signals, pasted, answersQueue, gate, changed,
    advance: (ms: number) => { now += ms; },
    set: (key: string, change: Partial<DecisionTerminalSignals>) => { signals.set(key, { ...(signals.get(key) ?? READY), ...change }); },
    /** Registers a request from the given session and submits it, returning its id. */
    decide: (from = 'key-a', input: Record<string, unknown> = {}) => {
      const registered = service.register({ body: body.replace('Login', 'Login ' + Math.random()), requester: requester(from) });
      assert.equal(registered.ok, true, JSON.stringify(registered));
      const id = (registered as { ok: true; decision: { id: string } }).decision.id;
      const submitted = service.submit(id, { requestVersion: 1, answers, ...input });
      assert.equal(submitted.ok, true, JSON.stringify(submitted));
      return id;
    },
    view: (id: string) => {
      const got = service.deliveryView(id);
      assert.equal(got.ok, true, JSON.stringify(got));
      return (got as Extract<typeof got, { ok: true }>).delivery;
    },
    row: (id: string) => database.prepare('SELECT status, delivery_state, delivery_failure_code, delivered_text FROM decision_requests WHERE id = ?')
      .get(id) as { status: string; delivery_state: string; delivery_failure_code: string | null; delivered_text: string | null },
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

const resultTextOf = (h: Harness, id: string) => {
  const text = h.service.resultText(id);
  assert.equal(text.ok, true);
  return (text as { ok: true; text: string }).text;
};

const releaseAll = async (h: Harness) => {
  h.gate.on = false;
  while (h.gate.waiting.length > 0) h.gate.waiting.shift()?.();
  await h.service.deliveriesSettled();
};

test('FR-DEC-006 AC-1 a multi-line result is typed as one paste of the whole server-built text into the requester terminal', { timeout: 10_000 }, async () => {
  const h = await harness();
  const id = h.decide('key-a', { pressEnter: false });
  await h.service.deliveriesSettled();
  const text = resultTextOf(h, id);
  assert.ok(text.includes('\n'), 'the result has several lines');
  assert.deepEqual(h.pasted, [{ sessionKey: 'key-a', text, enter: false }], 'one paste, the whole text, no Enter');
  assert.equal(h.row(id).delivery_state, 'delivered');
  assert.equal(h.row(id).delivered_text, text, 'the typed text is kept');
  assert.equal(h.view(id).state, 'delivered');
});

test('FR-DEC-006 AC-1 FR-MCP-002 AC-10 the decision paster goes through the trusted paster with the decision source, the text unframed so buildRoomPaste frames it once', { timeout: 10_000 }, async () => {
  const calls: Array<{ sessionKey: string; text: string; submit: boolean }> = [];
  const paster = createDecisionPaster(async (sessionKey, text, submit) => {
    calls.push({ sessionKey, text, submit });
    return true;
  });
  assert.deepEqual(await paster.paste('key-a', 'a\nb', { enter: false }), { ok: true });
  assert.deepEqual(calls, [{ sessionKey: 'key-a', text: 'a\nb', submit: false }]);
  assert.notEqual(DECISION_PASTE_SOURCE, ROOM_PASTE_SOURCE, 'decisions are a source of their own beside the messenger');
  const framed = buildRoomPaste('a\nb', { bracketed: true, submit: false });
  assert.deepEqual(framed, { ok: true, body: PASTE_START + 'a\nb' + PASTE_END, enter: false }, 'one bracketed paste: the inner line break submits nothing');
});

test('FR-DEC-006 AC-1 AC-8 AC-11 FR-MCP-002 AC-10 index.ts factors the trusted paster out of createMessengerPaster, gives decisions their own source and retries from the one onTabUpdated callback', { timeout: 10_000 }, () => {
  const source = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  assert.match(source, /function createTrustedPaster\(/, 'one trusted paster');
  const messenger = source.slice(source.indexOf('function createMessengerPaster('));
  assert.match(messenger.slice(0, messenger.indexOf('\n}\n')), /createTrustedPaster\(ROOM_PASTE_SOURCE/, 'the messenger pastes through it');
  assert.match(source, /createDecisionPaster\(createTrustedPaster\(DECISION_PASTE_SOURCE/, 'decisions paste through it with their own source');
  assert.equal(source.split('buildRoomPaste(').length - 1, 1, 'one composition of the bracketed paste for both');
  const trusted = source.slice(source.indexOf('function createTrustedPaster('));
  const trustedBody = trusted.slice(0, trusted.indexOf('\n}\n'));
  assert.equal(trustedBody.split('data: framed.body').length - 1, 1, 'the framed paste is one write, so pastes interleave only whole');
  assert.doesNotMatch(trustedBody, /framed\.body\s*\+/, 'nothing is added to the paste write');
  assert.match(trustedBody, /submitWithSeparateEnter\(/, 'Enter, when asked for, is a write of its own');
  const feature = source.slice(source.indexOf('startDecisionFeature({'));
  const featureCall = feature.slice(0, feature.indexOf('\n    });\n'));
  assert.match(featureCall, /\n\s+paster: createDecisionPaster\(createTrustedPaster\(DECISION_PASTE_SOURCE/, 'the feature is given the decision paster');
  assert.match(featureCall, /\n\s+terminal: \{ read: readDecisionTerminal \}/, 'and the terminal signals');
  const reader = source.slice(source.indexOf('function readDecisionTerminal('));
  assert.match(reader.slice(0, reader.indexOf('\n}\n')), /return decisionTerminalSignals\(/, 'the signals come from the one tested mapping');
  assert.equal(source.split('.onTabUpdated(').length - 1, 1, 'no second onTabUpdated listener');
  const tabUpdated = source.slice(source.indexOf('.onTabUpdated('));
  const callback = tabUpdated.slice(0, tabUpdated.indexOf('\n    });\n')).split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
  assert.match(callback, /const readyKey = sessionKeyReadyAfter\(event\);\s*\n\s*if \(readyKey && decisionFeature\?\.ok\) decisionFeature\.service\.sessionReady\(readyKey\);/,
    'the retry is called from inside the existing callback body, for the session key awaitingInput turned false on');
});

test('FR-DEC-006 AC-2 FR-MCP-002 AC-10 Enter by default, a submit that omits pressEnter included; Enter is its own write after the paste, and with Press Enter too off none is asked for', { timeout: 10_000 }, async () => {
  const h = await harness();
  const omitted = h.decide('key-a');
  const off = h.decide('key-b', { pressEnter: false });
  await h.service.deliveriesSettled();
  assert.deepEqual(h.pasted.map((p) => [p.sessionKey, p.enter]), [['key-a', true], ['key-b', false]]);
  assert.equal(h.view(omitted).enter, true, 'a submit without pressEnter presses Enter');
  assert.equal(h.view(off).enter, false);
  const on = h.decide('key-a', { pressEnter: true });
  await h.service.deliveriesSettled();
  assert.equal(h.view(on).enter, true);
  const calls: boolean[] = [];
  const paster = createDecisionPaster(async (_key, _text, submit) => { calls.push(submit); return true; });
  await paster.paste('key-a', 'x', { enter: true });
  await paster.paste('key-a', 'x', { enter: false });
  assert.deepEqual(calls, [true, false], 'submit on the trusted paster sends Enter as a separate write (submitWithSeparateEnter)');
  const h2 = await harness();
  const registered = h2.service.register({ body, requester: requester('key-a') });
  const id = (registered as { ok: true; decision: { id: string } }).decision.id;
  const refused = h2.service.submit(id, { requestVersion: 1, answers, pressEnter: 'yes' });
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.code, 'DECISION_INVALID');
});

test('FR-DEC-006 AC-15 an accepted paste whose separate Enter write was refused is delivered without typing the text again', { timeout: 10_000 }, async () => {
  const writes: string[] = [];
  const paster = createDecisionPaster(async (_key, text) => { writes.push(text); return false; });
  assert.deepEqual(await paster.paste('key-a', 'typed', { enter: true }), { ok: true, enterNotPressed: true }, 'the text is in the input field; only its Enter was refused');
  const h = await harness();
  h.answersQueue.push(await paster.paste('key-a', 'typed', { enter: true }));
  const id = h.decide('key-a');
  await h.service.deliveriesSettled();
  h.advance(DECISION_DELIVERY_BACKSTOP_MS * 2);
  h.service.sessionReady('key-a');
  await h.service.deliveriesSettled();
  assert.equal(h.row(id).delivery_state, 'delivered');
  assert.equal(h.pasted.length, 1, 'typed once, never again');
  assert.equal(h.view(id).enterNotPressed, true, 'the window is told that Enter is left');
  assert.equal(h.view(id).failure, null, 'it is no failure');
  const later = h.decide('key-a');
  await h.service.deliveriesSettled();
  assert.equal(h.view(later).enterNotPressed, false);
  assert.equal((h.service.ack(id, {}, { sessionKey: 'key-a' })).ok, true);
  assert.equal(h.view(id).enterNotPressed, false, 'the agent applied it, so Enter was pressed meanwhile');
  assert.deepEqual(writes, ['typed', 'typed'], 'the decision paster itself never retried');
});

test('FR-DEC-006 AC-3 each signal that the agent is not ready holds the delivery and reports its reason and the elapsed wait', { timeout: 10_000 }, async () => {
  const cases: Array<[Partial<DecisionTerminalSignals>, string]> = [
    [{ agentForeground: false }, 'AGENT_NOT_FOREGROUND'],
    [{ bracketedPaste: false }, 'BRACKETED_PASTE_OFF'],
    [{ awaitingInput: true }, 'AWAITING_INPUT'],
    [{ replayPending: true }, 'REPLAY_PENDING'],
  ];
  for (const [signal, reason] of cases) {
    assert.deepEqual(decisionHoldReasons({ ...READY, ...signal }), [reason], reason);
    const h = await harness();
    h.set('key-a', signal);
    const id = h.decide();
    await h.service.deliveriesSettled();
    h.advance(42_000);
    const view = h.view(id);
    assert.deepEqual(h.pasted, [], reason + ': nothing typed');
    assert.equal(view.state, 'waiting', reason);
    assert.equal(view.reason, reason);
    assert.equal(view.elapsedMs, 42_000, reason + ': the wait since the decision');
    assert.equal(h.row(id).status, 'decided');
    h.advance(6 * 60 * 60 * 1000);
    h.service.retryHeldDeliveries();
    await h.service.deliveriesSettled();
    assert.deepEqual(h.pasted, [], reason + ': hours later nothing was pushed in by itself');
  }
  assert.deepEqual(decisionHoldReasons(READY), [], 'a ready agent holds nothing');
});

test('FR-DEC-006 AC-3 the signals read from the tab, the session and the input gateway map onto the hold predicate', { timeout: 10_000 }, () => {
  const live = {
    tabOpen: true, sessionId: 'p1', agent: { kind: 'claude', status: 'idle' }, bracketedPaste: true, awaitingInput: false,
    replay: { replayPending: false, screenRepairPending: false }, sessionStatus: 'idle',
  };
  assert.deepEqual(decisionTerminalSignals(live), READY);
  assert.equal(decisionTerminalSignals({ ...live, tabOpen: false }).open, false, 'a closed tab is a gone session');
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, agent: null })), ['AGENT_NOT_FOREGROUND']);
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, agent: null, agentLookedFor: true })), ['AGENT_LOOKED_FOR'], 'FR-TGS-002 AC-3: not known yet is not away');
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, agentLookedFor: true })), []);
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, sessionId: null, agent: null, bracketedPaste: false })),
    ['AGENT_NOT_FOREGROUND', 'BRACKETED_PASTE_OFF'], 'a tab whose session is not live (restarting) holds');
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, bracketedPaste: false })), ['BRACKETED_PASTE_OFF']);
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, awaitingInput: true })), ['AWAITING_INPUT']);
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, replay: { replayPending: true, screenRepairPending: false } })), ['REPLAY_PENDING']);
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, replay: { replayPending: false, screenRepairPending: true } })), ['REPLAY_PENDING']);
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, sessionStatus: 'running' })), ['SESSION_BUSY']);
  assert.deepEqual(decisionHoldReasons(decisionTerminalSignals({ ...live, agent: { kind: 'claude', status: 'busy' } })), ['SESSION_BUSY']);
});

test('FR-DEC-006 AC-3 a result waits at the shell an ended agent left, though its tab is still registered for the agent', { timeout: 10_000 }, async () => {
  const facts = { tabOpen: true, sessionId: 's', bracketedPaste: true, awaitingInput: false, replay: { replayPending: false, screenRepairPending: false }, sessionStatus: 'idle' };
  const registered = { agentKind: 'claude', agentStatus: 'ready' };
  const left = decisionTerminalSignals({ ...facts, agent: presentAgent({ ...registered, foregroundAppId: null, runningCommand: null }, 'idle') });
  assert.deepEqual(decisionHoldReasons(left), ['AGENT_NOT_FOREGROUND']);
  const h = await harness();
  h.set('key-a', left);
  h.decide('key-a');
  await h.service.deliveriesSettled();
  assert.deepEqual(h.pasted, []);
  h.set('key-a', decisionTerminalSignals({ ...facts, agent: presentAgent({ ...registered, foregroundAppId: 'claude' }, 'idle') }));
  h.service.retryHeldDeliveries();
  await h.service.deliveriesSettled();
  assert.equal(h.pasted.length, 1);
  const reader = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8').split('function readDecisionTerminal(')[1].split('\n}\n')[0];
  assert.match(reader, /agent: seen && presentAgent\(seen, activity\)/);
  assert.match(reader, /sessionAgents\.signals\(tab, sessionId, typing\)/, 'judged by what is in front now');
});

test('FR-DEC-006 AC-8 only a change of awaitingInput to false names a session to retry', { timeout: 10_000 }, () => {
  assert.equal(sessionKeyReadyAfter({ tab: { sessionKey: 'key-a' }, changes: { awaitingInput: false } }), 'key-a');
  assert.equal(sessionKeyReadyAfter({ tab: { sessionKey: 'key-a' }, changes: { awaitingInput: true } }), null);
  assert.equal(sessionKeyReadyAfter({ tab: { sessionKey: 'key-a' }, changes: {} }), null, 'other tab changes retry nothing');
  assert.equal(sessionKeyReadyAfter({ tab: {}, changes: { awaitingInput: false } }), null, 'a tab without a session key names none');
});

test('FR-DEC-006 AC-3 a result goes in at once while the agent works', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.set('key-a', { busy: true });
  const id = h.decide();
  await h.service.deliveriesSettled();
  assert.equal(h.pasted.length, 1);
  assert.equal(h.row(id).delivery_state, 'delivered');
});

test('FR-DEC-006 AC-4 AC-8 a delivery held by a choice prompt offers no Insert now, refuses it, and goes in by itself once the prompt is gone', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.set('key-a', { awaitingInput: true, busy: true });
  const id = h.decide();
  await h.service.deliveriesSettled();
  assert.deepEqual(h.view(id).reasons, ['AWAITING_INPUT']);
  assert.deepEqual(h.view(id).actions, ['copy-text', 'choose-session', 'record-only', 'cancel-and-edit']);
  const refused = await h.service.deliveryAction(id, { action: 'insert-now' });
  assert.equal(!refused.ok && refused.code, 'DECISION_STATE_CONFLICT', 'an old open page may still ask for it');
  h.advance(24 * 60 * 60 * 1000);
  h.service.retryHeldDeliveries();
  await h.service.deliveriesSettled();
  assert.deepEqual(h.pasted, [], 'a day later too, nothing presses an option');
  h.set('key-a', { awaitingInput: false });
  h.service.retryHeldDeliveries();
  await h.service.deliveriesSettled();
  assert.equal(h.row(id).delivery_state, 'delivered', 'the agent still works, and the text goes in');
});

test('FR-DEC-006 AC-16 a choice prompt seen right before the text holds the delivery instead of failing it', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.answersQueue.push({ ok: false, reason: 'AGENT_CHOICE_SHOWN' });
  const id = h.decide();
  await h.service.deliveriesSettled();
  assert.equal(h.row(id).delivery_state, 'waiting');
  assert.deepEqual(h.view(id).reasons, ['AWAITING_INPUT']);
  h.service.retryHeldDeliveries();
  await h.service.deliveriesSettled();
  assert.equal(h.row(id).delivery_state, 'delivered');
});

test('FR-DEC-006 AC-3 a subagent screen is left before the text goes in; one that cannot be left holds it', { timeout: 10_000 }, async () => {
  let shown: 'ready' | 'hold' = 'hold';
  const prepared: string[] = [];
  const h = await harness(undefined, { prepare: async (key) => { prepared.push(key); return shown; } });
  const id = h.decide();
  await h.service.deliveriesSettled();
  assert.deepEqual([prepared, h.pasted, h.view(id).reasons], [['key-a'], [], ['SUBAGENT_VIEW']]);
  h.set('key-a', { awaitingInput: true });
  h.service.retryHeldDeliveries();
  await h.service.deliveriesSettled();
  assert.deepEqual([prepared.length, h.view(id).reasons], [1, ['AWAITING_INPUT']], 'no key is pressed while a choice is open');
  h.set('key-a', { awaitingInput: false });
  shown = 'ready';
  h.service.retryHeldDeliveries();
  await h.service.deliveriesSettled();
  assert.equal(h.row(id).delivery_state, 'delivered');
});

test('FR-DEC-006 AC-3 AC-10 what changed while the subagent screen was left counts: a choice prompt holds, a cancelled result is not typed', { timeout: 10_000 }, async () => {
  let during = (): void => undefined;
  const h = await harness(undefined, { prepare: async () => { during(); return 'ready'; } });
  during = () => h.set('key-a', { awaitingInput: true });
  const held = h.decide();
  await h.service.deliveriesSettled();
  assert.deepEqual([h.pasted, h.view(held).reasons], [[], ['AWAITING_INPUT']]);
  h.set('key-a', { awaitingInput: false });
  during = () => { assert.equal(h.service.cancelDelivery(held).ok, true); };
  h.service.retryHeldDeliveries();
  await h.service.deliveriesSettled();
  assert.deepEqual([h.pasted, h.row(held).status], [[], 'pending']);
});

test('FR-DEC-006 AC-3 keys to leave a subagent screen are pressed once; after that only the screen is read', { timeout: 10_000 }, async () => {
  const calls: string[] = [];
  let main = false;
  const prepare = createDecisionPrepare({
    prepare: async (sessionId) => { calls.push('press ' + sessionId); return main ? 'ready' : 'hold'; },
    isShown: async (sessionId) => { calls.push('read ' + sessionId); return main; },
  }, (key) => (key === 'key-gone' ? '' : 's-' + key));
  assert.deepEqual([await prepare('key-a'), await prepare('key-a')], ['hold', 'hold']);
  main = true;
  assert.equal(await prepare('key-a'), 'ready');
  main = false;
  assert.equal(await prepare('key-a'), 'hold');
  assert.deepEqual(calls, ['press s-key-a', 'read s-key-a', 'read s-key-a', 'press s-key-a']);
  assert.equal(await prepare('key-gone'), 'ready', 'without a live session the paste answers what is wrong');
});

test('FR-DEC-006 AC-5 with bracketed paste off only Copy text, Choose another session, Record only and Cancel and edit are offered and nothing is ever typed', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.set('key-a', { bracketedPaste: false });
  const id = h.decide();
  await h.service.deliveriesSettled();
  h.advance(120_000);
  const view = h.view(id);
  assert.deepEqual([...view.actions].sort(), ['cancel-and-edit', 'choose-session', 'copy-text', 'record-only']);
  assert.equal(view.text, resultTextOf(h, id), 'Copy text copies the result as it is, its lines not joined');
  assert.ok(view.text?.includes('\n'));
  const refused = await h.service.deliveryAction(id, { action: 'insert-now' });
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.code, 'DECISION_STATE_CONFLICT');
  assert.deepEqual(h.pasted, []);
  const recorded = await h.service.deliveryAction(id, { action: 'record-only' });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  assert.equal(h.row(id).delivery_state, 'recorded');
  assert.deepEqual(h.pasted, [], 'Record only types nothing');
});

test('FR-DEC-006 AC-5 a paste refused because bracketed paste went off meanwhile stays waiting with that reason, never failed or joined', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.answersQueue.push({ ok: false, reason: 'AGENT_NOT_READY' });
  const id = h.decide();
  await h.service.deliveriesSettled();
  assert.equal(h.row(id).delivery_state, 'waiting');
  assert.equal(h.view(id).reason, 'BRACKETED_PASTE_OFF');
  assert.equal(h.pasted.length, 1);
  assert.ok(h.pasted[0].text.includes('\n'), 'the one attempt carried the lines as they are');
});

test('FR-DEC-006 AC-6 deliveries to one session run first-in first-out, one after the other, and other sessions do not wait', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.gate.on = true;
  const first = h.decide('key-a');
  const second = h.decide('key-a');
  const other = h.decide('key-b');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.pasted.map((p) => p.sessionKey), ['key-a', 'key-b'], 'the second delivery to key-a waits; key-b does not');
  h.gate.waiting.shift()?.();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.pasted.map((p) => p.sessionKey), ['key-a', 'key-b', 'key-a']);
  await releaseAll(h);
  assert.deepEqual(h.pasted.filter((p) => p.sessionKey === 'key-a').map((p) => p.text), [resultTextOf(h, first), resultTextOf(h, second)]);
  assert.equal(h.row(other).delivery_state, 'delivered');

  const order: string[] = [];
  const queue = new DecisionDeliveryQueue();
  const slow = queue.run('s', async () => { await new Promise((resolve) => setImmediate(resolve)); order.push('result'); });
  const question = queue.run('s', async () => { order.push('question'); });
  const failing = queue.run('s', async () => { throw new Error('boom'); });
  const after = queue.run('s', async () => { order.push('after a failure'); });
  await Promise.all([slow, question, failing.catch(() => undefined), after]);
  assert.deepEqual(order, ['result', 'question', 'after a failure'], 'one queue per session key; a failed job does not stop the chain');
});

test('FR-DEC-006 AC-7 a delivery waiting when the server stops keeps waiting from the stored delivery columns and is typed after the restart', { timeout: 10_000 }, async () => {
  const first = await harness();
  first.set('key-a', { awaitingInput: true });
  const id = first.decide();
  await first.service.deliveriesSettled();
  assert.equal(first.row(id).delivery_state, 'waiting');
  const restarted = await harness(first.db);
  restarted.set('key-a', { awaitingInput: true });
  restarted.service.retryHeldDeliveries();
  await restarted.service.deliveriesSettled();
  assert.equal(restarted.pasted.length, 0, 'still held after the restart');
  assert.equal(restarted.view(id).state, 'waiting');
  assert.equal(restarted.view(id).reason, 'AWAITING_INPUT');
  restarted.set('key-a', { awaitingInput: false });
  restarted.service.retryHeldDeliveries();
  await restarted.service.deliveriesSettled();
  assert.deepEqual(restarted.pasted.map((p) => p.sessionKey), ['key-a']);
  assert.equal(restarted.row(id).delivery_state, 'delivered');
});

test('FR-DEC-006 AC-8 awaitingInput turning false retries the held deliveries of that session only, through sessionReady', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.set('key-a', { awaitingInput: true });
  h.set('key-b', { awaitingInput: true });
  const a = h.decide('key-a');
  const b = h.decide('key-b');
  await h.service.deliveriesSettled();
  h.set('key-a', { awaitingInput: false });
  h.set('key-b', { awaitingInput: false });
  h.service.sessionReady('key-a');
  await h.service.deliveriesSettled();
  assert.deepEqual(h.pasted.map((p) => p.sessionKey), ['key-a']);
  assert.equal(h.row(a).delivery_state, 'delivered');
  assert.equal(h.row(b).delivery_state, 'waiting', 'key-b waits for its own signal or the backstop tick');
  assert.equal(DECISION_DELIVERY_BACKSTOP_MS, 2_000, 'a short hold is over soon, so the tick comes soon');
  h.service.retryHeldDeliveries();
  await h.service.deliveriesSettled();
  assert.equal(h.row(b).delivery_state, 'delivered', 'the backstop tick retries every held delivery');
});

test('FR-DEC-006 AC-9 a delivery that cannot happen fails with a one-line reason, the decision stays saved, and Retry, Choose another session, Record only and Copy text are offered in that order', { timeout: 10_000 }, async () => {
  const cases: Array<[string, (h: Harness) => void, string]> = [
    ['session closed', (h) => h.set('key-a', { open: false }), 'SESSION_GONE'],
    ['paste not accepted', (h) => h.answersQueue.push({ ok: false, reason: 'INPUT_REFUSED' }), 'PASTE_NOT_ACCEPTED'],
    ['input path busy', (h) => h.answersQueue.push({ ok: false, reason: 'INPUT_REJECTED_REPLAY_PENDING' }), 'INPUT_BUSY'],
    ['session gone at the write', (h) => h.answersQueue.push({ ok: false, reason: 'TARGET_NOT_FOUND' }), 'SESSION_GONE'],
  ];
  for (const [label, arrange, code] of cases) {
    const h = await harness();
    arrange(h);
    const id = h.decide();
    await h.service.deliveriesSettled();
    const view = h.view(id);
    assert.equal(view.state, 'failed', label);
    assert.equal(view.failure, code, label);
    assert.doesNotMatch(view.failure ?? '', /\n/, label + ': one line');
    assert.deepEqual(view.actions, ['retry', 'choose-session', 'record-only', 'copy-text'], label);
    assert.equal(h.row(id).status, 'decided', label + ': the decision stays saved');
    const got = h.service.get(id);
    assert.equal(got.ok && got.decision.answers.length, 2, label + ': its answers are kept');
  }
});

test('FR-DEC-006 AC-9 Retry and Choose another session put a failed delivery back in the queue', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.answersQueue.push({ ok: false, reason: 'INPUT_REJECTED_REPLAY_PENDING' });
  const id = h.decide();
  await h.service.deliveriesSettled();
  h.advance(5_000);
  const retried = await h.service.deliveryAction(id, { action: 'retry' });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(h.row(id).delivery_state, 'delivered');
  assert.equal(h.pasted.length, 2);

  h.set('key-a', { open: false });
  const moved = h.decide('key-a');
  await h.service.deliveriesSettled();
  assert.equal(h.row(moved).delivery_state, 'failed');
  const closedTarget = await h.service.deliveryAction(moved, { action: 'choose-session', sessionKey: 'key-zzz' });
  assert.equal(!closedTarget.ok && closedTarget.code, 'DECISION_INVALID', 'only an open session can be chosen');
  const chosen = await h.service.deliveryAction(moved, { action: 'choose-session', sessionKey: 'key-b' });
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.deepEqual(h.pasted.at(-1)?.sessionKey, 'key-b');
  assert.equal(h.view(moved).targetSessionKey, 'key-b');
  assert.equal(h.row(moved).delivery_state, 'delivered');
  const again = await h.service.deliveryAction(moved, { action: 'retry' });
  assert.equal(!again.ok && again.code, 'DECISION_STATE_CONFLICT', 'a delivered result has nothing to retry');
  const unknown = await h.service.deliveryAction(moved, { action: 'explode' });
  assert.equal(!unknown.ok && unknown.code, 'DECISION_INVALID');
});

test('FR-DEC-006 AC-9 FR-DEC-007 AC-4 AC-5 a delivery that failed because the requester session is gone offers Record only itself and ends as recorded through it', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.set('key-a', { open: false });
  const id = h.decide('key-a');
  await h.service.deliveriesSettled();
  const failed = h.view(id);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.failure, 'SESSION_GONE');
  assert.deepEqual(failed.actions, ['retry', 'choose-session', 'record-only', 'copy-text'], 'the action box offers Record only of its own (FR-DEC-006 AC-9)');

  const insertNow = await h.service.deliveryAction(id, { action: 'insert-now' });
  assert.equal(!insertNow.ok && insertNow.code, 'DECISION_STATE_CONFLICT', 'Insert now stays refused for a failed delivery');
  const cancelAndEdit = h.service.cancelDelivery(id);
  assert.equal(!cancelAndEdit.ok && cancelAndEdit.code, 'DECISION_STATE_CONFLICT', 'Cancel and edit stays refused for a failed delivery');

  const recorded = await h.service.deliveryAction(id, { action: 'record-only' });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  assert.equal(recorded.ok && recorded.delivery.state, 'recorded');
  assert.deepEqual(recorded.ok && recorded.delivery.actions, [], 'a recorded delivery offers nothing more');
  assert.equal(h.row(id).delivery_state, 'recorded');
  assert.equal(h.row(id).delivery_failure_code, null);
  assert.equal(h.row(id).status, 'decided', 'the decision stays saved');
  assert.deepEqual(h.pasted, [], 'Record only types nothing');

  const again = await h.service.deliveryAction(id, { action: 'record-only' });
  assert.equal(!again.ok && again.code, 'DECISION_STATE_CONFLICT', 'a recorded delivery refuses Record only again');
});

const ENDPOINT_ACTIONS = ['insert-now', 'retry', 'choose-session', 'record-only'] as const;

test('FR-DEC-006 AC-12 a waiting delivery that is not held offers only Cancel and edit and refuses every other action with DECISION_STATE_CONFLICT', { timeout: 10_000 }, async () => {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  const pasted: string[] = [];
  // No terminal: nothing is typed and nothing holds the delivery, so it stays waiting and not held.
  const service = new DecisionService({
    db,
    clock: { now: () => START },
    paster: { paste: async (_key, text) => { pasted.push(text); return { ok: true }; } },
    notifier: { changed: () => {} },
    sessions: { isOpen: () => true },
  });
  const registered = service.register({ body, requester: requester('key-a') });
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const id = (registered as { ok: true; decision: { id: string } }).decision.id;
  assert.equal(service.submit(id, { requestVersion: 1, answers }).ok, true);
  await service.deliveriesSettled();
  const view = service.deliveryView(id);
  assert.equal(view.ok && view.delivery.state, 'waiting');
  assert.deepEqual(view.ok && view.delivery.reasons, [], 'not held');
  assert.deepEqual(view.ok && view.delivery.actions, ['cancel-and-edit']);
  for (const action of ENDPOINT_ACTIONS) {
    const refused = await service.deliveryAction(id, { action, sessionKey: 'key-b' });
    assert.equal(!refused.ok && refused.code, 'DECISION_STATE_CONFLICT', action);
    const after = service.deliveryView(id);
    assert.equal(after.ok && after.delivery.state, 'waiting', action + ' changed nothing');
    assert.equal(after.ok && after.delivery.targetSessionKey, 'key-a', action + ' changed nothing');
  }
  assert.deepEqual(pasted, [], 'nothing was typed');
  const cancelled = service.cancelDelivery(id);
  assert.equal(cancelled.ok && cancelled.decision.status, 'pending', 'Cancel and edit, the one action offered, is taken');
});

test('FR-DEC-006 AC-13 a delivered, a recorded and a request with no delivery offer no action and refuse every action with DECISION_STATE_CONFLICT', { timeout: 10_000 }, async () => {
  const h = await harness();
  const delivered = h.decide('key-a');
  await h.service.deliveriesSettled();
  h.set('key-b', { bracketedPaste: false });
  const recorded = h.decide('key-b');
  await h.service.deliveriesSettled();
  assert.equal((await h.service.deliveryAction(recorded, { action: 'record-only' })).ok, true);
  const registered = h.service.register({ body: body.replace('Login', 'Login none'), requester: requester('key-a') });
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const none = (registered as { ok: true; decision: { id: string } }).decision.id;
  const cases: Array<[string, string, string]> = [[delivered, 'delivered', 'decided'], [recorded, 'recorded', 'decided'], [none, 'none', 'pending']];
  const pastedBefore = h.pasted.length;
  for (const [id, state, status] of cases) {
    assert.equal(h.view(id).state, state);
    assert.deepEqual(h.view(id).actions, [], state + ' offers no action');
    for (const action of ENDPOINT_ACTIONS) {
      const refused = await h.service.deliveryAction(id, { action, sessionKey: 'key-b' });
      assert.equal(!refused.ok && refused.code, 'DECISION_STATE_CONFLICT', state + ': ' + action);
    }
    const cancel = h.service.cancelDelivery(id);
    assert.equal(!cancel.ok && cancel.code, 'DECISION_STATE_CONFLICT', state + ': cancel and edit');
    assert.equal(h.row(id).delivery_state, state, state + ' changed nothing');
    assert.equal(h.row(id).status, status, state + ' changed nothing');
  }
  assert.equal(h.pasted.length, pastedBefore, 'nothing more was typed');
});

test('FR-DEC-006 AC-10 Cancel and edit returns a waiting delivery to pending with its answers as the draft, and the queued delivery drops itself', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.gate.on = true;
  const ahead = h.decide('key-a');
  const queued = h.decide('key-a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.pasted.length, 1, 'the second delivery waits behind the first');
  const cancelled = h.service.cancelDelivery(queued);
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(cancelled.ok && cancelled.decision.status, 'pending');
  assert.equal(cancelled.ok && cancelled.decision.draft.length, 2, 'its answers are the draft');
  await releaseAll(h);
  assert.deepEqual(h.pasted.map((p) => p.text), [resultTextOf(h, ahead)], 'the cancelled delivery typed nothing');
  assert.equal(h.row(queued).delivery_state, 'none');

  const losing = h.service.cancelDelivery(ahead);
  assert.equal(losing.ok, false);
  assert.equal(!losing.ok && losing.code, 'DECISION_STATE_CONFLICT');
  assert.equal(!losing.ok && losing.code === 'DECISION_STATE_CONFLICT' && losing.decision.deliveryState, 'delivered', 'a losing cancel receives the current state');
});

test('FR-DEC-006 AC-10 a cancel that comes while the result is being typed loses and receives the current state', { timeout: 10_000 }, async () => {
  const h = await harness();
  h.gate.on = true;
  const id = h.decide('key-a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.pasted.length, 1, 'typing has started');
  const losing = h.service.cancelDelivery(id);
  assert.equal(losing.ok, false);
  assert.equal(!losing.ok && losing.code, 'DECISION_STATE_CONFLICT');
  assert.equal(!losing.ok && losing.code === 'DECISION_STATE_CONFLICT' && losing.decision.status, 'decided');
  await releaseAll(h);
  assert.equal(h.row(id).delivery_state, 'delivered');
});

test('FR-DEC-006 AC-11 a messenger paste and decision pastes to one session each reach the terminal as one whole bracketed paste', { timeout: 10_000 }, async () => {
  const writes: string[] = [];
  let release: (() => void) | undefined;
  const trusted = (source: string) => async (_key: string, text: string, submit: boolean) => {
    const framed = buildRoomPaste(text, { bracketed: true, submit });
    if (!framed.ok) return { ok: false as const, code: framed.code };
    if (source === DECISION_PASTE_SOURCE && release === undefined) await new Promise<void>((resolve) => { release = resolve; });
    writes.push(framed.body);
    return true;
  };
  const decision = createDecisionPaster(trusted(DECISION_PASTE_SOURCE));
  const room = trusted(ROOM_PASTE_SOURCE);
  const first = decision.paste('key-a', 'decision one\nsecond line', { enter: false });
  await room('key-a', 'room line\nmore', false);
  release?.();
  await first;
  await decision.paste('key-a', 'decision two\nx', { enter: false });
  assert.equal(writes.length, 3);
  for (const write of writes) {
    assert.ok(write.startsWith(PASTE_START) && write.endsWith(PASTE_END), JSON.stringify(write));
    assert.equal(write.split(PASTE_START).length, 2, 'one paste per write');
  }
  assert.deepEqual(writes.map((w) => w.slice(PASTE_START.length, -PASTE_END.length)), ['room line\nmore', 'decision one\nsecond line', 'decision two\nx'],
    'the two only interleave between whole pastes');
});

test('FR-DEC-007 AC-1 the delivery view of a pending request carries the server-built preview of its draft, the text a decision would type', { timeout: 10_000 }, async () => {
  const h = await harness();
  const registered = h.service.register({ body: body.replace('Login', 'Login preview'), requester: requester('key-a') });
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const id = (registered as { ok: true; decision: { id: string } }).decision.id;
  assert.equal(h.service.saveDraft(id, { answers }).ok, true);
  const view = h.view(id);
  assert.equal(view.state, 'none');
  assert.deepEqual(view.actions, [], 'a pending request offers no delivery action');
  assert.equal(view.text, resultTextOf(h, id), 'the preview is the one formatter output for the draft');
  assert.ok(String(view.text).includes('Cookie'), String(view.text));
  assert.equal(h.pasted.length, 0, 'nothing is typed for a preview');
});

test('FR-DEC-006 AC-3 FR-TGS-002 AC-2: a working agent holds no text of the user, all else still does; reports keep every reason', () => {
  const ready = { open: true, agentForeground: true, bracketedPaste: true, awaitingInput: false, replayPending: false, busy: false };
  assert.deepEqual(typingHoldReasons({ ...ready, busy: true }), []);
  assert.deepEqual(typingHoldReasons({ ...ready, busy: true, awaitingInput: true }), ['AWAITING_INPUT']);
  assert.deepEqual(typingHoldReasons({ ...ready, busy: true, agentForeground: false }), ['AGENT_NOT_FOREGROUND']);
  assert.deepEqual(typingHoldReasons({ ...ready, busy: true, agentForeground: false, agentLookedFor: true }), ['AGENT_LOOKED_FOR']);
  assert.deepEqual(decisionHoldReasons({ ...ready, busy: true }), ['SESSION_BUSY']);
});

test('FR-DEC-005 AC-2 where a decision was made survives a restart, and a later correction or a new decision in the window clears it', { timeout: 10_000 }, async () => {
  const first = await harness();
  first.set('key-a', { awaitingInput: true });
  const registered = first.service.register({ body, requester: requester('key-a') });
  const id = (registered as { ok: true; decision: { id: string } }).decision.id;
  assert.equal(first.service.submit(id, { requestVersion: 1, answers }, 'telegram').ok, true);
  const again = await harness(first.db);
  again.service.retryHeldDeliveries();
  await again.service.deliveriesSettled();
  assert.match(again.pasted[0].text.split('\n')[0], /from Telegram\.$/);
  assert.equal(again.service.submit(id, { requestVersion: 1, expectedRevision: 1, answers }).ok, true);
  await again.service.deliveriesSettled();
  assert.doesNotMatch(again.pasted[1].text, /Telegram/);
  again.set('key-b', { awaitingInput: true });
  const other = (again.service.register({ body: body.replace('Login', 'Other'), requester: requester('key-b') }) as { ok: true; decision: { id: string } }).decision.id;
  assert.equal(again.service.submit(other, { requestVersion: 1, answers }, 'telegram').ok, true);
  assert.equal(again.service.cancelDelivery(other).ok, true);
  assert.doesNotMatch(resultTextOf(again, other), /Telegram/);
});
