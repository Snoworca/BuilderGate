// The memory search state on this screen: read when the socket connects (and on every reconnect),
// then kept current by the memory:search-status broadcast (useServerFeed, as the role registry).
// One feed, in App; it writes a store so App itself is not drawn again on each event.
// @req FR-MEM-022 AC-1 AC-2
import { useEffect, useState } from 'react';
import { useWebSocketState } from '../../contexts/WebSocketContext';
import { useServerFeed } from '../../hooks/useServerFeed.ts';
import { memoryApi } from '../../services/api.ts';
import { MEMORY_SEARCH_STATUS_EVENT, readSearchStatus } from './memorySearchModel.ts';
import { createMemorySearchStore, type MemorySearchStore } from './memorySearchStore.ts';

export { useMemorySearchView } from './memorySearchStore.ts';

/** The screen clock the 3-second rule counts on; the server's clock never is. */
const clock = () => performance.now();

export function useMemorySearchFeed(): MemorySearchStore {
  const [store] = useState(createMemorySearchStore);
  const { status } = useWebSocketState();

  useServerFeed({
    read: () => memoryApi.searchStatus(),
    event: MEMORY_SEARCH_STATUS_EVENT,
    parse: readSearchStatus,
    onValue: (next) => store.set({ ...store.get(), received: { status: next, receivedAt: clock() } }),
  });

  const connected = status === 'connected';
  useEffect(() => {
    if (store.get().connected !== connected) store.set({ ...store.get(), connected });
  }, [store, connected]);

  return store;
}
