/**
 * The app's shared git summary store, wired to the real API.
 * @req FR-GIT-011
 * @req FR-GIT-020 AC-4
 */
import { gitApi } from '../../services/api.ts';
import { createGitSummaryStore, parseGitSummaryKey, type GitSummaryStore } from './gitSummaryStore.ts';

let store: GitSummaryStore | null = null;

export function gitSummaryStore(): GitSummaryStore {
  if (!store) {
    store = createGitSummaryStore({
      fetchSummary: (key, signal) => {
        const { sessionId, repo } = parseGitSummaryKey(key);
        return gitApi.summary(sessionId, signal, repo || undefined);
      },
    });
  }
  return store;
}
