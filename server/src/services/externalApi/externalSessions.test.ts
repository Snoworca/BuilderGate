import test from 'node:test';
import assert from 'node:assert/strict';
import { externalSessionsOf } from './externalSessions.js';

test('FR-MCP-035 AC-5, IR-MCP-008 AC-1: every tab becomes a session, live only while its terminal runs', () => {
  const tab = (id: string, extra: Record<string, unknown>) => ({ id, workspaceId: 'w1', sessionId: 's-' + id, name: 'n-' + id, ...extra });
  const sessions = externalSessionsOf(
    {
      workspaces: [{ id: 'w1', name: 'Main' }],
      tabs: [
        tab('1', { sessionKey: 'k1', currentSessionId: 's-new', terminalTitle: 'vite', agentStatus: 'busy' }),
        tab('2', { sessionKey: 'k2' }),
        tab('3', { sessionKey: 'k3', lifecycleState: 'stopped' }),
      ] as never,
    },
    (sessionId) => (sessionId === 's-2' ? undefined : { lastActiveAt: '2026-12-22T01:00:00.000Z' }),
  );
  assert.deepEqual(sessions.map((s) => [s.sessionKey, s.sessionId, s.live].join()), ['k1,s-new,true', 'k2,s-2,false', 'k3,s-3,false']);
  assert.deepEqual(sessions[0], {
    sessionKey: 'k1', sessionId: 's-new', name: 'n-1', terminalTitle: 'vite', workspaceId: 'w1', workspaceName: 'Main',
    live: true, agentStatus: 'busy', lastActivityAt: '2026-12-22T01:00:00.000Z',
  });
  assert.equal(sessions[1].agentStatus, 'unknown');
  assert.equal(sessions[1].lastActivityAt, null);
});
