import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionManager } from './SessionManager.js';

function createHarness() {
  const manager = new SessionManager({
    pty: { termName: 'xterm-256color', defaultCols: 80, defaultRows: 24, useConpty: true, scrollbackLines: 1000, maxSnapshotBytes: 16, shell: 'bash' },
    session: { idleDelayMs: 40, runningDelayMs: 30 },
  } as any, {
    platform: 'linux',
    spawnPty: ((spawnShell: string, _args: string[], options: { cols?: number; rows?: number }) => ({
      pid: 1, cols: options.cols ?? 80, rows: options.rows ?? 24, process: spawnShell, handleFlowControl: false,
      onData() { return { dispose() {} }; },
      onExit() { return { dispose() {} }; },
      write() {}, resize() {}, kill() {},
    })) as any,
  } as any);
  (manager as any).isCommandAvailable = (cmd: string) => cmd === 'bash' || cmd === 'sh';
  const session = manager.createSession('process-agent', 'bash', process.cwd());
  return {
    manager,
    id: session.id,
    runtime: () => manager.getAgentRuntimeInfo(session.id),
    cleanup: () => manager.deleteSession(session.id),
  };
}

test('FR-MSG-004 AC-16: an agent found under the PTY becomes the tab foreground when nothing was detected', () => {
  const h = createHarness();
  try {
    assert.equal(h.runtime()?.foregroundAppId, null, 'precondition: nothing detected');
    assert.equal(h.manager.adoptProcessAgent(h.id, 'claude'), true);
    assert.equal(h.runtime()?.foregroundAppId, 'claude');
    assert.equal(typeof h.runtime()?.agentStartedAt, 'number', 'the save and the AI session count read when it came up');
  } finally {
    h.cleanup();
  }
});

test('FR-MSG-004 AC-16 boundary: a detection already made is kept and the launch command is left as it was', () => {
  const h = createHarness();
  try {
    h.manager.adoptProcessAgent(h.id, 'codex');
    const launch = h.runtime()?.launchCommand;
    assert.equal(h.manager.adoptProcessAgent(h.id, 'claude'), false);
    assert.equal(h.runtime()?.foregroundAppId, 'codex');
    assert.equal(h.runtime()?.launchCommand, launch);
    assert.equal(h.manager.adoptProcessAgent('no-such-session', 'claude'), false);
  } finally {
    h.cleanup();
  }
});
