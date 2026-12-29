// SEC-BGSTAB-016 (#523): the release build cannot write to the repository, every action is pinned
// to a commit, and the published files carry the checksums the build jobs computed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mergeChecksums, writeChecksums } from './release-checksums.mjs';

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);
const read = (url) => readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
const workflows = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, text: read(new URL(name, WORKFLOWS)) }));
const release = workflows.find(({ name }) => name === 'release.yml').text;

/** The text of each job, by its key (two spaces of indentation under `jobs:`). */
function jobsOf(text) {
  const parts = text.slice(text.indexOf('\njobs:\n')).split(/^ {2}([\w-]+):$/mu);
  return Object.fromEntries(parts.slice(1).flatMap((key, i, all) => (i % 2 === 0 ? [[key, all[i + 1]]] : [])));
}
const jobs = jobsOf(release);

/** The steps of a job, each as its text. */
const stepsOf = (job) => job.slice(job.indexOf('    steps:\n')).split(/^ {6}- /mu).slice(1);

test('SEC-BGSTAB-016 AC-1: every workflow defaults to contents: read and only the publish job writes', () => {
  for (const { name, text } of workflows) {
    const top = /^permissions:\n((?: {2}.*\n)+)/mu.exec(text);
    assert.equal(top?.[1], '  contents: read\n', `${name} default permissions`);
  }
  assert.deepEqual(Object.keys(jobs), ['prepare', 'build', 'release', 'homebrew']);
  const writers = Object.keys(jobs).filter((key) => /:\s*(?:write|write-all)\b/u.test(jobs[key].match(/^ {4}permissions:.*\n(?: {6}.*\n)*/mu)?.[0] ?? ''));
  assert.deepEqual(writers, ['release']);
  assert.doesNotMatch(jobs.release, /\bnpm (?:ci|install|run)\b|\bnpx\b/, 'the job that can write runs no package code');
  for (const key of ['prepare', 'build']) assert.doesNotMatch(jobs[key], /git push/, `${key} pushes nothing`);
});

test('SEC-BGSTAB-016 AC-2: every action is pinned to a commit and named with its version', () => {
  for (const { name, text } of workflows) {
    const uses = text.split('\n').filter((line) => /^\s*(?:- )?uses:/u.test(line));
    assert.ok(uses.length > 0, name);
    for (const line of uses) assert.match(line, /uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/u, `${name}: ${line.trim()}`);
  }
});

test('SEC-BGSTAB-016 AC-2: checkout leaves no credentials behind', () => {
  for (const { name, text } of workflows) {
    const checkouts = Object.values(jobsOf(text)).flatMap(stepsOf).filter((step) => step.includes('uses: actions/checkout@'));
    assert.ok(checkouts.length > 0, name);
    for (const step of checkouts) assert.match(step, /^ {10}persist-credentials: false$/mu, `${name}: ${step.split('\n')[0]}`);
  }
});

test('SEC-BGSTAB-016 AC-3: checksums come from the build jobs and are published with the provenance', () => {
  const build = jobs.build;
  const compute = build.indexOf('node tools/release-checksums.mjs write release ');
  const upload = build.indexOf('uses: actions/upload-artifact@');
  assert.ok(compute > build.indexOf('ditto -c -k'), 'computed after the last archive is made');
  assert.ok(compute < upload, 'and before the upload');
  assert.match(build.slice(upload), /release\/\*\.sha256/);

  const publish = jobs.release;
  const order = ['uses: actions/download-artifact@', 'node tools/release-checksums.mjs merge release-assets', 'uses: actions/attest-build-provenance@', 'git push', 'uses: softprops/action-gh-release@']
    .map((text) => publish.indexOf(text));
  assert.ok(order.every((at) => at > 0), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'verified and attested before anything is tagged or published');
  assert.match(publish, /subject-checksums: release-assets\/SHA256SUMS/);
  assert.match(publish, /id-token: write/);
  assert.match(publish, /attestations: write/);
  const publishing = stepsOf(publish).filter((step) => step.includes('uses: softprops/action-gh-release@'));
  assert.equal(publishing.length, 2);
  for (const step of publishing) {
    for (const file of ['*.zip', '*.tar.gz', '*.msi', 'SHA256SUMS', '*.jsonl']) assert.ok(step.includes(`release-assets/${file}\n`), file);
  }
});

test('SEC-BGSTAB-016 AC-3: Homebrew uses the published checksum, not a download', () => {
  assert.match(jobs.release, /macos_arm64_sha256: \$\{\{ steps\.checksums\.outputs\.macos_arm64_sha256 \}\}/);
  assert.match(jobs.homebrew, /needs\.release\.outputs\.macos_arm64_sha256/);
  assert.doesNotMatch(jobs.homebrew, /sha256sum|curl/);
});

function withAssets(run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bg-release-checksums-'));
  try {
    const put = (name, content) => writeFileSync(path.join(dir, name), content);
    put('BuilderGate-win-amd64-1.2.3.zip', 'zip');
    put('BuilderGate-win-amd64-1.2.3.msi', 'msi');
    put('notes.txt', 'not a release file');
    writeChecksums(dir, 'win-amd64');
    return run(dir, put);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const sha256 = (content) => createHash('sha256').update(content).digest('hex');

test('SEC-BGSTAB-016 AC-3: the merged list holds every release file in the sha256sum format', () => {
  withAssets((dir, put) => {
    put('BuilderGate-linux-amd64-1.2.3.tar.gz', 'tar');
    put('linux-amd64.sha256', `${sha256('tar')}  BuilderGate-linux-amd64-1.2.3.tar.gz\n`);
    mergeChecksums(dir);
    assert.equal(readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8'), [
      `${sha256('tar')}  BuilderGate-linux-amd64-1.2.3.tar.gz\n`,
      `${sha256('msi')}  BuilderGate-win-amd64-1.2.3.msi\n`,
      `${sha256('zip')}  BuilderGate-win-amd64-1.2.3.zip\n`,
    ].join(''));
  });
});

test('SEC-BGSTAB-016 AC-3: a changed, unlisted or missing file stops the release', () => {
  withAssets((dir, put) => {
    put('BuilderGate-win-amd64-1.2.3.zip', 'changed');
    assert.throws(() => mergeChecksums(dir), /BuilderGate-win-amd64-1\.2\.3\.zip/);
  });
  withAssets((dir, put) => {
    put('BuilderGate-linux-amd64-1.2.3.tar.gz', 'tar');
    assert.throws(() => mergeChecksums(dir), /BuilderGate-linux-amd64-1\.2\.3\.tar\.gz/);
  });
  withAssets((dir) => {
    rmSync(path.join(dir, 'BuilderGate-win-amd64-1.2.3.msi'));
    assert.throws(() => mergeChecksums(dir), /BuilderGate-win-amd64-1\.2\.3\.msi/);
  });
});

test('SEC-BGSTAB-016 AC-3: the README explains the check in both languages', () => {
  const readme = read(new URL('../README.md', import.meta.url));
  const korean = readme.indexOf('\n## 한국어');
  for (const text of [readme.slice(0, korean), readme.slice(korean)]) {
    assert.match(text, /sha256sum --ignore-missing -c SHA256SUMS/);
    assert.match(text, /Get-FileHash/);
    assert.match(text, /gh attestation verify/);
  }
});

test('REL-BGSTAB-063 AC-4: the macOS build runs the packaged daemon before anything is archived', () => {
  const steps = stepsOf(jobs.build);
  const smoke = steps.findIndex((step) => step.includes('node tools/daemon/packaged-bootstrap-smoke.js --runtime '));
  assert.ok(smoke > steps.findIndex((step) => step.includes('run: npm run ${{ matrix.npm_script }}')), 'runs what was just built');
  assert.ok(smoke < steps.findIndex((step) => step.includes('ditto -c -k')), 'and before it is archived');
  assert.match(steps[smoke], /^ {8}if: runner\.os == 'macOS'$/mu);
  assert.doesNotMatch(steps[smoke], /continue-on-error/, 'a failure stops the release');
  // The run writes a config, certificates and state into its folder, so it gets a copy.
  assert.match(steps[smoke], /cp -a "dist\/bin\/\$\{PROFILE\}-\$\{VERSION\}" "\$smoke_dir"/u);
  assert.match(steps[smoke], /--runtime "\$smoke_dir"/u);
});
