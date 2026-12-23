// FR-SBOARD-002: the issue number a tab name or a branch carries, and the repository and branch of a folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkLookup, issueNumberOf, readRepoHead } from './workKey.js';

test('FR-SBOARD-002 AC-1 the tab #number wins, then the branch number, then a bare number of three or more digits', () => {
  assert.equal(issueNumberOf('작업 #418', 'fix/99-other'), 418);
  assert.equal(issueNumberOf('작업 77', 'fix/99-other'), 99);
  assert.equal(issueNumberOf('✳ 3715 Monaco 작업자 빌드', 'main'), 3715);
  assert.equal(issueNumberOf('og-flow 2762-pr1', null), 2762);
  assert.equal(issueNumberOf('2025 이슈', null), 2025);
  assert.equal(issueNumberOf('터미널 2', 'main'), null);
  assert.equal(issueNumberOf('빌드', 'feat/418-session-board'), 418);
  assert.equal(issueNumberOf('빌드', 'fix/2-paste'), 2);
  assert.equal(issueNumberOf('빌드', 'fix/issue89'), 89);
  assert.equal(issueNumberOf('빌드', 'fix/issue-89-focus'), 89);
  assert.equal(issueNumberOf('빌드', 'feat/credential-redesign-1499'), 1499);
  assert.equal(issueNumberOf('빌드', '3715-monaco'), 3715);
});

test('FR-SBOARD-002 AC-2 digits of a date or a version are no issue number', () => {
  assert.equal(issueNumberOf('정리 2026-12-22', null), null);
  assert.equal(issueNumberOf('빌드', 'release/v0.9.18'), null);
  assert.equal(issueNumberOf('빌드', 'release/0.9.188'), null);
  assert.equal(issueNumberOf('빌드', 'chore/2026-12-22-notes'), null);
  assert.equal(issueNumberOf('빌드', 'fix/2026-12-22-notes-512'), 512);
  assert.equal(issueNumberOf('빌드', 'feat/12-22-notes'), null);
  assert.equal(issueNumberOf('결정 초안 정리 1222', null), null, 'a month and day');
  assert.equal(issueNumberOf('빌드', 'fix/utf-16-decode'), null, 'a number inside a word of the branch');
});

function withRepo(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-work-key-'));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('FR-SBOARD-002 AC-3 a worktree and its main checkout are the same repository', async () => {
  await withRepo(async (dir) => {
    const main = path.join(dir, 'app');
    const tree = path.join(dir, 'app-418');
    mkdirSync(path.join(main, '.git', 'worktrees', 'app-418'), { recursive: true });
    mkdirSync(path.join(main, 'src', 'deep'), { recursive: true });
    mkdirSync(tree);
    writeFileSync(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(path.join(main, '.git', 'worktrees', 'app-418', 'HEAD'), 'ref: refs/heads/feat/418-board\n');
    writeFileSync(path.join(main, '.git', 'worktrees', 'app-418', 'commondir'), '../..\n');
    writeFileSync(path.join(tree, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'app-418')}\n`);
    const fromMain = await readRepoHead(path.join(main, 'src', 'deep'));
    const fromTree = await readRepoHead(tree);
    assert.equal(fromMain?.branch, 'main');
    assert.equal(fromTree?.branch, 'feat/418-board');
    assert.equal(fromTree?.repo, fromMain?.repo);
  });
});

test('FR-SBOARD-002 AC-3 the same folder typed in another case is the same repository', { skip: process.platform !== 'win32' }, async () => {
  await withRepo(async (dir) => {
    mkdirSync(path.join(dir, '.git'));
    writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    assert.equal((await readRepoHead(dir.toLowerCase()))?.repo, (await readRepoHead(dir.toUpperCase()))?.repo);
  });
});

test('FR-SBOARD-002 AC-3 a WSL folder is read through its Windows path', async () => {
  const asked: string[] = [];
  const lookup = createWorkLookup({ toHostPath: async (cwd) => `H:${cwd}`, read: async (cwd) => { asked.push(cwd); return null; } });
  await lookup('/home/me/app');
  assert.deepEqual(asked, ['H:/home/me/app']);
});

test('FR-SBOARD-002 AC-3 the folder a worktree names is read through its host path too', async () => {
  await withRepo(async (dir) => {
    const gitDir = path.join(dir, 'app', '.git', 'worktrees', 'tree');
    const tree = path.join(dir, 'tree');
    mkdirSync(gitDir, { recursive: true });
    mkdirSync(tree);
    writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feat/418-board\n');
    writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    writeFileSync(path.join(tree, '.git'), 'gitdir: /wsl/app/.git/worktrees/tree\n');
    const lookup = createWorkLookup({ toHostPath: async (written) => written.replace(/^\/wsl/, () => dir) });
    assert.equal((await lookup('/wsl/tree'))?.branch, 'feat/418-board');
  });
});

test('FR-SBOARD-002 AC-4 no repository, a detached head and a missing folder leave the values empty', async () => {
  await withRepo(async (dir) => {
    assert.equal(await readRepoHead(path.join(dir, 'gone')), null);
    mkdirSync(path.join(dir, '.git'));
    writeFileSync(path.join(dir, '.git', 'HEAD'), '0123456789012345678901234567890123456789\n');
    assert.equal((await readRepoHead(dir))?.branch, null);
  });
});

test('FR-SBOARD-002 AC-4 a read that hangs is given up after its limit, and an answer is reused for a while', async () => {
  let calls = 0;
  let now = 0;
  const lookup = createWorkLookup({ now: () => now, timeoutMs: 20, toHostPath: async (cwd) => cwd, read: (cwd) => {
    calls += 1;
    return cwd === '/hang' ? new Promise(() => {}) : Promise.resolve({ repo: '/r', branch: 'main' });
  } });
  assert.equal(await lookup('/hang'), null);
  assert.deepEqual(await lookup('/ok'), { repo: '/r', branch: 'main' });
  await lookup('/ok');
  await lookup('/hang');
  assert.equal(calls, 2);
  now = 61_000;
  await lookup('/ok');
  assert.equal(calls, 3);
  assert.equal(await lookup(undefined), null);
});
