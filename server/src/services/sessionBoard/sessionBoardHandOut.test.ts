// FR-SBOARD-024 AC-6: what happens to reports on their way into a terminal when the board is turned off, over the real gateway queue and a real sessions.db.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHeldMessages, createSessionLocks, createSubagentAwareDelivery } from '../mainConversationDelivery.js';
import { inputOutcomeOf } from '../McpGatewayDeliveryResult.js';
import { reportDelivery } from './agentDeskPorts.js';
import { GatewayLines } from './reportRouting.js';
import { SESSION_BOARD_OFF, type SessionBoardFeature } from './sessionBoardFeature.js';
import { createSessionBoardSwitch } from './sessionBoardSwitch.js';
import { QUIET_PORTS } from './testDesk.js';

const LONG = 'long '.repeat(200).trim();
const MAIN_SCREEN = `${'─'.repeat(20)}\n❯ \n${'─'.repeat(20)}`;
const TYPING_MS = 15;
// Kept from before a test replaces the timers.
const realTimeout = setTimeout;
const wait = (ms: number) => new Promise<void>((resolve) => { realTimeout(resolve, ms); });

type Outcome = 'typed' | 'refused' | 'unentered';

/** L leads, C coordinates; W reports to both. Every typing takes TYPING_MS, or until `stuck` of its session ends. */
async function withBoard(run: (bench: ReturnType<typeof benchOf>) => Promise<void>) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-board-hand-out-'));
  const bench = benchOf(cwd);
  try {
    await bench.follow(true);
    await run(bench);
  } finally {
    await bench.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
}

function benchOf(cwd: string) {
  const typed: string[] = [];
  const started: string[] = [];
  const outcomes: Outcome[] = [];
  const stuck = new Map<string, Promise<void>>();
  const terminal = { subagentShown: false, busy: false, agent: true };
  const ticks = new Map<number, () => void>();
  const gatewayLines = new GatewayLines();
  let enabled = false;
  let current: SessionBoardFeature = SESSION_BOARD_OFF;
  const heldLines = () => (current.ok ? current.desk.agents.heldLines : gatewayLines);
  const exclusive = createSessionLocks();
  const held = createHeldMessages({ exclusive, log: () => {}, probe: async () => ({ alive: true, screen: terminal.subagentShown ? null : MAIN_SCREEN }) });
  const deliver = createSubagentAwareDelivery({
    held, exclusive, sessionIdOf: (sessionKey) => sessionKey,
    gate: { prepare: async () => (terminal.subagentShown ? 'hold' : 'ready') },
    heldLines: {
      textNow: (sessionKey, line) => heldLines().textNow(sessionKey, line),
      done: (sessionKey, line, outcome) => heldLines().done(sessionKey, line, outcome),
    },
    deliverNow: async ({ sessionKey, prompt }) => {
      started.push(`${sessionKey} ${prompt}`);
      await (stuck.get(String(sessionKey)) ?? wait(TYPING_MS));
      const outcome = outcomes.shift() ?? 'typed';
      if (outcome === 'typed') typed.push(`${sessionKey} ${prompt}`);
      return { ok: outcome === 'typed', textWritten: outcome === 'unentered' };
    },
  });
  const board = createSessionBoardSwitch({
    cwd, gatewayLines, enabled: () => enabled, changed: (feature) => { current = feature; },
    sessions: () => [], tabs: () => ['L', 'C', 'W'].map((key) => ({ id: `t-${key}`, sessionKey: key, workspaceId: 'w1', name: key })),
    onTabCwdChanged: () => {}, decisions: () => new Map(), broadcast: () => {}, screen: async () => null, lookup: async () => null, pokeDelayMs: 0,
    scheduler: { every: (ms, tick) => { ticks.set(ms, tick); return { stop: () => { ticks.delete(ms); } }; } },
    agents: {
      ...QUIET_PORTS, roles: { leadSessionKey: () => 'L', coordinatorsOf: () => ['C'] },
      holdReasons: () => [...(terminal.busy ? ['SESSION_BUSY'] : []), ...(terminal.agent ? [] : ['AGENT_NOT_FOREGROUND'])],
      agentForTyping: () => (terminal.agent ? 'here' : 'none'), deliver: reportDelivery(deliver),
    },
  });
  const agents = () => {
    if (!current.ok) throw new Error(current.code);
    return current.desk.agents;
  };
  return {
    typed, started, outcomes, stuck, terminal, held, agents,
    flush: () => ticks.get(2_000)!(),
    follow: (on: boolean) => { enabled = on; return board.follow(); },
    stop: () => board.stop(),
    /** Types a message of W the way McpToolService does. */
    send: async (to: string, prompt: string) => {
      const taken = agents().takeMessage({ sender: 'W', recipient: to, prompt, tag: undefined, raw: prompt, submit: true })!;
      if (taken.text === null) return;
      taken.settle(inputOutcomeOf(await deliver({ sessionKey: to, source: 'mcp-message-send', deliveryMode: 'submit', prompt: taken.text })));
    },
    unread: (of: string) => agents().listReports(of, 'unread', 9).reports.map((report) => report.id).join(),
  };
}

/** Short names for the texts. */
const seen = (texts: readonly string[]) => texts.map((text) => text.replaceAll(LONG, 'WHOLE').replace(/^(\w) (report R-\d+|\[BuilderGate inbox\]).*$/s, '$1 NOTICE')).join('|');

for (const [outcome, expected] of [['typed', 'L NOTICE|L WHOLE'], ['refused', 'L WHOLE']] as const) {
  test(`FR-SBOARD-024 AC-6 turned off while the gateway types a kept back notice that ends as ${outcome}, the whole text is typed once`, async () => {
    await withBoard(async (bench) => {
      bench.terminal.subagentShown = true;
      await bench.send('L', LONG);
      bench.terminal.subagentShown = false;
      bench.outcomes.push(outcome);
      const drained = bench.held.tick();
      await wait(1);
      assert.equal(seen(bench.started), 'L NOTICE', 'it is being typed');
      await bench.follow(false);
      await drained;
      await wait(3 * TYPING_MS);
      assert.equal(seen(bench.typed), expected);
      await bench.follow(true);
      assert.equal(bench.unread('L'), '');
    });
  });
}

test('FR-SBOARD-024 AC-6 turned off while the gateway types a line for several reports, each whole text follows once and is read', async () => {
  await withBoard(async (bench) => {
    bench.terminal.busy = true;
    await bench.send('L', 'one');
    await bench.send('L', LONG);
    Object.assign(bench.terminal, { busy: false, subagentShown: true });
    bench.flush();
    await wait(TYPING_MS);
    bench.terminal.subagentShown = false;
    void bench.held.tick();
    await wait(1);
    await bench.follow(false);
    await wait(3 * TYPING_MS);
    assert.equal(seen(bench.typed), 'L NOTICE|L one|L WHOLE');
    await bench.follow(true);
    assert.equal(bench.unread('L'), '');
  });
});

for (const [outcome, expected] of [['typed', 'L NOTICE|L WHOLE'], ['refused', 'L WHOLE']] as const) {
  test(`FR-SBOARD-024 AC-6 turned off while a tool types a notice that ends as ${outcome}, the file stays open until the whole text is typed and read`, async () => {
    await withBoard(async (bench) => {
      bench.outcomes.push(outcome);
      const sent = bench.send('L', LONG);
      await bench.follow(false);
      await sent;
      await wait(3 * TYPING_MS);
      assert.equal(seen(bench.typed), expected);
      await bench.follow(true);
      assert.equal(bench.unread('L'), '');
    });
  });
}

test('FR-SBOARD-024 AC-6 turned off while a waiting line is being typed, the file stays open until the texts that follow it are typed', async () => {
  await withBoard(async (bench) => {
    bench.terminal.busy = true;
    await bench.send('L', 'one');
    await bench.send('L', LONG);
    bench.terminal.busy = false;
    bench.flush();
    await bench.follow(false);
    await wait(3 * TYPING_MS);
    assert.equal(seen(bench.typed), 'L NOTICE|L one|L WHOLE');
    await bench.follow(true);
    assert.equal(bench.unread('L'), '');
  });
});

test('FR-SBOARD-024 AC-8 the reports left because no agent was there are told in one line once the board is on again and the agent is back, but for the read ones', async () => {
  await withBoard(async (bench) => {
    bench.terminal.agent = false;
    for (const text of ['one', LONG, 'three', 'four']) await bench.send('L', text);
    await bench.follow(false);
    assert.equal(bench.typed.length, 0);
    await bench.follow(true);
    assert.equal(bench.unread('L'), 'R-1,R-2,R-3,R-4');
    bench.flush();
    await wait(2 * TYPING_MS);
    assert.equal(bench.typed.length, 0, 'the agent is still away');
    bench.agents().readReport('L', 4);
    bench.terminal.agent = true;
    for (let tick = 0; tick < 2; tick += 1) {
      bench.flush();
      await wait(2 * TYPING_MS);
    }
    assert.deepEqual(bench.typed, ['L [BuilderGate inbox] reports 3: 3 messages — R-1, R-2, R-3 — read with buildergate.session.inbox {"action":"list","status":"unread"}']);
    assert.equal(bench.unread('L'), 'R-1,R-2,R-3');
  });
});

test('FR-SBOARD-024 AC-8 a report that still waits when the board is turned off again is typed whole then', async () => {
  await withBoard(async (bench) => {
    bench.terminal.agent = false;
    await bench.send('L', LONG);
    await bench.follow(false);
    await bench.follow(true);
    bench.terminal.agent = true;
    await bench.follow(false);
    assert.equal(seen(bench.typed), 'L WHOLE');
  });
});

test('FR-SBOARD-024 AC-6 AC-10 a typing that never ends holds up no other recipient, and the switch only until the limit', async (t) => {
  await withBoard(async (bench) => {
    const warned: string[] = [];
    t.mock.method(console, 'warn', (line: string) => { warned.push(line); });
    let end = () => {};
    bench.stuck.set('L', new Promise((resolve) => { end = resolve; }));
    bench.terminal.busy = true;
    await bench.send('L', LONG);
    await bench.send('L', 'second');
    await bench.send('C', 'one');
    await bench.send('C', 'two');
    try {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let switched = false;
      const turns = [bench.follow(false)];
      await wait(1);
      turns.push(bench.follow(true));
      void Promise.all(turns).then(() => { switched = true; });
      await wait(5 * TYPING_MS);
      assert.equal(seen(bench.typed), 'C one|C two');
      t.mock.timers.tick(29_999);
      await wait(TYPING_MS);
      assert.equal(switched, false);
      t.mock.timers.tick(1);
      await wait(5 * TYPING_MS);
      assert.equal(switched, true);
      assert.equal(warned.join(), '[SessionBoard] not typed after 30 s, so still unread: R-1, R-2');
      assert.equal(`${bench.unread('L')} ${bench.unread('C')}`, 'R-1,R-2 ');
      bench.stuck.clear();
      end();
      await wait(5 * TYPING_MS);
      assert.equal(seen(bench.typed), 'C one|C two|L WHOLE|L second', 'late, but not lost');
    } finally {
      end();
    }
  });
});
