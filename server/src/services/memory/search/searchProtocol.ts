// The messages between the main thread and the memory search worker (FR-MEM-019, PERF-MEM-002).
// The worker handles them one at a time in the order they arrive (FR-MEM-019 AC-10).
import type { SearchAnalyzerKind } from './searchAnalyzer.js';
import type { SearchHit } from './bm25Index.js';

export type SearchIndexState = 'idle' | 'starting' | 'loading' | 'indexing' | 'ready' | 'failed' | 'unavailable' | 'disabled';

export interface SearchProgress {
  done: number;
  total: number;
}

/** The Kiwi WASM and model bytes, transferred (not copied) to the worker. */
export interface KiwiBytes {
  wasm: ArrayBuffer;
  model: Record<string, ArrayBuffer>;
}

export type ToSearchWorker =
  | { type: 'init'; dbPath: string; kiwi: KiwiBytes | null; kiwiUnavailableReason: string | null }
  | { type: 'changed'; id: number }
  | { type: 'removed'; id: number }
  | { type: 'search'; requestId: number; query: string; scopeKeys: string[]; limit: number };

export type FromSearchWorker =
  | { type: 'state'; state: 'loading' | 'indexing' | 'ready'; analyzer: SearchAnalyzerKind; reason: string | null; progress: SearchProgress | null }
  | { type: 'searched'; requestId: number; total: number; hits: SearchHit[] }
  | { type: 'searchFailed'; requestId: number; message: string }
  | { type: 'fatal'; message: string };
