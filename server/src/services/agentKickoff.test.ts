// FR-MCP-003 AC-6, FR-MCP-002 AC-11: the first prompt of open_agent waits for the agent, once, and the messages wait behind it.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as pty from 'node-pty';
import { createMcpAgentLifecycleService } from './AgentLifecycleService.js';
import { createHeldMessages, createSessionLocks, createSubagentAwareDelivery, type SessionExclusive } from './mainConversationDelivery.js';
import { SessionAgents, type AgentTab } from './sessionBoard/sessionAgents.js';
import { SessionFrontReader } from './sessionBoard/sessionFront.js';
import { submitWithSeparateEnter } from './submitDelivery.js';

type Rec = Record<string, unknown>;
type Service = Record<'openAgent' | 'updateStatus' | 'closeSession', (request: unknown) => Promise<Rec>> & { isKickoffPending: (sessionKey: string) => boolean; kickoffIsOver: (sessionKey: string, limitMs: number) => Promise<boolean> };

const flush = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

function lifecycle({ kickoffPrompt = 'START', submit = async (): Promise<Rec> => ({ accepted: true }), exclusive }: { kickoffPrompt?: string; submit?: () => Promise<Rec>; exclusive?: SessionExclusive } = {}) {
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
    exclusive,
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
  assert.deepEqual([h.updates.at(-1)!.agentStatus, h.updates.at(-1)!.detail, h.updates.at(-1)!.kickoffPending], ['ready', 'agent ready', false]);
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
  assert.deepEqual([h.updates.at(-1)!.agentStatus, h.updates.at(-1)!.kickoffPending], ['unknown', true]);
  assert.match(String(h.updates.at(-1)!.detail), /did not come/);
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

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const PASTE_ON = "printf '\\e[?2004h'";
const READS = 'while read -r line; do echo "$line" >> got; done';

/** A real bash with the real rules and the real order of messages; a fake agent writes down every line it gets. readMs: with a process list as slow as on Windows. */
async function openReal(t: TestContext, { agent = '', command = './claude', startup = '', readMs }: { agent?: string; command?: string; startup?: string; readMs?: number }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-kickoff-'));
  writeFileSync(path.join(dir, 'got'), '');
  writeFileSync(path.join(dir, 'rc'), `PS1='$ '\nPROMPT_COMMAND='pwd > cwd'\n${startup}\n`);
  writeFileSync(path.join(dir, 'claude'), `#!/bin/bash\n${agent}\n`);
  chmodSync(path.join(dir, 'claude'), 0o755);
  let terminal: pty.IPty | null = null;
  let output = '';
  let tab: (AgentTab & Rec) | undefined;
  t.after(() => { terminal?.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  let shift = 0;
  const platform = readMs === undefined ? 'linux' : 'win32';
  const agents = new SessionAgents({
    now: () => Date.now() + shift, platform,
    front: new SessionFrontReader({
      now: () => Date.now() + shift, platform,
      listProcesses: async () => {
        const { stdout } = await promisify(execFile)('ps', ['-eo', 'pid=,ppid=,comm=,args=']);
        await wait(readMs ?? 0);
        return stdout.split('\n').flatMap((line) => {
          const [, pid, ppid, name, commandLine] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
          return pid ? [{ pid: Number(pid), ppid: Number(ppid), name, commandLine }] : [];
        });
      },
    }),
    sessions: {
      hasSession: () => terminal !== null, getSession: () => ({ status: 'idle' }), getCwdFilePath: () => path.join(dir, 'cwd'), getSessionLaunchCommand: () => 'bash',
      // The name stays on the screen after the agent ended.
      getAgentRuntimeInfo: () => ({ foregroundAppId: readMs !== undefined && output.includes('claude') ? 'claude' : null, runningCommand: null, ptyPid: terminal!.pid }),
      getBracketedPasteMode: () => output.lastIndexOf('\x1b[?2004h') > output.lastIndexOf('\x1b[?2004l'),
    },
  });
  agents.restored();
  const openedAt = Date.now();
  let kickoffAt: number | null = null;
  const exclusive = createSessionLocks();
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
    agents: agents.kickoffPort(() => tab), exclusive,
  } as never) as unknown as Service;
  const answer = await service.openAgent({ profileId: 'p', leaderSessionKey: 'L', actor: { type: 'mcp', sessionKey: 'L' } });
  assert.equal(answer.kickoffPending, true);
  const key = String(answer.sessionKey);
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async () => 'ready' }, held: createHeldMessages({ probe: async () => ({ alive: true, screen: null }), log: () => {} }), exclusive, sessionIdOf: () => 's',
    kickoffIsOver: (sessionKey) => service.kickoffIsOver(sessionKey, 10_000),
    agentIsAway: async (_sessionKey, askedAt) => agents.isAway(tab!, askedAt + shift),
    deliverNow: async ({ prompt }) => { terminal!.write(`${String(prompt)}\r`); return { ok: true }; },
  });
  return {
    send: async (prompt: string, from: Rec = { source: 'mcp-message-send', deliveryMode: 'submit' }) => {
      const result = await deliver({ ...from, sessionKey: key, prompt });
      return result.ok !== true && (result.agentMayCome ?? 'away');
    },
    passTwoMinutes: async () => { shift = 121_000; await wait(600); },
    type: (line: string) => terminal!.write(line + '\r'),
    ready: () => service.updateStatus({ actor: { sessionKey: key }, agentStatus: 'ready' }),
    pending: () => service.isKickoffPending(key), kickoffAt: () => kickoffAt, output: () => output,
    got: async () => { await wait(300); return readFileSync(path.join(dir, 'got'), 'utf8').split('\n').filter(Boolean); },
  };
}

const onLinux = { skip: process.platform === 'linux' ? false : 'reads /proc' };

test('FR-MCP-003 AC-6 FR-MCP-002 AC-11: a real bash gets nothing of the first prompt or a message; a fake agent gets the first prompt, then the messages', onLinux, async (t) => {
  const soon = `sleep 0.5; ${PASTE_ON}; ${READS}`;
  await Promise.all(([
    [{ command: 'nosuchagent' }, ['starting', 'starting'], null, []],
    [{ command: 'sleep 3 && ./claude', agent: soon }, [false, false], 3000, ['KICKOFF', 'one', 'two']],
    [{ agent: soon, startup: 'sleep 12' }, ['starting', false], 12_000, ['KICKOFF', 'two']],
    [{ command: 'nosuchagent', startup: 'sleep 12' }, ['starting', 'starting'], null, []],
    [{ agent: `sleep 6; ${PASTE_ON}; ${READS}` }, [false, false], 6000, ['KICKOFF', 'one', 'two']],
    [{ agent: READS }, ['starting', false], 20_000, ['KICKOFF', 'two'], 4000],
  ] as Array<[Parameters<typeof openReal>[1], unknown[], number | null, string[], number?]>).map(async ([opened, answers, kickoffFrom, got, between = 0]) => {
    const what = JSON.stringify(opened);
    const h = await openReal(t, opened);
    const seen: unknown[] = [];
    for (const index of answers.keys()) {
      if (index > 0) await wait(between);
      seen.push(await h.send(['one', 'two'][index]));
    }
    assert.deepEqual([seen, await h.got()], [answers, got], what);
    if (kickoffFrom === null) {
      assert.deepEqual([h.pending(), h.kickoffAt()], [true, null], what);
      assert.doesNotMatch(h.output(), /KICKOFF|one|two/, what);
    } else {
      assert.ok(h.kickoffAt()! >= kickoffFrom, `${what}: ${h.kickoffAt()}`);
    }
  }));
});

test('FR-MCP-003 AC-6 FR-MCP-002 AC-11: with process lists as slow as on Windows an agent that ends leaves nothing to its shell, and a good one gets the first prompt, then the messages', onLinux, async (t) => {
  const failures: string[] = [];
  const staysOutOfTheShell = async (h: Awaited<ReturnType<typeof openReal>>, what: string) => {
    await wait(4000);
    await h.send('MESSAGE');
    await wait(8000);
    await h.send('MESSAGE');
    // An agent that took pastes may get them before it ends; its shell, after its second prompt, may not.
    const ended = h.output().indexOf('$ ', h.output().indexOf('$ ') + 1);
    const first = ['KICKOFF', 'MESSAGE'].map((text) => h.output().indexOf(text)).filter((at) => at >= 0);
    if (first.some((at) => ended >= 0 && at > ended)) failures.push(`${what}: ${JSON.stringify(h.output())}`);
  };
  await Promise.all([700, 3000, 5300].flatMap((readMs) => [
    openReal(t, { command: 'nosuchagent', readMs }).then((h) => staysOutOfTheShell(h, `not installed, ${readMs}`)),
    ...[0, 1.5, 3, 6].flatMap((ends) => [':', PASTE_ON].map(async (on) => {
      await staysOutOfTheShell(await openReal(t, { agent: `${on}; sleep ${ends}; exit 1`, readMs }), `ends after ${ends}, ${on}, ${readMs}`);
    })),
    ...[0.2, 2, 5].map(async (startsIn) => {
      const h = await openReal(t, { agent: `sleep ${startsIn}; ${PASTE_ON}; ${READS}`, readMs });
      let sent = 0;
      for (let tries = 0; tries < 6 && sent < 2; tries += 1) sent += (await h.send(`MESSAGE ${sent + 1}`)) === false ? 1 : 0;
      const got = (await h.got()).join();
      if (got !== 'KICKOFF,MESSAGE 1,MESSAGE 2') failures.push(`good, ${startsIn}, ${readMs}: ${got}`);
    }),
  ]));
  assert.deepEqual(failures, []);
});

test('FR-MCP-003 AC-6 FR-MCP-002 AC-11: two minutes after a failed command an agent started by hand gets the messages, and the first prompt only when it reports ready', onLinux, async (t) => {
  const h = await openReal(t, { command: 'nosuchagent', agent: `sleep 0.5; ${PASTE_ON}; ${READS}` });
  await h.passTwoMinutes();
  assert.equal(await h.send('one'), 'away', 'the shell');
  while (h.output().split('$ ').length < 3) await wait(50); // the failed command is slow to say so
  h.type('./claude');
  await wait(1000);
  assert.equal(await h.send('two'), false);
  await wait(1000);
  assert.deepEqual([await h.got(), h.kickoffAt()], [['two'], null]);
  await h.ready();
  assert.equal(await h.send('three'), false);
  await h.ready();
  await wait(600);
  assert.deepEqual(await h.got(), ['two', 'KICKOFF', 'three']);
});

test('FR-MCP-003 AC-6: what an agent said of itself is kept when its first prompt was not taken', async () => {
  const { h, service, open } = lifecycle();
  await open();
  await service.updateStatus({ actor: { sessionKey: 'K' }, agentStatus: 'busy' });
  h.waits[0].end('absent');
  await flush();
  assert.equal(h.updates.at(-1)!.agentStatus, 'busy');
});

test('FR-MCP-003 AC-6, SEC-MCP-007 AC-2: the text of a webhook or the external API waits for the first prompt too; a plain shell then takes that of the external API only', onLinux, async (t) => {
  const sources = [{ actor: { type: 'webhook' }, deliveryMode: 'paste' }, { source: 'external-api', deliveryMode: 'submit' }];
  await Promise.all(sources.map(async (from) => {
    const failed = await openReal(t, { command: 'nosuchagent' });
    assert.equal(await failed.send('TEXT', from), 'starting');
    assert.doesNotMatch(failed.output(), /TEXT/);
    await failed.passTwoMinutes();
    assert.equal(await failed.send(':', from), from.source === 'external-api' ? false : 'away', 'a plain shell');
    const good = await openReal(t, { agent: `sleep 2; ${PASTE_ON}; ${READS}` });
    assert.equal(await good.send('TEXT', from), false);
    assert.deepEqual(await good.got(), ['KICKOFF', 'TEXT']);
  }));
});

test('FR-MCP-003 AC-6: the first prompt is typed in the order of the session, and looked for again when others held it up', async () => {
  const exclusive = createSessionLocks();
  let end = () => {};
  const { h, open } = lifecycle({ exclusive });
  await open();
  void exclusive('K', () => new Promise<void>((resolve) => { end = resolve; }));
  h.waits[0].end('ready');
  await wait(400);
  assert.deepEqual([h.typed.length, h.waits.length], [1, 1], 'another text is being typed');
  end();
  await flush();
  assert.deepEqual([h.typed.length, h.waits.length], [1, 2], 'what was seen is old');
  h.waits[1].end('ready');
  await flush();
  assert.deepEqual(h.typed, ['claude', 'START']);
});

test('FR-MCP-003 AC-6 FR-MCP-002 AC-11: index.ts hands the one rule to open_agent and to the messages', () => {
  const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  assert.match(index, /agents: sessionAgents\.kickoffPort\(\(sessionKey\) => workspaceService\.getState\(\)\.tabs\.find\(\(tab\) => tab\.sessionKey === sessionKey\)\),/);
  assert.match(index, /mcpKickoffIsOver = mcpAgentLifecycleService\.kickoffIsOver as/);
  assert.match(index, /exclusive: mcpSessionExclusive,\n      tokenStore/);
});
