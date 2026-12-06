import { WINDOW_DIALOG_DRAG_CANCEL } from './windowDialogModel';

// @req FR-UIDS-033 AC-2 AC-4: the one place that decides whether a double click on a title bar toggles maximize.

/** How far the pointer may move between the second press and the double click before it counts as a drag. */
export const TITLEBAR_DOUBLE_CLICK_SLOP_PX = 4;

export interface TitlebarPoint {
  x: number;
  y: number;
}

export interface TitlebarDoubleClick {
  /** The double click landed on a button or another control in the title bar. */
  onControl: boolean;
  /** Where the pointer went down for the second click; null when no press was seen. */
  pressedAt: TitlebarPoint | null;
  /** Where the double click happened. */
  at: TitlebarPoint;
  /** The window is out in a separate browser window. */
  popped: boolean;
}

export function titlebarDoubleClickToggles(click: TitlebarDoubleClick): boolean {
  if (click.popped || click.onControl) return false;
  if (click.pressedAt === null) return true;
  return Math.abs(click.at.x - click.pressedAt.x) <= TITLEBAR_DOUBLE_CLICK_SLOP_PX
    && Math.abs(click.at.y - click.pressedAt.y) <= TITLEBAR_DOUBLE_CLICK_SLOP_PX;
}

/** Whether the target is a title bar control, the drawing inside a button included. */
export function isTitlebarControl(target: EventTarget | null): boolean {
  const element = target as Element | null;
  return typeof element?.closest === 'function' && element.closest(WINDOW_DIALOG_DRAG_CANCEL) !== null;
}
