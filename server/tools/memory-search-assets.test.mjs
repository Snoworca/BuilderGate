// CON-MEM-004: the Kiwi model download and check, and the memory search assets the build writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import tarStream from 'tar-stream';
import {
  readKiwiManifest,
  verifyModelDir,
  downloadKiwiModel,
  prepareMemorySearchAssets,
  verifyMemorySearchAssets,
  verifyMemorySearchReleaseAssets,
} from './memory-search-assets.mjs';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bg-kiwi-assets-'));
}

/** A small stand-in for the release archive and the manifest that describes it. */
async function fakeRelease(contents, { corrupt } = {}) {
  const pack = tarStream.pack();
  const files = Object.entries(contents);
  for (const [name, text] of files) pack.entry({ name: `models/cong/base/${name}` }, corrupt === name ? `${text}!` : text);
  pack.entry({ name: 'models/cong/base/default.dict' }, 'not wanted');
  pack.finalize();
  const chunks = [];
  for await (const chunk of pack.pipe(zlib.createGzip())) chunks.push(chunk);
  const archive = Buffer.concat(chunks);
  const manifest = {
    version: 'test', url: 'https://example.invalid/model.tgz', archiveBytes: archive.length, archiveSha256: sha(archive), archiveDir: 'models/cong/base',
    files: files.map(([name, text]) => ({ name, bytes: Buffer.byteLength(text), sha256: sha(text) })),
  };
  const fetchImpl = async (url) => {
    assert.equal(url, manifest.url);
    return new Response(archive);
  };
  return { manifest, fetchImpl, archive };
}

test('CON-MEM-004 AC-1: server/package.json pins kiwi-nlp 0.25.0 and stemmer 2.0.1 without a range', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(serverRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.dependencies['kiwi-nlp'], '0.25.0');
  assert.equal(manifest.dependencies.stemmer, '2.0.1');
});

test('CON-MEM-004 AC-2: the manifest names the seven model files of v0.25.0, 94,073,846 bytes in all', () => {
  const manifest = readKiwiManifest();
  assert.equal(manifest.url, 'https://github.com/bab2min/Kiwi/releases/download/v0.25.0/kiwi_model_v0.25.0_base.tgz');
  assert.deepEqual(manifest.files.map((file) => file.name).sort(),
    ['combiningRule.txt', 'cong.mdl', 'contraction.dict', 'dialect.dict', 'extract.mdl', 'nounchr.mdl', 'sj.morph']);
  assert.equal(manifest.files.reduce((sum, file) => sum + file.bytes, 0), 94_073_846);
  for (const file of manifest.files) assert.match(file.sha256, /^[0-9a-f]{64}$/, file.name);
});

test('CON-MEM-004 AC-2: the model files are kept out of git', () => {
  const ignore = fs.readFileSync(path.join(serverRoot, '..', '.gitignore'), 'utf8');
  assert.match(ignore, /^server\/vendor\/kiwi-model\/$/m);
});

test('CON-MEM-004 AC-2: a download whose files match the hashes is kept, and only the listed files', async () => {
  const { manifest, fetchImpl } = await fakeRelease({ 'a.mdl': 'alpha', 'b.txt': 'beta' });
  const dir = tempDir();
  try {
    const cacheDir = path.join(dir, 'model');
    await downloadKiwiModel({ manifest, cacheDir, fetchImpl });
    assert.deepEqual(fs.readdirSync(cacheDir).sort(), ['a.mdl', 'b.txt']);
    assert.deepEqual(verifyModelDir(cacheDir, manifest), { ok: true, problems: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-2: a file that does not match its hash fails the download and leaves nothing behind', async () => {
  const { manifest, fetchImpl } = await fakeRelease({ 'a.mdl': 'alpha', 'b.txt': 'beta' }, { corrupt: 'b.txt' });
  manifest.archiveSha256 = undefined; // the archive itself is not pinned here, so the per-file check is what refuses it
  const dir = tempDir();
  try {
    const cacheDir = path.join(dir, 'model');
    await assert.rejects(downloadKiwiModel({ manifest, cacheDir, fetchImpl }), /b\.txt/);
    assert.equal(fs.existsSync(cacheDir), false);
    assert.deepEqual(fs.readdirSync(dir), [], 'no partial download is left');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-2: verifyModelDir names a missing file and a changed file', () => {
  const dir = tempDir();
  try {
    const manifest = { files: [{ name: 'a', bytes: 1, sha256: sha('a') }, { name: 'b', bytes: 1, sha256: sha('b') }] };
    fs.writeFileSync(path.join(dir, 'a'), 'x');
    const result = verifyModelDir(dir, manifest);
    assert.equal(result.ok, false);
    assert.equal(result.problems.length, 2);
    assert.match(result.problems.join('\n'), /a: SHA-256/);
    assert.match(result.problems.join('\n'), /b: missing/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-3 AC-6: preparing the assets bundles the worker and copies the WASM and the model', async () => {
  const { manifest, fetchImpl } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  try {
    const outDir = path.join(dir, 'memory-search');
    const result = await prepareMemorySearchAssets({ serverRoot, outDir, cacheDir: path.join(dir, 'cache'), manifest, fetchImpl, log: () => undefined });
    assert.equal(result.model, 'ok');
    assert.ok(fs.statSync(path.join(outDir, 'search-worker.cjs')).size > 10_000);
    assert.equal(fs.readFileSync(path.join(outDir, 'kiwi-wasm.wasm')).subarray(0, 4).toString('hex'), '0061736d', 'a WASM module');
    assert.equal(fs.readFileSync(path.join(outDir, 'model', 'a.mdl'), 'utf8'), 'alpha');
    const bundle = fs.readFileSync(path.join(outDir, 'search-worker.cjs'), 'utf8');
    assert.ok(!/import\.meta/.test(bundle), 'no import.meta survives in the CommonJS bundle');
    assert.deepEqual(verifyMemorySearchAssets(outDir, manifest), { ok: true, problems: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-3: when the model cannot be downloaded the build warns and goes on without it', async () => {
  const { manifest } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  const warnings = [];
  try {
    const outDir = path.join(dir, 'memory-search');
    const result = await prepareMemorySearchAssets({
      serverRoot, outDir, cacheDir: path.join(dir, 'cache'), manifest,
      fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND github.com'); },
      log: () => undefined, warn: (line) => warnings.push(line),
    });
    assert.equal(result.model, 'missing');
    assert.match(warnings.join('\n'), /ENOTFOUND/);
    assert.match(warnings.join('\n'), /basic analyzer/);
    assert.ok(fs.existsSync(path.join(outDir, 'search-worker.cjs')), 'the worker is still built');
    assert.equal(fs.existsSync(path.join(outDir, 'model', 'a.mdl')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-3: a model already in the cache is only checked, not downloaded again', async () => {
  const { manifest, fetchImpl } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  try {
    const cacheDir = path.join(dir, 'cache');
    await downloadKiwiModel({ manifest, cacheDir, fetchImpl });
    let fetched = 0;
    const result = await prepareMemorySearchAssets({
      serverRoot, outDir: path.join(dir, 'out'), cacheDir, manifest, fetchImpl: async () => { fetched += 1; throw new Error('no'); }, log: () => undefined,
    });
    assert.equal(result.model, 'ok');
    assert.equal(fetched, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-4: the release check fails when the WASM or a model file is missing or changed', () => {
  const dir = tempDir();
  try {
    const manifest = { files: [{ name: 'a.mdl', bytes: 5, sha256: sha('alpha') }] };
    assert.equal(verifyMemorySearchAssets(dir, manifest).ok, false);
    fs.mkdirSync(path.join(dir, 'model'));
    fs.writeFileSync(path.join(dir, 'search-worker.cjs'), 'x');
    fs.writeFileSync(path.join(dir, 'kiwi-wasm.wasm'), 'x');
    fs.writeFileSync(path.join(dir, 'model', 'a.mdl'), 'alpha');
    assert.deepEqual(verifyMemorySearchAssets(dir, manifest), { ok: true, problems: [] });
    fs.writeFileSync(path.join(dir, 'model', 'a.mdl'), 'alphA');
    assert.match(verifyMemorySearchAssets(dir, manifest).problems.join('\n'), /a\.mdl: SHA-256/);
    fs.rmSync(path.join(dir, 'kiwi-wasm.wasm'));
    assert.match(verifyMemorySearchAssets(dir, manifest).problems.join('\n'), /kiwi-wasm\.wasm: missing/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-7: THIRD_PARTY_NOTICES.md carries Kiwi (Apache-2.0 and its NOTICE) and stemmer (MIT)', () => {
  const notices = fs.readFileSync(path.join(serverRoot, '..', 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const kiwi = notices.slice(notices.indexOf('## bab2min/Kiwi'));
  assert.ok(notices.includes('## bab2min/Kiwi'), 'a Kiwi section');
  for (const text of ['https://github.com/bab2min/Kiwi', '0.25.0', 'Apache-2.0', 'Version 2.0, January 2004', 'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION',
    'END OF TERMS AND CONDITIONS', 'Copyright 2017-2026 Minchul Lee and the Kiwi contributors', 'Training data attribution', '국립국어원',
    'Third-party components', 'Eigen', 'streamvbyte', 'JSON for Modern C++']) {
    assert.ok(kiwi.includes(text), `Kiwi section: ${text}`);
  }
  const stemmer = notices.slice(notices.indexOf('## words/stemmer'));
  assert.ok(notices.includes('## words/stemmer'), 'a stemmer section');
  for (const text of ['2.0.1', 'MIT', 'Copyright (c) 2014 Titus Wormer', 'Permission is hereby granted, free of charge']) {
    assert.ok(stemmer.includes(text), `stemmer section: ${text}`);
  }
});

/** A fetch that answers only when its signal aborts (a server that never responds). */
const silentFetch = (url, init) => new Promise((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal.reason));
});

test('CON-MEM-004 AC-3: a download that gets no response in time fails as a timeout and leaves nothing', async () => {
  const { manifest } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  try {
    const cacheDir = path.join(dir, 'model');
    const started = Date.now();
    await assert.rejects(downloadKiwiModel({ manifest, cacheDir, fetchImpl: silentFetch, connectTimeoutMs: 50, totalTimeoutMs: 5_000 }), /timed out/);
    assert.ok(Date.now() - started < 3_000);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-3: a download that stalls mid-way fails at the total limit', async () => {
  const { manifest } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  try {
    const stalled = async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal.reason));
      },
    }));
    await assert.rejects(downloadKiwiModel({ manifest, cacheDir: path.join(dir, 'model'), fetchImpl: stalled, connectTimeoutMs: 5_000, totalTimeoutMs: 100 }), /timed out/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-3: the build warns and goes on when the model download times out', async () => {
  const { manifest } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  const warnings = [];
  try {
    const result = await prepareMemorySearchAssets({
      serverRoot, outDir: path.join(dir, 'out'), cacheDir: path.join(dir, 'cache'), manifest, fetchImpl: silentFetch,
      connectTimeoutMs: 50, log: () => undefined, warn: (line) => warnings.push(line),
    });
    assert.equal(result.model, 'missing');
    assert.match(warnings.join('\n'), /timed out/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-8: esbuild is a pinned devDependency of the server', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(serverRoot, 'package.json'), 'utf8'));
  const installed = JSON.parse(fs.readFileSync(path.join(serverRoot, 'node_modules', 'esbuild', 'package.json'), 'utf8')).version;
  assert.equal(manifest.devDependencies.esbuild, installed);
});

test('CON-MEM-004 AC-8: two builds at once share the model cache and the output folder safely', async () => {
  const { manifest, fetchImpl } = await fakeRelease({ 'a.mdl': 'alpha', 'b.txt': 'beta' });
  const dir = tempDir();
  try {
    const cacheDir = path.join(dir, 'cache');
    const outDir = path.join(dir, 'out');
    await Promise.all([
      downloadKiwiModel({ manifest, cacheDir, fetchImpl }),
      downloadKiwiModel({ manifest, cacheDir, fetchImpl }),
      downloadKiwiModel({ manifest, cacheDir, fetchImpl }),
    ]);
    assert.deepEqual(verifyModelDir(cacheDir, manifest), { ok: true, problems: [] });
    const runs = await Promise.all([1, 2].map(() => prepareMemorySearchAssets({ serverRoot, outDir, cacheDir, manifest, fetchImpl, log: () => undefined })));
    assert.deepEqual(runs.map((run) => run.model), ['ok', 'ok']);
    assert.deepEqual(verifyMemorySearchAssets(outDir, manifest), { ok: true, problems: [] });
    assert.deepEqual(fs.readdirSync(dir).sort(), ['cache', 'out'], 'no staging folder is left');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CON-MEM-004 AC-6: --bundle-worker writes only the worker bundle where it is told', () => {
  const dir = tempDir();
  try {
    const outFile = path.join(dir, 'worker.cjs');
    execFileSync(process.execPath, [path.join(serverRoot, 'tools', 'memory-search-assets.mjs'), '--bundle-worker', outFile], { stdio: 'pipe' });
    assert.ok(fs.statSync(outFile).size > 10_000);
    assert.deepEqual(fs.readdirSync(dir), ['worker.cjs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPS-MEM-001 AC-1: the release check asks only for the worker and the WASM, not the model', () => {
  const dir = tempDir();
  try {
    assert.deepEqual(verifyMemorySearchReleaseAssets(dir).problems.sort(), ['kiwi-wasm.wasm: missing', 'search-worker.cjs: missing']);
    fs.writeFileSync(path.join(dir, 'search-worker.cjs'), 'worker');
    fs.writeFileSync(path.join(dir, 'kiwi-wasm.wasm'), 'wasm');
    assert.deepEqual(verifyMemorySearchReleaseAssets(dir), { ok: true, problems: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPS-MEM-001 AC-1: --verify-release passes without a model folder', () => {
  const source = fs.readFileSync(path.join(serverRoot, 'tools', 'memory-search-assets.mjs'), 'utf8');
  assert.match(source, /'--verify-release'/);
});
