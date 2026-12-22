import { useEffect, useMemo, useRef } from 'react';
import type { WindowDialogKeyboardCapture } from './types';

/** The `keyboardCapture` of a modal WindowDialog that Escape closes; without it the window keeps Escape from everything. */
export function useEscape(onEscape: () => void): WindowDialogKeyboardCapture {
  const ref = useRef(onEscape);
  useEffect(() => { ref.current = onEscape; });
  return useMemo(() => ({
    active: true,
    onKeyDown: (event) => {
      if (event.key !== 'Escape' || event.isComposing) return false;
      ref.current();
      return true;
    },
  }), []);
}
