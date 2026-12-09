// FR-DEC-021 AC-1: an empty place in the app's row, right of the terminal area; the docked decision window draws itself
// into it, so the terminal area shrinks by the dock's width.
import { setDecisionDockSlot } from './decisionDockPlace.ts';

// @req FR-DEC-021 AC-1
export function DecisionDockSlot() {
  return <div className="decision-dock-slot" ref={setDecisionDockSlot} />;
}
