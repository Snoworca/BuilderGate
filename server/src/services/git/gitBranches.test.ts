// FR-GIT-015 ~ FR-GIT-018: the pure parts of the branch operations (parsers and judgements).
// Run: cwd=server/, npx tsx --test src/services/git/gitBranches.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { branchList, FilteredBatchReader, overwriteList, parseRawDiff, parseRefRows, parseWorktrees, switchToken, workTreeState } from './gitBranches.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const row = (...f: string[]) => f.join('\0');

// @req FR-GIT-015 AC-5
test('FR-GIT-015 AC-5: worktree list --porcelain is read into path, HEAD, branch and the bare and detached marks', () => {
  const out = [
    'worktree C:/r', 'HEAD ' + A, 'branch refs/heads/main', '',
    'worktree C:/wt', 'HEAD ' + B, 'detached', '',
    'worktree C:/gone', 'HEAD ' + B, 'branch refs/heads/old', 'prunable gitdir file points to non-existent location', '',
    'worktree C:/bare.git', 'bare', '',
  ].join('\n');
  assert.deepEqual(parseWorktrees(out), [
    { path: 'C:/r', head: A, branch: 'refs/heads/main', bare: false, detached: false },
    { path: 'C:/wt', head: B, branch: null, bare: false, detached: true },
    { path: 'C:/gone', head: B, branch: 'refs/heads/old', bare: false, detached: false },
    { path: 'C:/bare.git', head: null, branch: null, bare: true, detached: false },
  ]);
  assert.deepEqual(parseWorktrees('worktree /r\r\nHEAD 0000000000000000000000000000000000000000\r\nbranch refs/heads/main\r\n'), [
    { path: '/r', head: null, branch: 'refs/heads/main', bare: false, detached: false },
  ], 'no commit yet; CRLF line ends');
});

// @req FR-GIT-015 AC-2, FR-GIT-015 AC-4, FR-GIT-015 AC-5
test('FR-GIT-015 AC-2/AC-4/AC-5: the list has locals with upstream, gone mark and ahead/behind, remotes without <remote>/HEAD, and other worktrees', () => {
  const out = [
    row('refs/heads/feat', A, ' ', 'refs/remotes/origin/feat', '[ahead 2, behind 1]', '', '1700000000 +0900', 'feat work'),
    row('refs/heads/gone', A, ' ', 'refs/remotes/origin/deleted', '[gone]', '', '1700000001 +0000', 'gone'),
    row('refs/heads/main', B, '*', 'refs/remotes/origin/main', '', '', '1700000002 -0500', 'main tip'),
    row('refs/heads/solo', A, ' ', '', '', '', '1700000003 +0000', 'no upstream'),
    row('refs/heads/wtb', B, ' ', 'refs/heads/main', '[behind 3]', '', '1700000004 +0000', 'subject with \x1f? no: a | pipe'),
    row('refs/remotes/origin/HEAD', B, ' ', '', '', 'refs/remotes/origin/main', '1700000002 +0000', 'main tip'),
    row('refs/remotes/origin/feat', A, ' ', '', '', '', '1700000000 +0000', 'feat work'),
    row('refs/remotes/origin/main', B, ' ', '', '', '', '1700000002 +0000', 'main tip'),
    '',
  ].join('\n');
  const rows = parseRefRows(out);
  assert.equal(rows.length, 8);
  const worktrees = parseWorktrees(['worktree C:/r', 'HEAD ' + B, 'branch refs/heads/main', '', 'worktree C:/wt', 'HEAD ' + B, 'branch refs/heads/wtb', ''].join('\n'));
  const list = branchList(rows, worktrees, worktrees[0]);
  assert.deepEqual(list.head, { branch: 'main', detached: false, sha: B });
  assert.deepEqual(list.local.map((b) => b.name), ['feat', 'gone', 'main', 'solo', 'wtb']);
  assert.deepEqual(list.local[0], {
    name: 'feat', ref: 'refs/heads/feat', sha: A, subject: 'feat work', time: 1700000000, current: false,
    upstream: { ref: 'refs/remotes/origin/feat', name: 'origin/feat', gone: false, ahead: 2, behind: 1 }, worktree: null,
  });
  assert.deepEqual(list.local[1].upstream, { ref: 'refs/remotes/origin/deleted', name: 'origin/deleted', gone: true, ahead: 0, behind: 0 });
  assert.equal(list.local[2].current, true);
  assert.equal(list.local[3].upstream, null);
  assert.deepEqual([list.local[4].upstream?.name, list.local[4].upstream?.behind, list.local[4].worktree], ['main', 3, 'C:/wt']);
  assert.deepEqual(list.remote.map((b) => [b.name, b.ref]), [['origin/feat', 'refs/remotes/origin/feat'], ['origin/main', 'refs/remotes/origin/main']]);
});

// @req FR-GIT-015 AC-2
test('FR-GIT-015 AC-2: a detached HEAD is reported with its sha and no branch is current', () => {
  const rows = parseRefRows(row('refs/heads/main', B, ' ', '', '', '', '1700000002 +0000', 'tip') + '\n');
  const worktrees = parseWorktrees(['worktree /r', 'HEAD ' + A, 'detached', ''].join('\n'));
  const list = branchList(rows, worktrees, worktrees[0]);
  assert.deepEqual(list.head, { branch: null, detached: true, sha: A });
  assert.equal(list.local[0].current, false);
});

// @req FR-GIT-017 AC-3, FR-GIT-017 AC-4, FR-GIT-017 AC-6, FR-GIT-017 AC-10
test('FR-GIT-017 AC-3: changes are counted from status and the expanded untracked list; nested repositories and worktrees ("dir/") are left out', () => {
  const status = [
    '# branch.oid ' + A, '# branch.head main',
    '1 M. N... 100644 100644 100644 ' + A + ' ' + B + ' staged.txt',
    '1 .M N... 100644 100644 100644 ' + A + ' ' + A + ' unstaged file.txt',
    '1 MM N... 100644 100644 100644 ' + A + ' ' + B + ' both.txt',
    '2 R. N... 100644 100644 100644 ' + A + ' ' + A + ' R100 new name.txt', 'old name.txt',
    'u UU N... 100644 100644 100644 100644 ' + A + ' ' + B + ' ' + A + ' conflict.txt',
    '1 .M SC.. 160000 160000 160000 ' + A + ' ' + A + ' sub',
    '1 .M S.M. 160000 160000 160000 ' + A + ' ' + A + ' dirty-sub',
    '',
  ].join('\0');
  const untracked = ['u1.txt', 'dir/one', 'dir/sub/two', 'nest/', 'wt/', ''].join('\0');
  const s = workTreeState(status, untracked);
  assert.deepEqual(s.head, { ref: 'refs/heads/main', sha: A });
  assert.deepEqual(s.changes, { staged: 3, unstaged: 4, untracked: 3, conflicted: 1, total: 10 }, 'a rename is one change');
  assert.deepEqual(s.submodules, ['sub', 'dirty-sub']);
  assert.deepEqual(s.submoduleCommits, ['sub']);
  assert.deepEqual([...s.paths].sort(), ['both.txt', 'conflict.txt', 'dir/one', 'dir/sub/two', 'dirty-sub', 'new name.txt', 'old name.txt', 'staged.txt', 'sub', 'u1.txt', 'unstaged file.txt']);
  const detached = workTreeState(['# branch.oid ' + B, '# branch.head (detached)', ''].join('\0'), '');
  assert.deepEqual([detached.head, detached.changes.total], [{ ref: null, sha: B }, 0]);
  assert.deepEqual(workTreeState(['# branch.oid (initial)', '# branch.head main', ''].join('\0'), '').head, { ref: 'refs/heads/main', sha: null });
});

// @req FR-GIT-017 AC-4, FR-GIT-017 AC-5
test('FR-GIT-017 AC-4/AC-5: the files git refuses to overwrite are its tab-indented lines, in any language', () => {
  const stderr = [
    'error: Your local changes to the following files would be overwritten by checkout:', '\ta.txt', '\tdir/b c.txt',
    'Please commit your changes or stash them before you switch branches.',
    'error: The following untracked working tree files would be overwritten by checkout:', '\tign.txt', '\ta.txt',
    'Please move or remove them before you switch branches.', 'Aborting', '',
  ].join('\n');
  assert.deepEqual(overwriteList(stderr), ['a.txt', 'dir/b c.txt', 'ign.txt']);
  assert.deepEqual(overwriteList('오류: 다음 파일을 덮어씁니다:\r\n\tx.txt\r\n중지합니다\r\n'), ['x.txt']);
  assert.deepEqual(overwriteList("fatal: invalid reference: nope\n"), []);
});

// @req FR-GIT-017 AC-3, FR-GIT-017 AC-8, REL-GIT-001 AC-2
test('FR-GIT-017 AC-3: the token changes with anything the screen asked about, and only then', () => {
  const base = {
    head: { ref: 'refs/heads/main', sha: A },
    target: { ref: 'refs/heads/feat', sha: B, branch: 'feat', branchSha: B, create: false, upstream: null, upstreamDiffers: false, worktree: null },
    changes: { staged: 0, unstaged: 1, untracked: 0, conflicted: 0, total: 1 },
    submodules: [], operation: null, detachedUnreachable: false, agents: [{ sessionId: 's1', name: 'one' }],
  };
  const token = switchToken(base);
  assert.match(token, /^[0-9a-f]{20}$/);
  assert.equal(switchToken({ ...base, agents: [{ sessionId: 's1', name: 'renamed' }] }), token, 'a session name is not state');
  for (const changed of [
    { ...base, head: { ref: 'refs/heads/other', sha: A } },
    { ...base, target: { ...base.target, sha: A } },
    { ...base, target: { ...base.target, branchSha: A } },
    { ...base, changes: { ...base.changes, untracked: 1, total: 2 } },
    { ...base, submodules: ['sub'] },
    { ...base, operation: 'merge' },
    { ...base, detachedUnreachable: true },
    { ...base, agents: [] },
    { ...base, target: null },
  ]) assert.notEqual(switchToken(changed), token);
});

// @req FR-GIT-017 AC-11
test('FR-GIT-017 AC-11: cat-file --batch --filters output is split by a sentinel, since its size header is the unfiltered size', () => {
  const S = 'f'.repeat(40);
  const stream = Buffer.concat([
    Buffer.from(A + ' blob 6\nl1\r\nl2\r\n\n' + S + ' missing\n'),
    Buffer.from(B + ' blob 0\n\n' + S + ' missing\n'),
    Buffer.from(A + ' missing\n' + S + ' missing\n'),
    Buffer.from(B + ' blob 9\n\n' + S + ' missin\n\n' + S + ' missing\n'),
  ]);
  const expected = [Buffer.from('l1\r\nl2\r\n'), Buffer.alloc(0), null, Buffer.from('\n' + S + ' missin\n')];
  for (const size of [1, 2, 3, 7, 41, 1000]) {
    const reader = new FilteredBatchReader(S);
    const got: Array<Buffer | null> = [];
    for (let i = 0; i < stream.length; i += size) got.push(...reader.push(stream.subarray(i, i + size)));
    assert.deepEqual(got, expected, 'chunks of ' + size);
  }
});

// @req FR-GIT-017 AC-10, FR-GIT-017 AC-11
test('FR-GIT-017 AC-11: diff --raw -z is read into modes, the new blob, the status and the path', () => {
  const out = [':100644 100644 ' + A + ' ' + B + ' M', 'a b.txt', ':100644 000000 ' + A + ' ' + '0'.repeat(40) + ' D', 'gone.txt', ':160000 160000 ' + A + ' ' + B + ' M', 'sub', ''].join('\0');
  assert.deepEqual(parseRawDiff(out), [
    { srcMode: '100644', dstMode: '100644', dstSha: B, status: 'M', path: 'a b.txt' },
    { srcMode: '100644', dstMode: '000000', dstSha: '0'.repeat(40), status: 'D', path: 'gone.txt' },
    { srcMode: '160000', dstMode: '160000', dstSha: B, status: 'M', path: 'sub' },
  ]);
});
