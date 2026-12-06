const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { maskSecretText } = require('./log');
const {
  QUIET_NOTICE_MS,
  reportStartFailure,
  startStartupConsole,
} = require('./startup-console');

function createLogFixture(initialContent) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildergate-startup-console-'));
  const logPath = path.join(dir, 'runtime', 'buildergate-daemon.log');
  if (initialContent !== undefined) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, initialContent);
  }
  return logPath;
}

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
  };
}

function createClock() {
  let current = 1_700_000_000_000;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

function accessDenied(syscall, target) {
  const error = new Error('EACCES: permission denied, ' + syscall + " '" + target + "'");
  error.code = 'EACCES';
  error.syscall = syscall;
  return error;
}

// The real file system, with switches that make the log unreadable the way a locked-down
// directory does: every stat or every open fails with EACCES.
function createSwitchableFs() {
  const state = { failStat: false, failOpen: false };
  return {
    state,
    statSync(target, options) {
      if (state.failStat) {
        throw accessDenied('stat', target);
      }
      return fs.statSync(target, options);
    },
    openSync(target, flags) {
      if (state.failOpen) {
        throw accessDenied('open', target);
      }
      return fs.openSync(target, flags);
    },
    readSync: (...args) => fs.readSync(...args),
    closeSync: (fd) => fs.closeSync(fd),
  };
}

const isUnreadableNotice = (line) => /^\[start\] Cannot read the daemon log/.test(line);

function follow(logPath, options = {}) {
  const lines = [];
  const timers = createFakeTimers();
  const clock = createClock();
  const startupConsole = startStartupConsole({
    logPath,
    write: (line) => lines.push(line),
    now: clock.now,
    timers,
    ...options,
  });
  assert.equal(timers.created.length, 1, 'following the log schedules exactly one poll timer');
  return { lines, timers, clock, startupConsole, poll: timers.created[0] };
}

test('FR-BGSTAB-044 AC-1: a line appended to the daemon log reaches the console on the next poll, at most 1 second later', () => {
  const logPath = createLogFixture('line from an earlier run\n');
  const { lines, clock, poll, startupConsole } = follow(logPath);

  assert.ok(poll.ms > 0 && poll.ms <= 1000, 'poll interval ' + poll.ms + 'ms must be within 1 second');

  fs.appendFileSync(logPath, '[Crypto] Master key loaded\n');
  clock.advance(poll.ms);
  poll.fn();

  // Only what was written after following began: the earlier run's line is not replayed.
  assert.deepEqual(lines, ['[Crypto] Master key loaded']);
  startupConsole.stop();
});

test('FR-BGSTAB-044 AC-1: an unfinished line is held until its newline arrives', () => {
  const logPath = createLogFixture('');
  const { lines, poll, startupConsole } = follow(logPath);

  fs.appendFileSync(logPath, '[Workspace] 3 orphan');
  poll.fn();
  assert.deepEqual(lines, []);

  fs.appendFileSync(logPath, ' tab(s) recovered\r\n[SessionSnapshot] Auto-restore: 2 session(s)\n');
  poll.fn();
  assert.deepEqual(lines, [
    '[Workspace] 3 orphan tab(s) recovered',
    '[SessionSnapshot] Auto-restore: 2 session(s)',
  ]);
  startupConsole.stop();
});

test('FR-BGSTAB-044 AC-1: a multi-byte character split across two reads is shown whole', () => {
  const logPath = createLogFixture('');
  const { lines, poll, startupConsole } = follow(logPath);
  const text = '[Memory] 복원 완료\n';
  const bytes = Buffer.from(text, 'utf8');
  const splitInsideCharacter = Buffer.from('[Memory] ', 'utf8').length + 1;

  fs.appendFileSync(logPath, bytes.subarray(0, splitInsideCharacter));
  poll.fn();
  fs.appendFileSync(logPath, bytes.subarray(splitInsideCharacter));
  poll.fn();

  assert.deepEqual(lines, ['[Memory] 복원 완료']);
  startupConsole.stop();
});

test('FR-BGSTAB-044 AC-1: the log file may not exist yet when following begins', () => {
  const logPath = createLogFixture();
  const { lines, poll, startupConsole } = follow(logPath);

  poll.fn();
  assert.deepEqual(lines, []);

  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, '[CommandPreset] Loaded 4 preset(s)\n');
  poll.fn();
  assert.deepEqual(lines, ['[CommandPreset] Loaded 4 preset(s)']);
  startupConsole.stop();
});

test('FR-BGSTAB-044 AC-1: a log that was rotated away is read again from its start', () => {
  const logPath = createLogFixture('a long line that belongs to the generation before the rotation\n');
  const { lines, poll, startupConsole } = follow(logPath);

  fs.renameSync(logPath, logPath + '.1');
  fs.writeFileSync(logPath, 'first line after rotation\n');
  poll.fn();

  assert.deepEqual(lines, ['first line after rotation']);
  startupConsole.stop();
});

test('FR-BGSTAB-044 AC-2: ten quiet seconds produce one waiting line that carries the elapsed time', () => {
  const logPath = createLogFixture('');
  const { lines, clock, poll, startupConsole } = follow(logPath);
  assert.equal(QUIET_NOTICE_MS, 10000);

  clock.advance(9750);
  poll.fn();
  assert.deepEqual(lines, []);

  clock.advance(250);
  poll.fn();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[start\] Still waiting/);
  assert.match(lines[0], /\b10s\b/);

  // One line per quiet period, not one per poll.
  clock.advance(250);
  poll.fn();
  assert.equal(lines.length, 1);

  // A new log line restarts the quiet period.
  clock.advance(4750);
  fs.appendFileSync(logPath, '[Decision] Store loaded\n');
  poll.fn();
  assert.deepEqual(lines.slice(1), ['[Decision] Store loaded']);

  clock.advance(9750);
  poll.fn();
  assert.equal(lines.length, 2);

  clock.advance(250);
  poll.fn();
  assert.equal(lines.length, 3);
  assert.match(lines[2], /^\[start\] Still waiting/);
  assert.match(lines[2], /\b25s\b/);
  startupConsole.stop();
});

test('FR-BGSTAB-044 AC-5: stop shows what is already in the log, ends the polling and shows nothing afterwards', () => {
  const logPath = createLogFixture('');
  const { lines, timers, poll, startupConsole } = follow(logPath);

  fs.appendFileSync(logPath, 'HTTPS server listening on port 2002\n');
  startupConsole.stop();
  assert.deepEqual(lines, ['HTTPS server listening on port 2002']);
  assert.equal(timers.active.size, 0);

  fs.appendFileSync(logPath, 'written after the launcher stopped following\n');
  poll.fn();
  startupConsole.stop();
  assert.deepEqual(lines, ['HTTPS server listening on port 2002']);
});

test('FR-BGSTAB-044 AC-6: every log line shown has passed maskSecretText', () => {
  const logPath = createLogFixture('');
  const { lines, poll, startupConsole } = follow(logPath);
  const rawLines = [
    '[Config] auth.password: "hunter2-plain"',
    'shutdownToken=abc123tokenvalue',
    '[TOTP] secret: JBSWY3DPEHPK3PXP',
    '{"jwtSecret":"s3cr3t-jwt"}',
  ];

  fs.appendFileSync(logPath, rawLines.join('\n') + '\n');
  poll.fn();

  assert.deepEqual(lines, rawLines.map((line) => maskSecretText(line)));
  const shown = lines.join('\n');
  for (const secret of ['hunter2-plain', 'abc123tokenvalue', 'JBSWY3DPEHPK3PXP', 's3cr3t-jwt']) {
    assert.equal(shown.includes(secret), false, secret + ' must not reach the console');
  }
  startupConsole.stop();
});

test('FR-BGSTAB-044 AC-3: the error lines the app wrote are remembered for the failure summary', () => {
  const logPath = createLogFixture('');
  const { startupConsole } = follow(logPath);

  fs.appendFileSync(logPath, [
    '[Crypto] Master key loaded',
    '[Fatal] Failed to start server: Error: listen EADDRINUSE: address already in use :::2002',
    '    at Server.setupListenHandle [as _listen2] (node:net:1908:16)',
    '',
  ].join('\n'));
  startupConsole.stop();

  assert.deepEqual(startupConsole.lastErrorLines(), [
    '[Fatal] Failed to start server: Error: listen EADDRINUSE: address already in use :::2002',
  ]);
});

test('FR-BGSTAB-044 AC-3 AC-4: a failure report names the reason, the last error lines and the log file path', () => {
  const lines = [];
  const logPath = path.join(os.tmpdir(), 'buildergate-report', 'runtime', 'buildergate-daemon.log');

  reportStartFailure({
    reason: 'BuilderGate stopped before it was ready',
    logPath,
    errorLines: ['[Fatal] Failed to start server: Error: listen EADDRINUSE'],
    write: (line) => lines.push(line),
  });

  assert.equal(lines[0], '[start] Failed: BuilderGate stopped before it was ready');
  assert.ok(lines.some((line) => line.includes('[Fatal] Failed to start server: Error: listen EADDRINUSE')));
  assert.equal(lines[lines.length - 1], '[start] Log file: ' + logPath);
});

test('FR-BGSTAB-044 AC-6: a failure report masks secrets in the reason and the error lines', () => {
  const lines = [];

  reportStartFailure({
    reason: 'config rejected: password="hunter2-plain"',
    logPath: path.join(os.tmpdir(), 'buildergate-daemon.log'),
    errorLines: ['[Fatal] bad token=abc123tokenvalue'],
    write: (line) => lines.push(line),
  });

  const shown = lines.join('\n');
  assert.equal(shown.includes('hunter2-plain'), false);
  assert.equal(shown.includes('abc123tokenvalue'), false);
  assert.match(shown, /\[REDACTED\]/);
});

// Following the log is a convenience. Review of #379 found that a log that could not be read made
// stop() throw after the app was ready, and the launcher then cleaned up a healthy daemon.
test('FR-BGSTAB-044 AC-5: a log whose size cannot be read never throws from start, poll or stop, and says so once', () => {
  const logPath = createLogFixture('');
  const fileSystem = createSwitchableFs();
  fileSystem.state.failStat = true;

  const { lines, timers, poll, startupConsole } = follow(logPath, { fileSystem });
  poll.fn();
  poll.fn();
  startupConsole.stop();

  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(isUnreadableNotice(lines[0]), lines[0]);
  assert.match(lines[0], /EACCES/);
  assert.equal(timers.active.size, 0);
});

test('FR-BGSTAB-044 AC-5: a log that becomes unreadable while it is followed does not throw from poll or stop', () => {
  const logPath = createLogFixture('');
  const fileSystem = createSwitchableFs();
  const { lines, poll, startupConsole } = follow(logPath, { fileSystem });

  fs.appendFileSync(logPath, '[Crypto] Master key loaded\n');
  poll.fn();
  fileSystem.state.failStat = true;
  poll.fn();
  startupConsole.stop();

  assert.equal(lines[0], '[Crypto] Master key loaded');
  assert.equal(lines.filter(isUnreadableNotice).length, 1, lines.join('\n'));
  assert.equal(lines.length, 2);
});

test('FR-BGSTAB-044 AC-5: a log that cannot be opened is reported once, not on every poll', () => {
  const logPath = createLogFixture('');
  const fileSystem = createSwitchableFs();
  const { lines, poll, startupConsole } = follow(logPath, { fileSystem });

  fs.appendFileSync(logPath, '[Crypto] Master key loaded\n');
  fileSystem.state.failOpen = true;
  poll.fn();
  poll.fn();
  startupConsole.stop();

  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(isUnreadableNotice(lines[0]), lines[0]);
});

test('FR-BGSTAB-044 AC-1: a log that becomes readable again is followed from where it stopped', () => {
  const logPath = createLogFixture('');
  const fileSystem = createSwitchableFs();
  const { lines, poll, startupConsole } = follow(logPath, { fileSystem });

  fileSystem.state.failStat = true;
  fs.appendFileSync(logPath, 'written while the log could not be read\n');
  poll.fn();
  fileSystem.state.failStat = false;
  poll.fn();
  startupConsole.stop();

  assert.deepEqual(lines.filter((line) => !isUnreadableNotice(line)), ['written while the log could not be read']);
});

// Which log lines the failure summary repeats as "Last error". The old pattern was the word
// "error" in any case: it missed every exception class but Error and took telemetry for errors.
const ERROR_LINE_CASES = [
  ['[Fatal] Failed to start server: Error: listen EADDRINUSE: address already in use :::2002', true],
  ['[Fatal] Uncaught exception: the server could not start', true],
  ["TypeError: Cannot read properties of undefined (reading 'port')", true],
  ['SyntaxError: Unexpected token } in JSON at position 12', true],
  ['ReferenceError: config is not defined', true],
  ["Error: ENOENT: no such file or directory, open '/srv/buildergate/certs/server.pem'", true],
  ['[Config] Failed to load: ZodError: server.port must be a number', true],
  ['  error: null,', false],
  ['[WS] error handler registered', false],
  ['  lastError: null,', false],
  ['[Crypto] Master key loaded', false],
];

for (const [line, isError] of ERROR_LINE_CASES) {
  test('FR-BGSTAB-044 AC-3: ' + (isError ? 'an error line' : 'a harmless line') + ' is ' + (isError ? '' : 'not ') + 'kept for the failure summary: ' + line.trim(), () => {
    const logPath = createLogFixture('');
    const { startupConsole } = follow(logPath);

    fs.appendFileSync(logPath, line + '\n');
    startupConsole.stop();

    assert.deepEqual(startupConsole.lastErrorLines(), isError ? [line] : []);
  });
}
