// FR-DEC-010: the decision address. The url decision.request returns ends in ?decision=<id>; the app reads it once
// after login, opens that request as a full page, and takes the parameter out of the address so a refresh does not
// open it again. Each browser tab reads its own address and keeps nothing anywhere else.
import { useCallback, useEffect, useState } from 'react';

/** The query parameter that names a decision request. */
const DECISION_PARAM = 'decision';

/** The part of a browser window the address is read from and cleaned in. */
export interface DecisionAddressWindow {
  readonly location: { readonly href: string };
  readonly history: { readonly state: unknown; replaceState(data: unknown, unused: string, url?: string | URL | null): void };
}

// @req FR-DEC-010 AC-1 AC-2 AC-3 AC-4
/** The request the address names, or null; a decision parameter is removed from the address, keeping the rest. */
export function consumeDecisionDeepLink(win: DecisionAddressWindow): string | null {
  const url = new URL(win.location.href);
  if (!url.searchParams.has(DECISION_PARAM)) return null;
  const id = (url.searchParams.get(DECISION_PARAM) ?? '').trim();
  url.searchParams.delete(DECISION_PARAM);
  win.history.replaceState(win.history.state, '', url.pathname + url.search + url.hash);
  return id === '' ? null : id;
}

export interface DecisionDeepLink {
  /** The request the address opened; null when there is none or it was closed. */
  id: string | null;
  close: () => void;
}

// @req FR-DEC-010 AC-1 AC-2 AC-3
/** Reads the decision address once, when the caller mounts; call it from a component that mounts only after login. */
export function useDecisionDeepLink(win: DecisionAddressWindow = window): DecisionDeepLink {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    // Under StrictMode the effect runs twice; the first read cleans the address, so the second finds nothing.
    const named = consumeDecisionDeepLink(win);
    if (named !== null) setId(named);
  }, [win]);
  const close = useCallback(() => setId(null), []);
  return { id, close };
}
