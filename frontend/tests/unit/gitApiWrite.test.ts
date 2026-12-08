// FR-GIT-015 ~ FR-GIT-024, REL-GIT-001: the client of the branch, tree, submodule and job routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createGitClient, GitApiError, scopeGitClient } from '../../src/components/Git/gitApi.ts';

interface Call { url: string; method: string; body: unknown; headers: Record<string, string> }
function fake(answer: (url: string) => { status?: number; body: unknown } = () => ({ body: { jobId: 'j1' } })) {
  const calls: Call[] = [];
  const client = createGitClient({
    apiBase: '/api',
    getAuthHeaders: () => ({ Authorization: 'Bearer t' }),
    authFetch: async (input, init = {}) => {
      const url = String(input);
      calls.push({ url, method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.parse(String(init.body)), headers: { ...(init.headers as Record<string, string>) } });
      const a = answer(url);
      return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  return { client, calls };
}
const base = '/api/sessions/s1/git/';

test('FR-GIT-020 AC-4: the reads name the target node as repo=<path>', async () => {
  const { client, calls } = fake(() => ({ body: {} }));
  await client.summary('s1', undefined, 'mods/a');
  await client.status('s1', undefined, 'mods/a');
  await client.log('s1', { scope: 'head', limit: 5 }, undefined, 'mods/a');
  await client.commit('s1', 'a'.repeat(40), undefined, 'mods/a');
  await client.diff('s1', { src: 'unstaged', path: 'x.ts' }, undefined, 'mods/a');
  await client.compare('s1', true, undefined, 'mods/a');
  await client.branches('s1', undefined, 'mods/a');
  await client.summary('s1');
  assert.deepEqual(calls.map((c) => c.url.slice(base.length)), [
    'summary?repo=mods%2Fa', 'status?repo=mods%2Fa', 'log?scope=head&limit=5&repo=mods%2Fa', `commit/${'a'.repeat(40)}?repo=mods%2Fa`,
    'diff?src=unstaged&path=x.ts&repo=mods%2Fa', 'compare?wt=1&repo=mods%2Fa', 'branches?repo=mods%2Fa', 'summary',
  ]);
});

test('FR-GIT-020 AC-1: a scoped client sends every read of the window to the node', async () => {
  const { client, calls } = fake(() => ({ body: {} }));
  const scoped = scopeGitClient(client, 'mods/a');
  await scoped.status('s1');
  await scoped.log('s1', { scope: 'all' });
  await scoped.commit('s1', 'b'.repeat(40));
  await scoped.diff('s1', { src: 'commit', path: 'y', sha: 'b'.repeat(40) });
  await scoped.compare('s1', false);
  assert.ok(calls.every((c) => c.url.endsWith('repo=mods%2Fa')), calls.map((c) => c.url).join('\n'));
  assert.equal(scopeGitClient(client, ''), client);
});

test('FR-GIT-017 AC-3, FR-GIT-018 AC-2, FR-GIT-022 AC-3: the checks', async () => {
  const { client, calls } = fake(() => ({ body: {} }));
  await client.switchCheck('s1', 'refs/remotes/origin/feat/x', undefined, 'mods/a');
  await client.switchCheck('s1', null);
  await client.deleteCheck('s1', 'feat/x');
  await client.remoteDeleteCheck('s1', 'refs/remotes/origin/old', undefined, 'n');
  assert.deepEqual(calls.map((c) => c.url.slice(base.length)), [
    'branches/switch-check?ref=refs%2Fremotes%2Forigin%2Ffeat%2Fx&repo=mods%2Fa', 'branches/switch-check',
    'branches/delete-check?name=feat%2Fx', 'branches/remote-delete-check?ref=refs%2Fremotes%2Forigin%2Fold&repo=n',
  ]);
});

test('FR-GIT-019 AC-4, FR-GIT-023 AC-7, FR-GIT-024 AC-2: the tree, its states and the submodule check', async () => {
  const { client, calls } = fake(() => ({ body: {} }));
  await client.repos('s1', true);
  await client.repos('s1', false);
  await client.repoStates('s1');
  await client.submoduleCheck('s1', { all: true });
  await client.submoduleCheck('s1', { repo: 'mods/a', all: false });
  assert.deepEqual(calls.map((c) => c.url.slice(base.length)), ['repos?rescan=1', 'repos', 'repos/state', 'submodules/check?all=1', 'submodules/check?repo=mods%2Fa']);
});

test('FR-GIT-016, FR-GIT-017, FR-GIT-018, FR-GIT-022, FR-GIT-024: a write posts JSON and answers its job ID (REL-GIT-001 AC-7)', async () => {
  const { client, calls } = fake();
  const sha = 'c'.repeat(40);
  const head = 'd'.repeat(40);
  const answers = [
    await client.createBranch('s1', { name: 'n', start: 'refs/remotes/origin/x', startSha: sha, head, switch: { token: 'f'.repeat(20), mode: 'stash' } }, 'mods/a'),
    await client.switchBranch('s1', { ref: 'refs/heads/main', sha, head, token: 'f'.repeat(20), mode: 'carry' }),
    await client.deleteBranch('s1', { name: 'n', sha, unique: 2, head }),
    await client.restoreBranch('s1', { name: 'n', sha, head, upstream: { remote: 'origin', merge: 'refs/heads/n' } }),
    await client.remoteBranch('s1', 'remote-delete', { ref: 'refs/remotes/origin/n', sha, head }),
    await client.remoteBranch('s1', 'remote-restore', { ref: 'refs/remotes/origin/n', sha, head: null }),
    await client.remoteBranch('s1', 'remote-prune', { ref: 'refs/remotes/origin/n', sha, head }, 'mods/a'),
    await client.updateSubmodules('s1', { all: true, recursive: true, token: 'e'.repeat(20) }),
  ];
  assert.ok(answers.every((a) => a.jobId === 'j1'));
  assert.ok(calls.every((c) => c.method === 'POST' && c.headers['Content-Type'] === 'application/json' && c.headers.Authorization === 'Bearer t'));
  assert.deepEqual(calls.map((c) => c.url.slice(base.length)), [
    'branches', 'branches/switch', 'branches/delete', 'branches/restore', 'branches/remote-delete', 'branches/remote-restore', 'branches/remote-prune', 'submodules/update',
  ]);
  assert.deepEqual(calls[0].body, { name: 'n', start: 'refs/remotes/origin/x', startSha: sha, head, switch: { token: 'f'.repeat(20), mode: 'stash' }, repo: 'mods/a' });
  assert.deepEqual(calls[2].body, { name: 'n', sha, unique: 2, head });
  assert.deepEqual(calls[5].body, { ref: 'refs/remotes/origin/n', sha, head: null });
  assert.deepEqual(calls[6].body, { ref: 'refs/remotes/origin/n', sha, head, repo: 'mods/a' });
  assert.deepEqual(calls[7].body, { all: true, recursive: true, token: 'e'.repeat(20) });
});

test('REL-GIT-001 AC-7, AC-4: a job is read by its ID; a local write stops only with confirm', async () => {
  const { client, calls } = fake(() => ({ body: { id: 'j1', state: 'running' } }));
  await client.job('s1', 'j1');
  await client.abortJob('s1', 'j1', true);
  await client.abortJob('s1', 'j1', false);
  assert.deepEqual(calls.map((c) => [c.method, c.url.slice(base.length), c.body]), [
    ['GET', 'jobs/j1', undefined], ['POST', 'jobs/j1/abort', { confirm: true }], ['POST', 'jobs/j1/abort', {}],
  ]);
});

test('REL-GIT-001 AC-1: an error keeps its code, detail and data', async () => {
  const { client } = fake(() => ({ status: 409, body: { error: { code: 'REPO_BUSY', message: 'REPO_BUSY' } } }));
  await assert.rejects(client.switchBranch('s1', { ref: 'refs/heads/a', sha: 'a'.repeat(40), head: null, token: 'f'.repeat(20), mode: 'clean' }), (e: unknown) => e instanceof GitApiError && e.code === 'REPO_BUSY' && e.status === 409);
  const { client: c2 } = fake(() => ({ status: 409, body: { error: { code: 'BRANCH_CHECKED_OUT', message: 'x', data: { worktree: 'D:/w' } } } }));
  await assert.rejects(c2.switchCheck('s1', 'refs/heads/a'), (e: unknown) => e instanceof GitApiError && (e.data as { worktree: string }).worktree === 'D:/w');
  const { client: c3 } = fake(() => ({ status: 500, body: { error: { code: 'GIT_FAILED', message: 'GIT_FAILED', detail: 'fatal: x' } } }));
  await assert.rejects(c3.branches('s1'), (e: unknown) => e instanceof GitApiError && e.detail === 'fatal: x');
});
