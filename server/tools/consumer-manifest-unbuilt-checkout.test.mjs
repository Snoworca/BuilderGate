import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(serverRoot, '..');
const tsxCli = resolve(serverRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const recordedEvidencePath = resolve(
  repositoryRoot,
  'docs/analysis/kiwi-coder-2026-07-16.projectmaster.wave3-authority-fairness/ph-001/differential-green-output.json',
);

// A fresh clone has no server/dist, so the evidence bundle the build writes there does not exist.
// This preload gives a child that same view on a checkout that HAS been built, without touching
// the build output: every existence probe for the bundle answers "absent".
const hideBuiltEvidenceBundle = `--import=data:text/javascript,${encodeURIComponent(`
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const existsSync = fs.existsSync;
fs.existsSync = (path) => !String(path).includes('fair-scheduler-evidence') && existsSync(path);
syncBuiltinESMExports();
`)}`;

function runWithoutBuiltEvidenceBundle(args) {
  const result = spawnSync(process.execPath, [tsxCli, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, hideBuiltEvidenceBundle].filter(Boolean).join(' '),
    },
  });
  assert.equal(result.error, undefined, 'the child failed to start');
  assert.equal(result.status, 0, `the child exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

test('OPS-BGSTAB-008 AC-4 boundary control: with the built evidence bundle hidden the unconfigured wire format default is json', () => {
  const stdout = runWithoutBuiltEvidenceBundle([
    '-e',
    "import('./server/src/ws/terminalWireFormatDefault.ts').then((module) => console.log(module.getDefaultTerminalWireFormat()))",
  ]);
  assert.equal(stdout.trim(), 'json');
});

test('OPS-BGSTAB-008 AC-4 the differential evidence replays the sealed record without the built evidence bundle', () => {
  const stdout = runWithoutBuiltEvidenceBundle(['tools/wave3/terminal-resource-policy-differential.ts']);
  // The script logs config notices ahead of its report; the report is the object that starts on
  // the first bare "{" line.
  const lines = stdout.replace(/\r\n/g, '\n').split('\n');
  const reportStart = lines.indexOf('{');
  assert.notEqual(reportStart, -1, 'the differential printed no JSON report');
  assert.deepEqual(
    JSON.parse(lines.slice(reportStart).join('\n')),
    JSON.parse(readFileSync(recordedEvidencePath, 'utf8')),
    'the differential read a default from server/dist; its fixture must pin realtime.terminalWireFormat',
  );
});
