// FR-MEM-012 AC-1/AC-5/AC-4: WorkspaceService tells who listens which sessionKeys left with their tabs,
// so the role registry drops their entries at once. A restart keeps the tab and says nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceService } from './WorkspaceService.js';

function stubSessionManager(): any {
  let seq = 0;
  const live = new Set<string>();
  const manager: any = {
    onCwdChange() {},
    onTerminalTitleChange() {},
    onSessionFinalized() {},
    hasSession: (id: string) => live.has(id),
    createSession() {
      const id = `pty-${++seq}`;
      live.add(id);
      return { id };
    },
    async terminateSession(id: string) { live.delete(id); },
    async terminateMultipleSessions(ids: string[]) {
      for (const id of ids) live.delete(id);
      await manager.duringTerminate?.();
    },
    duringTerminate: undefined as undefined | (() => Promise<void> | void),
    getAgentRuntimeInfo: () => undefined,
  };
  return manager;
}

async function makeService(sessions: any = stubSessionManager()): Promise<WorkspaceService> {
  const service = new WorkspaceService(sessions, {});
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-tabs-removed-'));
  (service as any).dataFilePath = path.join(dir, 'workspaces.json');
  const workspace = (id: string, sortOrder: number) => ({
    id, name: id, sortOrder, viewMode: 'tab', activeTabId: null, colorCounter: 0,
    createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z',
  });
  const tab = (id: string, workspaceId: string, sessionKey: string, sortOrder: number) => ({
    id, workspaceId, sessionId: `s-${id}`, currentSessionId: `s-${id}`, sessionKey,
    name: id, sortOrder, colorIndex: 0, shellType: 'auto',
  });
  (service as any).state = {
    workspaces: [workspace('w1', 0), workspace('w2', 1)],
    tabs: [tab('t1', 'w1', 'key-1', 0), tab('t2', 'w1', 'key-2', 1), tab('t3', 'w2', 'key-3', 0)],
    gridLayouts: [],
  };
  return service;
}

test('FR-MEM-012 AC-1: closing a tab reports its sessionKey after the tab is gone', async () => {
  const service = await makeService();
  const seen: Array<{ keys: string[]; stillThere: boolean }> = [];
  service.onTabsRemoved((keys) => {
    seen.push({ keys: [...keys], stillThere: service.getState().tabs.some((tab) => keys.includes(tab.sessionKey ?? '')) });
  });
  await service.deleteTab('w1', 't1');
  assert.deepEqual(seen, [{ keys: ['key-1'], stillThere: false }]);
});

test('FR-MEM-012 AC-5: deleting a workspace reports every sessionKey of its tabs', async () => {
  const service = await makeService();
  const seen: string[][] = [];
  service.onTabsRemoved((keys) => seen.push([...keys].sort()));
  await service.deleteWorkspace('w1');
  assert.deepEqual(seen, [['key-1', 'key-2']]);
});

test('FR-MEM-012 AC-5 (review M-1): a tab moved away while the workspace is being deleted is not reported', async () => {
  const sessions = stubSessionManager();
  const service = await makeService(sessions);
  sessions.duringTerminate = () => {
    // Another request moves t2 to w2 while deleteWorkspace waits for its sessions to end.
    const moved = service.getState().tabs.find((tab) => tab.id === 't2')!;
    moved.workspaceId = 'w2';
  };
  const seen: string[][] = [];
  service.onTabsRemoved((keys) => seen.push([...keys].sort()));
  await service.deleteWorkspace('w1');
  assert.deepEqual(seen, [['key-1']]);
  assert.ok(service.getState().tabs.some((tab) => tab.sessionKey === 'key-2'), 'the moved tab is still there');
});

test('FR-MEM-012 AC-4: moving a tab or restarting it removes nothing and reports nothing', async () => {
  const service = await makeService();
  const seen: string[][] = [];
  service.onTabsRemoved((keys) => seen.push([...keys]));
  await service.moveTab('w1', 't1', 'w2');
  await service.restartTab('w2', 't1');
  assert.deepEqual(seen, []);
  assert.equal(service.getState().tabs.find((tab) => tab.id === 't1')?.sessionKey, 'key-1');
});

test('FR-MEM-012 AC-1 (review L-7): a tab rolled back after a failed save is reported as removed', async () => {
  const service = await makeService();
  (service as any).dataFilePath = path.join(os.tmpdir(), `ws-tabs-removed-absent-${Date.now()}`, 'missing', 'workspaces.json');
  const seen: string[][] = [];
  service.onTabsRemoved((keys) => seen.push([...keys]));
  await assert.rejects(() => service.addTab('w1'));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].length, 1);
  assert.ok(!service.getState().tabs.some((tab) => tab.sessionKey === seen[0][0]));
});

test('FR-MEM-012 AC-3 (review L-9): the service says when its workspace state is loaded', async () => {
  const service = new WorkspaceService(stubSessionManager(), {});
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-tabs-loaded-'));
  (service as any).dataFilePath = path.join(dir, 'workspaces.json');
  assert.equal(service.isInitialized(), false);
  await service.initialize();
  assert.equal(service.isInitialized(), true);
});

test('FR-MEM-027 AC-1: moving a tab reports its sessionKey after the tab is in the target workspace', async () => {
  const service = await makeService();
  const seen: Array<{ key: string; workspaceId: string | undefined }> = [];
  service.onTabMoved((key) => seen.push({ key, workspaceId: service.getState().tabs.find((tab) => tab.sessionKey === key)?.workspaceId }));
  await service.moveTab('w1', 't1', 'w2');
  assert.deepEqual(seen, [{ key: 'key-1', workspaceId: 'w2' }]);
});
