// FR-MCP-033: a `claude --bg` session runs under the claude daemon, not under any terminal, so the
// FR-MCP-026 walk finds no shell. The tab that shows it runs `claude attach <id prefix>`; the
// connection is bound to that tab's session.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKGROUND_ATTACH_RECHECK_MS,
  createMcpCallerSessionResolver,
  findAttachedTerminal,
  findBackgroundClaudeSessionId,
} from './mcpCallerSession.js';
import type { ProcessInfo } from './agentSession/agentSessionResolver.js';

const EXE = 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
const UUID = '1649ef1f-1986-4e14-ab44-4c3b704c5c83';

const proc = (pid: number, ppid: number, name: string, commandLine: string, createdAtMs = pid): ProcessInfo => ({ pid, ppid, name, commandLine, createdAtMs });

/** The tree measured on 2026-12-07: WmiPrvSE -> daemon -> pty host -> worker; the tab runs attach. */
function tree(extra: ProcessInfo[] = []): ProcessInfo[] {
  return [
    proc(1, 0, 'WmiPrvSE.exe', 'C:\\Windows\\system32\\wbem\\wmiprvse.exe'),
    proc(100, 1, 'claude.exe', `${EXE} daemon run --origin transient`),
    proc(200, 100, 'claude.exe', `${EXE} --bg-pty-host \\\\.\\pipe\\cc-daemon-dbefe1-pty-1649ef1f 200 50 --`),
    proc(300, 200, 'claude.exe', `${EXE} --session-id ${UUID} --dangerously-skip-permissions`),
    proc(400, 1, 'node.exe', 'node dist/index.js'),
    proc(500, 400, 'powershell.exe', 'powershell.exe -NoLogo'),
    proc(600, 500, 'claude.exe', `"${EXE}" attach 1649ef1f`),
    ...extra,
  ];
}

const SHELLS = [{ sessionId: 'pty-a', shellPid: 500 }, { sessionId: 'pty-b', shellPid: 700 }];

test('FR-MCP-033 AC-1: the background session id is read from the client or its claude ancestors', () => {
  assert.equal(findBackgroundClaudeSessionId(tree(), 300), UUID);
  // An MCP helper the worker started still belongs to that session.
  assert.equal(findBackgroundClaudeSessionId(tree([proc(310, 300, 'node.exe', 'node helper.js')]), 310), UUID);
  assert.equal(findBackgroundClaudeSessionId(tree(), 100), undefined, 'the daemon is no session');
  const equals = [proc(1, 0, 'x', 'x'), proc(2, 1, 'claude', `claude --session-id=${UUID}`)];
  assert.equal(findBackgroundClaudeSessionId(equals, 2), UUID);
});

test('FR-MCP-033 AC-1: the terminal whose shell runs `claude attach <prefix>` of that session is found', () => {
  assert.equal(findAttachedTerminal(tree(), UUID, SHELLS), 'pty-a');
  // The full id and a node-wrapped claude also count.
  const full = tree().map((p) => (p.pid === 600 ? { ...p, commandLine: `"${EXE}" attach ${UUID}` } : p));
  assert.equal(findAttachedTerminal(full, UUID, SHELLS), 'pty-a');
  const wrapped = tree().map((p) => (p.pid === 600 ? { ...p, name: 'node', commandLine: 'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js attach 1649ef1f' } : p));
  assert.equal(findAttachedTerminal(wrapped, UUID, SHELLS), 'pty-a');
  const windowsNode = tree().map((p) => (p.pid === 600 ? { ...p, name: 'node.exe', commandLine: '"C:\\Program Files\\nodejs\\node.exe" C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js attach 1649ef1f' } : p));
  assert.equal(findAttachedTerminal(windowsNode, UUID, SHELLS), 'pty-a');
});

test('FR-MCP-033 AC-2: two tabs attached to one session: the one attached last wins', () => {
  const both = tree([proc(700, 400, 'pwsh.exe', 'pwsh'), proc(800, 700, 'claude.exe', `"${EXE}" attach 1649ef1f`, 900)]);
  assert.equal(findAttachedTerminal(both, UUID, SHELLS), 'pty-b');
  const earlier = both.map((p) => (p.pid === 800 ? { ...p, createdAtMs: 550 } : p));
  assert.equal(findAttachedTerminal(earlier, UUID, SHELLS), 'pty-a');
});

test('FR-MCP-033 AC-3/AC-5: no attach, another session, a name, a prompt or a non-claude process is not bound', () => {
  const without = tree().filter((p) => p.pid !== 600);
  assert.equal(findAttachedTerminal(without, UUID, SHELLS), undefined);
  const other = tree().map((p) => (p.pid === 600 ? { ...p, commandLine: `"${EXE}" attach 72cdc602` } : p));
  assert.equal(findAttachedTerminal(other, UUID, SHELLS), undefined);
  const named = tree().map((p) => (p.pid === 600 ? { ...p, commandLine: `"${EXE}" attach "결정 초안 정리"` } : p));
  assert.equal(findAttachedTerminal(named, UUID, SHELLS), undefined);
  const short = tree().map((p) => (p.pid === 600 ? { ...p, commandLine: `"${EXE}" attach 1649` } : p));
  assert.equal(findAttachedTerminal(short, UUID, SHELLS), undefined, 'fewer than 8 hex digits is a name');
  // A prompt that mentions the attach command is not an attach.
  const prompt = tree().map((p) => (p.pid === 600 ? { ...p, commandLine: `"${EXE}" -n "lead" "tab: claude attach 1649ef1f"` } : p));
  assert.equal(findAttachedTerminal(prompt, UUID, SHELLS), undefined);
  const notClaude = tree().map((p) => (p.pid === 600 ? { ...p, name: 'git.exe', commandLine: 'git attach 1649ef1f' } : p));
  assert.equal(findAttachedTerminal(notClaude, UUID, SHELLS), undefined);
  const outside = tree().map((p) => (p.pid === 600 ? { ...p, ppid: 1 } : p));
  assert.equal(findAttachedTerminal(outside, UUID, SHELLS), undefined, 'an attach outside any terminal binds nothing');
  const fake = [proc(1, 0, 'x', 'x'), proc(2, 1, 'node.exe', `node evil.js --session-id ${UUID}`)];
  assert.equal(findBackgroundClaudeSessionId(fake, 2), undefined, 'only a claude process names its session');
});

function resolverFor(processes: ProcessInfo[], keys: Record<string, string> = { 'pty-a': 'key-a', 'pty-b': 'key-b' }) {
  return createMcpCallerSessionResolver({
    findClientPid: async () => 300,
    listProcesses: async () => processes,
    listShells: () => SHELLS,
    sessionKeyFor: (sessionId) => keys[sessionId],
  });
}

test('FR-MCP-033 AC-1/AC-4: the resolver answers the attached tab, rechecked after a short time', async () => {
  const caller = await resolverFor(tree())({ remoteAddress: '127.0.0.1', listenerPort: 3333, clientPort: 52344 });
  assert.deepEqual(caller, { sessionKey: 'key-a', sessionId: 'pty-a', agent: true, recheckAfterMs: BACKGROUND_ATTACH_RECHECK_MS });
  assert.equal(BACKGROUND_ATTACH_RECHECK_MS, 10_000);
});

test('FR-MCP-033 AC-3/AC-4: a background session with no attached tab is not bound, and is asked again soon', async () => {
  const caller = await resolverFor(tree().filter((p) => p.pid !== 600))({ remoteAddress: '127.0.0.1', listenerPort: 3333, clientPort: 52344 });
  assert.deepEqual(caller, { recheckAfterMs: BACKGROUND_ATTACH_RECHECK_MS });
  // A process that is neither under a terminal nor a background session keeps the long answer.
  const plain = createMcpCallerSessionResolver({
    findClientPid: async () => 2,
    listProcesses: async () => [proc(1, 0, 'x', 'x'), proc(2, 1, 'node.exe', 'node tool.js')],
    listShells: () => SHELLS,
    sessionKeyFor: () => undefined,
  });
  assert.equal(await plain({ remoteAddress: '127.0.0.1', listenerPort: 3333, clientPort: 52344 }), undefined);
});

test('FR-MCP-033 AC-1: a client under a terminal shell keeps the FR-MCP-026 answer, with no recheck', async () => {
  const inTab = tree([proc(900, 500, 'claude.exe', `${EXE} --session-id ${UUID}`)]);
  const resolve = createMcpCallerSessionResolver({
    findClientPid: async () => 900,
    listProcesses: async () => inTab,
    listShells: () => SHELLS,
    sessionKeyFor: (sessionId) => (sessionId === 'pty-a' ? 'key-a' : undefined),
  });
  assert.deepEqual(await resolve({ remoteAddress: '127.0.0.1', listenerPort: 3333, clientPort: 52344 }), { sessionKey: 'key-a', sessionId: 'pty-a', agent: true });
});

const TRANSCRIPT = `C:\\Users\\u\\.claude\\projects\\C--work-app\\${UUID}.jsonl`;
/** A worker the daemon started with this command line, under its pty host, as measured. */
const sessionOf = (commandLine: string, name = 'claude.exe') => findBackgroundClaudeSessionId([
  proc(1, 0, 'claude.exe', `${EXE} daemon run`),
  proc(2, 1, name, `${name === 'claude.exe' ? 'claude' : 'node evil.js'} --bg-pty-host pipe 80 24 -- ${commandLine}`),
  proc(3, 2, name, commandLine),
], 3);

/** The tree measured on 2026-12-30: the daemon starts an ended session again with --resume <transcript>. */
function restoredTree(): ProcessInfo[] {
  const options = `--resume ${TRANSCRIPT} -n "lead 7" --dangerously-skip-permissions --model opus`;
  return tree().map((p) => {
    if (p.pid === 200) return { ...p, commandLine: `${EXE} --bg-pty-host \\\\.\\pipe\\cc-daemon-dbefe1-pty-1649ef1f 80 24 -- ${EXE} ${options}` };
    return p.pid === 300 ? { ...p, commandLine: `${EXE} ${options}` } : p;
  });
}

test('FR-MCP-033 AC-7: a session the daemon started again with --resume <transcript> is bound to its attached tab', async () => {
  assert.equal(findBackgroundClaudeSessionId(restoredTree(), 300), UUID);
  assert.equal(findBackgroundClaudeSessionId(restoredTree(), 200), UUID, 'the pty host names it too');
  const caller = await resolverFor(restoredTree())({ remoteAddress: '127.0.0.1', listenerPort: 3333, clientPort: 52344 });
  assert.deepEqual(caller, { sessionKey: 'key-a', sessionId: 'pty-a', agent: true, recheckAfterMs: BACKGROUND_ATTACH_RECHECK_MS });
});

test('FR-MCP-033 AC-7: every way to write the resumed session is read', () => {
  for (const line of [
    `claude --resume ${UUID}`,
    `claude --resume=${UUID}`,
    `claude -r ${UUID.toUpperCase()}`,
    `claude --resume="${TRANSCRIPT}"`,
    `claude -n "C:\\work dir\\\\" --resume ${UUID}`,
    `claude --resume "C:\\Users\\first last\\.claude\\projects\\C--a b\\${UUID}.jsonl" -n x`,
    `claude --resume /home/u/.claude/projects/-work-app/${UUID}.jsonl`,
  ]) assert.equal(sessionOf(line), UUID, line);
});

test('FR-MCP-033 AC-8: a fork, a name, another file or a prompt does not name the session', () => {
  const other = '72cdc602-1986-4e14-ab44-4c3b704c5c83';
  for (const line of [
    `claude --resume ${UUID} --fork-session`,
    `claude --fork-session --resume ${TRANSCRIPT}`,
    'claude --resume "release notes"',
    'claude --resume',
    `claude --resume --model opus ${UUID}`,
    `claude --resume ${UUID}-copy`,
    `claude --resume C:\\work\\notes-${UUID}.jsonl`,
    `claude --resume C:\\work\\${UUID}.txt`,
    `claude -n x "please run claude --resume ${UUID} again"`,
    `claude -n x "say \\"claude --resume ${UUID} \\" again"`,
    `claude -n x "the option --session-id ${UUID} is read"`,
  ]) assert.equal(sessionOf(line), undefined, line);
  assert.equal(sessionOf(`node evil.js --resume ${UUID}`, 'node.exe'), undefined, 'only a claude process names its session');
  // The new id of a fork is the one that counts.
  assert.equal(sessionOf(`claude --resume ${other} --fork-session --session-id ${UUID}`), UUID);
  assert.equal(sessionOf(`claude --session-id ${UUID} "go on after --resume ${other}"`), UUID);
});

test('FR-MCP-033 AC-8: --resume of a claude that the daemon did not start names nothing', async () => {
  const other = '72cdc602-1986-4e14-ab44-4c3b704c5c83';
  const shown = proc(800, 700, 'claude.exe', `"${EXE}" attach 72cdc602`);
  const request = { remoteAddress: '127.0.0.1', listenerPort: 3333, clientPort: 52344 };
  const callerOf = (clientPid: number, processes: ProcessInfo[]) => createMcpCallerSessionResolver({
    findClientPid: async () => clientPid,
    listProcesses: async () => processes,
    listShells: () => SHELLS,
    sessionKeyFor: (sessionId) => ({ 'pty-a': 'key-a', 'pty-b': 'key-b' })[sessionId],
  })(request);
  for (const line of [`${EXE} -p --resume ${other} "go on"`, `claude -p explain claude --bg-pty-host --resume ${other} to me`]) {
    const child = proc(900, 300, 'claude.exe', line);
    for (const base of [tree(), restoredTree()]) {
      const processes = [...base, proc(700, 400, 'pwsh.exe', 'pwsh'), shown, child];
      assert.equal((await callerOf(900, processes))?.sessionKey, 'key-a', 'a helper of a session stays with it');
      assert.equal((await callerOf(900, processes.filter((p) => p !== shown)))?.sessionKey, 'key-a');
    }
    const outside = [...tree(), proc(700, 400, 'pwsh.exe', 'pwsh'), shown, { ...child, ppid: 1 }];
    assert.equal(await callerOf(900, outside), undefined, 'a claude in another terminal program is not that tab');
  }
});

test('FR-MCP-026 AC-9: a lookup that failed is asked again soon; a client found outside every terminal is not', async () => {
  const request = { remoteAddress: '127.0.0.1', listenerPort: 3333, clientPort: 52344 };
  const recheck = { recheckAfterMs: BACKGROUND_ATTACH_RECHECK_MS };
  const deps = { findClientPid: async (): Promise<number | undefined> => 300, listProcesses: async () => tree(), listShells: () => SHELLS, sessionKeyFor: () => undefined };
  const failed = async (): Promise<never> => { throw new Error('timed out'); };
  assert.deepEqual(await createMcpCallerSessionResolver({ ...deps, listProcesses: failed })(request), recheck);
  assert.deepEqual(await createMcpCallerSessionResolver({ ...deps, findClientPid: failed })(request), recheck);
  assert.deepEqual(await createMcpCallerSessionResolver({ ...deps, findClientPid: async () => undefined })(request), recheck, 'the connection table did not show it');
  assert.deepEqual(await createMcpCallerSessionResolver({ ...deps, findClientPid: async () => 999 })(request), recheck, 'the process list did not show it');
  assert.equal(await createMcpCallerSessionResolver({ ...deps, findClientPid: async () => 1 })(request), undefined);
  assert.equal(await createMcpCallerSessionResolver({ ...deps, findClientPid: failed })({ ...request, remoteAddress: '10.0.0.5' }), undefined, 'another machine has no process here');
});
