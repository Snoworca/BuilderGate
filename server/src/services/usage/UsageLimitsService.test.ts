import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { UsageLimitsService, UsageSettingsError, type UsageLimitsDeps } from './UsageLimitsService.js';
import type { UsageReading } from './usageModel.js';

const NOW = Date.parse('2026-10-31T09:00:00.000Z');
const WEBHOOK = 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=K&token=TOKENQk3d';
const BOT = '123456:BOT-SECRET-wxyz';

function harness(readings: () => UsageReading[], extra: Partial<UsageLimitsDeps> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-usage-svc-'));
  const sent: Array<{ channel: string; text: string; target: string }> = [];
  const relayCalls: boolean[] = [];
  let failChat = false;
  const deps: UsageLimitsDeps = {
    dataPath: path.join(dir, 'usage-limits.json'),
    now: () => NOW,
    machine: 'DESKTOP-1',
    cipher: { encrypt: (v) => `enc:${Buffer.from(v).toString('base64')}`, decrypt: (v) => Buffer.from(v.slice(4), 'base64').toString() },
    readReadings: async () => readings(),
    setClaudeCollection: async (on) => { relayCalls.push(on); return [{ configDir: 'C:/u/.claude', source: 'windows', installed: on, drifted: false }]; },
    claudeCollectionStatus: async () => [],
    sendGoogleChat: async (config, text) => {
      sent.push({ channel: 'gchat', text, target: config.webhookUrl });
      return failChat ? { ok: false, status: 500, error: 'boom' } : { ok: true, status: 200 };
    },
    sendTelegram: async (config, text) => { sent.push({ channel: 'tg', text, target: `${config.botToken}|${config.chatId}` }); return { ok: true, status: 200 }; },
    startTimer: false,
    ...extra,
  };
  const service = new UsageLimitsService(deps);
  return { service, sent, relayCalls, dir, failChat: (on: boolean) => { failChat = on; }, done: () => { service.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}

const codex = (used: number): UsageReading => ({
  agent: 'codex', accountKey: 'k1', email: null, plan: 'pro', source: 'windows', observedAt: NOW - 1000,
  windows: { weekly: { usedPercent: used, resetsAt: NOW + 2 * 86_400_000 } },
});

test('FR-USAGE-005 AC-1/AC-2: defaults, range checks, and a state that never shows a secret', async () => {
  const h = harness(() => []);
  try {
    await h.service.initialize();
    const state = await h.service.getState();
    assert.equal(state.settings.refreshSeconds, 60);
    assert.equal(state.settings.alerts.thresholdPercent, 20);
    await assert.rejects(h.service.updateSettings({ refreshSeconds: 14 }), UsageSettingsError);
    await assert.rejects(h.service.updateSettings({ refreshSeconds: 3601 }), UsageSettingsError);
    await assert.rejects(h.service.updateSettings({ alerts: { thresholdPercent: 0 } }), UsageSettingsError);
    await h.service.updateSettings({ refreshSeconds: 15, alerts: { thresholdPercent: 99, googleChat: { enabled: true, webhookUrl: WEBHOOK }, telegram: { enabled: true, botToken: BOT, chatId: '-100' } } });
    const masked = JSON.stringify(await h.service.getState());
    assert.equal(masked.includes('TOKENQk3d'), false);
    assert.equal(masked.includes('BOT-SECRET'), false);
    const after = await h.service.getState();
    assert.equal(after.settings.alerts.googleChat.webhookUrlHint, '●●●●Qk3d');
    assert.equal(after.settings.alerts.telegram.botTokenHint, '●●●●wxyz');
    assert.equal(after.settings.alerts.telegram.chatId, '-100');
  } finally {
    h.done();
  }
});

test('FR-USAGE-006 AC-4: secrets are stored encrypted; a blank keeps them; clearing removes them', async () => {
  const h = harness(() => []);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ alerts: { googleChat: { webhookUrl: WEBHOOK }, telegram: { botToken: BOT } } });
    const raw = readFileSync(path.join(h.dir, 'usage-limits.json'), 'utf8');
    assert.equal(raw.includes('TOKENQk3d'), false);
    assert.equal(raw.includes('BOT-SECRET'), false);
    await h.service.updateSettings({ alerts: { googleChat: { webhookUrl: '' } } });
    assert.equal((await h.service.getState()).settings.alerts.googleChat.webhookUrlSet, true);
    await h.service.updateSettings({ alerts: { clear: ['googleChatWebhook'] } });
    assert.equal((await h.service.getState()).settings.alerts.googleChat.webhookUrlSet, false);
    assert.equal((await h.service.getState()).settings.alerts.telegram.botTokenSet, true);
  } finally {
    h.done();
  }
});

test('FR-USAGE-006 AC-2/AC-3/AC-6: alerts go to enabled channels on each new value below the threshold; a failing channel does not stop the other', async () => {
  let used = 85;
  const h = harness(() => [codex(used)]);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ alerts: { googleChat: { enabled: true, webhookUrl: WEBHOOK }, telegram: { enabled: true, botToken: BOT, chatId: '-100' } } });
    h.failChat(true);
    await h.service.refresh();
    assert.deepEqual(h.sent.map((s) => s.channel), ['gchat', 'tg']);
    assert.match(h.sent[1].text, /Codex\(Pro\) 주간 한도 남은 양 15% \(기준 20%\) · 2일 후 초기화 · DESKTOP-1/u);
    await h.service.refresh();
    assert.equal(h.sent.length, 2, 'the same value as the previous update sends nothing');
    used = 90;
    await h.service.refresh();
    assert.equal(h.sent.length, 4);
    used = 50;
    await h.service.refresh();
    assert.equal(h.sent.length, 4, 'above the threshold nothing is sent');
    const state = await h.service.getState();
    assert.equal(state.view.agents[0].accounts[0].windows[0].usedPercent, 50);
  } finally {
    h.done();
  }
});

test('FR-USAGE-006 AC-5: a test send uses the values given, or the stored ones, and reports the result', async () => {
  const h = harness(() => []);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ alerts: { telegram: { botToken: BOT, chatId: '-100' } } });
    const typed = await h.service.testChannel('googleChat', { webhookUrl: WEBHOOK });
    assert.deepEqual(typed, { ok: true, status: 200 });
    assert.equal(h.sent[0].target, WEBHOOK);
    await h.service.testChannel('telegram', {});
    assert.equal(h.sent[1].target, `${BOT}|-100`, 'stored values when nothing is typed');
    await h.service.testChannel('telegram', { chatId: '-200' });
    assert.equal(h.sent[2].target, `${BOT}|-200`, 'a typed field overrides only itself');
    assert.match(h.sent[0].text, /테스트/u);
  } finally {
    h.done();
  }
});

test('FR-USAGE-003: turning Claude collection on and off goes through the installer and is saved', async () => {
  const h = harness(() => []);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ claudeCollection: true });
    await h.service.updateSettings({ claudeCollection: false });
    assert.deepEqual(h.relayCalls, [true, false]);
    assert.equal((await h.service.getState()).settings.claudeCollection, false);
  } finally {
    h.done();
  }
});

test('FR-USAGE-004 AC-4: nicknames and hidden accounts shape the view', async () => {
  const h = harness(() => [codex(10)]);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ nicknames: { k1: '개인' } });
    await h.service.refresh();
    assert.equal((await h.service.getState()).view.agents[0].accounts[0].label, '개인');
    await h.service.updateSettings({ hidden: { k1: true } });
    assert.deepEqual((await h.service.getState()).view.agents, []);
    assert.deepEqual((await h.service.getState()).accounts.map((a) => a.accountKey), ['k1'], 'hidden accounts stay listed in settings');
  } finally {
    h.done();
  }
});

test('FR-USAGE-003 AC-1: a collection that fails in every folder is refused and the failure is shown', async () => {
  const h = harness(() => []);
  try {
    await h.service.initialize();
    (h.service as any).deps.setClaudeCollection = async () => [{ configDir: 'C:/u/.claude', source: 'windows', installed: false, drifted: false, error: 'settings.json does not parse' }];
    await assert.rejects(h.service.updateSettings({ claudeCollection: true }), UsageSettingsError);
    const state = await h.service.getState();
    assert.equal(state.settings.claudeCollection, false);
    assert.equal(state.claudeCollection[0]?.error, 'settings.json does not parse');
  } finally {
    h.done();
  }
});

test('FR-USAGE-003 AC-4: saving with collection on puts the relay back where it was replaced', async () => {
  const h = harness(() => []);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ claudeCollection: true });
    (h.service as any).deps.claudeCollectionStatus = async () => [{ configDir: 'C:/u/.claude', source: 'windows', installed: false, drifted: true }];
    await h.service.updateSettings({ claudeCollection: true });
    assert.deepEqual(h.relayCalls, [true, true]);
  } finally {
    h.done();
  }
});

test('FR-USAGE-004 AC-4: nicknames and hidden flags merge per account; accounts not in the request keep theirs', async () => {
  const h = harness(() => []);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ nicknames: { a: '가', b: '나' }, hidden: { a: true } });
    await h.service.updateSettings({ nicknames: { b: '' }, hidden: { b: true } });
    const stored = JSON.parse(readFileSync(path.join(h.dir, 'usage-limits.json'), 'utf8'));
    assert.deepEqual(stored.nicknames, { a: '가' });
    assert.deepEqual([...stored.hidden].sort(), ['a', 'b']);
    await h.service.updateSettings({ hidden: { a: false } });
    assert.deepEqual(JSON.parse(readFileSync(path.join(h.dir, 'usage-limits.json'), 'utf8')).hidden, ['b']);
  } finally {
    h.done();
  }
});

test('FR-USAGE-006 AC-2: a refresh during a slow save keeps its remembered values', async () => {
  let used = 85;
  const h = harness(() => [codex(used)]);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ alerts: { telegram: { enabled: true, botToken: BOT, chatId: '-1' } } });
    let release!: () => void;
    (h.service as any).deps.setClaudeCollection = () => new Promise((resolve) => { release = () => resolve([{ configDir: 'x', source: 'windows', installed: true, drifted: false }]); });
    const saving = h.service.updateSettings({ claudeCollection: true });
    await h.service.refresh(); // remembers 85 and alerts once
    release();
    await saving;
    await h.service.refresh(); // still 85: must not alert again
    assert.equal(h.sent.length, 1);
    used = 86;
  } finally {
    h.done();
  }
});

test('FR-USAGE-005: a damaged settings file does not stop the server; defaults are used', async () => {
  const h = harness(() => []);
  try {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path.join(h.dir, 'usage-limits.json'), '{ not json');
    await h.service.initialize();
    assert.equal((await h.service.getState()).settings.refreshSeconds, 60);
  } finally {
    h.done();
  }
});

test('FR-USAGE-004 AC-4: an account with no recorded window is not listed in settings either', async () => {
  const h = harness(() => [codex(10), { ...codex(10), accountKey: 'k-empty', windows: {} }]);
  try {
    await h.service.initialize();
    await h.service.refresh();
    assert.deepEqual((await h.service.getState()).accounts.map((a) => a.accountKey), ['k1']);
  } finally {
    h.done();
  }
});

test('FR-USAGE-003 AC-3: with collection on, a server start writes the current relay again (an update would leave the old one)', async () => {
  const h = harness(() => []);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ claudeCollection: true });
    h.service.dispose();
    const again = new UsageLimitsService({ ...(h.service as any).deps });
    await again.initialize();
    assert.deepEqual(h.relayCalls, [true, true]);
    again.dispose();
  } finally {
    h.done();
  }
});

// FR-USAGE-005 AC-5 (#365): the relay writes its file at once; the server follows it within 2 s
// instead of waiting for the refresh interval, and tells the browsers once.
test('FR-USAGE-005 AC-5: a watched file change re-reads within 2 s and announces usage:changed once', async () => {
  let used = 50;
  let reads = 0;
  let announced = 0;
  const watch = { active: false, fire: () => {} };
  let stopped = false;
  const h = harness(() => { reads += 1; return [codex(used)]; }, {
    watchUsage: (onChange) => { watch.active = true; watch.fire = onChange; return () => { stopped = true; }; },
    onUsageChanged: () => { announced += 1; },
  });
  try {
    await h.service.initialize();
    await h.service.refresh();
    assert.ok(watch.active, 'the service watches the usage files');
    const readsBefore = reads;
    const announcedBefore = announced;

    used = 70;
    watch.fire();
    watch.fire();
    watch.fire(); // one burst of writes
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(reads - readsBefore, 1, 'a burst of changes is read once');
    assert.equal(announced - announcedBefore, 1, 'usage:changed is announced once');
    const state = await h.service.getState();
    assert.equal(state.view.agents[0].accounts[0].windows[0].usedPercent, 70);

    watch.fire(); // the file was touched, but the values are the same
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(announced - announcedBefore, 1, 'unchanged values are not announced');

    used = 75;
    await h.service.refresh(); // the interval refresh stays and announces a change it finds
    assert.equal(announced - announcedBefore, 2);
  } finally {
    h.done();
  }
  assert.equal(stopped, true, 'dispose stops watching');
});

test('FR-USAGE-005 AC-5: a change while a refresh is already reading is read again once that refresh ends', async () => {
  let used = 50;
  let reads = 0;
  let hold: Promise<void> | null = null;
  let release = () => {};
  const watch = { fire: () => {} };
  const h = harness(() => { throw new Error('unused'); }, {
    readReadings: async () => {
      reads += 1;
      const value = used; // read before the relay writes again
      if (hold) { const waiting = hold; hold = null; await waiting; }
      return [codex(value)];
    },
    watchUsage: (onChange) => { watch.fire = onChange; return () => {}; },
  });
  try {
    await h.service.initialize();
    hold = new Promise<void>((resolve) => { release = resolve; });
    const inFlight = h.service.refresh(); // reads 50 and waits
    used = 80;
    watch.fire(); // the relay wrote 80 after that read
    await new Promise((resolve) => setTimeout(resolve, 800));
    release();
    await inFlight;
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(reads, 2, 'the change is read after the refresh that missed it');
    const state = await h.service.getState();
    assert.equal(state.view.agents[0].accounts[0].windows[0].usedPercent, 80);
  } finally {
    h.done();
  }
});

test('FR-MCP-032 AC-1: the snapshot names the machine and gives ISO times and seconds counted by the server clock', async () => {
  const reading: UsageReading = {
    agent: 'claude', accountKey: '3f9a1c0d2b7e8a41', email: 'a@b.com', plan: 'max', source: 'wsl', observedAt: NOW - 13_400,
    windows: { fiveHour: { usedPercent: 62, resetsAt: NOW + 8_388_796 }, weekly: { usedPercent: 18, resetsAt: null } },
  };
  const h = harness(() => [reading, codex(30)]);
  try {
    await h.service.initialize();
    const snap = await h.service.agentSnapshot({});
    assert.equal(snap.hostname, 'DESKTOP-1');
    assert.equal(snap.refreshed, true);
    assert.equal(snap.lastRefreshAt, new Date(NOW).toISOString());
    const claude = snap.accounts.find((account) => account.agent === 'claude')!;
    assert.deepEqual({ ...claude, windows: undefined }, {
      agent: 'claude', accountKey: '3f9a1c0d2b7e8a41', label: 'Max · a@b.com', email: 'a@b.com', plan: 'max', source: 'wsl',
      observedAt: new Date(NOW - 13_400).toISOString(), ageSeconds: 13, stale: false, loggedOut: false, windows: undefined,
    });
    assert.deepEqual(claude.windows, [
      { kind: 'fiveHour', usedPercent: 62, remainingPercent: 38, level: 'low', resetsAt: new Date(NOW + 8_388_796).toISOString(), resetsInSeconds: 8389, reset: false },
      { kind: 'weekly', usedPercent: 18, remainingPercent: 82, level: 'plenty', resetsAt: null, resetsInSeconds: null, reset: false },
    ]);
    const codexAccount = snap.accounts.find((account) => account.agent === 'codex')!;
    assert.equal(codexAccount.email, null);
    assert.equal(codexAccount.label, 'Pro');
  } finally {
    h.done();
  }
});

test('FR-MCP-032 AC-1: a passed reset reads 0 % with 0 seconds left; an old record is stale', async () => {
  const old: UsageReading = { ...codex(70), observedAt: NOW - 2 * 3_600_000, windows: { fiveHour: { usedPercent: 70, resetsAt: NOW - 60_000 } } };
  const h = harness(() => [old]);
  try {
    await h.service.initialize();
    const [account] = (await h.service.agentSnapshot({})).accounts;
    assert.equal(account!.stale, true);
    assert.equal(account!.ageSeconds, 7200);
    assert.deepEqual(account!.windows[0], { kind: 'fiveHour', usedPercent: 0, remainingPercent: 100, level: 'plenty', resetsAt: new Date(NOW - 60_000).toISOString(), resetsInSeconds: 0, reset: true });
  } finally {
    h.done();
  }
});

test('FR-MCP-032 AC-2 AC-3: a call reads again unless the last read is under 3 s old; refresh false never reads', async () => {
  let now = NOW;
  let reads = 0;
  const h = harness(() => { reads += 1; return [codex(30)]; }, { now: () => now });
  try {
    await h.service.initialize();
    assert.equal((await h.service.agentSnapshot({ refresh: false })).refreshed, false);
    assert.equal(reads, 0, 'refresh false does not read');
    assert.equal((await h.service.agentSnapshot({ refresh: false })).lastRefreshAt, null);
    assert.equal((await h.service.agentSnapshot({})).refreshed, true);
    assert.equal(reads, 1);
    now += 2_999;
    const reused = await h.service.agentSnapshot({ refresh: true });
    assert.equal(reused.refreshed, false);
    assert.equal(reads, 1, 'under 3 s the last values answer');
    assert.equal(reused.accounts.length, 1);
    now += 1;
    assert.equal((await h.service.agentSnapshot({})).refreshed, true);
    assert.equal(reads, 2, 'at 3 s it reads again');
  } finally {
    h.done();
  }
});

test('FR-MCP-032 AC-2: a call during a refresh waits for that refresh and reads once', async () => {
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = harness(() => [codex(30)], { readReadings: async () => { reads += 1; await gate; return [codex(30)]; } });
  try {
    await h.service.initialize();
    const running = h.service.refresh();
    const asked = h.service.agentSnapshot({});
    release();
    await running;
    const snap = await asked;
    assert.equal(reads, 1);
    assert.equal(snap.refreshed, true);
    assert.equal(snap.accounts.length, 1);
  } finally {
    h.done();
  }
});

test('FR-MCP-032 AC-4 AC-5: agent filter, hidden accounts left out, logged-out only on request, showInSidebar off does not matter', async () => {
  const out: UsageReading = { agent: 'claude', accountKey: 'old', email: 'old@b.com', plan: 'pro', source: 'windows', observedAt: NOW - 1000, loggedOut: true, windows: { weekly: { usedPercent: 10, resetsAt: NOW + 86_400_000 } } };
  const live: UsageReading = { agent: 'claude', accountKey: 'now', email: 'now@b.com', plan: 'max', source: 'windows', observedAt: NOW - 1000, windows: { weekly: { usedPercent: 20, resetsAt: NOW + 86_400_000 } } };
  const h = harness(() => [out, live, codex(30), { ...codex(40), accountKey: 'k2', windows: { weekly: { usedPercent: 40, resetsAt: NOW + 3 * 86_400_000 } } }]);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ showInSidebar: false, hidden: { k2: true } });
    const keys = (snap: Awaited<ReturnType<typeof h.service.agentSnapshot>>) => snap.accounts.map((account) => `${account.agent}:${account.accountKey}`);
    assert.deepEqual(keys(await h.service.agentSnapshot({})), ['claude:now', 'codex:k1']);
    assert.deepEqual(keys(await h.service.agentSnapshot({ refresh: false, agent: 'claude' })), ['claude:now']);
    assert.deepEqual(keys(await h.service.agentSnapshot({ refresh: false, agent: 'codex' })), ['codex:k1']);
    const withOut = await h.service.agentSnapshot({ refresh: false, includeLoggedOut: true });
    assert.deepEqual(keys(withOut), ['claude:now', 'claude:old', 'codex:k1']);
    assert.equal(withOut.accounts.find((account) => account.accountKey === 'old')!.loggedOut, true);
  } finally {
    h.done();
  }
});

test('FR-MCP-032 AC-6: a nickname is the label; the snapshot holds no folder, channel setting or secret', async () => {
  const h = harness(() => [{ ...codex(30), email: 'c@d.com' }]);
  try {
    await h.service.initialize();
    await h.service.updateSettings({
      claudeCollection: true,
      nicknames: { k1: '업무용 Pro' },
      alerts: { googleChat: { enabled: true, webhookUrl: WEBHOOK }, telegram: { enabled: true, botToken: BOT, chatId: '-100' } },
    });
    const snap = await h.service.agentSnapshot({});
    assert.equal(snap.accounts[0]!.label, '업무용 Pro');
    assert.equal(snap.accounts[0]!.email, 'c@d.com');
    const text = JSON.stringify(snap);
    for (const forbidden of ['C:/u/.claude', 'configDir', 'TOKENQk3d', 'Qk3d', 'BOT-SECRET', 'wxyz', 'chatId', 'webhook', 'settings']) {
      assert.equal(text.includes(forbidden), false, forbidden);
    }
  } finally {
    h.done();
  }
});

test('FR-MCP-032 AC-8: a read that throws rejects the snapshot so the tool can say USAGE_REFRESH_FAILED', async () => {
  const h = harness(() => [], { readReadings: async () => { throw new Error('boom'); } });
  try {
    await h.service.initialize();
    await assert.rejects(h.service.agentSnapshot({}), /boom/);
  } finally {
    h.done();
  }
});

test('FR-MCP-032 AC-9: a read for MCP goes through refresh, so the alert rule holds (a repeat value is not sent again)', async () => {
  let now = NOW;
  let used = 85;
  const h = harness(() => [codex(used)], { now: () => now });
  try {
    await h.service.initialize();
    await h.service.updateSettings({ alerts: { telegram: { enabled: true, botToken: BOT, chatId: '-100' } } });
    await h.service.agentSnapshot({});
    assert.equal(h.sent.length, 1);
    now += 5_000;
    await h.service.agentSnapshot({});
    assert.equal(h.sent.length, 1, 'same used percent, no second alert');
    used = 90;
    now += 5_000;
    await h.service.agentSnapshot({});
    assert.equal(h.sent.length, 2);
  } finally {
    h.done();
  }
});

/** A compact hook installer that records its calls and answers for one folder. */
function hookInstaller(error?: string) {
  const calls: boolean[] = [];
  const setClaudeCompactHook = async (on: boolean) => {
    calls.push(on);
    return [{ configDir: 'C:/u/.claude', source: 'windows' as const, installed: on && !error, ...(error ? { error } : {}) }];
  };
  return { calls, setClaudeCompactHook };
}

test('FR-SBOARD-013 AC-1: the compact hook is off by default and nothing is installed while it is off', async () => {
  const hook = hookInstaller();
  const h = harness(() => [], hook);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ showInSidebar: false, claudeCompactHook: false });
    const state = await h.service.getState();
    assert.equal(state.settings.claudeCompactHook, false);
    assert.equal(state.claudeCompactHook.length, 0);
    assert.equal(hook.calls.length, 0);
  } finally {
    h.done();
  }
});

test('FR-SBOARD-013 AC-2: turning the hook on installs it once, is saved, and a restart installs it again', async () => {
  const hook = hookInstaller();
  const h = harness(() => [], hook);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ claudeCompactHook: true });
    await h.service.updateSettings({ claudeCompactHook: true, refreshSeconds: 30 });
    assert.equal(hook.calls.join(), 'true');
    const state = await h.service.getState();
    assert.equal(state.settings.claudeCompactHook, true);
    assert.equal(state.claudeCompactHook[0]?.installed, true);
    assert.equal(h.relayCalls.length, 0, 'the usage relay is not touched');

    const again = hookInstaller();
    const restarted = harness(() => [], { ...again, dataPath: path.join(h.dir, 'usage-limits.json') });
    try {
      await restarted.service.initialize();
      assert.equal(again.calls.join(), 'true');
    } finally {
      restarted.done();
    }
  } finally {
    h.done();
  }
});

test('FR-SBOARD-013 AC-3: turning the hook off removes it and a restart leaves it out', async () => {
  const hook = hookInstaller();
  const h = harness(() => [], hook);
  try {
    await h.service.initialize();
    await h.service.updateSettings({ claudeCompactHook: true });
    await h.service.updateSettings({ claudeCompactHook: false });
    await h.service.initialize();
    assert.equal(hook.calls.join(), 'true,false');
    assert.equal((await h.service.getState()).settings.claudeCompactHook, false);
  } finally {
    h.done();
  }
});

test('FR-SBOARD-013 AC-5: a hook that fails in every folder is refused with the reason per folder; the rest of the form is saved', async () => {
  const h = harness(() => [], hookInstaller('settings.json does not parse'));
  try {
    await h.service.initialize();
    await assert.rejects(h.service.updateSettings({ claudeCollection: true, refreshSeconds: 30, claudeCompactHook: true }), UsageSettingsError);
    const state = await h.service.getState();
    assert.equal(state.settings.claudeCompactHook, false);
    assert.equal(state.claudeCompactHook[0]?.error, 'settings.json does not parse');
    // The relay was installed by this save, so its setting must not say off.
    assert.equal(state.settings.claudeCollection, true);
    assert.equal(state.settings.refreshSeconds, 30);
  } finally {
    h.done();
  }
});

test('FR-SBOARD-013 AC-5: without an installer the hook cannot be turned on', async () => {
  const h = harness(() => []);
  try {
    await h.service.initialize();
    await assert.rejects(h.service.updateSettings({ claudeCompactHook: true }), UsageSettingsError);
    assert.equal((await h.service.getState()).settings.claudeCompactHook, false);
  } finally {
    h.done();
  }
});

test('FR-SBOARD-013 AC-7: saving off again after a failed removal tries it again, also after a restart, until it worked', async () => {
  const calls: boolean[] = [];
  let error: string | undefined;
  const setClaudeCompactHook = async (on: boolean) => {
    calls.push(on);
    return [{ configDir: 'C:/u/.claude', source: 'windows' as const, installed: on, ...(error ? { error } : {}) }];
  };
  const h = harness(() => [], { setClaudeCompactHook });
  try {
    await h.service.initialize();
    await h.service.updateSettings({ claudeCompactHook: true });
    error = 'EPERM';
    await h.service.updateSettings({ claudeCompactHook: false });
    await h.service.updateSettings({ claudeCompactHook: false });
    assert.equal(calls.join(), 'true,false,false');

    const restarted = harness(() => [], { setClaudeCompactHook, dataPath: path.join(h.dir, 'usage-limits.json') });
    try {
      await restarted.service.initialize();
      error = undefined;
      await restarted.service.updateSettings({ claudeCompactHook: false });
      assert.equal(calls.length, 4);
      assert.equal((await restarted.service.getState()).claudeCompactHook[0]?.error, undefined);
      await restarted.service.updateSettings({ claudeCompactHook: false });
      assert.equal(calls.length, 4, 'it is removed now');
    } finally {
      restarted.done();
    }
  } finally {
    h.done();
  }
});
