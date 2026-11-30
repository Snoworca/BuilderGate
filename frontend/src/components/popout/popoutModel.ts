// What the pop-out of a window decides, as values (FR-UIDS-023): which title bar button a window
// shows, when a window that is out has to come back, and the size and place its separate browser
// window opens at. Kept free of the DOM so the rules can be judged without one.

import type { DialogRect } from '../dialog/types';

export interface PopoutControls {
  /** 「별도 창으로 꺼내기」 in the title bar. */
  readonly popOut: boolean;
  /** 「페이지로 돌아오기」 in the title bar of the separate window. */
  readonly dock: boolean;
}

/**
 * Which pop-out button a window shows.
 *
 * Phones and tablets get neither way out: `isTouchInput` is the responsive hook's condition, true
 * for the phone layout and for a device whose primary pointer is a finger, so a touch-screen
 * laptop driven by a mouse keeps the button.
 * @req FR-UIDS-023 AC-1
 */
export function popoutControls({ enabled, popped, isTouchInput }: {
  enabled: boolean;
  popped: boolean;
  isTouchInput: boolean;
}): PopoutControls {
  return {
    popOut: enabled && !popped && !isTouchInput,
    dock: enabled && popped,
  };
}

/**
 * Whether a window that is out has to come back into the page: the main tab has turned into a
 * phone layout or a touch device, where a separate browser window is not offered.
 * @req FR-UIDS-023 AC-10
 */
export function mustDockBack({ popped, isTouchInput }: { popped: boolean; isTouchInput: boolean }): boolean {
  return popped && isTouchInput;
}

/** What window.open needs to know about the main tab's browser window, in CSS pixels. */
export interface PopupHostMetrics {
  readonly screenX: number;
  readonly screenY: number;
  readonly outerWidth: number;
  readonly outerHeight: number;
  readonly innerWidth: number;
  readonly innerHeight: number;
}

/**
 * The window.open features of a separate window: its page area is the in-page window's size, and
 * it sits where that window was on the screen.
 *
 * `width` and `height` size the page area, so they are the rect's own size. `left` and `top`
 * place the outer frame, so the main tab's own frame is added: the side borders are taken to be
 * half of what the outer width adds, and everything else the outer height adds is above the page
 * (the tab strip and the toolbar). The browser may still move the window to keep it on screen.
 * @req FR-UIDS-023 AC-2
 */
export function popupFeatures(rect: DialogRect, host: PopupHostMetrics): string {
  const side = Math.max(0, host.outerWidth - host.innerWidth) / 2;
  const above = Math.max(0, host.outerHeight - host.innerHeight - side);
  const left = Math.round(host.screenX + side + rect.x);
  const top = Math.round(host.screenY + above + rect.y);
  return `popup,width=${Math.round(rect.width)},height=${Math.round(rect.height)},left=${left},top=${top}`;
}

/**
 * The browsing-context name of one separate window.
 *
 * A name window.open has met before hands back the window that holds it, with whatever is in it.
 * The page token and the sequence keep that from ever being a separate window left over from an
 * earlier page of this tab, or one that is still closing. The letter prefix keeps it clear of the
 * reserved `_blank`-style names.
 * @req FR-UIDS-023 AC-2
 */
export function popoutWindowName(id: string, pageToken: string, sequence: number): string {
  return `buildergate-popout-${id.replace(/[^A-Za-z0-9_-]/g, '_')}-${pageToken}-${sequence}`;
}
