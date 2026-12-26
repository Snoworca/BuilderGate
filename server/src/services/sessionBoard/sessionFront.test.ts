// FR-TGS-002 AC-3, FR-DEC-006 AC-3, FR-SBOARD-001 AC-2: what is in front of a terminal, asked of a real bash in a real PTY,
// and the one rule that decides from it whether an agent gets the text.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as pty from 'node-pty';
import { isAgentSession, isAgentStarting, isAgentUnsure } from './agentPresence.js';
import { programOf } from '../agentSession/commandProgram.js';
import type { ProcessInfo } from '../agentSession/agentSessionResolver.js';
import { forwardTerminalIdToWsl, parseWslProcesses, readWslProcesses, TERMINAL_ID_ENV, WSL_PROCESSES_SCRIPT, type TerminalProcess } from '../agentSession/wslProcesses.js';
import { listProcesses } from '../agentSession/processList.js';
import { installNodePtySpawnHelperGuard } from '../../utils/nodePtySpawnHelper.js';
import { SessionFrontReader, type SessionFront } from './sessionFront.js';

const LINUX = { skip: process.platform === 'linux' ? false : 'reads /proc' };
// npm leaves the helper of node-pty without the right to run on macOS.
if (process.platform === 'darwin') installNodePtySpawnHelperGuard();
const MACOS = { skip: process.platform === 'darwin' ? false : 'reads ps of macOS' };
/** What open_agent registers for `sleep 25; NAME=op1 .../claude`: the first word of the command, and never taken back. */
const REGISTERED = { foregroundAppId: null, runningCommand: null, agentKind: 'sleep', agentStatus: 'ready' };

type Look = (pid: number, id: string, programs?: readonly string[]) => SessionFront | undefined | Promise<SessionFront | undefined>;
const linux = new SessionFrontReader({ listProcesses: async () => [] });
const fromProc: Look = (pid, id, programs) => linux.read({ pid, id, inWsl: false, programs });
/** What a Windows server does for a WSL shell, but for wsl.exe: its script, its parser, its answer. */
const fromWslScript: Look = async (pid, id, programs) => {
  const reader = new SessionFrontReader({
    platform: 'win32', listProcesses: async () => [],
    readWslProcesses: async () => [parseWslProcesses((await promisify(execFile)('sh', ['-c', WSL_PROCESSES_SCRIPT], { maxBuffer: 1 << 26 }).catch((error) => error)).stdout)],
  });
  const at = { pid, id, inWsl: true, programs };
  while (reader.readForTyping(at)?.is === 'looking') await new Promise((resolve) => setTimeout(resolve, 5));
  return reader.readForTyping(at);
};

const fromPs: Look = async (pid, id, programs) => {
  const reader = new SessionFrontReader({ platform: 'darwin', listProcesses });
  const at = { pid, id, inWsl: false, programs };
  while (reader.readForTyping(at)?.is === 'looking') await new Promise((resolve) => setTimeout(resolve, 5));
  return reader.readForTyping(at);
};

async function shell(t: TestContext, look: Look) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-front-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(path.join(dir, '@openai', 'codex'), { recursive: true });
  mkdirSync(bin);
  const script = (file: string, text: string) => { writeFileSync(file, text); chmodSync(file, 0o755); };
  for (const name of ['claude', 'reviewer', 'ssh']) script(path.join(bin, name), '#!/bin/bash\nwhile read -r line; do [ "$line" = bye ] && exit; [[ $line == run* ]] && eval "${line:4}"; done\n');
  script(path.join(bin, 'wrapper'), '#!/bin/bash\necho start\nclaude "$@"\n');
  const program = "process.stdin.on('data', (text) => { if (String(text).includes('bye')) process.exit(); });\n";
  script(path.join(dir, '@openai', 'codex', 'cli.js'), program);
  script(path.join(dir, 'agent.js'), program);
  mkdirSync(path.join(dir, 'node_modules', '@me', 'helper-cli'), { recursive: true });
  script(path.join(dir, 'node_modules', '@me', 'helper-cli', 'run.js'), program);
  const terminal = pty.spawn('bash', ['--noprofile', '--norc', '-i'], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PS1: '$ ', [TERMINAL_ID_ENV]: dir } as Record<string, string> });
  t.after(() => { terminal.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  const until = async (is: SessionFront['is'], agent: SessionFront['agent'] = null, custom?: string) => {
    const wanted: SessionFront = { is, agent };
    let seen: SessionFront | undefined;
    for (let waited = 0; waited < 5000; waited += 20) {
      seen = await look(terminal.pid, dir, custom ? [custom] : undefined);
      if (seen?.is === is && seen.agent === agent) return seen;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(seen, wanted);
    return wanted;
  };
  return { until, type: (line: string) => terminal.write(line + '\r'), stop: () => terminal.write('\x1a') };
}

for (const [way, look, where] of [['read from /proc', fromProc, LINUX], ['read as in WSL', fromWslScript, LINUX], ['read from ps on macOS', fromPs, MACOS]] as const) {
  test(`FR-TGS-002 AC-3: a wrapped agent is seen while it runs, and its shell is not taken for it afterwards (${way})`, where, async (t) => {
    const h = await shell(t, look);
    assert.equal(isAgentSession({ ...REGISTERED, front: await h.until('shell') }), false, 'at the prompt');
    h.type('sleep 0.7; NAME=op1 "$PWD/bin/claude"');
    const before = { ...REGISTERED, agentKind: 'claude', front: await h.until('program') };
    assert.equal(isAgentSession(before), false, 'sleep is not the agent');
    const at = Date.parse('2026-12-24T00:00:00.000Z');
    assert.equal(isAgentStarting({ ...before, lastSeenAt: '2026-12-24T00:00:00.000Z' }, at + 1000), true, 'something of its command runs');
    assert.equal(isAgentSession({ ...REGISTERED, front: await h.until('program', 'claude') }), true);
    h.type('bye');
    assert.equal(isAgentSession({ ...REGISTERED, front: await h.until('shell') }), false, 'ended');
    h.type('cd bin && claude');
    await h.until('program', 'claude');
    h.stop();
    assert.equal(isAgentSession({ ...REGISTERED, foregroundAppId: 'claude', front: await h.until('shell') }), false, 'stopped with Ctrl+Z, the shell is in front');
  });

  test(`FR-TGS-002 AC-3: an agent that a runner or an exec started, or a shell without job control, is seen (${way})`, where, async (t) => {
    const h = await shell(t, look);
    h.type('sh -c "node @openai/codex/cli.js; true"');
    await h.until('program', 'codex');
    h.type('bye');
    await h.until('shell');
    h.type('set +m; claude');
    await h.until('program', 'claude');
    h.type('bye');
    await h.until('shell');
    h.type('exec claude');
    await h.until('program', 'claude');
  });

  test(`FR-TGS-002 AC-3 FR-SBOARD-001 AC-1: an agent of another name counts while a program is in front, a shell in a shell or behind ssh does not (${way})`, where, async (t) => {
    const h = await shell(t, look);
    h.type('reviewer');
    const running = { ...REGISTERED, agentKind: 'reviewer', front: await h.until('program', 'reviewer', 'reviewer') };
    assert.equal(isAgentSession(running), true);
    assert.equal(isAgentSession({ ...running, agentKind: 'terminal' }), false, 'nobody registered an agent');
    h.type('bye');
    await h.until('shell');
    h.type('ssh');
    assert.equal(isAgentSession({ ...running, front: await h.until('relay') }), false);
    h.type('bye');
    await h.until('shell');
    h.type('sleep 60 & bash --norc');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(isAgentSession({ ...running, front: await h.until('shell') }), false);
  });

  test(`FR-TGS-002 AC-3: aliases, functions, exec, a longer line and nested shells do not hide an agent (${way})`, where, async (t) => {
    const h = await shell(t, look);
    await h.until('shell');
    for (const line of ['cd bin; cd .. && claude "a; b"', 'claude 2>&1', '(cd bin && claude)', 'run() { claude; }; run', "alias op='A=1 claude'\rop", 'cd bin; env A=1 claude', 'bash --norc -c "claude; true"']) {
      h.type(line);
      await h.until('program', 'claude');
      h.type('bye');
      await h.until('shell');
    }
    h.type('claude & sleep 0.2');
    await h.until('program');
    await h.until('shell');
    h.type('exec bash --norc');
    await new Promise((resolve) => setTimeout(resolve, 300));
    h.type('cd . && claude');
    await h.until('program', 'claude');
  });

  test(`FR-TGS-002 AC-3 FR-DEC-006 AC-3: after the agent ended, an editor or a pager in front is not the agent (${way})`, where, async (t) => {
    const h = await shell(t, look);
    const claude = { ...REGISTERED, agentKind: 'claude' };
    h.type('wrapper');
    assert.equal(isAgentSession({ ...claude, front: await h.until('program', 'claude') }), true, 'started by a script with a name of its own');
    h.type('bye');
    assert.equal(isAgentSession({ ...claude, front: await h.until('shell') }), false);
    for (const [program, quit] of [['vim -u NONE claude', '\x1b:q!'], ['less bin/claude', 'q'], ['less bin/reviewer', 'q'], ['node -e "setTimeout(() => {}, 700)"', '']]) {
      h.type(program);
      const front = await h.until('program', null, 'reviewer');
      for (const registered of [claude, { ...claude, foregroundAppId: 'claude' }, { ...claude, agentKind: 'reviewer' }]) {
        assert.equal(isAgentSession({ ...registered, front }), false, program);
        assert.equal(isAgentUnsure({ ...registered, front }), true, program);
      }
      h.type(quit);
      await h.until('shell');
    }
  });

  test(`FR-MSG-004 AC-1 FR-TGS-002 AC-3: an editor or a pager that the agent opened on the terminal is in front of it, what it runs in the background is not (${way})`, where, async (t) => {
    const h = await shell(t, look);
    h.type('claude');
    await h.until('program', 'claude');
    for (const [program, quit] of [['vim -u NONE claude', '\x1b:q!'], ['sh -c "less bin/claude; true"', 'q']]) {
      h.type(`run ${program}`);
      const front = await h.until('program');
      assert.deepEqual(front, { is: 'program', agent: null, editor: true }, program);
      assert.equal(isAgentSession({ ...REGISTERED, agentKind: 'claude', foregroundAppId: 'claude', front }), false, program);
      h.type(quit);
      await h.until('program', 'claude');
    }
    for (const line of ['sleep 2 | less > /dev/null &', 'node -e "setTimeout(() => {}, 2000)" &']) h.type(`run ${line}`);
    for (let look = 0; look < 10; look += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await h.until('program', 'claude');
    }
  });

  test(`FR-TGS-002 AC-3 FR-SBOARD-001 AC-1: a custom agent is known by the program its command starts, also through a runner (${way})`, where, async (t) => {
    const h = await shell(t, look);
    for (const [line, program] of [['cd bin; A=1 "$PWD/bin/reviewer" --fast', 'reviewer'], ['node @openai/../agent.js', 'agent'], ['node node_modules/@me/helper-cli/run.js', 'helper']] as const) {
      h.type(line.replace('cd bin; ', ''));
      const front = await h.until('program', program, program);
      assert.equal(isAgentSession({ ...REGISTERED, agentKind: program, front }), true, line);
      assert.equal(isAgentSession({ ...REGISTERED, agentKind: 'terminal', front }), false, 'nobody registered an agent');
      h.type('bye');
      assert.equal(isAgentSession({ ...REGISTERED, agentKind: program, front: await h.until('shell', null, program) }), false, 'ended');
    }
  });
}

test('FR-TGS-002 AC-3: the program of a command line is what it starts last, behind assignments and runners', () => {
  for (const [line, program] of [
    ['reviewer', 'reviewer'], ['sleep 25; NAME=op1 /x/bin/claude', 'claude'], ['cd x && claude "a; b"', 'claude'], ['cd x && claude; exec bash', 'claude'],
    ['npx -y @me/helper@1.2 --go', 'helper'], ['npm exec helper', 'helper'], ['uvx aider', 'aider'], ['wsl -- gemini', 'gemini'], ['env A=1 node C:\\x\\agent.js', 'agent'], ['"C:\\my tools\\Agent.EXE" -x', 'agent'], ['bash', null], ['', null],
  ] as const) assert.equal(programOf(line), program, line);
});

test('FR-TGS-002 AC-3: only running distributions are read, each once, and one that fails does not hide the others', async () => {
  const calls: string[][] = [];
  const stat = (pid: number) => `${pid} (bash) S 1 ${pid} ${pid} 34816 ${pid} 0 0 0 0 0 0 0 0 0 20 0 1 0 77 0`;
  const found = await readWslProcesses(async (args) => {
    calls.push(args);
    if (args[0] === '-l') return Buffer.from('Ubuntu\r\nDebian\r\ndocker-desktop\r\n', 'utf16le');
    if (args[1] === 'Debian') throw new Error('timed out');
    return Buffer.from(`@env\n/proc/7/environ:${TERMINAL_ID_ENV}=a\0\n@stat\n${stat(7)}\n@cmd\n/proc/7/cmdline:-bash\0\n`);
  });
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [['-l', '--running'], ['-d', 'Ubuntu'], ['-d', 'Debian']]);
  assert.deepEqual(found, [[{ pid: 7, ppid: 1, name: 'bash', commandLine: '-bash', group: 7, groupInFront: 7, tty: 34816, startedAt: 77, terminalId: 'a' }]]);
  await assert.rejects(readWslProcesses(async (args) => { if (args[0] === '-l') return Buffer.from('Debian\n'); throw new Error('timed out'); }), /timed out/);
});

test('FR-TGS-002 AC-3: whether a process in WSL writes to a terminal is read with it', () => {
  const stat = (pid: number) => `${pid} (less) S 1 7 7 34816 7 0 0 0 0 0 0 0 0 0 20 0 1 0 77 0`;
  const rows = parseWslProcesses(`@env\n\n@stat\n${stat(7)}\n${stat(8)}\n${stat(9)}\n@cmd\n/proc/7/cmdline:less\0\n@out\n`
    + 'l-wx------ 1 me me 64 Dec 24 10:00 /proc/7/fd/1 -> /dev/pts/3\nl-wx------ 1 me me 64 Dec 24 10:00 /proc/8/fd/1 -> pipe:[12]\n');
  assert.deepEqual(rows.map(({ pid, onTerminal }) => [pid, onTerminal]), [[7, true], [8, undefined], [9, undefined]]);
  assert.equal(rows[0].commandLine, 'less');
});

test('FR-MCP-002 AC-11: a question that is asked once is read at once, also right after another one', async () => {
  const h = windows();
  const at = { pid: 10, id: 'a', inWsl: false };
  h.list = [row(10, 1, 'powershell.exe')];
  h.reader.readForTyping(at);
  await h.comes(4000);
  assert.equal(h.reader.readForTyping(at)?.is, 'shell');
  h.now += 5000;
  h.reader.askAnew('a');
  assert.equal(h.reader.readForTyping(at)?.is, 'looking');
  assert.deepEqual([h.asked.list, h.waits.length], [2, 0]);
});

test('FR-TGS-002 AC-3: the terminal id is let through to WSL once, beside what is let through already', () => {
  const env: Record<string, string | undefined> = { WSLENV: 'WT_SESSION:X/p' };
  forwardTerminalIdToWsl(env);
  forwardTerminalIdToWsl(env);
  assert.equal(env.WSLENV, `WT_SESSION:X/p:${TERMINAL_ID_ENV}`);
});

const row = (pid: number, ppid: number, name: string, commandLine = name) => ({ pid, ppid, name, commandLine });
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A Windows server whose two lists come when the test says so. */
function windows() {
  const h = { now: 1000, list: [] as ProcessInfo[], wsl: [] as TerminalProcess[][], asked: { list: 0, wsl: 0 }, waits: [] as number[], looked: 0, answer: () => {}, endWait: () => {} };
  const later = <T>(value: () => T) => new Promise<T>((resolve) => { h.answer = () => resolve(value()); });
  const reader = new SessionFrontReader({
    platform: 'win32', now: () => h.now, onLooked: () => { h.looked += 1; },
    listProcesses: () => { h.asked.list += 1; return later(() => h.list); },
    readWslProcesses: () => { h.asked.wsl += 1; return later(() => h.wsl); },
    wait: (ms) => { h.waits.push(ms); return new Promise((resolve) => { h.endWait = resolve; }); },
  });
  const comes = async (tookMs = 0) => { h.now += tookMs; h.answer(); await flush(); };
  return Object.assign(h, { reader, comes });
}

test('FR-TGS-002 AC-3: on Windows the process list tells it, and a text waits for a list that is new', async () => {
  const h = windows();
  const at = { pid: 10, id: 'a', inWsl: false };
  h.list = [row(10, 1, 'powershell.exe'), row(11, 10, 'conhost.exe'), row(12, 10, 'cmd.exe', 'cmd /c npx codex'), row(13, 12, 'node.exe', '"C:\\node.exe" C:\\x\\@openai\\codex\\bin\\codex.js')];
  assert.equal(h.reader.read(at), undefined, 'the session board starts no look of its own');
  assert.equal(h.reader.readForTyping(at)?.is, 'looking');
  await h.comes();
  assert.deepEqual([h.looked, h.reader.readForTyping(at), h.reader.read(at)], [1, { is: 'program', agent: 'codex' }, { is: 'program', agent: 'codex' }]);
  h.list = h.list.slice(0, 2);
  h.now += 10_000;
  assert.equal(h.reader.readForTyping(at)?.is, 'looking', 'an old list proves nothing');
  await h.comes(9000);
  assert.deepEqual(h.reader.readForTyping(at), { is: 'shell', agent: null }, 'a list that took long is new when it comes');
  h.now += 10_000;
  assert.equal(h.reader.read(at), undefined, 'an agent may have started since');
});

test('FR-MCP-002 AC-11: on Windows an editor or a pager alone in front is known, beside another program it is not', async () => {
  for (const [names, editor] of [[['vim.exe'], true], [['git.exe', 'less.exe'], true], [['git.exe'], undefined], [['aider.exe', 'less.exe'], undefined], [['gemini.exe'], undefined]] as const) {
    const h = windows();
    h.list = [row(10, 1, 'powershell.exe'), row(11, 10, 'conhost.exe'), ...names.map((name, index) => row(12 + index, 10, name))];
    h.reader.readForTyping({ pid: 10, id: 'a', inWsl: false });
    await h.comes();
    const front = h.reader.readForTyping({ pid: 10, id: 'a', inWsl: false });
    assert.deepEqual([front?.is, front?.agent, front?.editor], ['program', null, editor], names.join());
  }
});

test('FR-MSG-004 AC-9: what is asked for the first time, or after a text was typed, is read at once, also while another one rests', async () => {
  const h = windows();
  const at = (id: string) => ({ pid: 10, id, inWsl: false });
  h.list = [row(10, 1, 'powershell.exe'), row(11, 10, 'claude.exe')];
  const look = async (id: string) => { assert.equal(h.reader.readForTyping(at(id))?.is, 'looking'); };
  await look('held');
  await h.comes(6000);
  assert.equal(h.reader.readForTyping(at('held'))?.agent, 'claude');
  h.now += 4000;
  await look('held');
  assert.deepEqual([h.asked.list, h.waits], [1, [14_000]]);
  await look('new');
  assert.equal(h.asked.list, 2, 'not held up by the rest');
  await h.comes(6000);
  assert.equal(h.looked, 2);
  assert.equal(h.reader.readForTyping(at('new'))?.agent, 'claude');
  h.reader.typed('new');
  h.now += 4000;
  await look('new');
  assert.equal(h.asked.list, 3, 'the next text is a request of its own');
  await h.comes(6000);
  h.endWait();
  await flush();
  assert.equal(h.asked.list, 3, 'the rest that a read has ended starts none');
});

test('FR-MSG-004 AC-9: the read of the search for editors ends the wait of a text that rests', async () => {
  const h = windows();
  const at = { pid: 10, id: 'a', inWsl: false };
  h.list = [row(10, 1, 'powershell.exe')];
  h.reader.readForTyping(at);
  await h.comes(6000);
  h.reader.readForTyping(at);
  h.now += 4000;
  h.reader.readForTyping(at);
  assert.equal(h.asked.list, 1);
  void h.reader.listProcesses();
  await h.comes(6000);
  assert.deepEqual([h.looked, h.reader.readForTyping(at)?.is], [2, 'shell']);
  void h.reader.listProcesses();
  await h.comes(6000);
  assert.equal(h.looked, 2, 'nobody waits');
});

test('FR-MSG-004 AC-6: where another program is in front, the list is read again only every minute, unless an agent may come soon', async () => {
  for (const soon of [false, true]) {
    const h = windows();
    const at = { pid: 10, id: 'a', inWsl: false, soon };
    h.list = [row(10, 1, 'powershell.exe'), row(11, 10, 'vim.exe')];
    h.reader.readForTyping(at);
    await h.comes(6000);
    assert.deepEqual(h.reader.readForTyping(at), { is: 'program', agent: null, editor: true });
    h.now += 4000;
    assert.deepEqual(h.reader.readForTyping(at), soon ? { is: 'looking', agent: null } : { is: 'program', agent: null, editor: true });
    assert.deepEqual([h.asked.list, h.waits], [1, [soon ? 14_000 : 56_000]]);
    h.endWait();
    await flush();
    await h.comes(6000);
    assert.deepEqual([h.asked.list, h.looked], [2, 2]);
  }
});

test('FR-MSG-004 AC-1: after a text was typed only a read that started later tells what is in front, not the one before nor the one under way', async () => {
  const claude = [row(10, 1, 'powershell.exe'), row(11, 10, 'claude.exe')];
  const h = windows();
  const at = { pid: 10, id: 'a', inWsl: false };
  h.list = claude;
  h.reader.readForTyping(at);
  await h.comes(6000);
  assert.equal(h.reader.readForTyping(at)?.agent, 'claude');
  h.reader.typed('a');
  assert.equal(h.reader.readForTyping({ ...at, id: 'b' })?.agent, 'claude', 'nothing was typed there');
  assert.equal(h.reader.readForTyping(at)?.is, 'looking');
  assert.equal(h.asked.list, 2);
  h.reader.typed('a');
  assert.equal(h.reader.readForTyping(at)?.is, 'looking');
  await h.comes(6000);
  assert.equal(h.reader.readForTyping(at)?.is, 'looking', 'it began before the last text');
  assert.equal(h.asked.list, 3);
  h.list = claude.slice(0, 1);
  await h.comes(6000);
  assert.deepEqual(h.reader.readForTyping(at), { is: 'shell', agent: null });
});

test('FR-MSG-004 AC-1: the same holds inside WSL', async () => {
  for (const [at, list] of [
    [{ pid: 10, id: 'a', inWsl: true }, []],
    [{ pid: 10, id: 'a', inWsl: false }, [row(10, 1, 'powershell.exe'), row(11, 10, 'wsl.exe')]],
  ] as const) {
    const h = windows();
    h.list = [...list];
    h.wsl = [[inWsl(20, 1, 'bash', { groupInFront: 21, terminalId: 'a' }), inWsl(21, 20, 'claude', { terminalId: 'a' })]];
    const look = async () => { for (let read = 0; read < 3 && h.reader.readForTyping(at)?.is === 'looking'; read += 1) await h.comes(1000); return h.reader.readForTyping(at); };
    assert.equal((await look())?.agent, 'claude');
    h.reader.typed('a');
    assert.equal(h.reader.readForTyping(at)?.is, 'looking');
    h.wsl = [[inWsl(20, 1, 'bash', { terminalId: 'a' })]];
    assert.equal((await look())?.is, 'shell');
  }
});

test('FR-MSG-004 AC-6: a newer list that shows no other program any more ends the minute', async () => {
  const h = windows();
  const at = { pid: 10, id: 'a', inWsl: false };
  h.list = [row(10, 1, 'powershell.exe'), row(11, 10, 'vim.exe')];
  h.reader.readForTyping(at);
  await h.comes(6000);
  assert.equal(h.reader.readForTyping(at)?.is, 'program');
  h.list = [row(10, 1, 'powershell.exe'), row(12, 10, 'claude.exe')];
  h.now += 10_000;
  void h.reader.listProcesses();
  await h.comes(6000);
  h.now += 4000;
  assert.equal(h.reader.readForTyping(at)?.is, 'looking', 'vim is gone, but an old list does not show that it is safe to type');
  assert.equal(h.asked.list, 3, 'read at once');
  await h.comes(6000);
  assert.equal(h.reader.readForTyping(at)?.agent, 'claude');
});

test('FR-MSG-004 AC-1: the tree of one process list is built once, however many tabs ask', async () => {
  const h = windows();
  let passes = 0;
  h.list = Array.from({ length: 200 }, (_, index) => row(index + 10, 1, 'powershell.exe'));
  h.list[Symbol.iterator] = function (this: ProcessInfo[]) { passes += 1; return this.values(); };
  void h.reader.listProcesses();
  await h.comes();
  for (let tab = 0; tab < 99; tab += 1) h.reader.read({ pid: tab + 10, id: String(tab), inWsl: false });
  assert.equal(passes, 1);
});

test('FR-TGS-002 AC-3: one read serves all who ask, also the search for editors, and a slow one is followed by a pause', async () => {
  const h = windows();
  const at = { pid: 10, id: 'a', inWsl: false };
  h.list = [row(10, 1, 'powershell.exe')];
  const editors = h.reader.listProcesses();
  for (let ask = 0; ask < 5; ask += 1) h.reader.readForTyping(at);
  assert.equal(h.asked.list, 1);
  await h.comes(6000);
  assert.deepEqual([(await editors).length, h.looked], [1, 1]);
  assert.equal(h.reader.readForTyping(at)?.is, 'shell');
  h.now += 4000;
  for (let ask = 0; ask < 5; ask += 1) assert.equal(h.reader.readForTyping(at)?.is, 'looking');
  assert.deepEqual([h.asked.list, h.waits], [1, [14_000]], 'three times as long as it took');
  h.endWait();
  await flush();
  assert.equal(h.asked.list, 2);
});

const inWsl = (pid: number, ppid: number, name: string, more: Partial<TerminalProcess> = {}): TerminalProcess =>
  ({ pid, ppid, name, commandLine: name, group: pid, groupInFront: pid, tty: 34816, startedAt: pid, ...more });

test('FR-TGS-002 AC-3: a WSL shell is told by the processes of its distribution, tied to the tab by the id in their environment', async () => {
  const h = windows();
  const at = (id: string) => ({ pid: 10, id, inWsl: true });
  h.wsl = [[], [
    inWsl(20, 1, 'bash', { groupInFront: 21, terminalId: 'a' }), inWsl(21, 20, 'claude', { groupInFront: 21, terminalId: 'a' }),
    inWsl(30, 1, 'bash', { tty: 34817, terminalId: 'b' }), inWsl(31, 30, 'claude', { tty: 34817, groupInFront: 30, terminalId: 'b' }),
  ]];
  assert.equal(h.reader.readForTyping(at('a'))?.is, 'looking');
  await h.comes();
  assert.deepEqual([h.reader.readForTyping(at('a')), h.reader.readForTyping(at('b')), h.reader.readForTyping(at('c'))],
    [{ is: 'program', agent: 'claude' }, { is: 'shell', agent: null }, undefined], 'claude in the background of b is not in front; c is not known');
  assert.deepEqual(h.asked, { list: 0, wsl: 1 }, 'one read for all tabs');
});

test('FR-TGS-002 AC-3: an agent that a PowerShell started with wsl is seen inside WSL', async () => {
  const h = windows();
  const at = { pid: 10, id: 'a', inWsl: false };
  h.list = [row(10, 1, 'powershell.exe'), row(11, 10, 'wsl.exe', 'wsl -- claude')];
  h.wsl = [[inWsl(21, 1, 'claude', { terminalId: 'a' })]];
  h.reader.readForTyping(at);
  await h.comes(6000);
  assert.equal(h.reader.readForTyping(at)?.is, 'looking', 'what is behind wsl is asked');
  await h.comes(6000);
  assert.deepEqual(h.reader.readForTyping(at), { is: 'program', agent: 'claude' }, 'also when the Windows list is old by then');
});

test('FR-TGS-002 AC-3: an agent in a PowerShell counts although a server it started with wsl has a terminal inside WSL', async () => {
  const h = windows();
  const at = { pid: 10, id: 'a', inWsl: false };
  h.list = [row(10, 1, 'powershell.exe'), row(11, 10, 'claude.exe'), row(12, 11, 'wsl.exe', 'wsl.exe -e python3 server.py')];
  h.wsl = [[inWsl(21, 1, 'python3', { terminalId: 'a' })]];
  h.reader.readForTyping({ pid: 30, id: 'b', inWsl: true });
  await h.comes();
  assert.equal(h.reader.readForTyping(at)?.is, 'looking', 'the Windows list is asked first');
  await h.comes();
  assert.deepEqual([h.reader.readForTyping(at), h.asked], [{ is: 'program', agent: 'claude' }, { list: 1, wsl: 1 }]);
  h.now += 4000;
  assert.equal(h.reader.readForTyping(at)?.is, 'looking', 'it may have ended since');
});

test('FR-TGS-002 AC-3: another program behind wsl is told as such, instead of looking for ever', async () => {
  const h = windows();
  const at = { pid: 10, id: 'a', inWsl: false };
  h.list = [row(10, 1, 'powershell.exe'), row(11, 10, 'wsl.exe', 'wsl')];
  h.wsl = [[inWsl(21, 1, 'vim', { terminalId: 'a' })]];
  h.reader.readForTyping(at);
  await h.comes(6000);
  h.reader.readForTyping(at);
  await h.comes(6000);
  assert.deepEqual(h.reader.readForTyping(at), { is: 'program', agent: null, editor: true });
});

test('FR-SBOARD-001 AC-2: the session board keeps seeing the agent of a WSL tab, by one read every 20 seconds, and reads nothing without such a tab', async () => {
  for (const at of [{ pid: 10, id: 'a', inWsl: true, programs: ['gemini'] }, { pid: 10, id: 'a', inWsl: false, programs: ['gemini'] }]) {
    const h = windows();
    h.list = [row(10, 1, 'powershell.exe'), row(11, 10, 'wsl.exe', 'wsl'), row(30, 1, 'powershell.exe'), row(31, 30, 'ssh.exe')];
    h.wsl = [[inWsl(21, 1, 'gemini', { terminalId: 'a' })]];
    const list = h.reader.listProcesses();
    await h.comes();
    await list;
    h.reader.read({ pid: 30, id: 'b', inWsl: false });
    assert.equal(h.asked.wsl, 0);
    h.reader.read(at);
    h.reader.read(at);
    h.reader.readForTyping({ ...at, inWsl: true });
    assert.equal(h.asked.wsl, 1, 'shared with a delivery');
    await h.comes(8000);
    for (let tick = 1; tick <= 8; tick += 1) {
      h.now += 15_000;
      if (!at.inWsl) { const again = h.reader.listProcesses(); await h.comes(); await again; }
      assert.deepEqual(h.reader.read(at), { is: 'program', agent: 'gemini' }, `${tick * 15} s later`);
      if (tick % 2 === 0) await h.comes();
      assert.equal(h.asked.wsl, 1 + Math.floor(tick / 2));
    }
  }
});

test('FR-TGS-002 AC-3: when WSL cannot be read the command line decides, and elsewhere nothing is asked', async () => {
  let answer = () => {};
  const failing = new SessionFrontReader({ platform: 'win32', listProcesses: async () => [], readWslProcesses: () => new Promise((_, reject) => { answer = () => reject(new Error('timed out')); }) });
  failing.readForTyping({ pid: 10, id: 'a', inWsl: true });
  answer();
  await flush();
  const front = failing.readForTyping({ pid: 10, id: 'a', inWsl: true });
  assert.equal(front, undefined);
  assert.equal(isAgentSession({ ...REGISTERED, runningCommand: 'cd x && claude', front }), true);
  assert.equal(isAgentSession({ ...REGISTERED, runningCommand: 'cd x && claude', front: { is: 'looking', agent: null } }), false, 'while it is being read nothing is known');
  const elsewhere = new SessionFrontReader({ platform: 'freebsd', listProcesses: async () => [row(11, 10, 'claude')] });
  await elsewhere.listProcesses();
  assert.equal(elsewhere.readForTyping({ pid: 10, id: 'a', inWsl: false }), undefined);
});

test('FR-TGS-002 AC-3: where only the shell tells it, the command line counts until the next prompt, whatever is typed into it', () => {
  const reader = new SessionFrontReader({ platform: 'win32', listProcesses: async () => [] });
  const seen = (running: string | null, prompt: number) => isAgentSession({ ...REGISTERED, runningCommand: reader.commandLine('s', running, prompt) });
  assert.equal(seen('cd x && NAME=op1 /opt/claude --model opus', 1), true);
  assert.equal(seen('please run the tests', 1), true, 'typed into the agent');
  assert.equal(seen('ls', 2), false, 'a prompt came since');
  assert.equal(seen(null, 2), false);
  assert.equal(seen('npx codex', 2), true);
  assert.equal(seen(null, 2), false);
  assert.equal(seen('ssh host', 2), false);
  assert.equal(seen('claude; bash', 3), false, 'the last command of the line may be in front');
});

/** One row of ps on macOS: what is in front is told by the process groups. */
const inGroup = (pid: number, ppid: number, group: number, groupInFront: number, name: string, commandLine = name) => ({ ...row(pid, ppid, name, commandLine), group, groupInFront });

function macos(list: ProcessInfo[], outputs: (pids: readonly number[]) => Promise<ReadonlySet<number>> = async () => new Set()) {
  const h = { now: 1000, list, asked: 0 };
  const reader = new SessionFrontReader({ platform: 'darwin', now: () => h.now, listProcesses: async () => { h.asked += 1; return h.list; }, pidsOnTerminal: outputs });
  return Object.assign(h, { reader });
}

test('FR-TGS-002 AC-9: on macOS the process group in front tells it, not every program under the shell', async () => {
  const at = { pid: 10, id: 'a', inWsl: false };
  const h = macos([inGroup(10, 1, 10, 11, '-zsh'), inGroup(11, 10, 11, 11, '/Users/me/.local/bin/claude', 'claude --continue')]);
  assert.equal(h.reader.readForTyping(at)?.is, 'looking');
  await flush();
  assert.deepEqual(h.reader.readForTyping(at), { is: 'program', agent: 'claude' });
  assert.equal(h.reader.isLookNew('a'), true);
  h.list = [inGroup(10, 1, 10, 10, '-zsh'), inGroup(11, 10, 11, 10, '/Users/me/.local/bin/claude')];
  h.now += 10_000;
  assert.equal(h.reader.readForTyping(at)?.is, 'looking', 'an old list proves nothing');
  await flush();
  assert.deepEqual(h.reader.readForTyping(at), { is: 'shell', agent: null }, 'stopped with Ctrl+Z, the shell is in front');
});

test('FR-TGS-002 AC-9 FR-SBOARD-001 AC-2: on macOS showing a tab keeps the list fresh by itself', async () => {
  const at = { pid: 10, id: 'a', inWsl: false };
  const h = macos([inGroup(10, 1, 10, 11, '-zsh'), inGroup(11, 10, 11, 11, 'claude')]);
  assert.equal(h.reader.read(at), undefined);
  await flush();
  assert.deepEqual(h.reader.read(at), { is: 'program', agent: 'claude' });
  h.reader.read(at);
  assert.equal(h.asked, 1, 'not once for each question');
  h.now += 5_000;
  h.reader.read(at);
  assert.equal(h.asked, 2);
});

test('FR-TGS-002 AC-9: on macOS an editor that an agent opened is in front only when it writes to the terminal, or when that cannot be told', async () => {
  const list = [inGroup(10, 1, 10, 11, '-zsh'), inGroup(11, 10, 11, 11, 'claude'), inGroup(12, 11, 11, 11, '/usr/bin/less', 'less notes')];
  const editor = { is: 'program', agent: null, editor: true };
  for (const [outputs, front] of [
    [async () => new Set([12]), editor],
    [async () => new Set<number>(), { is: 'program', agent: 'claude' }],
    [async () => { throw new Error('no lsof'); }, editor],
  ] as const) {
    const h = macos(list, outputs);
    const at = { pid: 10, id: 'a', inWsl: false };
    h.reader.readForTyping(at);
    await flush();
    assert.deepEqual(h.reader.readForTyping(at), front);
  }
});
