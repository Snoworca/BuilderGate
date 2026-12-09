// OPS-MEM-001 AC-2: the built assets wire the Kiwi model fetched on first need into the data folder of
// memory.db, and the worker is then given those files. The download source is a local stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import tarStream from 'tar-stream';
import { builtSearchAssets } from './memoryFeature.js';
import kiwiModel from './search/kiwiModel.json' with { type: 'json' };
import type { KiwiModelManifest } from './search/kiwiModelStore.js';

const sha = (data: string) => crypto.createHash('sha256').update(data).digest('hex');

test('OPS-MEM-001 AC-2: with no model beside the server it is fetched into <data>/kiwi-model and handed to the worker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-kiwi-feature-'));
  try {
    const contents = Object.fromEntries(kiwiModel.files.map((entry) => [entry.name, `fake ${entry.name}`]));
    const pack = tarStream.pack();
    for (const [name, text] of Object.entries(contents)) pack.entry({ name: `${kiwiModel.archiveDir}/${name}` }, text);
    pack.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of pack.pipe(zlib.createGzip())) chunks.push(chunk as Buffer);
    const archive = Buffer.concat(chunks);
    const manifest: KiwiModelManifest = {
      ...kiwiModel, archiveSha256: undefined, archiveBytes: archive.length,
      files: Object.entries(contents).map(([name, text]) => ({ name, bytes: Buffer.byteLength(text), sha256: sha(text) })),
    };
    let fetched = 0;
    const fetchImpl = (async () => { fetched += 1; return new Response(archive); }) as unknown as typeof fetch;
    const wasmFile = path.join(dir, 'kiwi-wasm.wasm');
    fs.writeFileSync(wasmFile, 'wasm');
    const deps = builtSearchAssets(path.join(dir, 'data', 'memory.db'), {
      assets: { workerFile: path.join(dir, 'search-worker.cjs'), wasmFile, modelDir: path.join(dir, 'model-not-built') },
      manifest,
      fetchImpl,
    });
    assert.ok(deps.kiwiModel);
    assert.equal(deps.kiwiAvailable(), false);
    assert.equal(fetched, 0, 'nothing is fetched at start-up');
    deps.kiwiModel.request();
    const until = Date.now() + 5_000;
    while (!deps.kiwiModel.available()) {
      if (Date.now() > until) throw new Error(`still ${deps.kiwiModel.status().phase}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(deps.kiwiAvailable(), true);
    const loaded = await deps.loadKiwiBytes();
    assert.equal(loaded.ok, true);
    if (loaded.ok) assert.equal(Buffer.from(loaded.bytes.model['cong.mdl']).toString(), 'fake cong.mdl');
    assert.ok(fs.existsSync(path.join(dir, 'data', 'kiwi-model', `v${kiwiModel.version}`, 'cong.mdl')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPS-MEM-001 AC-2: an in-memory database has no data folder and fetches nothing', () => {
  const deps = builtSearchAssets(':memory:');
  assert.equal(deps.kiwiModel, undefined);
});
