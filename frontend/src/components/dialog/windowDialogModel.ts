import type { DialogMode, DialogRole } from './types';

// Editor windows sit in the 3000 band, below every modal surface, and the
// modal band is left where it is: raising it instead would push a dialog above
// .command-preset-toast, which renders as a sibling of WindowDialog with no
// portal and would then be hidden behind the dialog.
// The table is keyed by DialogMode, so a mode added to that union has to be
// given a band here before this compiles. The modal band is uncapped on
// purpose: capping it would move existing dialog values.
// @req CON-MDE-001
const LAYER_BANDS: Record<DialogMode, { base: number; cap: number }> = {
  modal: { base: 5000, cap: Number.POSITIVE_INFINITY },
  modeless: { base: 3000, cap: 3980 },
};
const LAYER_STEP = 20;

/**
 * The title as it is drawn, with the trailing `*` that marks unsaved content.
 *
 * The marker is composed here rather than by the caller so that one place turns
 * the `dirty` fact into its representation. A caller that starred its own title
 * string would leave the same fact travelling by two routes, and only one of
 * them would be corrected when the marker changed.
 *
 * It is a standalone function rather than a field of the behavior model because
 * a title belongs to the surface rather than to the behavior flags, and because
 * that model's whole shape is pinned by deep equality in its tests.
 *
 * The marker trails the title. It led it until the header tray began drawing
 * absolute paths, whose heads are what get elided -- a marker at the head sits
 * against the `...` and reads as part of it. The tail is also the end both
 * surfaces are aligned on, so the marker lands in the same column down a list
 * of rows of different lengths.
 * @req FR-MDE-006
 */
export function windowDialogTitleText(title: string, dirty?: boolean): string {
  return dirty === true ? `${title}*` : title;
}

export interface WindowDialogBehaviorModel {
  role: DialogRole;
  showCloseButton: boolean;
  resizable: boolean;
  persistGeometry: boolean;
  layerZ: number;
  backdropZ: number;
  dialogZ: number;
}

export function createWindowDialogBehaviorModel(input: {
  role?: DialogRole;
  showCloseButton?: boolean;
  resizable?: boolean;
  persistGeometry?: boolean;
  layerIndex: number;
  mode?: DialogMode;
}): WindowDialogBehaviorModel {
  const band = LAYER_BANDS[input.mode ?? 'modal'];
  const layerZ = Math.min(band.base + input.layerIndex * LAYER_STEP, band.cap);

  return {
    role: input.role ?? 'dialog',
    showCloseButton: input.showCloseButton ?? true,
    resizable: input.resizable ?? true,
    persistGeometry: input.persistGeometry ?? true,
    layerZ,
    backdropZ: layerZ,
    dialogZ: layerZ + 1,
  };
}

/**
 * The rect a closing window stores as its floating geometry. While the host
 * controls the rect (a maximized window fills the stage), the live rect is the
 * stage, and storing it would bring the window back as a floating window the
 * size of the whole stage. The last rect the user placed it at is stored instead.
 * @req FR-FEX-004
 */
export function selectGeometryToPersist<R>(input: { isControlled: boolean; liveRect: R; floatingRect: R }): R {
  return input.isControlled ? input.floatingRect : input.liveRect;
}

/**
 * FR-UIDS-010: the title bar is the drag handle, and react-draggable calls preventDefault on a
 * touchstart inside it, so the browser never makes a click out of a tap on a title bar button.
 * The draggable's cancel selector is checked before that call; the title text still drags.
 */
export const WINDOW_DIALOG_DRAG_CANCEL = [
  '.window-dialog-titlebar button',
  '.window-dialog-titlebar [role="button"]',
  '.window-dialog-titlebar input',
  '.window-dialog-titlebar select',
  '.window-dialog-titlebar a',
].join(', ');

/** @req FR-UIDS-021 AC-1: the gap a fitted dialog keeps from the top and bottom of the screen. */
export const FIT_DIALOG_MARGIN = 16;

/**
 * @req FR-UIDS-021 AC-1 AC-2
 * Where a content-sized dialog sits and how tall it may grow. The first placement centres the
 * measured height; after that the top stays where it is so a tab switch only moves the bottom
 * edge, unless the new height would run off the screen, in which case the window moves up just
 * enough.
 */
export function fitDialogPlacement(input: {
  viewportHeight: number;
  contentHeight: number;
  y: number;
  placed: boolean;
}): { y: number; maxHeight: number } {
  const m = FIT_DIALOG_MARGIN;
  const usable = Math.max(0, input.viewportHeight - 2 * m);
  const height = Math.min(input.contentHeight, usable);
  let y: number;
  if (!input.placed) {
    y = Math.max(m, Math.round((input.viewportHeight - height) / 2));
  } else if (input.y + height > input.viewportHeight - m) {
    y = Math.max(m, input.viewportHeight - m - height);
  } else {
    y = Math.max(m, input.y);
  }
  return { y, maxHeight: Math.max(0, input.viewportHeight - y - m) };
}

/** @req FR-UIDS-026 AC-3: the gap a window pulled back into a shrunken viewport keeps from its edges. */
export const VIEWPORT_FIT_MARGIN = 8;

/**
 * @req FR-UIDS-026 AC-3
 * A window rect pulled back inside the viewport after the viewport changed size, so its title bar and
 * close button can be reached. A rect that already fits is returned as is (the same object), which
 * leaves full-screen and stage-sized windows alone; otherwise a side longer than the viewport is
 * shrunk to the viewport minus the margin on both ends and the window is moved just far enough. A zero
 * rect (not measured yet) or a zero viewport is left alone.
 */
export function fitWindowRectToViewport<R extends { x: number; y: number; width: number; height: number }>(
  rect: R,
  viewport: { width: number; height: number },
): R {
  const vw = viewport.width;
  const vh = viewport.height;
  if (!(vw > 0) || !(vh > 0) || !(rect.width > 0) || !(rect.height > 0)) return rect;
  if (rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= vw && rect.y + rect.height <= vh) return rect;
  const m = VIEWPORT_FIT_MARGIN;
  const width = rect.width > vw ? Math.max(0, vw - 2 * m) : rect.width;
  const height = rect.height > vh ? Math.max(0, vh - 2 * m) : rect.height;
  const place = (start: number, size: number, extent: number) => {
    if (start >= 0 && start + size <= extent) return start;
    return Math.max(Math.min(m, extent - size), Math.min(Math.max(start, m), extent - m - size));
  };
  return { ...rect, x: place(rect.x, width, vw), y: place(rect.y, height, vh), width, height };
}
