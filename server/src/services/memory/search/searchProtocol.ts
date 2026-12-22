// The messages between the main thread and the search worker (FR-MEM-019, PERF-MEM-002, FR-DEC-027 AC-5).
// The worker handles the messages of each corpus one at a time in the order they arrive, and the inits one after the other (FR-MEM-019 AC-10).
import type { SearchAnalyzerKind } from './searchAnalyzer.js';
import type { SearchHit } from './bm25Index.js';

export type SearchIndexState = 'idle' | 'starting' | 'loading' | 'indexing' | 'ready' | 'failed' | 'unavailable' | 'disabled';

// @req FR-DEC-027 AC-5
/** The closed set of corpora one worker serves, each with its own BM25 index and store. */
export const SEARCH_CORPORA = ['memory', 'decision'] as const;
export type SearchCorpus = (typeof SEARCH_CORPORA)[number];

export interface SearchProgress {
  done: number;
  total: number;
}

/** The Kiwi WASM and model bytes, transferred (not copied) to the worker. */
export interface KiwiBytes {
  wasm: ArrayBuffer;
  model: Record<string, ArrayBuffer>;
}

/** Kiwi is loaded once per worker, by the first init; a later init carries kiwi null and reuses that analyzer. */
export type ToSearchWorker =
  | { type: 'init'; corpus: SearchCorpus; dbPath: string; kiwi: KiwiBytes | null; kiwiUnavailableReason: string | null }
  | { type: 'changed'; corpus: SearchCorpus; id: number }
  | { type: 'removed'; corpus: SearchCorpus; id: number }
  | { type: 'search'; corpus: SearchCorpus; requestId: number; query: string; scopeKeys: string[]; limit: number }
  // @req FR-DEC-027 AC-1: where the analyzer finds the first term of the query in each text (the shown parts of a search).
  | { type: 'locate'; corpus: SearchCorpus; requestId: number; query: string; texts: string[] }
  | { type: 'detach'; corpus: SearchCorpus };

export type FromSearchWorker =
  | { type: 'state'; corpus: SearchCorpus; state: 'loading' | 'indexing' | 'ready'; analyzer: SearchAnalyzerKind; reason: string | null; progress: SearchProgress | null }
  | { type: 'searched'; corpus: SearchCorpus; requestId: number; total: number; hits: SearchHit[] }
  /** offsets[i]: SearchAnalyzer.firstTermAt of texts[i] for the terms of the query, or null. */
  | { type: 'located'; corpus: SearchCorpus; requestId: number; offsets: Array<number | null> }
  /** A search or a locate that failed. */
  | { type: 'searchFailed'; corpus: SearchCorpus; requestId: number; message: string }
  | { type: 'fatal'; corpus: SearchCorpus | null; message: string };
