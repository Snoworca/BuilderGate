import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DefaultProcessTreeTerminator,
  createDefaultProcessInfoProvider,
  readProcessStartIdentity,
} from './processTreeTerminator.js';
import type { SessionProcessMetadata } from '../types/ws-protocol.js';

/**
 * FR-BGSTAB-046 (#118).
 *
 * macOS has no /proc, so the identity capture, the verification snapshot and
 * the cwd check all came back empty and every enforce-mode cleanup ended as
 * `skipped-unverified` (12,764 failed capture retries observed on one Mac).
 * The darwin path reads the same facts from `ps` and `lsof`, asynchronously.
 */

type ExecCall = { file: string; args: readonly string[]; options: { timeout?: number; env?: NodeJS.ProcessEnv } };

interface DarwinFixture {
  /** `ps -o pgid=,ppid=,stat=,lstart= -p <pid>` rows by pid; missing pid = ps exits 1. */
  stat: Map<number, string>;
  /** `ps -A -o pid=,ppid=,stat=` table. */
  table: string;
  /** cwd by pid for lsof; missing = lsof exits 1. */
  cwd: Map<number, string>;
}

function darwinExecFile(calls: ExecCall[], fixture: DarwinFixture) {
  return ((
    file: string,
    args: readonly string[],
    options: ExecCall['options'],
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    calls.push({ file, args, options });
    const pidArg = Number(args[args.indexOf('-p') + 1]);
    let result: { error: Error | null; stdout: string };
    if (file === '/bin/ps' && args.includes('-A')) {
      result = { error: null, stdout: fixture.table };
    } else if (file === '/bin/ps') {
      const row = fixture.stat.get(pidArg);
      result = row === undefined ? { error: new Error('exit 1'), stdout: '' } : { error: null, stdout: `${row}\n` };
    } else if (file === '/usr/sbin/lsof') {
      const cwd = fixture.cwd.get(pidArg);
      result = cwd === undefined
        ? { error: new Error('exit 1'), stdout: '' }
        : { error: null, stdout: `p${pidArg}\nfcwd\nn${cwd}\n` };
    } else {
      result = { error: new Error(`unexpected command ${file}`), stdout: '' };
    }
    queueMicrotask(() => callback(result.error, result.stdout, ''));
    return {} as never;
  }) as never;
}

const LSTART = 'Wed Dec  9 20:36:29 2026';

function liveFixture(rootPid: number): DarwinFixture {
  return {
    stat: new Map([[rootPid, `  ${rootPid}     1 Ss   ${LSTART}`]]),
    table: [
      `    1     0 Ss`,
      `${rootPid}     1 Ss`,
      `  700 ${rootPid} S`,
      `  701 ${rootPid} Z`,
      `  800   700 S`,
      `  900     1 S`,
    ].join('\n'),
    cwd: new Map([[rootPid, '/Users/dev/work']]),
  };
}

function darwinMetadata(rootPid: number, overrides: Partial<SessionProcessMetadata> = {}): SessionProcessMetadata {
  return {
    rootPid,
    shellCommand: '/bin/zsh',
    shellArgs: [],
    shellType: 'zsh',
    cwd: '/Users/dev/work',
    platform: 'darwin',
    backend: 'unix',
    launchedAt: new Date().toISOString(),
    osStartIdentity: `darwin:${rootPid}:Wed Dec 9 20:36:29 2026`,
    ...overrides,
  } as SessionProcessMetadata;
}

// --- AC-1: identity capture --------------------------------------------------

test('FR-BGSTAB-046 AC-1 darwin captures the start identity from ps lstart, asynchronously with a timeout', async () => {
  const pid = process.pid;
  const calls: ExecCall[] = [];
  const identity = await readProcessStartIdentity(pid, 'darwin', darwinExecFile(calls, liveFixture(pid)), 4_000);

  assert.equal(identity, `darwin:${pid}:Wed Dec 9 20:36:29 2026`);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, '/bin/ps');
  assert.deepEqual(calls[0]!.args.slice(-2), ['-p', String(pid)]);
  assert.equal(calls[0]!.options.timeout, 4_000);
  // lstart is locale-formatted; a fixed locale keeps capture and verification comparable.
  assert.equal(calls[0]!.options.env?.LC_ALL, 'C');
});

test('FR-BGSTAB-046 AC-1 capture and verification compute the same identity string', async () => {
  const pid = process.pid;
  const execFileFn = darwinExecFile([], liveFixture(pid));
  const captured = await readProcessStartIdentity(pid, 'darwin', execFileFn);
  const verified = (await createDefaultProcessInfoProvider({ platform: 'darwin', execFileFn })(pid)).startIdentity;

  assert.ok(captured);
  assert.equal(verified, captured);
});

test('FR-BGSTAB-046 AC-1 a failed ps query yields no identity rather than throwing', async () => {
  const pid = process.pid;
  const fixture = liveFixture(pid);
  fixture.stat.clear();
  const identity = await readProcessStartIdentity(pid, 'darwin', darwinExecFile([], fixture));
  assert.equal(identity, null);
});

// --- AC-2: process snapshot ---------------------------------------------------

test('FR-BGSTAB-046 AC-2 darwin snapshot fills identity, cwd, process group and live descendants', async () => {
  const pid = process.pid;
  const calls: ExecCall[] = [];
  const provider = createDefaultProcessInfoProvider({
    platform: 'darwin',
    execFileFn: darwinExecFile(calls, liveFixture(pid)),
    processInfoTimeoutMs: 7_000,
  });

  const info = await provider(pid);

  assert.equal(info.running, true);
  assert.equal(info.startIdentity, `darwin:${pid}:Wed Dec 9 20:36:29 2026`);
  assert.equal(info.cwd, '/Users/dev/work');
  assert.equal(info.processGroupId, pid);
  // Breadth-first, zombies (701) and unrelated processes (900) excluded.
  assert.deepEqual(info.childPids, [700, 800]);
  assert.ok(calls.every(call => call.options.timeout === 7_000), 'every query carries the timeout');
});

test('FR-BGSTAB-046 AC-2 a zombie root is reported as not running', async () => {
  const pid = process.pid;
  const fixture = liveFixture(pid);
  fixture.stat.set(pid, `  ${pid}     1 Z    ${LSTART}`);
  const info = await createDefaultProcessInfoProvider({ platform: 'darwin', execFileFn: darwinExecFile([], fixture) })(pid);
  assert.equal(info.running, false);
});

test('FR-BGSTAB-046 AC-2 a process ps cannot find is reported as not running', async () => {
  const absentPid = 2_147_000_000;
  const fixture = liveFixture(absentPid);
  fixture.stat.clear();
  const info = await createDefaultProcessInfoProvider({ platform: 'darwin', execFileFn: darwinExecFile([], fixture) })(absentPid);
  assert.equal(info.running, false);
  assert.equal(info.startIdentity, null);
  assert.deepEqual(info.childPids, []);
});

// --- AC-3: verified enforce-mode termination -----------------------------------

test('FR-BGSTAB-046 AC-3 darwin passes verification and signals the tree leaf-first', async () => {
  // A live pid, so liveness is decided by the ps fixture and not by the host.
  const pid = process.pid;
  const fixture = liveFixture(pid);
  const killCalls: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];
  const terminator = new DefaultProcessTreeTerminator({
    platform: 'darwin',
    execFileFn: darwinExecFile([], fixture),
    killFn: (target, signal) => {
      killCalls.push({ pid: target, signal });
      // Everything signalled is gone: the root is left as an unreaped zombie.
      fixture.stat.set(pid, `  ${pid}     1 Z    ${LSTART}`);
      fixture.table = '    1     0 Ss';
    },
    processLivenessProbe: () => false,
  });

  const result = await terminator.terminate(darwinMetadata(pid), {
    gracefulWaitMs: 200, forceWaitMs: 200, descendantSampleLimit: 16,
  });

  assert.equal(result.status, 'completed', result.message);
  assert.equal(result.method, 'posix-leaf-first');
  assert.deepEqual(killCalls.map(call => call.pid), [800, 700, pid]);
  assert.ok(killCalls.every(call => call.signal === 'SIGTERM'));
});

test('FR-BGSTAB-046 AC-3 a session cwd reached through a symlink matches the physical cwd lsof reports', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'fr-bgstab-046-'));
  try {
    const real = path.join(base, 'real');
    const link = path.join(base, 'link');
    mkdirSync(real);
    symlinkSync(real, link);
    const pid = process.pid;
    const fixture = liveFixture(pid);
    fixture.cwd.set(pid, realpathSync(real));
    const terminator = new DefaultProcessTreeTerminator({ platform: 'darwin', execFileFn: darwinExecFile([], fixture) });

    const inspection = await terminator.inspect(darwinMetadata(pid, { cwd: link }));

    assert.equal(inspection.status, 'degraded', inspection.message);
    assert.equal(inspection.verifiedRootPid, pid);
    assert.deepEqual(inspection.descendantPids, [700, 800]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('FR-BGSTAB-046 AC-3 a different cwd or identity is still refused on darwin', async () => {
  const pid = process.pid;
  const terminator = new DefaultProcessTreeTerminator({
    platform: 'darwin',
    execFileFn: darwinExecFile([], liveFixture(pid)),
    killFn: () => { throw new Error('nothing may be signalled'); },
  });

  const wrongCwd = await terminator.inspect(darwinMetadata(pid, { cwd: '/Users/dev/elsewhere' }));
  assert.equal(wrongCwd.status, 'skipped-unverified');
  const wrongIdentity = await terminator.inspect(darwinMetadata(pid, { osStartIdentity: `darwin:${pid}:Thu Dec 10 01:00:00 2026` }));
  assert.equal(wrongIdentity.status, 'skipped-unverified');
});

// --- AC-4: other platforms unchanged ---------------------------------------------

test('FR-BGSTAB-046 AC-4 linux never runs ps or lsof', async () => {
  const calls: ExecCall[] = [];
  const execFileFn = darwinExecFile(calls, liveFixture(process.pid));
  await readProcessStartIdentity(process.pid, 'linux', execFileFn);
  await createDefaultProcessInfoProvider({ platform: 'linux', execFileFn })(process.pid);
  assert.deepEqual(calls, []);
});

// --- AC-3 real tree on macOS ----------------------------------------------------

function waitFor<T>(probe: () => Promise<T | null>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    for (;;) {
      const value = await probe();
      if (value !== null) return value;
      if (Date.now() > deadline) throw new Error('timed out waiting');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  })();
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('FR-BGSTAB-046 AC-1 AC-3 a real darwin tree is identified and enforce-mode kills the grandchild', { skip: process.platform !== 'darwin' }, async () => {
  // tmpdir() is /var/folders/... -> /private/var/folders/...: the symlinked
  // form is what a shell reports, the physical one is what lsof reports.
  const cwd = mkdtempSync(path.join(tmpdir(), 'fr-bgstab-046-tree-'));
  // root sh -> child sh (kept alive by "; true", so it does not exec) -> sleep.
  // detached: the tree gets its own process group, so the cleanup below can
  // reach every process this test started (and only those) even on failure.
  const root = spawn('/bin/sh', ['-c', '/bin/sh -c "sleep 300; true" & wait'], { cwd, stdio: 'ignore', detached: true });
  const spawned: number[] = [];
  try {
    const rootPid = root.pid!;
    spawned.push(rootPid);
    const provider = createDefaultProcessInfoProvider({ platform: 'darwin' });
    const descendants = await waitFor(async () => {
      const info = await provider(rootPid);
      return (info.childPids?.length ?? 0) >= 2 ? info.childPids! : null;
    }, 5_000);
    spawned.push(...descendants);
    const grandchild = descendants[descendants.length - 1]!;

    const identity = await readProcessStartIdentity(rootPid, 'darwin');
    assert.match(identity ?? '', new RegExp(`^darwin:${rootPid}:\\w{3} \\w{3} +\\d+ \\d\\d:\\d\\d:\\d\\d \\d{4}$`));

    const terminator = new DefaultProcessTreeTerminator({ platform: 'darwin' });
    const result = await terminator.terminate(darwinMetadata(rootPid, { cwd, osStartIdentity: identity }), {
      gracefulWaitMs: 1_500, forceWaitMs: 1_500, descendantSampleLimit: 64,
    });

    assert.equal(result.status, 'completed', `${result.message ?? ''} remaining=${result.remainingPids} unverified=${result.unverifiedPids}`);
    assert.equal(result.method, 'posix-leaf-first');
    assert.ok(result.terminatedPids.includes(grandchild), `grandchild ${grandchild} not signalled: ${result.terminatedPids}`);
    await waitFor(async () => (descendants.some(alive) ? null : true), 3_000);
    assert.deepEqual(descendants.filter(alive), [], 'descendants survived');
  } finally {
    try { process.kill(-root.pid!, 'SIGKILL'); } catch { /* group already gone */ }
    for (const pid of spawned.reverse()) {
      if (alive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
    rmSync(cwd, { recursive: true, force: true });
  }
});
