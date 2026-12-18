// What the search worker does, without the worker: Kiwi, the databases and the message port are passed in, so the
// logic runs in a test thread as it does on the worker (FR-MEM-019, FR-MEM-020). One worker serves the memory and the
// decision corpus with one analyzer, each corpus with its own BM25 index and store (FR-DEC-024 AC-4 AC-5).
import { Bm25Index } from './bm25Index.js';
import { basicAnalyzer, createKiwiAnalyzer, toQueryTerms, type KoreanTokenizer, type SearchAnalyzer } from './searchAnalyzer.js';
import type { FromSearchWorker, KiwiBytes, SearchCorpus, SearchProgress, ToSearchWorker } from './searchProtocol.js';
import type { ItemToAnalyze, SearchStore } from './searchStore.js';

export interface SearchWorkerCoreDeps {
  openStore: (dbPath: string, corpus: SearchCorpus) => SearchStore;
  loadKiwi: (bytes: KiwiBytes) => Promise<KoreanTokenizer>;
  post: (message: FromSearchWorker) => void;
  /** Lets other work run between re-analysis batches. */
  yieldNow?: () => Promise<void>;
}

// @req PERF-MEM-002 AC-6
export const REANALYSIS_BATCH = 50;
const REFRESH_ATTEMPTS = 3;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface CorpusIndex {
  index: Bm25Index;
  store: SearchStore;
}

// @req FR-DEC-024 AC-5
export function createSearchWorkerCore(deps: SearchWorkerCoreDeps): { receive(message: ToSearchWorker): Promise<void> } {
  const yieldNow = deps.yieldNow ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const corpora = new Map<SearchCorpus, CorpusIndex>();
  let analyzer: SearchAnalyzer = basicAnalyzer;
  let analyzerSettled = false;
  let reason: string | null = null;
  /** The last message of each lane: one lane per corpus, and one more that every init joins. */
  const lanes = new Map<SearchCorpus | 'init', Promise<void>>();

  const state = (corpus: SearchCorpus, name: 'loading' | 'indexing' | 'ready', progress: SearchProgress | null = null) =>
    deps.post({ type: 'state', corpus, state: name, analyzer: analyzer.kind, reason, progress });

  const put = (index: Bm25Index, item: ItemToAnalyze, terms: string[]) =>
    index.put({ id: item.id, scopeKey: item.scopeKey, updatedAt: item.updatedAt, terms });

  // @req FR-MEM-019 AC-6: a result made from content that has changed since is never written.
  function refresh({ index, store: db }: CorpusIndex, id: number): void {
    for (let attempt = 0; attempt < REFRESH_ATTEMPTS; attempt += 1) {
      const item = db.item(id);
      if (!item) {
        index.remove(id);
        return;
      }
      const terms = analyzer.analyze(item.content);
      if (db.writeTerms([{ id, contentHash: item.contentHash, terms, analyzerId: analyzer.id }]).length > 0) {
        put(index, item, terms);
        return;
      }
    }
  }

  // @req FR-MEM-019 AC-7
  // @req FR-MEM-020 AC-1 AC-3
  // @req FR-DEC-024 AC-4 AC-5: Kiwi is loaded by the first init only; every corpus uses that one analyzer.
  async function settleAnalyzer(message: Extract<ToSearchWorker, { type: 'init' }>): Promise<void> {
    if (analyzerSettled) return;
    analyzerSettled = true;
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
  }

  function detach(corpus: SearchCorpus): void {
    const attached = corpora.get(corpus);
    corpora.delete(corpus);
    attached?.store.close();
  }

  async function init(message: Extract<ToSearchWorker, { type: 'init' }>): Promise<void> {
    const { corpus } = message;
    await settleAnalyzer(message);
    detach(corpus);
    const db = deps.openStore(message.dbPath, corpus);
    const attached: CorpusIndex = { index: new Bm25Index(), store: db };
    corpora.set(corpus, attached);
    const { index } = attached;
    state(corpus, 'loading');
    for (const item of db.storedTerms(analyzer.id)) index.put(item);
    let total = db.countStale(analyzer.id);
    if (total > 0) {
      let done = 0;
      let after = 0;
      state(corpus, 'indexing', { done, total });
      for (;;) {
        const batch = db.staleAfter(analyzer.id, after, REANALYSIS_BATCH);
        if (batch.length === 0) break;
        after = batch[batch.length - 1].id;
        const analyzed = batch.map((item) => ({ item, terms: analyzer.analyze(item.content) }));
        const written = new Set(db.writeTerms(analyzed.map(({ item, terms }) => ({ id: item.id, contentHash: item.contentHash, terms, analyzerId: analyzer.id }))));
        for (const { item, terms } of analyzed) {
          if (written.has(item.id)) put(index, item, terms);
          else refresh(attached, item.id);
        }
        done += batch.length;
        total = Math.max(total, done);
        state(corpus, 'indexing', { done, total });
        await yieldNow();
      }
    }
    state(corpus, 'ready');
  }

  // @req FR-MEM-018 AC-9
  function search(message: Extract<ToSearchWorker, { type: 'search' }>): void {
    const attached = corpora.get(message.corpus);
    if (!attached) throw new Error(`the ${message.corpus} corpus is not loaded`);
    const result = attached.index.search(toQueryTerms(analyzer.analyze(message.query)), message.scopeKeys, message.limit);
    deps.post({ type: 'searched', corpus: message.corpus, requestId: message.requestId, total: result.total, hits: result.hits });
  }

  // @req FR-DEC-024 AC-1: the same analyzer and query terms as search, so the offset is where the index matched.
  function locate(message: Extract<ToSearchWorker, { type: 'locate' }>): void {
    if (!corpora.has(message.corpus)) throw new Error(`the ${message.corpus} corpus is not loaded`);
    const terms = new Set(toQueryTerms(analyzer.analyze(message.query)));
    const offsets = message.texts.map((text) => analyzer.firstTermAt(text, terms));
    deps.post({ type: 'located', corpus: message.corpus, requestId: message.requestId, offsets });
  }

  async function handle(message: ToSearchWorker): Promise<void> {
    switch (message.type) {
      case 'init':
        try {
          await init(message);
        } catch (error) {
          deps.post({ type: 'fatal', corpus: message.corpus, message: errorText(error) });
        }
        return;
      case 'changed': {
        const attached = corpora.get(message.corpus);
        try {
          if (attached) refresh(attached, message.id);
        } catch {
          // #300 review M-2: its search_terms stay NULL, so the next worker start analyzes it again;
          // until then it is left out rather than found by its old words.
          attached?.index.remove(message.id);
        }
        return;
      }
      case 'removed':
        corpora.get(message.corpus)?.index.remove(message.id);
        return;
      case 'search':
      case 'locate':
        try {
          if (message.type === 'search') search(message);
          else locate(message);
        } catch (error) {
          deps.post({ type: 'searchFailed', corpus: message.corpus, requestId: message.requestId, message: errorText(error) });
        }
        return;
      case 'detach':
        detach(message.corpus);
    }
  }

  // @req FR-MEM-019 AC-10: the messages of a corpus run one at a time in arrival order; a ready corpus is answered
  // while the other corpus indexes (FR-MEM-020 AC-5, FR-DEC-024 AC-5), and the inits run one after the other, so Kiwi
  // is settled by the first and the host's start-up limit sees them in order (FR-MEM-020 AC-8).
  return {
    receive(message) {
      const joined: Array<SearchCorpus | 'init'> = message.type === 'init' ? [message.corpus, 'init'] : [message.corpus];
      // #300 review M-2: one failed message never stops the ones after it.
      const done = Promise.all(joined.map((lane) => lanes.get(lane))).then(() => handle(message)).catch(() => undefined);
      for (const lane of joined) lanes.set(lane, done);
      return done;
    },
  };
}
