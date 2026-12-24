// FR-TGS-002 AC-3: every shell of a tab is given the id of its session, and a tab opened with a command keeps its program.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TERMINAL_ID_ENV } from './agentSession/wslProcesses.js';
import { WorkspaceService } from './WorkspaceService.js';

test('FR-TGS-002 AC-3: a new, a restarted and a recovered tab start a shell that knows its session', async () => {
  const created: Array<{ id: string; env: Record<string, string> }> = [];
  const live = new Set<string>();
  const sessions: any = {
    onCwdChange() {}, onTerminalTitleChange() {}, onSessionFinalized() {},
    hasSession: (id: string) => live.has(id),
    terminateSession: async (id: string) => { live.delete(id); return { ok: true, status: 'completed' }; },
    createSession: (_name: string, _shell: string, _cwd: string | undefined, options: { sessionId: string; envPatch: Record<string, string> }) => {
      created.push({ id: options.sessionId, env: options.envPatch });
      live.add(options.sessionId);
      return { id: options.sessionId };
    },
  };
  const service = new WorkspaceService(sessions, {});
  (service as any).dataFilePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-terminal-id-')), 'workspaces.json');
  const at = '2020-01-01T00:00:00.000Z';
  (service as any).state = { workspaces: [{ id: 'w1', name: 'w1', sortOrder: 0, viewMode: 'tab', activeTabId: null, colorCounter: 0, createdAt: at, updatedAt: at }], tabs: [], gridLayouts: [] };

  const { tab } = await service.addTabWithLaunchContext({ workspaceId: 'w1', currentSessionId: 's1', envPatch: { A: '1' }, agentKind: 'reviewer', command: 'cd x; A=1 my-review.sh --fast' }) as any;
  assert.equal(tab.agentProgram, 'my-review');
  await service.restartTab('w1', tab.id);
  live.clear();
  await service.checkOrphanTabs();
  assert.equal(created.length, 3);
  assert.deepEqual(created[0], { id: 's1', env: { A: '1', [TERMINAL_ID_ENV]: 's1' } });
  for (const { id, env } of created) assert.equal(env[TERMINAL_ID_ENV], id);
  assert.equal(new Set(created.map(({ id }) => id)).size, 3);
});
