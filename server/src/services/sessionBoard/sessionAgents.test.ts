// FR-MSG-004 AC-1 AC-6, FR-LOOP-008 AC-11, FR-TGS-002 AC-7: what index.ts asks before anything is typed into a tab, and what it shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onUserEnter, SessionAgents, type AgentTab } from './sessionAgents.js';
import type { SessionFront, TerminalRef } from './sessionFront.js';

const TAB: AgentTab = { sessionId: 's', agentKind: 'claude', agentStatus: 'ready', lastSeenAt: '2026-12-24T00:00:00.000Z' };

function bench({ restored = true } = {}) {
  const h = {
    now: Date.parse('2026-12-24T01:00:00.000Z'), live: true, shell: 'powershell.exe',
    typing: { is: 'shell', agent: null } as SessionFront | undefined, shown: undefined as SessionFront | undefined,
    anew: [] as string[], foreground: null as 'claude' | null,
    asked: [] as Array<{ how: 'typing' | 'showing'; at: TerminalRef }>,
  };
  const agents = new SessionAgents({
    front: {
      readForTyping: (at) => { h.asked.push({ how: 'typing', at }); return h.typing; },
      read: (at) => { h.asked.push({ how: 'showing', at }); return h.shown; },
      askAnew: (id) => { h.anew.push(id); },
      commandLine: (_id, line) => line,
    },
    sessions: {
      hasSession: () => h.live, getSession: () => ({ status: 'idle' }), getCwdFilePath: () => null, getSessionLaunchCommand: () => h.shell,
      getAgentRuntimeInfo: () => ({ foregroundAppId: h.foreground, runningCommand: null, ptyPid: 7 }),
    },
    platform: 'win32', now: () => h.now,
  });
  if (restored) agents.restored();
  return { h, agents };
}

test('FR-MSG-004 AC-1 FR-LOOP-008 AC-11: to type, the terminal is looked at afresh; a list looks at what is known', () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  assert.equal(agents.forTyping(TAB), 'none');
  h.typing = { is: 'program', agent: 'claude' };
  h.shown = { is: 'shell', agent: null };
  assert.equal(agents.forTyping(TAB), 'here');
  assert.equal(agents.shown(TAB), null);
  h.typing = { is: 'looking', agent: null };
  assert.equal(agents.forTyping(TAB), 'looking');
  assert.deepEqual(h.asked.map(({ how }) => how), ['typing', 'typing', 'showing', 'typing']);
  h.shell = 'C:\\Windows\\System32\\wsl.exe';
  agents.forTyping({ ...TAB, currentSessionId: 'later', agentProgram: 'gem' });
  assert.deepEqual(h.asked.at(-1)!.at, { pid: 7, id: 'later', inWsl: true, programs: ['gem', 'claude'], soon: false });
});

test('FR-MSG-004 AC-6: until two minutes after the tabs were restored an agent may still come back, also into a tab whose shell has ended', () => {
  const { h, agents } = bench({ restored: false });
  h.now += 60 * 60_000;
  assert.deepEqual([agents.mayReturn(), agents.forTyping(TAB)], [true, 'awaited'], 'the restore has not run');
  agents.restored();
  h.live = false;
  h.now += 119_000;
  assert.equal(agents.forTyping(TAB), 'awaited');
  h.now += 1000;
  assert.deepEqual([agents.mayReturn(), agents.forTyping(TAB), agents.shown(TAB)], [false, 'none', null]);
  assert.deepEqual(h.asked.map(({ at }) => at.soon), [true], 'no look into an ended shell');
});

test('FR-MCP-002 AC-11: a message is kept out of a shell or another program only when that is known; what cannot be told lets it through', async () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  const slept: number[] = [];
  let onSleep = () => {};
  const isAway = (tab: AgentTab = TAB, askedAt = h.now) => agents.isAway(tab, askedAt, async (ms) => { slept.push(ms); h.now += ms; onSleep(); });
  const other = { ...TAB, agentKind: undefined };
  assert.equal(await isAway(), true, 'the shell is in front');
  for (const [front, tab, away] of [
    [{ is: 'shell', agent: null }, { ...TAB, agentStatus: 'starting', lastSeenAt: new Date(h.now).toISOString() }, false],
    [{ is: 'program', agent: null }, other, false],
    [{ is: 'program', agent: null, editor: true }, other, true],
    [{ is: 'program', agent: null, editor: true }, TAB, true],
    [{ is: 'program', agent: null }, TAB, false],
    [{ is: 'program', agent: 'claude' }, TAB, false],
    [{ is: 'relay', agent: null }, other, false],
    [undefined, other, false],
  ] as const) {
    h.typing = front;
    assert.equal(await isAway(tab), away, JSON.stringify([front, tab.agentKind]));
  }
  h.typing = { is: 'looking', agent: null };
  h.foreground = 'claude';
  assert.deepEqual([await isAway(), slept.length], [false, 0], 'an agent on the screen needs no look');
  h.foreground = null;
  onSleep = () => { if (slept.length === 3) h.typing = { is: 'shell', agent: null }; };
  h.anew.length = 0;
  assert.deepEqual([await isAway(), slept.length, h.anew.length], [true, 3, 1]);
  h.typing = { is: 'looking', agent: null };
  slept.length = 0;
  onSleep = () => {};
  assert.equal(await isAway(), false, 'the look did not end');
  assert.equal(slept.reduce((sum, ms) => sum + ms, 0), 10_000);
  slept.length = 0;
  assert.equal(await isAway(TAB, h.now - 9_500), false, 'the time runs from when the message came');
  assert.equal(slept.reduce((sum, ms) => sum + ms, 0), 500);
  h.live = false;
  assert.equal(await isAway(), false, 'the gateway says that the session has ended');
  h.live = true;
  h.typing = { is: 'shell', agent: null };
  agents.restored();
  assert.equal(await isAway(), false, 'its agent may still come back');
});

test('FR-LOOP-008 AC-7: an agent that is just starting is shown so, until it was seen once', () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  const tab = { ...TAB, agentStatus: 'starting', lastSeenAt: new Date(h.now).toISOString() };
  assert.deepEqual(agents.shown(tab), { kind: 'claude', status: 'starting' });
  h.shown = { is: 'program', agent: 'claude' };
  assert.equal(agents.shown(tab)?.kind, 'claude');
  h.shown = { is: 'shell', agent: null };
  assert.equal(agents.shown(tab), null);
});

test('FR-MSG-004 AC-1: a line that a person enters in the browser is told too, other keys and refused input are not', () => {
  const told: string[] = [];
  const written: string[] = [];
  const sessions = { writeInputDetailed: (id: string, input: string) => { written.push(input); return id === 'gone' ? { ok: false as const, denialReason: 'session-gone' as const } : { ok: true as const }; } };
  onUserEnter(sessions, (id) => told.push(id));
  for (const input of ['/', 'exit', '\x1b[A', '\r', 'ls\n']) assert.deepEqual(sessions.writeInputDetailed('s', input), { ok: true });
  assert.equal(sessions.writeInputDetailed('gone', '\r').ok, false);
  assert.deepEqual([told, written.length], [['s', 's'], 6]);
  assert.match(readFileSync(new URL('../../index.ts', import.meta.url), 'utf8'), /onUserEnter\(sessionManager, \(sessionId\) => sessionFront\.typed\(sessionId\)\);/);
});

test('FR-MSG-004 AC-1 FR-LOOP-008 AC-11 FR-SBOARD-024 AC-6 FR-MCP-034 AC-4: rooms, loops, reports and held messages ask it, and what was typed is told', () => {
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  assert.equal(index.split('agentForTyping: sessionAgentForTyping,').length, 3, 'rooms and reports');
  assert.match(index, /agentIsThere: \(sessionKey\) => sessionAgentForTyping\(sessionKey\) === 'here',/);
  assert.match(index, /return tab \? sessionAgents\.forTyping\(tab\) : 'none';\n    \},\n    takesPaste:/, 'loops');
  assert.match(index, /autoRestore\(\);\n    sessionAgents\.restored\(\);/);
  assert.match(index, /agentIsAway: async \(sessionKey, askedAt\) => \{\n    const tab = .*\n    return tab !== undefined && sessionAgents\.isAway\(tab, askedAt\);/, 'messages between agents');
  assert.equal(index.split('sessionFront.typed(').length, 5, 'pastes, MCP deliveries, loops and what a person enters');
});
