// A settings form that saves on its own: read from the server, read again while something can change
// there, and written with the server's answer shown.
import { useCallback, useEffect, useRef, useState } from 'react';

export const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

/** `read` must be the same function on every render. `pollMs` answers null when nothing needs watching. */
export function useServerSettings<State>(read: () => Promise<State>, pollMs: (state: State) => number | null) {
  const [state, setState] = useState<State | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  /** Numbers the reads and writes, so a read that began before the shown state does not replace it. */
  const started = useRef(0);
  const shown = useRef(0);

  const refresh = useCallback(() => {
    const mine = started.current += 1;
    read()
      .then((loaded) => {
        if (mine < shown.current) return;
        shown.current = mine;
        setState(loaded);
      })
      .catch((reason: unknown) => setLoadError(errorText(reason)));
  }, [read]);

  useEffect(() => { refresh(); }, [refresh]);

  const interval = state === null ? null : pollMs(state);
  useEffect(() => {
    if (interval === null) return undefined;
    const timer = setInterval(refresh, interval);
    return () => clearInterval(timer);
  }, [refresh, interval]);

  /** Resolves to the answer, or to null after a refusal, which `error` then tells. */
  const write = async (send: () => Promise<State>): Promise<State | null> => {
    setBusy(true);
    setWriteError(null);
    setSaved(false);
    try {
      const answer = await send();
      shown.current = started.current += 1;
      setState(answer);
      setSaved(true);
      return answer;
    } catch (reason) {
      setWriteError(errorText(reason));
      return null;
    } finally {
      setBusy(false);
    }
  };

  /** The form was changed, so what it shows is no longer what was saved. */
  const markChanged = () => setSaved(false);

  // A failed read matters only while there is nothing to show.
  return { state, error: writeError ?? (state === null ? loadError : null), busy, saved, markChanged, refresh, write };
}
