// FR-SBOARD-001 AC-2 AC-4: when a tab counts as an agent session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isAgentSession } from './agentPresence.js';

test('FR-SBOARD-001 AC-2 AC-4 an agent is there while it is seen in the foreground; a leftover registration is not one', () => {
  assert.equal(isAgentSession({ foregroundAppId: 'claude' }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'claude', agentStatus: 'busy' }), false, 'claude has ended, its shell is left');
  assert.equal(isAgentSession({ foregroundAppId: null }), false);
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'terminal', agentStatus: 'busy' }), false);
});

test('FR-SBOARD-001 AC-1 an agent of a kind the screen detection does not know counts by its registration, also when it failed', () => {
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'gemini', agentStatus: 'busy' }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'gemini', agentStatus: 'failed' }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, agentKind: 'gemini', agentStatus: 'completed' }), false);
});

test('FR-SBOARD-001 AC-2 an agent started inside a longer command line counts, as does one that shows a choice', () => {
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: "cd 'C:/work'; git init -q; claude" }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: 'cd app && codex.cmd --yolo' }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: 'cd claude; npm run dev' }), false);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: 'echo claude' }), false);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: 'npm run agent', awaitingInput: true }), true);
  assert.equal(isAgentSession({ foregroundAppId: null, runningCommand: null, awaitingInput: true }), false, 'back at the prompt, the old choice is only left on the screen');
});
