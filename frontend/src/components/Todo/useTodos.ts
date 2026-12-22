// The server's to-do list, read again on every `todos:changed` broadcast (debounced) and on
// reconnect. Writes go to the server; the broadcast brings the result back to every browser.
// @req FR-TODO-001 FR-TODO-005 FR-TODO-010
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWebSocketActions, useWebSocketState } from '../../contexts/WebSocketContext';
import { todoApi } from '../../services/api.ts';
import { todoStateUpdate, withTodoState, type TodoItem, type TodoState } from './todoModel.ts';

export const TODOS_CHANGED_EVENT = 'todos:changed';
const REFETCH_DEBOUNCE_MS = 100;

export interface UseTodosResult {
  items: TodoItem[];
  /** FR-TODO-003 AC-9: the list has arrived at least once. */
  loaded: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** Shows the state at once and sends it; rejects when the server refuses, with the server's state back on the row. */
  changeState: (id: number, state: TodoState) => Promise<void>;
}

/** A state the user picked, shown over the server's list until a list that knows it has arrived. */
interface PickedState {
  state: TodoState;
  /** Settles when its update has been answered or left out; never rejects. */
  sent: Promise<void>;
  /** The last list request made before the update was answered; null until then. Only a later one knows the state. */
  answeredAt: number | null;
}

export function useTodos(enabled: boolean): UseTodosResult {
  const { registerAppEventHandler } = useWebSocketActions();
  const { status } = useWebSocketState();
  const [items, setItems] = useState<TodoItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const requestRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  // @req FR-TODO-010 AC-4: a late list answer must not put a row back to an older state.
  const pickedRef = useRef(new Map<number, PickedState>());
  const [picked, setPicked] = useState<ReadonlyMap<number, TodoState>>(new Map());
  const showPicked = useCallback(() => {
    setPicked(new Map(Array.from(pickedRef.current, ([id, { state }]) => [id, state])));
  }, []);

  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const next = await todoApi.list();
      if (request !== requestRef.current) return;
      setItems(next);
      for (const [id, { answeredAt }] of pickedRef.current) if (answeredAt !== null && request > answeredAt) pickedRef.current.delete(id);
      showPicked();
      setLoaded(true);
      setError(null);
    } catch (reason) {
      if (request === requestRef.current) setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [showPicked]);

  const changeState = useCallback(async (id: number, state: TodoState) => {
    const isLatest = () => pickedRef.current.get(id) === pick;
    // One at a time for an entry, so they reach the server in order; one that a later press replaced is not sent.
    const update = (pickedRef.current.get(id)?.sent ?? Promise.resolve()).then(async () => {
      if (isLatest()) await todoApi.update(id, todoStateUpdate(state));
    });
    const pick: PickedState = { state, sent: update.catch(() => undefined), answeredAt: null };
    pickedRef.current.set(id, pick);
    showPicked();
    try {
      await update;
    } catch (reason) {
      if (isLatest()) {
        pickedRef.current.delete(id);
        showPicked();
      }
      throw reason;
    }
    if (!isLatest()) return;
    pick.answeredAt = requestRef.current;
    await refresh();
  }, [refresh, showPicked]);

  useEffect(() => {
    if (enabled && status === 'connected') void refresh();
  }, [enabled, status, refresh]);

  useEffect(() => {
    if (!enabled) return undefined;
    const unregister = registerAppEventHandler(TODOS_CHANGED_EVENT, () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void refresh();
      }, REFETCH_DEBOUNCE_MS);
    });
    return () => {
      unregister();
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [enabled, registerAppEventHandler, refresh]);

  const shownItems = useMemo(() => items.map((item) => {
    const state = picked.get(item.id);
    return state === undefined ? item : withTodoState(item, state);
  }), [items, picked]);

  return { items: shownItems, loaded, error, refresh, changeState };
}
