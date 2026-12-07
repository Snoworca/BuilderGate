import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionManager } from './SessionManager.js';

function createHarness() {
  let onData: ((data: string) => void) | null = null;
  const manager = new SessionManager({
    pty: { termName: 'xterm-256color', defaultCols: 80, defaultRows: 24, useConpty: true, scrollbackLines: 1000, maxSnapshotBytes: 16, shell: 'bash' },
    session: { idleDelayMs: 40, runningDelayMs: 30 },
  } as any, {
    platform: 'linux',
    spawnPty: ((spawnShell: string, _args: string[], options: { cols?: number; rows?: number }) => ({
      pid: 1, cols: options.cols ?? 80, rows: options.rows ?? 24, process: spawnShell, handleFlowControl: false,
      onData(callback: (data: string) => void) { onData = callback; return { dispose() {} }; },
      onExit() { return { dispose() {} }; },
      write() {}, resize() {}, kill() {},
    })) as any,
  } as any);
  (manager as any).isCommandAvailable = (cmd: string) => cmd === 'bash' || cmd === 'sh';
  const lines: string[] = [];
  manager.setAgentDetectionLog((line) => { lines.push(line); });
  const session = manager.createSession('typed-ahead', 'bash', process.cwd());
  const data = () => (manager as any).sessions.get(session.id);
  return {
    manager,
    id: session.id,
    lines,
    emit(chunk: string) { onData?.(chunk); },
    runtime: () => manager.getAgentRuntimeInfo(session.id),
    readyByFallback() { (manager as any).markSessionStartupReady(session.id, data(), 'startup_ready_fallback'); },
    shellPrompt(mtime = Date.now() + 10) { (manager as any).handleCwdFilePrompt(session.id, mtime); },
    async restore(input: string) {
      manager.scheduleRestoreInput(session.id, input, { delayMs: 0 });
      for (let waited = 0; waited < 300 && data()?.pendingRestoreInputs.length === 0 && data()?.lastSubmittedCommand === undefined; waited += 5) await delay(5);
    },
    cleanup: () => manager.deleteSession(session.id),
  };
}

const CLAUDE_OUTPUT = '⏺ Task(Research the codebase)\r\n  ⎿  Read(src/index.ts)\r\n';

test('FR-AITUI-014 AC-10: a resume command typed before the first prompt is the agent after that prompt', async () => {
  const h = createHarness();
  try {
    await h.restore('claude --resume abc\r');
    h.readyByFallback();
    h.emit('bash-5.2 starting\r\n');
    h.shellPrompt();
    h.emit(CLAUDE_OUTPUT);
    await delay(20);
    assert.equal(h.runtime()?.foregroundAppId, 'claude', 'the typed-ahead resume command runs after the first prompt');
    assert.equal(h.runtime()?.launchCommand, 'claude --resume abc');
  } finally {
    h.cleanup();
  }
});

test('FR-AITUI-014 AC-10 boundary: only the first prompt re-arms the typed-ahead command', async () => {
  const h = createHarness();
  try {
    await h.restore('claude --resume abc\r');
    h.readyByFallback();
    h.shellPrompt();
    h.emit(CLAUDE_OUTPUT);
    await delay(20);
    assert.equal(h.runtime()?.foregroundAppId, 'claude', 'precondition: detected after the first prompt');
    h.shellPrompt(Date.now() + 1000);
    assert.equal(h.runtime()?.foregroundAppId, null, 'a later prompt means the agent ended');
  } finally {
    h.cleanup();
  }
});

test('FR-AITUI-014 AC-10 boundary: a resume command typed after the first prompt is not re-armed by a later prompt', async () => {
  const h = createHarness();
  try {
    h.readyByFallback();
    h.shellPrompt();
    await h.restore('claude --resume abc\r');
    h.emit(CLAUDE_OUTPUT);
    await delay(20);
    assert.equal(h.runtime()?.foregroundAppId, 'claude', 'precondition: detected from the submitted command');
    h.shellPrompt(Date.now() + 1000);
    assert.equal(h.runtime()?.foregroundAppId, null);
  } finally {
    h.cleanup();
  }
});
