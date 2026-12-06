// FR-BGSTAB-045 (#387): the cwd tracking hook is typed into bash, sh, cmd and zsh on Windows
// 500 ms after the session starts. Input written before that used to reach the PTY at once, so
// a line the user was typing was split by the hook line and the shell answered command not found.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { SessionManager } from './SessionManager.js';

const HOOK_DELAY_MS = 500;

interface HarnessOptions {
  platform: NodeJS.Platform;
  shell: 'bash' | 'sh' | 'zsh' | 'cmd' | 'powershell';
  wslZsh?: boolean;
}

function createHarness(t: TestContext, options: HarnessOptions) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writes: string[] = [];
  const spawned: string[] = [];
  const manager = new SessionManager({
    pty: { termName: 'xterm-256color', defaultCols: 80, defaultRows: 24, useConpty: true, scrollbackLines: 1000, maxSnapshotBytes: 16, shell: options.shell },
    session: { idleDelayMs: 40, runningDelayMs: 30 },
  } as never, {
    platform: options.platform,
    isCommandAvailableFn: () => true,
    spawnPty: ((file: string, _args: string[], ptyOptions: { cols?: number; rows?: number }) => {
      spawned.push(file);
      return {
        pid: 1, cols: ptyOptions.cols ?? 80, rows: ptyOptions.rows ?? 24, process: file, handleFlowControl: false,
        onData() { return { dispose() {} }; },
        onExit() { return { dispose() {} }; },
        write(data: string) { writes.push(data); },
        resize() {}, kill() {},
      };
    }) as never,
  } as never);
  if (options.wslZsh) {
    (manager as unknown as { commandProbes: Map<string, boolean> }).commandProbes.set('wsl:zsh', true);
  }
  const id = manager.createSession('cwd-hook-hold', options.shell, process.cwd()).id;
  t.after(() => {
    manager.deleteSession(id);
    manager.stopAllCwdWatching();
  });
  return {
    manager,
    id,
    writes,
    spawned,
    tick: (ms: number) => t.mock.timers.tick(ms),
  };
}

test('FR-BGSTAB-045 AC-1 AC-2: input written before the bash hook reaches the PTY only after the hook', (t) => {
  const h = createHarness(t, { platform: 'linux', shell: 'bash' });
  h.tick(400);
  assert.equal(h.manager.writeInputDetailed(h.id, 'echo X\r').ok, true, 'held input is accepted');
  assert.deepEqual(h.writes, [], 'nothing of the input reaches the PTY before the hook');

  h.tick(HOOK_DELAY_MS - 400 - 1);
  assert.deepEqual(h.writes, [], 'the hold lasts until the hook delay');

  h.tick(1);
  assert.equal(h.writes.length, 2, `the hook and the held input are written at the hook delay: ${JSON.stringify(h.writes)}`);
  assert.match(h.writes[0], /^ PROMPT_COMMAND='printf "%s" "\$PWD" > "[^"]+"'\r$/u);
  assert.equal(h.writes[1], 'echo X\r');
});

test('FR-BGSTAB-045 AC-1 AC-2: several held inputs keep their arrival order and none is dropped', (t) => {
  const h = createHarness(t, { platform: 'linux', shell: 'bash' });
  h.tick(100);
  assert.equal(h.manager.writeInputDetailed(h.id, 'ec').ok, true);
  h.tick(100);
  assert.equal(h.manager.writeInput(h.id, 'ho '), true, 'injected input (MCP, messenger, restore) is held like typing');
  h.tick(100);
  assert.equal(h.manager.writeInputDetailed(h.id, '\x03').ok, true);
  assert.equal(h.manager.writeInputDetailed(h.id, 'ls\r').ok, true);
  assert.deepEqual(h.writes, []);

  h.tick(HOOK_DELAY_MS - 300);
  assert.match(h.writes[0] ?? '', /PROMPT_COMMAND=/u);
  assert.deepEqual(h.writes.slice(1), ['ec', 'ho ', '\x03', 'ls\r']);
});

test('FR-BGSTAB-045 AC-5: input written after the hook reaches the PTY at once', (t) => {
  const h = createHarness(t, { platform: 'linux', shell: 'bash' });
  h.tick(HOOK_DELAY_MS);
  assert.equal(h.writes.length, 1, 'precondition: only the hook is written');

  assert.equal(h.manager.writeInputDetailed(h.id, 'ls\r').ok, true);
  assert.deepEqual(h.writes.slice(1), ['ls\r'], 'no timer has to run for input after the hook');
  assert.equal(h.manager.writeInput(h.id, 'pwd\r'), true);
  assert.deepEqual(h.writes.slice(1), ['ls\r', 'pwd\r']);
});

const TYPED_HOOK_SHELLS: Array<HarnessOptions & { name: string; spawns: string; hook: RegExp }> = [
  { name: 'sh', platform: 'linux', shell: 'sh', spawns: 'sh', hook: /^ PS1='/u },
  { name: 'cmd', platform: 'win32', shell: 'cmd', spawns: 'cmd.exe', hook: /function Global:prompt/u },
  { name: 'bash on Windows', platform: 'win32', shell: 'bash', spawns: 'wsl.exe', hook: /^ PROMPT_COMMAND='/u },
  { name: 'zsh on Windows', platform: 'win32', shell: 'zsh', wslZsh: true, spawns: 'wsl.exe', hook: /^ precmd\(\) \{/u },
];

for (const shell of TYPED_HOOK_SHELLS) {
  test(`FR-BGSTAB-045 AC-1: ${shell.name} holds input until its typed hook is written`, (t) => {
    const h = createHarness(t, shell);
    assert.deepEqual(h.spawned, [shell.spawns], 'precondition: the intended shell was started');
    assert.equal(h.manager.writeInputDetailed(h.id, 'echo X\r').ok, true);
    h.tick(HOOK_DELAY_MS - 1);
    assert.deepEqual(h.writes, []);

    h.tick(1);
    assert.equal(h.writes.length, 2, JSON.stringify(h.writes));
    assert.match(h.writes[0], shell.hook);
    assert.equal(h.writes[1], 'echo X\r');
  });
}

const UNTYPED_HOOK_SHELLS: Array<HarnessOptions & { name: string; spawns: string }> = [
  { name: 'PowerShell', platform: 'win32', shell: 'powershell', spawns: 'powershell.exe' },
  { name: 'zsh off Windows', platform: 'linux', shell: 'zsh', spawns: 'zsh' },
];

for (const shell of UNTYPED_HOOK_SHELLS) {
  test(`FR-BGSTAB-045 AC-3: ${shell.name} gets no typed hook, so its input is written at once`, (t) => {
    const h = createHarness(t, shell);
    assert.deepEqual(h.spawned, [shell.spawns], 'precondition: the intended shell was started');
    assert.equal(h.manager.writeInputDetailed(h.id, 'echo X\r').ok, true);
    assert.deepEqual(h.writes, ['echo X\r'], 'no hold without a typed hook');

    h.tick(HOOK_DELAY_MS * 10);
    assert.deepEqual(h.writes, ['echo X\r'], 'precondition: this shell never gets a typed hook');
  });
}

test('FR-BGSTAB-045 AC-4: a session closed before the hook drops its held input and its hook timer', (t) => {
  const h = createHarness(t, { platform: 'linux', shell: 'bash' });
  h.tick(100);
  assert.equal(h.manager.writeInputDetailed(h.id, 'echo X\r').ok, true);
  assert.equal(h.manager.deleteSession(h.id), true);

  h.tick(HOOK_DELAY_MS * 10);
  assert.deepEqual(h.writes, [], 'neither the held input nor the hook is written to a closed session');
});

test('FR-BGSTAB-045 AC-1: restore input released by startup readiness before the hook is held too', (t) => {
  const h = createHarness(t, { platform: 'linux', shell: 'bash' });
  h.manager.scheduleRestoreInput(h.id, 'claude --resume abc\r', { delayMs: 0 });
  h.tick(1);
  const internals = h.manager as unknown as {
    sessions: Map<string, unknown>;
    markSessionStartupReady(id: string, data: unknown, reason: string): void;
  };
  internals.markSessionStartupReady(h.id, internals.sessions.get(h.id), 'startup_ready_fallback');
  assert.deepEqual(h.writes, [], 'restore input goes through the same hold');

  h.tick(HOOK_DELAY_MS);
  assert.match(h.writes[0] ?? '', /PROMPT_COMMAND=/u);
  assert.equal(h.writes.slice(1).join(''), 'claude --resume abc\r');
});
