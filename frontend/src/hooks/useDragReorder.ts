import { useState, useRef, useEffect, useCallback } from 'react';

export type DragReorderAxis = 'x' | 'y';

export interface DragReorderRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ComputeDragReorderTargetInput {
  axis: DragReorderAxis;
  pointer: number;
  itemRects: DragReorderRect[];
}

/** FR-ARCH-019 AC-1: what lies under the pointer outside the list being reordered. */
export interface ExternalDropPoint {
  /** A place outside the list the item can be dropped on, or null. */
  targetId: string | null;
  /** Whether the pointer is still over the list, where releasing reorders. */
  overList: boolean;
}

export interface ExternalDropOptions {
  resolve: (clientX: number, clientY: number) => ExternalDropPoint;
  onStart?: (fromIndex: number) => void;
  onHover?: (targetId: string | null) => void;
  onDrop: (fromIndex: number, targetId: string) => void;
  onEnd?: () => void;
}

interface UseDragReorderOptions {
  onReorder: (fromIndex: number, toIndex: number) => void;
  isLocked: (index: number) => boolean;
  longPressMs?: number;
  axis?: DragReorderAxis;
  /** FR-ARCH-019 AC-1: lets the item be dropped outside the list (a tab onto a workspace). */
  externalDrop?: ExternalDropOptions;
}

export type DragRelease =
  | { kind: 'external'; targetId: string }
  | { kind: 'reorder'; to: number }
  | { kind: 'none' };

/**
 * FR-ARCH-019 AC-1: what releasing a drag does. An external target wins; otherwise the list
 * reorders when the item lands somewhere other than its own place, and nothing happens when the
 * pointer is neither over the list nor over a target.
 */
export function resolveDragRelease({ fromIndex, dropTargetIndex, externalTargetId }: {
  fromIndex: number;
  dropTargetIndex: number | null;
  externalTargetId: string | null;
}): DragRelease {
  if (externalTargetId !== null) return { kind: 'external', targetId: externalTargetId };
  if (dropTargetIndex === null) return { kind: 'none' };
  // Dropping after the dragged item: account for its removal.
  const to = dropTargetIndex > fromIndex ? dropTargetIndex - 1 : dropTargetIndex;
  return to === fromIndex ? { kind: 'none' } : { kind: 'reorder', to };
}

export interface UseDragReorderReturn {
  dragIndex: number | null;
  dropTargetIndex: number | null;
  ghostStyle: React.CSSProperties | null;
  getTabHandlers: (index: number) => {
    onPointerDown: (e: React.PointerEvent) => void;
  };
  tabRefs: React.MutableRefObject<(HTMLElement | null)[]>;
  /** FR-UIDS-029 AC-2: drops a pending or active drag without reordering or moving anything. */
  cancel: () => void;
}

export function computeDragReorderTarget({
  axis,
  pointer,
  itemRects,
}: ComputeDragReorderTargetInput): number {
  for (let i = 0; i < itemRects.length; i += 1) {
    const rect = itemRects[i];
    const mid = axis === 'x'
      ? rect.left + rect.width / 2
      : rect.top + rect.height / 2;
    if (pointer < mid) {
      return i;
    }
  }
  return itemRects.length;
}

export function useDragReorder({
  onReorder,
  isLocked,
  longPressMs = 300,
  axis = 'x',
  externalDrop,
}: UseDragReorderOptions): UseDragReorderReturn {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropTargetIndex, setDropTargetIndex] = useState<number | null>(null);
  const [ghostStyle, setGhostStyle] = useState<React.CSSProperties | null>(null);

  const tabRefs = useRef<(HTMLElement | null)[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPos = useRef({ x: 0, y: 0 });
  const isDragging = useRef(false);
  const dragIndexRef = useRef<number | null>(null);
  const onReorderRef = useRef(onReorder);
  const externalDropRef = useRef(externalDrop);
  externalDropRef.current = externalDrop;
  const dropTargetIndexRef = useRef<number | null>(null);
  const externalTargetRef = useRef<string | null>(null);
  // Store the original rect of the dragged tab for ghost offset
  const dragOriginRect = useRef<DOMRect | null>(null);
  // Offset from pointer to tab left edge
  const pointerOffset = useRef({ x: 0, y: 0 });
  // The window listeners of the press in progress, removed by the same closures that added them.
  const detachRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    onReorderRef.current = onReorder;
  }, [onReorder]);

  // Compute drop target from pointer position on the configured axis.
  function computeDropTarget(pointer: number): number | null {
    const fromIdx = dragIndexRef.current;
    if (fromIdx === null) return null;

    const itemRects = tabRefs.current
      .map((el) => el?.getBoundingClientRect() ?? null)
      .filter((rect): rect is DOMRect => rect !== null);
    return computeDragReorderTarget({ axis, pointer, itemRects });
  }

  function onPointerMove(e: PointerEvent) {
    if (!isDragging.current) {
      // Before long press triggers, check if moved too far → cancel
      const dx = e.clientX - startPos.current.x;
      const dy = e.clientY - startPos.current.y;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
      }
      return;
    }

    // Update ghost position. With an external drop the ghost follows the pointer on both axes,
    // so it can be carried out of the list.
    const external = externalDropRef.current;
    const originRect = dragOriginRect.current;
    if (originRect) {
      setGhostStyle({
        position: 'fixed',
        left: axis === 'x' || external ? e.clientX - pointerOffset.current.x : originRect.left,
        top: axis === 'y' || external ? e.clientY - pointerOffset.current.y : originRect.top,
        width: originRect.width,
        height: originRect.height,
        pointerEvents: 'none',
        zIndex: 9999,
        opacity: 0.85,
      });
    }

    // Compute drop target
    let target = computeDropTarget(axis === 'x' ? e.clientX : e.clientY);
    if (external) {
      const point = external.resolve(e.clientX, e.clientY);
      externalTargetRef.current = point.targetId;
      external.onHover?.(point.targetId);
      if (point.targetId !== null || !point.overList) target = null;
    }
    dropTargetIndexRef.current = target;
    setDropTargetIndex(target);
  }

  function onPointerUp() {
    finishDrag(true);
  }

  function finishDrag(commit: boolean) {
    detachRef.current?.();
    detachRef.current = null;
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);

    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (isDragging.current && dragIndexRef.current !== null && !commit) {
      externalDropRef.current?.onEnd?.();
    } else if (isDragging.current && dragIndexRef.current !== null) {
      const from = dragIndexRef.current;
      const release = resolveDragRelease({
        fromIndex: from,
        dropTargetIndex: dropTargetIndexRef.current,
        externalTargetId: externalTargetRef.current,
      });
      if (release.kind === 'reorder') onReorderRef.current(from, release.to);
      if (release.kind === 'external') externalDropRef.current?.onDrop(from, release.targetId);
      externalDropRef.current?.onEnd?.();
    }

    setDropTargetIndex(null);
    dropTargetIndexRef.current = null;
    externalTargetRef.current = null;

    isDragging.current = false;
    dragIndexRef.current = null;
    dragOriginRect.current = null;
    setDragIndex(null);
    setGhostStyle(null);
  }

  const getTabHandlers = useCallback((index: number) => ({
    onPointerDown: (e: React.PointerEvent) => {
      if (isLocked(index)) return;
      if (e.button !== 0) return;

      // Prevent default to avoid text selection and browser drag on mobile
      e.preventDefault();

      startPos.current = { x: e.clientX, y: e.clientY };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
      detachRef.current = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
      };

      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        isDragging.current = true;
        dragIndexRef.current = index;

        // Capture the original rect for ghost
        const el = tabRefs.current[index];
        if (el) {
          const rect = el.getBoundingClientRect();
          dragOriginRect.current = rect;
          pointerOffset.current = {
            x: startPos.current.x - rect.left,
            y: startPos.current.y - rect.top,
          };
          // Set initial ghost at current position
          setGhostStyle({
            position: 'fixed',
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
            pointerEvents: 'none',
            zIndex: 9999,
            opacity: 0.85,
          });
        }

        setDragIndex(index);
        setDropTargetIndex(index);
        dropTargetIndexRef.current = index;
        externalTargetRef.current = null;
        externalDropRef.current?.onStart?.(index);
      }, longPressMs);
    },
  }), [axis, isLocked, longPressMs]);

  // @req FR-UIDS-029 AC-2: once an item is picked up the finger drags it. Without this the browser
  // takes the move for a scroll of the list and cancels the pointer. The listener must be there
  // before the touch starts to be allowed to stop the scroll, and it stops none before the pick-up.
  const guardedItems = useRef(new WeakSet<HTMLElement>());
  useEffect(() => {
    for (const el of tabRefs.current) {
      if (!el || guardedItems.current.has(el)) continue;
      guardedItems.current.add(el);
      el.addEventListener('touchmove', (event) => { if (isDragging.current && event.cancelable) event.preventDefault(); }, { passive: false });
    }
  });

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, []);

  // @req FR-UIDS-029 AC-2: a touch held still opens the item's menu instead of dragging it.
  // finishDrag reads only refs and state setters, and removes the press's listeners through
  // detachRef, so the first render's copy serves every later render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const cancel = useCallback(() => finishDrag(false), []);

  return { dragIndex, dropTargetIndex, ghostStyle, getTabHandlers, tabRefs, cancel };
}
