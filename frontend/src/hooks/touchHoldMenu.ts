// FR-UIDS-029: a touch held still opens the item's menu. iOS Safari raises no contextmenu on a
// long press, so the workspace rows and tabs keep their own clock. A finger that moves past the
// slop first is a drag or a scroll and is left alone.
// @req FR-UIDS-029 AC-1 AC-2

export const TOUCH_HOLD_MENU_MS = 500;
export const TOUCH_HOLD_SLOP_PX = 8;

export interface HoldPoint {
  x: number;
  y: number;
}

export interface TouchHoldScheduler {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

const realScheduler: TouchHoldScheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface TouchHoldTracker {
  /** A touch began; a second finger (touchCount > 1) is a pinch and arms nothing. */
  start: (point: HoldPoint, touchCount?: number) => void;
  move: (point: HoldPoint, touchCount?: number) => void;
  /** The touch ended or was cancelled; true when the hold fired, so the release must not tap. */
  end: () => boolean;
  isHeld: () => boolean;
}

export function createTouchHoldTracker(
  onHold: (point: HoldPoint) => void,
  { holdMs = TOUCH_HOLD_MENU_MS, slopPx = TOUCH_HOLD_SLOP_PX, scheduler = realScheduler }: {
    holdMs?: number;
    slopPx?: number;
    scheduler?: TouchHoldScheduler;
  } = {},
): TouchHoldTracker {
  let timer: unknown = null;
  let origin: HoldPoint | null = null;
  let held = false;

  const disarm = () => {
    if (timer !== null) scheduler.clear(timer);
    timer = null;
    origin = null;
  };

  return {
    start(point, touchCount = 1) {
      disarm();
      held = false;
      if (touchCount !== 1) return;
      origin = point;
      timer = scheduler.set(() => {
        timer = null;
        held = true;
        onHold(point);
      }, holdMs);
    },
    move(point, touchCount = 1) {
      if (timer === null || origin === null) return;
      if (touchCount !== 1 || Math.hypot(point.x - origin.x, point.y - origin.y) > slopPx) disarm();
    },
    end() {
      const fired = held;
      disarm();
      held = false;
      return fired;
    },
    isHeld: () => held,
  };
}
