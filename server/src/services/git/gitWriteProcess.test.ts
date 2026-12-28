// REL-GIT-001 AC-3, AC-4, AC-6; SEC-GIT-002 AC-5, AC-7: starting one git write and ending it.
// Unit tests use a fake spawn; the Windows tests run the real Job Object helper and real git.
// Run: cwd=server/, npx tsx --test src/services/git/gitWriteProcess.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gitProgram } from './gitProgram.js';
import { GitError } from './gitRunner.js';
import { NO_PROMPT_ENV, WRITE_GIT_OPTIONS, terminalLikeEnv } from './gitWriteEnv.js';
import {
  JOB_HELPER_EXIT,
  WSL_GROUP_SCRIPT,
  findLockFiles,
  lockedPath,
  startJobHelper,
  startWriteProcess,
  windowsCommandLine,
  type WriteProcessDeps,
} from './gitWriteProcess.js';
import { initRepo, tempRoot } from './testRepo.js';

type FakeChild = EventEmitter & {
  pid: number; stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; exitCode: number | null; exited: boolean; written: string; kills: number; kill: () => boolean;
};

function fakeChild(pid = 4242): FakeChild {
  const child = Object.assign(new EventEmitter(), {
    pid, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), exitCode: null as number | null, exited: false, written: '', kills: 0,
    kill: () => { child.kills += 1; return true; },
  });
  child.stdin.on('data', (d: Buffer) => { child.written += d.toString('utf8'); });
  return child;
}

/** The process exits; its pipes stay open until finish (a process it left may still hold them). */
function exit(child: FakeChild, code: number | null) {
  if (child.exited) return;
  child.exited = true;
  child.exitCode = code;
  child.emit('exit', code, null);
}

/** Like a real child: 'exit', then 'close' once the pipes are closed. */
function finish(child: FakeChild, code: number | null) {
  exit(child, code);
  child.stdout.end();
  child.stderr.end();
  setImmediate(() => child.emit('close', code, null));
}

function harness(platform: NodeJS.Platform) {
  const spawned: Array<{ file: string; args: string[]; options: Record<string, any>; child: FakeChild }> = [];
  const execs: string[][] = [];
  const kills: Array<[number, string]> = [];
  const deps: WriteProcessDeps = {
    platform,
    killGraceMs: 30,
    spawn: ((file: string, args: readonly string[], options: Record<string, any>) => {
      const child = fakeChild(4242 + spawned.length);
      spawned.push({ file, args: [...args], options, child });
      return child;
    }) as unknown as WriteProcessDeps['spawn'],
    execFile: async (file: string, args: readonly string[]) => { execs.push([file, ...args]); },
    kill: (pid: number, signal: NodeJS.Signals) => { kills.push([pid, signal]); },
  };
  return { deps, spawned, execs, kills };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const native = (cwd: string) => ({ kind: 'native' as const, cwd });
const BASE = { PATH: 'C:\\bin' };
const SSH = 'ssh -o BatchMode=yes';

// @req REL-GIT-001 AC-4, AC-6
test('REL-GIT-001 AC-4: a local write runs git directly with the write options, the no-prompt variables and no time limit', async () => {
  const h = harness('win32');
  const p = startWriteProcess({ target: native('C:\\r'), args: ['branch', 'x'], env: BASE, sshCommand: SSH, timeoutMs: 10 }, h.deps);
  assert.equal(h.spawned.length, 1);
  const { file, args, options, child } = h.spawned[0];
  assert.equal(file, gitProgram());
  assert.deepEqual(args, [...WRITE_GIT_OPTIONS, 'branch', 'x']);
  assert.equal(options.cwd, 'C:\\r');
  assert.equal(options.windowsHide, true);
  assert.equal(options.detached, false);
  assert.deepEqual(options.env, { ...BASE, ...NO_PROMPT_ENV, GIT_SSH_COMMAND: SSH });
  await tick(60);
  assert.equal(h.execs.length, 0, 'a local write is never ended by a timer');
  child.stdout.write('out'); child.stderr.write('err');
  finish(child, 0);
  assert.deepEqual(await p.done, { code: 0, stdout: 'out', stderr: 'err', aborted: false, timedOut: false, allEnded: true });
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: abort of a local write on Windows ends that git process tree by its PID', async () => {
  const h = harness('win32');
  const p = startWriteProcess({ target: native('C:\\r'), args: ['switch', 'x'], env: BASE, sshCommand: SSH }, h.deps);
  p.abort();
  p.abort();
  assert.deepEqual(h.execs, [['taskkill', '/T', '/F', '/PID', '4242']], 'by PID, once; never by image name');
  finish(h.spawned[0].child, 1);
  const r = await p.done;
  assert.equal(r.aborted, true);
  assert.equal(r.timedOut, false);
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: on POSIX a write is its own process group: abort sends SIGTERM, then SIGKILL', async () => {
  const h = harness('linux');
  const p = startWriteProcess({ target: native('/r'), args: ['switch', 'x'], env: BASE, sshCommand: SSH }, h.deps);
  assert.equal(h.spawned[0].options.detached, true);
  p.abort();
  assert.deepEqual(h.kills, [[-4242, 'SIGTERM']]);
  await tick(60);
  assert.deepEqual(h.kills.at(-1), [-4242, 'SIGKILL'], 'what outlives the grace period is killed');
  finish(h.spawned[0].child, null);
  assert.equal((await p.done).aborted, true);
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: on POSIX a network write past its time limit ends its process group', async () => {
  const h = harness('linux');
  const p = startWriteProcess({ target: native('/r'), args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 20 }, h.deps);
  assert.equal(h.spawned[0].file, gitProgram());
  await tick(40);
  assert.deepEqual(h.kills[0], [-4242, 'SIGTERM']);
  finish(h.spawned[0].child, null);
  const r = await p.done;
  assert.equal(r.timedOut, true);
  assert.equal(r.aborted, false);
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a network write on Windows runs through the Job Object helper', async () => {
  const h = harness('win32');
  const p = startWriteProcess({ target: native('C:\\my repo'), args: ['push', 'origin'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 60_000 }, h.deps);
  const { file, args, options, child } = h.spawned[0];
  assert.equal(file, 'powershell.exe');
  assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
  assert.match(script, /CreateJobObject/);
  assert.match(script, /0x2000/, 'KILL_ON_JOB_CLOSE: a helper that dies takes the job with it');
  assert.match(script, /CREATE_SUSPENDED|0x4 \|/, 'git starts suspended and runs only once it is in the job');
  assert.deepEqual(options.env, { ...BASE, ...NO_PROMPT_ENV, GIT_SSH_COMMAND: SSH });
  const [cmd, cwd] = child.written.split('\n');
  assert.equal(Buffer.from(cmd, 'base64').toString('utf8'), windowsCommandLine(gitProgram(), [...WRITE_GIT_OPTIONS, 'push', 'origin']));
  assert.equal(Buffer.from(cwd, 'base64').toString('utf8'), 'C:\\my repo');
  p.abort();
  assert.match(child.written, /\nabort\n$/);
  finish(child, JOB_HELPER_EXIT.allEnded);
  assert.deepEqual(await p.done, { code: null, stdout: '', stderr: '', aborted: true, timedOut: false, allEnded: true });
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: the job helper tells whether every process ended, and a time limit ends the job', async () => {
  const h = harness('win32');
  const p = startWriteProcess({ target: native('C:\\r'), args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 20 }, h.deps);
  await tick(40);
  assert.match(h.spawned[0].child.written, /\nabort\n$/);
  finish(h.spawned[0].child, JOB_HELPER_EXIT.notAllEnded);
  const r = await p.done;
  assert.deepEqual([r.timedOut, r.aborted, r.allEnded], [true, false, false]);

  const ok = startWriteProcess({ target: native('C:\\r'), args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 60_000 }, h.deps);
  finish(h.spawned[1].child, 1);
  assert.deepEqual(await ok.done, { code: 1, stdout: '', stderr: '', aborted: false, timedOut: false, allEnded: true }, 'git\'s own exit code otherwise');

  const missing = startWriteProcess({ target: native('C:\\r'), args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 60_000 }, h.deps);
  finish(h.spawned[2].child, JOB_HELPER_EXIT.noGit);
  await assert.rejects(missing.done, (e: GitError) => e.code === 'GIT_UNAVAILABLE');
  const broken = startWriteProcess({ target: native('C:\\r'), args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 60_000 }, h.deps);
  h.spawned[3].child.stderr.write('bg-job: assign 5\r\n');
  finish(h.spawned[3].child, JOB_HELPER_EXIT.failed);
  await assert.rejects(broken.done, (e: GitError) => e.code === 'GIT_FAILED' && /assign 5/.test(e.detail));
});

// @req SEC-GIT-002 AC-5, REL-GIT-001 AC-4
test('SEC-GIT-002 AC-5: a WSL write sets the variables inside WSL and runs git in a new Linux process group', async () => {
  const h = harness('win32');
  const p = startWriteProcess({ target: { kind: 'wsl', cwd: '/home/u/r', distro: 'Ubuntu' }, args: ['branch', 'x'], env: BASE, sshCommand: SSH }, h.deps);
  const { file, args, options, child } = h.spawned[0];
  assert.equal(file, 'wsl.exe');
  // WSLENV cannot carry an empty value, so env(1) sets every variable on the Linux side.
  assert.deepEqual(args, ['-d', 'Ubuntu', '-e', 'sh', '-c', WSL_GROUP_SCRIPT, 'sh', 'env',
    'GIT_TERMINAL_PROMPT=0', 'GCM_INTERACTIVE=never', 'GIT_ASKPASS=', 'SSH_ASKPASS=', 'GIT_SSH_COMMAND=' + SSH,
    'git', '-C', '/home/u/r', ...WRITE_GIT_OPTIONS, 'branch', 'x']);
  assert.match(WSL_GROUP_SCRIPT, /setsid/);
  assert.match(WSL_GROUP_SCRIPT, /echo \$\$; exec "\$@"/, 'the group id is printed before git starts, so it never mixes with git output');
  // A shell that runs its last command in its own place (bash 5.1+) would make setsid the group
  // leader wsl.exe started; setsid then forks and exits at once, and wsl.exe ends while git runs.
  assert.match(WSL_GROUP_SCRIPT, /setsid sh -c 'echo \$\$; exec "\$@"' sh "\$@"; exit \$\?$/, 'setsid is never the last command');
  assert.deepEqual(options.env, BASE);
  child.stdout.write('321\nout1\n');
  child.stdout.write('out2');
  finish(child, 0);
  const r = await p.done;
  assert.equal(r.stdout, 'out1\nout2', 'the group id line is not git output');
  assert.equal(h.execs.length, 0);

  const plain = startWriteProcess({ target: { kind: 'wsl', cwd: '/srv/r' }, args: ['branch', 'y'], env: BASE, sshCommand: SSH }, h.deps);
  assert.deepEqual(h.spawned[1].args.slice(0, 2), ['-e', 'sh'], 'no -d without a distro');
  finish(h.spawned[1].child, 0);
  await plain.done;
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: abort of a WSL write ends its Linux process group, also when asked before git started', async () => {
  const h = harness('win32');
  const p = startWriteProcess({ target: { kind: 'wsl', cwd: '/home/u/r', distro: 'Ubuntu' }, args: ['switch', 'x'], env: BASE, sshCommand: SSH }, h.deps);
  const { child } = h.spawned[0];
  p.abort();
  assert.equal(h.execs.length, 0, 'no group yet');
  child.stdout.write('77\n');
  await tick();
  assert.deepEqual(h.execs, [['wsl.exe', '-d', 'Ubuntu', '-e', 'kill', '-TERM', '--', '-77']]);
  finish(child, 143);
  const r = await p.done;
  assert.deepEqual(h.execs.at(-1), ['wsl.exe', '-d', 'Ubuntu', '-e', 'kill', '-KILL', '--', '-77'], 'whatever of the group is left is killed');
  assert.deepEqual([r.aborted, r.allEnded], [true, true]);

  const net = startWriteProcess({ target: { kind: 'wsl', cwd: '/r' }, args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 20 }, h.deps);
  h.spawned[1].child.stdout.write('88\n');
  await tick(40);
  assert.deepEqual(h.execs.at(-1), ['wsl.exe', '-e', 'kill', '-TERM', '--', '-88']);
  finish(h.spawned[1].child, 143);
  assert.equal((await net.done).timedOut, true);
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a write ends when its process exits, even while a process it left behind holds the output open', { timeout: 10_000 }, async () => {
  const h = harness('win32');
  const direct = startWriteProcess({ target: native('C:\\r'), args: ['switch', 'x'], env: BASE, sshCommand: SSH }, h.deps);
  const wsl = startWriteProcess({ target: { kind: 'wsl', cwd: '/r' }, args: ['switch', 'x'], env: BASE, sshCommand: SSH }, h.deps);
  const job = startWriteProcess({ target: native('C:\\r'), args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 60_000 }, h.deps);
  const [d, w, j] = h.spawned.map((s) => s.child);
  d.stdout.write('started'); w.stdout.write('5\nstarted'); j.stdout.write('started');
  await tick();
  // A process a hook started in the background still has the pipes: they never close.
  for (const c of [d, w, j]) exit(c, 0);
  const results = await Promise.all([direct.done, wsl.done, job.done]);
  for (const r of results) assert.deepEqual([r.code, r.stdout, r.aborted, r.timedOut], [0, 'started', false, false]);
  for (const c of [d, w, j]) {
    assert.equal(c.stdout.listenerCount('data'), 0, 'not waited on: what comes later is not read');
    assert.equal(c.stdout.destroyed, false, 'not closed under the process still writing to them');
    assert.equal(c.stdout.readableFlowing, true, 'drained, so that process never blocks on a full pipe');
  }
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a stop or a time limit that comes after git exited changes nothing', { timeout: 10_000 }, async () => {
  const h = harness('win32');
  const direct = startWriteProcess({ target: native('C:\\r'), args: ['switch', 'x'], env: BASE, sshCommand: SSH }, h.deps);
  const job = startWriteProcess({ target: native('C:\\r'), args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 20 }, h.deps);
  const wsl = startWriteProcess({ target: { kind: 'wsl', cwd: '/r' }, args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 20 }, h.deps);
  const [d, j, w] = h.spawned.map((s) => s.child);
  w.stdout.write('9\n');
  await tick();
  for (const c of [d, j, w]) exit(c, 0);
  direct.abort(); job.abort(); wsl.abort();
  await tick(60); // past both time limits and the grace period
  assert.deepEqual(h.execs, [], 'no taskkill, no kill inside WSL');
  assert.doesNotMatch(j.written, /abort/, 'the job helper is not told to stop');
  assert.deepEqual([d.kills, j.kills, w.kills], [0, 0, 0]);
  for (const c of [d, j, w]) finish(c, 0);
  for (const r of await Promise.all([direct.done, job.done, wsl.done])) assert.deepEqual([r.code, r.aborted, r.timedOut], [0, false, false]);
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a stop that has not ended the process after the grace period ends it by force', { timeout: 10_000 }, async () => {
  const h = harness('win32');
  const direct = startWriteProcess({ target: native('C:\\r'), args: ['switch', 'x'], env: BASE, sshCommand: SSH }, h.deps);
  const job = startWriteProcess({ target: native('C:\\r'), args: ['push'], env: BASE, sshCommand: SSH, network: true, timeoutMs: 60_000 }, h.deps);
  // wsl.exe never printed a group id, so there is no group to signal.
  const wsl = startWriteProcess({ target: { kind: 'wsl', cwd: '/r' }, args: ['switch', 'x'], env: BASE, sshCommand: SSH }, h.deps);
  const [d, j, w] = h.spawned.map((s) => s.child);
  direct.abort(); job.abort(); wsl.abort();
  await tick(200);
  // git (taskkill could not run), the helper (closing it ends its job) and wsl.exe.
  assert.deepEqual([d.kills, j.kills, w.kills], [1, 1, 1]);
  for (const c of [d, j, w]) finish(c, null);
  for (const r of await Promise.all([direct.done, job.done, wsl.done])) assert.equal(r.aborted, true);
});

// @req SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: a WSL write hands the no-prompt variables that have a value on to Windows programs git starts there', () => {
  assert.match(WSL_GROUP_SCRIPT, /^export WSLENV="\$\{WSLENV:\+\$WSLENV:\}GIT_TERMINAL_PROMPT:GCM_INTERACTIVE"; /, 'added to what WSLENV already holds');
});

// @req REL-GIT-001 AC-3
test('REL-GIT-001 AC-3: a lock is an absolute path in a .git directory or in the git directories of the repository; any other *.lock path is a file of the project', () => {
  assert.equal(lockedPath("error: unable to unlink old 'yarn.lock': Permission denied"), null);
  assert.equal(lockedPath("error: unable to unlink old 'web/yarn.lock': Permission denied"), null);
  assert.equal(lockedPath("error: unable to unlink old 'yarn.lock': Permission denied\nfatal: Unable to create 'C:/r/.git/index.lock': File exists."), 'C:/r/.git/index.lock');
  assert.equal(lockedPath("fatal: Unable to create 'C:/r/.git/worktrees/w/index.lock': File exists."), 'C:/r/.git/worktrees/w/index.lock');
  assert.equal(lockedPath("fatal: Unable to create 'C:\\r\\.git\\modules\\s\\index.lock': File exists."), 'C:\\r\\.git\\modules\\s\\index.lock');
  assert.equal(lockedPath("fatal: Unable to create '//srv/share/r/.git/index.lock': File exists."), '//srv/share/r/.git/index.lock');
  // A hook's own error on an absolute path in the work tree (Node: "EBUSY: … open '<path>'").
  assert.equal(lockedPath("Error: EBUSY: resource busy or locked, open '/tmp/r/yarn.lock'", ['/tmp/r/.git', '/tmp/r/.git']), null);
  assert.equal(lockedPath("Error: EBUSY: resource busy or locked, open 'C:\\r\\yarn.lock'", ['C:/r/.git', 'C:\\r\\.git']), null);
  // A git directory need not be named .git: a bare repository's worktrees, --separate-git-dir.
  const bare = ['/x/proj.git/worktrees/wt', '/x/proj.git'];
  assert.equal(lockedPath("fatal: Unable to create '/x/proj.git/worktrees/wt/HEAD.lock': File exists.", bare), '/x/proj.git/worktrees/wt/HEAD.lock');
  assert.equal(lockedPath("fatal: Unable to create '/x/proj.git/refs/heads/b.lock': File exists.", bare), '/x/proj.git/refs/heads/b.lock');
  assert.equal(lockedPath("fatal: Unable to create 'D:/gitdirs/sep/index.lock': File exists.", ['d:\\GitDirs\\Sep\\']), 'D:/gitdirs/sep/index.lock', 'slashes and case on Windows');
  assert.equal(lockedPath("fatal: Unable to create 'D:/gitdirs/sep2/index.lock': File exists.", ['D:/gitdirs/sep']), null, 'a folder beside the git directory is not in it');
});

// @req REL-GIT-001 AC-3
test('REL-GIT-001 AC-3: a failure on another process\'s lock names the lock file', () => {
  assert.equal(lockedPath("fatal: Unable to create 'C:/r/.git/index.lock': File exists.\n\nAnother git process seems to be running"), 'C:/r/.git/index.lock');
  assert.equal(lockedPath("error: cannot lock ref 'refs/heads/x': Unable to create '/r/.git/refs/heads/x.lock': File exists."), '/r/.git/refs/heads/x.lock');
  assert.equal(lockedPath('error: could not lock config file C:/r/.git/config: File exists'), 'C:/r/.git/config.lock');
  assert.equal(lockedPath("fatal: '/r/.git/index.lock' 파일을 만들 수 없습니다: File exists."), '/r/.git/index.lock', 'a translated message keeps the quoted path');
  assert.equal(lockedPath("error: pathspec 'x' did not match"), null);
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: lock files left in the git directories are found and left in place', async (t) => {
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const git = path.join(root, '.git');
  const wt = path.join(git, 'worktrees', 'w');
  for (const d of [path.join(git, 'refs', 'heads', 'feat'), path.join(wt, 'refs')]) mkdirSync(d, { recursive: true });
  for (const f of [path.join(git, 'index.lock'), path.join(git, 'config.lock'), path.join(git, 'refs', 'heads', 'feat', 'x.lock'), path.join(git, 'HEAD'), path.join(wt, 'index.lock')]) writeFileSync(f, '');
  const found = await findLockFiles([git, wt, git]);
  assert.deepEqual(found, [path.join(git, 'config.lock'), path.join(git, 'index.lock'), path.join(git, 'refs', 'heads', 'feat', 'x.lock'), path.join(wt, 'index.lock')].sort());
  assert.ok(existsSync(path.join(git, 'index.lock')), 'never removed');
});

// @req SEC-GIT-002 AC-1
test('SEC-GIT-002 AC-1: the helper\'s command line quotes every argument the way git parses it', () => {
  assert.equal(windowsCommandLine('git', ['-c', 'diff.external=', 'a b', 'x"y', 'C:\\a b\\', '', 'C:\\plain\\']),
    'git -c diff.external= "a b" "x\\"y" "C:\\a b\\\\" "" C:\\plain\\');
});

// ---- Windows: the real helper, real processes ----

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const killPid = (pid: number) => { if (alive(pid)) { try { execFileSync('taskkill', ['/F', '/PID', String(pid)], { stdio: 'ignore' }); } catch { /* gone */ } } };
async function waitForPid(file: string, ms = 20_000): Promise<number> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const text = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
    if (/^\d+$/.test(text)) return Number(text);
    await tick(50);
  }
  throw new Error('no pid in ' + file);
}
const slash = (p: string) => p.replace(/\\/g, '/');

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: the Job Object helper ends a grandchild on abort and reports every process ended (Windows)', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows Job Object'); return; }
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const pidFile = path.join(root, 'grand.pid');
  const script = path.join(root, 'grand.cjs');
  writeFileSync(script, "require('fs').writeFileSync(process.argv[2], String(process.pid)); setTimeout(() => {}, 60000);");
  // cmd starts node: node is a grandchild of the helper, not its child.
  const line = 'cmd /c ""' + process.execPath + '" "' + script + '" "' + pidFile + '""';
  const p = startJobHelper(line, root, terminalLikeEnv());
  const grand = await waitForPid(pidFile);
  t.after(() => killPid(grand));
  assert.ok(alive(grand));
  p.abort();
  const r = await p.done;
  assert.deepEqual([r.aborted, r.allEnded], [true, true], 'the job reached 0 active processes');
  assert.equal(alive(grand), false, 'the grandchild ended with the job');
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a network write on Windows ends the MSYS2 children git started; a time limit does the same', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows Job Object'); return; }
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const pidFile = path.join(root, 'sh.pid');
  // An alias runs through git's MSYS2 sh, like a hook; /proc/$$/winpid is its Windows PID.
  const slow = ['-c', 'alias.slow=!cat /proc/$$/winpid > ' + slash(pidFile) + '; sleep 30', 'slow'];
  const p = startWriteProcess({ target: native(root), args: slow, env: terminalLikeEnv(), sshCommand: SSH, network: true, timeoutMs: 120_000 });
  const sh = await waitForPid(pidFile);
  t.after(() => killPid(sh));
  p.abort();
  const r = await p.done;
  assert.deepEqual([r.aborted, r.allEnded], [true, true]);
  assert.equal(alive(sh), false, 'the MSYS2 shell git started is gone');

  const started = Date.now();
  const timed = startWriteProcess({ target: native(root), args: ['-c', 'alias.slow=!sleep 30', 'slow'], env: terminalLikeEnv(), sshCommand: SSH, network: true, timeoutMs: 2500 });
  const tr = await timed.done;
  assert.deepEqual([tr.timedOut, tr.aborted, tr.allEnded], [true, false, true]);
  assert.ok(Date.now() - started < 15_000, 'ended by the time limit, not by sleep');
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a local write on Windows is aborted by ending its process tree', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows process tree'); return; }
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const pidFile = path.join(root, 'sh.pid');
  const p = startWriteProcess({ target: native(root), args: ['-c', 'alias.slow=!cat /proc/$$/winpid > ' + slash(pidFile) + '; sleep 30', 'slow'], env: terminalLikeEnv(), sshCommand: SSH });
  const sh = await waitForPid(pidFile);
  t.after(() => killPid(sh)); // an MSYS2 child may outlive a tree kill (residual risk); the test cleans up its own
  const started = Date.now();
  p.abort();
  const r = await p.done;
  assert.equal(r.aborted, true);
  assert.ok(Date.now() - started < 10_000);
  assert.equal(alive(p.pid!), false, 'git itself ended');
});

// @req SEC-GIT-002 AC-4, SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: git started by either launcher sees the no-prompt variables and the write options (Windows)', async (t) => {
  if (process.platform !== 'win32') { t.skip('both Windows launchers'); return; }
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const base = terminalLikeEnv({ ...process.env, CLAUDECODE: '1', NODE_ENV: 'production' });
  for (const network of [false, true]) {
    const p = startWriteProcess({ target: native(root), args: ['-c', 'alias.envdump=!env', 'envdump'], env: base, sshCommand: SSH, network, timeoutMs: 60_000 });
    const r = await p.done;
    assert.equal(r.code, 0, r.stderr);
    const env = new Map(r.stdout.split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    assert.equal(env.get('GIT_ASKPASS'), '', 'GIT_ASKPASS present and empty (' + (network ? 'job helper' : 'direct') + ')');
    assert.equal(env.get('SSH_ASKPASS'), '');
    assert.equal(env.get('GIT_TERMINAL_PROMPT'), '0');
    assert.equal(env.get('GCM_INTERACTIVE'), 'never');
    assert.equal(env.get('GIT_SSH_COMMAND'), SSH);
    assert.equal(env.has('CLAUDECODE'), false);
    assert.equal(env.has('NODE_ENV'), false);
    assert.match(env.get('GIT_CONFIG_PARAMETERS') ?? '', /'submodule\.recurse'='false'/);
  }
});

// @req SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: a write that needs credentials fails at once and runs no askpass program the repository set', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows git'); return; }
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const r = initRepo(path.join(root, 'r'));
  const marker = path.join(root, 'askpass.marker');
  const askpass = path.join(root, 'askpass.sh');
  writeFileSync(askpass, '#!/bin/sh\necho x > "' + slash(marker) + '"\necho user\n');
  r.git('config', 'core.askPass', slash(askpass));
  const server = createServer((_req, res) => { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="t"' }); res.end(); });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/r.git';
  // No global or system configuration: no credential helper (GCM) takes part.
  const emptyGlobal = path.join(root, 'empty.gitconfig');
  writeFileSync(emptyGlobal, '');
  const base: Record<string, string> = { ...terminalLikeEnv(), GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: '1' };
  delete base.GIT_ASKPASS; delete base.SSH_ASKPASS; delete base.GIT_TERMINAL_PROMPT;

  // Control: plain git runs the askpass program the repository configured.
  await new Promise<void>((res) => execFile('git', ['ls-remote', url], { cwd: r.dir, env: base, windowsHide: true, timeout: 30_000 }, () => res()));
  assert.ok(existsSync(marker), 'control: plain git ran core.askPass (otherwise this check proves nothing)');
  rmMarker(marker);

  const started = Date.now();
  const p = startWriteProcess({ target: native(r.dir), args: ['ls-remote', url], env: base, sshCommand: SSH });
  const res = await p.done;
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /terminal prompts disabled|could not read Username/i);
  assert.equal(existsSync(marker), false, 'core.askPass did not run');
  assert.ok(Date.now() - started < 20_000);
});

function rmMarker(f: string) { try { writeFileSync(f, ''); execFileSync('cmd', ['/c', 'del', '/q', f.replace(/\//g, '\\')], { stdio: 'ignore' }); } catch { /* gone */ } }

// @req SEC-GIT-002 AC-5, REL-GIT-001 AC-4
test('SEC-GIT-002 AC-5: a real WSL write is aborted by ending its Linux process group', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') { t.skip('WSL'); return; }
  const probe = await new Promise<string>((res) => execFile('wsl.exe', ['-e', 'sh', '-c', 'command -v git && command -v setsid'], { windowsHide: true, timeout: 30_000 }, (e, so) => res(e ? '' : String(so))));
  if (!probe.includes('setsid')) { t.skip('no WSL distribution with git and setsid'); return; }
  // A sleep no other process runs: 900-999 s, so a leftover would not live for hours either.
  const tag = 'sleep 9' + String(Date.now()).slice(-2);
  // One -o per column: in procps 3.3 the text after 'pid=' in '-o pid=,args=' is the header, not a column.
  const listLeft = () => new Promise<string>((res) => execFile('wsl.exe', ['-e', 'sh', '-c', 'ps -e -o pid= -o args= | grep "' + tag + '" | grep -v grep || true'], { windowsHide: true }, (_e, so) => res(String(so).trim())));
  const p = startWriteProcess({ target: { kind: 'wsl', cwd: '/tmp' }, args: ['-c', 'alias.slow=!' + tag, 'slow'], env: terminalLikeEnv(), sshCommand: SSH });
  // Whatever the result, the run never waits on the write: abort it, then end by PID what is still there.
  t.after(async () => {
    p.abort();
    await Promise.race([p.done.catch(() => undefined), new Promise((r) => setTimeout(r, 10_000).unref())]);
    for (const line of (await listLeft()).split('\n').filter(Boolean)) {
      const pid = line.trim().split(/\s+/)[0];
      await new Promise((res) => execFile('wsl.exe', ['-e', 'kill', '-KILL', pid], { windowsHide: true }, res));
    }
  });
  const until = Date.now() + 20_000;
  while (Date.now() < until && !(await listLeft())) await tick(200);
  assert.ok(await listLeft(), 'the alias started inside WSL');
  p.abort();
  const r = await p.done;
  assert.equal(r.aborted, true);
  assert.equal(await listLeft(), '', 'nothing of the group is left');
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a real local write ends when git exits, while a process a hook left running still holds its output (Windows)', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows git'); return; }
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const pidFile = path.join(root, 'bg.pid');
  let bg = 0;
  t.after(() => { if (bg) killPid(bg); });
  // Like a hook that starts something in the background: the sleep keeps git's stdout.
  const p = startWriteProcess({ target: native(root), args: ['-c', 'alias.bg=!sleep 30 & cat /proc/$!/winpid > ' + slash(pidFile) + '; echo started', 'bg'], env: terminalLikeEnv(), sshCommand: SSH });
  const started = Date.now();
  const r = await p.done;
  const took = Date.now() - started;
  bg = await waitForPid(pidFile);
  try {
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /started/);
    assert.ok(alive(bg), 'the background process still runs');
    assert.ok(took < 15_000, 'not held until the background process ends: ' + took + ' ms');
  } finally {
    killPid(bg);
  }
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: a process a real local write left running can still write to the output after the write ended (Windows)', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows git'); return; }
  const { root, cleanup } = tempRoot(); t.after(cleanup);
  const marker = path.join(root, 'late.done');
  // It writes after the write ended; had the pipe been closed, that write would end it (SIGPIPE).
  const p = startWriteProcess({ target: native(root), args: ['-c', 'alias.late=!(sleep 3; echo late; touch ' + slash(marker) + ') & echo started', 'late'], env: terminalLikeEnv(), sshCommand: SSH });
  const r = await p.done;
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /started/);
  const end = Date.now() + 20_000;
  while (!existsSync(marker) && Date.now() < end) await tick(100);
  assert.ok(existsSync(marker), 'the process went on past its write');
});

// @req SEC-GIT-002 AC-5
test('SEC-GIT-002 AC-5: a real WSL write returns the exit code of git', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') { t.skip('WSL'); return; }
  const probe = await new Promise<string>((res) => execFile('wsl.exe', ['-e', 'sh', '-c', 'command -v git && command -v setsid'], { windowsHide: true, timeout: 30_000 }, (e, so) => res(e ? '' : String(so))));
  if (!probe.includes('setsid')) { t.skip('no WSL distribution with git and setsid'); return; }
  const p = startWriteProcess({ target: { kind: 'wsl', cwd: '/tmp' }, args: ['-c', 'alias.three=!exit 3', 'three'], env: terminalLikeEnv(), sshCommand: SSH });
  const r = await p.done;
  assert.equal(r.code, 3, r.stderr);
});

// @req SEC-GIT-002 AC-5, SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: a Windows program a real WSL write starts (a credential manager, say) sees the no-prompt variables', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') { t.skip('WSL'); return; }
  const probe = await new Promise<string>((res) => execFile('wsl.exe', ['-e', 'sh', '-c', 'command -v git && command -v setsid && command -v cmd.exe'], { windowsHide: true, timeout: 30_000 }, (e, so) => res(e ? '' : String(so))));
  if (!probe.includes('cmd.exe')) { t.skip('no WSL distribution with git, setsid and Windows interop'); return; }
  const p = startWriteProcess({ target: { kind: 'wsl', cwd: '/tmp' }, args: ['-c', 'alias.winenv=!cmd.exe /c set GCM_INTERACTIVE; cmd.exe /c set GIT_TERMINAL_PROMPT', 'winenv'], env: terminalLikeEnv(), sshCommand: SSH });
  const r = await p.done;
  assert.match(r.stdout, /^GCM_INTERACTIVE=never\r?$/m, r.stdout + r.stderr);
  assert.match(r.stdout, /^GIT_TERMINAL_PROMPT=0\r?$/m, r.stdout + r.stderr);
});
