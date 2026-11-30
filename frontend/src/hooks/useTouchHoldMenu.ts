import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { createTouchHoldTracker, type TouchHoldTracker } from './touchHoldMenu.ts';

/**
 * FR-UIDS-028: opens a menu when a touch is held still (~500 ms), for elements whose menu
 * otherwise opens only on the browser's contextmenu, which iOS Safari never raises. The
 * release after a hold is cancelled, so it raises no click (no select). Touch events only:
 * a mouse keeps its right click (AC-6). Touches that start in a text field are ignored.
 * Movement is read from touch pointer events, not touchmove: once the browser takes the
 * finger for a scroll it sends pointercancel, and no touchmove listener sits on a strip that
 * must stay scrollable (FR-ARCH-011 AC-5).
 * @req FR-UIDS-028 AC-1 AC-2
 */
export function useTouchHoldMenu(
  callback: (point: { clientX: number; clientY: number }, target: EventTarget | null) => void,
): {
  onTouchStart: (e: React.TouchEvent) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerCancel: (e: React.PointerEvent) => void;
  /** Returns true when the touch was a hold, so a caller can skip its tap handling. */
  onTouchEnd: (e: React.TouchEvent) => boolean;
  onTouchCancel: () => void;
} {
  const callbackRef = useRef(callback);
  useLayoutEffect(() => { callbackRef.current = callback; });
  const targetRef = useRef<EventTarget | null>(null);
  const trackerRef = useRef<TouchHoldTracker | null>(null);
  const stopWatchingRef = useRef<(() => void) | null>(null);
  // Made on first touch, in a handler, so render never reads a ref.
  const tracker = useCallback((): TouchHoldTracker => {
    trackerRef.current ??= createTouchHoldTracker((point) => {
      navigator.vibrate?.(50);
      callbackRef.current({ clientX: point.x, clientY: point.y }, targetRef.current);
    });
    return trackerRef.current;
  }, []);

  const onTouchStart = useCallback((e: React.TouchEvent) => {
    const touch = e.touches[0];
    const target = e.target;
    if (touch === undefined || (target instanceof Element && target.closest('input, textarea, [contenteditable="true"]'))) {
      tracker().end();
      return;
    }
    targetRef.current = target;
    tracker().start({ x: touch.clientX, y: touch.clientY }, e.touches.length);
    // @req FR-UIDS-028 AC-2: pointermove does not always reach the item (drag-reorder takes the
    // touch pointer), so the finger is also read from a passive document touchmove for this press
    // only. Passive, so the tab strip still scrolls (FR-ARCH-011 AC-5).
    stopWatchingRef.current?.();
    const onMove = (event: TouchEvent) => {
      const moved = event.touches[0];
      if (moved) tracker().move({ x: moved.clientX, y: moved.clientY }, event.touches.length);
    };
    document.addEventListener('touchmove', onMove, { passive: true });
    stopWatchingRef.current = () => {
      document.removeEventListener('touchmove', onMove);
      stopWatchingRef.current = null;
    };
  }, [tracker]);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    tracker().move({ x: e.clientX, y: e.clientY });
  }, [tracker]);

  const onPointerCancel = useCallback((e: React.PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    stopWatchingRef.current?.();
    tracker().end();
  }, [tracker]);

  const onTouchEnd = useCallback((e: React.TouchEvent) => {
    stopWatchingRef.current?.();
    const held = tracker().end();
    if (held) e.preventDefault();
    return held;
  }, [tracker]);

  const onTouchCancel = useCallback(() => {
    stopWatchingRef.current?.();
    tracker().end();
  }, [tracker]);

  useEffect(() => () => {
    stopWatchingRef.current?.();
    trackerRef.current?.end();
  }, []);

  return { onTouchStart, onPointerMove, onPointerCancel, onTouchEnd, onTouchCancel };
}
