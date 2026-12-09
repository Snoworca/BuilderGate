#!/usr/bin/env node
// CON-MEM-004: the memory search assets. Downloads the Kiwi v0.25.0 base model once into
// server/vendor/kiwi-model/<version> (git-ignored), checks every file against its pinned SHA-256,
// and writes server/dist/memory-search/: the bundled search worker (one CommonJS file started with
// eval, AC-6), kiwi-wasm.wasm from kiwi-nlp and the seven model files.
//
//   node tools/memory-search-assets.mjs              build and dev: download when missing; warn and go on without it (AC-3)
//   node tools/memory-search-assets.mjs --no-download  never download; use the cache only
//   node tools/memory-search-assets.mjs --verify     fail unless dist/memory-search is complete and matches, model included (AC-4)
//   node tools/memory-search-assets.mjs --verify-release  release: the worker and the WASM only; the model is fetched on first need (OPS-MEM-001 AC-1)
//   node tools/memory-search-assets.mjs --bundle-worker <file>  only bundle the worker (tests)
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import tarStream from 'tar-stream';

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = path.join(SERVER_ROOT, 'src', 'services', 'memory', 'search', 'kiwiModel.json');
const WORKER_ENTRY = path.join('src', 'services', 'memory', 'search', 'searchWorkerEntry.ts');
const WASM_SOURCE = path.join('node_modules', 'kiwi-nlp', 'dist', 'kiwi-wasm.wasm');
export const WORKER_FILE = 'search-worker.cjs';
export const WASM_FILE = 'kiwi-wasm.wasm';
export const MODEL_DIR = 'model';

export function readKiwiManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

export function defaultCacheDir(serverRoot = SERVER_ROOT, manifest = readKiwiManifest()) {
  return path.join(serverRoot, 'vendor', 'kiwi-model', `v${manifest.version}`);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Every listed file is there with its pinned size and SHA-256. */
export function verifyModelDir(dir, manifest) {
  const problems = [];
  for (const entry of manifest.files) {
    const file = path.join(dir, entry.name);
    if (!fs.existsSync(file)) problems.push(`${entry.name}: missing`);
    else if (sha256File(file) !== entry.sha256) problems.push(`${entry.name}: SHA-256 does not match the pinned value`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Downloads the release archive, takes out the listed files and keeps them only when every one
 * matches its hash (AC-2). Nothing is left behind on failure.
 */
// #300 review M-3: the build never waits for ever on the network.
export const DOWNLOAD_CONNECT_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TOTAL_TIMEOUT_MS = 10 * 60_000;

let stagingSequence = 0;

export async function downloadKiwiModel({
  manifest,
  cacheDir,
  fetchImpl = fetch,
  connectTimeoutMs = DOWNLOAD_CONNECT_TIMEOUT_MS,
  totalTimeoutMs = DOWNLOAD_TOTAL_TIMEOUT_MS,
}) {
  stagingSequence += 1;
  const staging = `${cacheDir}.partial-${process.pid}-${Date.now()}-${stagingSequence}`;
  fs.mkdirSync(staging, { recursive: true });
  const controller = new AbortController();
  const timeout = (what, ms) => setTimeout(() => controller.abort(new Error(`the Kiwi model download timed out (${what} ${ms} ms): ${manifest.url}`)), ms);
  const totalTimer = timeout('total', totalTimeoutMs);
  const connectTimer = timeout('no response within', connectTimeoutMs);
  try {
    const response = await fetchImpl(manifest.url, { signal: controller.signal });
    clearTimeout(connectTimer);
    if (!response.ok || !response.body) throw new Error(`download failed: HTTP ${response.status} ${manifest.url}`);
    const archive = path.join(staging, 'archive.tgz');
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(archive), { signal: controller.signal });
    clearTimeout(totalTimer);
    if (manifest.archiveSha256 && sha256File(archive) !== manifest.archiveSha256) {
      throw new Error(`the downloaded archive does not match its pinned SHA-256 (${manifest.url})`);
    }
    const wanted = new Map(manifest.files.map((entry) => [`${manifest.archiveDir}/${entry.name}`, entry.name]));
    const extract = tarStream.extract();
    extract.on('entry', (header, stream, next) => {
      const name = wanted.get(header.name.replace(/^\.\//, ''));
      if (!name) {
        stream.on('end', next);
        stream.resume();
        return;
      }
      pipeline(stream, fs.createWriteStream(path.join(staging, name))).then(() => next(), next);
    });
    await pipeline(fs.createReadStream(archive), zlib.createGunzip(), extract);
    fs.rmSync(archive);
    const checked = verifyModelDir(staging, manifest);
    if (!checked.ok) throw new Error(`the Kiwi model failed its check: ${checked.problems.join('; ')}`);
    installChecked(staging, cacheDir, (dir) => verifyModelDir(dir, manifest).ok);
  } catch (error) {
    throw controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : error;
  } finally {
    clearTimeout(connectTimer);
    clearTimeout(totalTimer);
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * #300 review L-8: moves a checked folder into place without tearing down one another build has
 * just installed. A folder that is already there and passes the check is kept.
 */
function installChecked(staging, target, isGood) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (fs.existsSync(target)) {
      if (isGood(target)) return;
      const stale = `${target}.stale-${process.pid}-${Date.now()}-${attempt}`;
      try {
        fs.renameSync(target, stale);
        fs.rmSync(stale, { recursive: true, force: true });
      } catch {
        continue;
      }
    }
    try {
      fs.renameSync(staging, target);
      return;
    } catch (error) {
      if (!fs.existsSync(target)) throw error;
    }
  }
  if (!isGood(target)) throw new Error(`${target} could not be replaced`);
}

/** Writes beside the target and renames, so a concurrent reader never sees half a file. */
function writeAtomically(target, write) {
  stagingSequence += 1;
  const temporary = `${target}.tmp-${process.pid}-${stagingSequence}`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    write(temporary);
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** The search worker as one CommonJS file (AC-6): kiwi-nlp, stemmer and the worker code. */
export async function bundleSearchWorker({ serverRoot = SERVER_ROOT, outFile }) {
  const esbuild = createRequire(pathToFileURL(path.join(serverRoot, 'package.json')))('esbuild');
  const result = await esbuild.build({
    entryPoints: [path.join(serverRoot, WORKER_ENTRY)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    write: false,
    outfile: outFile,
    // kiwi-nlp reads import.meta.url to find its WASM; the bytes are handed to it instead.
    define: { 'import.meta.url': JSON.stringify('file:///buildergate/memory-search/search-worker.cjs') },
    logLevel: 'warning',
  });
  writeAtomically(outFile, (temporary) => fs.writeFileSync(temporary, result.outputFiles[0].contents));
}

function copyIfChanged(from, to) {
  if (fs.existsSync(to) && fs.statSync(to).size === fs.statSync(from).size && sha256File(to) === sha256File(from)) return;
  writeAtomically(to, (temporary) => fs.copyFileSync(from, temporary));
}

/**
 * AC-3: the server build. A model that cannot be had is a warning: the server then runs with the
 * basic analyzer (FR-MEM-020 AC-1).
 */
export async function prepareMemorySearchAssets({
  serverRoot = SERVER_ROOT,
  outDir = path.join(serverRoot, 'dist', 'memory-search'),
  manifest = readKiwiManifest(),
  cacheDir = defaultCacheDir(serverRoot, manifest),
  download = true,
  fetchImpl = fetch,
  connectTimeoutMs = DOWNLOAD_CONNECT_TIMEOUT_MS,
  totalTimeoutMs = DOWNLOAD_TOTAL_TIMEOUT_MS,
  log = (line) => console.log(line),
  warn = (line) => console.warn(line),
} = {}) {
  let model = verifyModelDir(cacheDir, manifest);
  if (!model.ok && download) {
    log(`[memory-search] downloading the Kiwi model ${manifest.version} (${manifest.archiveBytes} bytes) from ${manifest.url}`);
    try {
      await downloadKiwiModel({ manifest, cacheDir, fetchImpl, connectTimeoutMs, totalTimeoutMs });
      model = verifyModelDir(cacheDir, manifest);
    } catch (error) {
      model = { ok: false, problems: [error instanceof Error ? error.message : String(error)] };
    }
  }
  fs.mkdirSync(outDir, { recursive: true });
  copyIfChanged(path.join(serverRoot, WASM_SOURCE), path.join(outDir, WASM_FILE));
  if (model.ok) {
    for (const entry of manifest.files) copyIfChanged(path.join(cacheDir, entry.name), path.join(outDir, MODEL_DIR, entry.name));
  } else {
    warn(`[memory-search] WARNING: the Kiwi model is not available (${model.problems.join('; ')}). `
      + 'The server will search memories with the basic analyzer. Run "npm --prefix server run memory-search:prepare" to download it.');
  }
  await bundleSearchWorker({ serverRoot, outFile: path.join(outDir, WORKER_FILE) });
  log(`[memory-search] assets written to ${path.relative(serverRoot, outDir) || outDir}`);
  return { model: model.ok ? 'ok' : 'missing', outDir, cacheDir };
}

/** AC-4: what the release executable needs, all present and matching. */
export function verifyMemorySearchAssets(outDir, manifest = readKiwiManifest()) {
  const problems = [];
  for (const name of [WORKER_FILE, WASM_FILE]) if (!fs.existsSync(path.join(outDir, name))) problems.push(`${name}: missing`);
  problems.push(...verifyModelDir(path.join(outDir, MODEL_DIR), manifest).problems);
  return { ok: problems.length === 0, problems };
}

// @req OPS-MEM-001 AC-1: what a release executable carries: the worker and the WASM, never the model.
export function verifyMemorySearchReleaseAssets(outDir) {
  const problems = [];
  for (const name of [WORKER_FILE, WASM_FILE]) if (!fs.existsSync(path.join(outDir, name))) problems.push(`${name}: missing`);
  return { ok: problems.length === 0, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  if (args.has('--bundle-worker')) {
    // Tests bundle the worker from this source into a folder of their own (#300 review L-9).
    const outFile = argv[argv.indexOf('--bundle-worker') + 1];
    if (!outFile) throw new Error('--bundle-worker needs an output file');
    await bundleSearchWorker({ outFile: path.resolve(outFile) });
  } else if (args.has('--verify-release')) {
    const outDir = path.join(SERVER_ROOT, 'dist', 'memory-search');
    const result = verifyMemorySearchReleaseAssets(outDir);
    if (!result.ok) {
      console.error(`[memory-search] ${outDir} is not ready for a release: ${result.problems.join('; ')}`);
      process.exit(1);
    }
    console.log('[memory-search] release assets verified (worker and WASM; the Kiwi model is fetched on first need)');
  } else if (args.has('--verify')) {
    const outDir = path.join(SERVER_ROOT, 'dist', 'memory-search');
    const result = verifyMemorySearchAssets(outDir);
    if (!result.ok) {
      console.error(`[memory-search] ${outDir} is not ready for a release: ${result.problems.join('; ')}`);
      process.exit(1);
    }
    console.log('[memory-search] release assets verified');
  } else {
    await prepareMemorySearchAssets({ download: !args.has('--no-download') });
  }
}
