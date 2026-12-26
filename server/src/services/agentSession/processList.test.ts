import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectAgentFromProcesses } from './agentSessionResolver.js';
import { listProcesses, parseEtime, parsePsCommandNames, parsePsOutput } from './processList.js';

// FR-AITUI-006 AC-1, issue #487: the process table must be readable on macOS too.
// `etimes` is a Linux procps keyword that BSD ps rejects, so every non-Windows
// platform asks for `etime` ([[dd-]hh:]mm:ss), which both understand. macOS
// prints `comm` as a full path that may contain spaces and cuts it to 16
// characters unless it is the last column, so the names come from their own
// `pid=,comm=` listing.

const NOW = Date.parse('2026-12-24T00:00:00.000Z');

test('parseEtime reads mm:ss, hh:mm:ss and dd-hh:mm:ss', () => {
  assert.equal(parseEtime('05:03'), 5 * 60 + 3);
  assert.equal(parseEtime('01:02:03'), 3600 + 2 * 60 + 3);
  assert.equal(parseEtime('24-04:48:55'), ((24 * 24 + 4) * 60 + 48) * 60 + 55);
  assert.equal(parseEtime('153-23:50:43'), ((153 * 24 + 23) * 60 + 50) * 60 + 43);
});

test('parseEtime refuses what is not an elapsed time', () => {
  assert.equal(parseEtime(''), undefined);
  assert.equal(parseEtime('-'), undefined);
  assert.equal(parseEtime('12345'), undefined);
  assert.equal(parseEtime('1:2:3:4'), undefined);
});

test('parsePsOutput turns a macOS etime into the start time', () => {
  const text = [
    '  101     1       05:03 /bin/zsh -l',
    '  102   101    01:02:03 /Users/me/.local/bin/claude --resume abc',
    '  103   101 24-04:48:55 node /usr/local/bin/codex',
  ].join('\n');

  const rows = parsePsOutput(text, NOW);

  assert.deepEqual(rows.map((row) => row.createdAtMs), [
    NOW - 303 * 1000,
    NOW - 3723 * 1000,
    NOW - (((24 * 24 + 4) * 60 + 48) * 60 + 55) * 1000,
  ]);
  assert.deepEqual(rows.map((row) => [row.pid, row.ppid]), [[101, 1], [102, 101], [103, 101]]);
  assert.equal(rows[1].commandLine, '/Users/me/.local/bin/claude --resume abc');
});

test('parsePsOutput keeps a process whose etime cannot be read, without a start time', () => {
  const rows = parsePsOutput('  104   101 ?? /usr/bin/vim notes.md\n', NOW);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].pid, 104);
  assert.equal('createdAtMs' in rows[0], false);
  assert.equal(rows[0].commandLine, '/usr/bin/vim notes.md');
});

test('parsePsCommandNames keeps a full macOS command path with spaces', () => {
  const names = parsePsCommandNames([
    '  620 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper (Renderer)',
    ' 1517 /Users/me/.local/bin/claude',
    '    7 -zsh',
  ].join('\n'));

  assert.equal(names.get(620), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper (Renderer)');
  assert.equal(names.get(1517), '/Users/me/.local/bin/claude');
  assert.equal(names.get(7), '-zsh');
});

test('parsePsOutput takes the name from the comm listing and leaves the arguments whole', () => {
  const names = parsePsCommandNames('  620 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n');
  const rows = parsePsOutput(
    '  620     1    02:01:01 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer\n',
    NOW,
    names,
  );

  assert.equal(rows[0].name, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.equal(rows[0].commandLine, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer');
});

test('parsePsOutput falls back to the first argument when a process has no comm entry', () => {
  const rows = parsePsOutput('  105   101       00:01 claude bg-pty-host\n', NOW, new Map());

  assert.equal(rows[0].name, 'claude');
  assert.equal(rows[0].commandLine, 'claude bg-pty-host');
});

test('a macOS claude whose process title is its version is still found as the agent', () => {
  // Measured 2026-12-24 on macOS 15: ucomm is "2.1.318", comm is the full path.
  const names = parsePsCommandNames('  201 /Users/me/.local/bin/claude\n');
  const rows = parsePsOutput('  201   200    00:10 /Users/me/.local/bin/claude\n', NOW, names);

  assert.equal(detectAgentFromProcesses(rows)?.agent, 'claude');
});

function fakeRun(outputs: Record<string, string>) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const run = async (file: string, args: string[]) => {
    calls.push({ file, args });
    const key = `${file} ${args.join(' ')}`;
    if (!(key in outputs)) throw new Error(`unexpected command: ${key}`);
    return outputs[key];
  };
  return { calls, run };
}

for (const [platform, groups] of [['darwin', { group: 300, groupInFront: 301 }], ['linux', {}]] as const) {
  test(`listProcesses on ${platform} asks ps for etime, never etimes, and joins the names`, async () => {
    const { calls, run } = fakeRun({
      'ps -eo pid=,comm=': '  301 /Users/me/.local/bin/claude\n  300 -zsh\n',
      'ps -eo pid=,ppid=,etime=,args=': '  300     1    10:00 -zsh\n  301   300    00:30 /Users/me/.local/bin/claude\n',
      'ps -eo pid=,ppid=,pgid=,tpgid=,etime=,args=': '  300     1  300  301    10:00 -zsh\n  301   300  300  301    00:30 /Users/me/.local/bin/claude\n',
    });

    const rows = await listProcesses({ platform, run, now: () => NOW });

    assert.equal(calls.some((call) => call.args.join(' ').includes('etimes')), false);
    assert.deepEqual(rows, [
      { pid: 300, ppid: 1, ...groups, createdAtMs: NOW - 600_000, name: '-zsh', commandLine: '-zsh' },
      { pid: 301, ppid: 300, ...groups, createdAtMs: NOW - 30_000, name: '/Users/me/.local/bin/claude', commandLine: '/Users/me/.local/bin/claude' },
    ]);
  });
}

test('listProcesses on Windows still reads Win32_Process through PowerShell', async () => {
  const calls: string[] = [];
  const run = async (file: string, args: string[]) => {
    calls.push(file);
    assert.match(args.join(' '), /Get-CimInstance Win32_Process/);
    return JSON.stringify([{ ProcessId: 40, ParentProcessId: 10, Name: 'claude.exe', CommandLine: 'claude.exe', Created: 1000 }]);
  };

  const rows = await listProcesses({ platform: 'win32', run, now: () => NOW });

  assert.deepEqual(calls, ['powershell.exe']);
  assert.deepEqual(rows, [{ pid: 40, ppid: 10, name: 'claude.exe', createdAtMs: 1000, commandLine: 'claude.exe' }]);
});

// FR-TGS-002 AC-9
test('parsePsOutput reads the process groups where ps was asked for them, and does not take arguments for them', () => {
  const rows = parsePsOutput('  300     1  300    -1    10:00 sleep 5 6\n  301   300    00:30 7 8 sleep\n', NOW);

  assert.deepEqual(rows.map(({ pid, group, groupInFront, commandLine }) => [pid, group, groupInFront, commandLine]), [
    [300, 300, -1, 'sleep 5 6'],
    [301, undefined, undefined, '7 8 sleep'],
  ]);
});
