// FR-GIT-022, SEC-GIT-002 AC-7: what the remote branch delete reads from git's output, without git.
// Run: cwd=server/, npx tsx --test src/services/git/gitRemoteBranches.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { branchList, parseRefRows } from './gitBranches.js';
import { remoteFailureCode, remoteRefSha, remoteSymref } from './gitRemoteBranches.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

// @req FR-GIT-022 AC-2
test('FR-GIT-022 AC-2: the default branch is the symref line of HEAD itself; a ref ending in /HEAD is not it, and no symref line is no answer', () => {
  assert.equal(remoteSymref(`ref: refs/heads/main\tHEAD\n${A}\tHEAD\n`, 'HEAD'), 'refs/heads/main');
  assert.equal(remoteSymref(`ref: refs/heads/main\tHEAD\r\n${A}\tHEAD\r\n`, 'HEAD'), 'refs/heads/main', 'CRLF');
  // ls-remote matches the pattern against the end of a name (git 2.45, measured).
  assert.equal(remoteSymref(`ref: refs/heads/feat\trefs/remotes/origin/HEAD\n${B}\trefs/remotes/origin/HEAD\nref: refs/heads/main\tHEAD\n${A}\tHEAD\n`, 'HEAD'), 'refs/heads/main');
  assert.equal(remoteSymref(`${A}\tHEAD\n${B}\trefs/heads/a/HEAD\n`, 'HEAD'), null, 'a detached HEAD names no branch');
  assert.equal(remoteSymref('', 'HEAD'), null, 'an unborn HEAD is not listed');
});

// @req FR-GIT-022 AC-2
test('FR-GIT-022 AC-2: a branch that is a symbolic ref on the remote is found by its exact name', () => {
  const out = `ref: refs/heads/main\tHEAD\n${A}\tHEAD\nref: refs/heads/feat\trefs/heads/x/refs/heads/master\n${B}\trefs/heads/x/refs/heads/master\nref: refs/heads/main\trefs/heads/master\n${A}\trefs/heads/master\n`;
  assert.equal(remoteSymref(out, 'refs/heads/master'), 'refs/heads/main');
  assert.equal(remoteSymref(`ref: refs/heads/feat\trefs/heads/x/refs/heads/master\n${B}\trefs/heads/x/refs/heads/master\n${A}\trefs/heads/master\n`, 'refs/heads/master'), null,
    'a plain branch; the longer name that ends with it is another ref');
});

// @req FR-GIT-022 AC-6
test('FR-GIT-022 AC-6: the sha of a remote ref comes from the line whose name is exactly that ref', () => {
  const out = `${B}\trefs/heads/x/refs/heads/feat\n${A}\trefs/heads/feat\n`;
  assert.equal(remoteRefSha(out, 'refs/heads/feat'), A);
  assert.equal(remoteRefSha(`${B}\trefs/heads/x/refs/heads/feat\n`, 'refs/heads/feat'), null, 'only a longer name ends with it: gone');
  assert.equal(remoteRefSha(`${A}\trefs/heads/feat\r\n`, 'refs/heads/feat'), A, 'CRLF');
  assert.equal(remoteRefSha('', 'refs/heads/feat'), null);
});

// @req FR-GIT-022 AC-6, FR-GIT-022 AC-7, SEC-GIT-002 AC-7
test('FR-GIT-022 AC-6/AC-7: a failed remote write is told apart as authentication, a remote refusal, missing permission or another failure', () => {
  const auth = [
    "fatal: could not read Username for 'https://example.com': terminal prompts disabled",
    "fatal: Cannot prompt because user interactivity has been disabled.\nfatal: could not read Password for 'https://u@example.com': terminal prompts disabled",
    "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/o/r.git/'",
    "remote: HTTP Basic: Access denied\nfatal: Authentication failed for 'https://gitlab.com/o/r.git/'",
    'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.',
    'u@host: Permission denied (publickey,password).\r\nfatal: Could not read from remote repository.',
    'Host key verification failed.\nfatal: Could not read from remote repository.',
    'error: The requested URL returned error: 401',
  ];
  for (const s of auth) assert.equal(remoteFailureCode(s), 'REMOTE_AUTH_FAILED', s);
  const rejected = [
    'remote: error: GH006: Protected branch update failed for refs/heads/main.\nTo https://github.com/o/r.git\n ! [remote rejected] main (protected branch hook declined)\nerror: failed to push some refs',
    // A protected branch refusal that speaks of permission is still a refusal of the remote (it also matches the permission words).
    'remote: GitLab: You are not allowed to push code to protected branches on this project.\nTo gitlab.com:o/r.git\n ! [remote rejected] main (pre-receive hook declined)',
    'To ../remote.git\r\n ! [remote rejected] feat (pre-receive hook declined)\r\nerror: failed to push some refs',
  ];
  for (const s of rejected) assert.equal(remoteFailureCode(s), 'REMOTE_REJECTED', s);
  const denied = [
    "remote: Permission to o/r.git denied to someone.\nfatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
    'ERROR: Permission to o/r.git denied to deploy key\nfatal: Could not read from remote repository.',
    'remote: You are not allowed to push code to this project.\nfatal: Could not read from remote repository.',
  ];
  for (const s of denied) assert.equal(remoteFailureCode(s), 'REMOTE_PERMISSION_DENIED', s);
  const other = [
    'To ../remote.git\n ! [rejected]        (delete) -> feat (stale info)\nerror: failed to push some refs',
    "fatal: '../nope.git' does not appear to be a git repository\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.",
    "fatal: unable to access 'https://example.invalid/r.git/': Could not resolve host: example.invalid",
    "error: cannot open '.git/FETCH_HEAD': Permission denied",
  ];
  for (const s of other) assert.equal(remoteFailureCode(s), 'GIT_FAILED', s);
});

// @req FR-GIT-022 AC-2
test('FR-GIT-022 AC-2: a remote branch the local <remote>/HEAD points to is marked, so the screen turns its delete off', () => {
  const row = (...f: string[]) => f.join('\0');
  const rows = parseRefRows([
    row('refs/heads/main', A, '*', 'refs/remotes/origin/main', '', '', '1700000000 +0000', 'main'),
    row('refs/remotes/origin/HEAD', A, ' ', '', '', 'refs/remotes/origin/main', '1700000000 +0000', 'main'),
    row('refs/remotes/origin/main', A, ' ', '', '', '', '1700000000 +0000', 'main'),
    row('refs/remotes/origin/feat', B, ' ', '', '', '', '1700000000 +0000', 'feat'),
    row('refs/remotes/up/main', A, ' ', '', '', '', '1700000000 +0000', 'main'),
  ].join('\n'));
  const list = branchList(rows, [], null);
  assert.deepEqual(list.remote.map((b) => [b.ref, b.remoteDefault ?? false]), [
    ['refs/remotes/origin/main', true], ['refs/remotes/origin/feat', false], ['refs/remotes/up/main', false],
  ]);
  assert.equal('remoteDefault' in list.local[0], false, 'local rows carry no mark');
});
