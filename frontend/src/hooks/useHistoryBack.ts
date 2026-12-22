import { useEffect, useRef, useState } from 'react';
import { createHistoryBackClose, windowHistoryEnv } from '../components/Todo/todoPanelBack.ts';

/** One for every full screen page: a page opened as another closes takes over its history entry. */
const historyBack = createHistoryBackClose(windowHistoryEnv);

/** The browser's back gesture runs `onBack` instead of leaving the app, as often as it is made. */
export function useHistoryBack(active: boolean, onBack: () => void): void {
  const backRef = useRef(onBack);
  useEffect(() => { backRef.current = onBack; });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    return historyBack.attach(() => {
      setRound((count) => count + 1);
      backRef.current();
    });
  }, [active, round]);
}
