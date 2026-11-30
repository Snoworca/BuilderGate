import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionManager } from './SessionManager.js';

// FR-MSG-004 AC-13 — when a detected AI agent stops being detected, the server log says when,
// for which session, which app and why. A room that shows 'no agent' is traced from that line.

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
  const session = manager.createSession('detect', 'bash', process.cwd());
  return {
    manager,
    id: session.id,
    lines,
    emit(chunk: string) { onData?.(chunk); },
    runtime: () => manager.getAgentRuntimeInfo(session.id),
    cleanup: () => manager.deleteSession(session.id),
  };
}

async function launchClaude(h: ReturnType<typeof createHarness>) {
  h.manager.writeInput(h.id, 'claude\r');
  h.emit('⏺ Task(Research the codebase)\r\n  ⎿  Read(src/index.ts)\r\n');
  for (let waited = 0; waited < 300 && h.runtime()?.foregroundAppId == null; waited += 5) await delay(5);
  assert.equal(h.runtime()?.foregroundAppId, 'claude', 'precondition: claude is detected');
}

test('FR-MSG-004 AC-13: a shell prompt that ends a detected agent leaves one [AgentDetect] line', async () => {
  const h = createHarness();
  try {
    await launchClaude(h);
    assert.deepEqual(h.lines, [], 'nothing is logged while the agent is detected');
    h.emit('\r\nuser@host:~/proj$ ');
    assert.equal(h.runtime()?.foregroundAppId, null, 'the agent is no longer detected');
    assert.equal(h.lines.length, 1, JSON.stringify(h.lines));
    assert.match(
      h.lines[0]!,
      new RegExp(`^\\[AgentDetect\\] \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z session=${h.id} agent=claude cleared reason=heuristic_ai_tui_shell_prompt_return$`),
    );
  } finally {
    h.cleanup();
  }
});

test('FR-MSG-004 AC-13 boundary: prompts of a session that never ran an agent are not logged', async () => {
  const h = createHarness();
  try {
    h.manager.writeInput(h.id, 'ls\r');
    h.emit('a.txt b.txt\r\nuser@host:~/proj$ ');
    h.manager.writeInput(h.id, 'pwd\r');
    h.emit('/home/user/proj\r\nuser@host:~/proj$ ');
    assert.deepEqual(h.lines, []);
  } finally {
    h.cleanup();
  }
});
