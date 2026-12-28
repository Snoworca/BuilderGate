// SEC-MCP-007 AC-2: a webhook to an agent is not kept waiting for a new process list, and a shell still gets nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, statSync, utimesSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProcessInfo } from '../agentSession/agentSessionResolver.js';
import { LastProcesses } from './lastProcesses.js';
import { SessionAgents, type AgentTab } from './sessionAgents.js';
import { SessionFrontReader } from './sessionFront.js';

const SHELL: ProcessInfo = { pid: 10, ppid: 1, name: 'powershell.exe', commandLine: '' };
const row = (pid: number, name: string, ppid = 10, commandLine = name): ProcessInfo => ({ pid, ppid, name, commandLine });
const TAB: AgentTab = { sessionId: 's', agentKind: 'claude', agentStatus: 'ready', lastSeenAt: '2026-12-24T00:00:00.000Z' };

function bench(rows: ProcessInfo[], platform: NodeJS.Platform = 'win32') {
  const h = { now: Date.parse('2026-12-24T01:00:00.000Z'), rows, ended: new Set<number>(), lists: 0, live: true, cwdFile: null as string | null, shell: 'powershell.exe', screen: null as 'claude' | null };
  const last = new LastProcesses({
    listProcesses: async () => { h.lists += 1; return h.rows; }, platform, now: () => h.now, isRunning: (pid) => !h.ended.has(pid),
  });
  const front = new SessionFrontReader({ platform, now: () => h.now, listProcesses: last.listProcesses });
  const agents = new SessionAgents({
    front, platform, now: () => h.now, lastFront: last.front,
    sessions: {
      hasSession: () => h.live, getSession: () => ({ status: 'idle' }), getCwdFilePath: () => h.cwdFile, getSessionLaunchCommand: () => h.shell, getBracketedPasteMode: () => true,
      getAgentRuntimeInfo: () => ({ foregroundAppId: h.screen, runningCommand: null, ptyPid: 10 }),
    },
  });
  agents.restored();
  return { h, agents, read: async () => { await front.listProcesses(); h.lists = 0; } };
}

test('SEC-MCP-007 AC-2: an agent that the last process list showed and that still runs is known at once, also right after a restart', async () => {
  for (const rows of [[SHELL, row(11, 'claude.exe')], [SHELL, row(12, 'cmd.exe'), row(11, 'node.exe', 12, 'node C:/npm/node_modules/@openai/codex/bin/codex.js')]]) {
    const { h, agents, read } = bench(rows);
    assert.equal(await agents.stillRuns(TAB), false, 'no list was read yet');
    await read();
    h.now += 30_000;
    assert.deepEqual([await agents.stillRuns(TAB), h.lists], [true, 0]);
  }
});

test('SEC-MCP-007 AC-2: once the agent ended, the shell showed its prompt or the list is old, only a new look tells', async () => {
  const { h, agents, read } = bench([SHELL, row(11, 'claude.exe'), row(13, 'node.exe', 11, 'node C:/npm/node_modules/@openai/codex/bin/codex.js mcp-server')]);
  await read();
  h.ended.add(11);
  assert.equal(await agents.stillRuns(TAB), false, 'what it started may live on');
  h.ended.clear();
  assert.equal(await agents.stillRuns(TAB), true);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-prompt-'));
  try {
    h.cwdFile = path.join(dir, 'cwd.txt');
    writeFileSync(h.cwdFile, 'C:/');
    const promptAt = (ms: number) => { utimesSync(h.cwdFile!, new Date(ms), new Date(ms)); assert.equal(statSync(h.cwdFile!).mtimeMs, ms); };
    promptAt(h.now - 1000);
    assert.equal(await agents.stillRuns(TAB), true, 'the prompt in which it was started');
    promptAt(h.now + 1);
    assert.equal(await agents.stillRuns(TAB), false, 'its number may belong to another process by now');
    h.cwdFile = null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  h.now += 60_001;
  assert.equal(await agents.stillRuns(TAB), false);
});

test('SEC-MCP-007 AC-2: a shell, an editor, an unknown program, WSL and an agent that open_agent just started are looked at as before', async () => {
  for (const rows of [[SHELL], [SHELL, row(11, 'vim.exe', 10, 'vim claude.md')], [SHELL, row(11, 'python.exe')], [SHELL, row(11, 'ssh.exe')]]) {
    const { h, agents, read } = bench(rows);
    await read();
    for (h.screen of [null, 'claude'] as const) assert.equal(await agents.stillRuns(TAB), false, `${rows.at(-1)!.name}, on the screen: ${h.screen}`);
  }
  const { h, agents, read } = bench([SHELL, row(11, 'claude.exe')]);
  await read();
  assert.equal(await agents.stillRuns({ ...TAB, agentStatus: 'starting', lastSeenAt: new Date(h.now).toISOString() }), false, 'it may not take input yet');
  h.shell = 'C:/Windows/System32/wsl.exe';
  assert.equal(await agents.stillRuns(TAB), false, 'the Windows list does not show what is in front there');
  h.shell = 'powershell.exe';
  h.live = false;
  assert.equal(await agents.stillRuns(TAB), false);
});

test('SEC-MCP-007 AC-2: whether a process still runs is asked of the operating system', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  const last = new LastProcesses({ platform: 'win32', listProcesses: async () => [SHELL, row(child.pid!, 'claude.exe')] });
  await last.listProcesses();
  const terminal = { pid: 10, id: 's', inWsl: false };
  assert.equal((await last.front(terminal, 0))?.agent, 'claude');
  child.kill();
  await once(child, 'exit');
  assert.notEqual((await last.front(terminal, 0))?.agent, 'claude');
});

test('SEC-MCP-007 AC-2: index.ts keeps the lists that are read anyway, and asks them for webhooks', () => {
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.match(index, /new SessionFrontReader\(\{\n  listProcesses: lastProcesses\.listProcesses,/);
  assert.match(index, /new SessionAgents\(\{ front: sessionFront, sessions: sessionManager, lastFront: lastProcesses\.front \}\)/);
  assert.match(index, /agentStillRuns: async \(sessionKey\) => \{\n    const tab = .*\n    return tab !== undefined && sessionAgents\.stillRuns\(tab\);/);
});
