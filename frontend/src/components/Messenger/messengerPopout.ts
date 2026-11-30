// The messenger window in a separate browser window (FR-MSG-022): its name among the windows that
// are out, and what the rest of the messenger asks about where it is.
import { focusPoppedWindow, getPoppedWindow } from '../popout/popoutStore.ts';

/** @req FR-UIDS-023: the first window that can be taken out into a separate browser window. */
export const MESSENGER_POPOUT = { id: 'messenger', titleKey: 'messenger.title' } as const;

/**
 * Brings the messenger's separate window forward. Answers false while the messenger is in the
 * page, and the header button then opens it there.
 * @req FR-MSG-022 AC-3
 */
export function focusMessengerPopout(): boolean {
  return focusPoppedWindow(MESSENGER_POPOUT.id);
}

/**
 * The browser window the messenger is in right now. Its confirmations and its clipboard belong to
 * that window: asked of the main tab, they would appear behind the separate window or be refused.
 * @req FR-MSG-022 AC-14
 */
export function messengerView(): Window {
  return getPoppedWindow(MESSENGER_POPOUT.id)?.window ?? window;
}
