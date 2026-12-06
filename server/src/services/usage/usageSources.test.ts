import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bareNodeLookup, nodeCommandFrom, uncToLinuxPath } from './usageSources.js';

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
    runningDistros: async () => ['Ubuntu'],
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

test('FR-USAGE-005 AC-5 / FR-USAGE-008: a WSL usage file is polled only while its distribution runs', async () => {
  const { createUsageSources } = await import('./usageSources.js');
  const local = { configDir: 'C:\\Users\\dev\\.claude', source: 'windows' as const };
  const wsl = { configDir: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude', source: 'wsl' as const };
  let running = ['Ubuntu'];
  const guards = new Map<string, (() => Promise<boolean>) | undefined>();
  const sources = createUsageSources({
    locations: async () => ({ codex: [], claude: [local, wsl] }),
    runningDistros: async () => running,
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
  assert.equal(await wslGuard!(), true);
  running = [];
  assert.equal(await wslGuard!(), false, 'a stopped distribution is not touched');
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
  const stop = pollFileByStat(file, 40, () => { changes += 1; }, async () => allowed);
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
