// FR-MSG-004 AC-1 AC-6, FR-LOOP-008 AC-11, FR-TGS-002 AC-7: what index.ts asks before anything is typed into a tab, and what it shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as pty from 'node-pty';
import { onUserEnter, SessionAgents, type AgentTab } from './sessionAgents.js';
import { SessionFrontReader, type SessionFront, type TerminalRef } from './sessionFront.js';

const TAB: AgentTab = { sessionId: 's', agentKind: 'claude', agentStatus: 'ready', lastSeenAt: '2026-12-24T00:00:00.000Z' };

function bench({ restored = true } = {}) {
  const h = {
    now: Date.parse('2026-12-24T01:00:00.000Z'), live: true, shell: 'powershell.exe',
    typing: { is: 'shell', agent: null } as SessionFront | undefined, shown: undefined as SessionFront | undefined,
    anew: [] as string[], typed: [] as string[], paste: false, foreground: null as 'claude' | null,
    asked: [] as Array<{ how: 'typing' | 'showing'; at: TerminalRef }>,
  };
  const agents = new SessionAgents({
    front: {
      readForTyping: (at) => { h.asked.push({ how: 'typing', at }); return h.typing; },
      read: (at) => { h.asked.push({ how: 'showing', at }); return h.shown; },
      askAnew: (id) => { h.anew.push(id); },
      typed: (id) => { h.typed.push(id); },
      isLookNew: () => true,
      commandLine: (_id, line) => line,
    },
    sessions: {
      hasSession: () => h.live, getSession: () => ({ status: 'idle' }), getCwdFilePath: () => null, getSessionLaunchCommand: () => h.shell, getBracketedPasteMode: () => h.paste,
      getAgentRuntimeInfo: () => ({ foregroundAppId: h.foreground, runningCommand: null, ptyPid: 7 }),
    },
    platform: 'win32', now: () => h.now,
  });
  if (restored) agents.restored();
  return { h, agents };
}

test('FR-MSG-004 AC-1 FR-LOOP-008 AC-11: to type, the terminal is looked at afresh; a list looks at what is known', () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  assert.equal(agents.forTyping(TAB), 'none');
  h.typing = { is: 'program', agent: 'claude' };
  h.shown = { is: 'shell', agent: null };
  assert.equal(agents.forTyping(TAB), 'here');
  assert.equal(agents.shown(TAB), null);
  h.typing = { is: 'looking', agent: null };
  assert.equal(agents.forTyping(TAB), 'looking');
  assert.deepEqual(h.asked.map(({ how }) => how), ['typing', 'typing', 'showing', 'typing']);
  h.shell = 'C:\\Windows\\System32\\wsl.exe';
  agents.forTyping({ ...TAB, currentSessionId: 'later', agentProgram: 'gem' });
  assert.deepEqual(h.asked.at(-1)!.at, { pid: 7, id: 'later', inWsl: true, programs: ['gem', 'claude'], soon: false });
});

test('FR-MSG-004 AC-6: until two minutes after the tabs were restored an agent may still come back, also into a tab whose shell has ended', () => {
  const { h, agents } = bench({ restored: false });
  h.now += 60 * 60_000;
  assert.deepEqual([agents.mayReturn(), agents.forTyping(TAB)], [true, 'awaited'], 'the restore has not run');
  agents.restored();
  h.live = false;
  h.now += 119_000;
  assert.equal(agents.forTyping(TAB), 'awaited');
  h.now += 1000;
  assert.deepEqual([agents.mayReturn(), agents.forTyping(TAB), agents.shown(TAB)], [false, 'none', null]);
  assert.deepEqual(h.asked.map(({ at }) => at.soon), [true], 'no look into an ended shell');
});

test('FR-MCP-002 AC-11: a message is kept out of a shell or another program only when that is known; what cannot be told lets it through', async () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  const slept: number[] = [];
  let onSleep = () => {};
  const isAway = (tab: AgentTab = TAB, askedAt = h.now) => agents.isAway(tab, askedAt, async (ms) => { slept.push(ms); h.now += ms; onSleep(); });
  const other = { ...TAB, agentKind: undefined };
  assert.equal(await isAway(), 'away', 'the shell is in front');
  for (const [front, tab, away] of [
    [{ is: 'program', agent: null, editor: true }, other, 'away'],
    [{ is: 'program', agent: null, editor: true }, TAB, 'away'],
    [{ is: 'program', agent: 'claude' }, TAB, false],
    [{ is: 'relay', agent: null }, other, false],
    [undefined, other, false],
  ] as const) {
    h.typing = front;
    assert.equal(await isAway(tab), away, JSON.stringify([front, tab.agentKind]));
  }
  h.typing = { is: 'looking', agent: null };
  h.foreground = 'claude';
  assert.deepEqual([await isAway(), slept.length], [false, 0], 'an agent on the screen needs no look');
  h.foreground = null;
  onSleep = () => { if (slept.length === 3) h.typing = { is: 'shell', agent: null }; };
  h.anew.length = 0;
  assert.deepEqual([await isAway(), slept.length, h.anew.length], ['away', 3, 1]);
  h.typing = { is: 'looking', agent: null };
  slept.length = 0;
  onSleep = () => {};
  h.now += 1;
  assert.equal(await isAway(), false, 'the look did not end');
  assert.equal(slept.reduce((sum, ms) => sum + ms, 0), 10_000);
  slept.length = 0;
  assert.equal(await isAway(TAB, h.now - 9_500), false, 'the time runs from when the message came');
  assert.equal(slept.reduce((sum, ms) => sum + ms, 0), 500);
  h.live = false;
  assert.equal(await isAway(), false, 'the gateway says that the session has ended');
  h.live = true;
});

test('FR-MCP-002 AC-11: while open_agent starts an agent a message waits until it takes pastes, and a shell still in front after ten seconds gets nothing', async () => {
  const shell: SessionFront = { is: 'shell', agent: null };
  const program: SessionFront = { is: 'program', agent: null };
  const claude: SessionFront = { is: 'program', agent: 'claude' };
  type Step = { front?: SessionFront; paste?: boolean };
  for (const agentStatus of ['starting', 'ready']) {
    for (const [what, steps, answer] of [
      ['it failed', { 0: { front: shell, paste: true } }, ['starting', 10_000]],
      ['something before it ran, then it failed', { 0: { front: program }, 3000: { front: shell, paste: true } }, ['starting', 10_000]],
      ['its command opened an editor', { 0: { front: { ...program, editor: true }, paste: true } }, ['starting', 10_000]],
      ['a slow start', { 0: { front: shell, paste: true }, 250: { front: program, paste: false }, 3000: { front: claude }, 4000: { paste: true } }, [false, 4250]],
      ['it takes no pastes yet', { 0: { front: claude } }, ['starting', 10_000]],
      ['the prompt of the shell still had them on as it came', { 0: { front: claude, paste: true }, 250: { paste: false } }, ['starting', 10_000]],
      ['it came and ended', { 0: { front: claude }, 1000: { front: shell, paste: true } }, ['away', 1000]],
      ['something before it still runs', { 0: { front: program } }, ['starting', 10_000]],
      ['a program that takes pastes is there', { 0: { front: program }, 3000: { paste: true } }, [false, 3250]],
      ['that was seen, and the next look did not end', { 0: { front: program }, 250: { front: { is: 'looking', agent: null } } }, ['starting', 10_000]],
      ['a shell was seen, and the next look did not end', { 0: { front: shell, paste: true }, 250: { front: { is: 'looking', agent: null } } }, ['starting', 10_000]],
      ['nothing can be told', { 0: { front: { is: 'looking', agent: null } } }, [false, 10_000]],
    ] as Array<[string, Record<number, Step>, unknown]>) {
      const { h, agents } = bench();
      h.now += 3 * 60_000;
      const tab = { ...TAB, agentStatus, lastSeenAt: new Date(h.now).toISOString() };
      let slept = 0;
      const step = () => { const now = steps[slept]; if (now?.front) h.typing = now.front; if (now?.paste !== undefined) h.paste = now.paste; };
      step();
      const away = await agents.isAway(tab, h.now, async (ms) => { slept += ms; h.now += ms; step(); });
      assert.deepEqual([away, slept], answer, `${agentStatus}: ${what}`);
    }
  }
});

test('FR-MCP-002 AC-11: an agent just opened that takes no pastes gets a message once it was in front for twenty seconds', async () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  h.typing = { is: 'program', agent: 'mine' };
  const openedAt = h.now;
  const tab = { ...TAB, agentKind: 'mine', agentStatus: 'starting', lastSeenAt: new Date(h.now).toISOString() };
  const send = async () => [await agents.isAway(tab, h.now, async (ms) => { h.now += ms; }), h.now - openedAt];
  assert.deepEqual([await send(), await send(), await send()], [['starting', 10_000], [false, 20_000], [false, 20_000]]);
});

test('FR-MCP-002 AC-11: while the first prompt of an agent waits, a message waits behind it and is then refused, whatever is in front', async () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  h.typing = { is: 'program', agent: 'claude' };
  h.paste = true;
  const sentAt = h.now;
  let pendingUntil = Infinity;
  const send = async () => {
    h.now = sentAt;
    return [await agents.isAway(TAB, sentAt, async (ms) => { h.now += ms; }, () => h.now - sentAt < pendingUntil), h.now - sentAt];
  };
  assert.deepEqual(await send(), ['starting', 10_000]);
  pendingUntil = 4000;
  assert.deepEqual(await send(), [false, 4000]);
});

test('FR-MCP-003 AC-6: the first prompt goes in when the agent takes pastes, or was in front for twenty seconds, and never while a shell, an editor or a pager is known in front', async () => {
  const shell: SessionFront = { is: 'shell', agent: null };
  const program: SessionFront = { is: 'program', agent: null };
  const claude: SessionFront = { is: 'program', agent: 'claude' };
  const looking: SessionFront = { is: 'looking', agent: null };
  type Step = { front?: SessionFront | null; paste?: boolean; foreground?: 'claude' | null; reported?: boolean; live?: boolean };
  for (const [what, steps, answer] of [
    ['a slow start', { 0: { front: program }, 3000: { front: claude }, 9000: { paste: true } }, ['ready', 9250]],
    ['the screen shows it, the look goes on', { 0: { front: looking }, 1000: { foreground: 'claude', paste: true } }, ['ready', 1250]],
    ['the screen shows it since a look saw the shell', { 0: { front: shell, paste: true }, 500: { front: looking }, 1000: { foreground: 'claude' } }, ['ready', 1250]],
    ['a left-over name', { 0: { front: shell, paste: true, foreground: 'claude' }, 500: { front: looking } }, ['absent', 120_000]],
    ['it takes no pastes', { 0: { front: program }, 3000: { front: claude } }, ['ready', 23_000]],
    ['it takes none and came late', { 0: { front: program }, 110_000: { front: claude } }, ['ready', 130_000]],
    ['it failed', { 0: { front: shell, paste: true } }, ['absent', 120_000]],
    ['an editor', { 0: { front: { ...program, editor: true }, paste: true } }, ['absent', 120_000]],
    ['no agent', { 0: { front: program } }, ['absent', 120_000]],
    ['a program that takes pastes', { 0: { front: program }, 1000: { paste: true } }, ['ready', 1250]],
    ['nothing can be told', { 0: { front: looking } }, ['ready', 120_000]],
    ['no way to look', { 0: { front: null } }, ['ready', 120_000]],
    ['it reports ready', { 0: { front: program }, 5000: { reported: true } }, ['ready', 5000]],
    ['it reported ready, but a shell is in front', { 0: { front: shell, reported: true }, 5000: { front: claude } }, ['ready', 5000]],
    ['the tab is closed', { 0: { front: program }, 5000: { live: false } }, ['closed', 5000]],
  ] as Array<[string, Record<number, Step>, unknown]>) {
    const { h, agents } = bench();
    h.now += 3 * 60_000;
    const tab = { ...TAB, agentStatus: 'starting', lastSeenAt: new Date(h.now).toISOString() };
    let slept = 0;
    let reported = false;
    const step = () => {
      const now = steps[slept];
      if (now?.front !== undefined) h.typing = now.front ?? undefined;
      if (now?.paste !== undefined) h.paste = now.paste;
      if (now?.foreground !== undefined) h.foreground = now.foreground;
      if (now?.live !== undefined) h.live = now.live;
      reported ||= now?.reported === true;
    };
    step();
    const is = await agents.untilKickoff(() => tab, () => reported, async (ms) => { slept += ms; h.now += ms; step(); });
    assert.deepEqual([is, slept], answer, what);
  }
});

test('FR-MCP-002 AC-11: a shell that a look found is not taken for the agent that the detection still names, while the next look runs', async () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  Object.assign(h, { foreground: 'claude', paste: true });
  const sentAt = h.now;
  const send = (tab: AgentTab) => agents.isAway(tab, sentAt, async (ms) => { h.now += ms; h.typing = { is: 'looking', agent: null }; });
  const opened = { ...TAB, agentStatus: 'starting', lastSeenAt: new Date(h.now).toISOString() };
  assert.deepEqual([await send(opened), await send(TAB)], ['starting', 'away'], 'also for the message behind it');
});

test('FR-MCP-002 AC-11: a program that nobody knows gets a message only when it has bracketed paste on, and is looked at again for ten seconds', async () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  const other = { ...TAB, agentKind: undefined };
  const program: SessionFront = { is: 'program', agent: null };
  let onSleep = (_slept: number) => {};
  const isAway = async (tab: AgentTab = other, askedAt = h.now) => {
    let slept = 0;
    return [await agents.isAway(tab, askedAt, async (ms) => { slept += ms; h.now += ms; onSleep(slept); }), slept];
  };
  for (const tab of [other, TAB]) {
    h.typing = program;
    h.paste = false;
    assert.deepEqual(await isAway(tab), ['away', 10_000]);
    h.paste = true;
    h.typed.length = 0;
    assert.deepEqual([await isAway(tab), h.typed], [[false, 250], ['s']], 'one look that began while it was on');
  }
  assert.deepEqual(await isAway(other, h.now - 60_000), [false, 250], 'also when it waited long behind other messages');
  h.paste = false;
  assert.deepEqual(await isAway(other, h.now - 60_000), ['away', 0]);
  onSleep = (slept) => { if (slept === 3000) h.paste = true; };
  assert.deepEqual(await isAway(), [false, 3250], 'it was still coming up');
  // The prompt of a shell turns it on too: what the last look said is older than that.
  onSleep = (slept) => { if (slept === 3000) h.paste = true; if (slept === 3250) h.typing = { is: 'shell', agent: null }; };
  h.paste = false;
  assert.deepEqual(await isAway(), ['away', 3250], 'it ended, and the shell is back');
  h.typing = program;
  h.paste = false;
  onSleep = () => { h.typing = { is: 'looking', agent: null }; };
  assert.deepEqual(await isAway(), ['away', 10_000], 'the second look did not end, the first one told enough');
  h.typing = program;
  onSleep = () => { h.typing = { is: 'relay', agent: null }; };
  assert.deepEqual(await isAway(), [false, 250], 'what is behind ssh cannot be told');
  h.typing = program;
  h.foreground = 'claude';
  onSleep = () => {};
  assert.deepEqual(await isAway(), [false, 0], 'the detection knows an agent');
});

/** Messages sent at once to one tab of a Windows server whose process list takes readMs; a virtual clock runs. */
async function sendOnWindows({ name, startsAt = -Infinity, endsAt = Infinity, paste, pasteAt = -Infinity, readMs, count, readSince = null, restored = false, opened = false, leftOver = false, sentAfter = 0, kickoff = false }: {
  name: string | null; startsAt?: number; endsAt?: number; paste: boolean; pasteAt?: number; readMs: number; count: number; readSince?: number | null; restored?: boolean;
  /** open_agent opened the tab. */
  opened?: boolean;
  /** The detection names an agent, also where none is. */
  leftOver?: boolean;
  sentAfter?: number;
  /** Instead of messages, the first prompt of the agent. */
  kickoff?: boolean;
}) {
  let now = 1_000_000;
  const start = now;
  const timers: Array<{ at: number; run: () => void }> = [];
  const wait = (ms: number) => new Promise<void>((resolve) => { timers.push({ at: now + ms, run: resolve }); });
  const inFront = () => (name !== null && now - start >= startsAt && now - start < endsAt ? [{ pid: 11, ppid: 10, name, commandLine: name }] : []);
  const reader = new SessionFrontReader({
    platform: 'win32', now: () => now, wait,
    listProcesses: async () => { const rows = [{ pid: 10, ppid: 1, name: 'powershell.exe', commandLine: '' }, ...inFront()]; await wait(readMs); return rows; },
  });
  const agents = new SessionAgents({
    front: reader, platform: 'win32', now: () => now,
    sessions: {
      hasSession: () => true, getSession: () => ({ status: 'idle' }), getCwdFilePath: () => null, getSessionLaunchCommand: () => 'powershell.exe',
      getAgentRuntimeInfo: () => ({ foregroundAppId: restored || leftOver ? 'claude' : null, runningCommand: null, ptyPid: 10 }),
      getBracketedPasteMode: () => (inFront().length > 0 ? paste && now - start >= pasteAt : true),
    },
  });
  agents.restored();
  if (!restored) now += 3 * 60_000;
  const sentAt = now;
  const shift = sentAt - start;
  endsAt += shift;
  startsAt += shift;
  pasteAt += shift;
  const tab: AgentTab = { sessionId: 's', ...(opened ? { agentKind: 'claude', agentStatus: 'starting', lastSeenAt: new Date(sentAt).toISOString() } : {}) };
  if (readSince !== null) { now -= readSince; void reader.listProcesses(); now = sentAt; }
  const answers: string[] = [];
  let before: Promise<unknown> = Promise.resolve();
  for (let index = 0; index < count; index += 1) {
    before = before.then(async () => {
      if (index === 0 && sentAfter > 0) await wait(sentAfter);
      if (kickoff) {
        const is = await agents.untilKickoff(() => tab, () => false, wait);
        answers.push(is === 'ready' && (inFront().length === 0 || now - start < pasteAt) ? 'too early' : is);
        return;
      }
      const away = await agents.isAway(tab, sentAt + sentAfter, wait);
      if (!away) reader.typed('s');
      answers.push(away || 'typed');
    });
  }
  while (answers.length < count) {
    await new Promise((resolve) => setImmediate(resolve));
    timers.sort((a, b) => a.at - b.at);
    const next = timers.shift();
    if (next) { now = Math.max(now, next.at); next.run(); }
  }
  return answers;
}

test('FR-MCP-002 AC-11: on Windows a slow process list neither keeps messages from an agent that takes pastes nor lets them into anything else', async () => {
  for (const readMs of [500, 3000, 5300, 6500, 7800]) {
    for (const count of [1, 3, 5]) {
      for (const [name, paste, answer] of [['gemini.exe', true, 'typed'], ['claude.exe', false, 'typed'], ['sleep.exe', false, 'away'], ['vim.exe', true, 'away'], [null, true, 'away']] as const) {
        assert.deepEqual(await sendOnWindows({ name, paste, readMs, count }), Array(count).fill(answer), [name, readMs, count].join());
      }
      assert.deepEqual(await sendOnWindows({ name: 'sleep.exe', endsAt: 2000, paste: false, readMs, count }), Array(count).fill('away'), `sleep ends, ${readMs}, ${count}`);
      assert.deepEqual(await sendOnWindows({ name: 'sleep.exe', endsAt: -100, paste: false, readMs, count, readSince: 400 }), Array(count).fill('away'), `sleep had just ended, ${readMs}, ${count}`);
      assert.deepEqual(await sendOnWindows({ name: null, paste: true, readMs, count, readSince: 400 }), Array(count).fill('away'), `a read was under way, ${readMs}, ${count}`);
      assert.deepEqual(await sendOnWindows({ name: null, paste: true, readMs, count, restored: true }), Array(count).fill('returning'), `the restore named an agent, ${readMs}, ${count}`);
    }
  }
});

test('FR-MCP-002 AC-11: on Windows a look that began after the message ends and decides in a tab just opened, whatever name the detection still shows', async () => {
  for (const readMs of [500, 3000, 5300, 6500, 7800]) {
    for (const count of [1, 3, 5]) {
      const send = (more: Partial<Parameters<typeof sendOnWindows>[0]>) => sendOnWindows({ name: null, paste: true, readMs, count, opened: true, ...more });
      const label = `${readMs}, ${count}`;
      for (const leftOver of [true, false]) {
        assert.deepEqual(await send({ leftOver }), Array(count).fill('starting'), `a shell, ${leftOver}, ${label}`);
        assert.deepEqual(await send({ leftOver, readSince: 400 }), Array(count).fill('starting'), `a shell, a read was under way, ${leftOver}, ${label}`);
        assert.deepEqual(await send({ leftOver, name: 'claude.exe' }), Array(count).fill('typed'), `the agent, ${leftOver}, ${label}`);
      }
      // Slow to start: every answer is one or the other, and a message sent later arrives.
      const slow = { name: 'claude.exe', startsAt: 4000, pasteAt: 7000 };
      for (const answer of await send(slow)) assert.ok(['starting', 'typed'].includes(answer), `${answer}, ${label}`);
      assert.deepEqual(await send({ ...slow, sentAfter: 12_000 }), Array(count).fill('typed'), `sent again, ${label}`);
    }
  }
});

test('FR-MCP-003 AC-6: on Windows the first prompt goes in only when the agent is there and takes pastes, however long the process list takes', async () => {
  for (const readMs of [500, 3000, 5300, 6500, 7800]) {
    const open = (more: Partial<Parameters<typeof sendOnWindows>[0]>) => sendOnWindows({ name: null, paste: true, readMs, count: 1, opened: true, kickoff: true, ...more });
    assert.deepEqual(await open({}), ['absent'], `a shell, ${readMs}`);
    assert.deepEqual(await open({ name: 'sleep.exe', endsAt: 3000, paste: false }), ['absent'], `it failed, ${readMs}`);
    assert.deepEqual(await open({ name: 'claude.exe', startsAt: 4000, pasteAt: 7000 }), ['ready'], `a slow start, ${readMs}`);
    assert.deepEqual(await open({ name: 'claude.exe', startsAt: 1000, paste: false }), ['ready'], `no pastes, ${readMs}`);
  }
});

test('FR-MCP-002 AC-11: right after a restart nothing is typed into a shell or an editor either, and the sender hears that an agent may come back', async () => {
  const { h, agents } = bench({ restored: false });
  const isAway = (tab: AgentTab) => agents.isAway(tab, h.now, async (ms) => { h.now += ms; });
  const starting = { ...TAB, agentStatus: 'starting', lastSeenAt: new Date(h.now - 1000).toISOString() };
  const fronts: SessionFront[] = [{ is: 'shell', agent: null }, { is: 'program', agent: null, editor: true }, { is: 'program', agent: null }];
  for (const when of ['before the tabs are restored', 'after']) {
    // The restore names the agent before its command has started.
    for (const foreground of [null, 'claude'] as const) {
      h.foreground = foreground;
      for (const front of fronts) {
        h.typing = front;
        for (const tab of [TAB, { ...TAB, agentKind: undefined }, starting]) assert.equal(await isAway(tab), 'returning', [when, front.is, tab.agentStatus].join());
      }
    }
    agents.restored();
    h.now += 1000;
  }
  h.typing = { is: 'shell', agent: null };
  assert.equal(await isAway({ ...starting, lastSeenAt: new Date(h.now).toISOString() }), 'starting', 'opened since');
  h.typing = { is: 'program', agent: 'claude' };
  assert.equal(await isAway(TAB), false);
  h.typing = { is: 'shell', agent: null };
  h.now += 3 * 60_000;
  assert.equal(await isAway(TAB), 'away');
});

test('FR-MCP-002 AC-11: a real bash gets no message while it starts, sleeps or has vim in front; an agent of another name gets it once it takes pastes', { skip: process.platform === 'linux' ? false : 'reads /proc' }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-away-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'slowrc'), "PS1='$ '\nsleep 1.5\n");
  for (const [name, on] of [['gemini', "printf '\\e[?2004h'"], ['claude', "printf '\\e[?2004h'"], ['plain', ':']]) {
    writeFileSync(path.join(dir, name), `#!/bin/bash\nsleep 0.5\n${on}\nread -r line\nprintf '\\e[?2004l'\n`);
    chmodSync(path.join(dir, name), 0o755);
  }
  const open = ({ rc = '/dev/null', justRestored = false } = {}) => {
    const terminal = pty.spawn('bash', ['--noprofile', '--rcfile', rc, '-i'], { cwd: dir, env: { ...process.env, PS1: '$ ' } as Record<string, string> });
    t.after(() => { terminal.kill('SIGKILL'); });
    let output = '';
    terminal.onData((data) => { output += data; });
    const reader = new SessionFrontReader({ listProcesses: async () => [] });
    let shift = 0;
    const agents = new SessionAgents({
      front: reader, now: () => Date.now() + shift,
      sessions: {
        hasSession: () => true, getSession: () => ({ status: 'idle' }), getCwdFilePath: () => null, getSessionLaunchCommand: () => 'bash',
        getAgentRuntimeInfo: () => ({ foregroundAppId: null, runningCommand: null, ptyPid: terminal.pid }),
        getBracketedPasteMode: () => output.lastIndexOf('\x1b[?2004h') > output.lastIndexOf('\x1b[?2004l'),
      },
    });
    agents.restored();
    if (!justRestored) shift = 3 * 60_000;
    const front = async (is: SessionFront['is']) => {
      for (let waited = 0; waited < 5000; waited += 10) {
        if (reader.read({ pid: terminal.pid, id: 's', inWsl: false })?.is === is) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail(`${is} did not come`);
    };
    return { front, type: (line: string) => terminal.write(line + '\r'), tellsPaste: () => output.lastIndexOf('\x1b[?2004h') > output.lastIndexOf('\x1b[?2004l'),
      isAway: (tab: Partial<AgentTab> = {}, sentAt = Date.now() + shift) => agents.isAway({ sessionId: 's', ...tab }, sentAt), now: () => Date.now() + shift };
  };
  const slow = open({ rc: path.join(dir, 'slowrc') });
  await slow.front('program');
  const h = open();
  await h.front('shell');
  const restored = open({ justRestored: true });
  await restored.front('shell');
  assert.deepEqual([await slow.isAway(), await h.isAway(), await restored.isAway()], ['away', 'away', 'returning'], 'a shell that starts, one at its prompt, one after a restart');
  for (const [line, away, quit] of [['sleep 1.5', 'away', ''], ['./gemini', false, 'bye'], ['vim -u NONE x', 'away', '\x1b:q!'], ['sleep 30', 'away', '\x03'], ['./plain', 'away', 'bye']] as const) {
    h.type(line);
    await h.front('program');
    assert.equal(await h.isAway(), away, line);
    h.type(quit);
    await h.front('shell');
  }
  restored.type('vim -u NONE y');
  await restored.front('program');
  assert.equal(await restored.isAway(), 'returning');
  // A startup file that takes longer than a message waits.
  writeFileSync(path.join(dir, 'slowestrc'), "PS1='$ '\nsleep 12\n");
  await Promise.all(([['nosuchagent', 'starting'], ['sleep 3; false', 'starting'], ['./claude', false]] as const).map(async ([command, later]) => {
    const opened = open({ rc: path.join(dir, 'slowestrc') });
    await opened.front('program');
    const tab = { agentKind: 'claude', agentStatus: 'starting', lastSeenAt: new Date(opened.now()).toISOString() };
    opened.type(command);
    const sentAt = opened.now();
    assert.deepEqual([await opened.isAway(tab, sentAt), await opened.isAway(tab, sentAt)], ['starting', 'starting'], `${command}: two at once`);
    assert.equal(await opened.isAway(tab), later, `${command}: sent again`);
  }));
  // What open_agent does: a new shell, the command in it, and the tab registered as starting.
  await Promise.all(([['nosuchagent', 'starting'], ['sleep 3; false', 'starting'], ['sleep 3 && ./claude', false], ['./claude', false]] as const).map(async ([command, away]) => {
    const opened = open();
    await opened.front('shell');
    const tab = { agentKind: 'claude', agentStatus: 'starting', lastSeenAt: new Date(opened.now()).toISOString() };
    opened.type(command);
    const answer = await opened.isAway(tab);
    assert.equal(answer, away, command);
    if (!away) {
      await opened.front('program');
      assert.equal(opened.tellsPaste(), true, `${command}: it is ready for the message`);
    }
  }));
});

test('FR-LOOP-008 AC-7: an agent that is just starting is shown so, until it was seen once', () => {
  const { h, agents } = bench();
  h.now += 3 * 60_000;
  const tab = { ...TAB, agentStatus: 'starting', lastSeenAt: new Date(h.now).toISOString() };
  assert.deepEqual(agents.shown(tab), { kind: 'claude', status: 'starting' });
  h.shown = { is: 'program', agent: 'claude' };
  assert.equal(agents.shown(tab)?.kind, 'claude');
  h.shown = { is: 'shell', agent: null };
  assert.equal(agents.shown(tab), null);
});

test('FR-MSG-004 AC-1: a line that a person enters in the browser is told too, other keys and refused input are not', () => {
  const told: string[] = [];
  const written: string[] = [];
  const sessions = { writeInputDetailed: (id: string, input: string) => { written.push(input); return id === 'gone' ? { ok: false as const, denialReason: 'session-gone' as const } : { ok: true as const }; } };
  onUserEnter(sessions, (id) => told.push(id));
  for (const input of ['/', 'exit', '\x1b[A', '\r', 'ls\n']) assert.deepEqual(sessions.writeInputDetailed('s', input), { ok: true });
  assert.equal(sessions.writeInputDetailed('gone', '\r').ok, false);
  assert.deepEqual([told, written.length], [['s', 's'], 6]);
  assert.match(readFileSync(new URL('../../index.ts', import.meta.url), 'utf8'), /onUserEnter\(sessionManager, \(sessionId\) => sessionFront\.typed\(sessionId\)\);/);
});

test('FR-MSG-004 AC-1 FR-LOOP-008 AC-11 FR-SBOARD-024 AC-6 FR-MCP-034 AC-4: rooms, loops, reports and held messages ask it, and what was typed is told', () => {
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  assert.equal(index.split('agentForTyping: sessionAgentForTyping,').length, 3, 'rooms and reports');
  assert.match(index, /agentIsThere: \(sessionKey\) => sessionAgentForTyping\(sessionKey\) === 'here',/);
  assert.match(index, /return tab \? sessionAgents\.forTyping\(tab\) : 'none';\n    \},\n    takesPaste:/, 'loops');
  assert.match(index, /autoRestore\(\);\n    sessionAgents\.restored\(\);/);
  assert.match(index, /agentIsAway: async \(sessionKey, askedAt\) => \{\n    const tab = .*\n    return tab !== undefined && sessionAgents\.isAway\(tab, askedAt, undefined, \(\) => mcpKickoffIsPending\(sessionKey\)\);/, 'messages between agents');
  assert.equal(index.split('sessionFront.typed(').length, 5, 'pastes, MCP deliveries, loops and what a person enters');
});
