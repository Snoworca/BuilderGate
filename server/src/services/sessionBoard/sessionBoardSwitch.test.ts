// FR-SBOARD-024: turning the session board off and on while the server runs, over a real sessions.db.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OpenTab } from './agentDesk.js';
import { GatewayLines } from './reportRouting.js';
import { SESSION_BOARD_OFF, type SessionBoardFeature, type SessionBoardFeatureDeps } from './sessionBoardFeature.js';
import { createSessionBoardSwitch, SESSION_BOARD_SWITCHED_EVENT, type SessionBoardSwitch } from './sessionBoardSwitch.js';
import { QUIET_PORTS } from './testDesk.js';

interface Bench {
  board: SessionBoardSwitch;
  setting: { enabled: boolean };
  /** The board as the server sees it now. */
  now: () => SessionBoardFeature;
  /** ok or the code, at each change. */
  states: string[];
  sent: string[];
  listeners: Array<(change: { sessionKey: string; cwd: string }) => void>;
  ticking: Set<symbol>;
  looked: string[];
  tabs: OpenTab[];
  typed: string[];
  terminal: { busy: boolean; answer: () => Promise<'typed' | 'refused'> };
  file: string;
}

const stateOf = (feature: SessionBoardFeature) => (feature.ok ? 'ok' : feature.code);
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function withSwitch(enabled: boolean, run: (bench: Bench) => Promise<void>) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-board-switch-'));
  const setting = { enabled };
  const states: string[] = [];
  const sent: string[] = [];
  const listeners: Bench['listeners'] = [];
  const ticking = new Set<symbol>();
  const looked: string[] = [];
  const typed: string[] = [];
  const terminal: Bench['terminal'] = { busy: false, answer: async () => 'typed' };
  const tabs: OpenTab[] = [{ id: 't-L', sessionKey: 'L', workspaceId: 'w1', name: 'lead' }, { id: 't-W', sessionKey: 'W', workspaceId: 'w1', name: 'worker' }];
  let current: SessionBoardFeature = SESSION_BOARD_OFF;
  const deps: SessionBoardFeatureDeps = {
    cwd,
    sessions: () => { looked.push('sessions'); return [{ sessionKey: 'W', tabId: 't-W', name: 'worker', workspaceId: 'w1', workspaceName: 'One', cwd: '/w', agent: true, running: false, awaitingInput: false }]; },
    tabs: () => tabs,
    onTabCwdChanged: (listener) => { listeners.push(listener); },
    agents: {
      ...QUIET_PORTS,
      roles: { leadSessionKey: () => 'L', coordinatorsOf: () => [] },
      holdReasons: () => (terminal.busy ? ['SESSION_BUSY'] : []),
      deliver: async (to, text) => {
        const outcome = await terminal.answer();
        if (outcome === 'typed') typed.push(`${to} ${text}`);
        return outcome;
      },
    },
    decisions: () => new Map(),
    broadcast: (type) => { sent.push(type); },
    screen: async () => { looked.push('screen'); return null; },
    lookup: async () => { looked.push('repository'); return null; },
    scheduler: { every: () => { const tick = Symbol('tick'); ticking.add(tick); return { stop: () => { ticking.delete(tick); } }; } },
    pokeDelayMs: 0,
  };
  const board = createSessionBoardSwitch({
    ...deps, gatewayLines: new GatewayLines(), enabled: () => setting.enabled,
    changed: (feature) => { current = feature; states.push(stateOf(feature)); },
  });
  try {
    await run({ board, setting, now: () => current, states, sent, listeners, ticking, looked, tabs, typed, terminal, file: path.join(cwd, 'data', 'sessions.db') });
  } finally {
    await board.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
}

const deskOf = ({ now }: Bench) => {
  const feature = now();
  if (!feature.ok) throw new Error(feature.code);
  return feature.desk;
};
const held = (bench: Bench, prompt: string) => deskOf(bench).agents.takeMessage({ sender: 'W', recipient: 'L', prompt, tag: undefined, raw: prompt, submit: true });

test('FR-SBOARD-024 AC-2 a server that starts with the board off opens no file and looks at nothing', async () => {
  await withSwitch(false, async (bench) => {
    await bench.board.follow();
    for (const listener of bench.listeners) listener({ sessionKey: 'W', cwd: '/w' });
    await settle();
    assert.equal(`${stateOf(bench.now())} ${existsSync(bench.file)} ${bench.looked.length} ${bench.ticking.size}`, 'SESSION_BOARD_DISABLED false 0 0');
  });
});

test('FR-SBOARD-024 AC-2 turned off, the file is closed and nothing is looked at any more', async () => {
  await withSwitch(true, async (bench) => {
    await bench.board.follow();
    await settle();
    const running = bench.now();
    assert.equal(running.ok, true);
    bench.setting.enabled = false;
    await bench.board.follow();
    const [looks, bytes] = [bench.looked.length, readFileSync(bench.file).length];
    if (running.ok) running.poke();
    for (const listener of bench.listeners) listener({ sessionKey: 'W', cwd: bench.file });
    await settle();
    assert.equal(`${stateOf(bench.now())} ${bench.looked.length - looks} ${bench.ticking.size} ${readFileSync(bench.file).length - bytes}`, 'SESSION_BOARD_DISABLED 0 0 0');
    assert.throws(() => running.ok && running.desk.projects(), /not open/);
  });
});

test('FR-SBOARD-024 AC-7 every change is told to the browsers, and nothing piles up over many of them', async () => {
  await withSwitch(true, async (bench) => {
    await bench.board.follow();
    const ticks = bench.ticking.size;
    for (let i = 0; i < 3; i += 1) {
      for (const enabled of [false, true]) {
        bench.setting.enabled = enabled;
        await bench.board.follow();
      }
    }
    assert.equal(bench.states.join(), 'ok,SESSION_BOARD_DISABLED,ok,SESSION_BOARD_DISABLED,ok,SESSION_BOARD_DISABLED,ok');
    assert.equal(bench.sent.filter((type) => type === SESSION_BOARD_SWITCHED_EVENT).length, 7);
    assert.equal(`${bench.listeners.length} ${bench.ticking.size - ticks}`, '1 0');
  });
});

test('FR-SBOARD-024 AC-8 turned on again, the fields, the history and the inbox are as they were', async () => {
  await withSwitch(true, async (bench) => {
    await bench.board.follow();
    deskOf(bench).write('W', { source: 'user', sessionKey: null }, { project: 'P', duty: 'd', goal: 'g', userMemo: 'memo', progress: { state: 'review', summary: 's' } });
    held(bench, 'hello')!.settle('unentered');
    const shown = () => {
      const desk = deskOf(bench);
      const history = desk.history('W', undefined);
      return JSON.stringify([desk.browserGet('W'), history, desk.agents.listReports('L', 'all', 9)]);
    };
    const before = shown();
    assert.equal(before.includes('memo') && before.includes('hello'), true);
    bench.setting.enabled = false;
    await bench.board.follow();
    bench.setting.enabled = true;
    await bench.board.follow();
    assert.equal(shown(), before);
  });
});

test('FR-SBOARD-024 AC-6 turned off, the waiting reports are typed whole before the file closes; one the terminal refuses is unread afterwards', async () => {
  await withSwitch(true, async (bench) => {
    await bench.board.follow();
    bench.terminal.busy = true;
    const long = 'long '.repeat(200).trim();
    held(bench, long);
    held(bench, 'refused');
    let calls = 0;
    bench.terminal.answer = async () => { await settle(); calls += 1; return calls === 1 ? 'typed' : 'refused'; };
    bench.setting.enabled = false;
    await bench.board.follow();
    assert.equal(bench.typed.join('|'), `L ${long}`);
    bench.setting.enabled = true;
    await bench.board.follow();
    assert.equal(deskOf(bench).agents.listReports('L', 'unread', 9).reports.map((report) => report.summary).join(), 'refused');
  });
});

test('FR-SBOARD-024 AC-6 stopping the server types nothing: the reports wait in the inbox', async () => {
  await withSwitch(true, async (bench) => {
    await bench.board.follow();
    bench.terminal.busy = true;
    held(bench, 'hello');
    await bench.board.stop();
    await bench.board.follow();
    assert.equal(`${bench.typed.length} ${bench.states.join()}`, '0 ok');
  });
});

test('FR-SBOARD-024 AC-10 quick changes run one after the other and end at the last value', async () => {
  await withSwitch(true, async (bench) => {
    await bench.board.follow();
    bench.terminal.busy = true;
    held(bench, 'hello');
    let finish = () => {};
    bench.terminal.answer = () => new Promise((resolve) => { finish = () => resolve('typed'); });
    const turns: Array<Promise<void>> = [];
    bench.setting.enabled = false;
    turns.push(bench.board.follow());
    await settle();
    bench.setting.enabled = true;
    turns.push(bench.board.follow());
    await settle();
    assert.equal(bench.states.join(), 'ok,SESSION_BOARD_DISABLED', 'the first board is still closing');
    finish();
    await Promise.all(turns);
    assert.equal(bench.states.join(), 'ok,SESSION_BOARD_DISABLED,ok');
    for (const enabled of [false, true, false]) {
      bench.setting.enabled = enabled;
      turns.push(bench.board.follow());
    }
    await Promise.all(turns);
    assert.equal(stateOf(bench.now()), 'SESSION_BOARD_DISABLED');
  });
});

test('FR-SBOARD-024 AC-10 a file that cannot be opened when the board is turned on leaves it unavailable, and the next time it may work', async () => {
  await withSwitch(false, async (bench) => {
    mkdirSync(path.dirname(bench.file));
    writeFileSync(bench.file, 'not a database, not a database, not a database');
    bench.setting.enabled = true;
    await bench.board.follow();
    assert.equal(`${stateOf(bench.now())} ${bench.setting.enabled}`, 'SESSION_BOARD_UNAVAILABLE true');
    bench.setting.enabled = false;
    await bench.board.follow();
    rmSync(bench.file);
    bench.setting.enabled = true;
    await bench.board.follow();
    assert.equal(bench.states.join(), 'SESSION_BOARD_UNAVAILABLE,SESSION_BOARD_DISABLED,ok');
  });
});
