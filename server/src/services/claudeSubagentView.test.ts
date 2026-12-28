// @req FR-MCP-034: a message for a Claude Code session reaches its main conversation, not a subagent view.
// Screens are the bottom rows Claude Code 2.1.346 drew in a node-pty run (#430), with the status line made generic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextReturnKey, readClaudeSubagentView } from './claudeSubagentView.js';
import { createHeldMessages, createMainConversationGate, createSessionLocks, createSubagentAwareDelivery, type ReturnKey } from './mainConversationDelivery.js';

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

test('FR-MCP-034 AC-1 AC-2: a background agent started without a name, its task in the rule, reads as a subagent view and walks back to main', () => {
  // Drawn by Claude Code 2.1.346 on a dev server (#430 live check): no "@name" in the rule, the panel shows the agent.
  const unnamed = [
    RULE.slice(0, 40) + ' sleep 240 background wait ─',
    '❯ Message @haiku-max…',
    RULE,
    STATUS,
    '  ↑/↓ to select',
    '',
    '  ◯ main',
    '❯ ● haiku-max  sleep 240 in a shell                   39s · ↑ 35.9k tokens',
  ].join('\n');
  const view = readClaudeSubagentView(unnamed);
  assert.equal(view.view, 'subagent');
  assert.equal(view.agent, 'haiku-max');
  assert.equal(nextReturnKey(view), 'up');
  // With a draft in its input and no panel to read, the empty-prompt sign is gone but the shown row still decides.
  assert.equal(readClaudeSubagentView(unnamed.replace('❯ Message @haiku-max…', '❯ a draft')).view, 'subagent');
  // No panel at all: the empty prompt addressed to an agent still marks the view.
  assert.equal(readClaudeSubagentView([RULE.slice(0, 40) + ' sleep 240 background wait ─', '❯ Message @haiku-max…', RULE, STATUS].join('\n')).view, 'subagent');
  // The main conversation with a labelled rule stays main.
  assert.equal(readClaudeSubagentView([RULE.slice(0, 40) + ' some label ─', '❯ ', RULE, STATUS, '', '  ● main', '  ◯ haiku-max  idle'].join('\n')).view, 'main');
});

test('FR-MCP-034 AC-1 AC-5: a status line that starts with "●" is not read as the panel', () => {
  const bulletStatus = (name: string) => '  ● ' + name + ' | Haiku 5.5 | ctx:35%';
  assert.equal(readClaudeSubagentView(VIEW_INPUT.replace(STATUS, bulletStatus('main'))).view, 'subagent');
  assert.equal(readClaudeSubagentView(MAIN.replace(STATUS, bulletStatus('feat/x'))).view, 'main');
  assert.equal(nextReturnKey(readClaudeSubagentView(VIEW_PANEL_ON_AGENT.replace(STATUS, bulletStatus('main')))), 'up');
});

test('FR-MCP-034 AC-2: after a key the gate waits for the key to land before it trusts a redrawn screen', async () => {
  const waits: number[] = [];
  const session = fakeSession(NAVIGATION, VIEW_PANEL_ON_AGENT);
  const gate = createMainConversationGate({ readScreen: session.readScreen, pressKey: session.pressKey, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(await gate.prepare('s-1'), 'ready');
  assert.ok(waits.length > 0 && waits[0] >= 400, waits.join(','));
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

test('FR-MCP-034 AC-3 AC-6: a screen that does not redraw after a key holds at once, so no key is pressed on a stale read', async () => {
  const stuck = fakeSession({}, VIEW_INPUT);
  const gate = createMainConversationGate({ readScreen: stuck.readScreen, pressKey: stuck.pressKey, sleep: async () => undefined });
  assert.equal(await gate.prepare('s-1'), 'hold');
  assert.deepEqual(stuck.keys, ['down']);
  // A screen the gate cannot read halfway, or a refused key, also holds.
  const dialog = fakeSession({ [VIEW_INPUT]: { down: DIALOG } }, VIEW_INPUT);
  assert.equal(await createMainConversationGate({ readScreen: dialog.readScreen, pressKey: dialog.pressKey, sleep: async () => undefined }).prepare('s-1'), 'hold');
  assert.deepEqual(dialog.keys, ['down']);
  const refused = createMainConversationGate({ readScreen: async () => VIEW_INPUT, pressKey: async () => false, sleep: async () => undefined });
  assert.equal(await refused.prepare('s-1'), 'hold');
});

test('FR-MCP-034 AC-3 AC-6: a view that keeps redrawing without reaching main is held after 8 keys of Up, Down and Enter only', async () => {
  // Every Up lands back on the agent row, drawn a little differently each time.
  let frame = 0;
  const keys: ReturnKey[] = [];
  const gate = createMainConversationGate({
    readScreen: async () => VIEW_PANEL_ON_AGENT + '\n' + ' '.repeat(frame) + '.',
    pressKey: async (_sessionId, key) => { keys.push(key); frame += 1; return true; },
    sleep: async () => undefined,
  });
  assert.equal(await gate.prepare('s-1'), 'hold');
  assert.equal(keys.length, 8);
  assert.ok(keys.every((key) => key === 'up' || key === 'down' || key === 'enter'));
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

test('FR-MCP-034 AC-4: a held message is not typed into the shell an ended agent left, though its last screen still shows the main conversation', async () => {
  let there = false;
  const sent: string[] = [];
  const held = createHeldMessages({ probe: async () => ({ alive: true, screen: MAIN }), agentIsThere: () => there, log: () => undefined });
  held.hold('K', async () => { sent.push('first'); });
  await held.tick();
  assert.deepEqual([sent, held.isHolding('K')], [[], true]);
  there = true;
  await held.tick();
  assert.deepEqual(sent, ['first']);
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

/**
 * A session as a real terminal behaves: a key changes the program's state at once and the screen shows it a few ms
 * later. Each key is recorded with the row the program's cursor was really on when it arrived.
 */
function laggingSession(start: string) {
  let state = start;
  let screen = start;
  const pressed: string[] = [];
  const cursorRow = () => {
    const view = readClaudeSubagentView(state);
    return view.view === 'main' ? 'main-input' : view.panel.find((row) => row.cursor)?.name ?? 'input';
  };
  return {
    pressed,
    readScreen: async () => screen,
    pressKey: async (_sessionId: string, key: ReturnKey) => {
      pressed.push(key + '@' + cursorRow());
      const next = (NAVIGATION as Record<string, Partial<Record<ReturnKey, string>>>)[state]?.[key];
      if (next !== undefined) {
        state = next;
        setTimeout(() => { screen = next; }, 5);
      }
      return true;
    },
  };
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 2)));

test('FR-MCP-034 AC-2 AC-4 AC-6: two messages sent at once to a session in a subagent view go one at a time: Enter only on main, in order', async () => {
  const session = laggingSession(VIEW_PANEL_ON_AGENT);
  const typed: string[] = [];
  const exclusive = createSessionLocks();
  const held = createHeldMessages({ probe: async () => ({ alive: true, screen: await session.readScreen() }), log: () => undefined, exclusive });
  const deliver = createSubagentAwareDelivery({
    gate: createMainConversationGate({ readScreen: session.readScreen, pressKey: session.pressKey, sleep: realSleep }),
    held,
    exclusive,
    sessionIdOf: () => 's-1',
    deliverNow: async (delivery) => { typed.push(String(delivery.prompt) + '@' + readClaudeSubagentView(await session.readScreen()).view); return { ok: true }; },
  });
  const message = (prompt: string) => ({ source: 'mcp-message-send', deliveryMode: 'submit', sessionKey: 'K', prompt });
  const answers = await Promise.all([deliver(message('one')), deliver(message('two'))]);
  assert.deepEqual(answers.map((answer) => answer.ok), [true, true]);
  assert.deepEqual(typed, ['one@main', 'two@main']);
  assert.ok(session.pressed.every((key) => !key.startsWith('enter') || key === 'enter@main'), session.pressed.join(','));
});

test('FR-MCP-034 AC-3 AC-4: behind a held message a later one is held too, and both go in order once main shows', async () => {
  let screen = VIEW_INPUT;
  const typed: string[] = [];
  const exclusive = createSessionLocks();
  const held = createHeldMessages({ probe: async () => ({ alive: true, screen }), log: () => undefined, exclusive });
  const prepared: string[] = [];
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async (sessionId) => { prepared.push(sessionId); return 'hold'; } },
    held,
    exclusive,
    sessionIdOf: () => 's-1',
    deliverNow: async (delivery) => { typed.push(String(delivery.prompt)); return { ok: true }; },
  });
  const message = (prompt: string) => ({ source: 'mcp-message-send', deliveryMode: 'submit', sessionKey: 'K', prompt });
  const first = await deliver(message('one'));
  assert.equal(first.status, 'held');
  assert.equal(first.code, 'TARGET_SUBAGENT_VIEW');
  const second = await deliver(message('two'));
  assert.equal(second.status, 'held');
  assert.equal(prepared.length, 1, 'the second is held behind the first without pressing keys');
  await held.tick();
  assert.deepEqual(typed, []);
  screen = MAIN;
  await held.tick();
  assert.deepEqual(typed, ['one', 'two']);
});

test('FR-MCP-034 AC-5: pastes, terminal.input, leader replies and an empty prompt go straight through without the gate', async () => {
  const typed: string[] = [];
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async () => { throw new Error('the gate must not run'); } },
    held: createHeldMessages({ probe: async () => ({ alive: true, screen: VIEW_INPUT }), log: () => undefined }),
    exclusive: createSessionLocks(),
    sessionIdOf: () => 's-1',
    deliverNow: async (delivery) => { typed.push(String(delivery.source) + '/' + String(delivery.deliveryMode)); return { ok: true }; },
  });
  await deliver({ source: 'mcp-message-send', deliveryMode: 'paste', sessionKey: 'K', prompt: 'x' });
  await deliver({ source: 'mcp-terminal-input', deliveryMode: 'submit', sessionKey: 'K', prompt: 'ls' });
  await deliver({ source: 'mcp-reply-to-leader', deliveryMode: 'submit', sessionKey: 'K', prompt: 'x' });
  await deliver({ source: 'mcp-message-send', deliveryMode: 'submit', sessionKey: 'K', prompt: '' });
  assert.deepEqual(typed, ['mcp-message-send/paste', 'mcp-terminal-input/submit', 'mcp-reply-to-leader/submit', 'mcp-message-send/submit']);
});

test('FR-MCP-002 AC-11: a message to an agent that is not in front is refused before any key, submitted or pasted; other deliveries are not asked about', async () => {
  const typed: string[] = [];
  const asked: string[] = [];
  let away: false | 'away' | 'returning' | 'starting' = 'away';
  const held = createHeldMessages({ probe: async () => ({ alive: true, screen: VIEW_INPUT }), log: () => undefined });
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async () => { if (away) throw new Error('no key may be pressed'); return 'ready'; } },
    held, exclusive: createSessionLocks(), sessionIdOf: () => 's-1',
    agentIsAway: async (sessionKey) => { asked.push(sessionKey); return away; },
    deliverNow: async (delivery) => { typed.push(`${delivery.source}/${delivery.deliveryMode}`); return { ok: true }; },
  });
  const agentMessages = ['mcp-message-send', 'mcp-reply-to-leader'].flatMap((source) => ['submit', 'paste'].map((deliveryMode) => ({ source, deliveryMode, sessionKey: 'K', prompt: 'x' })));
  for (const message of agentMessages) {
    const { message: text, ...answer } = await deliver(message);
    assert.deepEqual(answer, { ok: false, accepted: false, status: 'failed', code: 'AGENT_NOT_FOREGROUND' });
    assert.match(String(text), /not delivered/i);
  }
  assert.deepEqual([typed, held.size(), asked.length], [[], 0, 4]);
  for (const agentMayCome of ['returning', 'starting'] as const) {
    away = agentMayCome;
    const { message: _text, ...later } = await deliver(agentMessages[0]);
    assert.deepEqual(later, { ok: false, accepted: false, status: 'failed', code: 'AGENT_NOT_FOREGROUND', agentMayCome });
    asked.pop();
  }
  for (const source of ['mcp-terminal-input', undefined]) await deliver({ source, deliveryMode: 'submit', sessionKey: 'K', prompt: 'ls' });
  away = false;
  await deliver({ source: 'external-api', deliveryMode: 'submit', sessionKey: 'K', prompt: 'x' });
  assert.equal(asked.length, 4);
  for (const message of agentMessages) await deliver(message);
  assert.equal(typed.length, 7);
});

test('FR-MCP-002 AC-11: messages sent at once arrive in their order, whatever way they go, and each look counts from when its message came', async () => {
  const typed: string[] = [];
  const askedAt: number[] = [];
  const waits = [20, 1, 12, 1, 5];
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async () => 'ready' }, exclusive: createSessionLocks(), sessionIdOf: () => 's-1',
    held: createHeldMessages({ probe: async () => ({ alive: true, screen: VIEW_INPUT }), log: () => undefined }),
    agentIsAway: async (_sessionKey, at) => { askedAt.push(at); await new Promise((resolve) => setTimeout(resolve, waits.shift())); return false; },
    deliverNow: async (delivery) => { typed.push(String(delivery.prompt)); return { ok: true }; },
  });
  const sentAt = Date.now();
  const ways = [['mcp-reply-to-leader', 'submit'], ['mcp-message-send', 'paste'], ['mcp-message-send', 'submit'], ['mcp-reply-to-leader', 'paste'], ['mcp-reply-to-leader', 'submit']];
  const sent = ways.map(([source, deliveryMode], index) => deliver({ source, deliveryMode, sessionKey: 'K', prompt: String(index + 1) }));
  const lastSentAt = Date.now();
  await Promise.all(sent);
  assert.deepEqual(typed, ['1', '2', '3', '4', '5']);
  assert.ok(askedAt.length === 5 && askedAt.every((at) => at >= sentAt && at <= lastSentAt), askedAt.map((at) => at - sentAt).join());
});

test('IR-MCP-007 AC-1: an external API prompt waits for the main conversation like an agent message; its paste and keys do not', async () => {
  const typed: string[] = [];
  const exclusive = createSessionLocks();
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async () => 'hold' },
    held: createHeldMessages({ probe: async () => ({ alive: true, screen: VIEW_INPUT }), log: () => undefined, exclusive }),
    exclusive,
    sessionIdOf: () => 's-1',
    deliverNow: async (delivery) => { typed.push(String(delivery.prompt)); return { ok: true, status: 'delivered' }; },
  });
  const held = await deliver({ source: 'external-api', deliveryMode: 'submit', sessionKey: 'K', prompt: 'one' });
  assert.equal(held.status, 'held');
  await deliver({ source: 'external-api', deliveryMode: 'paste', sessionKey: 'K', prompt: 'two' });
  await deliver({ source: 'external-api', deliveryMode: 'submit', sessionKey: 'K', prompt: '', keys: [] });
  assert.deepEqual(typed, ['two', '']);
});

test('FR-MCP-034 AC-4: draining re-reads the screen before each held message and stops when the view comes back', async () => {
  let screen = MAIN;
  const typed: string[] = [];
  const held = createHeldMessages({ probe: async () => ({ alive: true, screen }), log: () => undefined });
  held.hold('K', async () => { typed.push('one'); screen = VIEW_INPUT; });
  held.hold('K', async () => { typed.push('two'); });
  await held.tick();
  assert.deepEqual(typed, ['one']);
  assert.equal(held.isHolding('K'), true);
  screen = MAIN;
  await held.tick();
  assert.deepEqual(typed, ['one', 'two']);
});

test('FR-MCP-034 AC-4: a session whose check throws does not stop the others', async () => {
  const typed: string[] = [];
  const lines: string[] = [];
  const held = createHeldMessages({
    probe: async (sessionKey) => { if (sessionKey === 'bad') throw new Error('no screen'); return { alive: true, screen: MAIN }; },
    log: (line) => lines.push(line),
  });
  held.hold('bad', async () => { typed.push('bad'); });
  held.hold('good', async () => { typed.push('good'); });
  await held.tick();
  assert.deepEqual(typed, ['good']);
  assert.equal(lines.length, 1);
});

test('FR-SBOARD-006 AC-8 FR-SBOARD-008 AC-6 AC-8 the board says what is typed for a line kept back, and hears whether it was', async () => {
  let screen = VIEW_INPUT;
  let answer: Record<string, unknown> = { ok: true };
  const typed: string[] = [];
  const heard: string[] = [];
  const held = createHeldMessages({ probe: async () => ({ alive: true, screen }), log: () => undefined });
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async () => 'hold' },
    held,
    exclusive: createSessionLocks(),
    sessionIdOf: () => 's-1',
    deliverNow: async (delivery) => { typed.push(String(delivery.prompt)); return answer; },
    heldLines: {
      textNow: (_key, line) => (line === 'read' ? null : line.toUpperCase()),
      done: (key, line, outcome) => { heard.push([key, line, outcome].join(' ')); },
    },
  });
  for (const prompt of ['one', 'read', 'two']) await deliver({ source: 'mcp-message-send', deliveryMode: 'submit', sessionKey: 'K', prompt });
  assert.equal(heard.length, 0);
  screen = MAIN;
  await held.tick();
  assert.equal(typed.join(), 'ONE,TWO');
  assert.equal(heard.join(), 'K one typed,K two typed');
  answer = { ok: false };
  screen = VIEW_INPUT;
  await deliver({ source: 'mcp-message-send', deliveryMode: 'submit', sessionKey: 'K', prompt: 'three' });
  screen = MAIN;
  await held.tick();
  assert.equal(heard.at(-1), 'K three refused');
  answer = { ok: false, textWritten: true };
  screen = VIEW_INPUT;
  await deliver({ source: 'mcp-message-send', deliveryMode: 'submit', sessionKey: 'K', prompt: 'four' });
  screen = MAIN;
  await held.tick();
  assert.equal(heard.at(-1), 'K four unentered', 'FR-SBOARD-008 AC-8');
});

test('SEC-MCP-007 AC-2: a webhook text is refused like an agent message when no agent is in front, and goes in otherwise', async () => {
  const typed: string[] = [];
  let away: false | 'away' = 'away';
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async () => { throw new Error('a paste passes no gate'); } },
    held: createHeldMessages({ probe: async () => ({ alive: true, screen: MAIN }), log: () => undefined }),
    exclusive: createSessionLocks(), sessionIdOf: () => 's-1',
    agentIsAway: async () => away,
    deliverNow: async (delivery) => { typed.push(String(delivery.prompt)); return { ok: true }; },
  });
  const webhook = { source: 'webhook', actor: { type: 'webhook', sessionKey: '0' }, deliveryMode: 'paste', sessionKey: 'K', prompt: 'x' };
  const refused = await deliver(webhook);
  assert.equal(refused.code, 'AGENT_NOT_FOREGROUND');
  assert.deepEqual(typed, []);
  away = false;
  assert.equal((await deliver(webhook)).ok, true);
  assert.deepEqual(typed, ['x']);
});
