// FR-SBOARD-022: which repository is asked, how its answer is read, how often it is asked, and what a failure leaves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPullRequestMerges, githubRepoOf, readMergedPullRequests } from './pullRequestMerges.js';

const remote = (name: string, url: string, extra = '') => `[remote "${name}"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n${extra}`;

test('FR-SBOARD-022 AC-1 the GitHub repository comes from the remotes of the git configuration', () => {
  assert.equal(githubRepoOf(remote('origin', 'git@github.com:own/app.git')), 'own/app');
  assert.equal(githubRepoOf(remote('origin', 'https://github.com/own/app')), 'own/app');
  assert.equal(githubRepoOf(remote('origin', 'https://user@github.com/own/app.js.git/')), 'own/app.js');
  assert.equal(githubRepoOf(remote('origin', 'ssh://git@github.com/own/app.git')), 'own/app');
  assert.equal(githubRepoOf(remote('origin', 'git@github.com:me/app.git') + remote('upstream', 'git@github.com:own/app.git')), 'own/app');
  assert.equal(githubRepoOf(remote('upstream', 'git@github.com:own/app.git') + remote('origin', 'git@github.com:me/app.git', '\tgh-resolved = base\n')), 'me/app');
  assert.equal(githubRepoOf(remote('team', 'git@github.com:own/app.git')), 'own/app');
  assert.equal(githubRepoOf(remote('origin', 'git@gitlab.com:own/app.git')), null);
  assert.equal(githubRepoOf(remote('origin', 'https://github.com.evil.example/own/app')), null);
  assert.equal(githubRepoOf(remote('origin', 'https://evil.example/github.com/own/app')), null);
  assert.equal(githubRepoOf('[core]\n\tbare = false\n'), null);
});

test('FR-SBOARD-022 AC-2 only the issues of the same repository count as closed', () => {
  const issue = (number: number, owner = 'Own', name = 'App') => ({ number, repository: { name, owner: { login: owner } } });
  const text = JSON.stringify([
    { number: 7, headRefName: 'fix/1', mergedAt: '2026-12-22T01:00:00Z', closingIssuesReferences: [issue(1), issue(2, 'Own', 'Server')] },
    { number: 8, headRefName: null, mergedAt: null },
  ]);
  assert.deepEqual(readMergedPullRequests(text, 'own/app'), [{ pr: 7, at: '2026-12-22T01:00:00.000Z', branch: 'fix/1', issues: [1] }]);
});

const answer = JSON.stringify([{ number: 7, headRefName: 'fix/1', mergedAt: '2026-12-22T01:00:00Z', closingIssuesReferences: [] }]);

test('FR-SBOARD-022 AC-3 it answers from what it knows, asks at most every five minutes, and tells only of news', async () => {
  let ms = Date.parse('2026-12-22T12:00:00.000Z');
  const asked: string[][] = [];
  let news = 0;
  const merges = createPullRequestMerges({
    now: () => ms, onNews: () => { news += 1; }, readConfig: async (repo) => (repo === '/none' ? null : remote('origin', 'git@github.com:own/app.git')),
    run: async (args) => { asked.push([...args]); return answer; },
  });
  assert.deepEqual(merges.known('/r'), []);
  merges.ask(['/r', '/r', '/none']);
  merges.ask(['/r']);
  await merges.settled();
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].slice(0, 6), ['pr', 'list', '--repo', 'own/app', '--state', 'merged']);
  assert.ok(asked[0].includes('merged:>=2026-12-14 sort:updated-desc'), 'the newest merges first, so a long list loses the oldest');
  assert.equal(merges.known('/r')[0].pr, 7);
  assert.equal(news, 1);
  ms += 4 * 60_000;
  merges.ask(['/r']);
  await merges.settled();
  assert.equal(asked.length, 1);
  ms += 2 * 60_000;
  merges.ask(['/r', '/none']);
  await merges.settled();
  assert.equal(asked.length, 2);
  assert.equal(news, 1, 'the same answer is no news');
});

test('FR-SBOARD-024 AC-2 once stopped, the repositories still in line are not asked about', async () => {
  const asked: string[] = [];
  let answerFirst = () => {};
  const merges = createPullRequestMerges({
    onNews: () => {}, readConfig: async (repo) => { asked.push(repo); return remote('origin', 'git@github.com:own/app.git'); },
    run: () => new Promise((resolve) => { answerFirst = () => resolve(answer); }),
  });
  merges.ask(['/a', '/b']);
  await new Promise((resolve) => setImmediate(resolve));
  merges.stop();
  answerFirst();
  await merges.settled();
  assert.equal(asked.join(), '/a');
});

test('FR-SBOARD-022 AC-4 a gh that fails or answers nonsense leaves what was known', async () => {
  let ms = 0;
  let run: () => Promise<string> = async () => answer;
  let news = 0;
  const merges = createPullRequestMerges({ now: () => ms, onNews: () => { news += 1; }, readConfig: async () => remote('origin', 'git@github.com:own/app.git'), run: () => run() });
  merges.ask(['/r']);
  await merges.settled();
  for (const broken of [async () => { throw new Error('gh: not found'); }, async () => 'not json', async () => '{}']) {
    ms += 6 * 60_000;
    run = broken;
    merges.ask(['/r']);
    await merges.settled();
    assert.equal(merges.known('/r').length, 1);
  }
  assert.equal(news, 1);
});
