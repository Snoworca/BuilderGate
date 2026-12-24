// FR-MCP-003 AC-6, FR-MCP-002 AC-11: the first prompt of open_agent waits for the agent, once, and the messages wait behind it.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as pty from 'node-pty';
import { createMcpAgentLifecycleService } from './AgentLifecycleService.js';
import { SessionAgents, type AgentTab } from './sessionBoard/sessionAgents.js';
import { SessionFrontReader } from './sessionBoard/sessionFront.js';
import { submitWithSeparateEnter } from './submitDelivery.js';

type Rec = Record<string, unknown>;
type Service = Record<'openAgent' | 'updateStatus' | 'closeSession', (request: unknown) => Promise<Rec>> & { isKickoffPending: (sessionKey: string) => boolean };

const flush = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

function lifecycle({ kickoffPrompt = 'START', submit = async (): Promise<Rec> => ({ accepted: true }) } = {}) {
  const h = {
    typed: [] as string[], updates: [] as Rec[], waits: [] as Array<{ isReported: () => boolean; end: (is: string) => void }>,
  };
  const service = createMcpAgentLifecycleService({
    profiles: { getProfile: () => ({ id: 'p', displayName: 'P', command: 'claude', kickoffPrompt, mcpClientConfigMode: 'manual' }) },
    workspace: { preallocateMcpSession: () => ({ sessionKey: 'K', currentSessionId: 's' }) },
    registry: { update: (update: unknown) => { h.updates.push(update as Rec); } },
    inputGateway: { submitInput: async (request: unknown) => {
      const result = (request as Rec).source === 'open-agent-kickoff' ? await submit() : { accepted: true };
      if (result.accepted) h.typed.push(String((request as Rec).data));
      return result;
    } },
    sleep: async () => {},
    agents: {
      untilKickoff: (_key: string, isReported: () => boolean) => new Promise((resolve) => { h.waits.push({ isReported, end: resolve as (is: string) => void }); }),
    },
  } as never) as unknown as Service;
  const open = () => service.openAgent({ profileId: 'p', leaderSessionKey: 'L', actor: { type: 'mcp', sessionKey: 'L' } });
  const ready = () => service.updateStatus({ actor: { sessionKey: 'K' }, agentStatus: 'ready' });
  return { h, service, open, ready };
}

test('FR-MCP-003 AC-6: open_agent answers at once that the first prompt waits, and it is typed once when the agent takes it', async () => {
  const { h, service, open } = lifecycle();
  const answer = await open();
  assert.deepEqual([answer.ok, answer.kickoffPending, h.typed, service.isKickoffPending('K')], [true, true, ['claude'], true]);
  assert.deepEqual([h.updates.at(-1)!.agentStatus, h.updates.at(-1)!.kickoffPending], ['starting', true]);
  h.waits[0].end('ready');
  await flush();
  assert.deepEqual([h.typed, service.isKickoffPending('K')], [['claude', 'START'], false]);
  assert.deepEqual([h.updates.at(-1)!.agentStatus, h.updates.at(-1)!.kickoffPending], ['ready', false]);
  const none = lifecycle({ kickoffPrompt: '' });
  assert.deepEqual([(await none.open()).kickoffPending, none.service.isKickoffPending('K'), none.h.waits.length], [false, false, 0]);
});

test('FR-MCP-003 AC-6: it is typed once when the agent reports ready while it is being typed, and the messages wait until it is in', async () => {
  let end = (_result: Rec) => {};
  const { h, service, open, ready } = lifecycle({ submit: () => new Promise<Rec>((resolve) => { end = resolve; }) });
  await open();
  await ready();
  assert.equal(h.waits[0].isReported(), true, 'the wait hears of it');
  h.waits[0].end('ready');
  await flush();
  await ready();
  assert.equal(service.isKickoffPending('K'), true);
  end({ accepted: true });
  await flush();
  await ready();
  assert.deepEqual([h.typed, service.isKickoffPending('K'), h.waits.length], [['claude', 'START'], false, 1]);
});

test('FR-MCP-003 AC-6: when no agent came it waits until one reports ready, and a closed session drops it', async () => {
  const { h, service, open, ready } = lifecycle();
  await open();
  h.waits[0].end('absent');
  await flush();
  assert.deepEqual([h.typed.length, service.isKickoffPending('K'), h.waits.length], [1, false, 1], 'it holds no message back any more');
  await ready();
  assert.deepEqual([h.waits.length, service.isKickoffPending('K')], [2, true], 'until it is in');
  h.waits[1].end('ready');
  await flush();
  assert.deepEqual(h.typed, ['claude', 'START']);
  const closed = lifecycle();
  await closed.open();
  closed.h.waits[0].end('closed');
  await flush();
  assert.equal(closed.service.isKickoffPending('K'), false);
  const later = lifecycle();
  await later.open();
  later.h.waits[0].end('absent');
  await flush();
  await later.ready();
  later.h.waits[1].end('closed');
  await flush();
  await later.ready();
  assert.deepEqual([later.h.waits.length, later.h.typed.length], [2, 1], 'closed after the wait');
});

test('FR-MCP-003 AC-6: a terminal that refuses it is tried again, but a text that is in without its Enter is not typed twice', async () => {
  const answers: Rec[] = [{ accepted: false, code: 'INPUT_REJECTED_REPLAY_PENDING' }, { accepted: true }];
  const { h, service, open } = lifecycle({ submit: async () => answers.shift()! });
  await open();
  h.waits[0].end('ready');
  await flush();
  assert.deepEqual([h.typed.length, service.isKickoffPending('K'), h.waits.length], [1, true, 2]);
  h.waits[1].end('ready');
  await flush();
  assert.deepEqual([h.typed, service.isKickoffPending('K')], [['claude', 'START'], false]);
  const half = lifecycle({ submit: async () => ({ accepted: false, textWritten: true }) });
  await half.open();
  half.h.waits[0].end('ready');
  await flush();
  assert.deepEqual([half.service.isKickoffPending('K'), half.h.waits.length], [false, 1]);
});

/** A real bash with the real rules; a fake agent writes down every line it gets. */
async function openReal(t: TestContext, command: string, startup: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-kickoff-'));
  const got = path.join(dir, 'got');
  writeFileSync(got, '');
  writeFileSync(path.join(dir, 'rc'), `PS1='$ '\n${startup}\n`);
  for (const [name, on] of [['soon', "sleep 0.5; printf '\\e[?2004h'"], ['late', "sleep 6; printf '\\e[?2004h'"], ['never', ':']]) {
    mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, name, 'claude'), `#!/bin/bash\n${on}\nwhile read -r line; do echo "$line" >> '${got}'; done\n`);
    chmodSync(path.join(dir, name, 'claude'), 0o755);
  }
  let terminal: pty.IPty | null = null;
  let output = '';
  let tab: (AgentTab & Rec) | undefined;
  t.after(() => { terminal?.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  let shift = 0;
  const agents = new SessionAgents({
    now: () => Date.now() + shift,
    front: new SessionFrontReader({ listProcesses: async () => [] }),
    sessions: {
      hasSession: () => terminal !== null, getSession: () => ({ status: 'idle' }), getCwdFilePath: () => null, getSessionLaunchCommand: () => 'bash',
      getAgentRuntimeInfo: () => ({ foregroundAppId: null, runningCommand: null, ptyPid: terminal!.pid }),
      getBracketedPasteMode: () => output.lastIndexOf('\x1b[?2004h') > output.lastIndexOf('\x1b[?2004l'),
    },
  });
  agents.restored();
  const openedAt = Date.now();
  let kickoffAt: number | null = null;
  const service = createMcpAgentLifecycleService({
    profiles: { getProfile: () => ({ id: 'p', displayName: 'P', command, kickoffPrompt: 'KICKOFF', mcpClientConfigMode: 'manual' }) },
    workspace: { addTabWithLaunchContext: (context: Rec) => {
      terminal = pty.spawn('bash', ['--noprofile', '--rcfile', path.join(dir, 'rc'), '-i'], { cwd: dir, env: process.env as Record<string, string> });
      terminal.onData((data) => { output += data; });
      tab = { sessionId: String(context.currentSessionId), agentKind: 'claude', agentStatus: 'starting', lastSeenAt: String(context.lastSeenAt) };
    } },
    registry: { update: (update: Rec) => { Object.assign(tab!, Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined))); } },
    inputGateway: { submitInput: (request: Rec) => {
      if (request.source === 'open-agent-kickoff') kickoffAt = Date.now() - openedAt;
      return submitWithSeparateEnter((write) => { terminal!.write(String(write.data)); return { accepted: true }; }, request, { delay: { baseMs: 200, perKbMs: 0 } });
    } },
    agents: agents.kickoffPort(() => tab),
  } as never) as unknown as Service;
  const answer = await service.openAgent({ profileId: 'p', leaderSessionKey: 'L', actor: { type: 'mcp', sessionKey: 'L' } });
  assert.equal(answer.kickoffPending, true);
  const key = String(answer.sessionKey);
  return {
    send: async (text: string) => {
      const away = await agents.isAway(tab!, Date.now() + shift, undefined, () => service.isKickoffPending(key));
      if (!away) terminal!.write(text + '\r');
      return away;
    },
    passTwoMinutes: async () => { shift = 121_000; await new Promise((resolve) => setTimeout(resolve, 600)); },
    type: (line: string) => terminal!.write(line + '\r'),
    ready: () => service.updateStatus({ actor: { sessionKey: key }, agentStatus: 'ready' }),
    pending: () => service.isKickoffPending(key), kickoffAt: () => kickoffAt, output: () => output,
    got: async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return readFileSync(got, 'utf8').split('\n').filter(Boolean); },
  };
}

test('FR-MCP-003 AC-6 FR-MCP-002 AC-11: a real bash gets nothing of the first prompt or a message; a fake agent gets the first prompt, then the messages', { skip: process.platform === 'linux' ? false : 'reads /proc' }, async (t) => {
  await Promise.all(([
    ['nosuchagent', '', ['starting', 'starting'], null, []],
    ['sleep 3 && ./soon/claude', '', [false, false], 3000, ['KICKOFF', 'one', 'two']],
    ['./soon/claude', 'sleep 12', ['starting', false], 12_000, ['KICKOFF', 'two']],
    ['nosuchagent', 'sleep 12', ['starting', 'starting'], null, []],
    ['./late/claude', '', [false, false], 6000, ['KICKOFF', 'one', 'two']],
    ['./never/claude', '', ['starting', 'starting', false], 20_000, ['KICKOFF', 'three']],
  ] as Array<[string, string, unknown[], number | null, string[]]>).map(async ([command, startup, answers, kickoffFrom, got]) => {
    const what = `${command} ${startup}`;
    const h = await openReal(t, command, startup);
    const seen: unknown[] = [];
    for (const index of answers.keys()) seen.push(await h.send(['one', 'two', 'three'][index]));
    assert.deepEqual([seen, await h.got()], [answers, got], what);
    if (kickoffFrom === null) {
      assert.deepEqual([h.pending(), h.kickoffAt()], [true, null], what);
      assert.doesNotMatch(h.output(), /KICKOFF|one|two/, what);
    } else {
      assert.ok(h.kickoffAt()! >= kickoffFrom, `${what}: ${h.kickoffAt()}`);
    }
  }));
});

test('FR-MCP-003 AC-6 FR-MCP-002 AC-11: two minutes after a failed command an agent started by hand gets the messages, and the first prompt only when it reports ready', { skip: process.platform === 'linux' ? false : 'reads /proc' }, async (t) => {
  const h = await openReal(t, 'nosuchagent', '');
  await h.passTwoMinutes();
  assert.equal(await h.send('one'), 'away', 'the shell');
  while (h.output().split('$ ').length < 3) await new Promise((resolve) => setTimeout(resolve, 50)); // the failed command is slow to say so
  h.type('./soon/claude');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(await h.send('two'), false);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.deepEqual([await h.got(), h.kickoffAt()], [['two'], null]);
  await h.ready();
  assert.equal(await h.send('three'), false);
  await h.ready();
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(await h.got(), ['two', 'KICKOFF', 'three']);
});

test('FR-MCP-003 AC-6 FR-MCP-002 AC-11: index.ts hands the one rule to open_agent and to the messages', () => {
  const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  assert.match(index, /agents: sessionAgents\.kickoffPort\(\(sessionKey\) => workspaceService\.getState\(\)\.tabs\.find\(\(tab\) => tab\.sessionKey === sessionKey\)\),/);
  assert.match(index, /mcpKickoffIsPending = mcpAgentLifecycleService\.isKickoffPending as/);
});
