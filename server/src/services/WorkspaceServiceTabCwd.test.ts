// FR-SBOARD-017 AC-7: WorkspaceService passes the folder of a tab on to every listener, over the one callback SessionManager has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceService } from './WorkspaceService.js';

async function makeService() {
  const cwdCallbacks: Array<(sessionId: string, cwd: string) => void> = [];
  let seq = 0;
  const sessions: any = {
    onCwdChange: (callback: (sessionId: string, cwd: string) => void) => { cwdCallbacks.push(callback); },
    onTerminalTitleChange() {},
    onSessionFinalized() {},
    hasSession: () => true,
    createSession: () => ({ id: `pty-${++seq}` }),
  };
  const service = new WorkspaceService(sessions, {});
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-tab-cwd-'));
  (service as any).dataFilePath = path.join(dir, 'workspaces.json');
  const at = '2020-01-01T00:00:00.000Z';
  (service as any).state = {
    workspaces: [{ id: 'w1', name: 'w1', sortOrder: 0, viewMode: 'tab', activeTabId: null, colorCounter: 0, createdAt: at, updatedAt: at }],
    tabs: [{ id: 't1', workspaceId: 'w1', sessionId: 's1', currentSessionId: 's1', sessionKey: 'key-1', name: 't1', sortOrder: 0, colorIndex: 0, shellType: 'auto' }],
    gridLayouts: [],
  };
  return { service, cwdCallbacks };
}

test('FR-SBOARD-017 AC-7 a changed folder reaches every listener, also after one that throws, over one SessionManager callback', async () => {
  const { service, cwdCallbacks } = await makeService();
  const seen: string[] = [];
  service.onTabCwdChanged(({ sessionKey, cwd }) => { seen.push(`1 ${sessionKey} ${cwd}`); throw new Error('boom'); });
  service.onTabCwdChanged(({ sessionKey, cwd }) => { seen.push(`2 ${sessionKey} ${cwd} ${service.getState().tabs[0].lastCwd}`); });
  assert.equal(cwdCallbacks.length, 1);
  cwdCallbacks[0]('s1', '/repo');
  cwdCallbacks[0]('unknown', '/repo');
  assert.equal(seen.join(), '1 key-1 /repo,2 key-1 /repo /repo');
});

test('FR-SBOARD-017 AC-1 a new tab tells the folder it was opened in', async () => {
  const { service } = await makeService();
  const seen: string[] = [];
  service.onTabCwdChanged(({ sessionKey, cwd }) => { seen.push(`${sessionKey} ${cwd}`); });
  const tab = await service.addTab('w1', undefined, 'n', '/work');
  await service.addTab('w1');
  assert.equal(seen.join(), `${tab.sessionKey} /work`, 'a tab without a given folder tells it when its shell reports one');
});
