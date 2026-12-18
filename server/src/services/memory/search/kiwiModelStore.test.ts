// OPS-MEM-001: the Kiwi model is fetched on first need into the data folder, checked against the
// hashes pinned in kiwiModel.json, and retried with backoff. The download source is a local stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import tarStream from 'tar-stream';
import {
  createKiwiModelGate,
  dataModelDir,
  downloadKiwiModelTo,
  KIWI_MODEL_RETRY_DELAYS_MS,
  type KiwiModelManifest,
} from './kiwiModelStore.js';
import kiwiModel from './kiwiModel.json' with { type: 'json' };

const sha = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bg-kiwi-store-'));
}

async function fakeRelease(contents: Record<string, string>, options: { corrupt?: string } = {}) {
  const pack = tarStream.pack();
  for (const [name, text] of Object.entries(contents)) {
    pack.entry({ name: `models/cong/base/${name}` }, options.corrupt === name ? `${text}!` : text);
  }
  pack.entry({ name: 'models/cong/base/default.dict' }, 'not wanted');
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack.pipe(zlib.createGzip())) chunks.push(chunk as Buffer);
  const archive = Buffer.concat(chunks);
  const manifest: KiwiModelManifest = {
    version: 'test', url: 'https://example.invalid/model.tgz', archiveBytes: archive.length, archiveDir: 'models/cong/base',
    files: Object.entries(contents).map(([name, text]) => ({ name, bytes: Buffer.byteLength(text), sha256: sha(text) })),
  };
  let calls = 0;
  const fetchImpl = (async (url: string) => {
    calls += 1;
    assert.equal(url, manifest.url);
    return new Response(archive);
  }) as unknown as typeof fetch;
  return { manifest, fetchImpl, archive, calls: () => calls };
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('OPS-MEM-001 AC-2: the pinned manifest is the one the build already checks (v0.25.0, seven files)', () => {
  assert.equal(kiwiModel.version, '0.25.0');
  assert.equal(kiwiModel.files.length, 7);
  assert.equal(dataModelDir('/srv/data', kiwiModel), path.join('/srv/data', 'kiwi-model', 'v0.25.0'));
});

test('OPS-MEM-001 AC-2: a download whose files match the pinned hashes lands in the data folder, and only the listed files', async () => {
  const { manifest, fetchImpl, archive } = await fakeRelease({ 'a.mdl': 'alpha', 'b.txt': 'beta' });
  manifest.archiveSha256 = sha(archive);
  const dir = tempDir();
  try {
    const target = dataModelDir(dir, manifest);
    await downloadKiwiModelTo({ manifest, targetDir: target, fetchImpl });
    assert.deepEqual(fs.readdirSync(target).sort(), ['a.mdl', 'b.txt']);
    assert.equal(fs.readFileSync(path.join(target, 'a.mdl'), 'utf8'), 'alpha');
    assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)], 'no staging folder is left');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPS-MEM-001 AC-4: a downloaded file whose hash does not match is deleted and nothing is installed', async () => {
  const { manifest, fetchImpl } = await fakeRelease({ 'a.mdl': 'alpha', 'b.txt': 'beta' }, { corrupt: 'b.txt' });
  const dir = tempDir();
  const removed: string[] = [];
  try {
    const target = dataModelDir(dir, manifest);
    await assert.rejects(downloadKiwiModelTo({ manifest, targetDir: target, fetchImpl, onDiscard: (name) => removed.push(name) }), /b\.txt/);
    assert.deepEqual(removed, ['b.txt']);
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.existsSync(path.dirname(target)) ? fs.readdirSync(path.dirname(target)) : [], [], 'no partial download is left');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPS-MEM-001 AC-4: an archive that does not match its pinned hash is refused', async () => {
  const { manifest, fetchImpl } = await fakeRelease({ 'a.mdl': 'alpha' });
  manifest.archiveSha256 = sha('something else');
  const dir = tempDir();
  try {
    const target = dataModelDir(dir, manifest);
    await assert.rejects(downloadKiwiModelTo({ manifest, targetDir: target, fetchImpl }), /archive/);
    assert.equal(fs.existsSync(target), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPS-MEM-001 AC-2: the gate downloads on the first request only, then uses the file from the data folder', async () => {
  const { manifest, fetchImpl, calls } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  try {
    let became = 0;
    const gate = createKiwiModelGate({ manifest, builtInDirs: [path.join(dir, 'none')], dataDir: dir, fetchImpl, log: () => undefined });
    gate.onAvailable(() => { became += 1; });
    assert.equal(gate.available(), false);
    assert.equal(calls(), 0, 'nothing is fetched before memory search needs the model');
    gate.request();
    gate.request();
    assert.equal(gate.status().phase, 'downloading');
    await until(() => gate.available());
    assert.equal(calls(), 1);
    assert.equal(became, 1);
    assert.equal(gate.modelDir(), dataModelDir(dir, manifest));
    // A new process finds the checked folder and fetches nothing.
    const again = createKiwiModelGate({ manifest, builtInDirs: [], dataDir: dir, fetchImpl, log: () => undefined });
    again.request();
    await until(() => again.available());
    assert.equal(calls(), 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPS-MEM-001 AC-2: a model the build placed beside the server is used and nothing is downloaded', async () => {
  const { manifest, fetchImpl, calls } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  try {
    const builtIn = path.join(dir, 'dist-model');
    fs.mkdirSync(builtIn);
    fs.writeFileSync(path.join(builtIn, 'a.mdl'), 'alpha');
    const gate = createKiwiModelGate({ manifest, builtInDirs: [builtIn], dataDir: path.join(dir, 'data'), fetchImpl, log: () => undefined });
    assert.equal(gate.available(), true);
    assert.equal(gate.modelDir(), builtIn);
    gate.request();
    assert.equal(calls(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPS-MEM-001 AC-4: a file in the data folder that does not match its hash is deleted and fetched again', async () => {
  const { manifest, fetchImpl, calls } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  try {
    const target = dataModelDir(dir, manifest);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'a.mdl'), 'ALPHA'); // same size, wrong bytes
    const gate = createKiwiModelGate({ manifest, builtInDirs: [], dataDir: dir, fetchImpl, log: () => undefined });
    assert.equal(gate.available(), false, 'never used before its hash is checked');
    gate.request();
    await until(() => gate.available());
    assert.equal(calls(), 1);
    assert.equal(fs.readFileSync(path.join(target, 'a.mdl'), 'utf8'), 'alpha');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPS-MEM-001 AC-3: a failed download is retried with backoff, not on every request', async () => {
  const { manifest } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  let clock = 1_000_000;
  let calls = 0;
  const offline = (async () => { calls += 1; throw new Error('getaddrinfo ENOTFOUND github.com'); }) as unknown as typeof fetch;
  try {
    const gate = createKiwiModelGate({ manifest, builtInDirs: [], dataDir: dir, fetchImpl: offline, now: () => clock, log: () => undefined });
    gate.request();
    await until(() => gate.status().phase === 'failed');
    assert.equal(calls, 1);
    assert.match(gate.status().reason ?? '', /ENOTFOUND/);
    gate.request();
    gate.request();
    clock += KIWI_MODEL_RETRY_DELAYS_MS[0] - 1;
    gate.request();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls, 1, 'no retry inside the backoff window');
    clock += 1;
    gate.request();
    await until(() => calls === 2 && gate.status().phase === 'failed');
    clock += KIWI_MODEL_RETRY_DELAYS_MS[0];
    gate.request();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls, 2, 'the second wait is longer than the first');
    assert.ok(KIWI_MODEL_RETRY_DELAYS_MS[1] > KIWI_MODEL_RETRY_DELAYS_MS[0]);
    assert.equal(gate.available(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function placeModel(dir: string, manifest: KiwiModelManifest, contents: Record<string, string>): string {
  const target = dataModelDir(dir, manifest);
  fs.mkdirSync(target, { recursive: true });
  for (const [name, text] of Object.entries(contents)) fs.writeFileSync(path.join(target, name), text);
  return target;
}

test('FR-DEC-024 AC-6 / OPS-MEM-001 AC-4: checkOnDisk uses a model an earlier run left in the data folder once its hashes match, and fetches nothing', async () => {
  const { manifest, fetchImpl, calls } = await fakeRelease({ 'a.mdl': 'alpha', 'b.txt': 'beta' });
  const dir = tempDir();
  try {
    const target = placeModel(dir, manifest, { 'a.mdl': 'alpha', 'b.txt': 'beta' });
    let became = 0;
    const gate = createKiwiModelGate({ manifest, builtInDirs: [], dataDir: dir, fetchImpl, log: () => undefined });
    gate.onAvailable(() => { became += 1; });
    assert.equal(gate.available(), false);
    gate.checkOnDisk();
    await until(() => gate.available());
    assert.equal(calls(), 0, 'checking the files on disk never downloads');
    assert.equal(became, 1);
    assert.equal(gate.modelDir(), target);
    assert.equal(gate.status().phase, 'present');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-DEC-024 AC-6 / OPS-MEM-001 AC-4: checkOnDisk with a file that does not match deletes it, stays unavailable and fetches nothing; a later request still downloads', async () => {
  const { manifest, fetchImpl, calls } = await fakeRelease({ 'a.mdl': 'alpha', 'b.txt': 'beta' });
  const dir = tempDir();
  try {
    const target = placeModel(dir, manifest, { 'a.mdl': 'alpha', 'b.txt': 'tampered' });
    const gate = createKiwiModelGate({ manifest, builtInDirs: [], dataDir: dir, fetchImpl, log: () => undefined });
    gate.checkOnDisk();
    await until(() => gate.status().phase !== 'checking');
    assert.equal(gate.available(), false);
    assert.equal(gate.status().phase, 'missing');
    assert.equal(calls(), 0, 'a bad file on disk never starts a download');
    assert.equal(fs.existsSync(path.join(target, 'b.txt')), false, 'the file that does not match is deleted');
    gate.request();
    await until(() => gate.available());
    assert.equal(calls(), 1, 'the memory request still downloads');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-DEC-024 AC-6 / OPS-MEM-001 AC-2: checkOnDisk with no folder fetches nothing, and a request made while it runs still downloads', async () => {
  const { manifest, fetchImpl, calls } = await fakeRelease({ 'a.mdl': 'alpha' });
  const dir = tempDir();
  try {
    const gate = createKiwiModelGate({ manifest, builtInDirs: [], dataDir: dir, fetchImpl, log: () => undefined });
    gate.checkOnDisk();
    await until(() => gate.status().phase !== 'checking');
    assert.equal(gate.available(), false);
    assert.equal(calls(), 0);
    placeModel(dir, manifest, { 'a.mdl': 'wrong' });
    gate.checkOnDisk();
    gate.request();
    await until(() => gate.available());
    assert.equal(calls(), 1, 'the request made during the check downloads once');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
