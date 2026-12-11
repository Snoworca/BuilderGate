// @req FR-MCP-034: a message for a Claude Code session reaches its main conversation, not a subagent view.
// Screens are the bottom rows Claude Code 2.1.346 drew in a node-pty run (#430), with the status line made generic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextReturnKey, readClaudeSubagentView } from './claudeSubagentView.js';
import { createHeldMessages, createMainConversationGate, type ReturnKey } from './mainConversationDelivery.js';

const RULE = '────────────────────────────────────────────────────────────';
const agentRule = (name: string) => RULE.slice(0, 50) + ' @' + name + ' ─';
const STATUS = '  project | Haiku 5.5 | ctx:35%';

/** The main conversation while two teammates run. */
const MAIN = [
  RULE,
  '❯ ',
  RULE,
  STATUS,
  '  ⏵⏵ auto mode on · 2 background tasks · ← 2 agents · ↓ to manage',
  '',
  '  ● main',
  '  ◯ sleep-180  Sleep 180 seconds                     idle',
  '  ◯ busy       Busy ping for 300 counts              26s · ↓ 54.2k tokens',
].join('\n');

/** Viewing @busy right after entering it: the panel cursor is on its row. */
const VIEW_PANEL_ON_AGENT = [
  agentRule('busy'),
  '❯ Message @busy…',
  RULE,
  STATUS,
  '  ↑/↓ to select · ctrl+x ctrl+k to stop all agents',
  '',
  '  ◯ main',
  '  ◯ sleep-180  Sleep 180 seconds                     idle',
  '❯ ● busy       Busy ping for 300 counts              52s · ↓ 54.2k tokens',
].join('\n');

/** Viewing @busy with text in the input and the focus in it: no panel cursor. */
const VIEW_INPUT = [
  agentRule('busy'),
  '❯ [from: test] hello main',
  RULE,
  STATUS,
  '  ⏵⏵ auto mode on · 2 background tasks',
  '',
  '  ◯ main',
  '  ◯ sleep-180  Sleep 180 seconds                     idle',
  '  ● busy       Busy ping for 300 counts              1m 6s · ↓ 54.2k tokens',
].join('\n');

/** Viewing @busy with the panel cursor on main, before Enter. */
const VIEW_PANEL_ON_MAIN = [
  agentRule('busy'),
  '❯ Message @busy…',
  RULE,
  STATUS,
  '  ↑/↓ to select · enter to view',
  '',
  '❯ ◯ main',
  '  ◯ sleep-180  Sleep 180 seconds                     idle',
  '  ● busy       Busy ping for 300 counts              1m 30s · ↓ 54.2k tokens',
].join('\n');

/** Back in the main conversation with the focus still in the panel (rows drawn one column off). */
const RETURNED = [
  RULE,
  '❯ ',
  RULE,
  STATUS,
  '  ↑/↓ to select',
  '',
  ' ● main',
  '  ◯ sleep-180  Sleep 180 seconds                     idle',
  ' ◯ busy       Busy ping for 300 counts              1m 34s · ↓ 54.2k tokens · 1 queued',
].join('\n');

/** A two-line draft in a subagent view. */
const VIEW_MULTILINE = [agentRule('busy'), '❯ first line', '  second line', RULE, STATUS, '', '  ◯ main', '  ● busy  Busy'].join('\n');

const SHELL = 'PS C:\\work> npm test\n\n> project@1.0.0 test\nPS C:\\work> ';
/** A dialog over the prompt: no input box to read. */
const DIALOG = ['Background this session?', '  1 team will be stopped.', '❯ 1. Background anyway', '  2. Stay'].join('\n');

test('FR-MCP-034 AC-1: a rule line naming @agent above the prompt reads as a subagent view', () => {
  for (const screen of [VIEW_PANEL_ON_AGENT, VIEW_INPUT, VIEW_PANEL_ON_MAIN, VIEW_MULTILINE]) {
    const view = readClaudeSubagentView(screen);
    assert.equal(view.view, 'subagent');
    assert.equal(view.agent, 'busy');
  }
});

test('FR-MCP-034 AC-5: the main conversation, a shell and a dialog are not a subagent view', () => {
  assert.equal(readClaudeSubagentView(MAIN).view, 'main');
  assert.equal(readClaudeSubagentView(RETURNED).view, 'main');
  // Full-screen (alternate buffer) after Enter on main: the panel keeps the focus, its cursor on main.
  assert.equal(readClaudeSubagentView([RULE, '❯ ', RULE, STATUS, '  ↑/↓ to select', '', '❯ ● main', '  ◯ busy  Run 300-second ping'].join('\n')).view, 'main');
  assert.equal(readClaudeSubagentView(SHELL).view, 'unknown');
  assert.equal(readClaudeSubagentView(DIALOG).view, 'unknown');
  assert.equal(readClaudeSubagentView('').view, 'unknown');
  // A rule naming an agent that is not right above a prompt (an answer quoting one) is not the input box.
  assert.equal(readClaudeSubagentView([agentRule('x'), 'quoted text', RULE, '❯ ', RULE].join('\n')).view, 'main');
});

test('FR-MCP-034 AC-2 AC-6: the next key walks the panel cursor to main and presses Enter only there', () => {
  assert.equal(nextReturnKey(readClaudeSubagentView(VIEW_INPUT)), 'down', 'focus in the input: go down into the panel');
  assert.equal(nextReturnKey(readClaudeSubagentView(VIEW_PANEL_ON_AGENT)), 'up', 'cursor below main: go up');
  assert.equal(nextReturnKey(readClaudeSubagentView(VIEW_PANEL_ON_MAIN)), 'enter', 'cursor on main: Enter');
  assert.equal(nextReturnKey(readClaudeSubagentView(MAIN)), null, 'already in the main conversation');
  assert.equal(nextReturnKey(readClaudeSubagentView(SHELL)), null, 'not a Claude Code screen');
  const noMainRow = [agentRule('busy'), '❯ Message @busy…', RULE, STATUS, '', '❯ ● busy  Busy'].join('\n');
  assert.equal(nextReturnKey(readClaudeSubagentView(noMainRow)), null, 'no main row to go to');
});

/** A fake session: each key moves through the screens a real Claude Code drew; every key is recorded. */
function fakeSession(script: Record<string, Partial<Record<ReturnKey, string>>>, start: string) {
  let screen = start;
  const keys: ReturnKey[] = [];
  return {
    keys,
    set: (next: string) => { screen = next; },
    readScreen: async () => screen,
    pressKey: async (_sessionId: string, key: ReturnKey) => {
      keys.push(key);
      const next = script[screen]?.[key];
      if (next !== undefined) screen = next;
      return true;
    },
  };
}

const NAVIGATION = {
  [VIEW_INPUT]: { down: VIEW_PANEL_ON_MAIN },
  [VIEW_PANEL_ON_AGENT]: { up: VIEW_PANEL_ON_MAIN },
  [VIEW_PANEL_ON_MAIN]: { enter: RETURNED },
};

test('FR-MCP-034 AC-2: from a subagent view the gate returns to the main conversation, then reports ready', async () => {
  for (const [start, expected] of [[VIEW_INPUT, ['down', 'enter']], [VIEW_PANEL_ON_AGENT, ['up', 'enter']]] as const) {
    const session = fakeSession(NAVIGATION, start);
    const gate = createMainConversationGate({ readScreen: session.readScreen, pressKey: session.pressKey, sleep: async () => undefined });
    assert.equal(await gate.prepare('s-1'), 'ready');
    assert.deepEqual(session.keys, expected);
  }
});

test('FR-MCP-034 AC-5: the main conversation or another program goes through with no key pressed', async () => {
  for (const start of [MAIN, SHELL, DIALOG]) {
    const session = fakeSession({}, start);
    const gate = createMainConversationGate({ readScreen: session.readScreen, pressKey: session.pressKey, sleep: async () => undefined });
    assert.equal(await gate.prepare('s-1'), 'ready');
    assert.deepEqual(session.keys, []);
  }
  const gone = createMainConversationGate({ readScreen: async () => null, pressKey: async () => true, sleep: async () => undefined });
  assert.equal(await gone.prepare('s-1'), 'ready', 'no screen to read: deliver as before');
});

test('FR-MCP-034 AC-3 AC-6: a view that does not come back within 8 keys is held, and only Up, Down and Enter are pressed', async () => {
  const stuck = fakeSession({}, VIEW_INPUT);
  const gate = createMainConversationGate({ readScreen: stuck.readScreen, pressKey: stuck.pressKey, sleep: async () => undefined });
  assert.equal(await gate.prepare('s-1'), 'hold');
  assert.equal(stuck.keys.length, 8);
  assert.ok(stuck.keys.every((key) => key === 'up' || key === 'down' || key === 'enter'));
  // A screen the gate cannot read halfway, or a refused key, also holds.
  const dialog = fakeSession({ [VIEW_INPUT]: { down: DIALOG } }, VIEW_INPUT);
  assert.equal(await createMainConversationGate({ readScreen: dialog.readScreen, pressKey: dialog.pressKey, sleep: async () => undefined }).prepare('s-1'), 'hold');
  assert.deepEqual(dialog.keys, ['down']);
  const refused = createMainConversationGate({ readScreen: async () => VIEW_INPUT, pressKey: async () => false, sleep: async () => undefined });
  assert.equal(await refused.prepare('s-1'), 'hold');
});

test('FR-MCP-034 AC-4: held messages wait while the view stays, then go in order once the main conversation shows', async () => {
  let screen = VIEW_INPUT;
  const sent: string[] = [];
  const held = createHeldMessages({ probe: async () => ({ alive: true, screen }), log: () => undefined });
  held.hold('K', async () => { sent.push('first'); });
  assert.equal(held.isHolding('K'), true);
  held.hold('K', async () => { sent.push('second'); });
  assert.equal(held.isHolding('other'), false);
  await held.tick();
  assert.deepEqual(sent, [], 'still in the subagent view');
  screen = DIALOG;
  await held.tick();
  assert.deepEqual(sent, [], 'a screen it cannot read is not the main conversation');
  screen = MAIN;
  await held.tick();
  assert.deepEqual(sent, ['first', 'second']);
  assert.equal(held.isHolding('K'), false);
});

test('FR-MCP-034 AC-4: held messages of a session that ended are dropped with a log line', async () => {
  const lines: string[] = [];
  const sent: string[] = [];
  const held = createHeldMessages({ probe: async () => ({ alive: false, screen: null }), log: (line) => lines.push(line) });
  held.hold('K', async () => { sent.push('x'); });
  await held.tick();
  assert.deepEqual(sent, []);
  assert.equal(held.isHolding('K'), false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /K/);
});
