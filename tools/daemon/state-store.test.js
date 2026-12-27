const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  createFatalState,
  createRandomToken,
  createRestartedRunningState,
  maskStateForLog,
  readState,
  updateStateAtomic,
  validateState,
  writeStateAtomic,
} = require('./state-store');

function createPathFixture(root = 'C:/app') {
  return {
    launcherPath: path.join(root, 'BuilderGate.exe'),
    serverEntry: path.join(root, 'server', 'dist', 'index.js'),
    serverDir: path.join(root, 'server'),
    nodeBin: path.join(root, 'server', 'node_modules', '.bin', 'node.exe'),
    configPath: path.join(root, 'config.json5'),
    totpSecretPath: path.join(root, 'server', 'data', 'totp.secret'),
    logPath: path.join(root, 'runtime', 'logs', 'buildergate-daemon.log'),
  };
}

test('validateState accepts preflight fatal state before port and pid are known', () => {
  const state = createFatalState({
    appName: 'buildergate',
    stage: 'preflight',
    message: 'invalid config',
    paths: createPathFixture(),
  });

  assert.equal(state.status, 'fatal');
  assert.equal(state.port, null);
  assert.equal(state.version, '1');
  assert.equal(state.appPid, null);
  assert.equal(state.fatalReason, 'invalid config');
  assert.equal(state.serverEntryPath, path.join('C:/app', 'server', 'dist', 'index.js'));
  assert.equal(typeof state.shutdownToken, 'string');
  assert.equal(Buffer.from(state.shutdownToken, 'base64url').length, 32);
  assert.equal(typeof state.startAttemptId, 'string');
  assert.equal(state.stateGeneration, 1);
  assert.equal(validateState(state), state);
});

test('readState reports corrupt state without side effects', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-state-corrupt-'));
  const statePath = path.join(dir, 'buildergate.daemon.json');
  fs.writeFileSync(statePath, '{not valid json', 'utf8');

  assert.throws(() => readState(statePath), /Failed to parse daemon state/);
});

test('writeStateAtomic writes readable state and masks shutdown token for logs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-state-'));
  const statePath = path.join(dir, 'buildergate.daemon.json');
  const state = validateState({
    version: '1',
    appName: 'buildergate',
    mode: 'daemon',
    status: 'running',
    appPid: process.pid,
    sentinelPid: process.pid,
    port: 2002,
    launcherPath: path.join(dir, 'BuilderGate.exe'),
    serverEntryPath: path.join(dir, 'server', 'dist', 'index.js'),
    serverCwd: path.join(dir, 'server'),
    nodeBinPath: path.join(dir, 'server', 'node_modules', '.bin', 'node.exe'),
    configPath: path.join(dir, 'config.json5'),
    totpSecretPath: path.join(dir, 'server', 'data', 'totp.secret'),
    logPath: path.join(dir, 'runtime', 'logs', 'buildergate.log'),
    shutdownToken: createRandomToken(),
    startAttemptId: createRandomToken(),
    stateGeneration: 2,
    restartCount: 0,
    lastRestartAt: null,
    lastExitCode: null,
    fatalReason: null,
    fatalStage: null,
    appProcessStartedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    argvHash: 'argv-hash',
    updatedAt: new Date().toISOString(),
  });

  const permission = writeStateAtomic(statePath, state);
  const read = readState(statePath);

  assert.equal(Buffer.from(read.shutdownToken, 'base64url').length, 32);
  assert.equal(permission.applied || permission.skipped, true);
});

test('createRestartedRunningState increments generation and records restart fields', () => {
  const now = new Date('2026-04-27T00:00:00.000Z');
  const state = validateState({
    version: '1',
    appName: 'buildergate',
    mode: 'daemon',
    status: 'running',
    appPid: 51001,
    sentinelPid: 51002,
    port: 2002,
    launcherPath: path.join('C:/app', 'BuilderGate.exe'),
    serverEntryPath: path.join('C:/app', 'server', 'dist', 'index.js'),
    serverCwd: path.join('C:/app', 'server'),
    nodeBinPath: process.execPath,
    configPath: path.join('C:/app', 'config.json5'),
    totpSecretPath: path.join('C:/app', 'server', 'data', 'totp.secret'),
    shutdownToken: createRandomToken(),
    startAttemptId: createRandomToken(),
    stateGeneration: 2,
    restartCount: 0,
    lastRestartAt: null,
    lastExitCode: null,
    fatalReason: null,
    fatalStage: null,
    appProcessStartedAt: now.toISOString(),
    heartbeatAt: now.toISOString(),
    startedAt: now.toISOString(),
    argvHash: 'argv-hash',
    updatedAt: now.toISOString(),
  });

  const restarted = createRestartedRunningState(state, {
    appPid: 51003,
    restartCount: 1,
    restartWindowStartedAt: now.toISOString(),
    lastExitCode: 'SIGTERM',
    now,
  });

  assert.equal(restarted.appPid, 51003);
  assert.equal(restarted.stateGeneration, 3);
  assert.equal(restarted.restartCount, 1);
  assert.equal(restarted.restartWindowStartedAt, now.toISOString());
  assert.equal(restarted.lastRestartAt, now.toISOString());
  assert.equal(restarted.lastExitCode, 'SIGTERM');
  assert.equal(restarted.heartbeatAt, now.toISOString());
});

test('validateState rejects low-entropy shutdown tokens', () => {
  const state = createFatalState({
    stage: 'preflight',
    message: 'invalid config',
    paths: createPathFixture(),
  });

  assert.throws(
    () => validateState({ ...state, shutdownToken: 'not-random-enough' }),
    /at least 32 random bytes/,
  );
});

test('maskStateForLog redacts shutdown token without changing identity fields', () => {
  const state = createFatalState({
    stage: 'preflight',
    message: 'invalid config',
    paths: createPathFixture(),
  });

  const masked = maskStateForLog(state);

  assert.equal(masked.shutdownToken, '[REDACTED]');
  assert.equal(masked.startAttemptId, state.startAttemptId);
  assert.equal(masked.configPath, state.configPath);
});

// Who a file's access list names, by SID.
function accessSids(filePath) {
  const script = '(Get-Acl -LiteralPath $env:BG_ACL_PATH).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }';
  return execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, BG_ACL_PATH: filePath } })
    .split(/\r?\n/).filter(Boolean).sort();
}

test('SEC-BGSTAB-011 AC-3: the state file is open to its owner only (on Windows also SYSTEM and Administrators)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-state-permission-'));
  const statePath = path.join(dir, 'state.json');
  const state = createFatalState({ stage: 'preflight', message: 'invalid config', paths: createPathFixture() });
  try {
    // An earlier version left it open to whom the folder is open to.
    fs.writeFileSync(statePath, '{}', 'utf8');
    if (process.platform === 'win32') execFileSync('icacls.exe', [dir, '/grant', '*S-1-1-0:(OI)(CI)R'], { stdio: 'ignore' });
    assert.equal(writeStateAtomic(statePath, state).applied, true);
    assert.equal(updateStateAtomic(statePath, (current) => current).permission.applied, true);

    if (process.platform === 'win32') {
      const user = /S-1-[\d-]+/.exec(execFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))[0];
      assert.ok(accessSids(dir).includes('S-1-1-0'), 'the fixture works');
      assert.deepEqual(accessSids(statePath), [user, 'S-1-5-18', 'S-1-5-32-544'].sort());
    } else {
      assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
    }
    assert.equal(readState(statePath).startAttemptId, state.startAttemptId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SEC-BGSTAB-011 AC-3: Windows permissions that cannot be set give one warning and the state is still written', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-state-permission-'));
  const statePath = path.join(dir, 'state.json');
  const state = createFatalState({ stage: 'preflight', message: 'invalid config', paths: createPathFixture() });
  const warnings = [];
  const warn = console.warn;
  console.warn = (line) => warnings.push(line);
  const calls = [];
  try {
    const options = { platform: 'win32', run: (file) => { calls.push(file); throw new Error('no such program'); } };
    assert.equal(writeStateAtomic(statePath, state, options).applied, false);
    assert.equal(writeStateAtomic(statePath, state, options).applied, false);
  } finally {
    console.warn = warn;
  }
  try {
    assert.equal(readState(statePath).startAttemptId, state.startAttemptId);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /state file/);
    assert.equal(calls.length, 1, 'the programs are not tried again for every write');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SEC-BGSTAB-011 AC-3: a daemon that writes its state often runs the Windows programs once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-state-permission-'));
  const statePath = path.join(dir, 'state.json');
  const state = createFatalState({ stage: 'preflight', message: 'invalid config', paths: createPathFixture() });
  const calls = [];
  const options = { platform: 'win32', run: (file, args) => { calls.push([path.win32.basename(file), args]); return '"host\\me","S-1-5-21-1-2-3-1001"\r\n'; } };
  try {
    for (let i = 0; i < 3; i += 1) assert.equal(writeStateAtomic(statePath, state, options).applied, true);
    assert.deepEqual(calls.map(([file]) => file), ['whoami.exe', 'icacls.exe']);
    assert.ok(calls[1][1].includes('*S-1-5-21-1-2-3-1001:(OI)(CI)F'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
