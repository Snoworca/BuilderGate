// FR-DEC-024 AC-1: tells the server that the user uses this page or one of its separate windows.
export const SCREEN_REPORT_EVERY_MS = 30_000;

const USES = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchmove'] as const;

type Watched = EventTarget & { readonly document: Pick<Document, 'visibilityState'> };

export interface ScreenActivityDeps {
  page: Watched;
  /** The separate windows open now. */
  popouts: () => readonly Watched[];
  onPopoutsChanged: (listener: () => void) => () => void;
  report: () => void;
  now?: () => number;
}

// @req FR-DEC-024 AC-1
export function watchScreenActivity({ page, popouts, onPopoutsChanged, report, now = Date.now }: ScreenActivityDeps): () => void {
  let reportedAt = Number.NEGATIVE_INFINITY;
  const watched = new Map<Watched, () => void>();
  const watch = (target: Watched) => {
    const used = () => {
      if (now() - reportedAt < SCREEN_REPORT_EVERY_MS || target.document.visibilityState !== 'visible') return;
      reportedAt = now();
      report();
    };
    for (const type of USES) target.addEventListener(type, used, { capture: true, passive: true });
    watched.set(target, () => { for (const type of USES) target.removeEventListener(type, used, { capture: true }); });
  };
  const follow = () => {
    const open = new Set([page, ...popouts()]);
    for (const [target, letGo] of watched) {
      if (open.has(target)) continue;
      letGo();
      watched.delete(target);
    }
    for (const target of open) if (!watched.has(target)) watch(target);
  };
  follow();
  const unsubscribe = onPopoutsChanged(follow);
  return () => {
    unsubscribe();
    for (const letGo of watched.values()) letGo();
    watched.clear();
  };
}
