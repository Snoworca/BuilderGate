// FR-BGSTAB-041: a zsh session loads the cwd/OSC 133 hooks through ZDOTDIR instead of typing a
// `precmd() { ... }` definition into the PTY, which echoed on screen and replaced the user's own
// precmd.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SessionManager } from './SessionManager.js';

interface SpawnCall { file: string; env: Record<string, string> }

function setup(platform: NodeJS.Platform) {
  const calls: SpawnCall[] = [];
  const writes: string[] = [];
  const manager = new SessionManager({
    pty: {
      termName: 'xterm-256color',
      defaultCols: 80,
      defaultRows: 24,
      useConpty: true,
      scrollbackLines: 100,
      maxSnapshotBytes: 1024,
      shell: 'zsh',
    },
    session: { idleDelayMs: 200 },
  }, {
    platform,
    isCommandAvailableFn: () => true,
    spawnPty: ((file: string, _args: string[], options: { env: Record<string, string> }) => {
      calls.push({ file, env: options.env });
      return {
        pid: 4243,
        onData: () => {},
        onExit: () => {},
        write: (data: string) => { writes.push(data); },
        resize: () => {},
        kill: () => {},
      };
    }) as never,
  });
  return { manager, calls, writes };
}

function teardown(manager: SessionManager, ids: string[]): void {
  for (const id of ids) manager.deleteSession(id, 'direct-session-delete');
  manager.stopAllCwdWatching();
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('FR-BGSTAB-041 AC-1 AC-2: a zsh session gets ZDOTDIR integration and nothing is typed into it', async () => {
  const { manager, calls, writes } = setup('darwin');
  const id = manager.createSession('zsh-integration', 'zsh').id;
  try {
    assert.equal(calls.length, 1);
    const env = calls[0].env;
    assert.ok(env.ZDOTDIR, 'ZDOTDIR was not set');
    assert.ok(fs.existsSync(path.join(env.ZDOTDIR, '.zshrc')), `no .zshrc in ${env.ZDOTDIR}`);
    assert.ok(fs.existsSync(path.join(env.ZDOTDIR, '.zshenv')), `no .zshenv in ${env.ZDOTDIR}`);
    assert.equal(env.BUILDERGATE_CWD_FILE, manager.getCwdFilePath(id));
    assert.equal(env.BUILDERGATE_USER_ZDOTDIR, process.env.ZDOTDIR || os.homedir());

    await wait(800); // the old hook was written 500 ms after spawn
    assert.deepEqual(writes.filter((w) => /precmd|PROMPT_COMMAND|buildergate-cwd/.test(w)), []);
  } finally {
    teardown(manager, [id]);
  }
});

test('FR-BGSTAB-041 AC-4: Windows hosts keep the existing hook path', async () => {
  const { manager, calls } = setup('win32');
  const id = manager.createSession('zsh-integration-win', 'zsh').id;
  try {
    assert.equal(calls[0].env.ZDOTDIR, process.env.ZDOTDIR);
    // Not set by this session; a test run inside a BuilderGate terminal inherits its own value.
    assert.equal(calls[0].env.BUILDERGATE_CWD_FILE, process.env.BUILDERGATE_CWD_FILE);
  } finally {
    teardown(manager, [id]);
  }
});

function findZsh(): string | null {
  for (const candidate of ['/bin/zsh', '/usr/bin/zsh', '/opt/homebrew/bin/zsh']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

test('FR-BGSTAB-041 AC-3: real zsh sources the user files, keeps the user precmd, writes the cwd and restores ZDOTDIR', (t) => {
  const zsh = findZsh();
  if (!zsh) { t.skip('zsh is not installed'); return; }
  const { manager, calls } = setup('darwin');
  const id = manager.createSession('zsh-integration-real', 'zsh').id;
  const integrationDir = calls[0].env.ZDOTDIR;
  teardown(manager, [id]);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-zsh-home-'));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bg-zsh-work-')));
  try {
    const out = (name: string) => path.join(home, name);
    fs.writeFileSync(out('.zshenv'), `print -r -- loaded > ${JSON.stringify(out('zshenv.mark'))}\n`);
    fs.writeFileSync(out('.zshrc'), [
      `print -r -- loaded > ${JSON.stringify(out('zshrc.mark'))}`,
      `precmd() { print -r -- ran >> ${JSON.stringify(out('user-precmd.mark'))}; }`,
      '',
    ].join('\n'));
    const cwdFile = out('cwd.txt');
    const script = [
      `cd ${JSON.stringify(work)}`,
      `print -r -- "$ZDOTDIR" > ${JSON.stringify(out('zdotdir.txt'))}`,
      `print -r -- "$HISTFILE" > ${JSON.stringify(out('histfile.txt'))}`,
      'exit',
      '',
    ].join('\n');
    execFileSync(zsh, ['-i'], {
      input: script,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: home,
        TERM: 'xterm-256color',
        ZDOTDIR: integrationDir,
        BUILDERGATE_USER_ZDOTDIR: home,
        BUILDERGATE_CWD_FILE: cwdFile,
      },
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 15000,
    });

    assert.equal(fs.existsSync(out('zshenv.mark')), true, 'user .zshenv was not sourced');
    assert.equal(fs.existsSync(out('zshrc.mark')), true, 'user .zshrc was not sourced');
    assert.ok(fs.existsSync(out('user-precmd.mark')), 'the user precmd did not run');
    assert.equal(fs.readFileSync(cwdFile, 'utf8'), work);
    assert.equal(fs.readFileSync(out('zdotdir.txt'), 'utf8').trim(), home);
    // macOS /etc/zshrc sets HISTFILE from ZDOTDIR before the user's .zshrc runs; history must
    // still go to the user's directory, never into the integration directory.
    const histfile = fs.readFileSync(out('histfile.txt'), 'utf8').trim();
    assert.ok(!histfile.startsWith(integrationDir), `HISTFILE points into the integration dir: ${histfile}`);
    assert.deepEqual(fs.readdirSync(integrationDir).sort(), ['.zlogin', '.zprofile', '.zshenv', '.zshrc']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// FR-BGSTAB-041 AC-5: the OSC 133;B marker in PS1 is wrapped as zero-width, as the shells require
// for invisible sequences in a prompt. (Measured 2026-11-30: not the cause of #302; see AC-6.)
test('FR-BGSTAB-041 AC-5: the prompt marker is wrapped so the shell does not count it as width', (t) => {
  const zsh = findZsh();
  if (!zsh) { t.skip('zsh is not installed'); return; }
  const { manager, calls } = setup('darwin');
  const id = manager.createSession('zsh-integration-ps1', 'zsh').id;
  const integrationDir = calls[0].env.ZDOTDIR;
  teardown(manager, [id]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-zsh-ps1-'));
  try {
    fs.writeFileSync(path.join(home, '.zshrc'), "PS1='%n> '\n");
    const out = path.join(home, 'ps1.txt');
    execFileSync(zsh, ['-i'], {
      input: `print -rn -- "$PS1" > ${JSON.stringify(out)}\nexit\n`,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TERM: 'xterm-256color', ZDOTDIR: integrationDir, BUILDERGATE_USER_ZDOTDIR: home },
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 15000,
    });
    const ps1 = fs.readFileSync(out, 'utf8');
    assert.ok(ps1.startsWith('%n> '), `the user prompt is kept: ${JSON.stringify(ps1)}`);
    assert.ok(ps1.endsWith('%{\u001b]133;B\u0007%}'), `the marker is zero-width: ${JSON.stringify(ps1)}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('FR-BGSTAB-041 AC-5: bash wraps the same marker in \\[ \\]', () => {
  const script = fs.readFileSync(new URL('../shell-integration/bash-osc133.sh', import.meta.url), 'utf8');
  assert.match(script, /PS1="\$\{PS1\}"'\\\[\\e\]133;B\\a\\\]'/);
  assert.doesNotMatch(script, /PS1="\$\{PS1\}"\$'\\e\]133;B\\a'/);
});
