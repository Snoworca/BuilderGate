// CON-MEM-003: code adapted from NousResearch/hermes-agent carries its source and the MIT license,
// and the release carries a third-party notice. CON-MEM-002 AC-2: no outbound client in this feature.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = path.resolve(HERE, '../..');
const ROOT = path.resolve(SERVER_SRC, '../..');
const ATTRIBUTION = /^\/\/ Portions adapted from NousResearch\/hermes-agent \(MIT\), commit 64a0dbbceddb39f81e54f01cc83b48d403b40274, tools\/[\w./]+\.py/;

const sourcesIn = (dir: string) => readdirSync(dir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts')).map((name) => path.join(dir, name));
const FEATURE_SOURCES = [
  ...sourcesIn(path.join(SERVER_SRC, 'services/memory')),
  ...sourcesIn(path.join(SERVER_SRC, 'services/roles')),
  path.join(SERVER_SRC, 'services/McpMemoryTools.ts'),
  path.join(SERVER_SRC, 'routes/roleRoutes.ts'),
];

test('CON-MEM-003 AC-1: the files holding Hermes code start with the attribution line', () => {
  for (const name of ['threatScan.ts', 'MemoryService.ts']) {
    const text = readFileSync(path.join(HERE, name), 'utf8');
    assert.match(text, ATTRIBUTION, name);
  }
});

test('CON-MEM-003 AC-2/AC-4: every file with the attribution has the Hermes MIT LICENSE beside it', () => {
  const attributed = FEATURE_SOURCES.filter((file) => existsSync(file) && ATTRIBUTION.test(readFileSync(file, 'utf8')));
  assert.ok(attributed.length >= 2);
  for (const file of attributed) {
    const license = path.join(path.dirname(file), 'LICENSE');
    assert.ok(existsSync(license), license);
    const text = readFileSync(license, 'utf8');
    assert.match(text, /MIT License/);
    assert.match(text, /Copyright \(c\) 2025 Nous Research/);
    assert.match(text, /Permission is hereby granted, free of charge/);
    assert.match(text, /THE SOFTWARE IS PROVIDED "AS IS"/);
  }
});

test('CON-MEM-003 AC-3: the release carries THIRD_PARTY_NOTICES.md with the Hermes MIT notice', () => {
  const notice = readFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  assert.match(notice, /NousResearch\/hermes-agent/);
  assert.match(notice, /Copyright \(c\) 2025 Nous Research/);
  assert.match(notice, /Permission is hereby granted, free of charge/);
  const build = readFileSync(path.join(ROOT, 'tools/build-daemon-exe.js'), 'utf8');
  const copyRuntime = build.slice(build.indexOf('async function copyRuntimeFiles'), build.indexOf('function ensureDependencies'));
  assert.match(copyRuntime, /THIRD_PARTY_NOTICES\.md/, 'copyRuntimeFiles copies the notice');
  const macStart = build.indexOf("'config.json5.example',\n    'README.md'");
  const macItems = build.slice(macStart, build.indexOf('copyMacRuntimeItem(outputDir, runtimeDir, itemName);', macStart));
  assert.match(macItems, /THIRD_PARTY_NOTICES\.md/, 'the macOS app carries the notice');
  const release = readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(release, /\['THIRD_PARTY_NOTICES\.md', 'third-party notices'\]/, 'the release check requires it');
});

test('CON-MEM-002 AC-2: memory and role code imports no HTTP client or LLM SDK', () => {
  const forbidden = /from\s+['"](?:node:)?(?:http|https|http2|net|tls|dgram)['"]|from\s+['"](?:undici|axios|node-fetch|got|openai|@anthropic-ai\/[^'"]*|@google\/[^'"]*|ws)['"]|\bfetch\s*\(/;
  for (const file of FEATURE_SOURCES.filter((name) => existsSync(name))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), forbidden, file);
  }
});
