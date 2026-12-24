// FR-SBOARD-001 AC-2 AC-4: when a tab counts as an agent session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentPresence, isAgentSession, isAgentStarting, isAgentUnsure, isPlainShell, presentAgent } from './agentPresence.js';

test('FR-SBOARD-001 AC-2 AC-4 an agent is there while it is seen in the foreground; a leftover registration is not one', () => {
  assert.equal(isAgentSession({ foregroundAppId: 'claude' }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'claude', agentStatus: 'busy' }), false, 'claude has ended, its shell is left');
  assert.equal(isAgentSession({ foregroundAppId: null }), false);
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'terminal', agentStatus: 'busy' }), false);
});

test('FR-SBOARD-001 AC-1 an agent of a kind the screen detection does not know counts by its registration while a program is in front, also when it failed', () => {
  const front = { is: 'program', agent: 'gemini' } as const;
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'gemini', agentStatus: 'busy', front }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'gemini', agentStatus: 'busy', front: { ...front, agent: null } }), false, 'another program');
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'gemini', agentStatus: 'failed', front }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'gemini', agentStatus: 'completed', front }), false);
});

test('FR-TGS-002 AC-3 FR-DEC-006 AC-3: a registration alone is never an agent, whatever its kind, and it is told apart from a shell known to be in front', () => {
  for (const agentKind of ['gemini', 'cd', 'sleep', 'npx']) {
    const registered = { foregroundAppId: null, runningCommand: null, agentKind, agentStatus: 'ready' };
    const inShell = { ...registered, front: { is: 'shell', agent: null } } as const;
    assert.deepEqual([presentAgent(registered, 'idle'), isAgentUnsure(registered)], [null, true], agentKind);
    assert.deepEqual([presentAgent(inShell, 'idle'), isAgentUnsure(inShell)], [null, false], agentKind);
  }
  assert.equal(isAgentUnsure({ foregroundAppId: null, agentKind: 'terminal' }), false);
});

test('FR-SBOARD-001 AC-2 an agent started inside a longer command line counts, as does one that shows a choice', () => {
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: "cd 'C:/work'; git init -q; claude" }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: 'cd app && codex.cmd --yolo' }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: 'cd claude; npm run dev' }), false);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: 'echo claude' }), false);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: 'npm run agent', awaitingInput: true }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: null, awaitingInput: true }), false, 'back at the prompt, the old choice is only left on the screen');
});

test('FR-TGS-002 AC-3 FR-DEC-006 AC-3: the present agent is judged by the same rule, with its reported state', () => {
  const registered = { agentKind: 'claude', agentStatus: 'busy' };
  assert.equal(presentAgent({ ...registered, foregroundAppId: null }, 'idle'), null);
  assert.deepEqual(presentAgent({ ...registered, foregroundAppId: 'claude' }, 'idle'), { kind: 'claude', status: 'busy' });
  assert.deepEqual(presentAgent({ foregroundAppId: null, agentKind: 'gemini', agentStatus: 'ready', front: { is: 'program', agent: 'gemini' } }, 'idle'), { kind: 'gemini', status: 'ready' });
  assert.deepEqual(presentAgent({ foregroundAppId: null, runningCommand: 'cd app; claude' }, 'idle'), { kind: 'unknown', status: 'idle' });
});

test('FR-TGS-002 AC-3: an agent counts as starting for two minutes after its tab was opened', () => {
  const at = Date.parse('2026-12-24T00:00:00.000Z');
  const starting = { foregroundAppId: null, agentKind: 'claude', agentStatus: 'starting', lastSeenAt: '2026-12-24T00:00:00.000Z' };
  assert.deepEqual([isAgentStarting(starting, at + 119_000), isAgentStarting(starting, at + 120_000)], [true, false]);
  assert.equal(isAgentStarting({ ...starting, agentStatus: 'ready' }, at), false);
  assert.equal(isAgentStarting({ ...starting, lastSeenAt: undefined }, at), false);
  assert.equal(isAgentStarting({ ...starting, agentWasSeen: true }, at + 1000), false, 'seen once, it has ended');
});

test('FR-MSG-004 AC-1 AC-6 FR-LOOP-008 AC-5: only an agent seen now may be typed to; looked for, starting or not known is awaited, a shell in front is none', () => {
  const registered = { foregroundAppId: null, agentKind: 'npx', agentStatus: 'ready' };
  const front = (is: 'shell' | 'program' | 'relay' | 'looking', agent: string | null = null) => ({ ...registered, front: { is, agent } });
  assert.equal(agentPresence(front('program', 'npx')), 'here');
  assert.equal(agentPresence(front('shell')), 'none');
  assert.equal(agentPresence(front('looking')), 'awaited');
  assert.equal(agentPresence(front('relay')), 'awaited');
  assert.equal(agentPresence(registered), 'awaited', 'the front could not be read');
  assert.equal(agentPresence({ ...front('shell'), agentStatus: 'starting', lastSeenAt: new Date().toISOString() }), 'awaited');
  assert.equal(agentPresence({ foregroundAppId: null, front: { is: 'program', agent: null } }), 'none', 'an editor in a plain terminal');
});

test('FR-MSG-004 AC-6: an agent that a restart may still bring back is awaited, not missing', () => {
  const shell = { foregroundAppId: 'claude', front: { is: 'shell', agent: null } } as const;
  assert.deepEqual([agentPresence(shell), agentPresence(shell, true)], ['none', 'awaited']);
});

test('FR-LOOP-008 AC-5: a plain shell is a terminal in which no agent was registered or seen', () => {
  assert.equal(isPlainShell({ foregroundAppId: null }), true);
  assert.equal(isPlainShell({ foregroundAppId: null, agentKind: 'terminal' }), true);
  assert.equal(isPlainShell({ foregroundAppId: null, agentKind: 'claude' }), false);
  assert.equal(isPlainShell({ foregroundAppId: 'claude' }), false);
  assert.equal(isPlainShell({ foregroundAppId: null, agentWasSeen: true }), false);
});
