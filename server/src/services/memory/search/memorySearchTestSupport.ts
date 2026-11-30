// Shared by the tests that run the real Kiwi worker (memorySearchKiwi.test.ts, memorySearchPerf.test.ts).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SearchStatus } from './MemorySearch.js';
import kiwiModel from './kiwiModel.json' with { type: 'json' };
import { kiwiFilesPresent, type MemorySearchAssets } from './searchAssets.js';

const here = typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, '../../../..');

/**
 * The worker bundled from this source into a folder of the test's own, the WASM from kiwi-nlp and
 * the model from the download cache. server/dist is never written (#300 review L-9).
 */
export function prepareRealAssets(): MemorySearchAssets {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-search-worker-'));
  const workerFile = path.join(dir, 'search-worker.cjs');
  execFileSync(process.execPath, ['tools/memory-search-assets.mjs', '--bundle-worker', workerFile], { cwd: serverRoot, stdio: 'pipe' });
  process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  const assets: MemorySearchAssets = {
    workerFile,
    wasmFile: path.join(serverRoot, 'node_modules', 'kiwi-nlp', 'dist', 'kiwi-wasm.wasm'),
    modelDir: path.join(serverRoot, 'vendor', 'kiwi-model', `v${kiwiModel.version}`),
  };
  if (!kiwiFilesPresent(assets)) {
    throw new Error(`The Kiwi model is missing from ${assets.modelDir}. Run "npm --prefix server run memory-search:prepare" (it downloads and checks the model).`);
  }
  return assets;
}

export async function waitForState(status: () => SearchStatus, state: string, ms = 60_000): Promise<SearchStatus> {
  const until = Date.now() + ms;
  for (;;) {
    const current = status();
    if (current.state === state) return current;
    if (current.state === 'failed') throw new Error(`the search worker failed: ${current.reason}`);
    if (Date.now() > until) throw new Error(`still ${current.state} after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
