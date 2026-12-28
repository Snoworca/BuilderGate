// The release runners install with the npm that comes with their Node version. A newer npm can leave
// entries out of a lock file that the older one insists on, and then every build job stops at npm ci.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const RELEASE_NODE = '22.14.0';
const RELEASE_NPM = '10.9.2';
const root = new URL('../', import.meta.url);

// npm run hands its own settings down as npm_*; NODE_ENV=production would leave the dev packages out.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_|^NODE_ENV$/iu.test(name)));

test('OPS-BGSTAB-025 AC-2: RELEASE_NPM is the npm of the Node version that the release workflow uses', () => {
  const workflow = readFileSync(new URL('.github/workflows/release.yml', root), 'utf8');
  const versions = [...workflow.matchAll(/node-version: '([^']+)'/gu)].map(([, version]) => version);
  assert.ok(versions.length > 0);
  assert.deepEqual([...new Set(versions)], [RELEASE_NODE], 'update RELEASE_NPM together with the Node version');
});

for (const dir of ['.', 'frontend', 'server']) {
  test(`OPS-BGSTAB-025 AC-1: npm ${RELEASE_NPM} accepts the lock file of ${dir}`, () => {
    const run = spawnSync(`npx --yes npm@${RELEASE_NPM} ci --dry-run --ignore-scripts --no-audit --no-fund`, {
      cwd: fileURLToPath(new URL(`${dir}/`, root)), env, shell: true, encoding: 'utf8', timeout: 300_000,
    });
    assert.equal(run.status, 0, run.stderr);
  });
}
