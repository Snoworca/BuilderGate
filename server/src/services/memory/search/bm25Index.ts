// FR-MEM-018: Okapi BM25 over the stored terms, kept in memory on the search worker. Statistics are
// counted per scope (global is '', a workspace is its id), so a search over the requested scopes
// ignores every other workspace (FR-MEM-018 AC-1).

// @req FR-MEM-018 AC-1
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

export interface IndexedItem {
  id: number;
  /** '' for global, the workspace id for a workspace item. */
  scopeKey: string;
  updatedAt: string;
  /** In order, repeats kept. */
  terms: readonly string[];
}

export interface SearchHit {
  id: number;
  score: number;
}

export interface SearchResult {
  total: number;
  hits: SearchHit[];
}

interface Doc {
  scopeKey: string;
  length: number;
  updatedAt: string;
  uniqueTerms: string[];
}

export class Bm25Index {
  /** term -> scopeKey -> item id -> term frequency */
  private readonly postings = new Map<string, Map<string, Map<number, number>>>();
  private readonly docs = new Map<number, Doc>();
  private readonly scopes = new Map<string, { count: number; totalLength: number }>();

  get size(): number {
    return this.docs.size;
  }

  // @req FR-MEM-019 AC-3 AC-4
  put(item: IndexedItem): void {
    this.remove(item.id);
    const frequencies = new Map<string, number>();
    for (const term of item.terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    for (const [term, tf] of frequencies) {
      let byScope = this.postings.get(term);
      if (!byScope) this.postings.set(term, (byScope = new Map()));
      let items = byScope.get(item.scopeKey);
      if (!items) byScope.set(item.scopeKey, (items = new Map()));
      items.set(item.id, tf);
    }
    this.docs.set(item.id, { scopeKey: item.scopeKey, length: item.terms.length, updatedAt: item.updatedAt, uniqueTerms: [...frequencies.keys()] });
    const stats = this.scopes.get(item.scopeKey) ?? { count: 0, totalLength: 0 };
    stats.count += 1;
    stats.totalLength += item.terms.length;
    this.scopes.set(item.scopeKey, stats);
  }

  // @req FR-MEM-019 AC-5
  remove(id: number): void {
    const doc = this.docs.get(id);
    if (!doc) return;
    for (const term of doc.uniqueTerms) {
      const byScope = this.postings.get(term);
      const items = byScope?.get(doc.scopeKey);
      items?.delete(id);
      if (items && items.size === 0) byScope?.delete(doc.scopeKey);
      if (byScope && byScope.size === 0) this.postings.delete(term);
    }
    this.docs.delete(id);
    const stats = this.scopes.get(doc.scopeKey);
    if (stats) {
      stats.count -= 1;
      stats.totalLength -= doc.length;
      if (stats.count === 0) this.scopes.delete(doc.scopeKey);
    }
  }

  // @req FR-MEM-018 AC-1 AC-2
  search(terms: readonly string[], scopeKeys: readonly string[], limit: number): SearchResult {
    let count = 0;
    let totalLength = 0;
    for (const key of scopeKeys) {
      const stats = this.scopes.get(key);
      if (stats) {
        count += stats.count;
        totalLength += stats.totalLength;
      }
    }
    if (count === 0) return { total: 0, hits: [] };
    const averageLength = totalLength / count;
    const scores = new Map<number, number>();
    for (const term of new Set(terms)) {
      const byScope = this.postings.get(term);
      if (!byScope) continue;
      let df = 0;
      for (const key of scopeKeys) df += byScope.get(key)?.size ?? 0;
      if (df === 0) continue;
      const idf = Math.log(1 + (count - df + 0.5) / (df + 0.5));
      for (const key of scopeKeys) {
        const items = byScope.get(key);
        if (!items) continue;
        for (const [id, tf] of items) {
          const length = this.docs.get(id)?.length ?? 0;
          const part = idf * tf * (BM25_K1 + 1) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * length / averageLength));
          scores.set(id, (scores.get(id) ?? 0) + part);
        }
      }
    }
    const hits: SearchHit[] = [];
    for (const [id, score] of scores) if (score > 0) hits.push({ id, score });
    hits.sort((a, b) => b.score - a.score || this.newer(a.id, b.id));
    return { total: hits.length, hits: hits.slice(0, limit) };
  }

  /** Negative when a should come first: the more recent update, then the larger id. */
  private newer(a: number, b: number): number {
    const atA = this.docs.get(a)?.updatedAt ?? '';
    const atB = this.docs.get(b)?.updatedAt ?? '';
    if (atA !== atB) return atA > atB ? -1 : 1;
    return b - a;
  }
}
