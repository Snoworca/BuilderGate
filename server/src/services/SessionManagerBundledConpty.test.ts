import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionManager } from './SessionManager.js';
import { shouldUseBundledConpty } from '../utils/ptyPlatformPolicy.js';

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
      if (opts.failDll && o.useConptyDll) throw new Error('Cannot find conpty.dll');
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

test('REL-BGSTAB-062 AC-1 auto below build 22523 (early Windows 11) also uses the bundled dll', () => {
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.22000'), true);
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.22522'), true);
});

test('REL-BGSTAB-062 AC-2 auto from build 22523, or with an unreadable build, keeps the inbox ConPTY', () => {
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.22523'), false);
  assert.equal(shouldUseBundledConpty('auto', 'win32', '10.0.26100'), false);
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

test('REL-BGSTAB-062 AC-5 winpty and non-Windows sessions never pass useConptyDll', () => {
  assert.deepEqual(run({ useConpty: false, bundledConpty: 'always' }).map((call) => call.useConptyDll), [undefined]);
  assert.equal(shouldUseBundledConpty('always', 'linux', '6.6.0'), false);
  assert.equal(shouldUseBundledConpty('auto', 'darwin', '24.0.0'), false);
});
