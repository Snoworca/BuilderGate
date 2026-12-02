// FR-BGSTAB-043: a terminal BuilderGate creates turns on Claude Code's fullscreen renderer, which
// Claude Code reads from CLAUDE_CODE_NO_FLICKER ahead of its own reasons for leaving it off.
import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionManager } from './SessionManager.js';

const NAME = 'CLAUDE_CODE_NO_FLICKER';

function spawnEnv(
  platform: NodeJS.Platform,
  session: Record<string, unknown> = {},
  options: { hostValue?: string; envPatch?: Record<string, string> } = {},
) {
  const saved = process.env[NAME];
  // A BuilderGate terminal hands its own WSLENV down; the cases below start from none.
  const savedWslEnv = process.env.WSLENV;
  delete process.env.WSLENV;
  if (options.hostValue === undefined) delete process.env[NAME];
  else process.env[NAME] = options.hostValue;
  let env: Record<string, string> = {};
  const manager = new SessionManager({
    pty: { termName: 'xterm-256color', defaultCols: 80, defaultRows: 24, useConpty: true, scrollbackLines: 100, maxSnapshotBytes: 1024, shell: 'sh' },
    session: { idleDelayMs: 200, ...session },
  } as never, {
    platform,
    isCommandAvailableFn: () => true,
    spawnPty: ((_file: string, _args: string[], spawnOptions: { env: Record<string, string> }) => {
      env = spawnOptions.env;
      return { pid: 4245, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
    }) as never,
  });
  try {
    const id = manager.createSession('claude-tui', platform === 'win32' ? 'cmd' : 'sh', undefined, { envPatch: options.envPatch }).id;
    manager.deleteSession(id, 'direct-session-delete');
    manager.stopAllCwdWatching();
  } finally {
    if (saved === undefined) delete process.env[NAME];
    else process.env[NAME] = saved;
    if (savedWslEnv !== undefined) process.env.WSLENV = savedWslEnv;
  }
  return env;
}

// @req FR-BGSTAB-043 AC-1
test('FR-BGSTAB-043 AC-1: a new terminal carries CLAUDE_CODE_NO_FLICKER=1', () => {
  assert.equal(spawnEnv('linux')[NAME], '1');
  assert.equal(spawnEnv('darwin')[NAME], '1');
  assert.equal(spawnEnv('win32')[NAME], '1');
});

// @req FR-BGSTAB-043 AC-1
test("FR-BGSTAB-043 AC-1: the server's own value does not reach the terminal", () => {
  assert.equal(spawnEnv('linux', {}, { hostValue: '0' })[NAME], '1');
});

// @req FR-BGSTAB-043 AC-2
test('FR-BGSTAB-043 AC-2: session.claudeFullscreenTui false leaves the variable out', () => {
  assert.equal(spawnEnv('linux', { claudeFullscreenTui: false })[NAME], undefined);
  assert.equal(spawnEnv('linux', { claudeFullscreenTui: false }, { hostValue: '1' })[NAME], undefined);
  const windows = spawnEnv('win32', { claudeFullscreenTui: false });
  assert.equal(windows[NAME], undefined);
  assert.equal((windows.WSLENV ?? '').split(':').includes(NAME), false);
  assert.equal(spawnEnv('linux', { claudeFullscreenTui: true })[NAME], '1');
});

// @req FR-BGSTAB-043 AC-3
test('FR-BGSTAB-043 AC-3: a value asked for by name wins', () => {
  assert.equal(spawnEnv('linux', {}, { envPatch: { [NAME]: '0' } })[NAME], '0');
});

// @req FR-BGSTAB-043 AC-4
test('FR-BGSTAB-043 AC-4: on Windows the name is forwarded into WSL shells, and only there', () => {
  assert.equal((spawnEnv('win32').WSLENV ?? '').split(':').includes(NAME), true);
  assert.equal((spawnEnv('linux').WSLENV ?? '').split(':').includes(NAME), false);
});
