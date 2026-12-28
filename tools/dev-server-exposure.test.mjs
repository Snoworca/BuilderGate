// SEC-BGSTAB-005 (#513): the Vite of dev.js listens on loopback only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('SEC-BGSTAB-005 AC-1: neither dev.js nor the Vite config opens the dev server to the network', () => {
  const spawned = /spawn\('npx', \[([^\]]*)\]/.exec(read('dev.js'));
  assert.ok(spawned, 'dev.js starts Vite with npx');
  assert.match(spawned[1], /'vite'/);
  assert.doesNotMatch(spawned[1], /--host/);
  assert.doesNotMatch(read('frontend/vite.config.ts'), /^\s*host:/m);
});

test('SEC-BGSTAB-005 AC-2: the locked Vite has the fix', () => {
  const { version } = JSON.parse(read('frontend/package-lock.json')).packages['node_modules/vite'];
  const [major, minor, patch] = version.split('.').map(Number);
  assert.ok(major > 7 || (major === 7 && (minor > 3 || (minor === 3 && patch >= 8))), version);
});
