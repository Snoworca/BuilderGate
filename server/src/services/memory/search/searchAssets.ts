// CON-MEM-004: where the build put the memory search worker, the Kiwi WASM and the model files, and
// reading them for the worker. The build (server/tools/memory-search-assets.mjs) writes them to
// server/dist/memory-search; the packaged executable embeds that folder.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import kiwiModel from './kiwiModel.json' with { type: 'json' };
import type { KiwiBytes } from './searchProtocol.js';
import type { KiwiBytesResult } from './MemorySearch.js';

export const SEARCH_WORKER_FILE = 'search-worker.cjs';
export const KIWI_WASM_FILE = 'kiwi-wasm.wasm';
export const KIWI_MODEL_DIR = 'model';
// @req CON-MEM-004 AC-2
export const KIWI_MODEL_FILES: readonly string[] = kiwiModel.files.map((entry) => entry.name);

export interface MemorySearchAssets {
  workerFile: string;
  wasmFile: string;
  modelDir: string;
}

export function assetsIn(root: string): MemorySearchAssets {
  return { workerFile: join(root, SEARCH_WORKER_FILE), wasmFile: join(root, KIWI_WASM_FILE), modelDir: join(root, KIWI_MODEL_DIR) };
}

/**
 * Candidate asset folders for a module directory: compiled `dist/services/memory/search`, source
 * `src/services/memory/search` (tsx) and the packaged exe's bundled `dist-pkg`.
 */
export function memorySearchAssetCandidates(here: string): string[] {
  return [
    resolve(here, '../../../memory-search'),
    resolve(here, '../../../../dist/memory-search'),
    resolve(here, '../dist/memory-search'),
  ];
}

/** The folder the build wrote, or the first candidate when there is none (its files are then reported missing). */
export function resolveMemorySearchAssets(): MemorySearchAssets {
  // A packaged single executable is CJS, where import.meta.url is undefined (OPS-BGSTAB-017 AC-4).
  const here = typeof __dirname === 'string'
    ? __dirname
    : dirname(fileURLToPath(import.meta.url));
  const candidates = memorySearchAssetCandidates(here);
  return assetsIn(candidates.find((candidate) => existsSync(join(candidate, SEARCH_WORKER_FILE))) ?? candidates[0]);
}

const kiwiPaths = (assets: MemorySearchAssets) => [assets.wasmFile, ...KIWI_MODEL_FILES.map((name) => join(assets.modelDir, name))];

/** Whether the Kiwi files are all there (checked once at boot, FR-MEM-019 AC-9). */
export function kiwiFilesPresent(assets: MemorySearchAssets): boolean {
  return kiwiPaths(assets).every((file) => existsSync(file));
}

/** A Buffer's own ArrayBuffer when the Buffer covers all of it (no copy), else a copy of its bytes. */
export function transferableOf(buffer: Buffer): ArrayBuffer {
  const whole = buffer.byteOffset === 0 && buffer.buffer.byteLength === buffer.byteLength && buffer.buffer instanceof ArrayBuffer;
  return whole ? buffer.buffer as ArrayBuffer : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

// @req FR-MEM-020 AC-1: a missing file is reported by name and the worker uses the basic analyzer.
// @req PERF-MEM-002 (implementation note): read with fs.promises, handed over without a copy.
export async function readKiwiBytes(assets: MemorySearchAssets): Promise<KiwiBytesResult> {
  const missing = kiwiPaths(assets).filter((file) => !existsSync(file));
  if (missing.length > 0) return { ok: false, reason: `Kiwi files are missing: ${missing.map((file) => file.split(/[\\/]/).pop()).join(', ')}` };
  try {
    const wasm = transferableOf(await readFile(assets.wasmFile));
    const model: KiwiBytes['model'] = {};
    for (const name of KIWI_MODEL_FILES) model[name] = transferableOf(await readFile(join(assets.modelDir, name)));
    return { ok: true, bytes: { wasm, model } };
  } catch (error) {
    return { ok: false, reason: `Kiwi files could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}
