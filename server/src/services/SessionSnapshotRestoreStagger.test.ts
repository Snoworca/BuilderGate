import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionSnapshotService, type SnapshotTabRecord, type SnapshotTabRuntime } from './SessionSnapshotService.js';
import type { AgentKind, AgentRoots, ProcessInfo } from './agentSession/agentSessionResolver.js';

const base = process.platform === 'win32' ? 'C:\\Work\\stagger' : '/work/stagger';
const AGENT_TABS = [
  { id: 't1', sessionId: 's1', pty: 10, cwd: `${base}-1`, claudeSession: '11111111-1111-4111-8111-111111111111' },
  { id: 't3', sessionId: 's3', pty: 30, cwd: `${base}-3`, claudeSession: '33333333-3333-4333-8333-333333333333' },
  { id: 't4', sessionId: 's4', pty: 40, cwd: `${base}-4`, claudeSession: '44444444-4444-4444-8444-444444444444' },
];

interface Fixture {
  dir: string;
  runtime: Record<string, SnapshotTabRuntime>;
  processes: ProcessInfo[];
  scheduled: Array<{ tabId: string; delayMs: number | undefined }>;
  marked: Array<{ sessionId: string; agent: AgentKind }>;
  make: (options?: { resumeStaggerMs?: number }) => SessionSnapshotService;
}

function liveRuntime(): Record<string, SnapshotTabRuntime> {
  const runtime: Record<string, SnapshotTabRuntime> = {
    s2: { foregroundAppId: null, ptyPid: 20, cwd: `${base}-2` },
  };
  for (const tab of AGENT_TABS) {
    runtime[tab.sessionId] = { foregroundAppId: 'claude', foregroundStartedAt: 5000, agentStartedAt: 5000, ptyPid: tab.pty, cwd: tab.cwd, launchCommand: 'claude' };
  }
  return runtime;
}

function liveProcesses(): ProcessInfo[] {
  const list: ProcessInfo[] = [{ pid: 20, ppid: 1, name: 'powershell.exe' }];
  for (const tab of AGENT_TABS) {
    list.push({ pid: tab.pty, ppid: 1, name: 'powershell.exe' }, { pid: tab.pty + 1, ppid: tab.pty, name: 'claude.exe', createdAtMs: 5000 });
  }
  return list;
}

function fixture(): Fixture {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-snapshot-stagger-'));
  const roots: AgentRoots = {
    claudeHome: path.join(dir, 'claude'),
    codexHome: path.join(dir, 'codex'),
    opencodeData: path.join(dir, 'opencode'),
    hermesHome: path.join(dir, 'hermes'),
  };
  mkdirSync(path.join(roots.claudeHome, 'sessions'), { recursive: true });
  for (const tab of AGENT_TABS) {
    const pid = tab.pty + 1;
    writeFileSync(path.join(roots.claudeHome, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: tab.claudeSession, cwd: tab.cwd, startedAt: 1000, kind: 'interactive' }));
  }
  const tabs: SnapshotTabRecord[] = [
    { workspaceId: 'w1', workspaceName: 'ws', tab: { id: 't1', name: 'agent one', sessionId: 's1', lastCwd: AGENT_TABS[0]!.cwd } },
    { workspaceId: 'w1', workspaceName: 'ws', tab: { id: 't2', name: 'shell', sessionId: 's2', lastCwd: `${base}-2` } },
    { workspaceId: 'w1', workspaceName: 'ws', tab: { id: 't3', name: 'agent three', sessionId: 's3', lastCwd: AGENT_TABS[1]!.cwd } },
    { workspaceId: 'w1', workspaceName: 'ws', tab: { id: 't4', name: 'agent four', sessionId: 's4', lastCwd: AGENT_TABS[2]!.cwd } },
  ];
  const f: Fixture = {
    dir,
    runtime: liveRuntime(),
    processes: liveProcesses(),
    scheduled: [],
    marked: [],
    make: (options = {}) => new SessionSnapshotService({
      dataPath: path.join(dir, 'data', 'session-snapshot.json'),
      listTabs: () => tabs,
      getRuntime: (sessionId) => f.runtime[sessionId] ?? null,
      scheduleResume: (tabId, _command, _args, delayMs) => {
        f.scheduled.push({ tabId, delayMs });
        return true;
      },
      markAgentForeground: (sessionId, agent) => {
        f.marked.push({ sessionId, agent });
      },
      listProcesses: async () => f.processes,
      rootsFor: async () => roots,
      listLaunchers: () => ({ claude: ['claude'], codex: ['codex'], hermes: ['hermes'], opencode: ['opencode'] }),
      isPidAlive: () => true,
      confirmTimeoutMs: 30,
      confirmPollMs: 5,
      ...(options.resumeStaggerMs !== undefined ? { resumeStaggerMs: options.resumeStaggerMs } : {}),
      now: () => new Date('2026-12-16T00:00:00.000Z'),
      minuteMs: 10,
    }),
  };
  return f;
}

async function withFixture(run: (f: Fixture) => Promise<void>): Promise<void> {
  const f = fixture();
  try {
    await run(f);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
}

/** Saves while every agent runs, then starts a new server whose tabs came back as bare shells. */
async function restartWithShells(f: Fixture, options: { resumeStaggerMs?: number }): Promise<SessionSnapshotService> {
  const first = f.make();
  await first.initialize();
  assert.equal((await first.autoSave()).result, 'saved');
  first.stopAutoSave();
  for (const tab of AGENT_TABS) f.runtime[tab.sessionId] = { foregroundAppId: null, ptyPid: tab.pty, cwd: tab.cwd };
  f.processes = [{ pid: 20, ppid: 1, name: 'powershell.exe' }, ...AGENT_TABS.map((tab) => ({ pid: tab.pty, ppid: 1, name: 'powershell.exe' }))];
  const next = f.make(options);
  await next.initialize();
  return next;
}

const resultOf = (service: SessionSnapshotService, tabId: string) => service.getStatus().report.find((item) => item.tabId === tabId)?.result;

test('FR-AITUI-014 AC-12: the automatic resume spaces the agent tabs and leaves the shell tab out of the count', async () => {
  await withFixture(async (f) => {
    const service = await restartWithShells(f, { resumeStaggerMs: 1000 });
    await service.autoRestore();
    assert.deepEqual(f.scheduled, [
      { tabId: 't1', delayMs: 0 },
      { tabId: 't3', delayMs: 1000 },
      { tabId: 't4', delayMs: 2000 },
    ]);
    service.stopAutoSave();
  });
});

test('FR-AITUI-014 AC-12: a spaced agent tab gets its whole confirm time after its own resume is typed', async () => {
  await withFixture(async (f) => {
    const service = await restartWithShells(f, { resumeStaggerMs: 1000 });
    await service.autoRestore();
    await delay(120);
    assert.equal(resultOf(service, 't1'), 'unconfirmed', 'the first tab had no wait and ran out of time');
    assert.equal(resultOf(service, 't3'), 'waiting', 'typed a second later, it is still being looked for');
    assert.equal(resultOf(service, 't4'), 'waiting');
    service.stopAutoSave();
  });
});

test('FR-AITUI-014 AC-12: with no spacing configured the agent tabs are typed three seconds apart', async () => {
  await withFixture(async (f) => {
    const service = await restartWithShells(f, {});
    await service.autoRestore();
    assert.deepEqual(f.scheduled.map((item) => item.delayMs), [0, 3000, 6000]);
    service.stopAutoSave();
  });
});

test('FR-MSG-004 AC-16: a resume confirmed only from the process list marks the tab foreground as that agent', async () => {
  await withFixture(async (f) => {
    const service = await restartWithShells(f, { resumeStaggerMs: 0 });
    f.processes = liveProcesses();
    await service.autoRestore();
    for (let waited = 0; waited < 300 && f.marked.length < 3; waited += 5) await delay(5);
    assert.deepEqual(
      [...f.marked].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
      [{ sessionId: 's1', agent: 'claude' }, { sessionId: 's3', agent: 'claude' }, { sessionId: 's4', agent: 'claude' }],
    );
    assert.equal(resultOf(service, 't1'), 'confirmed');
    service.stopAutoSave();
  });
});

test('FR-MSG-004 AC-16: the auto save marks a tab whose agent runs under its PTY but was never detected, and saves it as that agent', async () => {
  await withFixture(async (f) => {
    f.runtime.s3 = { foregroundAppId: null, ptyPid: 30, cwd: AGENT_TABS[1]!.cwd };
    const service = f.make();
    await service.initialize();
    assert.equal((await service.autoSave()).result, 'saved');
    assert.deepEqual(f.marked, [{ sessionId: 's3', agent: 'claude' }]);
    const entries = JSON.parse(readFileSync(path.join(f.dir, 'data', 'session-autosave.json'), 'utf8')).entries;
    const saved = entries.find((item: { tabId: string }) => item.tabId === 't3');
    assert.equal(saved.mode, 'agent');
    assert.equal(saved.sessionId, AGENT_TABS[1]!.claudeSession);
    const shell = entries.find((item: { tabId: string }) => item.tabId === 't2');
    assert.equal(shell.mode, 'shell', 'a shell with no agent under it is not marked');
    service.stopAutoSave();
  });
});
