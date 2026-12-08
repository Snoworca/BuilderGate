// FR-GIT-016 ~ FR-GIT-018, FR-GIT-020, FR-GIT-022, FR-GIT-024, REL-GIT-001: what the window says about its writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installCatalog } from '../../src/i18n/i18n.ts';
import {
  createResultLines, deleteCheckLines, errorLines, followGitJob, jobProgressLines, keptStashLines, lockLines, planSwitch, remoteDeleteLines, restoredEverywhere, stopLines,
  submoduleResultLines, submoduleTargetLines, switchResultLines, upstreamErrorText,
} from '../../src/components/Git/gitWriteModel.ts';
import type { SwitchCheck, WriteJobStatus } from '../../src/components/Git/gitApi.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
installCatalog('en', en);

const job = (over: Partial<WriteJobStatus> = {}): WriteJobStatus => ({ id: 'j', kind: 'branch-switch', state: 'running', step: null, startedAt: 0, abortable: true, confirmAbort: true, ...over });
const check = (over: Partial<SwitchCheck> = {}): SwitchCheck => ({
  head: { ref: 'refs/heads/main', sha: 'a'.repeat(40) },
  target: { ref: 'refs/heads/feat', sha: 'b'.repeat(40), branch: 'feat', branchSha: 'b'.repeat(40), create: false, upstream: null, upstreamDiffers: false, worktree: null },
  changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, total: 0 }, submodules: [], operation: null, detachedUnreachable: false, agents: [], token: 'f'.repeat(20),
  ...over,
});
const text = (lines: Array<{ text: string; list?: string[]; pre?: string }>) => lines.map((l) => [l.text, ...(l.list ?? []), l.pre ?? ''].join('|')).join('\n');

test('REL-GIT-001 AC-7, AC-4: a job is read by its ID until it ends, and is slow after 30 s', async () => {
  let clock = 0;
  const answers = [job(), job({ step: 'switch' }), job({ state: 'succeeded', result: { branch: 'x' } })];
  const seen: Array<[string | null, boolean]> = [];
  const end = await followGitJob({
    read: async () => answers.shift()!, now: () => clock, sleep: async (ms) => { clock += ms * 40; },
    onUpdate: (s, slow) => seen.push([s.step, slow]), pollMs: 500, slowMs: 30_000,
  });
  assert.equal(end?.state, 'succeeded');
  assert.deepEqual(seen, [[null, false], ['switch', false], [null, true]]);
});

test('REL-GIT-001 AC-7: following stops when the window goes away; the job goes on', async () => {
  const controller = new AbortController();
  let reads = 0;
  const end = await followGitJob({ read: async () => { reads += 1; controller.abort(); return job(); }, onUpdate: () => {}, sleep: async () => {}, signal: controller.signal });
  assert.equal(end, null);
  assert.equal(reads, 1);
});

test('REL-GIT-001 AC-7, AC-4: a read that fails is tried again, so Stop stays; only a job the server no longer has ends following', async () => {
  let reads = 0;
  const end = await followGitJob({
    read: async () => { reads += 1; if (reads === 2) throw new Error('network'); return reads < 3 ? job() : job({ state: 'aborted' }); },
    onUpdate: () => {}, sleep: async () => {},
  });
  assert.equal(end?.state, 'aborted');
  assert.equal(reads, 3);
  await assert.rejects(
    followGitJob({ read: async () => { throw Object.assign(new Error('no such job'), { code: 'JOB_NOT_FOUND' }); }, onUpdate: () => {}, sleep: async () => {} }),
    /no such job/,
  );
  const controller = new AbortController();
  const stopped = await followGitJob({ read: async () => { controller.abort(); throw new Error('network'); }, onUpdate: () => {}, sleep: async () => {}, signal: controller.signal });
  assert.equal(stopped, null);
});

test('FR-GIT-017 AC-4: a stash made by a write that failed or was stopped is reported with its message and sha, once', () => {
  const kept = { stash: { sha: '5'.repeat(40), message: 'BuilderGate main 12:00' } };
  assert.match(text(keptStashLines(job({ state: 'failed', kept }), { code: 'GIT_LOCKED', detail: 'x' })), /BuilderGate main 12:00.*5555555/);
  assert.match(text(keptStashLines(job({ state: 'aborted', kept }))), /5555555/);
  assert.deepEqual(keptStashLines(job({ state: 'failed', kept }), { code: 'WOULD_OVERWRITE', data: { stash: kept.stash } }), [], 'the error names it already');
  assert.deepEqual(keptStashLines(job({ state: 'failed' })), []);
  assert.deepEqual(keptStashLines(null), []);
});

test('FR-GIT-022 AC-7, AC-8: a delete that a push URL refused at sign-in after another took it names the failed sign-in', () => {
  const out = text(errorLines({ code: 'REMOTE_PARTIAL', data: { cause: 'REMOTE_AUTH_FAILED', sha: '3'.repeat(40) } }, 'remote-branch-delete'));
  assert.match(out, /Only some of the remote's push URLs/);
  assert.match(out, /Authentication to the remote failed/);
  assert.doesNotMatch(text(errorLines({ code: 'REMOTE_PARTIAL', data: { cause: 'REMOTE_REJECTED', urls: [] } }, 'remote-branch-delete')), /Authentication/);
});

test('FR-GIT-022 AC-8, AC-9: a restore refused only where the branch never went away is a restore', () => {
  const sha = '3'.repeat(40);
  assert.equal(restoredEverywhere({ code: 'REMOTE_PARTIAL', data: { sha, urls: [{ url: 'https://a', sha }, { url: 'https://b', sha }] } }, sha), true);
  assert.equal(restoredEverywhere({ code: 'REMOTE_PARTIAL', data: { sha, urls: [{ url: 'https://a', sha }, { url: 'https://b', sha: null }] } }, sha), false);
  assert.equal(restoredEverywhere({ code: 'REMOTE_PARTIAL', data: { sha, urls: [] } }, sha), false);
  assert.equal(restoredEverywhere({ code: 'REMOTE_REJECTED' }, sha), false);
});

test('REL-GIT-001 AC-4: a stopped write says where HEAD is now and that some of its processes may be left', () => {
  assert.match(text(stopLines(job({ state: 'aborted', after: { head: { ref: 'refs/heads/main', sha: '6'.repeat(40) } } }))), /HEAD is now at main \(6666666\)\./);
  assert.match(text(stopLines(job({ state: 'aborted', after: { head: { ref: null, sha: '6'.repeat(40) } }, allEnded: false }))), /HEAD is now at 6666666\.[\s\S]*may still be running/);
  assert.deepEqual(stopLines(job({ state: 'aborted' })), []);
});

test('REL-GIT-001 AC-7, FR-GIT-024 AC-7: progress names the step, the submodules done and the path now', () => {
  assert.deepEqual(jobProgressLines(job({ step: 'stash' })), ['Stashing the changes']);
  assert.deepEqual(jobProgressLines(job({ kind: 'submodule-update', step: 'fetch', done: 2, total: 5, current: 'libs/a' })), ['Fetching', '2/5 submodules done', 'Now: libs/a']);
  assert.deepEqual(jobProgressLines(job({ step: 'unknown-step' })), ['Running']);
});

test('FR-GIT-017 AC-6, AC-9: an operation, conflicts or another worktree block the switch with the reason', () => {
  assert.match(text(planSwitch(check({ operation: 'rebase' })).blocked ?? []), /A rebase is in progress/);
  assert.match(text(planSwitch(check({ changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 2, total: 2 } })).blocked ?? []), /conflicts/);
  const wt = planSwitch(check({ target: { ...check().target!, worktree: 'D:/wt/feat' } }));
  assert.match(text(wt.blocked ?? []), /D:\/wt\/feat/);
  assert.equal(planSwitch(check()).blocked, null);
});

test('FR-GIT-017 AC-3, AC-4, AC-7, AC-8: what is asked before the switch', () => {
  const plain = planSwitch(check());
  assert.deepEqual([plain.changes, plain.agents, plain.unreachable, plain.stashBlocked], [0, [], false, []]);
  const asked = planSwitch(check({
    changes: { staged: 1, unstaged: 2, untracked: 3, conflicted: 0, total: 6 }, agents: [{ sessionId: 's2', name: 'claude' }],
    detachedUnreachable: true, submodules: ['libs/a'],
  }));
  assert.deepEqual([asked.changes, asked.agents, asked.unreachable, asked.stashBlocked], [6, ['claude'], true, ['libs/a']]);
});

test('FR-GIT-017 AC-4, AC-10, AC-11, FR-GIT-020 AC-6: the switch result says all it did', () => {
  const lines = text(switchResultLines({
    branch: 'feat', head: { ref: 'refs/heads/feat', sha: 'b'.repeat(40) },
    stash: { sha: 'c'.repeat(40), message: 'On main: before switch 2026-12-08' }, hookError: 'hook said no', notUpdated: ['a.txt', 'b.txt'], submodules: ['libs/a'],
  }, { check: check(), submodule: true }));
  assert.match(lines, /Switched to feat\./);
  assert.match(lines, /On main: before switch 2026-12-08.*cccccc/);
  assert.doesNotMatch(lines, /stash@\{/);
  assert.match(lines, /Switched, but a hook failed:\|hook said no/);
  assert.match(lines, /Switched, but 2 files could not be changed:\|a\.txt\|b\.txt/);
  assert.match(lines, /not at the commit the parent records:\|libs\/a/);
  assert.match(lines, /parent repository now sees this submodule as changed/);
});

test('FR-GIT-017 AC-2: a tracking branch is made, or the existing one tracks another upstream', () => {
  const remote = check({ target: { ref: 'refs/remotes/origin/feat', sha: 'b'.repeat(40), branch: 'feat', branchSha: 'b'.repeat(40), create: false, upstream: 'refs/remotes/upstream/feat', upstreamDiffers: true, worktree: null } });
  const differs = text(switchResultLines({ branch: 'feat', head: { ref: 'refs/heads/feat', sha: 'b'.repeat(40) }, upstreamDiffers: true }, { check: remote, submodule: false }));
  assert.match(differs, /feat tracks upstream\/feat, not origin\/feat\./);
  const made = text(switchResultLines({ branch: 'feat', head: { ref: 'refs/heads/feat', sha: 'b'.repeat(40) }, upstream: { ref: 'origin/feat', set: true } }, { check: remote, submodule: false }));
  assert.match(made, /Made feat to track origin\/feat\./);
});

test('FR-GIT-016 AC-5: an upstream that was not set keeps the branch and says why, a code or git\'s text', () => {
  const coded = text(createResultLines({ branch: 'n', sha: 'd'.repeat(40), switched: false, upstream: { ref: 'origin/x', set: false, error: 'GIT_LOCKED' } }, { submodule: false }));
  assert.match(coded, /Created n at ddddddd\./);
  assert.match(coded, /upstream was not set to origin\/x\.\|Another git process holds a lock/);
  const raw = text(createResultLines({ branch: 'n', sha: 'd'.repeat(40), switched: true, head: { ref: 'refs/heads/n', sha: 'd'.repeat(40) }, upstream: { ref: 'origin/x', set: false, error: 'fatal: no such remote' } }, { submodule: false }));
  assert.match(raw, /switched to it/);
  assert.match(raw, /fatal: no such remote/);
  assert.equal(upstreamErrorText(''), '');
});

test('FR-GIT-018 AC-3, AC-4, AC-6: the delete confirmation shows the last commit, upstream, unique commits and notes', () => {
  const commit = (sha: string, subject: string) => ({ sha, parents: [], author: 'a', email: 'e', time: 1, subject, refs: [] });
  const none = text(deleteCheckLines({ name: 'old', sha: 'e'.repeat(40), unique: 0, commits: [commit('e'.repeat(40), 'last one')], upstream: { ref: 'refs/remotes/origin/old', name: 'origin/old', gone: false, ahead: 0, behind: 0 }, base: true }));
  assert.match(none, /Last commit: eeeeeee last one/);
  assert.match(none, /Upstream: origin\/old/);
  assert.match(none, /still among the remote-tracking refs/);
  assert.match(none, /compare base/);
  const some = text(deleteCheckLines({ name: 'wip', sha: 'f'.repeat(40), unique: 2, commits: [commit('f'.repeat(40), 'two'), commit('1'.repeat(40), 'one')], upstream: null, base: false }));
  assert.match(some, /2 commits are only on this branch:\|fffffff two\|1111111 one/);
  assert.match(some, /no upstream/);
});

test('FR-GIT-022 AC-1, AC-3: the first remote confirmation', () => {
  const lines = text(remoteDeleteLines({ remote: 'origin', name: 'old', ref: 'refs/remotes/origin/old', sha: '2'.repeat(40), subject: 'tip', upstreamOf: ['old'], unique: 0, commits: [] }));
  for (const re of [/last fetch/, /Remote: origin/, /Branch: old/, /Last commit: 2222222 tip/, /use it as their upstream:\|old/, /0 commits are only on this remote branch/, /pull request/]) assert.match(lines, re);
  assert.doesNotMatch(lines, /only on this remote branch:/, 'no list follows a count of 0');
  const some = text(remoteDeleteLines({ remote: 'origin', name: 'old', ref: 'refs/remotes/origin/old', sha: '2'.repeat(40), subject: 'tip', upstreamOf: [], unique: 1, commits: [{ sha: '2'.repeat(40), parents: [], refs: [], author: 'a', time: 0, subject: 'tip' } as never] }));
  assert.match(some, /1 commit is only on this remote branch:\|2222222 tip/);
});

test('FR-GIT-022 AC-6 ~ AC-8, AC-2: the remote refusals keep their details', () => {
  const partial = text(errorLines({ code: 'REMOTE_PARTIAL', detail: 'rejected', data: { cause: 'REMOTE_REJECTED', sha: '3'.repeat(40), urls: [{ url: 'https://a', sha: null }, { url: 'https://b', sha: '3'.repeat(40) }] } }, 'remote-branch-delete'));
  assert.match(partial, /These push URLs did not take the change:\|https:\/\/b/);
  assert.doesNotMatch(partial, /https:\/\/a/);
  assert.match(text(errorLines({ code: 'REMOTE_AUTH_FAILED', detail: 'Authentication failed' })), /Sign in to this remote once in a terminal/);
  assert.match(text(errorLines({ code: 'REMOTE_BRANCH_ALIAS', data: { url: 'https://a', target: 'main' } })), /points to main/);
  assert.match(text(errorLines({ code: 'REMOTE_REJECTED', detail: 'protected branch hook declined' })), /protected branch hook declined/);
});

test('FR-GIT-017 AC-4, AC-5, AC-9: a refused switch lists the files, the submodules, the worktree and a stash kept', () => {
  assert.match(text(errorLines({ code: 'WOULD_OVERWRITE', data: { files: ['x.txt'], stash: { sha: '4'.repeat(40), message: 'On main: s' } } })), /overwritten.*\|x\.txt[\s\S]*A stash was made and kept: “On main: s” \(4444444\)/);
  assert.match(text(errorLines({ code: 'STASH_SUBMODULES', data: { submodules: ['libs/a'] } })), /cannot be stashed\.\|libs\/a/);
  assert.match(text(errorLines({ code: 'BRANCH_CHECKED_OUT', data: { worktree: 'D:/w' } })), /another worktree: D:\/w/);
  assert.doesNotMatch(text(errorLines({ code: 'INVALID_INPUT', detail: 'mode' })), /mode/);
});

test('REL-GIT-001 AC-1, AC-3, AC-4: busy, locked, and the lock files left', () => {
  assert.match(text(errorLines({ code: 'REPO_BUSY' })), /Another write is running/);
  assert.match(text(errorLines({ code: 'GIT_LOCKED', detail: 'index.lock exists' })), /holds a lock/);
  assert.match(text(lockLines(job({ state: 'aborted', lockFiles: ['D:/r/.git/index.lock'] }))), /not removed:\|D:\/r\/\.git\/index\.lock/);
  assert.deepEqual(lockLines(job()), []);
});

test('FR-GIT-024 AC-3: each target says what the run will do or why it is left out', () => {
  assert.match(text([submoduleTargetLines({ path: 'libs/a', name: 'a', recorded: '5'.repeat(40), condition: 'uninitialized' })]), /libs\/a\|Not initialized/);
  const ready = text([submoduleTargetLines({ path: 'libs/b', name: 'b', recorded: '5'.repeat(40), condition: 'ready', head: '6'.repeat(40), branch: 'dev', unreachable: true })]);
  assert.match(ready, /6666666.*5555555/);
  assert.match(ready, /can lose it/);
  assert.match(ready, /It is on dev\./);
  assert.match(text([submoduleTargetLines({ path: 'libs/c', name: 'c', recorded: null, condition: 'ready', skip: 'SUBMODULE_CHANGES' })]), /libs\/c is left out: The submodule has uncommitted changes\./);
});

test('FR-GIT-024 AC-8: each submodule ends as success, skipped with a reason, or failed with git\'s message', () => {
  const lines = text(submoduleResultLines([
    { path: 'a', name: 'a', outcome: 'success', recorded: null },
    { path: 'b', name: 'b', outcome: 'skipped', reason: 'SUBMODULE_UPDATE_NONE', recorded: null },
    { path: 'c', name: 'c', outcome: 'failed', reason: 'SUBMODULE_COMMIT_MISSING', message: 'fatal: not our ref', recorded: null, differing: ['c/x'] },
  ]));
  assert.match(lines, /1 updated, 1 skipped, 1 failed/);
  assert.match(lines, /a: updated/);
  assert.match(lines, /b: skipped \(The submodule is set not to be updated/);
  assert.match(lines, /c: failed \(The commit the parent records is not on the submodule's remote\.\)\|fatal: not our ref/);
  assert.match(lines, /Inside c, these submodules are not at the commit it records:\|c\/x/);
});
