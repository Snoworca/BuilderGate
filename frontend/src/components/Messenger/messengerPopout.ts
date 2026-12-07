// The messenger window in a separate browser window (FR-MSG-022): its name among the windows that
// are out, and what the rest of the messenger asks about where it is.
import { raiseDialogById } from '../dialog/dialogStack.ts';
import { getPoppedWindow, returnToPage } from '../popout/popoutStore.ts';

/** @req FR-UIDS-028: the first window that can be taken out into a separate browser window. */
export const MESSENGER_POPOUT = { id: 'messenger', titleKey: 'messenger.title' } as const;

/** The messenger window's id among the page's windows. */
export const MESSENGER_DIALOG_ID = 'messenger';

/**
 * Brings the messenger back into the page from its separate window. Answers false while the
 * messenger is in the page, and the header button then opens it there.
 * @req FR-UIDS-032 AC-1
 */
export function returnMessengerToPage(): boolean {
  if (!returnToPage(MESSENGER_POPOUT.id)) return false;
  // Back in the page it is in front: its place among the page's windows is the one it had
  // when it left, which may be behind every window used since.
  raiseDialogById(MESSENGER_DIALOG_ID, 'modeless');
  return true;
}

/**
 * The browser window the messenger is in right now. Its confirmations and its clipboard belong to
 * that window: asked of the main tab, they would appear behind the separate window or be refused.
 * @req FR-MSG-022 AC-14
 */
export function messengerView(): Window {
  return getPoppedWindow(MESSENGER_POPOUT.id)?.window ?? window;
}