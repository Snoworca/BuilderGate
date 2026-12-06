import { useLayoutEffect, useState } from 'react';
import type { DialogRect } from '../components/dialog/types';
import { EDITOR_WINDOW_BOUNDS_SELECTOR } from '../components/editor/editorWindowBounds.ts';
import { toStageRect } from '../components/editor/editorWindowRect.ts';

// @req FR-DEC-003 AC-18: the one stage measurement the windows that maximize over the terminal stage share.
/**
 * The terminal stage in dialog coordinates while `active`, or null when it is
 * not measured (inactive, or no stage element on screen). Re-measured as the
 * stage resizes, since the sidebar and the window size both move it.
 * @req FR-FEX-004
 */
export function useStageRect(active: boolean, selector: string = EDITOR_WINDOW_BOUNDS_SELECTOR): DialogRect | null {
  const [rect, setRect] = useState<DialogRect | null>(null);
  useLayoutEffect(() => {
    if (!active) return undefined;
    const stage = document.querySelector<HTMLElement>(selector);
    if (stage === null) return undefined;
    const measure = () => {
      const next = toStageRect(stage.getBoundingClientRect());
      setRect((current) => (current !== null
        && current.x === next.x && current.y === next.y
        && current.width === next.width && current.height === next.height ? current : next));
    };
    measure();
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(stage);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [active, selector]);
  // Derived rather than cleared from the effect: an inactive window has no
  // stage rect, and the last measurement is replaced before paint when it is
  // active again.
  return active ? rect : null;
}
