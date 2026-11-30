// FR-MEM-012 AC-8, FR-MEM-007 AC-1: the registry and the memory see a sessionKey's tab through the
// workspace state; a stopped tab is still an open tab.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceTabLookup } from './workspaceTabLookup.js';

const state = {
  workspaces: [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }],
  tabs: [
    { sessionKey: 'k1', workspaceId: 'w1', name: 'Alpha', sessionId: 's1', lifecycleState: 'active' },
    { sessionKey: 'k2', workspaceId: 'w2', name: 'Beta', sessionId: 's2', lifecycleState: 'stopped' },
    { sessionKey: undefined, workspaceId: 'w2', name: 'Keyless', sessionId: 's3' },
  ],
};

test('FR-MEM-007 AC-1: a sessionKey maps to its tab name, workspace and current session id', () => {
  const lookup = createWorkspaceTabLookup(() => state as never);
  assert.deepEqual(lookup.tabOf('k1'), { alias: 'Alpha', workspaceId: 'w1', workspaceName: 'One', currentSessionId: 's1' });
  assert.equal(lookup.tabOf('nope'), undefined);
  assert.equal(lookup.workspaceExists('w2'), true);
  assert.equal(lookup.workspaceExists('w9'), false);
});

test('FR-MEM-012 AC-8: a stopped tab is open; the open set holds every keyed tab', () => {
  const lookup = createWorkspaceTabLookup(() => state as never);
  assert.equal(lookup.tabOf('k2')?.alias, 'Beta');
  assert.deepEqual([...lookup.openSessionKeys()].sort(), ['k1', 'k2']);
});
