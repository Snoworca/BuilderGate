// FR-DEC-020 AC-5 AC-6: where the decision window was last put by the user, in the page or out in a separate
// browser window, kept for the whole browser in localStorage. Only the next opening of the window reads it; a reload
// still starts every window in the page (FR-UIDS-028 AC-6).
// FR-DEC-021 AC-4: docked to the right-hand sidebar is a third place, which a reload keeps.
import { createDecisionStoredChoice } from './decisionStoredFlag.ts';

export const DECISION_LAST_SURFACE_KEY = 'buildergate.decision.lastSurface';

export type DecisionLastSurface = 'page' | 'popout' | 'docked';

export const DECISION_LAST_SURFACES: readonly DecisionLastSurface[] = ['page', 'popout', 'docked'];

const stored = createDecisionStoredChoice<DecisionLastSurface>(DECISION_LAST_SURFACE_KEY, DECISION_LAST_SURFACES);

// @req FR-DEC-020 AC-5 AC-6
// @req FR-DEC-021 AC-4
/** The surface the user last put the decision window in; null when none was stored, or the storage is blocked. */
export function readDecisionLastSurface(): DecisionLastSurface | null {
  return stored.read();
}

// @req FR-DEC-020 AC-5
// @req FR-DEC-021 AC-4
/** The user took the decision window out, put it back in the page (Return to page, or closing its separate window), or docked it. */
export function rememberDecisionSurface(where: 'out' | 'page' | 'docked'): void {
  stored.write(where === 'out' ? 'popout' : where);
}
