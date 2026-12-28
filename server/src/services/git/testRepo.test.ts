// The helper that removes a test's folder waits for a git that still runs in it.
// Run: cwd=server/, npx tsx --test src/services/git/testRepo.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tempRoot } from './testRepo.js';

// @req PERF-GIT-001 AC-5
test('PERF-GIT-001 AC-5: a folder that a process still runs in is removed once that process ends', async () => {
  const { root, cleanup } = tempRoot();
  const child = spawn(process.execPath, ['-e', 'console.log(1); setTimeout(() => {}, 500)'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((done) => child.stdout.once('data', done));
  await cleanup();
  assert.equal(existsSync(root), false);
});
