// What the memory search worker does, without the worker: Kiwi, the database and the message port are
// passed in, so the logic runs in a test thread as it does on the worker (FR-MEM-019, FR-MEM-020).
import { Bm25Index } from './bm25Index.js';
import { basicAnalyzer, createKiwiAnalyzer, toQueryTerms, type KoreanTokenizer, type SearchAnalyzer } from './searchAnalyzer.js';
import type { FromSearchWorker, KiwiBytes, SearchProgress, ToSearchWorker } from './searchProtocol.js';
import type { ItemToAnalyze, SearchStore } from './searchStore.js';

export interface SearchWorkerCoreDeps {
  openStore: (dbPath: string) => SearchStore;
  loadKiwi: (bytes: KiwiBytes) => Promise<KoreanTokenizer>;
  post: (message: FromSearchWorker) => void;
  /** Lets other work run between re-analysis batches. */
  yieldNow?: () => Promise<void>;
}

// @req PERF-MEM-002 AC-6
export const REANALYSIS_BATCH = 50;
const REFRESH_ATTEMPTS = 3;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createSearchWorkerCore(deps: SearchWorkerCoreDeps): { receive(message: ToSearchWorker): Promise<void> } {
  const yieldNow = deps.yieldNow ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const index = new Bm25Index();
  let store: SearchStore | undefined;
  let analyzer: SearchAnalyzer = basicAnalyzer;
  let reason: string | null = null;
  let queue: Promise<void> = Promise.resolve();

  const state = (name: 'loading' | 'indexing' | 'ready', progress: SearchProgress | null = null) =>
    deps.post({ type: 'state', state: name, analyzer: analyzer.kind, reason, progress });

  const put = (item: ItemToAnalyze, terms: string[]) =>
    index.put({ id: item.id, scopeKey: item.scopeKey, updatedAt: item.updatedAt, terms });

  // @req FR-MEM-019 AC-6: a result made from content that has changed since is never written.
  function refresh(db: SearchStore, id: number): void {
    for (let attempt = 0; attempt < REFRESH_ATTEMPTS; attempt += 1) {
      const item = db.item(id);
      if (!item) {
        index.remove(id);
        return;
      }
      const terms = analyzer.analyze(item.content);
      if (db.writeTerms([{ id, contentHash: item.contentHash, terms, analyzerId: analyzer.id }]).length > 0) {
        put(item, terms);
        return;
      }
    }
  }

  // @req FR-MEM-019 AC-7
  // @req FR-MEM-020 AC-1 AC-3
  async function init(message: Extract<ToSearchWorker, { type: 'init' }>): Promise<void> {
    reason = message.kiwiUnavailableReason;
    analyzer = basicAnalyzer;
    if (message.kiwi) {
      try {
        analyzer = createKiwiAnalyzer(await deps.loadKiwi(message.kiwi));
        reason = null;
      } catch (error) {
        reason = `Kiwi could not be loaded: ${errorText(error)}`;
      }
    }
    const db = deps.openStore(message.dbPath);
    store = db;
    state('loading');
    for (const item of db.storedTerms(analyzer.id)) index.put(item);
    let total = db.countStale(analyzer.id);
    if (total > 0) {
      let done = 0;
      let after = 0;
      state('indexing', { done, total });
      for (;;) {
        const batch = db.staleAfter(analyzer.id, after, REANALYSIS_BATCH);
        if (batch.length === 0) break;
        after = batch[batch.length - 1].id;
        const analyzed = batch.map((item) => ({ item, terms: analyzer.analyze(item.content) }));
        const written = new Set(db.writeTerms(analyzed.map(({ item, terms }) => ({ id: item.id, contentHash: item.contentHash, terms, analyzerId: analyzer.id }))));
        for (const { item, terms } of analyzed) {
          if (written.has(item.id)) put(item, terms);
          else refresh(db, item.id);
        }
        done += batch.length;
        total = Math.max(total, done);
        state('indexing', { done, total });
        await yieldNow();
      }
    }
    state('ready');
  }

  // @req FR-MEM-018 AC-9
  function search(message: Extract<ToSearchWorker, { type: 'search' }>): void {
    const result = index.search(toQueryTerms(analyzer.analyze(message.query)), message.scopeKeys, message.limit);
    deps.post({ type: 'searched', requestId: message.requestId, total: result.total, hits: result.hits });
  }

  // @req FR-MEM-019 AC-10: one message at a time, in arrival order.
  async function handle(message: ToSearchWorker): Promise<void> {
    switch (message.type) {
      case 'init':
        try {
          await init(message);
        } catch (error) {
          deps.post({ type: 'fatal', message: errorText(error) });
        }
        return;
      case 'changed':
        try {
          if (store) refresh(store, message.id);
        } catch {
          // #300 review M-2: its search_terms stay NULL, so the next worker start analyzes it again;
          // until then it is left out rather than found by its old words.
          index.remove(message.id);
        }
        return;
      case 'removed':
        index.remove(message.id);
        return;
      case 'search':
        try {
          search(message);
        } catch (error) {
          deps.post({ type: 'searchFailed', requestId: message.requestId, message: errorText(error) });
        }
    }
  }

  return {
    receive(message) {
      // #300 review M-2: one failed message never stops the ones after it.
      queue = queue.then(() => handle(message)).catch(() => undefined);
      return queue;
    },
  };
}
