const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  INITIAL_RESTART_BACKOFF_MS,
  MAX_RESTARTS_PER_WINDOW,
  RESTART_WINDOW_MS,
  runSentinelLoop,
  runSentinelTick,
} = require('./sentinel');
const {
  createRunningState,
  createStartingState,
  readState,
  writeStateAtomic,
} = require('./state-store');

function createFixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-sentinel-'));
  const paths = {
    root,
    launcherPath: path.join(root, 'tools', 'start-runtime.js'),
    serverEntry: path.join(root, 'server', 'dist', 'index.js'),
    serverDir: path.join(root, 'server'),
    nodeBin: process.execPath,
    configPath: path.join(root, 'server', 'config.json5'),
    statePath: path.join(root, 'runtime', 'buildergate.daemon.json'),
    logPath: path.join(root, 'runtime', 'buildergate-daemon.log'),
    sentinelLogPath: path.join(root, 'runtime', 'buildergate-sentinel.log'),
    totpSecretPath: path.join(root, 'server', 'data', 'totp.secret'),
  };
  const starting = createStartingState({
    paths,
    port: 2002,
    argvHash: 'sentinel-test',
  });
  const running = createRunningState(starting, {
    appPid: options.appPid ?? process.pid,
    sentinelPid: options.sentinelPid ?? process.pid,
  });
  const state = {
    ...running,
    ...options.statePatch,
  };
  writeStateAtomic(paths.statePath, state);

  return { paths, running: state };
}

test('sentinel defaults to a 10 second heartbeat interval', () => {
  assert.equal(DEFAULT_HEARTBEAT_INTERVAL_MS, 10_000);
});

test('runSentinelTick refreshes heartbeat while daemon state is running', async () => {
  const { paths, running } = createFixture();

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.logPath,
    validateAppProcess: async () => ({ valid: true }),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'continue');
  assert.equal(nextState.status, 'running');
  assert.notEqual(nextState.updatedAt, running.updatedAt);
});

test('runSentinelTick preserves the live unknown identity epoch while refreshing heartbeat', async () => {
  const { paths, running } = createFixture({ appPid: 49001, sentinelPid: 49002 });
  const fixedNow = new Date('2026-04-27T00:00:20.000Z');
  const spawns = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.logPath,
    now: () => fixedNow,
    processInfoProvider: async (pid) => ({
      pid,
      running: true,
      executablePath: null,
      commandLine: null,
      cwd: null,
      startTime: null,
    }),
    spawnApp: async () => {
      spawns.push('spawned');
      return { pid: 49003 };
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'continue');
  assert.deepEqual(spawns, []);
  assert.equal(nextState.status, 'running');
  assert.equal(nextState.appPid, running.appPid);
  assert.equal(nextState.startAttemptId, running.startAttemptId);
  assert.equal(nextState.stateGeneration, running.stateGeneration);
  assert.equal(nextState.restartCount, running.restartCount);
  assert.equal(nextState.heartbeatAt, fixedNow.toISOString());
});

test('runSentinelTick keeps watching a live darwin app instead of restarting it (#488)', async () => {
  const { paths, running } = createFixture({ appPid: process.pid, sentinelPid: process.pid });
  const fixedNow = new Date('2026-04-27T00:00:20.000Z');
  const spawns = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    now: () => fixedNow,
    platform: 'darwin',
    sleep: async () => {},
    restartPreflight: async () => {},
    spawnApp: async () => {
      spawns.push('spawned');
      return { pid: 49103 };
    },
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'continue');
  assert.deepEqual(spawns, []);
  assert.equal(nextState.appPid, running.appPid);
  assert.equal(nextState.restartCount, running.restartCount);
  assert.equal(nextState.heartbeatAt, fixedNow.toISOString());
});

test('runSentinelTick exits when stop utility marks daemon state as stopping', async () => {
  const { paths, running } = createFixture();
  writeStateAtomic(paths.statePath, {
    ...running,
    status: 'stopping',
    updatedAt: new Date().toISOString(),
  });

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.logPath,
  });

  assert.equal(result, 'exit');
  assert.match(fs.readFileSync(paths.logPath, 'utf8'), /stopping marker observed/);
});

test('runSentinelTick does not overwrite a concurrent stopping state with heartbeat', async () => {
  const { paths, running } = createFixture();

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.logPath,
    validateAppProcess: async () => ({ valid: true }),
    beforeHeartbeatWrite: () => {
      writeStateAtomic(paths.statePath, {
        ...running,
        status: 'stopping',
        updatedAt: new Date().toISOString(),
      });
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'exit');
  assert.equal(nextState.status, 'stopping');
});

test('runSentinelTick restarts an abnormally exited app with backoff and restart state fields', async () => {
  const fixedNow = new Date('2026-04-27T00:00:00.000Z');
  const { paths, running } = createFixture({ appPid: 41001, sentinelPid: 41002 });
  const slept = [];
  const spawns = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 9 }),
    sleep: async (ms) => {
      slept.push(ms);
    },
    backoffPollIntervalMs: INITIAL_RESTART_BACKOFF_MS,
    now: () => fixedNow,
    restartPreflight: async ({ state }) => {
      assert.equal(state.appPid, running.appPid);
    },
    spawnApp: async ({ state, paths: spawnPaths }) => {
      spawns.push({ state, paths: spawnPaths });
      return { pid: 42001 };
    },
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'restart');
  assert.equal(slept.includes(INITIAL_RESTART_BACKOFF_MS), true);
  assert.equal(spawns.length, 1);
  assert.equal(nextState.status, 'running');
  assert.equal(nextState.appPid, 42001);
  assert.equal(nextState.sentinelPid, running.sentinelPid);
  assert.equal(nextState.restartCount, 1);
  assert.equal(nextState.stateGeneration, running.stateGeneration + 1);
  assert.equal(nextState.lastRestartAt, fixedNow.toISOString());
  assert.equal(nextState.lastExitCode, 9);
  assert.equal(nextState.heartbeatAt, fixedNow.toISOString());
  assert.equal(spawns[0].paths.logPath, paths.logPath);
});

test('runSentinelTick restarts when the process-info provider confirms app PID liveness failure', async () => {
  const fixedNow = new Date('2026-04-27T00:00:00.000Z');
  const { paths, running } = createFixture({ appPid: 41101, sentinelPid: 41102 });
  const spawns = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    now: () => fixedNow,
    processInfoProvider: async (pid) => ({ pid, running: false }),
    sleep: async () => {},
    restartPreflight: async () => {},
    spawnApp: async () => {
      spawns.push('spawned');
      return { pid: 42101 };
    },
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'restart');
  assert.deepEqual(spawns, ['spawned']);
  assert.equal(nextState.appPid, 42101);
  assert.equal(nextState.restartCount, running.restartCount + 1);
  assert.equal(nextState.stateGeneration, running.stateGeneration + 1);
  assert.match(nextState.lastExitCode, /app PID 41101 is not running/);
});

test('runSentinelTick treats app PID identity mismatch as exited instead of refreshing heartbeat', async () => {
  const fixedNow = new Date('2026-04-27T00:01:00.000Z');
  const { paths, running } = createFixture({ appPid: 42501, sentinelPid: 42502 });

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    processInfoProvider: async () => ({
      pid: running.appPid,
      running: true,
      executablePath: running.nodeBinPath,
      commandLine: '"unrelated.exe"',
      cwd: running.serverCwd,
      startTime: running.appProcessStartedAt,
    }),
    now: () => fixedNow,
    sleep: async () => {},
    restartPreflight: async () => {},
    spawnApp: async () => ({ pid: 42503 }),
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'restart');
  assert.equal(nextState.appPid, 42503);
  assert.equal(nextState.restartCount, 1);
  assert.match(fs.readFileSync(paths.sentinelLogPath, 'utf8'), /app command line does not include server entry/);
});

test('runSentinelTick does not restart after max restart count within the policy window', async () => {
  const now = new Date('2026-04-27T00:10:00.000Z');
  const windowStart = new Date(now.getTime() - RESTART_WINDOW_MS + 1000).toISOString();
  const { paths, running } = createFixture({
    appPid: 43001,
    sentinelPid: 43002,
    statePatch: {
      restartCount: MAX_RESTARTS_PER_WINDOW,
      lastRestartAt: windowStart,
      restartWindowStartedAt: windowStart,
    },
  });
  const spawns = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    now: () => now,
    appExitProvider: async () => ({ exited: true, lastExitCode: 'SIGABRT' }),
    sleep: async () => {
      throw new Error('restart limit must not sleep before fatal state');
    },
    spawnApp: async () => {
      spawns.push('spawned');
      return { pid: 43003 };
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'fatal');
  assert.deepEqual(spawns, []);
  assert.equal(nextState.status, 'fatal');
  assert.equal(nextState.fatalStage, 'sentinel-runtime');
  assert.match(nextState.fatalReason, /restart limit/i);
  assert.equal(nextState.lastExitCode, 'SIGABRT');
});

test('runSentinelTick exits without restart when state becomes stopping during restart backoff', async () => {
  const { paths, running } = createFixture({ appPid: 44001, sentinelPid: 44002 });
  const spawns = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 1 }),
    sleep: async () => {
      writeStateAtomic(paths.statePath, {
        ...readState(paths.statePath),
        status: 'stopping',
        updatedAt: new Date().toISOString(),
      });
    },
    spawnApp: async () => {
      spawns.push('spawned');
      return { pid: 44003 };
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'exit');
  assert.deepEqual(spawns, []);
  assert.equal(nextState.status, 'stopping');
});

test('runSentinelTick polls stopping state during long restart backoff instead of waiting full backoff', async () => {
  const now = new Date('2026-04-27T00:20:00.000Z');
  const { paths, running } = createFixture({
    appPid: 44101,
    sentinelPid: 44102,
    statePatch: {
      restartCount: 4,
      lastRestartAt: now.toISOString(),
      restartWindowStartedAt: now.toISOString(),
    },
  });
  const slept = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    now: () => now,
    appExitProvider: async () => ({ exited: true, lastExitCode: 1 }),
    backoffPollIntervalMs: 100,
    sleep: async (ms) => {
      slept.push(ms);
      writeStateAtomic(paths.statePath, {
        ...readState(paths.statePath),
        status: 'stopping',
        updatedAt: new Date().toISOString(),
      });
    },
    spawnApp: async () => {
      throw new Error('long backoff stop must exit before spawning');
    },
  });

  assert.equal(result, 'exit');
  assert.deepEqual(slept, [100]);
});

test('runSentinelTick records fatal state without restart when restart preflight fails', async () => {
  const { paths, running } = createFixture({ appPid: 45001, sentinelPid: 45002 });
  const fatalError = new Error('invalid config schema');
  fatalError.fatalStage = 'preflight';
  const spawns = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 1 }),
    sleep: async () => {},
    restartPreflight: async () => {
      throw fatalError;
    },
    spawnApp: async () => {
      spawns.push('spawned');
      return { pid: 45003 };
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'fatal');
  assert.deepEqual(spawns, []);
  assert.equal(nextState.status, 'fatal');
  assert.equal(nextState.fatalStage, 'preflight');
  assert.match(nextState.fatalReason, /invalid config schema/);
  assert.equal(nextState.lastExitCode, 1);
});

test('runSentinelTick records fatal when sentinel restart would silently recreate a missing TOTP secret', async () => {
  const { paths, running } = createFixture({ appPid: 45501, sentinelPid: 45502 });
  const utilsDir = path.join(paths.serverDir, 'dist', 'utils');
  fs.mkdirSync(utilsDir, { recursive: true });
  fs.writeFileSync(
    path.join(utilsDir, 'configStrictLoader.js'),
    `exports.loadConfigFromPathStrict = async () => ({
  server: { port: 2002 },
  twoFactor: {
    enabled: true,
    externalOnly: false,
    issuer: 'MissingSecret',
    accountName: 'admin',
  },
});\n`,
    'utf8',
  );
  assert.equal(fs.existsSync(paths.totpSecretPath), false);
  const spawns = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 1 }),
    sleep: async () => {},
    spawnApp: async () => {
      spawns.push('spawned');
      return { pid: 45503 };
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'fatal');
  assert.deepEqual(spawns, []);
  assert.equal(nextState.status, 'fatal');
  assert.equal(nextState.fatalStage, 'totp-preflight');
  assert.match(nextState.fatalReason, /missing TOTP secret/i);
});

test('runSentinelTick records fatal state and kills restart child when readiness fails', async () => {
  const { paths, running } = createFixture({ appPid: 46001, sentinelPid: 46002 });
  const killed = [];

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 1 }),
    sleep: async () => {},
    restartPreflight: async () => {},
    spawnApp: async () => ({ pid: 46003 }),
    waitForReadiness: async () => ({ ok: false, reason: 'readiness identity mismatch' }),
    killProcess: (pid) => {
      killed.push(pid);
      return true;
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'fatal');
  assert.deepEqual(killed, [46003]);
  assert.equal(nextState.status, 'fatal');
  assert.equal(nextState.fatalStage, 'app-startup');
  assert.match(nextState.fatalReason, /readiness identity mismatch/);
});

test('runSentinelTick exits when stop begins during restart readiness wait', async () => {
  const { paths, running } = createFixture({ appPid: 47001, sentinelPid: 47002 });
  let sleepCount = 0;

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 1 }),
    backoffPollIntervalMs: INITIAL_RESTART_BACKOFF_MS,
    readinessStatePollIntervalMs: 100,
    sleep: async () => {
      sleepCount += 1;
      if (sleepCount === 2) {
        writeStateAtomic(paths.statePath, {
          ...readState(paths.statePath),
          status: 'stopping',
          updatedAt: new Date().toISOString(),
        });
      }
    },
    restartPreflight: async () => {},
    spawnApp: async () => ({ pid: 47003 }),
    waitForReadiness: async () => new Promise(() => {}),
    killProcess: () => {
      throw new Error('sentinel must not kill the app when stop-client is taking over');
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'exit');
  assert.equal(nextState.status, 'stopping');
  assert.equal(nextState.appPid, 47003);
});

test('runSentinelTick exits when stop begins immediately after restart readiness succeeds', async () => {
  const { paths, running } = createFixture({ appPid: 48001, sentinelPid: 48002 });

  const result = await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 1 }),
    sleep: async () => {},
    restartPreflight: async () => {},
    spawnApp: async () => ({ pid: 48003 }),
    waitForReadiness: async ({ state }) => {
      writeStateAtomic(paths.statePath, {
        ...readState(paths.statePath),
        status: 'stopping',
        updatedAt: new Date().toISOString(),
      });
      return { ok: true, identity: state };
    },
    killProcess: () => {
      throw new Error('sentinel must not kill the app when stop-client is taking over');
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result, 'exit');
  assert.equal(nextState.status, 'stopping');
  assert.equal(nextState.appPid, 48003);
});

// REL-BGSTAB-059 (#208): an app restored with ~48 orphan tabs was still spawning shells when the
// 30 s restart wait ran out, so the sentinel killed it and the service stayed down.
test('REL-BGSTAB-059 AC-1: a restarted app gets 180 seconds to become ready by default', async () => {
  const { paths, running } = createFixture({ appPid: 59001, sentinelPid: 59002 });
  const timeouts = [];
  await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 134 }),
    sleep: async () => {},
    restartPreflight: async () => {},
    spawnApp: async () => ({ pid: 59003 }),
    waitForReadiness: async ({ state, timeoutMs }) => {
      timeouts.push(timeoutMs);
      return { ok: true, identity: state };
    },
  });
  assert.deepEqual(timeouts, [180000]);
});

test('REL-BGSTAB-059 AC-1: an explicit readinessTimeoutMs still wins', async () => {
  const { paths, running } = createFixture({ appPid: 59011, sentinelPid: 59012 });
  const timeouts = [];
  await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 134 }),
    sleep: async () => {},
    restartPreflight: async () => {},
    spawnApp: async () => ({ pid: 59013 }),
    readinessTimeoutMs: 5000,
    waitForReadiness: async ({ state, timeoutMs }) => {
      timeouts.push(timeoutMs);
      return { ok: true, identity: state };
    },
  });
  assert.deepEqual(timeouts, [5000]);
});

// REL-BGSTAB-059 AC-3 (#208 review): stop refuses a stale heartbeat; a 180 s readiness wait must
// keep the heartbeat fresh or stop is refused for most of that wait.
test('REL-BGSTAB-059 AC-3: the heartbeat stays fresh while a restarted app is coming up', async () => {
  const { paths, running } = createFixture({ appPid: 59021, sentinelPid: 59022 });
  let clock = Date.parse('2026-10-30T07:00:00.000Z');
  let polls = 0;
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  const heartbeats = [];
  await runSentinelTick({
    statePath: paths.statePath,
    startAttemptId: running.startAttemptId,
    logPath: paths.sentinelLogPath,
    appExitProvider: async () => ({ exited: true, lastExitCode: 134 }),
    now: () => new Date(clock),
    readinessStatePollIntervalMs: 1000,
    sleep: async (ms) => {
      clock += ms;
      polls += 1;
      if (polls > 3) heartbeats.push(readState(paths.statePath).heartbeatAt);
      if (polls === 40) release();
    },
    restartPreflight: async () => {},
    spawnApp: async () => ({ pid: 59023 }),
    waitForReadiness: async ({ state }) => { await ready; return { ok: true, identity: state }; },
  });
  const last = Date.parse(heartbeats.at(-1));
  assert.ok(clock - last <= 10000, `heartbeat ${heartbeats.at(-1)} is within 10 s of ${new Date(clock).toISOString()}`);
});

test('REL-BGSTAB-063 AC-7: the heartbeat is written at once after the computer slept', async () => {
  const { paths, running } = createFixture();
  const realNow = Date.now;
  let slept = 0;
  Date.now = () => realNow() + slept;
  try {
    const exited = new Promise((resolve) => {
      runSentinelLoop({
        statePath: paths.statePath,
        startAttemptId: running.startAttemptId,
        logPath: paths.sentinelLogPath,
        validateAppProcess: async () => ({ valid: true }),
        exit: resolve,
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    slept = 60_000;
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    const { heartbeatAt } = readState(paths.statePath);
    writeStateAtomic(paths.statePath, { ...running, status: 'stopping' });
    await exited;
    assert.notEqual(heartbeatAt, running.heartbeatAt);
  } finally {
    Date.now = realNow;
  }
});

// stop marks the state and has 10 s in all; a sentinel that looks only every 10 s used it up (#488).
test('REL-BGSTAB-063 AC-5: a waiting sentinel leaves soon after stop marks the daemon as stopping', async () => {
  const { paths, running } = createFixture();
  const exited = new Promise((resolve) => {
    runSentinelLoop({
      statePath: paths.statePath,
      startAttemptId: running.startAttemptId,
      logPath: paths.sentinelLogPath,
      validateAppProcess: async () => ({ valid: true }),
      exit: resolve,
    });
  });

  // A look between two heartbeats writes nothing, and a state it cannot read is left to the next heartbeat.
  fs.writeFileSync(paths.statePath, '{');
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  assert.equal(fs.readFileSync(paths.statePath, 'utf8'), '{');

  const markedAt = Date.now();
  writeStateAtomic(paths.statePath, { ...running, status: 'stopping' });
  assert.equal(await exited, 0);
  assert.ok(Date.now() - markedAt < 2_000, `left after ${Date.now() - markedAt} ms`);
  assert.equal(readState(paths.statePath).heartbeatAt, running.heartbeatAt);
});
