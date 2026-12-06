import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(serverRoot, '..');
const artifactRoot = 'docs/analysis/kiwi-coder-2026-07-16.projectmaster.wave3-authority-fairness';

function readArtifactJson(relativePath) {
  return JSON.parse(readFileSync(resolve(repositoryRoot, ...`${artifactRoot}/${relativePath}`.split('/')), 'utf8'));
}

// Every file whose sha256 the consumer manifest verifier
// (tools/wave3/terminal-resource-consumer-manifest.test.mjs) asserts against RAW working-tree
// bytes. The list is read from the sealed records rather than restated, so a file that enters the
// seal later is covered here without anyone remembering to add it.
function rawByteSealedPaths() {
  const manifest = readArtifactJson('terminal-resource-consumer-manifest.current.json');
  const lineage = readArtifactJson('terminal-resource-consumer-manifest.lineage.json');
  const correction = readArtifactJson('ph-001/green-evidence-correction.json');
  return [...new Set([
    lineage.historical.path,
    lineage.current.path,
    correction.rawGreenEvidence.path,
    correction.historicalAuthoritativeManifest.path,
    correction.historicalAuthoritativeReport.path,
    ...Object.keys(manifest.evidence.rawGreenEvidence),
    ...Object.keys(manifest.evidence.sourceHashes),
  ])].sort((left, right) => left.localeCompare(right));
}

function readLineEndingAttributes(relativePaths) {
  const result = spawnSync('git', ['check-attr', 'text', 'eol', '--', ...relativePaths], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  assert.equal(result.error, undefined, 'git check-attr failed to run');
  assert.equal(result.status, 0, `git check-attr exited ${result.status}: ${result.stderr}`);
  const attributes = new Map();
  for (const line of result.stdout.split('\n')) {
    const match = /^(.+): (text|eol): (.+)$/u.exec(line.trim());
    if (!match) continue;
    const [, path, attribute, value] = match;
    attributes.set(path, { ...attributes.get(path), [attribute]: value });
  }
  return attributes;
}

// A checkout writes the committed bytes verbatim when the path is `-text` (no conversion at all)
// or `eol=lf` (conversion never produces CRLF). Anything else follows core.autocrlf, which is the
// setting that turned the sealed LF bytes into CRLF on Windows (#160).
function pathsWithoutPinnedLineEndings(relativePaths) {
  const attributes = readLineEndingAttributes(relativePaths);
  return relativePaths.filter((path) => {
    const { text, eol } = attributes.get(path) ?? {};
    return text !== 'unset' && eol !== 'lf';
  });
}

test('OPS-BGSTAB-008 AC-4 the sealed records still name the files the consumer manifest pins by raw bytes', () => {
  const sealed = rawByteSealedPaths();

  for (const required of [
    `${artifactRoot}/terminal-resource-consumer-manifest.json`,
    `${artifactRoot}/terminal-resource-consumer-manifest.current.json`,
    `${artifactRoot}/ph-001/green-evidence.json`,
    `${artifactRoot}/ph-001/report.md`,
    `${artifactRoot}/ph-001/differential-green-output.json`,
    `${artifactRoot}/ph-001/focused-green-output.txt`,
    'tools/wave3/terminal-resource-consumer-manifest.test.mjs',
    'server/src/ws/WsRouter.ts',
  ]) {
    assert.ok(sealed.includes(required), `the sealed records no longer name ${required}`);
  }
});

test('OPS-BGSTAB-008 AC-4 boundary control: a path with no line-ending attribute is reported as unpinned', () => {
  assert.deepEqual(pathsWithoutPinnedLineEndings(['package.json']), ['package.json']);
});

test('OPS-BGSTAB-008 AC-4 every file the consumer manifest pins by raw bytes keeps its committed line endings on checkout', () => {
  assert.deepEqual(
    pathsWithoutPinnedLineEndings(rawByteSealedPaths()),
    [],
    'these files are hashed as raw bytes by tools/wave3/terminal-resource-consumer-manifest.test.mjs but '
    + '.gitattributes lets core.autocrlf rewrite them; pin each one with -text or text eol=lf',
  );
});
