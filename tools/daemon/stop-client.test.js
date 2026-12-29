const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  GRACEFUL_STOP_TIMEOUT_MS,
  findListeningProcessByPort,
  parseNetstatListeningPid,
  stopDaemon,
  waitForHealthNonresponse,
} = require('./stop-client');
const { DEFAULT_HEARTBEAT_INTERVAL_MS } = require('./sentinel');
const { createRandomToken, readState, writeStateAtomic } = require('./state-store');

function createFixturePaths(prefix = 'buildergate-stop-client-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const serverDir = path.join(root, 'server');
  const serverDistDir = path.join(serverDir, 'dist');
  fs.mkdirSync(serverDistDir, { recursive: true });
  return {
    root,
    serverDir,
    serverEntry: path.join(serverDistDir, 'index.js'),
    nodeBin: process.execPath,
    configPath: path.join(root, 'config.json5'),
    runtimeDir: path.join(root, 'runtime'),
    statePath: path.join(root, 'runtime', 'buildergate.daemon.json'),
    logPath: path.join(root, 'runtime', 'buildergate-daemon.log'),
    launcherPath: path.join(root, 'BuilderGate.exe'),
    totpSecretPath: path.join(serverDir, 'data', 'totp.secret'),
    isPackaged: false,
  };
}

function createRunningState(paths, overrides = {}) {
  const now = new Date('2026-04-27T00:00:10.000Z').toISOString();
  return {
    version: '1',
    appName: 'buildergate',
    mode: 'daemon',
    status: 'running',
    appPid: 51001,
    sentinelPid: 51002,
    port: 2002,
    launcherPath: paths.launcherPath,
    serverEntryPath: paths.serverEntry,
    serverCwd: paths.serverDir,
    nodeBinPath: paths.nodeBin,
    configPath: paths.configPath,
    totpSecretPath: paths.totpSecretPath,
    shutdownToken: createRandomToken(),
    startAttemptId: createRandomToken(),
    stateGeneration: 1,
    restartCount: 0,
    lastRestartAt: null,
    lastExitCode: null,
    fatalReason: null,
    fatalStage: null,
    appProcessStartedAt: now,
    heartbeatAt: now,
    startedAt: now,
    argvHash: 'hash',
    updatedAt: now,
    ...overrides,
  };
}

function createProcessInfoProvider(state, paths) {
  return async (pid) => {
    if (pid === state.appPid) {
      return {
        pid,
        running: true,
        executablePath: state.nodeBinPath,
        commandLine: `"${state.nodeBinPath}" "${state.serverEntryPath}"`,
        cwd: state.serverCwd,
        startTime: '2026-04-27T00:00:09.500Z',
      };
    }
    if (pid === state.sentinelPid) {
      return {
        pid,
        running: true,
        executablePath: state.launcherPath,
        commandLine: `"${state.launcherPath}" --internal-sentinel --internal-sentinel-state "${paths.statePath}" --internal-sentinel-start ${state.startAttemptId}`,
        cwd: path.dirname(state.serverCwd),
        startTime: '2026-04-27T00:00:09.500Z',
      };
    }
    return { pid, running: false };
  };
}

/** /health of the app that `state` records. */
function answerHealthAs(state) {
  return async () => ({ statusCode: 200, body: { pid: state.appPid, startAttemptId: state.startAttemptId } });
}

function createShutdownSuccessBody(overrides = {}) {
  return {
    ok: true,
    workspaceFlushed: true,
    workspaceDataPath: 'C:/runtime/workspaces.json',
    workspaceLastUpdated: '2026-04-27T00:00:12.000Z',
    workspaceLastCwdCount: 1,
    workspaceTabCount: 1,
    workspaceFlushMarker: '[Shutdown] Workspace state + CWDs saved',
    sessionCleanupAttempted: 1,
    sessionCleanupCompleted: 1,
    sessionCleanupDegraded: 0,
    sessionCleanupSkippedUnverified: 0,
    remainingVerifiedDescendants: 0,
    ...overrides,
  };
}

test('stopDaemon reports daemon not running when active daemon state is absent', async () => {
  const paths = createFixturePaths('buildergate-stop-absent-');
  const result = await stopDaemon(paths, {
    killProcess: () => {
      throw new Error('not-running stop must not kill any process');
    },
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'not-running');
});

test('stopDaemon terminates a validated fatal-state port owner instead of reporting not running', async () => {
  const paths = createFixturePaths('buildergate-stop-fatal-port-owner-');
  const state = createRunningState(paths, {
    status: 'fatal',
    appPid: 52001,
    sentinelPid: 52002,
    fatalStage: 'app-startup',
    fatalReason: 'readiness identity mismatch',
  });
  writeStateAtomic(paths.statePath, state);
  const ownerPid = 62001;
  const killed = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    findPortOwnerProcess: async (port) => {
      assert.equal(port, state.port);
      return ownerPid;
    },
    processExists: (pid) => pid === ownerPid,
    processInfoProvider: async (pid) => ({
      pid,
      running: pid === ownerPid,
      executablePath: state.nodeBinPath,
      commandLine: `"${state.nodeBinPath}" "${state.serverEntryPath}"`,
      cwd: state.serverCwd,
      startTime: '2026-04-27T00:00:09.500Z',
    }),
    killProcess: (pid) => {
      killed.push(pid);
      return true;
    },
    waitForProcessExit: async (pid) => {
      assert.equal(pid, ownerPid);
      return { exited: true };
    },
    waitForHealthNonresponse: async ({ port }) => {
      assert.equal(port, state.port);
      return { stopped: true };
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'orphan-stopped');
  assert.deepEqual(killed, [ownerPid]);
  assert.equal(nextState.status, 'stopped');
  assert.equal(nextState.appPid, null);
  assert.equal(nextState.sentinelPid, null);
});

test('stopDaemon refuses fatal-state port owner cleanup when process identity does not match', async () => {
  const paths = createFixturePaths('buildergate-stop-fatal-port-owner-mismatch-');
  const state = createRunningState(paths, {
    status: 'fatal',
    appPid: 53001,
    sentinelPid: 53002,
    fatalStage: 'app-startup',
    fatalReason: 'readiness identity mismatch',
  });
  writeStateAtomic(paths.statePath, state);
  const killed = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    findPortOwnerProcess: async () => 63001,
    processExists: (pid) => pid === 63001,
    processInfoProvider: async (pid) => ({
      pid,
      running: true,
      executablePath: state.nodeBinPath,
      commandLine: `"${state.nodeBinPath}" "C:/other/server.js"`,
      cwd: state.serverCwd,
      startTime: '2026-04-27T00:00:09.500Z',
    }),
    killProcess: (pid) => {
      killed.push(pid);
      return true;
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 2);
  assert.equal(result.status, 'validation-failed');
  assert.match(result.message, /port owner/i);
  assert.deepEqual(killed, []);
  assert.equal(nextState.status, 'fatal');
});

test('stopDaemon refuses fatal-state port owner cleanup when identity is unknown', async () => {
  const paths = createFixturePaths('buildergate-stop-fatal-port-owner-unknown-');
  const state = createRunningState(paths, {
    status: 'fatal',
    appPid: 53501,
    sentinelPid: 53502,
    fatalStage: 'app-startup',
    fatalReason: 'readiness identity mismatch',
  });
  writeStateAtomic(paths.statePath, state);
  const killed = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    findPortOwnerProcess: async () => 63501,
    processExists: (pid) => pid === 63501,
    processInfoProvider: async (pid) => ({
      pid,
      running: true,
      executablePath: null,
      commandLine: null,
      cwd: null,
      startTime: null,
    }),
    killProcess: (pid) => {
      killed.push(pid);
      return true;
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 2);
  assert.equal(result.status, 'validation-failed');
  assert.match(result.message, /port owner/i);
  assert.deepEqual(killed, []);
  assert.equal(nextState.status, 'fatal');
});

test('stopDaemon recovers fatal app-startup state regardless of fatal reason when port owner validates', async () => {
  const paths = createFixturePaths('buildergate-stop-fatal-port-owner-timeout-');
  const state = createRunningState(paths, {
    status: 'fatal',
    appPid: 54001,
    sentinelPid: 54002,
    fatalStage: 'app-startup',
    fatalReason: 'readiness timeout',
  });
  writeStateAtomic(paths.statePath, state);
  const ownerPid = 64001;
  const killed = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    findPortOwnerProcess: async () => ownerPid,
    processExists: (pid) => pid === ownerPid,
    processInfoProvider: async (pid) => ({
      pid,
      running: pid === ownerPid,
      executablePath: state.nodeBinPath,
      commandLine: `"${state.nodeBinPath}" "${state.serverEntryPath}"`,
      cwd: state.serverCwd,
      startTime: '2026-04-27T00:00:09.500Z',
    }),
    killProcess: (pid) => {
      killed.push(pid);
      return true;
    },
    waitForProcessExit: async () => ({ exited: true }),
    waitForHealthNonresponse: async () => ({ stopped: true }),
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'orphan-stopped');
  assert.deepEqual(killed, [ownerPid]);
});

test('parseNetstatListeningPid extracts IPv4 and IPv6 listening PIDs for the requested port', () => {
  const output = [
    '  TCP    0.0.0.0:2222           0.0.0.0:0              LISTENING       12496',
    '  TCP    [::]:2223              [::]:0                 LISTENING       173640',
    '  TCP    127.0.0.1:2222         127.0.0.1:55555        ESTABLISHED     99999',
  ].join('\r\n');

  assert.equal(parseNetstatListeningPid(output, 2222), 12496);
  assert.equal(parseNetstatListeningPid(output, 2223), 173640);
  assert.equal(parseNetstatListeningPid(output, 2224), null);
});

test('findListeningProcessByPort uses bounded hidden netstat lookup on Windows', () => {
  let observedCall = null;
  const pid = findListeningProcessByPort(2222, {
    platform: 'win32',
    spawnSyncFn: (command, args, options) => {
      observedCall = { command, args, options };
      return {
        status: 0,
        stdout: '  TCP    127.0.0.1:2222         0.0.0.0:0              LISTENING       777\r\n',
      };
    },
  });

  assert.equal(pid, 777);
  assert.equal(observedCall.command, 'netstat');
  assert.deepEqual(observedCall.args, ['-ano']);
  assert.equal(observedCall.options.timeout, 2000);
  assert.equal(observedCall.options.windowsHide, true);
  assert.deepEqual(observedCall.options.stdio, ['ignore', 'pipe', 'ignore']);
});

test('stopDaemon default timeout is the Phase 5 fixed 10 second graceful budget', () => {
  assert.equal(GRACEFUL_STOP_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_HEARTBEAT_INTERVAL_MS, 10_000);
});

test('stopDaemon spends one 10 second budget across sentinel, shutdown, and health checks', async () => {
  const paths = createFixturePaths('buildergate-stop-single-budget-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);
  const originalNow = Date.now;
  let nowMs = 1_000_000;
  const timeouts = [];

  Date.now = () => nowMs;
  try {
    const result = await stopDaemon(paths, {
      now: new Date('2026-04-27T00:00:15.000Z'),
      processInfoProvider: createProcessInfoProvider(state, paths),
      processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
      waitForProcessExit: async (_pid, options) => {
        timeouts.push(options.timeoutMs);
        nowMs += 4_000;
        return { exited: true };
      },
      sendShutdownRequest: async ({ timeoutMs }) => {
        timeouts.push(timeoutMs);
        nowMs += 2_500;
        return { ok: true, statusCode: 200, body: createShutdownSuccessBody() };
      },
      waitForHealthNonresponse: async ({ timeoutMs }) => {
        timeouts.push(timeoutMs);
        return { stopped: true };
      },
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(timeouts, [10_000, 6_000, 3_500]);
  } finally {
    Date.now = originalNow;
  }
});

test('stopDaemon rejects stale heartbeat without killing recorded PIDs', async () => {
  const paths = createFixturePaths('buildergate-stop-stale-heartbeat-');
  const state = createRunningState(paths, { heartbeatAt: '2026-04-27T00:00:00.000Z' });
  writeStateAtomic(paths.statePath, state);
  const killed = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:20.500Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    killProcess: (pid) => killed.push(pid),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 2);
  assert.equal(result.status, 'validation-failed');
  assert.match(result.message, /heartbeat/i);
  assert.deepEqual(killed, []);
  assert.equal(nextState.status, 'running');
});

test('stopDaemon marks stopping, waits sentinel first, shuts app down internally, and records stopped', async () => {
  const paths = createFixturePaths('buildergate-stop-success-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);
  const events = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    waitForProcessExit: async (pid) => {
      events.push(`wait-exit:${pid}:${readState(paths.statePath).status}`);
      assert.equal(pid, state.sentinelPid);
      return { exited: true };
    },
    sendShutdownRequest: async ({ token }) => {
      events.push(`shutdown:${readState(paths.statePath).status}`);
      assert.equal(token, state.shutdownToken);
      return { ok: true, statusCode: 200, body: createShutdownSuccessBody({ flushed: true }) };
    },
    waitForHealthNonresponse: async () => {
      events.push('health-nonresponse');
      return { stopped: true };
    },
    killProcess: () => {
      throw new Error('successful graceful stop must not kill any process');
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.deepEqual(events, [
    `wait-exit:${state.sentinelPid}:stopping`,
    'shutdown:stopping',
    'health-nonresponse',
  ]);
  assert.equal(nextState.status, 'stopped');
  assert.equal(nextState.appPid, null);
  assert.equal(nextState.sentinelPid, null);
  assert.equal(nextState.lastExitCode, 0);
  assert.match(result.message, /Workspace state \+ CWDs saved/);
  assert.match(result.message, /Session cleanup attempted=1 completed=1 degraded=0 skippedUnverified=0 remainingVerifiedDescendants=0/);
  assert.deepEqual(result.sessionCleanupEvidence, {
    sessionCleanupAttempted: 1,
    sessionCleanupCompleted: 1,
    sessionCleanupDegraded: 0,
    sessionCleanupSkippedUnverified: 0,
    remainingVerifiedDescendants: 0,
  });
});

test('stopDaemon uses shutdown token flow when process metadata is unavailable but heartbeat is fresh', async () => {
  const paths = createFixturePaths('buildergate-stop-unknown-process-info-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);
  const events = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processInfoProvider: async (pid) => ({
      pid,
      running: true,
      executablePath: null,
      commandLine: null,
      cwd: null,
      startTime: null,
    }),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    fetchHealth: answerHealthAs(state),
    waitForProcessExit: async () => {
      events.push('sentinel-exit');
      return { exited: true };
    },
    sendShutdownRequest: async ({ token }) => {
      events.push('shutdown');
      assert.equal(token, state.shutdownToken);
      return { ok: true, statusCode: 200, body: createShutdownSuccessBody() };
    },
    waitForHealthNonresponse: async () => {
      events.push('health-nonresponse');
      return { stopped: true };
    },
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.deepEqual(events, ['sentinel-exit', 'shutdown', 'health-nonresponse']);
});

test('stopDaemon uses shutdown token flow when process metadata is unavailable and heartbeat is stale', async () => {
  const paths = createFixturePaths('buildergate-stop-unknown-process-info-stale-heartbeat-');
  const state = createRunningState(paths, { heartbeatAt: '2026-04-27T00:00:00.000Z' });
  writeStateAtomic(paths.statePath, state);
  const events = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:35.000Z'),
    processInfoProvider: async (pid) => ({
      pid,
      running: true,
      executablePath: null,
      commandLine: null,
      cwd: null,
      startTime: null,
    }),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    fetchHealth: answerHealthAs(state),
    waitForProcessExit: async () => {
      events.push('sentinel-exit');
      return { exited: true };
    },
    sendShutdownRequest: async ({ token }) => {
      events.push('shutdown');
      assert.equal(token, state.shutdownToken);
      return { ok: true, statusCode: 200, body: createShutdownSuccessBody() };
    },
    waitForHealthNonresponse: async () => {
      events.push('health-nonresponse');
      return { stopped: true };
    },
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.deepEqual(events, ['sentinel-exit', 'shutdown', 'health-nonresponse']);
});

test('stopDaemon finds a live darwin app without procfs and stops it through the shutdown token flow (#488)', async () => {
  const paths = createFixturePaths('buildergate-stop-darwin-no-procfs-');
  const state = createRunningState(paths, {
    appPid: process.pid,
    sentinelPid: process.pid,
    heartbeatAt: '2026-04-27T00:00:00.000Z',
  });
  writeStateAtomic(paths.statePath, state);
  const events = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:35.000Z'),
    platform: 'darwin',
    processExists: (pid) => pid === state.appPid,
    killProcess: () => {
      throw new Error('the test process must not be signalled');
    },
    fetchHealth: answerHealthAs(state),
    waitForProcessExit: async () => {
      events.push('sentinel-exit');
      return { exited: true };
    },
    sendShutdownRequest: async ({ token }) => {
      events.push('shutdown');
      assert.equal(token, state.shutdownToken);
      return { ok: true, statusCode: 200, body: createShutdownSuccessBody() };
    },
    waitForHealthNonresponse: async () => {
      events.push('health-nonresponse');
      return { stopped: true };
    },
  });

  assert.equal(result.status, 'stopped', result.message);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(events, ['sentinel-exit', 'shutdown', 'health-nonresponse']);
});

for (const [who, fetchHealth] of [
  ['nothing answers', async () => ({ statusCode: 0, nonresponse: true })],
  ['another server answers', async () => ({ statusCode: 200, body: { pid: 1, startAttemptId: 'other' } })],
]) {
  test(`REL-BGSTAB-063 AC-6: stop leaves the state alone when the PID is unknown and ${who}`, async () => {
    const paths = createFixturePaths('buildergate-stop-reused-app-pid-');
    const state = createRunningState(paths, { appPid: process.pid });
    writeStateAtomic(paths.statePath, state);

    const result = await stopDaemon(paths, {
      platform: 'darwin',
      processExists: (pid) => pid === state.appPid,
      fetchHealth,
      sendShutdownRequest: async () => {
        throw new Error('an unconfirmed PID must not be asked to shut down');
      },
      killProcess: () => {
        throw new Error('an unconfirmed PID must not be signalled');
      },
    });

    assert.equal(result.exitCode, 2);
    assert.equal(result.status, 'validation-failed');
    assert.deepEqual(readState(paths.statePath), state, 'a later start still sees a stale running state');
  });
}

test('REL-BGSTAB-063 AC-6: a resumed stop does not signal a sentinel PID it cannot identify', async () => {
  const paths = createFixturePaths('buildergate-stop-reused-sentinel-pid-');
  const state = createRunningState(paths, { status: 'stopping', appPid: process.pid, sentinelPid: process.ppid });
  writeStateAtomic(paths.statePath, state);

  const result = await stopDaemon(paths, {
    platform: 'darwin',
    processExists: () => true,
    waitForProcessExit: async () => ({ exited: false, reason: 'timeout' }),
    sendShutdownRequest: async () => ({ ok: true, statusCode: 200, body: createShutdownSuccessBody() }),
    waitForHealthNonresponse: async () => ({ stopped: true }),
    killProcess: () => {
      throw new Error('an unidentified PID must not be signalled');
    },
  });

  assert.equal(result.exitCode, 0, result.message);
  assert.match(result.message, new RegExp(`WARNING: sentinel PID ${process.ppid} was not terminated`));
  assert.equal(readState(paths.statePath).status, 'stopped');
});

test('stopDaemon requires health nonresponse after internal shutdown response', async () => {
  const paths = createFixturePaths('buildergate-stop-health-required-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    waitForProcessExit: async () => ({ exited: true }),
    sendShutdownRequest: async () => ({ ok: true, statusCode: 200, body: createShutdownSuccessBody() }),
    waitForHealthNonresponse: async () => ({ stopped: false, reason: 'health still responds' }),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 1);
  assert.equal(result.status, 'graceful-failure');
  assert.match(result.message, /health still responds/);
  assert.equal(nextState.status, 'stopping');
});

test('stopDaemon marks stopped when app exits before internal shutdown can be requested', async () => {
  const paths = createFixturePaths('buildergate-stop-app-exited-before-shutdown-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: () => false,
    waitForProcessExit: async () => ({ exited: true }),
    sendShutdownRequest: async () => {
      throw new Error('shutdown route must not be called once the app process has already exited');
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.match(result.message, /already exited/i);
  assert.equal(nextState.status, 'stopped');
});

test('stopDaemon marks stopping before waiting sentinel when running state has no app process', async () => {
  const paths = createFixturePaths('buildergate-stop-running-state-app-gone-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);
  const events = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processExists: (pid) => pid === state.sentinelPid,
    waitForProcessExit: async (pid) => {
      events.push(`wait-exit:${pid}:${readState(paths.statePath).status}`);
      return { exited: true };
    },
    validateAppProcess: async () => {
      throw new Error('app-gone state must be handled before app validation');
    },
    sendShutdownRequest: async () => {
      throw new Error('shutdown route must not be called for an already exited app');
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.deepEqual(events, [`wait-exit:${state.sentinelPid}:stopping`]);
  assert.equal(nextState.status, 'stopped');
});

test('stopDaemon rejects successful HTTP shutdown response without workspace flush evidence', async () => {
  const paths = createFixturePaths('buildergate-stop-missing-flush-evidence-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    waitForProcessExit: async () => ({ exited: true }),
    sendShutdownRequest: async () => ({ ok: true, statusCode: 200, body: { ok: true } }),
    waitForHealthNonresponse: async () => {
      throw new Error('health check must not run without flush evidence');
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 1);
  assert.equal(result.status, 'graceful-failure');
  assert.match(result.message, /flush evidence/i);
  assert.equal(nextState.status, 'stopping');
});

test('stopDaemon rejects successful HTTP shutdown response without session cleanup evidence', async () => {
  const paths = createFixturePaths('buildergate-stop-missing-session-evidence-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);
  const body = createShutdownSuccessBody();
  delete body.sessionCleanupAttempted;
  let healthChecked = false;

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    waitForProcessExit: async () => ({ exited: true }),
    sendShutdownRequest: async () => ({ ok: true, statusCode: 200, body }),
    waitForHealthNonresponse: async () => {
      healthChecked = true;
      throw new Error('health check must not run without session cleanup evidence');
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 1);
  assert.equal(result.status, 'graceful-failure');
  assert.match(result.message, /session cleanup evidence/i);
  assert.equal(healthChecked, false);
  assert.equal(nextState.status, 'stopping');
});

test('stopDaemon rejects malformed shutdown session cleanup evidence before health check', async () => {
  const cases = [
    {
      name: 'negative-attempted',
      body: createShutdownSuccessBody({ sessionCleanupAttempted: -1 }),
      expected: /sessionCleanupAttempted is missing or invalid/,
    },
    {
      name: 'fractional-completed',
      body: createShutdownSuccessBody({ sessionCleanupCompleted: 0.5 }),
      expected: /sessionCleanupCompleted is missing or invalid/,
    },
    {
      name: 'over-accounted',
      body: createShutdownSuccessBody({
        sessionCleanupAttempted: 1,
        sessionCleanupCompleted: 1,
        sessionCleanupDegraded: 1,
      }),
      expected: /exceeds attempted/,
    },
  ];

  for (const testCase of cases) {
    const paths = createFixturePaths(`buildergate-stop-malformed-session-${testCase.name}-`);
    const state = createRunningState(paths);
    writeStateAtomic(paths.statePath, state);
    let healthChecked = false;

    const result = await stopDaemon(paths, {
      now: new Date('2026-04-27T00:00:15.000Z'),
      processInfoProvider: createProcessInfoProvider(state, paths),
      processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
      waitForProcessExit: async () => ({ exited: true }),
      sendShutdownRequest: async () => ({ ok: true, statusCode: 200, body: testCase.body }),
      waitForHealthNonresponse: async () => {
        healthChecked = true;
        throw new Error('health check must not run with malformed session cleanup evidence');
      },
    });
    const nextState = readState(paths.statePath);

    assert.equal(result.exitCode, 1);
    assert.equal(result.status, 'graceful-failure');
    assert.match(result.message, testCase.expected);
    assert.equal(healthChecked, false);
    assert.equal(nextState.status, 'stopping');
  }
});

test('stopDaemon fails graceful stop when verified descendants remain', async () => {
  const paths = createFixturePaths('buildergate-stop-remaining-verified-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);
  const killed = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    waitForProcessExit: async () => ({ exited: true }),
    sendShutdownRequest: async () => ({
      ok: true,
      statusCode: 200,
      body: createShutdownSuccessBody({ remainingVerifiedDescendants: 2 }),
    }),
    waitForHealthNonresponse: async () => {
      throw new Error('health check must not run after verified descendant failure');
    },
    killProcess: (pid) => killed.push(pid),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 1);
  assert.equal(result.status, 'graceful-failure');
  assert.match(result.message, /remaining verified descendants/i);
  assert.deepEqual(killed, []);
  assert.equal(nextState.status, 'stopping');
});

test('stopDaemon warns by default when cleanup is degraded or skipped unverified', async () => {
  const paths = createFixturePaths('buildergate-stop-session-warning-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    waitForProcessExit: async () => ({ exited: true }),
    sendShutdownRequest: async () => ({
      ok: true,
      statusCode: 200,
      body: createShutdownSuccessBody({
        sessionCleanupAttempted: 3,
        sessionCleanupCompleted: 1,
        sessionCleanupDegraded: 1,
        sessionCleanupSkippedUnverified: 1,
      }),
    }),
    waitForHealthNonresponse: async () => ({ stopped: true }),
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.deepEqual(result.sessionCleanupWarnings, [
    'session cleanup degraded=1',
    'session cleanup skipped-unverified=1',
  ]);
  assert.match(result.message, /WARNING: session cleanup degraded=1/);
  assert.match(result.message, /WARNING: session cleanup skipped-unverified=1/);
});

test('stopDaemon fails strict session cleanup validation on degraded or skipped cleanup', async () => {
  const paths = createFixturePaths('buildergate-stop-session-strict-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    strictSessionCleanupEvidence: true,
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    waitForProcessExit: async () => ({ exited: true }),
    sendShutdownRequest: async () => ({
      ok: true,
      statusCode: 200,
      body: createShutdownSuccessBody({
        sessionCleanupAttempted: 2,
        sessionCleanupCompleted: 0,
        sessionCleanupDegraded: 1,
        sessionCleanupSkippedUnverified: 1,
      }),
    }),
    waitForHealthNonresponse: async () => {
      throw new Error('health check must not run after strict session cleanup failure');
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 1);
  assert.equal(result.status, 'graceful-failure');
  assert.match(result.message, /strict session cleanup evidence failed/i);
  assert.equal(nextState.status, 'stopping');
});

test('waitForHealthNonresponse treats non-200 health responses as graceful failure, not stopped', async () => {
  const result = await waitForHealthNonresponse({
    port: 2002,
    timeoutMs: 10,
    intervalMs: 1,
    fetchHealth: async () => ({ ok: false, statusCode: 500, body: { status: 'error' } }),
  });

  assert.equal(result.stopped, false);
  assert.match(result.reason, /HTTP 500/);
});

test('stopDaemon resumes a previous stopping state instead of reporting not-running', async () => {
  const paths = createFixturePaths('buildergate-stop-resume-stopping-');
  const state = createRunningState(paths, { status: 'stopping' });
  writeStateAtomic(paths.statePath, state);

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:35.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    waitForProcessExit: async (pid) => {
      assert.equal(pid, state.sentinelPid);
      return { exited: true };
    },
    sendShutdownRequest: async () => ({ ok: true, statusCode: 200, body: createShutdownSuccessBody() }),
    waitForHealthNonresponse: async () => ({ stopped: true }),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.equal(nextState.status, 'stopped');
});

test('stopDaemon resumes a previous stopping state after sentinel already exited while app is still alive', async () => {
  const paths = createFixturePaths('buildergate-stop-resume-app-only-');
  const state = createRunningState(paths, { status: 'stopping' });
  writeStateAtomic(paths.statePath, state);
  const events = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:35.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid,
    waitForProcessExit: async () => {
      throw new Error('sentinel already exited; stop resume must not wait for it');
    },
    sendShutdownRequest: async ({ token }) => {
      events.push(`shutdown:${readState(paths.statePath).status}`);
      assert.equal(token, state.shutdownToken);
      return { ok: true, statusCode: 200, body: createShutdownSuccessBody() };
    },
    waitForHealthNonresponse: async () => {
      events.push('health-nonresponse');
      return { stopped: true };
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.deepEqual(events, ['shutdown:stopping', 'health-nonresponse']);
  assert.equal(nextState.status, 'stopped');
  assert.equal(nextState.appPid, null);
  assert.equal(nextState.sentinelPid, null);
});

test('stopDaemon resumes stopping state by shutting down app and terminating stuck sentinel PID', async () => {
  const paths = createFixturePaths('buildergate-stop-resume-stuck-sentinel-');
  const state = createRunningState(paths, { status: 'stopping' });
  writeStateAtomic(paths.statePath, state);
  const events = [];
  const killed = [];
  let appAlive = true;
  let sentinelAlive = true;

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:35.000Z'),
    resumingSentinelGraceTimeoutMs: 50,
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => (
      (pid === state.appPid && appAlive)
      || (pid === state.sentinelPid && sentinelAlive)
    ),
    waitForProcessExit: async (pid) => {
      events.push(`wait:${pid}`);
      if (pid === state.sentinelPid && sentinelAlive) {
        return { exited: false, reason: 'sentinel tick is blocked' };
      }
      return { exited: true };
    },
    sendShutdownRequest: async () => {
      events.push('shutdown');
      return { ok: true, statusCode: 200, body: createShutdownSuccessBody() };
    },
    waitForHealthNonresponse: async () => {
      events.push('health-nonresponse');
      appAlive = false;
      return { stopped: true };
    },
    killProcess: (pid) => {
      killed.push(pid);
      if (pid === state.sentinelPid) {
        sentinelAlive = false;
      }
      return true;
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.deepEqual(killed, [state.sentinelPid]);
  assert.deepEqual(events, [`wait:${state.sentinelPid}`, 'shutdown', 'health-nonresponse', `wait:${state.sentinelPid}`]);
  assert.match(result.message, /WARNING: sentinel did not exit before app shutdown/);
  assert.match(result.message, /WARNING: terminated stuck sentinel PID/);
  assert.equal(nextState.status, 'stopped');
  assert.equal(nextState.appPid, null);
  assert.equal(nextState.sentinelPid, null);
});

test('stopDaemon recovers a previous stopping state after app and sentinel already exited', async () => {
  const paths = createFixturePaths('buildergate-stop-resume-already-exited-');
  const state = createRunningState(paths, { status: 'stopping' });
  writeStateAtomic(paths.statePath, state);

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:35.000Z'),
    processExists: () => false,
    validateAppProcess: async () => {
      throw new Error('already-exited stopping state must be recovered before app validation');
    },
    sendShutdownRequest: async () => {
      throw new Error('already-exited stopping state must not call shutdown');
    },
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stopped');
  assert.match(result.message, /already exited/i);
  assert.equal(nextState.status, 'stopped');
});

for (const statusCode of [401, 403, 404, 500]) {
  test(`stopDaemon reports HTTP ${statusCode} internal shutdown failure without stopped state`, async () => {
    const paths = createFixturePaths(`buildergate-stop-shutdown-${statusCode}-`);
    const state = createRunningState(paths);
    writeStateAtomic(paths.statePath, state);

    const result = await stopDaemon(paths, {
      now: new Date('2026-04-27T00:00:15.000Z'),
      processInfoProvider: createProcessInfoProvider(state, paths),
      processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
      waitForProcessExit: async () => ({ exited: true }),
      sendShutdownRequest: async () => ({
        ok: false,
        statusCode,
        body: { error: { message: `HTTP ${statusCode}` } },
      }),
    });
    const nextState = readState(paths.statePath);

    assert.equal(result.exitCode, 1);
    assert.equal(result.status, 'graceful-failure');
    assert.match(result.message, new RegExp(String(statusCode)));
    assert.equal(nextState.status, 'stopping');
  });
}

test('stopDaemon reports sentinel timeout as graceful failure without kill fallback', async () => {
  const paths = createFixturePaths('buildergate-stop-sentinel-timeout-');
  const state = createRunningState(paths);
  writeStateAtomic(paths.statePath, state);
  const killed = [];

  const result = await stopDaemon(paths, {
    now: new Date('2026-04-27T00:00:15.000Z'),
    processInfoProvider: createProcessInfoProvider(state, paths),
    processExists: (pid) => pid === state.appPid || pid === state.sentinelPid,
    waitForProcessExit: async () => ({ exited: false, reason: 'timeout' }),
    killProcess: (pid) => killed.push(pid),
  });
  const nextState = readState(paths.statePath);

  assert.equal(result.exitCode, 1);
  assert.equal(result.status, 'graceful-failure');
  assert.match(result.message, /timeout/i);
  assert.deepEqual(killed, []);
  assert.equal(nextState.status, 'stopping');
});
