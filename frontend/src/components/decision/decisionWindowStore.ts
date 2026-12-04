// FR-DEC-003: which decision requests are open in a window, and a change counter per request that
// makes an open window reread its request. Immutable snapshots read through useSyncExternalStore.
import { useSyncExternalStore } from 'react';

let openIds: readonly string[] = [];
let changes: ReadonlyMap<string, number> = new Map();
/** Socket connects, each of which makes every open window reread its request. */
let connects = 0;
const listeners = new Set<() => void>();

function publish(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// @req FR-DEC-003 AC-1
/** Opens the request in a decision window; one window per request. */
export function openDecision(id: string): void {
  if (openIds.includes(id)) return;
  openIds = [...openIds, id];
  publish();
}

// @req FR-DEC-003 AC-1
export function closeDecision(id: string): void {
  if (!openIds.includes(id)) return;
  openIds = openIds.filter((open) => open !== id);
  publish();
}

export function openDecisionIds(): readonly string[] {
  return openIds;
}

// @req FR-DEC-003 AC-1
export function useOpenDecisions(): readonly string[] {
  return useSyncExternalStore(subscribe, openDecisionIds);
}

// @req FR-DEC-003 AC-12
/** The server says the request changed: a window showing it rereads it. */
export function noteDecisionChanged(id: string): void {
  const next = new Map(changes);
  next.set(id, (changes.get(id) ?? 0) + 1);
  changes = next;
  publish();
}

// @req FR-DEC-003 AC-10 AC-12
/** The socket connected (again): a broadcast may have been missed, so every open window rereads its request. */
export function rereadOpenDecisions(): void {
  connects += 1;
  publish();
}

// @req FR-DEC-003 AC-10 AC-12
/** How many changes of the request the server announced, plus the socket connects; a window rereads when it moves. */
export function useDecisionChangeCount(id: string): number {
  return useSyncExternalStore(subscribe, () => (changes.get(id) ?? 0) + connects);
}
