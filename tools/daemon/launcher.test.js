const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  createDaemonRuntimeEnv,
  createDaemonAppLaunchOptions,
  createLaunchContract,
  createForegroundLaunchOptions,
  createRuntimeEnv,
  createSentinelLaunchOptions,
  createWindowsStartProcessCommand,
  PKG_EXECPATH_KEY,
  PKG_EXECPATH_NEUTRAL_VALUE,
  startDaemon,
  startForeground,
  withPkgExecPathClearedForSpawn,
} = require('./launcher');
const { waitForReadiness } = require('./readiness');
const { createRandomToken, readState, writeStateAtomic } = require('./state-store');

function createFixturePaths(prefix = 'buildergate-foreground-launcher-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const serverDir = path.join(root, 'server');
  const serverDistDir = path.join(serverDir, 'dist');
  fs.mkdirSync(serverDistDir, { recursive: true });

  return {
    root,
    serverDir,
    serverCwd: serverDir,
    serverEntry: path.join(serverDistDir, 'index.js'),
    nodeBin: process.execPath,
    configPath: path.join(root, 'config.json5'),
    runtimeDir: path.join(root, 'runtime'),
    statePath: path.join(root, 'runtime', 'buildergate.daemon.json'),
    logPath: path.join(root, 'runtime', 'buildergate-daemon.log'),
    sentinelLogPath: path.join(root, 'runtime', 'buildergate-sentinel.log'),
    launcherPath: path.join(root, 'BuilderGate.exe'),
    totpSecretPath: path.join(serverDir, 'data', 'totp.secret'),
    webDir: path.join(serverDistDir, 'public'),
    shellIntegrationDir: path.join(serverDistDir, 'shell-integration'),
    isPackaged: false,
  };
}

test('createRuntimeEnv passes foreground-safe app env without daemon-only identity values', () => {
  const paths = createFixturePaths();
  const env = createRuntimeEnv(2002, ['127.0.0.1'], {
    PATH: process.env.PATH ?? '',
    BUILDERGATE_SUPPRESS_TOTP_QR: '1',
    BUILDERGATE_SHUTDOWN_TOKEN: 'leaked-token',
    BUILDERGATE_DAEMON_START_ID: 'leaked-start-id',
    BUILDERGATE_DAEMON_STATE_PATH: paths.statePath,
    BUILDERGATE_INTERNAL_MODE: 'app',
    pkg_execpath: paths.launcherPath,
  }, paths);

  assert.equal(env.NODE_ENV, 'production');
  assert.equal(env.PORT, '2002');
  assert.equal(env.BUILDERGATE_CONFIG_PATH, paths.configPath);
  assert.equal(env.BUILDERGATE_ROOT, paths.root);
  assert.equal(env.BUILDERGATE_RUNTIME_ROOT, paths.root);
  assert.equal(env.BUILDERGATE_SERVER_ROOT, paths.serverCwd);
  assert.equal(env.BUILDERGATE_WEB_ROOT, paths.webDir);
  assert.equal(env.BUILDERGATE_SHELL_INTEGRATION_ROOT, paths.shellIntegrationDir);
  assert.equal(env.BUILDERGATE_BOOTSTRAP_ALLOWED_IPS, '127.0.0.1');
  assert.equal(env.BUILDERGATE_TOTP_SECRET_PATH, paths.totpSecretPath);
  assert.equal(env.BUILDERGATE_SUPPRESS_TOTP_QR, undefined);
  assert.equal(env.BUILDERGATE_SHUTDOWN_TOKEN, undefined);
  assert.equal(env.BUILDERGATE_DAEMON_START_ID, undefined);
  assert.equal(env.BUILDERGATE_DAEMON_STATE_PATH, undefined);
  assert.equal(env.BUILDERGATE_INTERNAL_MODE, undefined);
  assert.equal(env[PKG_EXECPATH_KEY], PKG_EXECPATH_NEUTRAL_VALUE);
  assert.equal(env.pkg_execpath, undefined);
});

test('createForegroundLaunchOptions inherits stdio and never creates active daemon state', () => {
  const paths = createFixturePaths();
  const launch = createForegroundLaunchOptions(2002, ['127.0.0.1'], paths);

  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.args, [paths.serverEntry]);
  assert.equal(launch.options.cwd, paths.serverDir);
  assert.equal(launch.options.stdio, 'inherit');
  assert.equal(launch.options.shell, false);
  assert.equal(fs.existsSync(paths.statePath), false);
});

test('withPkgExecPathClearedForSpawn leaves parent pkg bootstrap env untouched outside packaged parent', () => {
  const previousValue = process.env[PKG_EXECPATH_KEY];
  process.env[PKG_EXECPATH_KEY] = path.join('C:', 'buildergate', 'BuilderGate.exe');
  try {
    let observedValue = 'not-called';
    const result = withPkgExecPathClearedForSpawn({ [PKG_EXECPATH_KEY]: PKG_EXECPATH_NEUTRAL_VALUE }, () => {
      observedValue = process.env[PKG_EXECPATH_KEY];
      return 'spawned';
    });

    assert.equal(result, 'spawned');
    assert.equal(observedValue, path.join('C:', 'buildergate', 'BuilderGate.exe'));
    assert.equal(process.env[PKG_EXECPATH_KEY], path.join('C:', 'buildergate', 'BuilderGate.exe'));
  } finally {
    if (previousValue === undefined) {
      delete process.env[PKG_EXECPATH_KEY];
    } else {
      process.env[PKG_EXECPATH_KEY] = previousValue;
    }
  }
});

test('withPkgExecPathClearedForSpawn temporarily neutralizes parent pkg bootstrap env in packaged parent', () => {
  const previousValue = process.env[PKG_EXECPATH_KEY];
  process.env[PKG_EXECPATH_KEY] = path.join('C:', 'buildergate', 'BuilderGate.exe');
  try {
    let observedValue = 'not-called';
    const result = withPkgExecPathClearedForSpawn(
      { [PKG_EXECPATH_KEY]: PKG_EXECPATH_NEUTRAL_VALUE },
      () => {
        observedValue = process.env[PKG_EXECPATH_KEY];
        return 'spawned';
      },
      { isPackagedParent: true },
    );

    assert.equal(result, 'spawned');
    assert.equal(observedValue, PKG_EXECPATH_NEUTRAL_VALUE);
    assert.equal(process.env[PKG_EXECPATH_KEY], path.join('C:', 'buildergate', 'BuilderGate.exe'));
  } finally {
    if (previousValue === undefined) {
      delete process.env[PKG_EXECPATH_KEY];
    } else {
      process.env[PKG_EXECPATH_KEY] = previousValue;
    }
  }
});

test('createForegroundLaunchOptions uses the same executable in packaged runtime', () => {
  const paths = createFixturePaths('buildergate-foreground-packaged-self-');
  paths.isPackaged = true;
  paths.serverCwd = paths.root;
  paths.nodeBin = paths.launcherPath;
  paths.webDir = path.join(paths.root, 'web');
  paths.shellIntegrationDir = path.join(paths.root, 'shell-integration');

  const launch = createForegroundLaunchOptions(2002, [], paths);

  assert.equal(launch.command, paths.launcherPath);
  assert.deepEqual(launch.args, []);
  assert.equal(launch.options.cwd, paths.root);
  assert.equal(launch.options.env.BUILDERGATE_INTERNAL_MODE, 'app');
  assert.equal(launch.options.env.BUILDERGATE_WEB_ROOT, paths.webDir);
  assert.equal(launch.options.env.BUILDERGATE_SHELL_INTEGRATION_ROOT, paths.shellIntegrationDir);
});

test('startForeground propagates app child exit code and leaves daemon state absent', async () => {
  const paths = createFixturePaths('buildergate-foreground-exit-code-');
  fs.writeFileSync(paths.serverEntry, 'process.exit(7);\n', 'utf8');

  const exitCode = await startForeground(2002, 'test', [], paths);

  assert.equal(exitCode, 7);
  assert.equal(fs.existsSync(paths.statePath), false);
});

test('startForeground forwards SIGTERM to app child and waits for graceful exit', async () => {
  const paths = createFixturePaths('buildergate-foreground-sigterm-forward-');
  const fakeProcess = new EventEmitter();
  const fakeChild = new EventEmitter();
  let forwardedSignal = null;

  fakeChild.kill = (signal) => {
    forwardedSignal = signal;
    process.nextTick(() => fakeChild.emit('exit', 0, null));
    return true;
  };

  const exitPromise = startForeground(2002, 'test', [], paths, {
    processObject: fakeProcess,
    signalForwardTimeoutMs: 100,
    spawnProcess: () => fakeChild,
  });

  assert.equal(fakeProcess.listenerCount('SIGTERM'), 1);
  fakeProcess.emit('SIGTERM');

  const exitCode = await exitPromise;
  assert.equal(forwardedSignal, 'SIGTERM');
  assert.equal(exitCode, 0);
  assert.equal(fakeProcess.listenerCount('SIGTERM'), 0);
  assert.equal(fakeProcess.listenerCount('SIGINT'), 0);
  assert.equal(fs.existsSync(paths.statePath), false);
});

test('createDaemonRuntimeEnv passes daemon identity and shutdown contract to app child', () => {
  const paths = createFixturePaths('buildergate-daemon-env-');
  const state = {
    shutdownToken: createRandomToken(),
    startAttemptId: createRandomToken(),
    stateGeneration: 3,
  };

  const env = createDaemonRuntimeEnv(2002, ['127.0.0.1'], state, {
    PATH: process.env.PATH ?? '',
    [PKG_EXECPATH_KEY]: paths.launcherPath,
  }, paths);

  assert.equal(env.NODE_ENV, 'production');
  assert.equal(env.PORT, '2002');
  assert.equal(env.BUILDERGATE_CONFIG_PATH, paths.configPath);
  assert.equal(env.BUILDERGATE_ROOT, paths.root);
  assert.equal(env.BUILDERGATE_RUNTIME_ROOT, paths.root);
  assert.equal(env.BUILDERGATE_SERVER_ROOT, paths.serverCwd);
  assert.equal(env.BUILDERGATE_WEB_ROOT, paths.webDir);
  assert.equal(env.BUILDERGATE_SHELL_INTEGRATION_ROOT, paths.shellIntegrationDir);
  assert.equal(env.BUILDERGATE_TOTP_SECRET_PATH, paths.totpSecretPath);
  assert.equal(env.BUILDERGATE_SUPPRESS_TOTP_QR, '1');
  assert.equal(env.BUILDERGATE_BOOTSTRAP_ALLOWED_IPS, '127.0.0.1');
  assert.equal(env.BUILDERGATE_INTERNAL_MODE, 'app');
  assert.equal(env.BUILDERGATE_SHUTDOWN_TOKEN, state.shutdownToken);
  assert.equal(env.BUILDERGATE_DAEMON_START_ID, state.startAttemptId);
  assert.equal(env.BUILDERGATE_DAEMON_STATE_PATH, paths.statePath);
  assert.equal(env.BUILDERGATE_DAEMON_STATE_GENERATION, '3');
  assert.equal(env[PKG_EXECPATH_KEY], PKG_EXECPATH_NEUTRAL_VALUE);
});

test('createDaemonAppLaunchOptions uses same executable for packaged daemon app child', () => {
  const paths = createFixturePaths('buildergate-daemon-packaged-app-self-');
  paths.isPackaged = true;
  paths.serverCwd = paths.root;
  paths.nodeBin = paths.launcherPath;
  paths.webDir = path.join(paths.root, 'web');
  paths.shellIntegrationDir = path.join(paths.root, 'shell-integration');
  const state = {
    shutdownToken: createRandomToken(),
    startAttemptId: createRandomToken(),
    stateGeneration: 1,
  };

  const launch = createDaemonAppLaunchOptions(2002, [], state, paths);

  assert.equal(launch.command, paths.launcherPath);
  assert.deepEqual(launch.args, []);
  assert.equal(launch.options.detached, true);
  assert.equal(launch.options.windowsHide, true);
  assert.equal(launch.options.cwd, paths.root);
  assert.equal(launch.options.env.BUILDERGATE_INTERNAL_MODE, 'app');
});

test('createWindowsStartProcessCommand clears pkg bootstrap env and returns actual child pid', () => {
  const paths = createFixturePaths('buildergate-windows-start-process-');
  paths.isPackaged = true;
  paths.serverCwd = paths.root;
  paths.nodeBin = paths.launcherPath;
  paths.webDir = path.join(paths.root, 'web');
  paths.shellIntegrationDir = path.join(paths.root, 'shell-integration');
  const state = {
    shutdownToken: createRandomToken(),
    startAttemptId: createRandomToken(),
    stateGeneration: 1,
  };
  const launch = createDaemonAppLaunchOptions(2002, [], state, paths);
  const command = createWindowsStartProcessCommand(launch);

  assert.match(command, /Start-Process/);
  assert.match(command, /PKG_EXECPATH/);
  assert.match(command, /-PassThru/);
  assert.doesNotMatch(command, /ArgumentList/);
  assert.doesNotMatch(command, /--internal-app/);
  assert.doesNotMatch(command, /RedirectStandard/);
});

test('createSentinelLaunchOptions uses same executable and env internal sentinel mode in packaged runtime', () => {
  const paths = createFixturePaths('buildergate-daemon-packaged-sentinel-');
  paths.isPackaged = true;
  paths.nodeBin = paths.launcherPath;
  paths.serverCwd = paths.root;
  paths.webDir = path.join(paths.root, 'web');
  paths.shellIntegrationDir = path.join(paths.root, 'shell-integration');
  paths.statePath = path.join(paths.root, 'runtime with spaces', 'buildergate.daemon.json');
  const state = {
    startAttemptId: createRandomToken(),
    stateGeneration: 1,
  };

  const launch = createSentinelLaunchOptions(state, paths, {
    baseEnv: {
      PATH: process.env.PATH ?? '',
      [PKG_EXECPATH_KEY]: paths.launcherPath,
    },
  });

  assert.equal(launch.command, paths.launcherPath);
  assert.deepEqual(launch.args, []);
  assert.equal(launch.options.detached, true);
  assert.equal(launch.options.windowsHide, true);
  assert.equal(launch.logPath, paths.sentinelLogPath);
  assert.equal(launch.options.env.BUILDERGATE_INTERNAL_MODE, 'sentinel');
  assert.equal(launch.options.env.BUILDERGATE_DAEMON_STATE_PATH, paths.statePath);
  assert.equal(launch.options.env.BUILDERGATE_DAEMON_LOG_PATH, paths.sentinelLogPath);
  assert.equal(launch.options.env[PKG_EXECPATH_KEY], PKG_EXECPATH_NEUTRAL_VALUE);

  const command = createWindowsStartProcessCommand(launch);
  assert.equal(command.includes(paths.statePath), false);
  assert.doesNotMatch(command, /ArgumentList/);
  assert.doesNotMatch(command, /--internal-sentinel/);
  assert.doesNotMatch(command, /--internal-sentinel-state/);
});

test('startDaemon spawns detached app and sentinel, writes running state, and waits for identity readiness', async () => {
  const paths = createFixturePaths('buildergate-daemon-start-');
  const spawns = [];

  const exitCode = await startDaemon(2002, 'cli', ['127.0.0.1'], paths, {
    spawnDetached: (launch) => {
      spawns.push(launch);
      return { pid: spawns.length === 1 ? 32001 : 32002 };
    },
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => false,
  });

  assert.equal(exitCode, 0);
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[0].args, [paths.serverEntry]);
  assert.equal(spawns[0].options.cwd, paths.serverDir);
  assert.equal(spawns[0].options.detached, true);
  assert.equal(spawns[0].options.windowsHide, true);
  assert.equal(spawns[0].options.env.BUILDERGATE_INTERNAL_MODE, 'app');
  assert.equal(spawns[0].options.env.BUILDERGATE_SUPPRESS_TOTP_QR, '1');
  assert.equal(spawns[0].options.env.BUILDERGATE_BOOTSTRAP_ALLOWED_IPS, '127.0.0.1');
  assert.equal(spawns[1].args.includes('--internal-sentinel'), true);
  assert.equal(spawns[1].options.detached, true);
  assert.equal(spawns[1].options.windowsHide, true);
  assert.equal(spawns[1].options.env.BUILDERGATE_INTERNAL_MODE, 'sentinel');

  const state = readState(paths.statePath);
  assert.equal(state.status, 'running');
  assert.equal(state.appPid, 32001);
  assert.equal(state.sentinelPid, 32002);
  assert.equal(state.port, 2002);
  assert.equal(state.configPath, paths.configPath);
  assert.equal(Buffer.from(state.shutdownToken, 'base64url').length, 32);
});

test('startDaemon runs TOTP daemon preflight before spawning app and sentinel children', async () => {
  const paths = createFixturePaths('buildergate-daemon-preflight-order-');
  const events = [];
  const spawnPids = [32101, 32102];

  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    daemonPreflight: async ({ paths: receivedPaths, state }) => {
      assert.equal(receivedPaths, paths);
      assert.equal(state.status, 'starting');
      events.push('preflight');
    },
    spawnDetached: (launch) => {
      events.push(launch.role);
      return { pid: spawnPids.shift() };
    },
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => false,
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(events, ['preflight', 'app', 'sentinel']);
});

test('startDaemon records TOTP preflight failure without spawning or killing children', async () => {
  const paths = createFixturePaths('buildergate-daemon-preflight-failure-');
  const killed = [];
  const spawns = [];

  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    daemonPreflight: async () => {
      throw new Error('TOTP preflight failed');
    },
    spawnDetached: (launch) => {
      spawns.push(launch);
      return { pid: 32201 };
    },
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => false,
    killProcess: (pid) => killed.push(pid),
  });
  const state = readState(paths.statePath);

  assert.equal(exitCode, 1);
  assert.deepEqual(spawns, []);
  assert.deepEqual(killed, []);
  assert.equal(state.status, 'fatal');
  assert.equal(state.fatalStage, 'totp-preflight');
  assert.match(state.fatalReason, /TOTP preflight failed/);
  assert.equal(state.appPid, null);
  assert.equal(state.sentinelPid, null);
});

test('startDaemon treats identical active state as idempotent without replacing child processes', async () => {
  const paths = createFixturePaths('buildergate-daemon-idempotent-');
  const spawnPids = [33001, 33002];
  await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => ({ pid: spawnPids.shift() }),
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => false,
  });
  const originalState = readState(paths.statePath);

  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => {
      throw new Error('idempotent start must not spawn new children');
    },
    waitForReadiness: async ({ state }) => ({ ok: state.appPid === originalState.appPid }),
    processExists: () => true,
  });
  const nextState = readState(paths.statePath);

  assert.equal(exitCode, 0);
  assert.equal(nextState.appPid, originalState.appPid);
  assert.equal(nextState.sentinelPid, originalState.sentinelPid);
  assert.equal(nextState.startAttemptId, originalState.startAttemptId);
});

test('startDaemon rejects reset-password style fresh-start requests while an active daemon exists', async () => {
  const paths = createFixturePaths('buildergate-daemon-active-reset-');
  const spawnPids = [33101, 33102];
  await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => ({ pid: spawnPids.shift() }),
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => false,
  });

  let beforeSpawnCalled = false;
  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    beforeSpawn: () => {
      beforeSpawnCalled = true;
    },
    requiresFreshStart: true,
    freshStartReason: '--reset-password requires a new daemon process',
    spawnDetached: () => {
      throw new Error('active daemon reset must not spawn new children');
    },
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => true,
  });

  assert.equal(exitCode, 2);
  assert.equal(beforeSpawnCalled, false);
});

test('startDaemon treats reused running PIDs as stale when health identity does not match', async () => {
  const paths = createFixturePaths('buildergate-daemon-pid-reuse-same-contract-');
  const runningContract = createLaunchContract({ port: 2002, bootstrapAllowedIps: [], paths });
  const now = new Date().toISOString();
  writeStateAtomic(paths.statePath, {
    version: '1',
    appName: 'buildergate',
    mode: 'daemon',
    status: 'running',
    appPid: 37001,
    sentinelPid: 37002,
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
    argvHash: runningContract.argvHash,
    updatedAt: now,
  });

  const spawnPids = [37011, 37012];
  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => ({ pid: spawnPids.shift() }),
    waitForReadiness: async ({ state }) => (
      state.appPid === 37011
        ? { ok: true, identity: state }
        : { ok: false, reason: 'identity mismatch' }
    ),
    processExists: () => true,
  });
  const state = readState(paths.statePath);

  assert.equal(exitCode, 0);
  assert.equal(state.appPid, 37011);
  assert.equal(state.sentinelPid, 37012);
  assert.equal(state.stateGeneration, 2);
});

test('startDaemon does not report conflict for reused PIDs with mismatched health identity', async () => {
  const paths = createFixturePaths('buildergate-daemon-pid-reuse-different-contract-');
  const runningContract = createLaunchContract({ port: 2002, bootstrapAllowedIps: [], paths });
  const now = new Date().toISOString();
  writeStateAtomic(paths.statePath, {
    version: '1',
    appName: 'buildergate',
    mode: 'daemon',
    status: 'running',
    appPid: 37101,
    sentinelPid: 37102,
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
    argvHash: runningContract.argvHash,
    updatedAt: now,
  });

  const spawnPids = [37111, 37112];
  const exitCode = await startDaemon(2456, 'cli', [], paths, {
    spawnDetached: () => ({ pid: spawnPids.shift() }),
    waitForReadiness: async ({ state }) => (
      state.appPid === 37111
        ? { ok: true, identity: state }
        : { ok: false, reason: 'identity mismatch' }
    ),
    processExists: () => true,
  });
  const state = readState(paths.statePath);

  assert.equal(exitCode, 0);
  assert.equal(state.port, 2456);
  assert.equal(state.appPid, 37111);
  assert.equal(state.sentinelPid, 37112);
});

test('startDaemon refuses to overwrite unknown running state when identity probe times out', async () => {
  const paths = createFixturePaths('buildergate-daemon-unknown-active-');
  const runningContract = createLaunchContract({ port: 2002, bootstrapAllowedIps: [], paths });
  const now = new Date().toISOString();
  const existingState = {
    version: '1',
    appName: 'buildergate',
    mode: 'daemon',
    status: 'running',
    appPid: 37201,
    sentinelPid: 37202,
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
    argvHash: runningContract.argvHash,
    updatedAt: now,
  };
  writeStateAtomic(paths.statePath, existingState);

  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => {
      throw new Error('unknown active daemon state must not be overwritten');
    },
    waitForReadiness: async () => ({ ok: false, reason: 'readiness timeout' }),
    processExists: () => true,
  });
  const state = readState(paths.statePath);

  assert.equal(exitCode, 3);
  assert.equal(state.appPid, existingState.appPid);
  assert.equal(state.startAttemptId, existingState.startAttemptId);
});

test('startDaemon refuses to overwrite a stopping daemon while recorded app is still alive', async () => {
  const paths = createFixturePaths('buildergate-daemon-stopping-app-alive-');
  const spawnPids = [37301, 37302];
  await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => ({ pid: spawnPids.shift() }),
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => false,
  });
  const stoppingState = {
    ...readState(paths.statePath),
    status: 'stopping',
    updatedAt: new Date().toISOString(),
  };
  writeStateAtomic(paths.statePath, stoppingState);

  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => {
      throw new Error('stopping daemon with live app must not spawn replacement children');
    },
    waitForReadiness: async ({ state }) => ({ ok: state.appPid === stoppingState.appPid, identity: state }),
    processExists: (pid) => pid === stoppingState.appPid,
  });
  const state = readState(paths.statePath);

  assert.equal(exitCode, 3);
  assert.equal(state.status, 'stopping');
  assert.equal(state.appPid, stoppingState.appPid);
  assert.equal(state.sentinelPid, stoppingState.sentinelPid);
});

test('startDaemon replaces stale stopping state only after recorded app and sentinel have exited', async () => {
  const paths = createFixturePaths('buildergate-daemon-stopping-stale-');
  const initialSpawnPids = [37401, 37402];
  await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => ({ pid: initialSpawnPids.shift() }),
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => false,
  });
  const stoppingState = {
    ...readState(paths.statePath),
    status: 'stopping',
    updatedAt: new Date().toISOString(),
  };
  writeStateAtomic(paths.statePath, stoppingState);

  const replacementSpawnPids = [37411, 37412];
  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => ({ pid: replacementSpawnPids.shift() }),
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => false,
  });
  const state = readState(paths.statePath);

  assert.equal(exitCode, 0);
  assert.equal(state.status, 'running');
  assert.equal(state.appPid, 37411);
  assert.equal(state.sentinelPid, 37412);
  assert.equal(state.stateGeneration, stoppingState.stateGeneration + 1);
});

test('startDaemon rejects different active daemon contract without auto-replacing it', async () => {
  const paths = createFixturePaths('buildergate-daemon-conflict-');
  const runningContract = createLaunchContract({ port: 2002, bootstrapAllowedIps: [], paths });
  const now = new Date().toISOString();
  writeStateAtomic(paths.statePath, {
    version: '1',
    appName: 'buildergate',
    mode: 'daemon',
    status: 'running',
    appPid: 34001,
    sentinelPid: 34002,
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
    argvHash: runningContract.argvHash,
    updatedAt: now,
  });

  const exitCode = await startDaemon(2456, 'cli', [], paths, {
    spawnDetached: () => {
      throw new Error('conflicting active daemon must not be replaced');
    },
    waitForReadiness: async ({ state }) => ({ ok: state.appPid === 34001 }),
    processExists: () => true,
  });
  const state = readState(paths.statePath);

  assert.equal(exitCode, 2);
  assert.equal(state.appPid, 34001);
  assert.equal(state.sentinelPid, 34002);
  assert.equal(state.port, 2002);
});

test('startDaemon ignores stale state without killing unrelated old PIDs', async () => {
  const paths = createFixturePaths('buildergate-daemon-stale-');
  const runningContract = createLaunchContract({ port: 2002, bootstrapAllowedIps: [], paths });
  const now = new Date().toISOString();
  writeStateAtomic(paths.statePath, {
    version: '1',
    appName: 'buildergate',
    mode: 'daemon',
    status: 'running',
    appPid: 35001,
    sentinelPid: 35002,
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
    argvHash: runningContract.argvHash,
    updatedAt: now,
  });

  const killed = [];
  const spawnPids = [35011, 35012];
  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => ({ pid: spawnPids.shift() }),
    waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
    processExists: () => false,
    killProcess: (pid) => killed.push(pid),
  });
  const state = readState(paths.statePath);

  assert.equal(exitCode, 0);
  assert.deepEqual(killed, []);
  assert.equal(state.appPid, 35011);
  assert.equal(state.sentinelPid, 35012);
  assert.equal(state.stateGeneration, 2);
});

test('startDaemon readiness timeout cleans up only the children from the failed attempt', async () => {
  const paths = createFixturePaths('buildergate-daemon-readiness-timeout-');
  const killed = [];
  const spawnPids = [36001, 36002];

  const exitCode = await startDaemon(2002, 'cli', [], paths, {
    spawnDetached: () => ({ pid: spawnPids.shift() }),
    waitForReadiness: async () => ({ ok: false, reason: 'identity mismatch' }),
    processExists: () => false,
    killProcess: (pid) => killed.push(pid),
  });
  const state = readState(paths.statePath);

  assert.equal(exitCode, 1);
  assert.deepEqual(killed, [36002, 36001]);
  assert.equal(state.status, 'fatal');
  assert.equal(state.fatalStage, 'app-startup');
  assert.match(state.fatalReason, /identity mismatch/);
});

test('FR-BGSTAB-032 AC-2: startDaemon refuses a port another program holds before writing state', async () => {
  const paths = createFixturePaths('buildergate-daemon-port-taken-');
  const spawns = [];
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  let exitCode;
  try {
    exitCode = await startDaemon(2002, 'config', [], paths, {
      spawnDetached: (launch) => { spawns.push(launch); return { pid: 1 }; },
      waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
      processExists: () => false,
      isPortFree: async () => false,
    });
  } finally {
    console.error = originalError;
  }

  assert.equal(exitCode, 2);
  assert.equal(spawns.length, 0);
  assert.equal(fs.existsSync(paths.statePath), false);
  assert.match(errors.join('\n'), /2002/);
  assert.match(errors.join('\n'), /-p|server\.port/);
});

// REL-BGSTAB-059 AC-4 (#208 review): a manual start restores every orphan tab too; it gets the
// same readiness wait as a sentinel restart.
test('REL-BGSTAB-059 AC-4: a manual start waits 180 seconds for readiness by default', async () => {
  const paths = createFixturePaths('buildergate-daemon-start-wait-');
  const timeouts = [];
  await startDaemon(2002, 'cli', ['127.0.0.1'], paths, {
    spawnDetached: () => ({ pid: 32101 }),
    waitForReadiness: async ({ state, timeoutMs }) => { timeouts.push(timeoutMs); return { ok: true, identity: state }; },
    processExists: () => false,
  });
  assert.deepEqual(timeouts, [180000]);
});

// ---------------------------------------------------------------------------------------------
// FR-BGSTAB-044 (#379): a daemon start shows its steps and the app's log lines on the console.
// Every test uses fake children, a log file under os.tmpdir(), injected timers and an injected
// clock. Nothing here launches a process or waits on a real timer.
// ---------------------------------------------------------------------------------------------

function createFakeTimers() {
  const active = new Map();
  const created = [];
  let nextId = 1;
  return {
    active,
    created,
    setInterval(fn, ms) {
      const timer = { id: nextId, fn, ms };
      nextId += 1;
      active.set(timer.id, timer);
      created.push(timer);
      return timer.id;
    },
    clearInterval(id) {
      active.delete(id);
    },
    fireAll() {
      for (const timer of [...active.values()]) {
        timer.fn();
      }
    },
  };
}

function captureConsole() {
  const lines = [];
  const errors = [];
  const all = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => {
    lines.push(args.join(' '));
    all.push(args.join(' '));
  };
  console.error = (...args) => {
    errors.push(args.join(' '));
    all.push(args.join(' '));
  };
  return {
    lines,
    errors,
    all,
    restore() {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

function appendToLog(logPath, text) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, text);
}

test('FR-BGSTAB-044 AC-1: startDaemon shows the lines the app logs while it waits for readiness', async () => {
  const paths = createFixturePaths('buildergate-startup-console-follow-');
  appendToLog(paths.logPath, 'line from an earlier run\n');
  const timers = createFakeTimers();
  const captured = captureConsole();
  const shownWhileWaiting = [];
  let exitCode;
  try {
    exitCode = await startDaemon(2002, 'cli', [], paths, {
      spawnDetached: (launch) => ({ pid: launch.role === 'app' ? 41001 : 41002 }),
      waitForReadiness: async ({ state }) => {
        appendToLog(paths.logPath, '[Crypto] Master key loaded\n');
        timers.fireAll();
        shownWhileWaiting.push(...captured.lines);
        return { ok: true, identity: state };
      },
      processExists: () => false,
      startupConsole: { timers },
    });
  } finally {
    captured.restore();
  }

  assert.equal(exitCode, 0);
  assert.equal(timers.created.length, 1);
  assert.ok(timers.created[0].ms <= 1000, 'the log is polled at least once a second');
  assert.ok(shownWhileWaiting.includes('[Crypto] Master key loaded'), shownWhileWaiting.join('\n'));
  assert.equal(shownWhileWaiting.includes('line from an earlier run'), false);
});

test('FR-BGSTAB-044 AC-2: startDaemon says it is still waiting after ten quiet seconds', async () => {
  const paths = createFixturePaths('buildergate-startup-console-quiet-');
  const timers = createFakeTimers();
  const captured = captureConsole();
  let clock = 1_700_000_000_000;
  try {
    await startDaemon(2002, 'cli', [], paths, {
      spawnDetached: (launch) => ({ pid: launch.role === 'app' ? 41101 : 41102 }),
      waitForReadiness: async ({ state }) => {
        // Drain the launcher's own "[daemon] spawned" log line first; the quiet period starts after it.
        timers.fireAll();
        clock += 10000;
        timers.fireAll();
        return { ok: true, identity: state };
      },
      processExists: () => false,
      startupConsole: { timers, now: () => clock },
    });
  } finally {
    captured.restore();
  }

  const waiting = captured.lines.filter((line) => /^\[start\] Still waiting/.test(line));
  assert.equal(waiting.length, 1, captured.lines.join('\n'));
  assert.match(waiting[0], /\b10s\b/);
});

test('FR-BGSTAB-044 AC-3: startDaemon fails within 5 seconds with the app error and the log path when the app exits before it is ready', { timeout: 3000 }, async () => {
  const paths = createFixturePaths('buildergate-startup-console-app-exit-');
  const timers = createFakeTimers();
  const captured = captureConsole();
  const killed = [];
  let clock = 0;
  let appAlive = true;
  let exitCode;
  try {
    exitCode = await startDaemon(2002, 'cli', [], paths, {
      spawnDetached: (launch) => {
        if (launch.role !== 'app') {
          return { pid: 42002 };
        }
        // The fake app logs its fatal error and is gone before the first readiness poll.
        appendToLog(paths.logPath, [
          '[Crypto] Master key loaded',
          '[Fatal] Failed to start server: Error: listen EADDRINUSE: address already in use :::2002',
          '',
        ].join('\n'));
        appAlive = false;
        return { pid: 42001 };
      },
      waitForReadiness: (args) => waitForReadiness({
        ...args,
        fetchHealth: async () => {
          clock += 500;
          throw new Error('connect ECONNREFUSED 127.0.0.1:2002');
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
      processExists: (pid) => pid === 42001 && appAlive,
      killProcess: (pid) => killed.push(pid),
      startupConsole: { timers, now: () => clock },
      readinessTimeoutMs: 30000,
    });
  } finally {
    captured.restore();
  }

  const shown = captured.all.join('\n');
  assert.notEqual(exitCode, 0);
  assert.ok(clock <= 5000, 'failure was decided after ' + clock + 'ms of the injected clock');
  assert.match(captured.errors.join('\n'), /^\[start\] Failed: .*exited before it was ready/m);
  assert.match(shown, /\[Fatal\] Failed to start server: Error: listen EADDRINUSE/);
  assert.ok(shown.includes(paths.logPath), shown);
  assert.equal(timers.active.size, 0, 'the log is no longer followed');

  const state = readState(paths.statePath);
  assert.equal(state.status, 'fatal');
  assert.equal(state.fatalStage, 'app-startup');
  assert.deepEqual(killed, [42002, 42001]);
});

test('FR-BGSTAB-044 AC-4: a readiness timeout shows its reason and the log file path', async () => {
  const paths = createFixturePaths('buildergate-startup-console-timeout-');
  const timers = createFakeTimers();
  const captured = captureConsole();
  let exitCode;
  try {
    exitCode = await startDaemon(2002, 'cli', [], paths, {
      spawnDetached: (launch) => ({ pid: launch.role === 'app' ? 43001 : 43002 }),
      waitForReadiness: async () => ({ ok: false, reason: 'readiness timeout: connect ECONNREFUSED 127.0.0.1:2002' }),
      processExists: () => false,
      killProcess: () => {},
      startupConsole: { timers },
    });
  } finally {
    captured.restore();
  }

  const shown = captured.errors.join('\n');
  assert.equal(exitCode, 1);
  assert.match(shown, /^\[start\] Failed: readiness timeout: connect ECONNREFUSED/m);
  assert.ok(shown.includes(paths.logPath), shown);
  assert.equal(timers.active.size, 0);
});

test('FR-BGSTAB-044 AC-4 AC-6: a failed TOTP preflight shows its reason with secrets masked and the log file path', async () => {
  const paths = createFixturePaths('buildergate-startup-console-preflight-');
  const timers = createFakeTimers();
  const captured = captureConsole();
  let exitCode;
  try {
    exitCode = await startDaemon(2002, 'cli', [], paths, {
      daemonPreflight: async () => {
        throw new Error('TOTP secret="JBSWY3DPEHPK3PXP" could not be validated');
      },
      spawnDetached: () => assert.fail('nothing is spawned after a failed preflight'),
      waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
      processExists: () => false,
      startupConsole: { timers },
    });
  } finally {
    captured.restore();
  }

  const shown = captured.errors.join('\n');
  assert.equal(exitCode, 1);
  assert.match(shown, /^\[start\] Failed: TOTP secret=.*could not be validated/m);
  assert.equal(captured.all.join('\n').includes('JBSWY3DPEHPK3PXP'), false);
  assert.ok(shown.includes(paths.logPath), shown);
  assert.equal(timers.active.size, 0);
});

test('FR-BGSTAB-044 AC-4: a child that cannot be launched shows its reason and the log file path', async () => {
  const paths = createFixturePaths('buildergate-startup-console-spawn-failure-');
  const timers = createFakeTimers();
  const captured = captureConsole();
  let exitCode;
  try {
    exitCode = await startDaemon(2002, 'cli', [], paths, {
      spawnDetached: () => {
        throw new Error('Failed to spawn app child: PID was not assigned');
      },
      waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
      processExists: () => false,
      killProcess: () => {},
      startupConsole: { timers },
    });
  } finally {
    captured.restore();
  }

  const shown = captured.errors.join('\n');
  assert.equal(exitCode, 1);
  assert.match(shown, /^\[start\] Failed: Failed to spawn app child: PID was not assigned/m);
  assert.ok(shown.includes(paths.logPath), shown);
  assert.equal(timers.active.size, 0, 'a failed launch does not leave the log poll running');
});

test('FR-BGSTAB-044 AC-5: a ready app shows the URL, config path and log path, ends the log following and leaves the daemon running', async () => {
  const paths = createFixturePaths('buildergate-startup-console-ready-');
  const timers = createFakeTimers();
  const captured = captureConsole();
  const killed = [];
  let exitCode;
  let linesAtReturn;
  try {
    exitCode = await startDaemon(2002, 'cli', [], paths, {
      spawnDetached: (launch) => ({ pid: launch.role === 'app' ? 44001 : 44002 }),
      waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
      processExists: () => false,
      killProcess: (pid) => killed.push(pid),
      startupConsole: { timers },
    });
    linesAtReturn = captured.all.length;

    // Whatever the daemon logs from now on is its own business: the launcher has let go.
    appendToLog(paths.logPath, 'written after the launcher returned\n');
    for (const timer of timers.created) {
      timer.fn();
    }
  } finally {
    captured.restore();
  }

  const shown = captured.lines.join('\n');
  assert.equal(exitCode, 0);
  assert.ok(shown.includes('https://localhost:2002'), shown);
  assert.ok(shown.includes(paths.configPath), shown);
  assert.ok(shown.includes('[start] Log file: ' + paths.logPath), shown);
  assert.equal(timers.created.length, 1);
  assert.equal(timers.active.size, 0, 'the log poll timer is cleared');
  assert.equal(captured.all.length, linesAtReturn, 'nothing is shown after the launcher returned');
  assert.deepEqual(killed, []);
  assert.equal(readState(paths.statePath).status, 'running');
});

test('FR-BGSTAB-044 AC-6: log lines reach the console masked and the daemon child keeps TOTP QR suppression', async () => {
  const paths = createFixturePaths('buildergate-startup-console-mask-');
  const timers = createFakeTimers();
  const captured = captureConsole();
  const spawns = [];
  try {
    await startDaemon(2002, 'cli', [], paths, {
      spawnDetached: (launch) => {
        spawns.push(launch);
        return { pid: launch.role === 'app' ? 45001 : 45002 };
      },
      waitForReadiness: async ({ state }) => {
        appendToLog(paths.logPath, '[Config] auth.password: "hunter2-plain"\nshutdownToken=abc123tokenvalue\n');
        timers.fireAll();
        return { ok: true, identity: state };
      },
      processExists: () => false,
      startupConsole: { timers },
    });
  } finally {
    captured.restore();
  }

  const shown = captured.all.join('\n');
  assert.ok(captured.lines.includes('[Config] auth.password: "[REDACTED]"'), shown);
  assert.ok(captured.lines.includes('shutdownToken=[REDACTED]'), shown);
  assert.equal(shown.includes('hunter2-plain'), false);
  assert.equal(shown.includes('abc123tokenvalue'), false);
  assert.equal(shown.includes(readState(paths.statePath).shutdownToken), false);
  assert.equal(spawns[0].role, 'app');
  assert.equal(spawns[0].options.env.BUILDERGATE_SUPPRESS_TOTP_QR, '1');
});

test('FR-BGSTAB-044 AC-9: the TOTP check and the daemon launch are one console line each, shown before the step runs', async () => {
  const paths = createFixturePaths('buildergate-startup-console-steps-');
  const timers = createFakeTimers();
  const captured = captureConsole();
  const isTotpLine = (line) => /^\[start\] Checking TOTP/.test(line);
  const isLaunchLine = (line) => /^\[start\] Starting BuilderGate daemon on port 2002/.test(line);
  const seen = {};
  try {
    await startDaemon(2002, 'cli', [], paths, {
      daemonPreflight: async () => {
        seen.totpLineBeforePreflight = captured.lines.some(isTotpLine);
        seen.launchLineBeforePreflight = captured.lines.some(isLaunchLine);
      },
      spawnDetached: (launch) => {
        if (launch.role === 'app') {
          seen.launchLineBeforeSpawn = captured.lines.some(isLaunchLine);
        }
        return { pid: launch.role === 'app' ? 46001 : 46002 };
      },
      waitForReadiness: async ({ state }) => ({ ok: true, identity: state }),
      processExists: () => false,
      startupConsole: { timers },
    });
  } finally {
    captured.restore();
  }

  assert.equal(captured.lines.filter(isTotpLine).length, 1, captured.lines.join('\n'));
  assert.equal(captured.lines.filter(isLaunchLine).length, 1, captured.lines.join('\n'));
  assert.deepEqual(seen, {
    totpLineBeforePreflight: true,
    launchLineBeforePreflight: false,
    launchLineBeforeSpawn: true,
  });
});

// Review of #379: the last read of the log happens after the app is ready. When it threw, startDaemon
// fell into its failure path, killed the sentinel and the app it had just started, and wrote a fatal state.
test('FR-BGSTAB-044 AC-5: a daemon log that cannot be read once the app is ready does not undo the start', async () => {
  const paths = createFixturePaths('buildergate-startup-console-unreadable-');
  const timers = createFakeTimers();
  const captured = captureConsole();
  const killed = [];
  let logUnreadable = false;
  const fileSystem = {
    statSync(target, options) {
      if (logUnreadable) {
        const error = new Error("EACCES: permission denied, stat '" + target + "'");
        error.code = 'EACCES';
        throw error;
      }
      return fs.statSync(target, options);
    },
    openSync: (...args) => fs.openSync(...args),
    readSync: (...args) => fs.readSync(...args),
    closeSync: (fd) => fs.closeSync(fd),
  };
  let exitCode;
  try {
    exitCode = await startDaemon(2002, 'cli', [], paths, {
      spawnDetached: (launch) => ({ pid: launch.role === 'app' ? 47001 : 47002 }),
      waitForReadiness: async ({ state }) => {
        logUnreadable = true;
        timers.fireAll();
        return { ok: true, identity: state };
      },
      processExists: () => true,
      killProcess: (pid) => killed.push(pid),
      startupConsole: { timers, fileSystem },
    });
  } finally {
    captured.restore();
  }

  const shown = captured.all.join('\n');
  assert.equal(exitCode, 0, shown);
  assert.deepEqual(killed, []);
  assert.equal(readState(paths.statePath).status, 'running');
  assert.ok(shown.includes('https://localhost:2002'), shown);
  assert.equal(captured.all.filter((line) => /^\[start\] Cannot read the daemon log/.test(line)).length, 1, shown);
  assert.equal(timers.active.size, 0);
});
