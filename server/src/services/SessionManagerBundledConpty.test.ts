import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionManager } from './SessionManager.js';
import { shouldUseBundledConpty } from '../utils/ptyPlatformPolicy.js';
import { createStartupDa1Responder, guardBundledConptyLifecycle } from '../utils/bundledConptyLifecycle.js';

/**
 * REL-BGSTAB-062 — Windows 10 ConPTY sessions use node-pty's bundled conpty.dll.
 *
 * Measured on Windows 10 19045 (#353): the inbox ConPTY consumed ?1049h, ?1000h and
 * ?1006h, so the browser terminal never turned on mouse reporting and the wheel scrolled
 * its own scrollback instead of Claude Code's conversation. The bundled conpty.dll passed
 * the same requests through. The inbox fix is reported at Windows 11 build 22523.
 */

interface SpawnCall {
  useConpty?: boolean;
  useConptyDll?: boolean;
}

function fakePty() {
  return { pid: 4242, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
}

interface RunOptions {
  platform?: NodeJS.Platform;
  osRelease?: string;
  useConpty?: boolean;
  bundledConpty?: 'auto' | 'always' | 'never';
  failDll?: boolean;
  spawnError?: string;
}

function run(opts: RunOptions): SpawnCall[] {
  const calls: SpawnCall[] = [];
  const platform = opts.platform ?? 'win32';
  const manager = new SessionManager({
    pty: {
      termName: 'xterm-256color',
      defaultCols: 80,
      defaultRows: 24,
      useConpty: opts.useConpty ?? true,
      ...(opts.bundledConpty === undefined ? {} : { bundledConpty: opts.bundledConpty }),
      scrollbackLines: 100,
      maxSnapshotBytes: 1024,
      shell: 'bash',
    },
    session: { idleDelayMs: 200 },
  } as never, {
    platform,
    osRelease: opts.osRelease ?? '10.0.19045',
    isCommandAvailableFn: () => true,
    spawnPty: ((_f: string, _a: string[], o: SpawnCall) => {
      calls.push({ useConpty: o.useConpty, useConptyDll: o.useConptyDll });
      if (opts.failDll && o.useConptyDll) throw new Error(opts.spawnError ?? 'Cannot find conpty.dll');
      return fakePty();
    }) as never,
  } as never);
  const id = manager.createSession('bundled-conpty', 'bash').id;
  try {
    return calls.filter((call) => call.useConpty !== undefined);
  } finally {
    manager.deleteSession(id, 'direct-session-delete');
    manager.stopAllCwdWatching();
  }
}

test('REL-BGSTAB-062 AC-1 auto on Windows 10 spawns ConPTY sessions with the bundled dll', () => {
  const calls = run({ osRelease: '10.0.19045' });
  assert.deepEqual(calls.map((call) => call.useConptyDll), [true]);
});

test('REL-BGSTAB-062 AC-1 auto from build 19041 below build 22523 (early Windows 11) also uses the bundled dll', () => {
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.19041'), true);
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.22000'), true);
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.22522'), true);
});

test('REL-BGSTAB-062 AC-2 auto from build 22523, or with an unreadable build, keeps the inbox ConPTY', () => {
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.22523'), false);
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.26100'), false);
  // Windows 10 before 2004 (19041) is out of support and the bundled dll was never run there.
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.17763'), false);
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.19040'), false);
  for (const release of ['', 'garbage', '10.0']) {
    assert.equal(shouldUseBundledConpty('auto', 'win32', release), false, JSON.stringify(release));
  }
  const calls = run({ osRelease: '10.0.22631' });
  assert.deepEqual(calls.map((call) => call.useConptyDll ?? false), [false]);
});

test('REL-BGSTAB-062 AC-3 always uses the dll on any build; never keeps the inbox ConPTY', () => {
  assert.deepEqual(run({ osRelease: '10.0.26100', bundledConpty: 'always' }).map((call) => call.useConptyDll), [true]);
  assert.deepEqual(run({ osRelease: '10.0.19045', bundledConpty: 'never' }).map((call) => call.useConptyDll ?? false), [false]);
});

test('REL-BGSTAB-062 AC-4 a dll that fails to load respawns the session on the inbox ConPTY', () => {
  const calls = run({ osRelease: '10.0.19045', failDll: true });
  assert.deepEqual(calls.map((call) => call.useConptyDll ?? false), [true, false]);
});

test('REL-BGSTAB-062 AC-4 OpenConsole.exe that cannot start also respawns the session on the inbox ConPTY', () => {
  const calls = run({ osRelease: '10.0.19045', failDll: true, spawnError: 'Cannot launch conpty' });
  assert.deepEqual(calls.map((call) => call.useConptyDll ?? false), [true, false]);
});

test('REL-BGSTAB-062 AC-4 a spawn error that is not about conpty.dll is not retried on the inbox ConPTY', () => {
  assert.throws(() => run({ osRelease: '10.0.19045', failDll: true, spawnError: 'File not found: bash' }), /File not found: bash/);
});

test('REL-BGSTAB-062 AC-5 winpty and non-Windows sessions never pass useConptyDll', () => {
  assert.deepEqual(run({ useConpty: false, bundledConpty: 'always' }).map((call) => call.useConptyDll), [undefined]);
  assert.equal(shouldUseBundledConpty('always', 'linux', '6.6.0'), false);
  assert.equal(shouldUseBundledConpty('auto', 'darwin', '24.0.0'), false);
});

interface FakeAgent {
  disposed: number;
  inDestroyed: number;
  _conoutSocketWorker: { dispose(): void };
  _inSocket: { destroy(): void };
}

function fakeDllPty() {
  let exitCb: ((e: { exitCode: number }) => void) | undefined;
  const agent: FakeAgent = {
    disposed: 0,
    inDestroyed: 0,
    _conoutSocketWorker: { dispose: () => { agent.disposed += 1; } },
    _inSocket: { destroy: () => { agent.inDestroyed += 1; } },
  };
  const pty = {
    _agent: agent,
    exited: false,
    killed: 0,
    onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
    kill() { pty.killed += 1; },
    resize(_cols: number, _rows: number) { if (pty.exited) throw new Error('Cannot resize a pty that has already exited'); },
    exit() { pty.exited = true; exitCb?.({ exitCode: 0 }); },
  };
  return { pty, agent };
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('REL-BGSTAB-062 AC-6 a killed bundled-dll session releases its conout worker and input pipe', async () => {
  const { pty, agent } = fakeDllPty();
  assert.equal(guardBundledConptyLifecycle(pty, { releaseDelayMs: 5 }), true);
  pty.kill();
  assert.equal(pty.killed, 1);
  assert.equal(agent.disposed, 0, 'released only after the delay, so the last output still flows');
  await tick(30);
  assert.deepEqual([agent.disposed, agent.inDestroyed], [1, 1]);
  pty.exit();
  await tick(30);
  assert.deepEqual([agent.disposed, agent.inDestroyed], [1, 1], 'released once');
});

test('REL-BGSTAB-062 AC-6 a bundled-dll session whose shell exits releases its conout worker and input pipe', async () => {
  const { pty, agent } = fakeDllPty();
  guardBundledConptyLifecycle(pty, { releaseDelayMs: 5 });
  pty.exit();
  await tick(30);
  assert.deepEqual([agent.disposed, agent.inDestroyed], [1, 1]);
});

test('REL-BGSTAB-062 AC-6 resizing a bundled-dll session after its shell exited does not throw', () => {
  const { pty } = fakeDllPty();
  guardBundledConptyLifecycle(pty, { releaseDelayMs: 5 });
  pty.exit();
  assert.doesNotThrow(() => pty.resize(100, 30));
  assert.equal(guardBundledConptyLifecycle({ kill() {} }, { releaseDelayMs: 5 }), false, 'no agent, nothing to guard');
});

test('REL-BGSTAB-062 AC-7 the startup DA1 query is answered once on the server and kept from the browser', () => {
  const writes: string[] = [];
  const filter = createStartupDa1Responder((data) => writes.push(data));
  assert.equal(filter('\x1b[1t\x1b[c\x1b[?1004h\x1b[?9001h'), '\x1b[1t\x1b[?1004h\x1b[?9001h');
  assert.deepEqual(writes, ['\x1b[?1;2c']);
  assert.equal(filter('PS> \x1b[c'), 'PS> \x1b[c', 'a later query is the program\'s and goes to the browser');
  assert.deepEqual(writes, ['\x1b[?1;2c']);
});

test('REL-BGSTAB-062 AC-7 the DA1 responder stops looking after the startup bytes', () => {
  const writes: string[] = [];
  const filter = createStartupDa1Responder((data) => writes.push(data), 16);
  assert.equal(filter('x'.repeat(20)), 'x'.repeat(20));
  assert.equal(filter('\x1b[c'), '\x1b[c');
  assert.deepEqual(writes, []);
});

test('REL-BGSTAB-062 AC-7 a bundled-dll session answers the startup DA1 itself; an inbox session does not', () => {
  const observe = (osRelease: string) => {
    const writes: string[] = [];
    const hold: { emit?: (data: string) => void } = {};
    const manager = new SessionManager({
      pty: { termName: 'xterm-256color', defaultCols: 80, defaultRows: 24, useConpty: true, scrollbackLines: 100, maxSnapshotBytes: 1024, shell: 'bash' },
      session: { idleDelayMs: 200 },
    } as never, {
      platform: 'win32',
      osRelease,
      isCommandAvailableFn: () => true,
      spawnPty: (() => ({
        pid: 4243,
        onData: (cb: (data: string) => void) => { hold.emit = cb; return { dispose() {} }; },
        onExit: () => ({ dispose() {} }),
        write: (data: string) => { writes.push(data); },
        resize: () => {},
        kill: () => {},
      })) as never,
    } as never);
    const id = manager.createSession('bundled-conpty-da1', 'bash').id;
    try {
      hold.emit?.('\x1b[1t\x1b[c\x1b[?1004h');
      return writes.filter((data) => data === '\x1b[?1;2c').length;
    } finally {
      manager.deleteSession(id, 'direct-session-delete');
      manager.stopAllCwdWatching();
    }
  };
  assert.equal(observe('10.0.19045'), 1);
  assert.equal(observe('10.0.26100'), 0);
});
