// SEC-GIT-002 AC-4, AC-6, AC-7: the environment and fixed options of a git write.
// Run: cwd=server/, npx tsx --test src/services/git/gitWriteEnv.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGitCommand } from './gitRunner.js';
import {
  NO_PROMPT_ENV,
  WRITE_GIT_OPTIONS,
  effectiveSshCommand,
  noPromptSshCommand,
  redactCredentials,
  sshKind,
  terminalLikeEnv,
} from './gitWriteEnv.js';

const optionValues = () => WRITE_GIT_OPTIONS.filter((o, i) => WRITE_GIT_OPTIONS[i - 1] === '-c');

// @req SEC-GIT-002 AC-4
test('SEC-GIT-002 AC-4: every write turns off fsmonitor, external diff and submodule recursion', () => {
  for (const opt of ['core.fsmonitor=false', 'diff.external=', 'submodule.recurse=false', 'core.quotepath=off', 'color.ui=never']) {
    assert.ok(optionValues().includes(opt), opt);
  }
  // A write takes the locks it needs; only reads skip them.
  assert.ok(!WRITE_GIT_OPTIONS.includes('--no-optional-locks'));
});

// @req REL-GIT-001 AC-4
test('REL-GIT-001 AC-4: an HTTP transfer stalled for 60 s ends git by itself', () => {
  assert.ok(optionValues().includes('http.lowSpeedLimit=1000'));
  assert.ok(optionValues().includes('http.lowSpeedTime=60'));
});

// @req SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: no terminal prompt, no GCM window, and both askpass variables set to empty strings', () => {
  assert.equal(NO_PROMPT_ENV.GIT_TERMINAL_PROMPT, '0');
  assert.equal(NO_PROMPT_ENV.GCM_INTERACTIVE, 'never');
  // Present and empty: removed, git would run core.askPass or SSH_ASKPASS (git 2.45, measured).
  assert.ok(Object.hasOwn(NO_PROMPT_ENV, 'GIT_ASKPASS') && NO_PROMPT_ENV.GIT_ASKPASS === '');
  assert.ok(Object.hasOwn(NO_PROMPT_ENV, 'SSH_ASKPASS') && NO_PROMPT_ENV.SSH_ASKPASS === '');
});

// @req SEC-GIT-002 AC-4
test('SEC-GIT-002 AC-4: the environment is the terminal one, without the server\'s own variables', () => {
  const source = {
    PATH: 'C:\\bin', HOME: '/home/u', GIT_SSH_COMMAND: 'ssh -i k', MY_CLAUDE_CODE_SETTING: 'keep',
    CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'host', CLAUDE_PID: '1', AI_AGENT: 'agent',
    CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1', NODE_ENV: 'production', PORT: '2002', Port: '2002', UNDEF: undefined,
  };
  const env = terminalLikeEnv(source);
  assert.deepEqual(env, { PATH: 'C:\\bin', HOME: '/home/u', GIT_SSH_COMMAND: 'ssh -i k', MY_CLAUDE_CODE_SETTING: 'keep', CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' });
  assert.equal(source.NODE_ENV, 'production', 'the source is not changed');
});

// @req SEC-BGSTAB-011 AC-1
// @req SEC-BGSTAB-011 AC-2
test('SEC-BGSTAB-011 AC-1, AC-2: hooks and filters get no BuilderGate variable of the server, and keep the user\'s', () => {
  const env = terminalLikeEnv({ BUILDERGATE_SHUTDOWN_TOKEN: 'x', BUILDERGATE_CONFIG_PATH: 'x', Buildergate_Root: 'x', BUILDERGATE_PASSWORD: 'mine', SOME_API_KEY: 'mine' });
  assert.deepEqual(env, { BUILDERGATE_PASSWORD: 'mine', SOME_API_KEY: 'mine' });
  const saved = process.env.BUILDERGATE_SHUTDOWN_TOKEN;
  process.env.BUILDERGATE_SHUTDOWN_TOKEN = 'x';
  try {
    // The filters a write's checks run (cat-file --filters) are started from this one.
    assert.equal(buildGitCommand({ kind: 'native', cwd: '.' }, ['status']).env.BUILDERGATE_SHUTDOWN_TOKEN, undefined);
  } finally {
    if (saved === undefined) delete process.env.BUILDERGATE_SHUTDOWN_TOKEN; else process.env.BUILDERGATE_SHUTDOWN_TOKEN = saved;
  }
});

// @req SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: the ssh kind comes from the program name, quoted or not, with or without .exe', () => {
  assert.equal(sshKind('ssh'), 'openssh');
  assert.equal(sshKind('SSH.EXE -i key'), 'openssh');
  assert.equal(sshKind('"C:/Program Files/OpenSSH/ssh.exe" -i "C:/k/id"'), 'openssh');
  assert.equal(sshKind("'/usr/bin/ssh' -F /dev/null"), 'openssh');
  assert.equal(sshKind('C:\\Windows\\System32\\OpenSSH\\ssh.exe'), 'openssh');
  assert.equal(sshKind('plink.exe -i key.ppk'), 'plink');
  assert.equal(sshKind('"C:\\Program Files\\TortoiseGit\\bin\\TortoisePlink.exe"'), 'plink');
  assert.equal(sshKind('myssh --wrap'), 'unknown');
  assert.equal(sshKind('sshpass -p x ssh'), 'unknown');
  assert.equal(sshKind(''), 'unknown');
});

// @req SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: OpenSSH gets BatchMode, plink gets -batch, an unknown command is left as it is', () => {
  assert.equal(noPromptSshCommand('ssh'), 'ssh -o BatchMode=yes');
  assert.equal(noPromptSshCommand('ssh -i ~/.ssh/id_work'), 'ssh -i ~/.ssh/id_work -o BatchMode=yes');
  assert.equal(noPromptSshCommand('plink -i key.ppk'), 'plink -i key.ppk -batch');
  assert.equal(noPromptSshCommand('"C:\\x\\TortoisePlink.exe"'), '"C:\\x\\TortoisePlink.exe" -batch');
  assert.equal(noPromptSshCommand('myssh --wrap'), 'myssh --wrap');
});

// @req SEC-GIT-002 AC-7
test('SEC-GIT-002 AC-7: the command git would use: GIT_SSH_COMMAND, then core.sshCommand, then GIT_SSH, then ssh', () => {
  assert.equal(effectiveSshCommand({ envCommand: 'ssh -i a', configCommand: 'ssh -i b', envSsh: 'plink' }), 'ssh -i a');
  assert.equal(effectiveSshCommand({ configCommand: 'ssh -i b', envSsh: 'plink' }), 'ssh -i b');
  // GIT_SSH is a program, not a shell command: it goes in quoted.
  assert.equal(effectiveSshCommand({ envSsh: 'C:\\Program Files\\PuTTY\\plink.exe' }), "'C:\\Program Files\\PuTTY\\plink.exe'");
  assert.equal(effectiveSshCommand({ envSsh: "/opt/it's/ssh" }), "'/opt/it'\\''s/ssh'");
  assert.equal(effectiveSshCommand({}), 'ssh');
  assert.equal(noPromptSshCommand(effectiveSshCommand({ envSsh: 'C:\\Program Files\\PuTTY\\plink.exe' })), "'C:\\Program Files\\PuTTY\\plink.exe' -batch");
});

// @req SEC-GIT-002 AC-6
test('SEC-GIT-002 AC-6: credentials in a URL are removed; an scp-style ssh address is not a credential', () => {
  assert.equal(redactCredentials('https://user:secret@example.com/r.git'), 'https://example.com/r.git');
  assert.equal(redactCredentials("fatal: unable to access 'https://ghp_TOKEN@github.com/o/r/': 403"), "fatal: unable to access 'https://github.com/o/r/': 403");
  assert.equal(redactCredentials('ssh://git:pw@host:22/r and http://a:b@c/d'), 'ssh://host:22/r and http://c/d');
  // RFC 3986 lets the user part hold ' unencoded.
  assert.equal(redactCredentials("https://user:pa'ss@example.com/r.git"), 'https://example.com/r.git');
  assert.equal(redactCredentials('git@github.com:o/r.git'), 'git@github.com:o/r.git');
  assert.equal(redactCredentials('no url here'), 'no url here');
});
