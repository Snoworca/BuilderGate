// FR-DEC-021 AC-1: the place in the app's row, beside the terminal area, the docked decision window is drawn into.
// Apart from DecisionWindow.tsx so the app keeps the window itself lazily loaded (PERF-BGSTAB-034 AC-1).
import { useSyncExternalStore } from 'react';

let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

// @req FR-DEC-021 AC-1
export function setDecisionDockSlot(element: HTMLElement | null): void {
  if (slot === element) return;
  slot = element;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const read = () => slot;

// @req FR-DEC-021 AC-1
export function useDecisionDockSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribe, read, read);
}
