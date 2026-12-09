/** Where the decision window is drawn; every surface renders the same view. */
export type DecisionSurface = 'window' | 'page' | 'mobile';

// @req FR-DEC-010 AC-1 AC-5
// @req PERF-BGSTAB-034 AC-1: apart from DecisionWindow.tsx so the app picks a surface without loading the window.
/** The surface for this device: a phone or touch device always gets the full-screen phone view, else a page or a window. */
export function decisionSurfaceFor({ touch, page }: { touch: boolean; page: boolean }): DecisionSurface {
  if (touch) return 'mobile';
  return page ? 'page' : 'window';
}
