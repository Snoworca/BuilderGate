const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createRandomToken, readState, writeStateAtomic } = require('./state-store');

const startRuntimePath = path.resolve(__dirname, '..', 'start-runtime.js');
const frontendPackagePath = path.resolve(__dirname, '..', '..', 'frontend', 'package.json');

function loadStartRuntimeWithConfig(configPath) {
  return loadStartRuntimeWithEnv({ BUILDERGATE_CONFIG_PATH: configPath });
}

function loadStartRuntimeWithEnv(envPatch) {
  const previousConfigPath = process.env.BUILDERGATE_CONFIG_PATH;
  const previousRoot = process.env.BUILDERGATE_ROOT;

  if (Object.prototype.hasOwnProperty.call(envPatch, 'BUILDERGATE_CONFIG_PATH')) {
    process.env.BUILDERGATE_CONFIG_PATH = envPatch.BUILDERGATE_CONFIG_PATH;
  }
  if (Object.prototype.hasOwnProperty.call(envPatch, 'BUILDERGATE_ROOT')) {
    process.env.BUILDERGATE_ROOT = envPatch.BUILDERGATE_ROOT;
  }

  delete require.cache[startRuntimePath];
  const startRuntime = require(startRuntimePath);

  return {
    startRuntime,
    restore: () => {
      delete require.cache[startRuntimePath];
      if (previousConfigPath === undefined) {
        delete process.env.BUILDERGATE_CONFIG_PATH;
      } else {
        process.env.BUILDERGATE_CONFIG_PATH = previousConfigPath;
      }
      if (previousRoot === undefined) {
        delete process.env.BUILDERGATE_ROOT;
      } else {
        process.env.BUILDERGATE_ROOT = previousRoot;
      }
    },
  };
}

function createRuntimeRootFixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix ?? 'buildergate-runtime-root-'));
  const serverDist = path.join(root, 'server', 'dist');
  const publicDir = path.join(serverDist, 'public');
  const portableWebDir = path.join(root, 'web');
  const utilsDir = path.join(serverDist, 'utils');
  const servicesDir = path.join(serverDist, 'services');
  const shellIntegrationDir = path.join(serverDist, 'shell-integration');
  const portableShellIntegrationDir = path.join(root, 'shell-integration');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(portableWebDir, { recursive: true });
  fs.mkdirSync(shellIntegrationDir, { recursive: true });
  fs.mkdirSync(portableShellIntegrationDir, { recursive: true });
  fs.writeFileSync(path.join(serverDist, 'index.js'), options.serverEntry ?? 'process.exit(0);\n', 'utf8');
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html>\n', 'utf8');
  fs.writeFileSync(path.join(portableWebDir, 'index.html'), '<!doctype html>\n', 'utf8');
  fs.writeFileSync(path.join(shellIntegrationDir, 'bash-osc133.sh'), '# bash integration\n', 'utf8');
  fs.writeFileSync(path.join(portableShellIntegrationDir, 'bash-osc133.sh'), '# bash integration\n', 'utf8');

  if (options.strictLoader !== false) {
    fs.mkdirSync(utilsDir, { recursive: true });
    fs.writeFileSync(
      path.join(utilsDir, 'configStrictLoader.js'),
      `exports.loadConfigFromPathStrict = async () => ({ server: { port: ${options.configPort ?? 2002} } });\n`,
      'utf8',
    );
  }

  if (options.totpPreflight !== false) {
    fs.mkdirSync(servicesDir, { recursive: true });
    fs.writeFileSync(
      path.join(servicesDir, 'daemonTotpPreflight.js'),
      'export async function runDaemonTotpPreflight() { return { enabled: false }; }\n',
      'utf8',
    );
  }

  return {
    root,
    statePath: path.join(root, 'runtime', 'buildergate.daemon.json'),
  };
}

function writeConfig(configPath, password) {
  fs.writeFileSync(configPath, `{
  server: { port: 2002 },
  auth: {
    password: "${password}",
  },
}
`, 'utf8');
}

test('--reset-password clears only the resolved BUILDERGATE_CONFIG_PATH file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-reset-password-'));
  const configA = path.join(dir, 'config-a.json5');
  const configB = path.join(dir, 'config-b.json5');
  writeConfig(configA, 'secret-a');
  writeConfig(configB, 'secret-b');

  const { startRuntime, restore } = loadStartRuntimeWithConfig(configA);
  try {
    assert.equal(startRuntime.resetPasswordInConfigFile(), true);

    assert.match(fs.readFileSync(configA, 'utf8'), /password:\s*""/);
    assert.match(fs.readFileSync(configB, 'utf8'), /password:\s*"secret-b"/);
  } finally {
    restore();
  }
});

test('--bootstrap-allow-ip is passed through runtime env and is not persisted to config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-bootstrap-env-'));
  const configPath = path.join(dir, 'config.json5');
  writeConfig(configPath, 'secret');

  const { startRuntime, restore } = loadStartRuntimeWithConfig(configPath);
  try {
    const env = startRuntime.createRuntimeEnv(2002, ['127.0.0.1', '10.0.0.8'], { PATH: process.env.PATH ?? '' });

    assert.equal(env.BUILDERGATE_CONFIG_PATH, configPath);
    assert.equal(env.BUILDERGATE_BOOTSTRAP_ALLOWED_IPS, '127.0.0.1,10.0.0.8');
    assert.ok(env.BUILDERGATE_TOTP_SECRET_PATH.endsWith(path.join('server', 'data', 'totp.secret')));
    assert.doesNotMatch(fs.readFileSync(configPath, 'utf8'), /127\.0\.0\.1|10\.0\.0\.8/);
  } finally {
    restore();
  }
});

test('hasDeploymentArtifacts requires strict config loader artifact, not only server and public files', () => {
  const fixture = createRuntimeRootFixture({ strictLoader: false });
  const { startRuntime, restore } = loadStartRuntimeWithEnv({ BUILDERGATE_ROOT: fixture.root });
  try {
    assert.equal(startRuntime.hasDeploymentArtifacts(), false);
  } finally {
    restore();
  }

  fs.mkdirSync(path.join(fixture.root, 'server', 'dist', 'utils'), { recursive: true });
  fs.writeFileSync(
    path.join(fixture.root, 'server', 'dist', 'utils', 'configStrictLoader.js'),
    'exports.loadConfigFromPathStrict = async () => ({ server: { port: 2002 } });\n',
    'utf8',
  );

  const { startRuntime: rebuiltStartRuntime, restore: restoreRebuilt } = loadStartRuntimeWithEnv({
    BUILDERGATE_ROOT: fixture.root,
  });
  try {
    assert.equal(rebuiltStartRuntime.hasDeploymentArtifacts(), true);
  } finally {
    restoreRebuilt();
  }
});

test('hasDeploymentArtifacts requires daemon TOTP preflight helper artifact', () => {
  const fixture = createRuntimeRootFixture({ totpPreflight: false });
  const { startRuntime, restore } = loadStartRuntimeWithEnv({ BUILDERGATE_ROOT: fixture.root });
  try {
    assert.equal(startRuntime.hasDeploymentArtifacts(), false);
  } finally {
    restore();
  }

  fs.mkdirSync(path.join(fixture.root, 'server', 'dist', 'services'), { recursive: true });
  fs.writeFileSync(
    path.join(fixture.root, 'server', 'dist', 'services', 'daemonTotpPreflight.js'),
    'export async function runDaemonTotpPreflight() { return { enabled: false }; }\n',
    'utf8',
  );

  const { startRuntime: rebuiltStartRuntime, restore: restoreRebuilt } = loadStartRuntimeWithEnv({
    BUILDERGATE_ROOT: fixture.root,
  });
  try {
    assert.equal(rebuiltStartRuntime.hasDeploymentArtifacts(), true);
  } finally {
    restoreRebuilt();
  }
});

test('existing deployment artifacts still stage the latest frontend build', () => {
  const fixture = createRuntimeRootFixture({ prefix: 'buildergate-frontend-restage-' });
  const frontendDist = path.join(fixture.root, 'frontend', 'dist');
  const stagedIndex = path.join(fixture.root, 'web', 'index.html');
  fs.mkdirSync(path.join(frontendDist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(frontendDist, 'index.html'), '<script src="/assets/latest.js"></script>\n', 'utf8');
  fs.writeFileSync(path.join(frontendDist, 'assets', 'latest.js'), 'window.latest = true;\n', 'utf8');
  fs.writeFileSync(stagedIndex, '<script src="/assets/stale.js"></script>\n', 'utf8');
  fs.mkdirSync(path.join(fixture.root, 'web', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(fixture.root, 'web', 'assets', 'stale.js'), 'window.stale = true;\n', 'utf8');

  const { startRuntime, restore } = loadStartRuntimeWithEnv({ BUILDERGATE_ROOT: fixture.root });
  try {
    assert.equal(startRuntime.hasDeploymentArtifacts(), true);
    startRuntime.ensureDependenciesAndBuild();
    assert.match(fs.readFileSync(stagedIndex, 'utf8'), /latest\.js/);
    assert.equal(fs.readFileSync(path.join(fixture.root, 'web', 'assets', 'latest.js'), 'utf8'), 'window.latest = true;\n');
    assert.equal(fs.existsSync(path.join(fixture.root, 'web', 'assets', 'stale.js')), false);
  } finally {
    restore();
  }
});

test('deployment artifacts require every local asset referenced by index.html', () => {
  const fixture = createRuntimeRootFixture({ prefix: 'buildergate-missing-web-asset-' });
  fs.writeFileSync(
    path.join(fixture.root, 'web', 'index.html'),
    '<script src="/assets/missing.js"></script>\n',
    'utf8',
  );
  const { startRuntime, restore } = loadStartRuntimeWithEnv({ BUILDERGATE_ROOT: fixture.root });
  try {
    assert.equal(startRuntime.hasDeploymentArtifacts(), false);
  } finally {
    restore();
  }
});

test('frontend staging rejects an incomplete source build without damaging the active public tree', () => {
  const fixture = createRuntimeRootFixture({ prefix: 'buildergate-incomplete-frontend-source-' });
  const frontendDist = path.join(fixture.root, 'frontend', 'dist');
  const activeIndex = path.join(fixture.root, 'web', 'index.html');
  fs.mkdirSync(frontendDist, { recursive: true });
  fs.writeFileSync(path.join(frontendDist, 'index.html'), '<script src="/assets/missing.js"></script>\n', 'utf8');
  fs.writeFileSync(activeIndex, '<!doctype html><p>active deployment</p>\n', 'utf8');

  const { startRuntime, restore } = loadStartRuntimeWithEnv({ BUILDERGATE_ROOT: fixture.root });
  try {
    assert.throws(() => startRuntime.stageFrontendAssets(), /incomplete|missing|asset/i);
    assert.match(fs.readFileSync(activeIndex, 'utf8'), /active deployment/);
  } finally {
    restore();
  }
});

test('frontend staging rejects a public directory link that escapes the runtime root', (t) => {
  const fixture = createRuntimeRootFixture({ prefix: 'buildergate-linked-web-root-' });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-linked-web-outside-'));
  const frontendDist = path.join(fixture.root, 'frontend', 'dist');
  const webDir = path.join(fixture.root, 'web');
  fs.mkdirSync(frontendDist, { recursive: true });
  fs.writeFileSync(path.join(frontendDist, 'index.html'), '<!doctype html>\n', 'utf8');
  fs.rmSync(webDir, { recursive: true, force: true });
  try {
    fs.symlinkSync(outside, webDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error && ['EPERM', 'EACCES'].includes(error.code)) {
      t.skip(`directory links are unavailable: ${error.code}`);
      return;
    }
    throw error;
  }

  const { startRuntime, restore } = loadStartRuntimeWithEnv({ BUILDERGATE_ROOT: fixture.root });
  try {
    assert.throws(() => startRuntime.stageFrontendAssets(), /escaped runtime root|link|junction/i);
    assert.equal(fs.existsSync(path.join(outside, 'index.html')), false);
  } finally {
    restore();
  }
});

test('frontend postbuild stages assets for the running source runtime', () => {
  const frontendPackage = JSON.parse(fs.readFileSync(frontendPackagePath, 'utf8'));

  assert.match(frontendPackage.scripts.postbuild, /stageFrontendAssets/);
});

test('start-runtime default daemon path no longer contains PM2 runtime calls', () => {
  const source = fs.readFileSync(startRuntimePath, 'utf8');

  assert.doesNotMatch(source, /pm2/i);
});

test('packaged internal daemon log tee records stdout and stderr writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-log-tee-'));
  const logPath = path.join(dir, 'buildergate-daemon.log');
  const script = `
const startRuntime = require(${JSON.stringify(startRuntimePath)});
startRuntime.installDaemonLogTee(${JSON.stringify(logPath)}, { echo: false });
process.stdout.write('stdout from internal app\\n');
process.stderr.write(Buffer.from('stderr from internal app\\n'));
`;

  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve(__dirname, '..', '..'),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  const log = fs.readFileSync(logPath, 'utf8');
  assert.match(log, /stdout from internal app/);
  assert.match(log, /stderr from internal app/);
});

test('start-runtime CLI routes --foreground through foreground child and propagates exit code', () => {
  const fixture = createRuntimeRootFixture({
    prefix: 'buildergate-foreground-cli-',
    serverEntry: `
const forbidden = [
  'BUILDERGATE_SUPPRESS_TOTP_QR',
  'BUILDERGATE_SHUTDOWN_TOKEN',
  'BUILDERGATE_DAEMON_START_ID',
  'BUILDERGATE_DAEMON_STATE_PATH',
  'BUILDERGATE_INTERNAL_MODE',
].filter((key) => process.env[key] !== undefined);
if (forbidden.length > 0) {
  console.error('forbidden daemon env: ' + forbidden.join(','));
  process.exit(12);
}
console.log('foreground child port=' + process.env.PORT);
console.log('foreground child config=' + process.env.BUILDERGATE_CONFIG_PATH);
console.log('foreground child totp=' + process.env.BUILDERGATE_TOTP_SECRET_PATH);
process.exit(7);
`,
  });

  const result = spawnSync(process.execPath, [startRuntimePath, '--foreground', '-p', '2456'], {
    cwd: path.resolve(__dirname, '..', '..'),
    env: {
      ...process.env,
      BUILDERGATE_ROOT: fixture.root,
      BUILDERGATE_SUPPRESS_TOTP_QR: '1',
      BUILDERGATE_SHUTDOWN_TOKEN: 'leaked-token',
      BUILDERGATE_DAEMON_START_ID: 'leaked-start-id',
      BUILDERGATE_DAEMON_STATE_PATH: fixture.statePath,
      BUILDERGATE_INTERNAL_MODE: 'app',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  assert.equal(result.status, 7, result.stderr);
  assert.match(result.stdout, /Starting BuilderGate in foreground/);
  assert.match(result.stdout, /foreground child port=2456/);
  assert.match(result.stdout, /foreground child config=.*config\.json5/);
  assert.doesNotMatch(result.stdout, /foreground child config=.*server.*config\.json5/);
  assert.match(result.stdout, /foreground child totp=.*runtime.*totp\.secret/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /pm2/i);
  assert.equal(fs.existsSync(fixture.statePath), false);
});

test('start-runtime CLI keeps legacy --forground alias on the same foreground route', () => {
  const fixture = createRuntimeRootFixture({
    prefix: 'buildergate-forground-cli-',
    serverEntry: "console.log('legacy foreground alias child'); process.exit(6);\n",
  });

  const result = spawnSync(process.execPath, [startRuntimePath, '--forground'], {
    cwd: path.resolve(__dirname, '..', '..'),
    env: {
      ...process.env,
      BUILDERGATE_ROOT: fixture.root,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  assert.equal(result.status, 6, result.stderr);
  assert.match(result.stdout, /legacy foreground alias child/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /pm2/i);
  assert.equal(fs.existsSync(fixture.statePath), false);
});

test('start-runtime CLI routes stop subcommand without requiring deployment artifacts', () => {
  const fixture = createRuntimeRootFixture({
    prefix: 'buildergate-stop-cli-',
    strictLoader: false,
    totpPreflight: false,
  });

  const result = spawnSync(process.execPath, [startRuntimePath, 'stop'], {
    cwd: path.resolve(__dirname, '..', '..'),
    env: {
      ...process.env,
      BUILDERGATE_ROOT: fixture.root,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /daemon is not running/i);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /Deployment dist missing|Building frontend|pm2/i);
});

test('createForegroundLaunchOptions connects app process to current console without daemon state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-foreground-options-'));
  const configPath = path.join(dir, 'config.json5');
  const paths = {
    root: dir,
    serverDir: path.join(dir, 'server'),
    serverCwd: path.join(dir, 'server'),
    serverEntry: path.join(dir, 'server', 'dist', 'index.js'),
    nodeBin: path.join(dir, 'server', 'node_modules', '.bin', process.platform === 'win32' ? 'node.exe' : 'node'),
    configPath,
    statePath: path.join(dir, 'runtime', 'buildergate.daemon.json'),
    logPath: path.join(dir, 'runtime', 'buildergate-daemon.log'),
    launcherPath: path.join(dir, 'BuilderGate.exe'),
    totpSecretPath: path.join(dir, 'server', 'data', 'totp.secret'),
    webDir: path.join(dir, 'server', 'dist', 'public'),
    shellIntegrationDir: path.join(dir, 'server', 'dist', 'shell-integration'),
  };
  writeConfig(configPath, 'secret');

  const { startRuntime, restore } = loadStartRuntimeWithConfig(configPath);
  try {
    const launch = startRuntime.createForegroundLaunchOptions(2002, ['127.0.0.1'], paths);

    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, [paths.serverEntry]);
    assert.equal(launch.options.cwd, paths.serverDir);
    assert.equal(launch.options.stdio, 'inherit');
    assert.equal(launch.options.shell, false);
    assert.equal(launch.options.env.NODE_ENV, 'production');
    assert.equal(launch.options.env.PORT, '2002');
    assert.equal(launch.options.env.BUILDERGATE_CONFIG_PATH, configPath);
    assert.equal(launch.options.env.BUILDERGATE_SERVER_ROOT, paths.serverCwd);
    assert.equal(launch.options.env.BUILDERGATE_WEB_ROOT, paths.webDir);
    assert.equal(launch.options.env.BUILDERGATE_SHELL_INTEGRATION_ROOT, paths.shellIntegrationDir);
    assert.equal(launch.options.env.BUILDERGATE_BOOTSTRAP_ALLOWED_IPS, '127.0.0.1');
    assert.equal(launch.options.env.BUILDERGATE_TOTP_SECRET_PATH, paths.totpSecretPath);
    assert.equal(fs.existsSync(paths.statePath), false);
  } finally {
    restore();
  }
});

test('createForegroundLaunchOptions uses same executable for packaged clean layout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-foreground-packaged-self-'));
  const configPath = path.join(dir, 'config.json5');
  const paths = {
    root: dir,
    serverDir: path.resolve('server'),
    serverCwd: dir,
    serverEntry: path.resolve('server', 'dist', 'index.js'),
    nodeBin: path.join(dir, 'BuilderGate.exe'),
    configPath,
    statePath: path.join(dir, 'runtime', 'buildergate.daemon.json'),
    logPath: path.join(dir, 'runtime', 'buildergate-daemon.log'),
    launcherPath: path.join(dir, 'BuilderGate.exe'),
    totpSecretPath: path.join(dir, 'runtime', 'totp.secret'),
    webDir: path.join(dir, 'web'),
    shellIntegrationDir: path.join(dir, 'shell-integration'),
    isPackaged: true,
  };
  writeConfig(configPath, 'secret');

  const { startRuntime, restore } = loadStartRuntimeWithConfig(configPath);
  try {
    const launch = startRuntime.createForegroundLaunchOptions(2002, [], paths);

    assert.equal(launch.command, paths.launcherPath);
    assert.deepEqual(launch.args, []);
    assert.equal(launch.options.cwd, dir);
    assert.equal(launch.options.env.BUILDERGATE_INTERNAL_MODE, 'app');
    assert.equal(launch.options.env.BUILDERGATE_WEB_ROOT, paths.webDir);
    assert.equal(launch.options.env.BUILDERGATE_SHELL_INTEGRATION_ROOT, paths.shellIntegrationDir);
  } finally {
    restore();
  }
});

test('runStrictConfigPreflight records daemon fatal state before port fallback on invalid config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-start-preflight-invalid-'));
  const configPath = path.join(dir, 'config.json5');
  const statePath = path.join(dir, 'runtime', 'buildergate.daemon.json');
  fs.writeFileSync(configPath, '{ server: ', 'utf8');

  const { startRuntime, restore } = loadStartRuntimeWithConfig(configPath);
  try {
    await assert.rejects(
      () => startRuntime.runStrictConfigPreflight({
        mode: 'daemon',
        paths: {
          root: dir,
          serverDir: path.resolve('server'),
          serverEntry: path.resolve('server', 'dist', 'index.js'),
          nodeBin: process.execPath,
          configPath,
          statePath,
          logPath: path.join(dir, 'runtime', 'buildergate-daemon.log'),
          launcherPath: path.join(dir, 'BuilderGate.exe'),
          totpSecretPath: path.join(dir, 'server', 'data', 'totp.secret'),
        },
      }),
      /JSON5|invalid|end of input/i,
    );

    const state = readState(statePath);
    assert.equal(state.status, 'fatal');
    assert.equal(state.fatalStage, 'preflight');
    assert.match(state.fatalReason, /JSON5|invalid|end of input/i);
    assert.equal(state.port, null);
    assert.equal(state.appPid, null);
    assert.equal(state.sentinelPid, null);
  } finally {
    restore();
  }
});

test('runStrictConfigPreflight preserves existing active daemon state on invalid config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-start-preflight-active-invalid-'));
  const configPath = path.join(dir, 'config.json5');
  const statePath = path.join(dir, 'runtime', 'buildergate.daemon.json');
  fs.writeFileSync(configPath, '{ server: ', 'utf8');
  const now = new Date().toISOString();
  const activeState = {
    version: '1',
    appName: 'buildergate',
    mode: 'daemon',
    status: 'running',
    appPid: process.pid,
    sentinelPid: process.pid,
    port: 2002,
    launcherPath: path.join(dir, 'BuilderGate.exe'),
    serverEntryPath: path.resolve('server', 'dist', 'index.js'),
    serverCwd: path.resolve('server'),
    nodeBinPath: process.execPath,
    configPath,
    totpSecretPath: path.join(dir, 'server', 'data', 'totp.secret'),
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
    argvHash: 'active-daemon',
    updatedAt: now,
  };
  writeStateAtomic(statePath, activeState);

  const { startRuntime, restore } = loadStartRuntimeWithConfig(configPath);
  try {
    await assert.rejects(
      () => startRuntime.runStrictConfigPreflight({
        mode: 'daemon',
        paths: {
          root: dir,
          serverDir: path.resolve('server'),
          serverEntry: path.resolve('server', 'dist', 'index.js'),
          nodeBin: process.execPath,
          configPath,
          statePath,
          logPath: path.join(dir, 'runtime', 'buildergate-daemon.log'),
          launcherPath: path.join(dir, 'BuilderGate.exe'),
          totpSecretPath: path.join(dir, 'server', 'data', 'totp.secret'),
        },
        inspectExistingDaemon: async () => ({ state: activeState, active: true }),
      }),
      /JSON5|invalid|end of input/i,
    );

    const state = readState(statePath);
    assert.equal(state.status, 'running');
    assert.equal(state.appPid, process.pid);
    assert.equal(state.startAttemptId, activeState.startAttemptId);
  } finally {
    restore();
  }
});

test('runStrictConfigPreflight does not write daemon state for foreground invalid config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-start-preflight-foreground-'));
  const configPath = path.join(dir, 'config.json5');
  const statePath = path.join(dir, 'runtime', 'buildergate.daemon.json');
  fs.writeFileSync(configPath, '{ server: ', 'utf8');

  const { startRuntime, restore } = loadStartRuntimeWithConfig(configPath);
  try {
    await assert.rejects(
      () => startRuntime.runStrictConfigPreflight({
        mode: 'foreground',
        paths: {
          root: dir,
          serverDir: path.resolve('server'),
          serverEntry: path.resolve('server', 'dist', 'index.js'),
          nodeBin: process.execPath,
          configPath,
          statePath,
          logPath: path.join(dir, 'runtime', 'buildergate-daemon.log'),
          launcherPath: path.join(dir, 'BuilderGate.exe'),
          totpSecretPath: path.join(dir, 'server', 'data', 'totp.secret'),
        },
      }),
      /JSON5|invalid|end of input/i,
    );

    assert.equal(fs.existsSync(statePath), false);
  } finally {
    restore();
  }
});

test('REL-BGSTAB-030 the packaged launcher refuses -e/--eval instead of booting a server', () => {
  const { isRefusedPackagedEval } = require('../start-runtime');
  assert.equal(isRefusedPackagedEval(['-e', "require('node-pty')"], true), true);
  assert.equal(isRefusedPackagedEval(['--eval', 'x'], true), true);
  assert.equal(isRefusedPackagedEval(['--eval=x'], true), true);
  assert.equal(isRefusedPackagedEval(['-e', 'x'], false), false, 'source runs (node) are not affected');
  assert.equal(isRefusedPackagedEval(['-p', '2222', '--foreground'], true), false);
});

test('FR-BGSTAB-044 AC-9: the build check is one console line when the deployment is already built', () => {
  const fixture = createRuntimeRootFixture({ prefix: 'buildergate-build-step-line-' });
  const { startRuntime, restore } = loadStartRuntimeWithEnv({ BUILDERGATE_ROOT: fixture.root });
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    startRuntime.ensureDependenciesAndBuild();
  } finally {
    console.log = originalLog;
    restore();
  }

  assert.deepEqual(lines, ['[start] Deployment dist already exists. Skipping install/build.']);
});

test('FR-BGSTAB-044 AC-4 AC-6: a failed daemon preflight shows the reason masked and the log file path, and ends with exit code 1', () => {
  const fixture = createRuntimeRootFixture({ prefix: 'buildergate-preflight-console-' });
  const logPath = path.join(fixture.root, 'runtime', 'buildergate-daemon.log');
  const { startRuntime, restore } = loadStartRuntimeWithEnv({ BUILDERGATE_ROOT: fixture.root });
  const lines = [];
  let exitCode;
  try {
    exitCode = startRuntime.reportPreflightFailure(
      new Error('Invalid config: auth.password="hunter2-plain" is too short'),
      'daemon',
      { write: (line) => lines.push(line) },
    );
  } finally {
    restore();
  }

  assert.equal(exitCode, 1);
  assert.match(lines[0], /^\[start\] Failed: Invalid config: auth\.password=/);
  assert.equal(lines[lines.length - 1], '[start] Log file: ' + logPath);
  assert.equal(lines.join('\n').includes('hunter2-plain'), false);
  // The path that is shown leads to a file that holds the same reason.
  const log = fs.readFileSync(logPath, 'utf8');
  assert.match(log, /\[daemon\] preflight failed: Invalid config/);
  assert.equal(log.includes('hunter2-plain'), false);
});

test('FR-BGSTAB-044 AC-8: a failed foreground preflight is thrown on unchanged and nothing is reported', () => {
  const fixture = createRuntimeRootFixture({ prefix: 'buildergate-preflight-foreground-' });
  const logPath = path.join(fixture.root, 'runtime', 'buildergate-daemon.log');
  const { startRuntime, restore } = loadStartRuntimeWithEnv({ BUILDERGATE_ROOT: fixture.root });
  const lines = [];
  const failure = new Error('Invalid config: server.port must be a number');
  try {
    assert.throws(
      () => startRuntime.reportPreflightFailure(failure, 'foreground', { write: (line) => lines.push(line) }),
      (thrown) => thrown === failure,
    );
  } finally {
    restore();
  }

  assert.deepEqual(lines, []);
  assert.equal(fs.existsSync(logPath), false);
});

// Wiring. main cannot be run in a unit test without starting a daemon (see already-running.test.js),
// so the order of its calls is pinned by source text.
test('FR-BGSTAB-044 AC-4 AC-7 AC-9: main reports a failed preflight and shows the config step only after the already-running exits', () => {
  const source = fs.readFileSync(startRuntimePath, 'utf8');
  const mainStart = source.indexOf('async function main()');
  assert.notEqual(mainStart, -1);
  const main = source.slice(mainStart);
  const at = (needle) => {
    const index = main.indexOf(needle);
    assert.notEqual(index, -1, 'main must contain ' + needle);
    return index;
  };

  // AC-4: a preflight that throws ends main with the exit code reportPreflightFailure decides,
  // before anything else runs. What that function reports and returns is tested above.
  assert.match(
    main,
    /catch \(error\) \{\s*(?:\/\/[^\n]*\n\s*)*process\.exitCode = reportPreflightFailure\(error, parsedArgs\.mode\);\s*return;\s*\}/,
    'main must set the exit code from reportPreflightFailure and return',
  );
  assert.ok(at('runStrictConfigPreflight(') < at('reportPreflightFailure(error, parsedArgs.mode)'));
  assert.ok(at('reportPreflightFailure(error, parsedArgs.mode)') < at('detectRunningBuilderGateOnPort('));
  // AC-7: both already-running exits come before the first new step line, so a second start still prints one line.
  assert.ok(at('reportRunning(own.port)') < at('[start] Config check passed'));
  assert.ok(at('reportRunning(onPort.port)') < at('[start] Config check passed'));
  // AC-9: the config step is shown before the daemon launch.
  assert.ok(at('[start] Config check passed') < at('await startDaemon('));
});
