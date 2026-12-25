import assert from 'node:assert/strict';
import { test } from 'node:test';
import { uncToLinuxPath } from '../../utils/wslPaths.js';
import { bareNodeLookup, nodeCommandFrom } from './usageSources.js';

test('FR-USAGE-003: a WSL folder reached over \\\\wsl.localhost is written into the command as its Linux path', () => {
  assert.equal(uncToLinuxPath('\\\\wsl.localhost\\Ubuntu\\home\\beom\\.claude'), '/home/beom/.claude');
  assert.equal(uncToLinuxPath('\\\\wsl$\\Ubuntu-22.04\\home\\dev\\.claude'), '/home/dev/.claude');
  assert.equal(uncToLinuxPath('C:\\Users\\beom\\.claude'), null);
});

test('FR-USAGE-003: the relay runs with the node the original statusline used, else node', () => {
  assert.equal(nodeCommandFrom("'/home/beom/.nvm/versions/node/v24.21.0/bin/node' '/home/beom/.claude/plugins/claude-hud/statusline.mjs'"), "'/home/beom/.nvm/versions/node/v24.21.0/bin/node'");
  assert.equal(nodeCommandFrom('"C:\\Program Files\\nodejs\\node.exe" C:/x.js'), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.equal(nodeCommandFrom('node C:/Users/beom/.claude/plugins/x/index.js'), 'node');
  assert.equal(nodeCommandFrom('bun run hud.ts'), 'node');
  assert.equal(nodeCommandFrom(null), 'node');
});

test('FR-USAGE-003: a folder whose node cannot be found is refused, not wrapped', async () => {
  const { mkdtempSync, rmSync, writeFileSync, readFileSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createUsageSources } = await import('./usageSources.js');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-usage-src-'));
  try {
    const claudeHome = path.join(dir, '.claude');
    (await import('node:fs')).mkdirSync(claudeHome);
    writeFileSync(path.join(claudeHome, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'hud' } }));
    const sources = createUsageSources({
      locations: async () => ({ codex: [], claude: [{ configDir: claudeHome, source: 'local' }] }),
      nodeExists: async () => false,
    });
    const [result] = await sources.setClaudeCollection(true);
    assert.match(result.error ?? '', /node/u);
    assert.equal(JSON.parse(readFileSync(path.join(claudeHome, 'settings.json'), 'utf8')).statusLine.command, 'hud');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// FR-USAGE-008 (#229): reading \\wsl.localhost of a stopped distribution starts it, and each start
// launches WSLg, whose window takes the focus from the app the user is typing in. Measured
// 2026-11-02: the server refresh and the browser poll did this twice a minute with no WSL tab open.
const wslHome = '\\\\wsl.localhost\\Ubuntu\\home\\dev';
const localRoots = { claudeHome: 'C:\\Users\\dev\\.claude', codexHome: 'C:\\Users\\dev\\.codex', opencodeData: 'x', hermesHome: 'y' };

async function locationsWith(running: string[], platform: NodeJS.Platform = 'win32') {
  const { createUsageLocations } = await import('./usageSources.js');
  const { wslAgentRoots } = await import('../agentSession/agentRoots.js');
  const calls: string[] = [];
  const locations = createUsageLocations({
    platform,
    local: localRoots,
    wsl: {
      runningDistros: async () => { calls.push('running'); return running; },
      homeRoots: async () => { calls.push('home'); return wslAgentRoots(wslHome, {}); },
    },
  });
  return { where: await locations(), calls };
}

test('FR-USAGE-008 AC-1: a stopped distribution is neither read nor asked for its home', async () => {
  const { where, calls } = await locationsWith([]);
  assert.deepEqual(calls, ['running'], 'only the list of running distributions, which starts none');
  assert.deepEqual(where.codex.map((ref) => ref.source), ['windows']);
  assert.deepEqual(where.claude.map((ref) => ref.source), ['windows']);
});

test('FR-USAGE-008 AC-2: a running distribution is read as before', async () => {
  const { where } = await locationsWith(['Ubuntu']);
  assert.deepEqual(where.codex, [{ codexHome: localRoots.codexHome, source: 'windows' }, { codexHome: `${wslHome}\\.codex`, source: 'wsl' }]);
  assert.deepEqual(where.claude, [{ configDir: localRoots.claudeHome, source: 'windows' }, { configDir: `${wslHome}\\.claude`, source: 'wsl' }]);
});

test('FR-USAGE-008 AC-1: another running distribution does not make the stopped home readable', async () => {
  const { where } = await locationsWith(['Debian']);
  assert.deepEqual(where.claude.map((ref) => ref.source), ['windows']);
});

test('FR-USAGE-008: off Windows there is no WSL to ask', async () => {
  const { where, calls } = await locationsWith(['Ubuntu'], 'linux');
  assert.deepEqual(calls, []);
  assert.deepEqual(where.claude.map((ref) => ref.source), ['local']);
});

test('FR-USAGE-008 AC-1: wsl.exe -l --running -q is read in UTF-16 or UTF-8', async () => {
  const { parseRunningDistros } = await import('./usageSources.js');
  assert.deepEqual(parseRunningDistros(Buffer.from('Ubuntu\r\nDebian\r\n', 'utf16le')), ['Ubuntu', 'Debian']);
  assert.deepEqual(parseRunningDistros(Buffer.from('\uFEFFUbuntu\r\n', 'utf16le')), ['Ubuntu']);
  assert.deepEqual(parseRunningDistros(Buffer.from('Ubuntu\n', 'utf8')), ['Ubuntu']);
  assert.deepEqual(parseRunningDistros(Buffer.alloc(0)), []);
});

test('FR-USAGE-008 AC-3: while WSL is skipped its last readings stay; once read, the new ones replace them', async () => {
  const { holdWslReadings } = await import('./usageSources.js');
  const reading = (source: 'windows' | 'wsl', observedAt: number) => ({ agent: 'claude' as const, accountKey: source, email: null, plan: null, source, observedAt, windows: {} });
  const held = [reading('wsl', 1)];
  assert.deepEqual(holdWslReadings(held, [reading('windows', 2)], false), [reading('windows', 2), reading('wsl', 1)]);
  assert.deepEqual(holdWslReadings(held, [reading('windows', 2), reading('wsl', 3)], true), [reading('windows', 2), reading('wsl', 3)]);
  assert.deepEqual(holdWslReadings(held, [reading('windows', 2)], true), [reading('windows', 2)], 'a read WSL with no records has none');
});


test('FR-USAGE-003 AC-1: a bare node is looked up the way Claude Code finds it -- through a login shell on Linux and macOS', () => {
  // Live 2026-11-16 (10.0.1.33, Ubuntu): node lives in ~/.local/opt/node/bin, added to PATH by the
  // login profile. The daemon, started from a non-login shell, ran `which node` with a bare PATH and
  // refused the folder, while Claude Code in a BuilderGate terminal finds node fine.
  assert.deepEqual(bareNodeLookup({ source: 'local', configDir: '/home/beom/.claude' }, 'linux', '/bin/bash'), ['/bin/bash', ['-lc', 'command -v node']]);
  assert.deepEqual(bareNodeLookup({ source: 'local', configDir: '/Users/beom/.claude' }, 'darwin', '/bin/zsh'), ['/bin/zsh', ['-lc', 'command -v node']]);
  assert.deepEqual(bareNodeLookup({ source: 'local', configDir: '/home/beom/.claude' }, 'linux', undefined), ['bash', ['-lc', 'command -v node']]);
  assert.deepEqual(bareNodeLookup({ source: 'local', configDir: 'C:\\Users\\beom\\.claude' }, 'win32', undefined), ['where', ['node']]);
  assert.deepEqual(
    bareNodeLookup({ source: 'wsl', configDir: '\\\\wsl.localhost\\Ubuntu\\home\\beom\\.claude' }, 'win32', undefined),
    ['wsl.exe', ['-d', 'Ubuntu', '-e', 'bash', '-lc', 'command -v node']],
  );
});

// FR-USAGE-005 AC-5 (#365): the relay file of each Claude folder read is polled by stat, which
// works on \\wsl.localhost too; a WSL folder is watched only while its distribution is read.
test('FR-USAGE-005 AC-5: the Claude usage files of the folders read are polled at least every second and follow the folders', async () => {
  const path = await import('node:path');
  const { createUsageSources } = await import('./usageSources.js');
  const local = { configDir: path.join('/nonexistent-bg', 'win', '.claude'), source: 'windows' as const };
  const wsl = { configDir: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude', source: 'wsl' as const };
  let claude = [local, wsl];
  const polled = new Map<string, { intervalMs: number; onChange: () => void }>();
  const sources = createUsageSources({
    locations: async () => ({ codex: [], claude }),
    wslHeld: () => true,
    pollFile: (file, intervalMs, onChange) => {
      polled.set(file, { intervalMs, onChange });
      return () => { polled.delete(file); };
    },
  });
  let changes = 0;
  const stop = sources.watchUsage(() => { changes += 1; });
  await sources.readReadings();
  const usageFile = (dir: string) => path.join(dir, 'buildergate-usage.json');
  assert.deepEqual([...polled.keys()].sort(), [usageFile(local.configDir), usageFile(wsl.configDir)].sort());
  for (const { intervalMs } of polled.values()) assert.ok(intervalMs <= 1000, `polled every ${intervalMs} ms`);

  polled.get(usageFile(wsl.configDir))!.onChange();
  assert.equal(changes, 1, 'a change of a polled file is reported');

  claude = [local]; // the distribution stopped: its folder is no longer read, nor polled
  await sources.readReadings();
  assert.deepEqual([...polled.keys()], [usageFile(local.configDir)]);

  stop();
  assert.equal(polled.size, 0, 'stopping ends every poll');
});

// Team decision 2026-12-06 (#365): no wsl.exe on the watch path. A WSL folder is polled only while
// BuilderGate itself holds a live terminal session in that distribution, which keeps it running.
test('FR-USAGE-005 AC-5 / FR-USAGE-008: a WSL usage file is stat-polled only while a BuilderGate session holds its distribution, and stops when it ends', async () => {
  const { createUsageSources } = await import('./usageSources.js');
  const local = { configDir: 'C:\\Users\\dev\\.claude', source: 'windows' as const };
  const wsl = { configDir: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude', source: 'wsl' as const };
  let held = new Set(['ubuntu']);
  const guards = new Map<string, (() => boolean) | undefined>();
  const sources = createUsageSources({
    locations: async () => ({ codex: [], claude: [local, wsl] }),
    wslHeld: (distro) => held.has(distro.toLowerCase()),
    pollFile: (file, _intervalMs, _onChange, canRead) => {
      guards.set(file, canRead);
      return () => {};
    },
  });
  sources.watchUsage(() => {});
  await sources.readReadings().catch(() => []);
  const wslGuard = [...guards].find(([file]) => file.startsWith('\\\\wsl'))?.[1];
  const localGuard = [...guards].find(([file]) => file.startsWith('C:'))?.[1];
  assert.equal(localGuard, undefined, 'a local file needs no guard');
  assert.ok(wslGuard, 'a WSL file is guarded');
  assert.equal(wslGuard!(), true, 'a session in Ubuntu: the file is looked at');
  held = new Set();
  assert.equal(wslGuard!(), false, 'the session ended: the file is not touched');
  held = new Set(['debian']);
  assert.equal(wslGuard!(), false, 'a session in another distribution does not count');
});

test('FR-USAGE-005 AC-5 / FR-USAGE-008: the watch path never asks wsl.exe which distributions run', async () => {
  const { createUsageLocations, createUsageSources } = await import('./usageSources.js');
  const { wslAgentRoots } = await import('../agentSession/agentRoots.js');
  let probes = 0;
  const guards: Array<() => boolean> = [];
  const sources = createUsageSources({
    locations: createUsageLocations({
      platform: 'win32',
      local: { claudeHome: 'C:\\Users\\dev\\.claude', codexHome: 'C:\\Users\\dev\\.codex', opencodeData: 'x', hermesHome: 'y' },
      wsl: {
        runningDistros: async () => { probes += 1; return ['Ubuntu']; },
        homeRoots: async () => { probes += 1; return wslAgentRoots('\\\\wsl.localhost\\Ubuntu\\home\\dev', {}); },
      },
    }),
    wslHeld: () => true,
    pollFile: (_file, _intervalMs, _onChange, canRead) => {
      if (canRead) guards.push(canRead);
      return () => {};
    },
  });
  sources.watchUsage(() => {});
  await sources.readReadings().catch(() => []);
  const afterRead = probes;
  assert.equal(guards.length, 1, 'the WSL file is watched');
  for (let tick = 0; tick < 5; tick += 1) assert.equal(guards[0](), true);
  assert.equal(probes, afterRead, 'no wsl.exe probe per tick');
});

test('FR-USAGE-005 AC-5 / FR-USAGE-008: which distribution a session holds is read from how its shell was launched', async () => {
  const { sessionsHoldDistro } = await import('./usageSources.js');
  const wsl = (args: string[] = []) => ({ command: 'wsl.exe', args });
  // an explicit distribution
  assert.equal(sessionsHoldDistro([wsl(['-d', 'Ubuntu', '-e', 'zsh'])], 'ubuntu', null), true);
  assert.equal(sessionsHoldDistro([wsl(['--distribution', 'Debian'])], 'Ubuntu', 'Ubuntu'), false);
  // the default distribution counts only when it is known to be the folder's
  assert.equal(sessionsHoldDistro([wsl(['-e', 'zsh'])], 'Ubuntu', 'Ubuntu'), true);
  assert.equal(sessionsHoldDistro([wsl()], 'Ubuntu', null), false, 'an unknown default is not assumed');
  assert.equal(sessionsHoldDistro([wsl()], 'Ubuntu', 'Debian'), false);
  // unclear or not WSL at all
  assert.equal(sessionsHoldDistro([wsl(['-d'])], 'Ubuntu', 'Ubuntu'), false, 'a -d without a name is unclear');
  assert.equal(sessionsHoldDistro([{ command: 'powershell.exe', args: [] }, { command: 'bash', args: [] }], 'Ubuntu', 'Ubuntu'), false);
  assert.equal(sessionsHoldDistro([{ command: 'C:\\Windows\\System32\\wsl.exe', args: [] }], 'Ubuntu', 'Ubuntu'), true);
  assert.equal(sessionsHoldDistro([], 'Ubuntu', 'Ubuntu'), false);
});

test('FR-USAGE-005 AC-5: polling by stat reports a change, skips while the guard says no, and survives a missing file', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pollFileByStat } = await import('./usageSources.js');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-usage-poll-'));
  const file = path.join(dir, 'buildergate-usage.json');
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let allowed = false;
  let changes = 0;
  const stop = pollFileByStat(file, 40, () => { changes += 1; }, () => allowed);
  try {
    await wait(150);
    writeFileSync(file, '{"a":1}');
    await wait(200);
    assert.equal(changes, 0, 'nothing is read while the guard says no');
    allowed = true;
    await wait(200); // first look: the baseline
    writeFileSync(file, '{"a":22}');
    await wait(200);
    assert.equal(changes, 1);
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-USAGE-005 AC-5: a poll takes its baseline at once, so a write right after it starts is reported', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pollFileByStat } = await import('./usageSources.js');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-usage-poll-'));
  const file = path.join(dir, 'buildergate-usage.json');
  writeFileSync(file, '{"a":1}');
  let changes = 0;
  const stop = pollFileByStat(file, 400, () => { changes += 1; });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(file, '{"a":222}'); // before the first interval tick
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(changes, 1);
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// FR-USAGE-005 AC-5 (#365, review M1): a WSL distribution started after the last read is not in the
// watch list until the next interval refresh; a BuilderGate session starting there reads at once.
test('FR-USAGE-005 AC-5: a WSL session starting after the last read refreshes once, and that folder is then watched and announced within 2 s', async () => {
  const { createUsageSources } = await import('./usageSources.js');
  const { UsageLimitsService } = await import('./UsageLimitsService.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const local = { configDir: 'C:\\Users\\dev\\.claude', source: 'windows' as const };
  const wsl = { configDir: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude', source: 'wsl' as const };
  let distroRuns = false;
  let locationReads = 0;
  const launches: Array<{ command: string; args: string[] }> = [];
  const starts = { listener: null as ((launch: { command: string; args: readonly string[] }) => void) | null };
  const polled = new Map<string, () => void>();
  const sources = createUsageSources({
    locations: async () => { locationReads += 1; return { codex: [], claude: distroRuns ? [local, wsl] : [local] }; },
    wslHeld: () => launches.length > 0,
    shellStarts: (listener) => { starts.listener = listener; return () => { starts.listener = null; }; },
    pollFile: (file, _intervalMs, onChange) => { polled.set(file, onChange); return () => { polled.delete(file); }; },
  });
  const wslFile = path.join(wsl.configDir, 'buildergate-usage.json');
  let used = 10;
  let announced = 0;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-usage-start-'));
  const service = new UsageLimitsService({
    dataPath: path.join(dir, 'usage-limits.json'),
    machine: 'm',
    cipher: { encrypt: (v) => v, decrypt: (v) => v },
    readReadings: async () => [...await sources.readReadings(), {
      agent: 'claude', accountKey: 'k', email: null, plan: null, source: 'wsl', observedAt: 1, windows: { weekly: { usedPercent: used, resetsAt: null } },
    }],
    setClaudeCollection: async () => [],
    claudeCollectionStatus: async () => [],
    sendGoogleChat: async () => ({ ok: true, status: 200 }),
    sendTelegram: async () => ({ ok: true, status: 200 }),
    startTimer: false,
    watchUsage: (onChange) => sources.watchUsage(onChange),
    onUsageChanged: () => { announced += 1; },
  });
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    await service.initialize();
    await service.refresh();
    assert.equal(polled.has(wslFile), false, 'the stopped distribution is not watched');
    const readsBefore = locationReads;

    distroRuns = true; // a WSL tab opens in BuilderGate
    launches.push({ command: 'wsl.exe', args: [] });
    assert.ok(starts.listener, 'the sources listen for session starts');
    starts.listener(launches[0]);
    await wait(1000);
    assert.equal(locationReads - readsBefore, 1, 'one refresh on the session start');
    assert.equal(polled.has(wslFile), true, 'the WSL folder is watched now');

    const announcedBefore = announced;
    used = 20;
    polled.get(wslFile)!(); // the relay wrote in WSL
    await wait(2000);
    assert.equal(announced - announcedBefore, 1, 'the change is announced within 2 s');

    starts.listener({ command: 'powershell.exe', args: [] });
    await wait(800);
    assert.equal(locationReads - readsBefore, 2, 'a non-WSL session start reads nothing');
  } finally {
    service.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// FR-USAGE-005 AC-5 (#365): a distribution booted by a BuilderGate WSL tab can take seconds to show
// as running, so the reread after a WSL session start is tried a fixed few times, never per tick.
function fakeClock() {
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  return {
    timers,
    schedule: (fn: () => void, ms: number) => {
      const timer = { at: ms, fn, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    /** Runs the next live timer in time order; false when none is left. */
    next: () => {
      const timer = timers.filter((t) => !t.cancelled).sort((a, b) => a.at - b.at)[0];
      if (!timer) return false;
      timer.cancelled = true;
      timer.fn();
      return true;
    },
  };
}

async function wslStartHarness(runningFrom: number) {
  const { createUsageSources } = await import('./usageSources.js');
  const local = { configDir: 'C:\\Users\\dev\\.claude', source: 'windows' as const };
  const wsl = { configDir: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude', source: 'wsl' as const };
  const clock = fakeClock();
  let reads = 0;
  const starts = { listener: null as ((launch: { command: string; args: readonly string[] }) => void) | null };
  const polled = new Set<string>();
  const sources = createUsageSources({
    locations: async () => { reads += 1; return { codex: [], claude: reads >= runningFrom ? [local, wsl] : [local] }; },
    wslHeld: () => true,
    shellStarts: (listener) => { starts.listener = listener; return () => { starts.listener = null; }; },
    pollFile: (file) => { polled.add(file); return () => { polled.delete(file); }; },
    schedule: clock.schedule,
  });
  let rereads = 0;
  // stands in for the service: each change asks for a reread
  let pending: Promise<unknown> = Promise.resolve();
  const stop = sources.watchUsage(() => { rereads += 1; pending = sources.readReadings(); });
  const step = async () => { const ran = clock.next(); await pending; return ran; };
  return { sources, clock, starts, polled, stop, step, rereads: () => rereads };
}

test('FR-USAGE-005 AC-5: a distribution that shows as running only on the second try is watched then, and the last try is cancelled', async () => {
  const h = await wslStartHarness(2); // the 1st reread after the start finds it still booting
  try {
    h.starts.listener!({ command: 'wsl.exe', args: [] });
    assert.ok(await h.step());
    assert.equal(h.rereads(), 1);
    assert.equal([...h.polled].some((file) => file.startsWith('\\\\wsl')), false, 'not running yet: not watched');
    assert.ok(await h.step());
    assert.equal(h.rereads(), 2);
    assert.equal([...h.polled].some((file) => file.startsWith('\\\\wsl')), true, 'running now: watched');
    while (await h.step()) { /* nothing else may reread */ }
    assert.equal(h.rereads(), 2, 'the remaining try is cancelled');
  } finally {
    h.stop();
  }
});

test('FR-USAGE-005 AC-5: a distribution that never shows as running is reread at most three times after a WSL session start', async () => {
  const h = await wslStartHarness(Number.POSITIVE_INFINITY);
  try {
    h.starts.listener!({ command: 'wsl.exe', args: [] });
    const delays = h.clock.timers.map((timer) => timer.at);
    while (await h.step()) { /* run every try */ }
    assert.equal(h.rereads(), 3);
    assert.equal(h.clock.timers.length, 3, 'no try schedules another');
    assert.ok(Math.max(...delays) <= 10_000, `tries end by 10 s (${delays.join(', ')})`);
  } finally {
    h.stop();
  }
});

test('FR-SBOARD-013 AC-2 AC-3: the compact hook goes in and out of each Claude folder that exists; a folder in trouble does not stop the others', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createUsageSources } = await import('./usageSources.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-hook-src-'));
  try {
    const folder = (name: string, settings: string) => {
      const configDir = path.join(dir, name);
      fs.mkdirSync(configDir);
      fs.writeFileSync(path.join(configDir, 'settings.json'), settings);
      return { configDir, source: 'local' as const };
    };
    const broken = folder('broken', '{ not json');
    const good = folder('good', '{"model":"opus"}');
    const missing = { configDir: path.join(dir, 'missing'), source: 'local' as const };
    const sources = createUsageSources({
      locations: async () => ({ codex: [], claude: [broken, missing, good] }),
      nodeExists: async () => true,
    });
    const settings = () => fs.readFileSync(path.join(good.configDir, 'settings.json'), 'utf8');

    const on = await sources.setClaudeCompactHook(true);
    assert.equal(on.map((result) => `${path.basename(result.configDir)}:${result.installed}:${Boolean(result.error)}`).join(), 'broken:false:true,good:true:false');
    assert.equal(settings().includes(`${good.configDir}/buildergate-compact-hook.cjs`), true);
    assert.equal(fs.existsSync(missing.configDir), false);

    const off = await sources.setClaudeCompactHook(false);
    assert.equal(off[1].installed, false);
    assert.equal(JSON.stringify(JSON.parse(settings())), '{"model":"opus"}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-SBOARD-013 AC-2: a folder whose node cannot be found gets no compact hook', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createUsageSources } = await import('./usageSources.js');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-hook-node-'));
  try {
    const sources = createUsageSources({
      locations: async () => ({ codex: [], claude: [{ configDir, source: 'local' }] }),
      nodeExists: async () => false,
    });
    const [result] = await sources.setClaudeCompactHook(true);
    assert.match(result.error ?? '', /node/u);
    assert.equal(fs.readdirSync(configDir).length, 0);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
