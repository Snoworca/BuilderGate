// FR-TGS-002 AC-3, FR-DEC-006 AC-3, FR-SBOARD-001 AC-2: what is in front of a terminal, asked of a real bash in a real PTY,
// and the one rule that decides from it whether an agent gets the text.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as pty from 'node-pty';
import { isAgentSession, isAgentStarting } from './agentPresence.js';
import { SessionFrontReader, type SessionFront } from './sessionFront.js';

const LINUX = { skip: process.platform === 'linux' ? false : 'reads /proc' };
/** What open_agent registers for `sleep 25; NAME=op1 .../claude`: the first word of the command, and never taken back. */
const REGISTERED = { foregroundAppId: null, runningCommand: null, agentKind: 'sleep', agentStatus: 'ready' };

async function shell(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-front-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(path.join(dir, '@openai', 'codex'), { recursive: true });
  mkdirSync(bin);
  const script = (file: string, text: string) => { writeFileSync(file, text); chmodSync(file, 0o755); };
  for (const name of ['claude', 'reviewer', 'ssh']) script(path.join(bin, name), '#!/bin/bash\nwhile read -r line; do [ "$line" = bye ] && exit; done\n');
  script(path.join(dir, '@openai', 'codex', 'cli.js'), "process.stdin.on('data', (text) => { if (String(text).includes('bye')) process.exit(); });\n");
  const terminal = pty.spawn('bash', ['--noprofile', '--norc', '-i'], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PS1: '$ ' } as Record<string, string> });
  t.after(() => { terminal.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  const reader = new SessionFrontReader({ listProcesses: async () => [] });
  const until = async (is: SessionFront['is'], agent: SessionFront['agent'] = null) => {
    const wanted = { is, agent };
    let seen: SessionFront | undefined;
    for (let waited = 0; waited < 5000; waited += 20) {
      seen = reader.read(terminal.pid);
      if (seen?.is === is && seen.agent === agent) return seen;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(seen, wanted);
    return wanted;
  };
  return { until, type: (line: string) => terminal.write(line + '\r'), stop: () => terminal.write('\x1a') };
}

test('FR-TGS-002 AC-3: a wrapped agent is seen while it runs, and its shell is not taken for it afterwards', LINUX, async (t) => {
  const h = await shell(t);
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

test('FR-TGS-002 AC-3: an agent that a runner or an exec started, or a shell without job control, is seen', LINUX, async (t) => {
  const h = await shell(t);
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

test('FR-TGS-002 AC-3 FR-SBOARD-001 AC-1: an agent of another name counts while a program is in front, a shell in a shell or behind ssh does not', LINUX, async (t) => {
  const h = await shell(t);
  h.type('reviewer');
  const running = { ...REGISTERED, agentKind: 'reviewer', front: await h.until('program') };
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

test('FR-TGS-002 AC-3: on Windows the process list tells it, and a text waits for a list that is new', async () => {
  let now = 1000;
  let answer: (() => void) | null = null;
  let seen = 0;
  const row = (pid: number, ppid: number, name: string, commandLine = name) => ({ pid, ppid, name, commandLine });
  let list = [row(10, 1, 'powershell.exe'), row(11, 10, 'conhost.exe'), row(12, 10, 'cmd.exe', 'cmd /c npx codex'), row(13, 12, 'node.exe', '"C:\\node.exe" C:\\x\\@openai\\codex\\bin\\codex.js')];
  const reader = new SessionFrontReader({ platform: 'win32', now: () => now, listProcesses: () => new Promise((resolve) => { answer = () => resolve(list); }), onLooked: () => { seen += 1; } });
  assert.equal(reader.read(10), undefined, 'the session board starts no look of its own');
  assert.equal(reader.readForTyping(10)?.is, 'looking');
  assert.equal(isAgentStarting({ ...REGISTERED, front: { is: 'looking', agent: null } }), true);
  answer!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([seen, reader.readForTyping(10), reader.read(10)], [1, { is: 'program', agent: 'codex' }, { is: 'program', agent: 'codex' }]);
  list = list.slice(0, 2);
  now += 10_000;
  assert.equal(reader.readForTyping(10)?.is, 'looking', 'an old list proves nothing');
  now += 9000;
  answer!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reader.readForTyping(10), { is: 'shell', agent: null }, 'a list that took long is new when it comes');
  now += 10_000;
  assert.equal(reader.read(10), undefined, 'an agent may have started since');
  assert.equal(reader.readForTyping(null), undefined, 'a WSL shell is not in the list');
});

test('FR-TGS-002 AC-3: elsewhere it is not asked, as the list does not tell what is in front', async () => {
  const reader = new SessionFrontReader({ platform: 'darwin', listProcesses: async () => [{ pid: 11, ppid: 10, name: 'claude' } as never] });
  await reader.listProcesses();
  assert.deepEqual([reader.read(10), reader.readForTyping(10)], [undefined, undefined]);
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
