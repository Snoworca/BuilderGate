// FR-DEC-020 AC-5 AC-6: where the decision window was last put by the user, in the page or out in a separate
// browser window, kept for the whole browser in localStorage. Only the next opening of the window reads it; a reload
// still starts every window in the page (FR-UIDS-028 AC-6).
import { createDecisionStoredChoice } from './decisionStoredFlag.ts';

export const DECISION_LAST_SURFACE_KEY = 'buildergate.decision.lastSurface';

export type DecisionLastSurface = 'page' | 'popout';

const stored = createDecisionStoredChoice<DecisionLastSurface>(DECISION_LAST_SURFACE_KEY, ['page', 'popout']);

// @req FR-DEC-020 AC-5 AC-6
/** The surface the user last put the decision window in; null when none was stored, or the storage is blocked. */
export function readDecisionLastSurface(): DecisionLastSurface | null {
  return stored.read();
}

// @req FR-DEC-020 AC-5
/** The user took the decision window out, or put it back in the page (Return to page, or closing its separate window). */
export function rememberDecisionSurface(where: 'out' | 'page'): void {
  stored.write(where === 'out' ? 'popout' : 'page');
}
