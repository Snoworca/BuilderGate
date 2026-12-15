import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  CLAUDE_RELAY_FILE,
  CLAUDE_USAGE_FILE,
  claudeRelaySource,
  installClaudeRelay,
  readClaudeUsage,
  relayStatus,
  uninstallClaudeRelay,
} from './claudeUsageRelay.js';

const NOW = Date.parse('2026-10-31T09:00:00.000Z');

function configDir(withAccount = true) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-claude-relay-'));
  if (withAccount) {
    writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'acc-uuid-1', organizationUuid: 'org-uuid-1', emailAddress: 'beom@hancomins.com', planDisplayName: 'Max', organizationType: 'claude_max' },
      unrelated: { keep: true },
    }));
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const statusInput = JSON.stringify({
  session_id: 's1',
  transcript_path: '/secret/path/transcript.jsonl',
  rate_limits: {
    five_hour: { used_percentage: 38, resets_at: '2026-10-31T11:10:00.000Z' },
    seven_day: { used_percentage: 71, resets_at: 1793776651 },
  },
});

/** An "original statusline" that prints what it read, so pass-through can be checked. */
const echoCommand = `"${process.execPath}" -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{process.stdout.write('HUD:'+JSON.parse(s).session_id);process.exit(3)})"`;

function runRelay(dir: string, input: string, extraEnv: Record<string, string> = {}) {
  writeFileSync(path.join(dir, CLAUDE_RELAY_FILE), claudeRelaySource());
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CONFIG_DIR: dir };
  // The tests themselves may run inside Claude Code, which sets CLAUDE_PID for its children.
  delete env.CLAUDE_PID;
  delete env.BUILDERGATE_RELAY_TEST_PROCESS_START;
  return spawnSync(process.execPath, [path.join(dir, CLAUDE_RELAY_FILE)], {
    input,
    encoding: 'utf8',
    env: { ...env, ...extraEnv },
    timeout: 20_000,
  });
}

test('FR-USAGE-002 AC-1/AC-2/AC-3: the relay records rate limits and the hashed account, nothing else', () => {
  const c = configDir();
  try {
    writeFileSync(path.join(c.dir, 'buildergate-statusline.json'), JSON.stringify({ original: { type: 'command', command: echoCommand } }));
    const run = runRelay(c.dir, statusInput);
    const usage = JSON.parse(readFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), 'utf8'));
    const [key, entry] = Object.entries(usage.accounts)[0] as [string, any];
    assert.match(key, /^[0-9a-f]{16}$/u);
    assert.equal(entry.email, 'beom@hancomins.com', 'the whole address (user decision 2026-10-31)');
    assert.equal(entry.plan, 'Max');
    assert.equal(entry.five_hour.used_percentage, 38);
    assert.equal(entry.seven_day.used_percentage, 71);
    const raw = readFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), 'utf8');
    for (const secret of ['acc-uuid-1', 'org-uuid-1', 'transcript', '/secret/path']) {
      assert.equal(raw.includes(secret), false, `${secret} is not recorded`);
    }
    assert.equal(run.status, 3, 'the original exit code passes through');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-4: the original statusline gets the same input and its output is printed unchanged', () => {
  const c = configDir();
  try {
    writeFileSync(path.join(c.dir, 'buildergate-statusline.json'), JSON.stringify({ original: { type: 'command', command: echoCommand } }));
    assert.equal(runRelay(c.dir, statusInput).stdout, 'HUD:s1');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-4: a recording failure still runs the original; no original prints nothing', () => {
  const c = configDir();
  try {
    writeFileSync(path.join(c.dir, 'buildergate-statusline.json'), JSON.stringify({ original: { type: 'command', command: echoCommand } }));
    mkdirSync(path.join(c.dir, CLAUDE_USAGE_FILE)); // a directory where the file goes: the write fails
    assert.equal(runRelay(c.dir, statusInput).stdout, 'HUD:s1');
    // Seen on Windows with several Claude sessions at once: a failed rename left its temp file behind.
    assert.deepEqual(readdirSync(c.dir).filter((name) => name.endsWith('.tmp')), [], 'no temp file is left');
    rmSync(path.join(c.dir, CLAUDE_USAGE_FILE), { recursive: true });
    writeFileSync(path.join(c.dir, 'buildergate-statusline.json'), JSON.stringify({ original: null }));
    const quiet = runRelay(c.dir, statusInput);
    assert.equal(quiet.stdout, '');
    assert.equal(quiet.status, 0);
    assert.ok(existsSync(path.join(c.dir, CLAUDE_USAGE_FILE)), 'recording still happens without an original');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002: input without rate limits (API key mode) records nothing and still passes through', () => {
  const c = configDir();
  try {
    writeFileSync(path.join(c.dir, 'buildergate-statusline.json'), JSON.stringify({ original: { type: 'command', command: echoCommand } }));
    const run = runRelay(c.dir, JSON.stringify({ session_id: 's2' }));
    assert.equal(run.stdout, 'HUD:s2');
    assert.equal(existsSync(path.join(c.dir, CLAUDE_USAGE_FILE)), false);
  } finally {
    c.done();
  }
});

test('FR-USAGE-001/004: the server reads relay records as Claude readings', async () => {
  const c = configDir();
  try {
    writeFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), JSON.stringify({
      version: 1,
      accounts: {
        abcdef0123456789: {
          email: 'b***@hancomins.com', plan: 'Max', observedAt: '2026-10-31T08:59:00.000Z',
          five_hour: { used_percentage: 38, resets_at: '2026-10-31T11:10:00.000Z' },
          seven_day: { used_percentage: 71, resets_at: 1793776651 },
        },
      },
    }));
    const readings = await readClaudeUsage([{ configDir: c.dir, source: 'wsl' }]);
    assert.equal(readings.length, 1);
    assert.deepEqual(readings[0].windows, {
      fiveHour: { usedPercent: 38, resetsAt: Date.parse('2026-10-31T11:10:00.000Z') },
      weekly: { usedPercent: 71, resetsAt: 1793776651000 },
    });
    assert.equal(readings[0].source, 'wsl');
    assert.equal(readings[0].accountKey, 'abcdef0123456789');
    assert.deepEqual(await readClaudeUsage([{ configDir: path.join(c.dir, 'missing'), source: 'windows' }]), []);
  } finally {
    c.done();
  }
});

test('FR-USAGE-003 AC-1/AC-3: turning on wraps statusLine once, keeps other keys and stores the original', async () => {
  const c = configDir(false);
  try {
    const settings = { theme: 'dark', statusLine: { type: 'command', command: 'node C:/hud/index.js', padding: 0 } };
    writeFileSync(path.join(c.dir, 'settings.json'), JSON.stringify(settings, null, 2));
    await installClaudeRelay({ configDir: c.dir, commandPath: 'C:/cfg', nodeCommand: 'node' });
    await installClaudeRelay({ configDir: c.dir, commandPath: 'C:/cfg', nodeCommand: 'node' });
    const after = JSON.parse(readFileSync(path.join(c.dir, 'settings.json'), 'utf8'));
    assert.equal(after.theme, 'dark');
    assert.equal(after.statusLine.command, `node "C:/cfg/${CLAUDE_RELAY_FILE}"`);
    assert.equal(after.statusLine.padding, 0);
    const stored = JSON.parse(readFileSync(path.join(c.dir, 'buildergate-statusline.json'), 'utf8'));
    assert.deepEqual(stored.original, settings.statusLine, 'the original is kept, not the relay itself');
    assert.ok(existsSync(path.join(c.dir, CLAUDE_RELAY_FILE)));
    assert.equal((await relayStatus(c.dir)).installed, true);
  } finally {
    c.done();
  }
});

test('FR-USAGE-003 AC-2: turning off restores the original exactly, or removes statusLine if there was none', async () => {
  const c = configDir(false);
  try {
    const settings = { statusLine: { type: 'command', command: 'node C:/hud/index.js' }, other: 1 };
    writeFileSync(path.join(c.dir, 'settings.json'), JSON.stringify(settings));
    await installClaudeRelay({ configDir: c.dir, commandPath: 'C:/cfg', nodeCommand: 'node' });
    await uninstallClaudeRelay(c.dir);
    assert.deepEqual(JSON.parse(readFileSync(path.join(c.dir, 'settings.json'), 'utf8')), settings);
    assert.equal(existsSync(path.join(c.dir, CLAUDE_RELAY_FILE)), false);

    writeFileSync(path.join(c.dir, 'settings.json'), JSON.stringify({ other: 1 }));
    await installClaudeRelay({ configDir: c.dir, commandPath: 'C:/cfg', nodeCommand: 'node' });
    await uninstallClaudeRelay(c.dir);
    assert.deepEqual(JSON.parse(readFileSync(path.join(c.dir, 'settings.json'), 'utf8')), { other: 1 });
  } finally {
    c.done();
  }
});

test('FR-USAGE-003 AC-4: a statusLine changed by the user after turning on is reported as drifted', async () => {
  const c = configDir(false);
  try {
    writeFileSync(path.join(c.dir, 'settings.json'), JSON.stringify({}));
    await installClaudeRelay({ configDir: c.dir, commandPath: 'C:/cfg', nodeCommand: 'node' });
    writeFileSync(path.join(c.dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'other-hud' } }));
    assert.deepEqual(await relayStatus(c.dir), { installed: false, drifted: true });
  } finally {
    c.done();
  }
});

const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
test('FR-USAGE-002 AC-4: on Windows the original statusline runs in Git Bash, as Claude Code runs it', { skip: process.platform !== 'win32' || !existsSync(gitBash) }, () => {
  const c = configDir();
  try {
    writeFileSync(path.join(c.dir, 'buildergate-statusline.json'), JSON.stringify({ original: { type: 'command', command: 'echo "HUD:$((1+1))"' } }));
    const run = runRelay(c.dir, statusInput);
    assert.equal(run.stdout.trim(), 'HUD:2', 'bash arithmetic, which cmd.exe would print literally');
  } finally {
    c.done();
  }
});

test('FR-USAGE-003 AC-2: turning off also removes the relay records, so no stale Claude bar is left', async () => {
  const c = configDir(false);
  try {
    writeFileSync(path.join(c.dir, 'settings.json'), JSON.stringify({}));
    await installClaudeRelay({ configDir: c.dir, commandPath: 'C:/cfg', nodeCommand: 'node' });
    writeFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), JSON.stringify({ version: 1, accounts: {} }));
    await uninstallClaudeRelay(c.dir);
    assert.equal(existsSync(path.join(c.dir, CLAUDE_USAGE_FILE)), false);
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-4: without git on PATH the relay still finds Git Bash at its default place', { skip: process.platform !== 'win32' || !existsSync(gitBash) }, () => {
  const c = configDir();
  try {
    writeFileSync(path.join(c.dir, CLAUDE_RELAY_FILE), claudeRelaySource());
    writeFileSync(path.join(c.dir, 'buildergate-statusline.json'), JSON.stringify({ original: { type: 'command', command: 'echo "HUD:$((2+2))"' } }));
    const env: Record<string, string> = { CLAUDE_CONFIG_DIR: c.dir, PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' };
    const run = spawnSync(process.execPath, [path.join(c.dir, CLAUDE_RELAY_FILE)], { input: statusInput, encoding: 'utf8', env, timeout: 20_000 });
    assert.equal(run.stdout.trim(), 'HUD:4');
  } finally {
    c.done();
  }
});

// FR-USAGE-002 AC-5 (#217): the account logged in now is read from the folder's .claude.json.
const keyOf = (accountUuid: string, organizationUuid: string) =>
  createHash('sha256').update(`claude\u0000${accountUuid}\u0000${organizationUuid}`).digest('hex').slice(0, 16);

function usageRecord(keys: string[]) {
  const window = { used_percentage: 10, resets_at: 1793776651 };
  return JSON.stringify({
    version: 1,
    accounts: Object.fromEntries(keys.map((key) => [key, { email: `${key}@x`, plan: 'Max', observedAt: '2026-10-31T08:59:00.000Z', five_hour: null, seven_day: window }])),
  });
}

test('FR-USAGE-002 AC-5: records of an account other than the one logged in are marked logged out', async () => {
  const c = configDir();
  try {
    const current = keyOf('acc-uuid-1', 'org-uuid-1');
    writeFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), usageRecord([current, '0123456789abcdef']));
    const readings = await readClaudeUsage([{ configDir: c.dir, source: 'windows' }]);
    assert.equal(readings.find((r) => r.accountKey === current)?.loggedOut, false);
    assert.equal(readings.find((r) => r.accountKey === '0123456789abcdef')?.loggedOut, true);
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-5: a default .claude folder reads the login from .claude.json beside it', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'bg-claude-home-'));
  try {
    const dir = path.join(home, '.claude');
    mkdirSync(dir);
    writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'new-acc', organizationUuid: 'new-org' } }));
    const current = keyOf('new-acc', 'new-org');
    writeFileSync(path.join(dir, CLAUDE_USAGE_FILE), usageRecord(['fedcba9876543210', current]));
    const readings = await readClaudeUsage([{ configDir: dir, source: 'windows' }]);
    assert.deepEqual(readings.map((r) => [r.accountKey, r.loggedOut]).sort(), [[current, false], ['fedcba9876543210', true]].sort());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('FR-USAGE-002 AC-5: when the login cannot be read nothing is marked logged out', async () => {
  const c = configDir(false);
  try {
    writeFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), usageRecord(['0123456789abcdef', 'fedcba9876543210']));
    const readings = await readClaudeUsage([{ configDir: c.dir, source: 'windows' }]);
    assert.deepEqual(readings.map((r) => r.loggedOut), [false, false]);
  } finally {
    c.done();
  }
});

// FR-USAGE-002 AC-6 (#298): an idle Claude session re-rendering its statusline must not roll the
// recorded usage back to the value of its own last API call.
test('FR-USAGE-002 AC-6: windows merge by reset time; within one window the newest report wins', () => {
  const c = configDir();
  try {
    const future = Math.floor(Date.now() / 1000) + 3 * 3600;
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    const write = (rate: object) => runRelay(c.dir, JSON.stringify({ session_id: 's', rate_limits: rate }));
    const read = () => Object.values(JSON.parse(readFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), 'utf8')).accounts)[0] as any;

    write({ five_hour: { used_percentage: 30, resets_at: future }, seven_day: { used_percentage: 44, resets_at: week } });
    // the session's next call reports the same weekly window (reset within 5 minutes) and no five-hour window
    write({ seven_day: { used_percentage: 40, resets_at: week + 20 } });
    let entry = read();
    assert.equal(entry.seven_day.used_percentage, 40, 'the newest report of the same window wins (#392)');
    assert.equal(entry.five_hour?.used_percentage, 30, 'a missing window keeps the unexpired value');

    // the active session moves on within the same windows
    write({ five_hour: { used_percentage: 35, resets_at: new Date(future * 1000).toISOString() }, seven_day: { used_percentage: 46, resets_at: week } });
    entry = read();
    assert.equal(entry.five_hour.used_percentage, 35);
    assert.equal(entry.seven_day.used_percentage, 46);

    // a new five-hour window (later reset) replaces even a larger old value
    write({ five_hour: { used_percentage: 2, resets_at: future + 5 * 3600 }, seven_day: { used_percentage: 46, resets_at: week } });
    entry = read();
    assert.equal(entry.five_hour.used_percentage, 2);
    // and a session still holding the previous five-hour window does not bring it back
    write({ five_hour: { used_percentage: 35, resets_at: future }, seven_day: { used_percentage: 46, resets_at: week } });
    assert.equal(read().five_hour.used_percentage, 2);
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-6: a missing window whose reset has passed is dropped', () => {
  const c = configDir();
  try {
    const past = Math.floor(Date.now() / 1000) - 60;
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    runRelay(c.dir, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 90, resets_at: past }, seven_day: { used_percentage: 44, resets_at: week } } }));
    runRelay(c.dir, JSON.stringify({ rate_limits: { seven_day: { used_percentage: 45, resets_at: week } } }));
    const entry = Object.values(JSON.parse(readFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), 'utf8')).accounts)[0] as any;
    assert.equal(entry.five_hour, null);
    assert.equal(entry.seven_day.used_percentage, 45);
  } finally {
    c.done();
  }
});

// FR-USAGE-002 AC-7 (#298): a session still holding the previous account's limits must not label
// them with the account logged in now.
test('FR-USAGE-002 AC-7: after an account switch, an idle session re-rendering old limits records nothing', () => {
  const c = configDir();
  try {
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    const render = (session: string, used: number) =>
      runRelay(c.dir, JSON.stringify({ session_id: session, rate_limits: { seven_day: { used_percentage: used, resets_at: week } } }));
    const accounts = () => JSON.parse(readFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), 'utf8')).accounts as Record<string, any>;

    render('s1', 30);
    render('s1', 31); // s1 makes a call: account A moves on
    const [keyA] = Object.keys(accounts());
    assert.equal(accounts()[keyA].seven_day.used_percentage, 31);

    // log in to account B
    writeFileSync(path.join(c.dir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'acc-uuid-2', organizationUuid: 'org-uuid-2', emailAddress: 'other@example.com', planDisplayName: 'Pro' },
    }));
    render('s1', 31); // s1 only re-renders with A's last numbers
    assert.deepEqual(Object.keys(accounts()), [keyA], 'A\'s numbers were recorded under B');

    render('s2', 5); // a new session under B: first sighting, B has no record yet
    const keyB = Object.keys(accounts()).find((key) => key !== keyA)!;
    assert.equal(accounts()[keyB].seven_day.used_percentage, 5);
    assert.equal(accounts()[keyB].email, 'other@example.com');

    render('s1', 31); // s1 again unchanged: still nothing
    assert.equal(accounts()[keyB].seven_day.used_percentage, 5);
    render('s1', 6); // s1 makes a call now, under B
    assert.equal(accounts()[keyB].seven_day.used_percentage, 6);
    assert.equal(accounts()[keyA].seven_day.used_percentage, 31, 'A keeps its own value');
  } finally {
    c.done();
  }
});

// FR-USAGE-002 AC-7 (#365): a session's first report must not be dropped just because the account
// already has a record, while a first-seen session that started before the login stays unrecorded.
function transcript(dir: string, name: string) {
  const file = path.join(dir, `${name}.jsonl`);
  writeFileSync(file, '{}\n');
  return file;
}

test('FR-USAGE-002 AC-7: a session that started after the current account logged in has its first report recorded', () => {
  const c = configDir();
  try {
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    const render = (session: string, file: string, used: number) =>
      runRelay(c.dir, JSON.stringify({ session_id: session, transcript_path: file, rate_limits: { seven_day: { used_percentage: used, resets_at: week } } }));
    const recorded = () => (Object.values(JSON.parse(readFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), 'utf8')).accounts)[0] as any).seven_day.used_percentage;

    render('s1', transcript(c.dir, 's1'), 50);
    assert.equal(recorded(), 50);
    render('s2', transcript(c.dir, 's2'), 55); // a new session's first API response
    assert.equal(recorded(), 55, 'the first report of a new session is recorded');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-7: after an account switch, a first-seen session that started before the login is not recorded under the new account', () => {
  const c = configDir();
  try {
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    const old = transcript(c.dir, 'old'); // a session running under account A, never seen by the relay
    const render = (session: string, file: string, used: number) =>
      runRelay(c.dir, JSON.stringify({ session_id: session, transcript_path: file, rate_limits: { seven_day: { used_percentage: used, resets_at: week } } }));
    const accounts = () => JSON.parse(readFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), 'utf8')).accounts as Record<string, any>;

    render('s1', transcript(c.dir, 's1'), 30);
    const [keyA] = Object.keys(accounts());
    writeFileSync(path.join(c.dir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'acc-uuid-2', organizationUuid: 'org-uuid-2', emailAddress: 'other@example.com', planDisplayName: 'Pro' },
    }));
    render('s2', transcript(c.dir, 's2'), 5); // B's first record
    const keyB = Object.keys(accounts()).find((key) => key !== keyA)!;
    assert.equal(accounts()[keyB].seven_day.used_percentage, 5);

    render('old', old, 40); // A's numbers, first seen after the switch
    assert.equal(accounts()[keyB].seven_day.used_percentage, 5, 'A\'s numbers were recorded under B');
    render('nofile', path.join(c.dir, 'missing.jsonl'), 41); // no transcript: its start cannot be told
    assert.equal(accounts()[keyB].seven_day.used_percentage, 5);
    // FR-USAGE-002 AC-8: 'old' started under A, the only login seen before B, so it is A's session
    assert.equal(accounts()[keyA].seven_day.used_percentage, 40, 'A gets its own session\'s numbers');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-7: a failed write of the session memory leaves no temp file behind', () => {
  const c = configDir();
  try {
    mkdirSync(path.join(c.dir, 'buildergate-usage-sessions.json')); // a directory where the file goes
    const run = runRelay(c.dir, statusInput);
    assert.equal(run.status, 0);
    assert.ok(existsSync(path.join(c.dir, CLAUDE_USAGE_FILE)), 'the usage is still recorded');
    assert.deepEqual(readdirSync(c.dir).filter((name) => name.endsWith('.tmp')), [], 'no temp file is left');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-7: turning on removes temp files earlier relays left behind, not one being written now', async () => {
  const c = configDir(false);
  try {
    writeFileSync(path.join(c.dir, 'settings.json'), JSON.stringify({}));
    const stale = ['buildergate-usage-sessions.json.111.tmp', 'buildergate-usage.json.222.tmp'];
    for (const name of stale) {
      writeFileSync(path.join(c.dir, name), '{}');
      utimesSync(path.join(c.dir, name), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    }
    writeFileSync(path.join(c.dir, 'buildergate-usage-sessions.json.333.tmp'), '{}'); // a relay writing right now
    writeFileSync(path.join(c.dir, 'other.json.444.tmp'), '{}'); // not ours
    utimesSync(path.join(c.dir, 'other.json.444.tmp'), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    await installClaudeRelay({ configDir: c.dir, commandPath: 'C:/cfg', nodeCommand: 'node' });
    assert.deepEqual(readdirSync(c.dir).filter((name) => name.endsWith('.tmp')).sort(), ['buildergate-usage-sessions.json.333.tmp', 'other.json.444.tmp']);
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-7: a session that rendered before its first call has that call recorded, with or without a transcript', () => {
  const c = configDir();
  try {
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    const recorded = () => (Object.values(JSON.parse(readFileSync(path.join(c.dir, CLAUDE_USAGE_FILE), 'utf8')).accounts)[0] as any).seven_day.used_percentage;
    runRelay(c.dir, JSON.stringify({ session_id: 's1', rate_limits: { seven_day: { used_percentage: 50, resets_at: week } } }));
    runRelay(c.dir, JSON.stringify({ session_id: 's2' })); // a new session's statusline before its first call
    runRelay(c.dir, JSON.stringify({ session_id: 's2', rate_limits: { seven_day: { used_percentage: 55, resets_at: week } } }));
    assert.equal(recorded(), 55);
  } finally {
    c.done();
  }
});



// FR-USAGE-002 AC-6 / AC-8 (#392): the bar stayed at 100% while every session of the account
// reported 26% in the same weekly window, and a login switch did not change it.
const LOGIN_B = { oauthAccount: { accountUuid: 'acc-uuid-2', organizationUuid: 'org-uuid-2', emailAddress: 'other@example.com', planDisplayName: 'Pro' } };

function weeklyRender(dir: string) {
  return (session: string, file: string | null, used: number, resetsAt: number) =>
    runRelay(dir, JSON.stringify({ session_id: session, ...(file ? { transcript_path: file } : {}), rate_limits: { seven_day: { used_percentage: used, resets_at: resetsAt } } }));
}

function usageAccounts(dir: string) {
  return JSON.parse(readFileSync(path.join(dir, CLAUDE_USAGE_FILE), 'utf8')).accounts as Record<string, any>;
}

test('FR-USAGE-002 AC-6: a wrong high value in a window is replaced by the next report of that window', () => {
  const c = configDir();
  try {
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    const render = weeklyRender(c.dir);
    render('s1', transcript(c.dir, 's1'), 100, week);
    render('s2', transcript(c.dir, 's2'), 26, week);
    const [entry] = Object.values(usageAccounts(c.dir));
    assert.equal(entry.seven_day.used_percentage, 26, 'the newest report of the window is shown');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-8: a session that started under the previous account keeps recording under it after a login switch', () => {
  const c = configDir();
  try {
    const weekA = Math.floor(Date.now() / 1000) + 2 * 86400;
    const weekB = Math.floor(Date.now() / 1000) + 5 * 86400;
    const render = weeklyRender(c.dir);
    const s1 = transcript(c.dir, 's1');
    render('s1', s1, 30, weekA);
    const [keyA] = Object.keys(usageAccounts(c.dir));
    writeFileSync(path.join(c.dir, '.claude.json'), JSON.stringify(LOGIN_B));
    render('s2', transcript(c.dir, 's2'), 5, weekB); // B's first session
    const keyB = Object.keys(usageAccounts(c.dir)).find((key) => key !== keyA)!;
    render('s1', s1, 31, weekA); // s1 makes a call: it still runs as A
    render('s1', s1, 32, weekA);
    let accounts = usageAccounts(c.dir);
    assert.equal(accounts[keyA].seven_day.used_percentage, 32, 'A gets its own session\'s calls');
    assert.equal(accounts[keyB].seven_day.used_percentage, 5, 'B is not touched by A\'s session');
    assert.equal(accounts[keyB].seven_day.resets_at, weekB);
    assert.equal(accounts[keyA].email, 'beom@hancomins.com', 'A keeps its own address');
    assert.equal(accounts[keyB].email, 'other@example.com');
    render('s2', transcript(c.dir, 's2b'), 6, weekB); // B moves on
    accounts = usageAccounts(c.dir);
    assert.equal(accounts[keyB].seven_day.used_percentage, 6);
    assert.equal(accounts[keyA].seven_day.used_percentage, 32);
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-8: switching back starts a new period, and an unreadable login starts none', () => {
  const c = configDir();
  try {
    const weekA = Math.floor(Date.now() / 1000) + 2 * 86400;
    const weekB = Math.floor(Date.now() / 1000) + 5 * 86400;
    const render = weeklyRender(c.dir);
    render('a1', transcript(c.dir, 'a1'), 30, weekA);
    const [keyA] = Object.keys(usageAccounts(c.dir));
    const loginA = readFileSync(path.join(c.dir, '.claude.json'), 'utf8');
    writeFileSync(path.join(c.dir, '.claude.json'), JSON.stringify(LOGIN_B));
    const b1 = transcript(c.dir, 'b1');
    render('b1', b1, 5, weekB);
    const keyB = Object.keys(usageAccounts(c.dir)).find((key) => key !== keyA)!;
    rmSync(path.join(c.dir, '.claude.json')); // logged out for a moment
    render('x1', transcript(c.dir, 'x1'), 7, weekB); // started while the login could not be read: still B's period
    writeFileSync(path.join(c.dir, '.claude.json'), loginA); // back to A
    render('a2', transcript(c.dir, 'a2'), 33, weekA);
    render('b1', b1, 8, weekB); // b1 still runs as B
    const accounts = usageAccounts(c.dir);
    assert.equal(accounts[keyA].seven_day.used_percentage, 33);
    assert.equal(accounts[keyB].seven_day.used_percentage, 8);
    assert.equal(accounts.unknown, undefined, 'nothing is recorded under an unreadable login');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-8: a session that started before the login the relay remembers is not recorded once the account has a record', () => {
  const c = configDir();
  try {
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    const keyA = createHash('sha256').update('claude\u0000acc-uuid-1\u0000org-uuid-1').digest('hex').slice(0, 16);
    const old = transcript(c.dir, 'old'); // runs as an account logged in before the remembered login
    // memory written by a relay before the login history: the login and when it was seen
    writeFileSync(path.join(c.dir, 'buildergate-usage-sessions.json'), JSON.stringify({ version: 1, login: { key: keyA, since: Date.now() + 200 }, sessions: {} }));
    const render = weeklyRender(c.dir);
    setTimeoutSync(300);
    render('s1', transcript(c.dir, 's1'), 30, week);
    render('old', old, 90, week);
    render('old', old, 91, week);
    const accounts = usageAccounts(c.dir);
    assert.deepEqual(Object.keys(accounts), [keyA]);
    assert.equal(accounts[keyA].seven_day.used_percentage, 30);
  } finally {
    c.done();
  }
});

function setTimeoutSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// FR-USAGE-002 AC-8 (#392 review): the start of the conversation file is only a guess of the account.
function switchToB(dir: string) {
  writeFileSync(path.join(dir, '.claude.json'), JSON.stringify(LOGIN_B));
}

test('FR-USAGE-002 AC-8: a conversation resumed after a login switch is recorded under the account logged in now', () => {
  const c = configDir();
  try {
    const weekA = Math.floor(Date.now() / 1000) + 2 * 86400;
    const weekB = Math.floor(Date.now() / 1000) + 5 * 86400;
    const render = weeklyRender(c.dir);
    const s1 = transcript(c.dir, 's1');
    render('s1', s1, 99, weekA);
    const [keyA] = Object.keys(usageAccounts(c.dir));
    switchToB(c.dir);
    render('s1', s1, 3, weekB); // claude --resume s1: same id and file, now calling as B
    render('s1', s1, 4, weekB);
    const accounts = usageAccounts(c.dir);
    const keyB = Object.keys(accounts).find((key) => key !== keyA);
    assert.ok(keyB, 'B has a record');
    assert.equal(accounts[keyB!].seven_day.used_percentage, 4);
    assert.equal(accounts[keyB!].email, 'other@example.com');
    assert.equal(accounts[keyA].seven_day.used_percentage, 99, 'A keeps its own value');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-8: a new conversation in a process still calling as the previous account goes to that account', () => {
  const c = configDir();
  try {
    const weekA = Math.floor(Date.now() / 1000) + 5 * 86400;
    const weekB = Math.floor(Date.now() / 1000) + 2 * 86400;
    const render = weeklyRender(c.dir);
    render('a1', transcript(c.dir, 'a1'), 40, weekA);
    const [keyA] = Object.keys(usageAccounts(c.dir));
    switchToB(c.dir);
    render('b1', transcript(c.dir, 'b1'), 5, weekB);
    const keyB = Object.keys(usageAccounts(c.dir)).find((key) => key !== keyA)!;
    render('c1', transcript(c.dir, 'c1'), 41, weekA); // /clear in a1's process: a new file, still A
    render('b1', null, 6, weekB);
    const accounts = usageAccounts(c.dir);
    assert.equal(accounts[keyA].seven_day.used_percentage, 41);
    assert.equal(accounts[keyB].seven_day.used_percentage, 6, 'B is not frozen by A\'s window');
    assert.equal(accounts[keyB].seven_day.resets_at, weekB);
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-8: a switch noticed late by an idle session still gives the new session to the account logged in now', () => {
  const c = configDir();
  try {
    const weekA = Math.floor(Date.now() / 1000) + 2 * 86400;
    const weekB = Math.floor(Date.now() / 1000) + 5 * 86400;
    const render = weeklyRender(c.dir);
    const a1 = transcript(c.dir, 'a1');
    render('a1', a1, 30, weekA);
    const [keyA] = Object.keys(usageAccounts(c.dir));
    switchToB(c.dir);
    const b1 = transcript(c.dir, 'b1'); // its file exists before its first render
    render('a1', a1, 30, weekA); // the idle A session notices the switch first
    render('b1', b1, 5, weekB);
    render('b1', b1, 6, weekB);
    const accounts = usageAccounts(c.dir);
    const keyB = Object.keys(accounts).find((key) => key !== keyA);
    assert.ok(keyB, 'B has a record');
    assert.equal(accounts[keyB!].seven_day.used_percentage, 6);
    assert.equal(accounts[keyA].seven_day.used_percentage, 30);
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-8: an unreadable login noted by an older relay is not taken as an account', () => {
  const c = configDir();
  try {
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    writeFileSync(path.join(c.dir, 'buildergate-usage-sessions.json'), JSON.stringify({ version: 1, login: { key: 'unknown', since: Date.now() - 60_000 }, sessions: {} }));
    const render = weeklyRender(c.dir);
    render('s1', transcript(c.dir, 's1'), 12, week);
    render('s1', transcript(c.dir, 's1x'), 13, week);
    const accounts = usageAccounts(c.dir);
    assert.equal(accounts.unknown, undefined);
    assert.equal((Object.values(accounts)[0] as any).seven_day.used_percentage, 13);
  } finally {
    c.done();
  }
});

// FR-USAGE-002 AC-8 (#443): the transcript's creation is not when the process started. A resumed
// conversation keeps a file days old, and /clear makes a new one in an old process.
const KEY_A = keyOf('acc-uuid-1', 'org-uuid-1');
const KEY_B = keyOf('acc-uuid-2', 'org-uuid-2');

function processRender(dir: string) {
  return (session: string, file: string | null, used: number, resetsAt: number, env: Record<string, string>) =>
    runRelay(dir, JSON.stringify({ session_id: session, ...(file ? { transcript_path: file } : {}), rate_limits: { seven_day: { used_percentage: used, resets_at: resetsAt } } }), env);
}

function writeLogins(dir: string, logins: { key: string; since: number }[]) {
  writeFileSync(path.join(dir, 'buildergate-usage-sessions.json'), JSON.stringify({ version: 1, login: logins[logins.length - 1], logins, sessions: {} }));
}

function writeWeekly(dir: string, weeks: Record<string, { used: number; resetsAt: number; email: string }>) {
  const accounts = Object.fromEntries(Object.entries(weeks).map(([key, week]) => [key, {
    email: week.email, plan: null, observedAt: new Date().toISOString(), five_hour: null,
    seven_day: { used_percentage: week.used, resets_at: week.resetsAt },
  }]));
  writeFileSync(path.join(dir, CLAUDE_USAGE_FILE), JSON.stringify({ version: 1, accounts }));
}

/** Waits until every detached probe has written its answer. */
function waitForProbe(dir: string) {
  const file = path.join(dir, 'buildergate-usage-processes.json');
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; setTimeoutSync(100)) {
    const processes = existsSync(file) ? Object.values(JSON.parse(readFileSync(file, 'utf8')).processes) as any[] : [];
    if (processes.length > 0 && processes.every((entry) => entry.done)) return;
  }
  assert.fail('the probe did not finish');
}

const startedAt = (ms: number) => ({ CLAUDE_PID: '4242', BUILDERGATE_RELAY_TEST_PROCESS_START: String(ms) });

test('FR-USAGE-002 AC-8: a resumed conversation in a process started after the current login goes to that account, though another record holds its window (#443)', () => {
  const c = configDir();
  try {
    const weekReal = Math.floor(Date.now() / 1000) + 5 * 86400;
    const weekWrong = Math.floor(Date.now() / 1000) + 4 * 86400;
    switchToB(c.dir);
    writeLogins(c.dir, [{ key: KEY_A, since: Date.now() - 3_600_000 }, { key: KEY_B, since: Date.now() + 200 }]);
    // An older relay swapped the two accounts' weekly windows.
    writeWeekly(c.dir, { [KEY_A]: { used: 50, resetsAt: weekReal, email: 'beom@hancomins.com' }, [KEY_B]: { used: 99, resetsAt: weekWrong, email: 'other@example.com' } });
    const old = transcript(c.dir, 'old'); // the conversation began under A
    setTimeoutSync(300);
    processRender(c.dir)('old', old, 57, weekReal, startedAt(Date.now())); // claude --resume, started under B
    const accounts = usageAccounts(c.dir);
    assert.deepEqual(accounts[KEY_B].seven_day, { used_percentage: 57, resets_at: weekReal });
    assert.equal(accounts[KEY_A].seven_day.used_percentage, 50, 'A is not touched');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-6/AC-8: a process known to run as the account replaces its unexpired window, even one with a later reset (#443)', () => {
  const c = configDir();
  try {
    const weekReal = Math.floor(Date.now() / 1000) + 4 * 86400;
    const weekWrong = Math.floor(Date.now() / 1000) + 6 * 86400;
    switchToB(c.dir);
    writeLogins(c.dir, [{ key: KEY_A, since: Date.now() - 3_600_000 }, { key: KEY_B, since: Date.now() - 1_800_000 }]);
    writeWeekly(c.dir, { [KEY_A]: { used: 50, resetsAt: weekReal, email: 'beom@hancomins.com' }, [KEY_B]: { used: 99, resetsAt: weekWrong, email: 'other@example.com' } });
    processRender(c.dir)('s1', transcript(c.dir, 's1'), 57, weekReal, startedAt(Date.now() - 60_000));
    const accounts = usageAccounts(c.dir);
    assert.deepEqual(accounts[KEY_B].seven_day, { used_percentage: 57, resets_at: weekReal });
    assert.equal(accounts[KEY_A].seven_day.used_percentage, 50);
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-8: the process start is asked once per session and process', () => {
  const c = configDir();
  try {
    const week = Math.floor(Date.now() / 1000) + 4 * 86400;
    switchToB(c.dir);
    writeLogins(c.dir, [{ key: KEY_A, since: Date.now() - 3_600_000 }, { key: KEY_B, since: Date.now() - 1_800_000 }]);
    const render = processRender(c.dir);
    const s1 = transcript(c.dir, 's1');
    render('s1', s1, 10, week, startedAt(Date.now() - 60_000));
    render('s1', s1, 11, week, startedAt(1)); // a second answer would put the process before every login
    assert.equal(usageAccounts(c.dir)[KEY_B].seven_day.used_percentage, 11);
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-8: /clear in a process started before the switch is told by the real process start, though the new account has no record', () => {
  const c = configDir();
  try {
    const weekA = Math.floor(Date.now() / 1000) + 4 * 86400;
    writeLogins(c.dir, [{ key: KEY_A, since: 0 }, { key: KEY_B, since: Date.now() }]);
    switchToB(c.dir);
    writeWeekly(c.dir, { [KEY_A]: { used: 40, resetsAt: weekA, email: 'beom@hancomins.com' } });
    setTimeoutSync(100);
    // This test process started before B logged in; /clear in it makes a new conversation file.
    const render = processRender(c.dir);
    const c1 = transcript(c.dir, 'c1');
    render('c1', c1, 41, weekA, { CLAUDE_PID: String(process.pid) });
    assert.equal(usageAccounts(c.dir)[KEY_A].seven_day.used_percentage, 40, 'the report waits for the probe');
    waitForProbe(c.dir);
    render('c1', c1, 41, weekA, { CLAUDE_PID: String(process.pid) }); // the same numbers are still news
    const accounts = usageAccounts(c.dir);
    assert.equal(accounts[KEY_A].seven_day.used_percentage, 41);
    assert.equal(accounts[KEY_B], undefined, 'B gets none of A\'s numbers');
  } finally {
    c.done();
  }
});

test('FR-USAGE-002 AC-8: a process whose start cannot be read is placed as before and the statusline still runs', () => {
  const c = configDir();
  try {
    writeFileSync(path.join(c.dir, 'buildergate-statusline.json'), JSON.stringify({ original: { type: 'command', command: echoCommand } }));
    assert.equal(runRelay(c.dir, statusInput, { CLAUDE_PID: '2147483640' }).stdout, 'HUD:s1');
    waitForProbe(c.dir);
    const run = runRelay(c.dir, statusInput, { CLAUDE_PID: '2147483640' });
    assert.equal(run.stdout, 'HUD:s1');
    assert.equal(usageAccounts(c.dir)[KEY_A].seven_day.used_percentage, 71);
  } finally {
    c.done();
  }
});
